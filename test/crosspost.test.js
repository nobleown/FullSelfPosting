'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, makeImage, makeVideo, mockFetch, json, geminiReply } = require('./helpers');

/**
 * 인스타그램·페이스북 동시 게시 (2026-12-15). 외부 API(Instagram·Facebook·Threads·Gemini)는 모두 모의 응답.
 */
const dir = setupEnv('crosspost');
process.env.PUBLIC_BASE_URL = 'https://autopilot.example.com';
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const settings = require('../server/settings');
const assets = require('../server/services/assets');
const publisher = require('../server/services/publisher');
const social = require('../server/services/social');
const crosspost = require('../server/services/crosspost');
const igcaption = require('../server/services/igcaption');

const OWNER = 1;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
for (const [p, s] of [['gemini', { api_key: 'g-key-123456789' }], ['threads', { access_token: 'THAAtesttoken0123456789abcdefghijklmnopqrstuvwxyz', user_id: '777' }]]) creds.save(OWNER, p, s);
settings.saveSection('budget', { gemini_cost_verified: true });

const IG_TOKEN = 'IGAAtest0123456789abcdefghijklmnopqrstuvwxyz0123456789';
const FB_USER = 'EAAuser0123456789abcdefghijklmnopqrstuvwxyz0123456789';
const FB_PAGE = 'EAApage0123456789abcdefghijklmnopqrstuvwxyz0123456789';
const LINK = 'https://link.coupang.com/a/TEST123';
const DISC = settings.getSection('publishing').disclosure_text;

const igMe = (over = {}) => [/graph\.instagram\.com\/v[\d.]+\/me\?fields=user_id/, () => json(200, { user_id: '17841400000000001', id: '9001', username: 'headbuyer.zip', name: '헤드바이어', account_type: 'BUSINESS', ...over })];

function product(title = '콘센트 선반') {
  return Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, ?, 'write', ?, ?)", OWNER, title, JSON.stringify({ shorten_url: LINK }),
    JSON.stringify({ product_info: { summary: '콘센트 위 자투리 공간을 선반으로 쓰는 거치대', features: ['케이블 홀', '드라이버로 설치'], target_users: ['충전기 정리가 고민인 사람'] } })).lastInsertRowid);
}
async function image(pid, name, color, size) {
  const a = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, name, color, size), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  return a.id;
}

test('계정 연결: 인스타그램(프로페셔널만)·페이스북 페이지(사용자 토큰 → 페이지 고르기, 장기 토큰 변환), 설정 검사, 프로필링크 번호', async () => {
  // 개인 계정은 거부
  let m = mockFetch([igMe({ account_type: 'PERSONAL' })]);
  await assert.rejects(social.addInstagram(OWNER, { access_token: IG_TOKEN }), (e) => e.code === 'VALIDATION' && /개인 계정/.test(e.message));
  m.restore();
  // Threads 토큰을 잘못 넣으면 바로 안내
  await assert.rejects(social.addInstagram(OWNER, { access_token: 'THAA0123456789abcdefghijklmnopqrstuvwxyz0123456789' }), (e) => /Threads 토큰/.test(e.message));
  // 페이스북 로그인 토큰(EAA…)·잘린 토큰은 인스타그램에 묻기 전에 바로 안내
  await assert.rejects(social.addInstagram(OWNER, { access_token: 'EAAGm0PX4ZCpsBO0123456789abcdefghijklmnopqrstuvwxyz' }), (e) => e.code === 'VALIDATION' && /페이스북 로그인 토큰/.test(e.message) && /IGAA/.test(e.hint));
  await assert.rejects(social.addInstagram(OWNER, { access_token: 'IGAAJ0123456789abcdefghijklmnop...qrstuvwxyz0123456789' }), (e) => e.code === 'VALIDATION' && /잘려/.test(e.message));
  // 인스타그램이 못 읽는 토큰: 앞 글자로 어떤 토큰인지 알려줌 (토큰 원문은 앞 3글자만)
  m = mockFetch([[/graph\.instagram\.com/, () => json(400, { error: { message: 'Invalid OAuth access token - Cannot parse access token', type: 'OAuthException', code: 190 } })]]);
  await assert.rejects(social.addInstagram(OWNER, { access_token: 'AQBx0123456789abcdefghijklmnopqrstuvwxyz0123456789' }), (e) => e.code === 'PROVIDER_AUTH_FAILED' && /"AQB…"로 시작/.test(e.message) && !e.message.includes('AQBx0'));
  await assert.rejects(social.addInstagram(OWNER, { access_token: IG_TOKEN }), (e) => /유효하지 않아요/.test(e.message) && /토큰 생성/.test(e.hint));
  m.restore();
  // 따옴표·"Bearer "·보이지 않는 문자를 같이 복사해도 정리해서 받음
  m = mockFetch([igMe()]);
  const { account: ig } = await social.addInstagram(OWNER, { access_token: `\u200B"Bearer ${IG_TOKEN}"\n` });
  m.restore();
  assert.equal(ig.platform, 'instagram');
  assert.equal(ig.display, '@headbuyer.zip');
  assert.equal(ig.is_default, true);
  assert.equal(ig.settings.dm_keyword, '나도');
  assert.equal(ig.settings.handle, '@headbuyer.zip', '바로가기 계정 기본값 = 연결한 계정');
  assert.ok(!JSON.stringify(ig).includes(IG_TOKEN), '토큰 원문은 화면에 안 보냄');
  assert.ok(!db.one('SELECT enc_secret FROM social_accounts WHERE id = ?', ig.id).enc_secret.includes(IG_TOKEN), '토큰 암호화 저장');

  // 설정: 번호·키워드·바로가기 검사
  await assert.rejects(social.update(OWNER, ig.id, { settings: { next_link_no: 0 } }), (e) => e.code === 'VALIDATION');
  await assert.rejects(social.update(OWNER, ig.id, { settings: { handle: 'headbuyer' } }), (e) => e.code === 'VALIDATION');
  await assert.rejects(social.update(OWNER, ig.id, { settings: { body_block: '링크 https://x.co {번호}' } }), (e) => e.code === 'VALIDATION');
  await assert.rejects(social.update(OWNER, ig.id, { settings: { body_block: '번호 자리가 없음' } }), (e) => /\{번호\}/.test(e.message));
  const up = await social.update(OWNER, ig.id, { settings: { next_link_no: 181, handle: '@home.spoon_' } });
  assert.equal(up.settings.next_link_no, 181);
  assert.equal(social.takeLinkNo(ig.id), 181);
  assert.equal(social.getOwned(OWNER, ig.id).settings.next_link_no, 182, '예약할 때마다 1씩');
  assert.equal((await social.update(OWNER, ig.id, { settings: { next_link_no: '025.' } })).settings.next_link_no, 25, '"025."처럼 넣어도 25');
  await social.update(OWNER, ig.id, { settings: { next_link_no: 181 } });

  // 페이스북: 사용자 토큰 + 앱 ID·시크릿 → 장기 토큰 → 페이지 2개면 고르게
  let exchanged = 0;
  m = mockFetch([
    [/oauth\/access_token\?grant_type=fb_exchange_token/, (u) => { exchanged++; assert.equal(new URL(u).searchParams.get('client_id'), '1234567890'); return json(200, { access_token: `${FB_USER}LONG`, expires_in: 5184000 }); }],
    [/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, (u) => { assert.equal(new URL(u).searchParams.get('access_token'), `${FB_USER}LONG`, '장기 토큰으로 페이지 토큰 받기'); return json(200, { data: [{ id: '5550001', name: '살림 페이지', access_token: FB_PAGE, tasks: ['CREATE_CONTENT', 'MODERATE'] }, { id: '5550002', name: '다른 페이지', access_token: `${FB_PAGE}2`, tasks: ['ANALYZE'] }] }); }],
  ]);
  const choose = await social.addFacebook(OWNER, { access_token: FB_USER, app_id: '1234567890', app_secret: 'secret0123456789abcdef' });
  assert.deepEqual(choose.choose.map((x) => x.id), ['5550001', '5550002']);
  await assert.rejects(social.addFacebook(OWNER, { access_token: FB_USER, page_id: '5550002', app_id: '1234567890', app_secret: 'secret0123456789abcdef' }), (e) => /권한이 없어요/.test(e.message));
  const { account: fb } = await social.addFacebook(OWNER, { access_token: FB_USER, page_id: '5550001', app_id: '1234567890', app_secret: 'secret0123456789abcdef' });
  m.restore();
  assert.equal(exchanged, 3);
  assert.equal(fb.platform, 'facebook');
  assert.equal(fb.display, '살림 페이지');
  assert.equal(social.resolve(OWNER, fb.id).access_token, FB_PAGE, '페이지 토큰 저장 (앱 시크릿은 저장 안 함)');
  assert.ok(!JSON.stringify(db.all('SELECT * FROM social_accounts')).includes('secret0123456789abcdef'));
  assert.equal(social.list(OWNER).length, 2);
  assert.throws(() => social.getOwned(OWNER + 1, fb.id), (e) => e.code === 'NOT_FOUND', '남의 계정');
});

test('인스타그램 본문: 사용자 예시 구성 + 최근 인스타그램 쇼핑 글 흐름, 고정 문구·번호·광고 표시·해시태그 5개, 써 본 척 다시 쓰기', async () => {
  const pid = product();
  const ig = social.list(OWNER, 'instagram')[0];
  // 수집해 둔 인스타그램 쇼핑 글 (흐름 분석 재료)
  for (let i = 0; i < 8; i++) {
    db.run(`INSERT INTO threads_posts (owner_id, remote_id, text, posted_at, observed_at, like_count, reply_count, provider, is_shopping, status, platform)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'tikhub', 1, 'accepted', 'instagram')`, OWNER, `ig-${i}`, `정리템 하나로 달라진 주방 😳\n📌 댓글에 "정보" 남겨주시면 DM 드려요\n이 수납함은 틈새에 쏙 들어가요\n✔️ 공간 활용 ${i}`, new Date(Date.now() - i * 3600000).toISOString(), db.now(), 500 - i * 10, 120 - i);
  }
  let calls = 0; let briefCalls = 0; let lastPrompt = '';
  const draft1 = { hook: '와 이거 콘센트 선반 하나 달았을 뿐인데 충전기 주변이 이렇게 달라지네요', empathy: '전원선이랑 충전기는 매일 쓰니까 치울 수도 없고, 콘센트 주변에 널브러져 있으면 볼 때마다 신경 쓰이잖아요', mechanism: '이 선반은 콘센트 위 자투리 공간을 수납공간처럼 써서, 드라이버로 덮개 나사만 풀어 끼우면 설치가 끝납니다', benefit: '휴대폰이나 스마트워치를 올려 두고 충전기와 작은 소품을 한곳에 모아 둘 수 있는 거죠', comfort: '써 보니 케이블 홀 덕분에 선이 아래로 정리돼서 훨씬 깔끔하더라고요', closing: '바닥에 충전기가 자꾸 쌓여 고민이었다면 가격도 2만 원대입니다 정보 올려 놓을게요', hashtags: ['콘센트선반', '충전기정리', '케이블정리', '수납', '공간활용', '살림템', '인테리어'] };
  const draft2 = { ...draft1, comfort: '케이블 홀이 있어서 선을 아래로 정리할 수 있으니 훨씬 깔끔하더라고요' };
  const m = mockFetch([[/generativelanguage\.googleapis\.com/, (u, o) => {
    const body = JSON.parse(o.body);
    const text = JSON.stringify(body);
    if (/인스타그램 쇼핑 카피 분석가/.test(text)) { briefCalls++; return geminiReply({ summary: '작은 변화로 시작해 체크리스트로 정리', hooks: ['전후 대비 첫 줄'], structure: ['짧은 문단 + 이모지'], dm_triggers: ['정보를 다 주지 않고 궁금증 남기기'], tone: '친근한 해요체', avoid: ['최저가 강조'], hashtags: '5개 이하' }); }
    calls++;
    lastPrompt = text;
    return geminiReply(calls === 1 ? draft1 : draft2);
  }]]);
  const r = await igcaption.generate(OWNER, pid, { account_id: ig.id, actually_used: false, extra: '케이블 홀' });
  m.restore();
  assert.equal(briefCalls, 1, '최근 인스타그램 쇼핑 글 흐름 분석 1회');
  assert.equal(calls, 2, '써 본 척 표현("써 보니") → 한 번 다시 씀');
  assert.match(lastPrompt, /최근 인스타그램 쇼핑 글 흐름/);
  assert.match(lastPrompt, /와 이거 휴대폰 케이스 하나 바꿨을 뿐인데/, '사용자 예시(릴스 나레이션 기준 글) 구성 참고');
  assert.match(lastPrompt, /케이블 홀/, '강조 포인트 반영');
  const cap = r.caption;
  assert.ok(cap.startsWith('와 이거 콘센트 선반 하나 달았을 뿐인데'), '첫 줄은 반전·해방 훅');
  const block = '🔎 제품 링크는 프로필링크 181번에 담아 뒀어요\n🛒 @home.spoon_ 프로필 위 링크를 누르면 바로 볼 수 있어요';
  assert.equal(cap.split(block).length - 1, 2, '고정 문구 두 번 (첫 줄 다음·마무리 다음), 번호 미리보기 181');
  assert.ok(cap.indexOf(block) > cap.indexOf('달라지네요'), '첫 줄 다음에 고정 문구');
  for (const line of [draft2.hook, draft2.empathy, draft2.mechanism, draft2.benefit, draft2.comfort, draft2.closing]) assert.ok(cap.includes(line), `본문 줄 포함: ${line.slice(0, 20)}`);
  assert.ok(!/✅/.test(cap), '체크리스트는 더 이상 넣지 않는다 (사용자 기준 글에 없다)');
  assert.ok(!/📌|‼️|✔️/u.test(cap), '다른 계정 문구·기호 없음');
  assert.ok(!/DM|디엠|댓글/.test(cap), '댓글 DM 안내 없음 (프로필링크로만)');
  assert.ok(cap.includes(DISC), '쿠팡파트너스 광고 표시');
  assert.ok(cap.indexOf(DISC) > cap.lastIndexOf(block), '기본: 광고 표시는 본문 끝(해시태그 위)');
  const tags = cap.match(/#[^\s#]+/g);
  assert.equal(tags.length, 5, '해시태그 5개까지');
  assert.ok(!/써 보니/.test(cap));
  assert.equal(r.comment_text, '🔗 프로필링크 181번에서 제품을 바로 볼 수 있어요', '고정 댓글도 프로필링크로만 (번호 미리보기)');
  // 예전 문구로 만든 글은 줄 단위로 지금 문구로: DM 안내 줄은 빼고 프로필링크·계정 줄은 새 문구로 (번호·계정 유지, 다른 줄은 그대로)
  const oldCap = '첫 줄\n\n📌 댓글에 "승인" 남겨주시면 제품 정보 DM으로 보내드릴게요!\n‼️ 팔로우 후 댓글 남겨주셔야 오류 없이 도착해요\n📌 또는 프로필링크 025에서 바로 확인 가능해요\n👉 바로가기 : @headbuyer.zip\n\n✔️ 물세척\n앱에서 바로 확인 가능해요';
  const newCap = '첫 줄\n\n🔎 제품 링크는 프로필링크 025번에 담아 뒀어요\n🛒 @headbuyer.zip 프로필 위 링크를 누르면 바로 볼 수 있어요\n\n✅ 물세척\n앱에서 바로 확인 가능해요';
  assert.equal(igcaption.upgradeOldBlocks(oldCap), newCap);
  const midCap = '첫 줄\n\n💬 "승인" 댓글 하나면 제품 링크가 DM으로 쏙 도착해요\n🔔 팔로우 먼저 해 두시면 DM이 놓치지 않고 도착해요\n🔎 프로필링크 025번을 누르면 바로 볼 수 있어요\n🛒 모아보기 : @headbuyer.zip\n\n✅ 물세척\n앱에서 바로 확인 가능해요';
  assert.equal(igcaption.upgradeOldBlocks(midCap), newCap, '두 번째 문구(💬·🔔)도');
  assert.equal(igcaption.upgradeOldBlocks(newCap), newCap, '지금 문구는 그대로');
  assert.equal(igcaption.upgradeOldBlocks('💬 "나도" 댓글 하나면 제품 링크가 DM으로 쏙 도착해요\n🔔 팔로우 먼저 해 두시면 DM이 놓치지 않고 도착해요'), '', 'DM 안내만 있던 댓글은 비게 됨');
  assert.equal(igcaption.setLinkNo(igcaption.upgradeOldBlocks(oldCap), 26).includes('프로필링크 026번에'), true, '바꾼 뒤에도 번호 자리 그대로');
  assert.ok(igcaption.validate(cap).ok, JSON.stringify(igcaption.validate(cap).issues));
  // 광고 표시를 맨 앞으로
  const top = igcaption.assemble(draft2, { ...ig.settings, next_link_no: 7, disclosure: 'top' }, { linkNo: 7, disclosure: DISC });
  assert.ok(top.startsWith(DISC));
  assert.match(top, /프로필링크 007번에/, '인포크 목록처럼 세 자리');
  // 검사: 링크·광고 표시 없음·해시태그 6개
  assert.equal(igcaption.validate(`${cap}\n${LINK}`).ok, false);
  assert.equal(igcaption.validate(cap.replace(DISC, '')).issues[0].code, 'DISCLOSURE_MISSING');
  assert.equal(igcaption.validate(`${cap} #하나더`).ok, false);
  // 번호 바꾸기
  assert.match(igcaption.setLinkNo('📌 또는 프로필링크 000에서 바로', 245), /프로필링크 245에서/);
  assert.match(igcaption.setLinkNo('📌 또는 프로필링크 181에서 바로', 245), /프로필링크 245에서/);
  assert.match(igcaption.setLinkNo('📌 또는 프로필링크 000에서 바로', 25), /프로필링크 025에서/);
  assert.match(igcaption.setLinkNo('📌 또는 프로필링크 25에서 바로', 25), /프로필링크 025에서/, '예전 표기도 세 자리로');
  assert.equal(igcaption.linkNoText(1234), '1234');
  // 12시간 안에는 다시 분석하지 않음
  const m2 = mockFetch([[/generativelanguage/, () => { throw new Error('호출되면 안 됨'); }]]);
  assert.ok(await igcaption.ensureBrief(OWNER));
  m2.restore();
});

test('동시 예약 → 게시: Threads + 인스타그램(사진 → JPEG 4:5, 고정 댓글) + 페이스북(같은 본문 + 링크 댓글), 프로필링크 번호, 인포크 등록할 것', async () => {
  const pid = product('콘센트 선반 2');
  const img = await image(pid, 'p1.png', 'green', '600x800'); // 3:4 → 인스타그램 4:5 로 맞춤
  const ig = social.list(OWNER, 'instagram')[0];
  const fb = social.list(OWNER, 'facebook')[0];
  const parts = { hook: '콘센트 위에 하나 달았을 뿐인데 달라지네요 😳', empathy: '충전기는 매일 쓰잖아요.', intro: '이 선반은 자투리 공간을 써요.', features: ['케이블 홀로 정리해요.', '드라이버로 설치해요.'], checklist: ['공간 활용', '케이블 정리', '간편 설치'], closing: '고민이었다면 눈여겨보세요.🙌', hashtags: ['콘센트선반'] };
  const caption = igcaption.assemble(parts, ig.settings, { linkNo: null, disclosure: DISC }); // "프로필링크 000"
  assert.match(caption, /프로필링크 000번에/);
  const base = { scheduled_at: new Date(Date.now() - 1000).toISOString(), media_asset_ids: [img], post_text: '콘센트 위가 이렇게 깔끔해질 줄이야', comment_text: `여기 있어요 👉 ${LINK}\n\n${DISC}` };

  // 인스타그램 본문 검사 실패 → Threads 예약도 만들지 않음
  assert.throws(() => publisher.schedule(OWNER, pid, { ...base, targets: { instagram: { account_id: ig.id, caption: caption.replace(DISC, '') } } }), (e) => e.code === 'DISCLOSURE_MISSING');
  assert.equal(db.one('SELECT COUNT(*) AS n FROM publication_jobs WHERE product_id = ?', pid).n, 0, '반쪽 예약 없음');
  // 사진·영상 없이 인스타그램은 안 됨
  assert.throws(() => publisher.schedule(OWNER, pid, { ...base, media_asset_ids: [], targets: { instagram: { account_id: ig.id, caption } } }), (e) => /사진이나 영상/.test(e.message));

  const job = publisher.schedule(OWNER, pid, { ...base, targets: { instagram: { account_id: ig.id, caption }, facebook: { account_id: fb.id } } });
  assert.equal(job.platforms.length, 2);
  const igp = job.platforms.find((x) => x.platform === 'instagram');
  assert.equal(igp.link_no, 181);
  assert.match(igp.caption, /프로필링크 181번에/, '예약할 때 받은 번호로 바꿈');
  assert.equal(igp.comment_text, '🔗 프로필링크 181번에서 제품을 바로 볼 수 있어요', '고정 댓글에도 받은 번호');
  // 예전 문구로 예약해 둔 글: 서버가 켜질 때 DM 안내 줄은 빼고, DM 안내만 있던 고정 댓글은 지금 고정 댓글로 (받은 번호)
  const oldBody = '첫 줄\n\n📌 댓글에 "나도" 남겨주시면 제품 정보 DM으로 보내드릴게요!\n‼️ 팔로우 후 댓글 남겨주셔야 오류 없이 도착해요\n📌 또는 프로필링크 181에서 바로 확인 가능해요\n👉 바로가기 : @home.spoon_\n\n본문';
  const oldCmt = '📌 댓글에 "나도" 남겨주시면 제품 정보 DM으로 보내드릴게요!\n‼️ 팔로우 후 댓글 남겨주셔야 오류 없이 도착해요';
  db.run('UPDATE platform_posts SET caption = ?, comment_text = ? WHERE id = ?', oldBody, oldCmt, igp.id);
  assert.equal(igcaption.upgradeStoredBlocks(), 1);
  const up = db.one('SELECT caption, comment_text FROM platform_posts WHERE id = ?', igp.id);
  assert.equal(up.caption, '첫 줄\n\n🔎 제품 링크는 프로필링크 181번에 담아 뒀어요\n🛒 @home.spoon_ 프로필 위 링크를 누르면 바로 볼 수 있어요\n\n본문');
  assert.equal(up.comment_text, igp.comment_text);
  assert.equal(igcaption.upgradeStoredBlocks(), 0, '한 번 바꾸면 끝');
  db.run('UPDATE platform_posts SET caption = ? WHERE id = ?', igp.caption, igp.id);
  assert.ok(!/프로필링크 000/.test(igp.caption));
  assert.equal(social.getOwned(OWNER, ig.id).settings.next_link_no, 182);
  assert.equal(igp.inpock_status, 'todo');
  // 인포크 등록할 것
  const inp = crosspost.inpockList(OWNER);
  assert.equal(inp.length, 1);
  assert.equal(inp[0].link_no, 181);
  assert.match(inp[0].title, /^181\. 콘센트 선반 2/);
  assert.equal(inp[0].link, LINK);
  assert.equal(inp[0].dm, false, '고정 문구에 댓글 DM 안내가 없으면 인포크 자동 DM 연결 안내도 없음');
  assert.ok(inp[0].dm_text.includes(LINK) && inp[0].dm_text.includes(DISC), 'DM 문구에 링크·광고 표시');
  // 인포크 사진 = 게시물 사진 · 제목은 아직 상품명으로 (작업 루프가 특징 제목을 지음)
  assert.equal(inp[0].image.asset_id, img);
  assert.match(inp[0].image.file_name, /^181\.(png|jpe?g)$/);
  assert.equal(inp[0].title_source, 'pending');
  let titlePrompt = '';
  const mt = mockFetch([[/generativelanguage\.googleapis\.com/, (u, o) => { titlePrompt = JSON.stringify(JSON.parse(o.body).contents); return geminiReply({ title: '181. "케이블 홀 있는 콘센트 위 자투리 공간 선반" 🔌' }); }]]);
  assert.equal(await crosspost.fillTitles(), 1);
  mt.restore();
  assert.ok(titlePrompt.includes('케이블 홀') && titlePrompt.includes('욕실 배수구 머리카락 청소 집게'), '확인된 특징 + 사용자 제목 예시');
  let it = crosspost.inpockList(OWNER)[0];
  assert.equal(it.title, '181. 케이블 홀 있는 콘센트 위 자투리 공간 선반', '번호·따옴표·이모지 빼고 "번호. 제목"');
  assert.equal(it.title_source, 'ai');
  assert.ok(it.dm_text.includes('181. 케이블 홀 있는 콘센트 위 자투리 공간 선반'));
  assert.equal(await crosspost.fillTitles(), 0, '한 번만 지음');
  assert.ok(db.one("SELECT id FROM budget_ledger WHERE note = '인포크 목록 제목 짓기' AND product_id = ?", pid), '비용 기록');
  // 직접 고치기
  it = crosspost.setTitle(OWNER, igp.id, '  콘센트 위 선반 거치대  ');
  assert.equal(it.title, '181. 콘센트 위 선반 거치대');
  assert.equal(it.title_source, 'user');
  assert.throws(() => crosspost.setTitle(OWNER, igp.id, ' '), (e) => e.code === 'VALIDATION');
  assert.equal(igcaption.cleanLinkTitle('아주 긴 제목 '.repeat(8)).length <= igcaption.TITLE_MAX, true, '30자 안에서 단어 단위로 자름');

  const C = { ...crosspost.COMMENT };
  Object.assign(crosspost.COMMENT, { waitMs: 0, checkMs: 0 });
  Object.assign(publisher.COMMENT, { waitMs: 0, checkMs: 0 });
  const seen = { igImage: null, igCaption: null, igComment: null, fbPhoto: null, fbMessage: null, fbComment: null };
  const form = (o) => new URLSearchParams(o.body || '');
  const m = mockFetch([
    // Threads (본문 + 댓글)
    [(u, o) => /graph\.threads\.net.*\/777\/threads\?/.test(u) && o.method === 'POST', (u) => json(200, { id: new URL(u).searchParams.get('reply_to_id') ? 'TC1' : 'TH1' })],
    [/graph\.threads\.net.*\/(TH1|TC1)\?fields=id%2Cstatus/, () => json(200, { status: 'FINISHED' })],
    [/graph\.threads\.net.*threads_publish\?creation_id=TH1/, () => json(200, { id: 'TPOST1' })],
    [/graph\.threads\.net.*threads_publish\?creation_id=TC1/, () => json(200, { id: 'TREPLY1' })],
    [/graph\.threads\.net.*TPOST1\?/, () => json(200, { id: 'TPOST1', permalink: 'https://www.threads.net/@x/post/1' })],
    // 인스타그램
    [(u, o) => /graph\.instagram\.com.*\/me\/media\?/.test(u) && o.method === 'POST', (u, o) => { const f = form(o); seen.igImage = f.get('image_url'); seen.igCaption = f.get('caption'); return json(200, { id: 'IGC1' }); }],
    [/graph\.instagram\.com.*\/IGC1\?fields=status_code/, () => json(200, { status_code: 'FINISHED' })],
    [/graph\.instagram\.com.*\/me\/media_publish/, (u, o) => { assert.equal(form(o).get('creation_id'), 'IGC1'); return json(200, { id: '18000000000000001' }); }],
    [/graph\.instagram\.com.*\/18000000000000001\?fields=id%2Cpermalink/, () => json(200, { id: '18000000000000001', permalink: 'https://www.instagram.com/p/ABC/' })],
    [/graph\.instagram\.com.*\/18000000000000001\/comments/, (u, o) => { seen.igComment = form(o).get('message'); return json(200, { id: 'IGCOMMENT1' }); }],
    // 페이스북
    [/graph\.facebook\.com.*\/5550001\/photos/, (u, o) => { const f = form(o); seen.fbPhoto = f.get('url'); seen.fbMessage = f.get('caption'); assert.equal(new URL(u).searchParams.get('access_token'), FB_PAGE); return json(200, { id: 'PH1', post_id: '5550001_777' }); }],
    [/graph\.facebook\.com.*\/5550001_777\?fields=permalink_url/, () => json(200, { permalink_url: 'https://www.facebook.com/5550001/posts/777' })],
    [/graph\.facebook\.com.*\/5550001_777\/comments/, (u, o) => { seen.fbComment = form(o).get('message'); return json(200, { id: 'FBC1' }); }],
  ]);
  for (let i = 0; i < 4; i++) { await publisher.tick(); await crosspost.tick(); }
  m.restore();
  Object.assign(crosspost.COMMENT, C);
  const kids = crosspost.childrenOf([job.id]).get(job.id);
  const igDone = kids.find((x) => x.platform === 'instagram');
  const fbDone = kids.find((x) => x.platform === 'facebook');
  assert.equal(publisher.getOwned(OWNER, job.id).publication_status, 'published');
  assert.equal(igDone.status, 'published', igDone.last_error_message);
  assert.equal(igDone.permalink, 'https://www.instagram.com/p/ABC/');
  assert.equal(igDone.comment_id, 'IGCOMMENT1');
  assert.equal(seen.igCaption, igp.caption, '인스타그램 본문 (번호 들어간)');
  assert.equal(seen.igComment, igp.comment_text, '인스타그램 고정 댓글');
  assert.ok(!/link\.coupang/.test(seen.igCaption + seen.igComment), '인스타그램에는 링크 없음');
  // 인스타그램 사진: 4:5 JPEG 로 따로 만든 파일 (게시 목록에는 안 넣음)
  const derived = db.one("SELECT * FROM media_assets WHERE product_id = ? AND rights_note LIKE '소재 #%인스타그램용%'", pid);
  assert.ok(derived, '인스타그램용 사진');
  assert.equal(derived.mime, 'image/jpeg');
  assert.equal(`${derived.width}x${derived.height}`, '1080x1350');
  assert.equal(derived.include_in_post, 0);
  assert.equal(derived.rights_status, 'owned', '권리 정보 그대로');
  assert.match(seen.igImage, /^https:\/\/autopilot\.example\.com\/m\//);
  assert.equal(require('../server/security').verifyMediaToken(seen.igImage.split('/m/')[1]), derived.id);
  // 페이스북: Threads 본문 그대로 + Threads 첫 댓글(링크·광고 표시)
  assert.equal(fbDone.status, 'published', fbDone.last_error_message);
  assert.equal(seen.fbMessage, base.post_text);
  assert.equal(require('../server/security').verifyMediaToken(seen.fbPhoto.split('/m/')[1]), img, '페이스북은 PNG 그대로');
  assert.equal(seen.fbComment, base.comment_text);
  assert.equal(fbDone.permalink, 'https://www.facebook.com/5550001/posts/777');
  // 예약 목록에 함께 표시
  const listed = publisher.list(OWNER).find((x) => x.id === job.id);
  assert.deepEqual(listed.platforms.map((x) => x.platform).sort(), ['facebook', 'instagram']);
  // 인포크: 게시물 주소와 함께, 등록 완료
  let item = crosspost.inpockList(OWNER)[0];
  assert.equal(item.permalink, 'https://www.instagram.com/p/ABC/');
  item = crosspost.inpockDone(OWNER, item.id, true);
  assert.equal(item.inpock_status, 'done');
  assert.equal(crosspost.inpockList(OWNER).length, 0);
  assert.equal(crosspost.inpockList(OWNER, { all: true }).length, 1);
  assert.throws(() => crosspost.inpockDone(OWNER + 1, item.id), (e) => e.code === 'NOT_FOUND');
});

test('영상이 있으면 인스타그램 릴스, 처리 대기 후 게시 · 응답 유실은 확인 필요(재게시 안 함) · Threads 예약 취소 시 함께 취소 · 미디어 바꾸면 다시', async () => {
  const pid = product('릴스 상품');
  const vid = (await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, 'v.mp4', { size: '360x640', seconds: 3 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' })).id;
  const img = await image(pid, 'p2.png', 'blue', '800x800');
  const ig = social.list(OWNER, 'instagram')[0];
  const fb = social.list(OWNER, 'facebook')[0];
  const caption = igcaption.assemble({ hook: '이게 된다고요? 😳', empathy: '공감', intro: '소개', features: ['특징 하나', '특징 둘'], checklist: ['하나', '둘', '셋'], closing: '마무리', hashtags: ['살림'] }, ig.settings, { disclosure: DISC });
  const later = new Date(Date.now() + 3600000).toISOString();
  const job = publisher.schedule(OWNER, pid, { scheduled_at: later, media_asset_ids: [img, vid], post_text: '릴스 본문', comment_text: `링크 ${LINK}\n${DISC}`, targets: { instagram: { account_id: ig.id, caption }, facebook: { account_id: fb.id } } });
  assert.equal(job.platforms.find((x) => x.platform === 'instagram').link_no, 182);
  // 시간 전에는 아무것도 안 함
  let m = mockFetch([[/./, (u) => { throw new Error(`호출되면 안 됨 ${u}`); }]]);
  await crosspost.tick();
  m.restore();
  // 미디어를 바꾸면 만들어 둔 컨테이너를 버림
  const igRow = () => db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job.id);
  db.run("UPDATE platform_posts SET containers = '{\"reel\":\"OLD\"}' WHERE id = ?", igRow().id);
  await publisher.edit(OWNER, job.id, { media_asset_ids: [vid] });
  assert.equal(igRow().containers, '{}');
  // Threads 예약을 다시 시간 전으로 두고 게시 시각으로
  db.run('UPDATE publication_jobs SET scheduled_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), job.id);
  Object.assign(crosspost.COMMENT, { checkMs: 0 });
  let status = 'IN_PROGRESS';
  let reelParams = null; let igPublishes = 0; let fbVideoUrl = '';
  m = mockFetch([
    [(u, o) => /graph\.instagram\.com.*\/me\/media\?/.test(u) && o.method === 'POST', (u, o) => { reelParams = Object.fromEntries(new URLSearchParams(o.body)); return json(200, { id: 'REEL1' }); }],
    [/graph\.instagram\.com.*\/REEL1\?fields=status_code/, () => json(200, { status_code: status })],
    [/graph\.instagram\.com.*\/me\/media_publish/, () => { igPublishes++; throw new TypeError('fetch failed'); }],
    [/graph\.facebook\.com.*\/5550001\/videos/, (u, o) => { const f = new URLSearchParams(o.body); assert.equal(f.get('description'), '릴스 본문'); assert.match(f.get('file_url'), /\/m\//); fbVideoUrl = f.get('file_url'); return json(200, { id: 'FBV1' }); }],
    [/graph\.facebook\.com.*\/FBV1\?fields=permalink_url/, () => json(200, { permalink_url: '/reel/FBV1' })],
    [/graph\.facebook\.com.*\/FBV1\/comments/, () => json(200, { id: 'FBVC1' })],
  ]);
  await crosspost.tick(); // 릴스 컨테이너 생성 → 처리 대기 · 페이스북 영상 게시
  assert.equal(igRow().status, 'waiting_media');
  assert.equal(reelParams.media_type, 'REELS');
  assert.equal(reelParams.share_to_feed, 'true');
  assert.equal(reelParams.caption, igRow().caption);
  // 공통 영상(2026-12-16): 인스타그램·페이스북이 같은 "타이틀 사본"을 쓴다 (영상 내내)
  const reelId = require('../server/security').verifyMediaToken(reelParams.video_url.split('/m/')[1]);
  assert.notEqual(reelId, vid, '타이틀 사본');
  assert.equal(require('../server/security').verifyMediaToken(fbVideoUrl.split('/m/')[1]), reelId, '페이스북도 같은 타이틀 사본');
  const reelAsset = db.one('SELECT * FROM media_assets WHERE id = ?', reelId);
  assert.ok(reelAsset.rights_note.startsWith(`소재 #${vid}(`) && reelAsset.rights_note.includes('공통 영상 타이틀') && reelAsset.rights_note.includes('"이게 된다고요?"'), reelAsset.rights_note);
  assert.equal(reelAsset.include_in_post, 0, '게시 목록에는 안 넣음');
  assert.equal(reelAsset.audio, 'silent', '무음 소리 트랙 그대로');
  assert.equal(JSON.parse(igRow().containers).reel_title, '이게 된다고요?');
  assert.equal((await crosspost.igVideo(crosspost.decorate(igRow()), db.one('SELECT * FROM media_assets WHERE id = ?', vid))).id, reelId, '같은 타이틀이면 만든 사본 다시 씀');
  await crosspost.tick(); // 아직 처리 중
  assert.equal(igRow().status, 'waiting_media');
  status = 'FINISHED';
  await crosspost.tick(); // 게시 요청 → 응답 유실 → 확인 필요
  m.restore();
  assert.equal(igRow().status, 'verify_needed');
  assert.equal(igPublishes, 1);
  await crosspost.tick();
  assert.equal(igPublishes, 1, '자동 재게시 없음');
  const fbRow = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'facebook'", job.id);
  assert.equal(fbRow.platform_post_id, 'FBV1');
  assert.equal(fbRow.permalink, 'https://www.facebook.com/reel/FBV1');
  // 사용자가 확인: 올라가 있음
  const done = crosspost.resolveVerify(OWNER, igRow().id, { published: true, post_url: 'https://www.instagram.com/reel/X/' });
  assert.equal(done.status, 'published');

  // 취소 함께: 새 예약 → Threads 취소 → 인스타그램·페이스북도 취소, 인포크 등록할 것에서도 빠짐
  const pid2 = product('취소 상품');
  const img2 = await image(pid2, 'p3.png', 'yellow', '1080x1080');
  const job2 = publisher.schedule(OWNER, pid2, { scheduled_at: later, media_asset_ids: [img2], post_text: '취소될 글', comment_text: `링크 ${LINK}\n${DISC}`, targets: { instagram: { account_id: ig.id, caption }, facebook: { account_id: fb.id } } });
  const before = crosspost.inpockList(OWNER).length;
  publisher.cancel(OWNER, job2.id);
  const kids = crosspost.childrenOf([job2.id]).get(job2.id);
  assert.deepEqual(kids.map((x) => x.status), ['cancelled', 'cancelled']);
  assert.equal(crosspost.inpockList(OWNER).length, before - 1);
  m = mockFetch([[/./, (u) => { throw new Error(`호출되면 안 됨 ${u}`); }]]);
  db.run('UPDATE publication_jobs SET scheduled_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), job2.id);
  await crosspost.tick();
  m.restore();

  // 예약 수정에서 함께 올리기 바꾸기: 페이스북 끄기 · 인스타그램 본문 바꾸기(번호 유지)
  const job3 = publisher.schedule(OWNER, pid2, { scheduled_at: later, media_asset_ids: [img2], post_text: '수정할 글', comment_text: `링크 ${LINK}\n${DISC}`, targets: { instagram: { account_id: ig.id, caption }, facebook: { account_id: fb.id } } });
  const no = job3.platforms.find((x) => x.platform === 'instagram').link_no;
  const out = crosspost.updateFor(OWNER, job3.id, { facebook: { enabled: false }, instagram: { account_id: ig.id, caption: caption.replace('이게 된다고요?', '이게 정말 된다고요?') } });
  assert.equal(out.find((x) => x.platform === 'facebook').status, 'cancelled');
  const igx = out.find((x) => x.platform === 'instagram');
  assert.equal(igx.link_no, no, '같은 계정이면 번호 그대로');
  assert.match(igx.caption, new RegExp(`프로필링크 ${no}번에`));
  assert.match(igx.caption, /이게 정말 된다고요/);
  // 인스타그램 본문만 고치기
  const ed = crosspost.editCaption(OWNER, igx.id, igx.caption.replace('마무리', '새 마무리'));
  assert.match(ed.caption, /새 마무리/);
  assert.throws(() => crosspost.editCaption(OWNER, igx.id, ed.caption.replace(DISC, '')), (e) => e.code === 'DISCLOSURE_MISSING');
  // 예약이 있는 계정은 삭제 못 함
  assert.throws(() => social.remove(OWNER, ig.id), (e) => e.code === 'CONFLICT');
});

test('인스타그램 토큰 자동 갱신 · 게시 중 토큰 만료면 계정 오류 표시 · API 경로', async () => {
  const ig = social.list(OWNER, 'instagram')[0];
  db.run('UPDATE social_accounts SET meta = ? WHERE id = ?', JSON.stringify({ token_expires_at: new Date(Date.now() + 3 * 86400000).toISOString(), token_set_at: new Date(Date.now() - 50 * 86400000).toISOString() }), ig.id);
  const m = mockFetch([[/graph\.instagram\.com\/refresh_access_token\?grant_type=ig_refresh_token/, () => json(200, { access_token: `${IG_TOKEN}NEW`, expires_in: 5184000 })]]);
  await social.refreshDue(() => {});
  m.restore();
  assert.equal(social.resolve(OWNER, ig.id).access_token, `${IG_TOKEN}NEW`);
  assert.ok(Date.parse(social.getOwned(OWNER, ig.id).token_expires_at) > Date.now() + 50 * 86400000);

  const pid = product('만료 상품');
  const img = await image(pid, 'p4.png', 'white', '1080x1350');
  const caption = igcaption.assemble({ hook: '첫 줄 😳', empathy: '공감', intro: '소개', features: ['특징 하나', '특징 둘'], checklist: ['하나', '둘', '셋'], closing: '마무리', hashtags: [] }, ig.settings, { disclosure: DISC });
  const job = publisher.schedule(OWNER, pid, { scheduled_at: new Date(Date.now() + 3600000).toISOString(), media_asset_ids: [img], post_text: '본문', comment_text: `링크 ${LINK}\n${DISC}`, targets: { instagram: { account_id: ig.id, caption } } });
  db.run('UPDATE publication_jobs SET scheduled_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), job.id);
  const m2 = mockFetch([[/graph\.instagram\.com/, () => json(400, { error: { message: 'Error validating access token', type: 'OAuthException', code: 190 } })]]);
  await crosspost.tick();
  m2.restore();
  const row = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job.id);
  assert.equal(row.status, 'failed');
  assert.equal(row.last_error_code, 'PROVIDER_AUTH_FAILED');
  assert.equal(social.getOwned(OWNER, ig.id).status, 'error', '계정에 토큰 문제 표시');
  // 1080x1350 JPEG 가 아닌 PNG 라 변환본을 만들었는지 (4:5 지만 PNG)
  assert.ok(db.one("SELECT id FROM media_assets WHERE product_id = ? AND rights_note LIKE '소재 #%인스타그램용 1080x1350%'", pid));
  // 재시도 → 다시 예약됨
  assert.equal(crosspost.retry(OWNER, row.id).status, 'scheduled');

  // API 경로 (로그인 필요)
  const app = require('../server/app').createApp();
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const res = await global.fetch(`http://127.0.0.1:${port}/api/social-accounts`);
    assert.equal(res.status, 401);
    const res2 = await global.fetch(`http://127.0.0.1:${port}/api/inpock`);
    assert.equal(res2.status, 401);
  } finally { server.close(); }
});

test('릴스 첫 1초 타이틀: 다듬기·줄 나누기·자동 문구, 고른 위치에 띠 없이 1초만', async () => {
  const rt = require('../server/services/reeltitle');
  assert.equal(rt.clean('  "이게 된다고요? 😳"  '), '이게 된다고요?', '따옴표·이모지 빼기');
  assert.equal([...rt.clean('가'.repeat(40)).replace(/\n/g, '')].length, 24, '최대 24자');
  assert.equal(rt.clean('첫 줄\n둘째 줄\n셋째 줄'), '첫 줄\n둘째 줄', '최대 2줄');
  assert.deepEqual(rt.lines('콘센트 위 자투리 공간 수납템'), ['콘센트 위 자투리', '공간 수납템'], '길면 가운데 가까운 띄어쓰기에서');
  assert.deepEqual(rt.lines('물세척 매트'), ['물세척 매트']);
  assert.equal(rt.fromName('[무료배송] 실리콘 냉장고 선반 매트 4P 세트 (투명)'), '실리콘 냉장고 선반 매트 4P 세트');
  assert.equal(rt.fromCaption('이게 된다고요? 😳\n\n본문'), '이게 된다고요?');
  assert.equal(rt.fromCaption('냉장고 선반 닦다가 허리 나갈 뻔한 적 있죠? 😳\n본문'), '', '첫 줄이 길면 쓰지 않음');
  assert.equal(rt.fromCaption(`${DISC}\n짧은 첫 줄`, [DISC]), '짧은 첫 줄', '광고 표시 줄은 건너뜀');
  // 스타일: 모르는 값은 기본(중앙·흰 글씨 검은 윤곽·둥근체), 계정 기본을 바탕으로
  assert.deepEqual(rt.style(null), { pos: 'center', color: 'white', font: 'round' });
  assert.deepEqual(rt.style('{"pos":"top","color":"zzz"}', { color: 'yellow', font: 'bold' }), { pos: 'top', color: 'yellow', font: 'bold' });
  assert.deepEqual(Object.keys(rt.STYLES.colors), ['white', 'black', 'blue', 'yellow', 'red', 'sky'], '색 6가지 (사용자 지정 순서)');
  assert.deepEqual(rt.STYLES.colors.yellow, { label: '검정 글씨 · 노란색 윤곽선', fill: '#000000', line: '#FFE600' });
  assert.deepEqual(Object.keys(rt.STYLES.positions), ['top', 'center', 'bottom']);
  // 글꼴: 고른 글꼴에 없는 글자가 있으면 그 타이틀만 나눔 글꼴로
  assert.equal(rt.fontFor('round', ['콘센트 위 자투리']).key, 'round');
  assert.equal(rt.fontFor('bold', ['콘센트 위 자투리']).key, 'bold');
  assert.equal(rt.fontFor('round', ['똠얌꿍 뷁']).key, 'fallback');
  const big = rt.layout(['콘센트 위 자투리'], 1080, 1920, { adv: rt.fontFor('round', ['콘센트 위 자투리']).adv });
  assert.ok(big.px >= 120 && big.stroke >= 12, `크고 두꺼운 윤곽선 (${big.px}px, ${big.stroke}px)`);
  const lays = ['top', 'center', 'bottom'].map((pos) => rt.layout(['한 줄', '두 줄'], 1080, 1920, { pos }));
  const tops = lays.map((l) => l.top);
  const end = lays[2].top + lays[2].lh * 2;
  assert.ok(tops[0] < tops[1] && tops[1] < tops[2] && tops[0] > 1920 * 0.125 && end < 1920 * 0.875, `상단 < 중앙 < 하단, 프로필 격자(가운데 3:4) 칸 안 (${tops}, ${end})`);
  // 실제 영상: 0.3초엔 고른 위치가 바뀌고(다른 곳·띠 자리는 그대로), 1.5초엔 원본 그대로
  const path = require('node:path');
  makeVideo(dir, 'rt-src.mp4', { size: '360x640', seconds: 2 });
  const src = path.join(dir, 'rt-src.mp4');
  const out = path.join(dir, 'rt-out.mp4');
  const info = await rt.apply(src, out, '콘센트 위 자투리 공간 수납템', { pos: 'top', color: 'yellow', font: 'bold' });
  assert.deepEqual(info.lines, ['콘센트 위 자투리', '공간 수납템']);
  assert.deepEqual(info.style, { pos: 'top', color: 'yellow', font: 'bold' });
  assert.equal(info.font, 'bold');
  const ffmpeg = require('../server/services/ffmpeg');
  const grab = async (f, t, y) => ffmpeg.ff(['-ss', String(t), '-i', f, '-frames:v', '1', '-vf', `crop=iw*0.6:ih*0.1:iw*0.2:ih*${y},scale=32:8,format=gray`, '-f', 'rawvideo', 'pipe:1'], { binary: true });
  const diff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
  assert.ok(diff(await grab(src, 0.3, 0.2), await grab(out, 0.3, 0.2)) > 20, '첫 1초: 상단에 타이틀');
  assert.ok(diff(await grab(src, 0.3, 0.6), await grab(out, 0.3, 0.6)) < 6, '아래쪽은 그대로 (검은 띠 없음)');
  assert.ok(diff(await grab(src, 1.5, 0.2), await grab(out, 1.5, 0.2)) < 6, '1초 뒤: 타이틀 없음');
  // 노란 윤곽선: 상단 칸에 노란색(빨강·초록 높고 파랑 낮음) 픽셀 · 검정 글씨 · 윤곽선 바깥 어두운 번짐
  const rgb = await ffmpeg.ff(['-ss', '0.3', '-i', out, '-frames:v', '1', '-vf', 'crop=iw*0.8:ih*0.14:iw*0.1:ih*0.18', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { binary: true });
  let yellow = 0;
  for (let i = 0; i < rgb.length; i += 3) if (rgb[i] > 200 && rgb[i + 1] > 180 && rgb[i + 2] < 120) yellow++;
  assert.ok(yellow > 200, `노란 윤곽선 (${yellow})`);
  assert.equal(Math.round((await ffmpeg.probe(out)).duration), Math.round((await ffmpeg.probe(src)).duration), '길이 그대로');
  assert.equal(await rt.apply(src, path.join(dir, 'none.mp4'), '  '), null, '타이틀이 없으면 만들지 않음');
});

test('릴스 타이틀: 상품명 나열 대신 후킹(어그로) 타이틀 추천 · 과장·써 본 척 거르기 · 게시 전에 비어 있으면 한 번 채움', async () => {
  const rh = require('../server/services/reelhook');
  const NAME = '무선 리모컨 전동 접이식 소파베드';
  assert.equal(rh.nameLike(NAME, `${NAME} 1인용 (그레이)`), true, '상품명 그대로');
  assert.equal(rh.nameLike('전동 소파베드', NAME), true, '상품명 단어만');
  assert.equal(rh.nameLike('리모컨 하나로 침대 변신', NAME), false, '후킹형');
  assert.equal(rh.nameLike('이게 소파라고요?', NAME), false);
  assert.deepEqual(rh.titleIssues('최저가 소파베드 끝판왕', { name: NAME }), ['근거 없는 과장']);
  assert.ok(rh.titleIssues('이게 진짜 소파라고요?? 이거 실화인가요 대박', { name: NAME }).length >= 2, '20자 넘음 · 물음표 여러 개');
  assert.ok(rh.titleIssues('써 보니 침대가 필요 없음', { name: NAME }).includes('써 본 것처럼 보이는 표현'));
  assert.deepEqual(rh.titleIssues('써 보니 침대가 필요 없음', { name: NAME, actuallyUsed: true }), [], '써 봤으면 괜찮음');
  assert.ok(rh.TITLE_HOOKS.length >= 8 && rh.rulesPrompt().includes('상품명·스펙을 늘어놓지 않기'));

  const pid = product(NAME);
  db.run('UPDATE products SET draft = ? WHERE id = ?', JSON.stringify({ ig: { caption: '본문 그대로', comment_text: '댓글' }, post_text: '퇴근하고 거실 소파에 누웠다가 리모컨 하나로 침대 됨' }), pid);
  let calls = 0; let prompt = '';
  let m = mockFetch([[/generativelanguage\.googleapis\.com/, (u, o) => {
    calls++; prompt = JSON.stringify(JSON.parse(o.body));
    return geminiReply({ titles: [
      { text: NAME, type: 'misbelief' }, { text: '이게 소파라고요?', type: 'misbelief' }, { text: '역대급 소파베드', type: 'transform' },
      { text: '버튼 하나로 소파가 침대로', type: 'transform' }, { text: '원룸에 침대 들이지 마세요', type: 'reverse_warn' }, { text: '이게 소파라고요?', type: 'found' },
    ] });
  }]]);
  const r = await rh.suggest(OWNER, pid, { n: 5 });
  m.restore();
  assert.equal(calls, 1, '통과한 후보가 2개 이상이면 다시 부르지 않음');
  assert.match(prompt, /상품명·스펙을 늘어놓지 않기/);
  assert.match(prompt, /착각 반전/);
  assert.match(prompt, /리모컨 하나로 침대 됨/, 'Threads 글 장면 참고');
  assert.deepEqual(r.titles.map((t) => t.text), ['이게 소파라고요?', '버튼 하나로 소파가 침대로', '원룸에 침대 들이지 마세요'], '상품명 나열·과장·겹침 빼기');
  assert.equal(r.titles[0].type_label, '착각 반전');
  const d = JSON.parse(db.one('SELECT draft FROM products WHERE id = ?', pid).draft);
  assert.equal(d.ig.reel_title, '이게 소파라고요?');
  assert.equal(d.ig.reel_title_kind, 'hook');
  assert.equal(d.ig.caption, '본문 그대로', '인스타그램 본문·댓글은 그대로');
  assert.equal(d.post_text, '퇴근하고 거실 소파에 누웠다가 리모컨 하나로 침대 됨');
  assert.ok(db.one("SELECT id FROM budget_ledger WHERE product_id = ? AND note = '릴스 타이틀 추천'", pid), '비용 기록');

  // 전부 규칙에 안 맞으면 이유를 알려 주고 한 번 다시
  calls = 0;
  m = mockFetch([[/generativelanguage\.googleapis\.com/, (u, o) => {
    calls++; prompt = JSON.stringify(JSON.parse(o.body));
    return geminiReply({ titles: calls === 1 ? [{ text: '전동 접이식 소파베드', type: 'transform' }] : [{ text: '누르면 침대 되는 소파', type: 'transform' }, { text: '좁은 방은 이게 정답', type: 'our_way' }] });
  }]]);
  const r2 = await rh.suggest(OWNER, pid, { n: 3, avoid: ['이게 소파라고요?'] });
  m.restore();
  assert.equal(calls, 2);
  assert.match(prompt, /전동 접이식 소파베드 \(상품명 나열\)/, '뺀 이유를 알려 줌');
  assert.match(prompt, /이미 본 후보/);
  assert.deepEqual(r2.titles.map((t) => t.text), ['누르면 침대 되는 소파', '좁은 방은 이게 정답']);

  // 게시 전: 타이틀을 비워 둔 예약이 상품명으로 들어갈 참이면 한 번 추천받아 채움 (예전 규칙 AI 타이틀이 상품명 나열이어도)
  const pid2 = product(NAME);
  db.run('UPDATE products SET draft = ? WHERE id = ?', JSON.stringify({ ig: { reel_title: '무선 리모컨 전동 소파베드' } }), pid2);
  const vid = (await assets.saveBuffer({ ownerId: OWNER, productId: pid2, buffer: makeVideo(dir, 'hook.mp4', { size: '360x640', seconds: 2 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' })).id;
  const ig = social.list(OWNER, 'instagram')[0];
  const caption = igcaption.assemble({ hook: '리모컨 하나 눌렀을 뿐인데 거실이 이렇게 달라지네요 😳', empathy: '공감', intro: '소개', features: ['특징 하나', '특징 둘'], checklist: ['하나', '둘', '셋'], closing: '마무리', hashtags: ['소파베드'] }, ig.settings, { disclosure: DISC });
  const job = publisher.schedule(OWNER, pid2, { scheduled_at: new Date(Date.now() + 3600000).toISOString(), media_asset_ids: [vid], post_text: '소파베드 본문', comment_text: `링크 ${LINK}\n${DISC}`, targets: { instagram: { account_id: ig.id, caption } } });
  const row = () => db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job.id);
  assert.equal(crosspost.reelTitleFor(row()), require('../server/services/reeltitle').fromName(NAME), '지금은 상품명이 될 참');
  calls = 0;
  m = mockFetch([[/generativelanguage\.googleapis\.com/, () => { calls++; return geminiReply({ titles: [{ text: '손 안 대고 침대 변신', type: 'transform' }, { text: '이게 소파라고요?', type: 'misbelief' }] }); }]]);
  assert.equal(await crosspost.prepareReels({ hours: 2 }), 1);
  m.restore();
  assert.equal(calls, 1);
  assert.equal(crosspost.reelTitleFor(row()), '손 안 대고 침대 변신');
  assert.ok(db.one("SELECT id FROM media_assets WHERE product_id = ? AND rights_note LIKE '%\"손 안 대고 침대 변신\"%'", pid2), '후킹 타이틀로 사본');
  // 직접 쓴 타이틀은 그대로 (추천 안 함)
  db.run("UPDATE platform_posts SET video_title = '내가 쓴 타이틀' WHERE id = ?", row().id);
  m = mockFetch([[/./, (u) => { throw new Error(`호출되면 안 됨 ${u}`); }]]);
  assert.equal(crosspost.reelTitleFor(row()), '내가 쓴 타이틀');
  m.restore();
  await publisher.cancel(OWNER, job.id); // 뒤 테스트의 작업 루프에 끼지 않게
  assert.equal(row().status, 'cancelled');
});

test('릴스 타이틀 미리보기 그림: 영상과 같은 필터로 그린 투명 PNG (휴대폰 강제 다크 모드에도 색 그대로)', async () => {
  const rt = require('../server/services/reeltitle');
  const path = require('node:path');
  assert.deepEqual(rt.previewSize(1080, 1920), { w: 540, h: 960 });
  assert.deepEqual(rt.previewSize(1080, 1350), { w: 540, h: 676 });
  assert.deepEqual(rt.previewSize('x', null), { w: 540, h: 960 }, '모르면 9:16');
  const png = await rt.renderPng('콘센트 위\n미니 선반', { pos: 'center', color: 'red', font: 'round' }, { width: 9, height: 16 });
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  assert.equal(png.readUInt32BE(16), 540);
  assert.equal(png.readUInt32BE(20), 960);
  assert.equal(png[25], 6, 'RGBA (투명 배경)');
  const f = path.join(dir, 'rt-pv.png');
  require('node:fs').writeFileSync(f, png);
  const ffmpeg = require('../server/services/ffmpeg');
  const px = await ffmpeg.ff(['-i', f, '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], { binary: true });
  const at = (x, y) => { const i = (y * 540 + x) * 4; return [...px.subarray(i, i + 4)]; };
  assert.equal(at(5, 5)[3], 0, '타이틀 밖은 투명');
  assert.equal(at(270, 100)[3], 0, '위쪽도 투명 (중앙 위치)');
  let red = 0; let white = 0;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 250) continue;
    if (px[i] > 220 && px[i + 1] < 80 && px[i + 2] < 80) red++;
    if (px[i] > 240 && px[i + 1] > 240 && px[i + 2] > 240) white++;
  }
  assert.ok(red > 1000 && white > 1000, `흰 글씨 + 빨간 윤곽선 (${white}, ${red})`);
  const sw = await rt.renderPng('', { color: 'sky', font: 'bold' }, { swatch: true });
  assert.equal(sw.readUInt32BE(16), 128, '색 견본은 "가" 한 글자 128px');
  assert.equal(await rt.renderPng('   ', {}, {}), null);
  assert.equal(await rt.renderPng('콘센트 위\n미니 선반', { pos: 'center', color: 'red', font: 'round' }, { width: 9, height: 16 }), png, '같은 요청은 캐시');

  const app = require('../server/app').createApp();
  const server = app.listen(0);
  try {
    const res = await global.fetch(`http://127.0.0.1:${server.address().port}/api/reel-title.png?t=a`);
    assert.equal(res.status, 401, '로그인 필요');
  } finally { server.close(); }
});

test('릴스 타이틀 스타일: 예약에 저장 · 계정에 기억해 다음 기본으로 · 스타일이 다르면 사본을 새로 만듦', async () => {
  const pid = product('스타일 상품');
  const vid = (await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, 'sv.mp4', { size: '360x640', seconds: 2 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' })).id;
  const ig = social.list(OWNER, 'instagram')[0];
  const caption = igcaption.assemble({ hook: '이거 하나로 끝', empathy: '공감', intro: '소개', features: ['특징 하나', '특징 둘'], checklist: ['하나', '둘', '셋'], closing: '마무리', hashtags: ['살림'] }, ig.settings, { disclosure: DISC });
  const later = new Date(Date.now() + 7200000).toISOString();
  const style = { pos: 'bottom', color: 'red', font: 'bold' };
  const job = publisher.schedule(OWNER, pid, { scheduled_at: later, media_asset_ids: [vid], post_text: '스타일 본문', comment_text: `링크 ${LINK}\n${DISC}`, targets: { instagram: { account_id: ig.id, caption, video_title: '자투리 수납', video_title_style: { ...style, junk: 1 } } } });
  const row = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job.id);
  assert.deepEqual(JSON.parse(row.video_title_style), style, '고른 스타일 저장 (모르는 값은 버림)');
  assert.deepEqual(job.platforms.find((x) => x.platform === 'instagram').reel_title_style, style);
  assert.deepEqual(social.getOwned(OWNER, ig.id).settings.reel_title_style, style, '계정에 기억');
  // 다음 예약은 스타일을 보내지 않아도 계정에 기억한 것
  const job2 = publisher.schedule(OWNER, pid, { scheduled_at: new Date(Date.now() + 9000000).toISOString(), media_asset_ids: [vid], post_text: '스타일 본문 둘', comment_text: `링크 ${LINK}\n${DISC}`, targets: { instagram: { account_id: ig.id, caption, video_title: '자투리 수납' } } });
  const row2 = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job2.id);
  assert.equal(row2.video_title_style, null);
  assert.deepEqual(crosspost.decorate(row2).reel_title_style, style, '계정 기본');
  // 같은 영상·같은 문구라도 스타일이 다르면 사본을 새로 만듦
  const src = db.one('SELECT * FROM media_assets WHERE id = ?', vid);
  const a = await crosspost.igVideo(crosspost.decorate(row), src);
  const b = await crosspost.igVideo({ ...crosspost.decorate(row), video_title_style: JSON.stringify({ pos: 'top', color: 'yellow', font: 'round' }) }, src);
  assert.notEqual(a.id, b.id, '스타일이 다르면 새 사본');
  assert.equal((await crosspost.igVideo(crosspost.decorate(row2), src)).id, a.id, '같은 문구·같은 스타일이면 다시 씀');
  assert.ok(db.one('SELECT rights_note FROM media_assets WHERE id = ?', a.id).rights_note.includes('[bottom-red-bold]'));
  // 계정 설정에서 직접 바꿀 수도 있음
  await social.update(OWNER, ig.id, { settings: { reel_title_style: { pos: 'top' } } });
  assert.deepEqual(social.getOwned(OWNER, ig.id).settings.reel_title_style, { pos: 'top', color: 'white', font: 'round' });
});

test('영상 타이틀: 세 플랫폼 같은 영상에 영상 내내 · 워터마크 자리 피하기 · 첫 줄 끝 이모지 1개', async () => {
  const rt = require('../server/services/reeltitle');
  const path = require('node:path');
  const ffmpeg = require('../server/services/ffmpeg');
  // 첫 줄 끝 이모지 1개 (2026-12-16): 없으면 문맥에 맞는 것 1개, 있으면 그대로(중복 금지), 여러 개면 첫 하나만
  assert.equal(igcaption.withHookEmoji('충전기가 이렇게 정리되네요'), '충전기가 이렇게 정리되네요 🔌');
  assert.equal(igcaption.withHookEmoji('욕실 배수구가 이렇게 깔끔해졌어요'), '욕실 배수구가 이렇게 깔끔해졌어요 🧼');
  assert.equal(igcaption.withHookEmoji('이게 된다고요? 😳'), '이게 된다고요? 😳', '이미 있으면 안 붙임');
  assert.equal(igcaption.withHookEmoji('이게 된다고요? 😳✨'), '이게 된다고요? 😳', '여러 개면 1개만');
  assert.equal(igcaption.withHookEmoji('아무 단서도 없는 문장'), '아무 단서도 없는 문장 ✨', '모르면 ✨');
  const cap = igcaption.assemble({ hook: '충전기 주변이 이렇게 달라지네요', empathy: '공감', intro: '소개', features: ['특징 하나', '특징 둘'], checklist: ['하나', '둘', '셋'], closing: '마무리', hashtags: ['충전기정리'] }, social.list(OWNER, 'instagram')[0].settings, { disclosure: DISC });
  assert.ok(!/🔌/u.test(cap.split('\n').find((l) => l.includes('충전기 주변이'))), '릴스 나레이션은 이모지 없이 담백하게');

  // 영상 내내: 시작 1초 뒤에도 타이틀이 남아 있다 (공통 영상)
  makeVideo(dir, 'ft-src.mp4', { size: '360x640', seconds: 3 });
  const src = path.join(dir, 'ft-src.mp4');
  const holdOut = path.join(dir, 'ft-hold.mp4');
  const info = await rt.apply(src, holdOut, '충전기 정리 선반', { pos: 'center', color: 'white', font: 'round' }, { hold: true });
  assert.equal(info.hold, true, '공통 영상은 영상 내내');
  assert.equal(info.seconds, null);
  const grab = async (f, t, y) => ffmpeg.ff(['-ss', String(t), '-i', f, '-frames:v', '1', '-vf', `crop=iw*0.6:ih*0.1:iw*0.2:ih*${y},scale=32:8,format=gray`, '-f', 'rawvideo', 'pipe:1'], { binary: true });
  const diff = (a, b) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
  assert.ok(diff(await grab(src, 0.3, 0.45), await grab(holdOut, 0.3, 0.45)) > 20, '시작에도 타이틀');
  assert.ok(diff(await grab(src, 2.5, 0.45), await grab(holdOut, 2.5, 0.45)) > 20, '끝까지 타이틀 (영상 내내)');

  // 워터마크가 가운데 아래에 있으면 타이틀은 그 자리를 피해 가운데로 (겹치지 않게)
  const bottom = rt.layout(['한 줄'], 720, 960, { pos: 'bottom' });
  const wmBox = { x: 300, y: bottom.box.y, w: 120, h: bottom.box.h };
  const lay = rt.layout(['한 줄'], 720, 960, { pos: 'bottom', avoid: [wmBox] });
  assert.notEqual(lay.pos, 'bottom', '워터마크 자리와 겹치면 다른 자리로');
  assert.ok(lay.box.y + lay.box.h < wmBox.y || lay.box.y > wmBox.y + wmBox.h, '겹치지 않음');
  assert.equal(rt.layout(['한 줄'], 720, 960, { pos: 'bottom' }).pos, 'bottom', '워터마크가 없으면 고른 자리 그대로');
});

test('공통 영상 + 사진: 스레드·페이스북은 영상 1 + 사진 1, 인스타그램은 영상만 · 페이스북 사진은 첫 댓글에', async () => {
  const pid = product('공통 영상 상품');
  const vid = (await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, 'cv.mp4', { size: '360x640', seconds: 2 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' })).id;
  const img = await image(pid, 'cv.png', 'red', '800x800');
  const ig = social.list(OWNER, 'instagram')[0];
  const fb = social.list(OWNER, 'facebook')[0];
  const caption = igcaption.assemble({ hook: '충전기 정리가 이렇게 쉬워졌어요', empathy: '공감', intro: '소개', features: ['특징 하나', '특징 둘'], checklist: ['하나', '둘', '셋'], closing: '마무리', hashtags: ['충전기정리'] }, ig.settings, { disclosure: DISC });
  const job = publisher.schedule(OWNER, pid, { scheduled_at: new Date(Date.now() - 1000).toISOString(), media_asset_ids: [img, vid], post_text: '공통 영상 본문',
    comment_text: `링크 ${LINK}\n${DISC}`, video_title: '충전기 정리 선반', video_title_style: { pos: 'top', color: 'white', font: 'round' },
    targets: { instagram: { account_id: ig.id, caption }, facebook: { account_id: fb.id } } });
  assert.equal(job.video_title, '충전기 정리 선반', '예약에 저장된 공통 타이틀');
  assert.deepEqual(JSON.parse(job.video_title_style), { pos: 'top', color: 'white', font: 'round' });
  const W = { ...crosspost.COMMENT };
  Object.assign(crosspost.COMMENT, { waitMs: 0, checkMs: 0 });
  let igParams = null; let fbVideo = ''; let fbComment = null;
  const m = mockFetch([
    [(u, o) => /graph\.instagram\.com.*\/me\/media\?/.test(u) && o.method === 'POST', (u, o) => { igParams = Object.fromEntries(new URLSearchParams(o.body)); return json(200, { id: 'REEL9' }); }],
    [/graph\.instagram\.com.*\/REEL9\?fields=status_code/, () => json(200, { status_code: 'FINISHED' })],
    [/graph\.instagram\.com.*\/me\/media_publish/, () => json(200, { id: 'IGP9' })],
    [/graph\.instagram\.com.*\/IGP9\?fields=permalink/, () => json(200, { permalink: 'https://www.instagram.com/reel/IGP9/' })],
    [/graph\.facebook\.com.*\/5550001\/videos/, (u, o) => { fbVideo = new URLSearchParams(o.body).get('file_url'); return json(200, { id: 'FBV9' }); }],
    [/graph\.facebook\.com.*\/FBV9\?fields=permalink_url/, () => json(200, { permalink_url: '/reel/FBV9' })],
    [/graph\.facebook\.com.*\/FBV9\/comments/, (u, o) => { fbComment = Object.fromEntries(new URLSearchParams(o.body)); return json(200, { id: 'FBVC9' }); }],
  ]);
  try {
    await crosspost.tick(); // 인스타그램 컨테이너 · 페이스북 영상 게시
    await crosspost.tick(); // 인스타그램 게시
    await crosspost.tick(); // 댓글 (페이스북 첫 댓글에 사진)
  } finally {
    Object.assign(crosspost.COMMENT, W);
    m.restore();
  }
  const sec = require('../server/security');
  const igAssetId = sec.verifyMediaToken(igParams.video_url.split('/m/')[1]);
  const fbAssetId = sec.verifyMediaToken(fbVideo.split('/m/')[1]);
  assert.equal(igParams.media_type, 'REELS', '인스타그램은 영상만');
  assert.notEqual(igAssetId, vid, '타이틀 사본');
  assert.equal(fbAssetId, igAssetId, '스레드·페이스북·인스타그램이 같은 타이틀 영상');
  const ta = db.one('SELECT * FROM media_assets WHERE id = ?', igAssetId);
  assert.match(ta.rights_note, /공통 영상 타이틀/);
  assert.match(ta.rights_note, /"충전기 정리 선반"/);
  assert.match(ta.rights_note, /\[top-white-round\]/, '고른 스타일로 그림');
  assert.ok(fbComment, '페이스북 첫 댓글');
  assert.match(fbComment.message, /link\.coupang\.com/, '첫 댓글에 쿠팡 링크');
  assert.equal(sec.verifyMediaToken(fbComment.attachment_url.split('/m/')[1]), img, '영상 게시물의 사진 1장은 첫 댓글에 (Meta 제약)');
  const igRow = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job.id);
  const fbRow = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'facebook'", job.id);
  assert.equal(fbRow.platform_post_id, 'FBV9');
  assert.ok(igRow.platform_post_id || igRow.status === 'publishing', igRow.last_error_message || igRow.status);
  // 스레드도 영상 1 + 사진 1 (같은 타이틀 영상) — 게시 미디어 구성
  const vp = require('../server/services/videotitle').mediaPlan(job);
  assert.deepEqual(vp.threads, [vid, img], '스레드: 첫 영상 + 첫 사진');
  assert.deepEqual(vp.instagram, [vid], '인스타그램: 영상만');
  await publisher.cancel(OWNER, job.id);
});

test('공통 영상 타이틀: 워터마크(모서리·가운데 아래)와 자리가 겹치지 않게 그린다 (영상 내내)', async () => {
  const wt = require('../server/services/videotitle');
  const wmsvc = require('../server/services/watermark');
  const rt = require('../server/services/reeltitle');
  const pid = product('워터마크 상품');
  const vid = (await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, 'wm.mp4', { size: '360x640', seconds: 2 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' })).id;
  const job = publisher.schedule(OWNER, pid, { scheduled_at: new Date(Date.now() + 3600000).toISOString(), media_asset_ids: [vid], post_text: '워터마크 본문',
    comment_text: `링크 ${LINK}\n${DISC}`, video_title: '워터마크 겹침 확인', video_title_style: { pos: 'bottom', color: 'white', font: 'round' } });
  wmsvc.save(OWNER, { enabled: true, text: '내 채널', position: 'bottom_center', size: 'large' });
  try {
    const boxes = wt.avoidRects(OWNER, 360, 640);
    assert.deepEqual(boxes[0], wmsvc.layout('bottom_center', '내 채널', 'large', 360, 640).box, '워터마크 글자 자리');
    const lay = rt.layout(rt.lines('워터마크 겹침 확인'), 360, 640, { pos: 'bottom', avoid: boxes });
    const wm = boxes[0];
    assert.ok(!(lay.box.y < wm.y + wm.h && wm.y < lay.box.y + lay.box.h), `타이틀과 워터마크가 위아래로 겹치지 않음 (${JSON.stringify(lay.box)} / ${JSON.stringify(wm)})`);
    const row = db.one('SELECT * FROM publication_jobs WHERE id = ?', job.id);
    const v = await wt.videoFor(row, db.one('SELECT * FROM media_assets WHERE id = ?', vid));
    assert.ok(v?.id, '타이틀 사본을 만듦');
    assert.match(db.one('SELECT rights_note FROM media_assets WHERE id = ?', v.id).rights_note, /공통 영상 타이틀/, '공통 영상 사본');
  } finally {
    wmsvc.save(OWNER, { enabled: false });
    await publisher.cancel(OWNER, job.id);
  }
});

test('영상 첫 썸네일 시점(thumb_sec): 인스타 릴스 thumb_offset(ms) · 스레드·페이스북은 지정 시점 앞프레임 사본 · 옵션 끄면 원래 영상', async () => {
  const pid = product('썸네일 지정 상품');
  const vid = (await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, 'thumb-src.mp4', { size: '360x640', seconds: 3 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' })).id;
  const saved = await assets.setThumbSec(OWNER, vid, 2.0);
  assert.equal(saved.thumb_sec, 2);
  assert.match(saved.thumb_url, /\?s=2$/, '썸네일 주소에 시점이 붙어 캐시가 갱신됨');
  const img = await image(pid, 'thumb-src.png', 'green', '800x800');
  const ig = social.list(OWNER, 'instagram')[0];
  const fb = social.list(OWNER, 'facebook')[0];
  const caption = igcaption.assemble({ hook: '현관 정리가 이렇게 쉬워졌어요', empathy: '공감', intro: '소개', features: ['특징 하나', '특징 둘'], checklist: ['하나', '둘', '셋'], closing: '마무리', hashtags: ['현관정리'] }, ig.settings, { disclosure: DISC });
  const job = publisher.schedule(OWNER, pid, { scheduled_at: new Date(Date.now() - 1000).toISOString(), media_asset_ids: [img, vid], post_text: '썸네일 지정 본문',
    comment_text: `링크 ${LINK}\n${DISC}`, video_title: '썸네일 확인 영상', video_title_style: { pos: 'top', color: 'white', font: 'round' },
    targets: { instagram: { account_id: ig.id, caption }, facebook: { account_id: fb.id } } });
  const W = { ...crosspost.COMMENT }; const WP = { ...publisher.COMMENT };
  Object.assign(crosspost.COMMENT, { waitMs: 0, checkMs: 0 });
  Object.assign(publisher.COMMENT, { waitMs: 0, checkMs: 0 });
  let igParams = null; let fbVideo = ''; let thVideo = '';
  const m = mockFetch([
    [(u, o) => /graph\.threads\.net.*\/777\/threads\?/.test(u) && o.method === 'POST', (u) => {
      const q = new URL(u).searchParams;
      if (q.get('video_url')) thVideo = q.get('video_url');
      return json(200, { id: q.get('reply_to_id') ? 'TCTH' : 'THTH' });
    }],
    [/graph\.threads\.net.*\/THTH\?fields=id%2Cstatus/, () => json(200, { status: 'FINISHED' })],
    [/graph\.threads\.net.*\/(THTH|TCTH)\?fields=id%2Cstatus/, () => json(200, { status: 'FINISHED' })],
    [/threads_publish\?creation_id=THTH/, () => json(200, { id: 'TPOSTTH' })],
    [/threads_publish\?creation_id=TCTH/, () => json(200, { id: 'REPLYTH' })],
    [/graph\.threads\.net.*TPOSTTH\?/, () => json(200, { id: 'TPOSTTH', permalink: 'https://www.threads.net/@x/post/th' })],
    [(u, o) => /graph\.instagram\.com.*\/me\/media\?/.test(u) && o.method === 'POST', (u, o) => { igParams = Object.fromEntries(new URLSearchParams(o.body)); return json(200, { id: 'REELTH' }); }],
    [/graph\.instagram\.com.*\/REELTH\?fields=status_code/, () => json(200, { status_code: 'FINISHED' })],
    [/graph\.instagram\.com.*\/me\/media_publish/, () => json(200, { id: 'IGPTH' })],
    [/graph\.instagram\.com.*\/IGPTH\?fields=permalink/, () => json(200, { permalink: 'https://www.instagram.com/reel/IGPTH/' })],
    [/graph\.instagram\.com.*\/IGPTH\/comments/, () => json(200, { id: 'IGCTH' })],
    [/graph\.facebook\.com.*\/5550001\/videos/, (u, o) => { fbVideo = new URLSearchParams(o.body).get('file_url'); return json(200, { id: 'FBVTH' }); }],
    [/graph\.facebook\.com.*\/FBVTH\?fields=permalink_url/, () => json(200, { permalink_url: '/reel/FBVTH' })],
    [/graph\.facebook\.com.*\/FBVTH\/comments/, () => json(200, { id: 'FBCTH' })],
  ]);
  try {
    for (let i = 0; i < 5; i++) { await publisher.tick(); await crosspost.tick(); }
  } finally {
    Object.assign(crosspost.COMMENT, W); Object.assign(publisher.COMMENT, WP); m.restore();
  }
  const sec = require('../server/security');
  const ffmpeg = require('../server/services/ffmpeg');
  const aid = (u) => sec.verifyMediaToken(String(u).split('/m/')[1]);
  assert.ok(igParams && fbVideo && thVideo, '세 플랫폼 모두 영상 게시');
  assert.equal(igParams.media_type, 'REELS');
  assert.equal(igParams.thumb_offset, '2000', '인스타그램 릴스 thumb_offset = 2초 × 1000ms');
  const igAsset = aid(igParams.video_url); const fbAsset = aid(fbVideo); const thAsset = aid(thVideo);
  assert.notEqual(igAsset, vid, '인스타그램은 타이틀 사본 + thumb_offset (앞프레임을 붙이지 않음)');
  assert.match(db.one('SELECT rights_note FROM media_assets WHERE id = ?', igAsset).rights_note, /공통 영상 타이틀/);
  assert.doesNotMatch(db.one('SELECT rights_note FROM media_assets WHERE id = ?', igAsset).rights_note, /썸네일 앞프레임/);
  assert.notEqual(fbAsset, igAsset, '페이스북은 앞프레임을 붙인 별도 사본');
  assert.match(db.one('SELECT rights_note FROM media_assets WHERE id = ?', fbAsset).rights_note, /공통 영상 썸네일 앞프레임/);
  assert.equal(thAsset, fbAsset, '스레드와 페이스북은 같은 앞프레임 사본을 씀');
  const titled = db.one('SELECT * FROM media_assets WHERE id = ?', igAsset);
  const lead = db.one('SELECT * FROM media_assets WHERE id = ?', fbAsset);
  const leadInfo = await ffmpeg.probe(assets.absPath(lead.storage_key));
  assert.ok(leadInfo.duration > Number(titled.duration) + 0.08, `앞프레임만큼 길어짐 (${titled.duration} → ${leadInfo.duration})`);
  // 옵션을 끄면 스레드·페이스북도 앞프레임 사본을 쓰지 않음
  const thumblead = require('../server/services/thumblead');
  const src = db.one('SELECT * FROM media_assets WHERE id = ?', vid);
  db.run('UPDATE products SET options = ? WHERE id = ?', JSON.stringify({ thumb_lead: false }), pid);
  assert.equal(await thumblead.ensure(job, igAsset, src), null, '옵션 끄면 원본 타임라인 그대로');
  db.run('UPDATE products SET options = ? WHERE id = ?', JSON.stringify({ thumb_lead: true }), pid);
  assert.equal(await thumblead.ensure(job, igAsset, src), fbAsset, '옵션 켜면 같은 사본 재사용');
});

test('인스타그램 본문 검사: "~잖아요" 연속 반복·같은 말끝 연달아 반복·AI 설명서 말투를 잡는다 (스레드 공통 검사 포함)', () => {
  const humanize = require('../server/services/humanize');
  const s = { dm_keyword: '나도' };
  const bad = {
    hook: '설거지는 매일 쌓이는데 식기세척기 놓을 자리는 없잖아요. 🍳',
    empathy: '타공이나 설치가 필요하다고 하면 시작도 전에 포기하게 되잖아요. 🧼',
    mechanism: '그런데 이 미니 식기세척기는 물만 넣고 버튼을 누르면 세척이 시작됩니다.',
    benefit: '호스도 공구도 없이 조리대 한쪽에 올려 두고 쓰는 거죠.',
    comfort: '이 미니 식기세척기는 3인용 세척 공간을 만들어 주는 제품이에요.',
    intro: '이 미니 식기세척기는 설치 부담은 줄이고, 1~2인 가구 주방에 맞는 3인용 세척 공간을 만들어 주는 제품이에요.',
    features: ['작은 크기라 주방 한쪽에 올려두기 좋아요.', '전원만 꽂으면 바로 사용할 수 있어요.'],
    checklist: ['3인용 세척', '간편 설치', '작은 크기'],
    closing: '주방이 좁아서 고민이었다면 한번 살펴보셔도 좋겠어요.',
    hashtags: ['식기세척기'], reel_title: '',
  };
  const issues = igcaption.checkParts(bad, { actuallyUsed: false, s });
  assert.ok(issues.includes('"~잖아요" 같은 표현이 반복돼요. 한 번 이하로 줄이고 다른 말투로 바꾸세요'), JSON.stringify(issues));
  assert.ok(issues.includes('같은 말끝이 연달아 반복돼요. 문장 끝맺음을 자연스럽게 섞어 주세요'), JSON.stringify(issues));
  assert.ok(issues.includes('AI 설명서 같은 말투를 빼고 사람이 말하듯 자연스럽게 고치세요'), JSON.stringify(issues));

  // 자연스러운 본문은 통과 (존댓말 5~6줄 풀버전 · 180~300자 · 마지막 줄에 정보 안내 · 한 줄 길이 경고 없음)
  const clean = {
    hook: '식기세척기 하나 들였을 뿐인데 설거지 걱정이 사라졌습니다',
    empathy: '설거지는 매일 쌓이는데 식기세척기는 없어서 늘 부담이잖아요',
    mechanism: '그릇을 넣고 버튼만 누르면 세척부터 건조까지 알아서 됩니다',
    benefit: '호스나 공구 없이 조리대 한쪽에 올려 두고 쓰는 거죠',
    comfort: '그릇이 한 번에 넉넉히 들어가니 설거지가 확 줄더라고요',
    closing: '자리도 덜 차지하고 3만 원대입니다 정보 올려 놓을게요',
    hashtags: ['식기세척기'], reel_title: '',
  };
  assert.deepEqual(igcaption.checkParts(clean, { actuallyUsed: false, s }), []);

  // 잖아요 없이 같은 말끝(~돼요)만 연달아 반복해도 잡는다
  const same = { ...clean, empathy: '그릇을 넣고 버튼만 누르면 세척이 돼요', mechanism: '호스 없이 조리대에 올려 두면 설치도 금방 돼요' };
  const sameIssues = igcaption.checkParts(same, { actuallyUsed: false, s });
  assert.ok(sameIssues.includes('같은 말끝이 연달아 반복돼요. 문장 끝맺음을 자연스럽게 섞어 주세요'), JSON.stringify(sameIssues));
  assert.ok(!sameIssues.some((x) => x.includes('"~잖아요" 같은 표현이 반복돼요')), JSON.stringify(sameIssues));

  // 스레드·페이스북 본문 검사(humanize.detect)도 같은 문제를 잡는다
  const d = humanize.detect('설거지는 매일 쌓이는데 자리가 없잖아요. 🍳\n타공이 필요하면 시작도 전에 포기하게 되잖아요.');
  assert.ok(d.issues.some((i) => i.code === 'AI_REPEAT_ENDING' && /"~잖아요" 같은 표현이 반복돼요/.test(i.message)), JSON.stringify(d.issues));
  assert.ok(d.issues.some((i) => i.code === 'AI_REPEAT_ENDING' && /같은 말끝이 연달아 반복돼요/.test(i.message)), JSON.stringify(d.issues));
  const d2 = humanize.detect('이 제품은 주방에 놓고 사용할 수 있어요.');
  assert.ok(d2.issues.some((i) => i.code === 'AI_CATALOG'), JSON.stringify(d2.issues));
});
