'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, makeImage, mockFetch, json } = require('./helpers');

/**
 * 삭제 후 다시 올리기 (2026-12-15). 외부 API(Threads·Instagram·Facebook)는 모두 모의 응답 — 실제 게시물은 지우지 않는다.
 */
const dir = setupEnv('reupload');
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
const reupload = require('../server/services/reupload');

const OWNER = 1;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
creds.save(OWNER, 'threads', { access_token: 'THAAtesttoken0123456789abcdefghijklmnopqrstuvwxyz', user_id: '777' });
const IG_TOKEN = 'IGAAtest0123456789abcdefghijklmnopqrstuvwxyz0123456789';
const FB_PAGE = 'EAApage0123456789abcdefghijklmnopqrstuvwxyz0123456789';
const LINK = 'https://link.coupang.com/a/TEST123';
const DISC = settings.getSection('publishing').disclosure_text;
const form = (o) => new URLSearchParams(o.body || '');
const del = (re) => (u, o) => o.method === 'DELETE' && re.test(u);
const gone = () => json(400, { error: { message: 'Unsupported get request. Object with ID does not exist, cannot be loaded due to missing permissions, or does not support this operation', type: 'GraphMethodException', code: 100, error_subcode: 33 } });
const refuse = () => json(400, { error: { message: 'Unsupported delete request. Object with ID does not exist, cannot be loaded due to missing permissions, or does not support this operation', type: 'GraphMethodException', code: 100, error_subcode: 33 } });

let IG; let FB; let PID; let IMG1; let IMG2;
const parts = { hook: '콘센트 위에 하나 달았을 뿐인데 달라지네요 😳', empathy: '충전기는 매일 쓰잖아요.', intro: '이 선반은 자투리 공간을 써요.', features: ['케이블 홀로 정리해요.', '드라이버로 설치해요.'], checklist: ['공간 활용', '케이블 정리', '간편 설치'], closing: '고민이었다면 눈여겨보세요.🙌', hashtags: ['콘센트선반'] };
const comment = (t = '여기 있어요') => `${t} 👉 ${LINK}\n\n${DISC}`;

async function setup() {
  let m = mockFetch([[/graph\.instagram\.com\/v[\d.]+\/me\?fields=user_id/, () => json(200, { user_id: '17841400000000001', id: '9001', username: 'headbuyer.zip', account_type: 'BUSINESS' })]]);
  IG = (await social.addInstagram(OWNER, { access_token: IG_TOKEN })).account;
  m.restore();
  await social.update(OWNER, IG.id, { settings: { next_link_no: 181 } });
  m = mockFetch([[/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json(200, { data: [{ id: '5550001', name: '살림 페이지', access_token: FB_PAGE, tasks: ['CREATE_CONTENT'] }] })]]);
  FB = (await social.addFacebook(OWNER, { access_token: 'EAAuser0123456789abcdefghijklmnopqrstuvwxyz0123456789' })).account;
  m.restore();
  PID = Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate) VALUES (?, '콘센트 선반', 'write', ?)", OWNER, JSON.stringify({ shorten_url: LINK })).lastInsertRowid);
  IMG1 = (await assets.saveBuffer({ ownerId: OWNER, productId: PID, buffer: makeImage(dir, 'a.png', 'green', '600x800'), kind: 'original_image', sourceType: 'upload', rights: 'owned' })).id;
  IMG2 = (await assets.saveBuffer({ ownerId: OWNER, productId: PID, buffer: makeImage(dir, 'b.png', 'blue', '600x800'), kind: 'original_image', sourceType: 'upload', rights: 'owned' })).id;
}

/** 모의 게시 서버: 새로 만드는 ID에 번호를 붙이고, 부른 순서를 seq 에 남긴다 */
let n = 0; // 새 ID 번호 (모의 서버를 다시 만들어도 이어서)
function server(extra = []) {
  const seq = [];
  const id = (p) => `${p}${++n}`;
  const m = mockFetch([
    ...extra.map(([match, h]) => [match, (u, o) => { seq.push(`${o.method || 'GET'} ${u.split('?')[0].split('/').pop()}`); return h(u, o); }]),
    // Threads
    [(u, o) => /graph\.threads\.net.*\/777\/threads\?/.test(u) && o.method === 'POST', (u) => { const r = new URL(u).searchParams.get('reply_to_id'); return json(200, { id: r ? id('TC') : id('TH') }); }],
    [/graph\.threads\.net.*\/T[HC]\d+\?fields=id%2Cstatus/, () => json(200, { status: 'FINISHED' })],
    [/graph\.threads\.net.*threads_publish\?creation_id=/, (u) => { const c = new URL(u).searchParams.get('creation_id'); seq.push(`publish threads ${c}`); return json(200, { id: c.startsWith('TC') ? `TREPLY${c.slice(2)}` : `TPOST${c.slice(2)}` }); }],
    [/graph\.threads\.net.*TPOST\d+\?fields=id%2Cpermalink/, (u) => json(200, { permalink: `https://www.threads.net/@x/post/${u.match(/TPOST(\d+)/)[1]}` })],
    // 인스타그램
    [(u, o) => /graph\.instagram\.com.*\/me\/media\?/.test(u) && o.method === 'POST', (u, o) => { seq.push(`ig container ${form(o).get('caption') ? 'caption' : ''}`); return json(200, { id: id('IGC') }); }],
    [/graph\.instagram\.com.*\/IGC\d+\?fields=status_code/, () => json(200, { status_code: 'FINISHED' })],
    [/graph\.instagram\.com.*\/me\/media_publish/, (u, o) => { seq.push(`publish instagram ${form(o).get('creation_id')}`); return json(200, { id: `1800000000000${++n}` }); }],
    [(u, o) => /graph\.instagram\.com.*\/1800000000000\d+\?fields=id%2Cpermalink/.test(u) && o.method !== 'DELETE', (u) => json(200, { permalink: `https://www.instagram.com/p/${u.match(/\/(1800000000000\d+)\?/)[1]}/` })],
    [/graph\.instagram\.com.*\/1800000000000\d+\/comments/, () => json(200, { id: id('IGCM') })],
    // 페이스북
    [/graph\.facebook\.com.*\/5550001\/photos/, () => { const k = ++n; seq.push('publish facebook'); return json(200, { id: `PH${k}`, post_id: `5550001_${k}` }); }],
    [/graph\.facebook\.com.*\/5550001_\d+\?fields=permalink_url/, (u) => json(200, { permalink_url: `https://www.facebook.com/5550001/posts/${u.match(/5550001_(\d+)/)[1]}` })],
    [/graph\.facebook\.com.*\/5550001_\d+\/comments/, () => json(200, { id: id('FBC') })],
  ]);
  return { seq, m };
}
async function run(times = 5) { for (let i = 0; i < times; i++) { await publisher.tick(); await crosspost.tick(); } }
const job = (id) => db.one('SELECT * FROM publication_jobs WHERE id = ?', id);
const kid = (id, p) => db.one('SELECT * FROM platform_posts WHERE publication_id = ? AND platform = ?', id, p);

test('삭제 후 다시 올리기: 3개 플랫폼 함께, 게시 직전에 예전 글 삭제(Threads 댓글→본문), 인스타그램 삭제 거부 → 올리지 않음 → 앱에서 지웠어요 → 올림, 취소하면 원래대로', async () => {
  await setup();
  Object.assign(crosspost.COMMENT, { waitMs: 0, checkMs: 0 });
  Object.assign(publisher.COMMENT, { waitMs: 0, checkMs: 0 });
  const caption = igcaption.assemble(parts, IG.settings, { linkNo: null, disclosure: DISC });
  const j = publisher.schedule(OWNER, PID, { scheduled_at: new Date(Date.now() - 1000).toISOString(), media_asset_ids: [IMG1], post_text: '콘센트 위가 이렇게 깔끔해질 줄이야', comment_text: comment(),
    targets: { instagram: { account_id: IG.id, caption }, facebook: { account_id: FB.id } } });
  // 게시 전에는 다시 올리기 불가
  assert.throws(() => reupload.start(OWNER, j.id, { platforms: ['threads'] }), (e) => e.code === 'CONFLICT');
  let s = server();
  await run();
  s.m.restore();
  assert.equal(job(j.id).publication_status, 'published');
  assert.equal(kid(j.id, 'instagram').status, 'published');
  assert.equal(kid(j.id, 'facebook').status, 'published');
  const old = { th: job(j.id), ig: kid(j.id, 'instagram'), fb: kid(j.id, 'facebook') };
  db.run("INSERT INTO post_metrics (owner_id, kind, ref_id, account_id, platform_post_id, views, fetched_at) VALUES (?, 'shop', ?, NULL, ?, 120, ?)", OWNER, j.id, old.th.platform_post_id, db.now());

  // 불러오기: 플랫폼별 지금 내용
  const info = reupload.info(OWNER, j.id);
  assert.equal(info.platforms.threads.eligible, true);
  assert.equal(info.platforms.instagram.eligible, true);
  assert.equal(info.platforms.facebook.eligible, true);
  assert.equal(info.platforms.instagram.caption, old.ig.caption);
  assert.equal(info.platforms.instagram.link_no, 181);
  assert.equal(info.platforms.facebook.post_text, old.th.post_text, '페이스북은 Threads 본문');
  assert.deepEqual(info.platforms.threads.media_asset_ids, [IMG1]);
  assert.ok(info.media.some((a) => a.id === IMG2), '고를 수 있는 미디어');

  // 검사: 플랫폼 없음 · 광고 표시 없는 인스타그램 본문 · 빈 Threads 본문 → 아무것도 바뀌지 않음
  assert.throws(() => reupload.start(OWNER, j.id, { platforms: [] }), (e) => e.code === 'VALIDATION');
  assert.throws(() => reupload.start(OWNER, j.id, { platforms: ['instagram'], instagram: { caption: '광고 표시 없는 본문' } }), (e) => e.code === 'DISCLOSURE_MISSING');
  assert.throws(() => reupload.start(OWNER, j.id, { platforms: ['threads'], threads: { post_text: '  ' } }), (e) => e.code === 'VALIDATION');
  assert.equal(job(j.id).publication_status, 'published');

  const newCaption = caption.replace('콘센트 위에 하나 달았을 뿐인데', '선반 하나로 콘센트 위가');
  const body = { platforms: ['threads', 'instagram', 'facebook'], media_asset_ids: [IMG2], threads: { post_text: '콘센트 위 자투리 공간이 선반이 됐어요', comment_text: comment('제품은 여기') },
    instagram: { caption: newCaption, video_title_style: { pos: 'top', color: 'blue' } }, facebook: { post_text: '페이스북만 다른 첫 줄\n콘센트 위가 깔끔해졌어요' } };
  let r = reupload.start(OWNER, j.id, body);
  assert.deepEqual(r.platforms, ['threads', 'instagram', 'facebook']);
  let t = job(j.id);
  assert.equal(t.publication_status, 'scheduled');
  assert.equal(t.platform_post_id, null);
  assert.equal(t.post_text, body.threads.post_text);
  assert.deepEqual(JSON.parse(t.media_asset_ids), [IMG2]);
  const h = JSON.parse(t.replaced);
  assert.equal(h.length, 1);
  assert.equal(h[0].post_id, old.th.platform_post_id);
  assert.equal(h[0].comment_id, old.th.comment_id);
  assert.equal(h[0].deleted_at, null, '지우는 건 게시 직전');
  let ig = kid(j.id, 'instagram');
  assert.equal(ig.link_no, 181, '프로필링크 번호 그대로 (인포크 등록 그대로)');
  assert.match(ig.caption, /^선반 하나로 콘센트 위가/);
  assert.match(ig.caption, /프로필링크 181번에/, '받은 번호로');
  assert.equal(ig.media_asset_ids, null, 'Threads와 같은 미디어면 따로 두지 않음');
  assert.equal(ig.scheduled_at, null, 'Threads 시간을 따름');
  assert.deepEqual(JSON.parse(ig.video_title_style), { pos: 'top', color: 'blue', font: 'round', emoji: 'auto' }, '고른 타이틀 스타일');
  assert.deepEqual(social.getOwned(OWNER, IG.id).settings.reel_title_style, { pos: 'top', color: 'blue', font: 'round', emoji: 'auto' }, '계정에 기억');
  assert.equal(kid(j.id, 'facebook').post_text, body.facebook.post_text, '페이스북만 다른 본문');
  const listed = publisher.list(OWNER).find((x) => x.id === j.id);
  assert.equal(listed.reupload.waiting_delete, true);
  assert.equal(listed.reupload.old_permalink, old.th.permalink);
  assert.ok(!('replaced' in listed), '목록에는 기록 원문을 보내지 않음');
  assert.equal(listed.platforms.find((x) => x.platform === 'instagram').reupload.waiting_delete, true);
  assert.throws(() => reupload.start(OWNER, j.id, body), (e) => e.code === 'CONFLICT', '이미 기다리는 중');

  // 취소 = 원래대로 (예전 게시물을 아직 안 지웠으니)
  publisher.cancel(OWNER, j.id);
  t = job(j.id);
  assert.equal(t.publication_status, 'published');
  assert.equal(t.platform_post_id, old.th.platform_post_id);
  assert.equal(t.post_text, old.th.post_text);
  assert.equal(t.dedupe_key, old.th.dedupe_key);
  assert.equal(t.replaced, null);
  for (const p of ['instagram', 'facebook']) {
    const k = kid(j.id, p);
    assert.equal(k.status, 'published');
    assert.equal(k.platform_post_id, old[p === 'instagram' ? 'ig' : 'fb'].platform_post_id);
    assert.equal(k.caption, old[p === 'instagram' ? 'ig' : 'fb'].caption);
    if (p === 'instagram') assert.equal(k.video_title_style, old.ig.video_title_style ?? null, '스타일도 원래대로');
  }

  // 다시 예약 → 게시: 인스타그램은 API 삭제 거부(게시물은 아직 있음) → 새 글을 올리지 않음
  reupload.start(OWNER, j.id, body);
  const IGOLD = old.ig.platform_post_id;
  s = server([
    [del(/graph\.threads\.net.*\/TREPLY\d+\?/), () => json(200, { success: true })],
    [del(/graph\.threads\.net.*\/TPOST\d+\?/), () => json(200, { success: true })],
    [del(new RegExp(`graph\\.instagram\\.com.*/${IGOLD}\\?`)), refuse],
    [(u, o) => o.method !== 'DELETE' && new RegExp(`graph\\.instagram\\.com.*/${IGOLD}\\?fields=`).test(u), () => json(200, { id: IGOLD, permalink: old.ig.permalink })],
    [del(/graph\.facebook\.com.*\/5550001_\d+\?/), () => json(200, { success: true })],
  ]);
  await run();
  s.m.restore();
  t = job(j.id);
  assert.equal(t.publication_status, 'published', t.last_error_message);
  assert.notEqual(t.platform_post_id, old.th.platform_post_id, '새 글');
  assert.ok(t.comment_id && t.comment_id !== old.th.comment_id);
  const thDel = s.seq.filter((x) => /^DELETE TREPLY|^DELETE TPOST/.test(x));
  assert.deepEqual(thDel, [`DELETE ${old.th.comment_id}`, `DELETE ${old.th.platform_post_id}`], 'Threads: 첫 댓글 → 본문 순서로 지움');
  assert.ok(s.seq.indexOf(`DELETE ${old.th.platform_post_id}`) < s.seq.findIndex((x) => x.startsWith('publish threads')), '지운 다음에 게시');
  assert.equal(JSON.parse(t.replaced)[0].deleted_by, 'api');
  assert.equal(db.one("SELECT COUNT(*) AS n FROM post_metrics WHERE kind = 'shop' AND ref_id = ?", j.id).n, 0, '예전 글 성과는 지우고 새로 모음');
  // 페이스북: 지우고 고친 본문으로
  const f = kid(j.id, 'facebook');
  assert.equal(f.status, 'published', f.last_error_message);
  assert.notEqual(f.platform_post_id, old.fb.platform_post_id);
  assert.ok(s.seq.indexOf(`DELETE ${old.fb.platform_post_id}`) < s.seq.indexOf('publish facebook'));
  // 인스타그램: 거부 → 실패, 게시 안 함 (컨테이너는 만들어 둠)
  ig = kid(j.id, 'instagram');
  assert.equal(ig.status, 'failed');
  assert.equal(ig.last_error_code, 'DELETE_FAILED');
  assert.match(ig.last_error_message, /인스타그램 앱에서 예전 게시물을 직접 지운 뒤/);
  assert.ok(!s.seq.some((x) => x.startsWith('publish instagram')), '못 지우면 올리지 않음 (같은 글 두 개 방지)');
  assert.equal(JSON.parse(ig.replaced)[0].deleted_at, null);
  assert.ok(JSON.parse(ig.containers).items, '만들어 둔 컨테이너는 그대로');

  // 앱에서 지웠어요 → 이어서 올림 (만들어 둔 컨테이너로, 삭제 요청 없이)
  assert.throws(() => reupload.markDeleted(OWNER, j.id, 'facebook'), (e) => e.code === 'CONFLICT', '페이스북은 이미 지움');
  assert.equal(reupload.markDeleted(OWNER, j.id, 'instagram').status, 'scheduled');
  s = server();
  await run();
  s.m.restore();
  ig = kid(j.id, 'instagram');
  assert.equal(ig.status, 'published', ig.last_error_message);
  assert.notEqual(ig.platform_post_id, IGOLD);
  assert.ok(!s.seq.some((x) => x.startsWith('ig container')), '컨테이너를 다시 만들지 않음');
  assert.ok(!s.m.calls.some((c) => c.method === 'DELETE'));
  assert.equal(JSON.parse(ig.replaced)[0].deleted_by, 'manual');
  assert.equal(crosspost.childrenOf([j.id]).get(j.id).find((x) => x.platform === 'instagram').reupload.waiting_delete, false);
  // 지운 뒤에는 되돌릴 수 없음 (되돌릴 게 없음)
  assert.deepEqual(reupload.restore(OWNER, j.id), []);
});

test('Threads 삭제 권한 없음 → 올리지 않고 안내, 이미 지워진 글은 지운 것으로 · 인스타그램만 다른 미디어로 나중에 · "이미 앱에서 지웠어요"', async () => {
  const j = publisher.list(OWNER)[0];
  const cur = job(j.id);
  // Threads만: 삭제 거부(권한) + 아직 있음 → 실패, 게시 안 함
  reupload.start(OWNER, j.id, { platforms: ['threads'], threads: { post_text: '본문만 고쳐서 다시 올려요' } });
  assert.equal(kid(j.id, 'instagram').status, 'published', '고르지 않은 플랫폼은 그대로');
  let s = server([
    [del(/graph\.threads\.net/), () => json(400, { error: { message: 'Application does not have permission for this action', type: 'OAuthException', code: 10 } })],
    [(u, o) => o.method !== 'DELETE' && /graph\.threads\.net.*\/TREPLY\d+\?fields=id&/.test(u), () => json(200, { id: 'x' })],
  ]);
  await run(2);
  s.m.restore();
  let t = job(j.id);
  assert.equal(t.publication_status, 'failed');
  assert.equal(t.last_error_code, 'DELETE_FAILED');
  assert.match(t.last_error_message, /threads_delete/);
  assert.ok(!s.seq.some((x) => x.startsWith('publish threads')));
  // 재시도: 이번엔 이미 지워진 글(조회해도 없음) → 지운 것으로 보고 올림
  publisher.retry(OWNER, j.id);
  s = server([[del(/graph\.threads\.net/), refuse], [(u, o) => o.method !== 'DELETE' && /graph\.threads\.net.*\/T(REPLY|POST)\d+\?fields=id&/.test(u), gone]]);
  await run(3);
  s.m.restore();
  t = job(j.id);
  assert.equal(t.publication_status, 'published', t.last_error_message);
  assert.equal(t.post_text, '본문만 고쳐서 다시 올려요');
  assert.notEqual(t.platform_post_id, cur.platform_post_id);
  const h = JSON.parse(t.replaced);
  assert.equal(h.length, 2, '기록이 쌓임');
  assert.equal(h[1].deleted_by, 'gone');

  // 인스타그램만, 다른 미디어(IMG1)로, 나중 시간에: Threads는 그대로
  const later = new Date(Date.now() + 3600000).toISOString();
  reupload.start(OWNER, j.id, { platforms: ['instagram'], media_asset_ids: [IMG1], scheduled_at: later, instagram: { deleted_manually: true } });
  let ig = kid(j.id, 'instagram');
  assert.equal(ig.media_asset_ids, JSON.stringify([IMG1]), '인스타그램만 다른 미디어');
  assert.equal(ig.scheduled_at, later);
  assert.equal(JSON.parse(ig.replaced).at(-1).deleted_by, 'manual', '이미 앱에서 지웠어요');
  assert.equal(job(j.id).publication_status, 'published');
  assert.deepEqual(crosspost.mediaPlan(job(j.id), ig).images.map((a) => a.id), [IMG1]);
  const pv = publisher.previewInfo(OWNER, j.id);
  assert.deepEqual(pv.platforms.find((x) => x.platform === 'instagram').media.map((x) => x.id), [IMG1], '미리보기도 인스타그램 미디어로');
  s = server();
  await run(2);
  s.m.restore();
  assert.equal(kid(j.id, 'instagram').status, 'scheduled', '예약 시간 전에는 올리지 않음');
  db.run('UPDATE platform_posts SET scheduled_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), ig.id);
  s = server();
  await run(3);
  s.m.restore();
  ig = kid(j.id, 'instagram');
  assert.equal(ig.status, 'published', ig.last_error_message);
  assert.ok(!s.m.calls.some((c) => c.method === 'DELETE'), '이미 지웠으니 삭제 요청 없음');
  // 남의 예약
  assert.throws(() => reupload.info(OWNER + 1, j.id), (e) => e.code === 'NOT_FOUND');
  assert.throws(() => reupload.start(OWNER + 1, j.id, { platforms: ['threads'] }), (e) => e.code === 'NOT_FOUND');
});
