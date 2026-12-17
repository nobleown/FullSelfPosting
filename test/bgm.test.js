'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setupEnv, makeVideo, mockFetch, json, bin } = require('./helpers');

/**
 * 영상 꾸미기 배경음악 (2026-12-17): 세 플랫폼 같은 영상(타이틀 + 끝 이모지 + 무료 배경음악),
 * 인스타그램은 페이스북 페이지에 연결된 계정이면 인스타그램 음악(오디오 API)을 붙임 — 못 쓰면 무료 곡을 넣은 영상.
 * 외부 API(Openverse·Threads·Instagram·Facebook)는 모두 모의 응답.
 */
const dir = setupEnv('bgm');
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
const bgm = require('../server/services/bgm');
const ffmpeg = require('../server/services/ffmpeg');
const { verifyMediaToken } = require('../server/security');

const OWNER = 1;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
creds.save(OWNER, 'threads', { access_token: 'THAAtesttoken0123456789abcdefghijklmnopqrstuvwxyz', user_id: '777' });
settings.saveSection('budget', { gemini_cost_verified: true });
const IG_TOKEN = 'IGAAtest0123456789abcdefghijklmnopqrstuvwxyz0123456789';
const FB_USER = 'EAAuser0123456789abcdefghijklmnopqrstuvwxyz0123456789';
const FB_PAGE = 'EAApage0123456789abcdefghijklmnopqrstuvwxyz0123456789';
const IG_USER = '17841400000000001';
const LINK = 'https://link.coupang.com/a/TEST123';
const DISC = settings.getSection('publishing').disclosure_text;
const tokenOf = (u) => verifyMediaToken(String(u).split('/m/')[1]);
const form = (o) => new URLSearchParams(o.body || '');

// 12초 사인파 (무료 곡 파일 대신)
const wavFile = path.join(dir, 'tone.wav');
execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-ac', '2', wavFile]);
const WAV = fs.readFileSync(wavFile);
const ovTrack = (i, over = {}) => ({ id: `ov-${i}`, title: `Happy Tune ${i}`, creator: `Maker ${i}`, license: 'cc0', license_version: '1.0', license_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
  url: `https://cdn.example.org/tune-${i}.wav`, filetype: 'wav', duration: 30000 + i * 1000, category: 'music', mature: false, tags: [{ name: 'happy' }], foreign_landing_url: `https://freesound.org/s/${i}`, source: 'freesound', ...over });
let ovCalls = [];
const OPENVERSE = [/api\.openverse\.org\/v1\/audio\/\?/, (u) => {
  const q = new URL(u).searchParams;
  ovCalls.push(Object.fromEntries(q));
  assert.equal(q.get('license'), 'cc0,pdm', '상업적 이용·출처 표시 없이 쓸 수 있는 것만');
  assert.equal(q.get('mature'), 'false');
  const n = ovCalls.length * 10;
  return json(200, { results: [ovTrack(n + 1), ovTrack(n + 2), ovTrack(n + 3), ovTrack(n + 4, { license: 'by' }), ovTrack(n + 5, { duration: 2000 })] });
}];
const AUDIO_FILE = [/cdn\.example\.org\/tune-\d+\.wav/, () => bin(WAV, 'audio/wav')];

async function accounts() {
  let m = mockFetch([[/graph\.instagram\.com\/v[\d.]+\/me\?fields=user_id/, () => json(200, { user_id: IG_USER, id: '9001', username: 'headbuyer.zip', name: '헤드바이어', account_type: 'BUSINESS' })]]);
  const { account: ig } = await social.addInstagram(OWNER, { access_token: IG_TOKEN });
  m.restore();
  m = mockFetch([
    [/oauth\/access_token\?grant_type=fb_exchange_token/, () => json(200, { access_token: `${FB_USER}LONG`, expires_in: 5184000 })],
    [/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json(200, { data: [{ id: '5550001', name: '살림 페이지', access_token: FB_PAGE, tasks: ['CREATE_CONTENT', 'MODERATE'] }] })],
  ]);
  const { account: fb } = await social.addFacebook(OWNER, { access_token: FB_USER, page_id: '5550001', app_id: '1234567890', app_secret: 'secret0123456789abcdef' });
  m.restore();
  return { ig, fb };
}
function product(title) {
  return Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate) VALUES (?, ?, 'write', ?)", OWNER, title, JSON.stringify({ shorten_url: LINK })).lastInsertRowid);
}
async function video(pid, name) {
  return (await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, name, { size: '360x640', seconds: 3 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' })).id;
}

test('무료 배경음악 고르기: CC0·퍼블릭 도메인만 · 분위기 · 내려받아 확인 · 검색은 7일에 한 번(실패면 30분 뒤)', async () => {
  assert.equal(bgm.fromOpenverse(ovTrack(1, { license: 'by' })), null, 'CC BY 는 출처 표시가 필요해서 뺌');
  assert.equal(bgm.fromOpenverse(ovTrack(1, { license: 'by-nc' })), null, '비상업은 뺌');
  assert.equal(bgm.fromOpenverse(ovTrack(1, { url: 'http://cdn.example.org/a.wav' })), null, 'https 만');
  assert.equal(bgm.fromOpenverse(ovTrack(1, { duration: 3000 })), null, '너무 짧은 효과음');
  assert.equal(bgm.fromOpenverse(ovTrack(1, { mature: true })), null);
  assert.equal(bgm.fromOpenverse(ovTrack(1, { filetype: 'mid' })), null, '못 읽는 형식');
  assert.equal(bgm.fromOpenverse(ovTrack(1, { license: 'pdm' })).license, 'pdm');
  // 분위기: 정한 것 → AI가 고른 것 → 상품명 규칙 → 밝고 경쾌한
  assert.equal(bgm.moodFor({ title: '아기 원목 블록 장난감' }), 'cute');
  assert.equal(bgm.moodFor({ title: '무선 전동 소파베드' }), 'chill');
  assert.equal(bgm.moodFor({ title: '무선 전동 소파베드', draft: JSON.stringify({ ig: { bgm_mood: 'funny' } }) }), 'funny');
  assert.equal(bgm.moodFor({ title: '무선 전동 소파베드' }, 'energetic'), 'energetic');
  assert.equal(bgm.moodFor({ title: '콘센트 선반' }), 'bright');

  // Openverse 가 안 되면: 빈 후보, 30분 안에는 다시 찾지 않음
  let m = mockFetch([[/api\.openverse\.org/, () => json(503, { detail: 'down' })]]);
  assert.deepEqual(await bgm.candidates('bright', { ownerId: OWNER }), []);
  const first = m.calls.length;
  assert.ok(first >= 1);
  assert.deepEqual(await bgm.candidates('bright', { ownerId: OWNER }), []);
  assert.equal(m.calls.length, first, '실패한 검색은 30분 뒤에 다시');
  m.restore();
  db.run("UPDATE bgm_searches SET searched_at = ? WHERE mood = 'bright'", new Date(Date.now() - 31 * 60000).toISOString());

  ovCalls = [];
  m = mockFetch([OPENVERSE, AUDIO_FILE]);
  const list = await bgm.candidates('bright', { ownerId: OWNER });
  assert.ok(list.length >= 3, `후보 ${list.length}곡`);
  assert.ok(list.every((t) => ['cc0', 'pdm'].includes(t.license)), 'CC0·PDM 만 저장');
  assert.ok(ovCalls.some((q) => q.category === 'music'), '음악 분류로 찾음');
  const calls = ovCalls.length;
  await bgm.candidates('bright', { ownerId: OWNER });
  assert.equal(ovCalls.length, calls, '찾아 둔 곡이 있으면 다시 찾지 않음');
  // 곡 파일: 처음 쓸 때 내려받아 확인 · 화면 미리 듣기
  const got = await bgm.pickFor(OWNER, { title: '콘센트 선반' });
  assert.ok(got?.file && fs.existsSync(got.file));
  assert.equal(got.track.status, 'ready');
  assert.ok(got.track.duration_ms >= 11000);
  const v = bgm.view(got.track);
  assert.equal(v.license, 'CC0');
  assert.equal(v.mood, 'bright');
  assert.equal((await bgm.audioFile(got.track.id)).file, got.file);
  assert.match(bgm.creditOf(got.track), /^BGM "Happy Tune \d+" — Maker \d+ \(CC0, Openverse #ov-\d+ https:\/\/freesound\.org\/s\/\d+\)$/);
  m.restore();
  // 못 받는 곡(404)은 다시 쓰지 않음
  const bad = db.one("SELECT * FROM bgm_tracks WHERE status = 'new' LIMIT 1");
  m = mockFetch([[/cdn\.example\.org/, () => json(404, { detail: 'gone' })]]);
  assert.equal(await bgm.ensureFile(bad), null);
  m.restore();
  assert.equal(db.one('SELECT status FROM bgm_tracks WHERE id = ?', bad.id).status, 'bad');
});

test('세 곳 같은 영상: Threads·페이스북에 타이틀 + 끝 이모지 + 무료 배경음악을 넣은 같은 사본 (원본 소리 없이, AI·권리 정보 그대로)', async () => {
  const { fb } = await accounts();
  const pid = product('원목 블록 장난감');
  const vid = await video(pid, 'a.mp4');
  const job = publisher.schedule(OWNER, pid, { scheduled_at: new Date(Date.now() - 1000).toISOString(), media_asset_ids: [vid], post_text: '아이가 혼자 한 시간 놀았어요', comment_text: `여기 있어요 👉 ${LINK}\n\n${DISC}`,
    targets: { facebook: { account_id: fb.id } }, video: { title: '이게 장난감이라고요?', bgm: { on: true, mood: 'bright' } } });
  assert.equal(crosspost.optsOf(job).title, '이게 장난감이라고요?');
  assert.equal(crosspost.videoSpec(job).title, '이게 장난감이라고요? 🧸', '끝 이모지 자동 (장난감 → 🧸)');
  Object.assign(crosspost.COMMENT, { waitMs: 0, checkMs: 0 });
  Object.assign(publisher.COMMENT, { waitMs: 0, checkMs: 0 });
  const seen = { th: null, fb: null };
  const m = mockFetch([
    OPENVERSE, AUDIO_FILE,
    [(u, o) => /graph\.threads\.net.*\/777\/threads\?/.test(u) && o.method === 'POST', (u) => { const q = new URL(u).searchParams; if (!q.get('reply_to_id')) seen.th = q.get('video_url'); return json(200, { id: q.get('reply_to_id') ? 'TC1' : 'TH1' }); }],
    [/graph\.threads\.net.*\/(TH1|TC1)\?fields=id%2Cstatus/, () => json(200, { status: 'FINISHED' })],
    [/graph\.threads\.net.*threads_publish\?creation_id=TH1/, () => json(200, { id: 'TPOST1' })],
    [/graph\.threads\.net.*threads_publish\?creation_id=TC1/, () => json(200, { id: 'TREPLY1' })],
    [/graph\.threads\.net.*TPOST1\?/, () => json(200, { id: 'TPOST1', permalink: 'https://www.threads.net/@x/post/1' })],
    [/graph\.facebook\.com.*\/5550001\/videos/, (u, o) => { seen.fb = form(o).get('file_url'); return json(200, { id: 'FBV1' }); }],
    [/graph\.facebook\.com.*\/FBV1\?fields=permalink_url/, () => json(200, { permalink_url: '/reel/FBV1' })],
    [/graph\.facebook\.com.*\/FBV1\/comments/, () => json(200, { id: 'FBVC1' })],
  ]);
  for (let i = 0; i < 4; i++) { await publisher.tick(); await crosspost.tick(); }
  m.restore();
  assert.equal(publisher.getOwned(OWNER, job.id).publication_status, 'published');
  const fbRow = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'facebook'", job.id);
  assert.equal(fbRow.status, 'published', fbRow.last_error_message);
  const thId = tokenOf(seen.th);
  assert.notEqual(thId, vid, 'Threads 도 꾸민 영상');
  assert.equal(tokenOf(seen.fb), thId, '페이스북도 Threads 와 같은 영상');
  const a = db.one('SELECT * FROM media_assets WHERE id = ?', thId);
  assert.equal(a.audio, 'bgm', '배경음악 소리 트랙');
  assert.equal(a.include_in_post, 0);
  assert.equal(a.rights_status, 'owned', '권리 정보 그대로');
  assert.match(a.rights_note, /영상 꾸미기 .*"이게 장난감이라고요\? 🧸".*BGM "Happy Tune \d+" — Maker \d+ \(CC0, Openverse #ov-\d+/);
  const info = await ffmpeg.probe(assets.absPath(a.storage_key));
  assert.equal(info.has_audio, true);
  assert.equal(info.silent_audio, false, '들리는 소리');
  assert.ok(Math.abs(info.duration - 3) < 0.3, `영상 길이 그대로 (${info.duration})`);
  assert.equal(await assets.ensureSilent(thId), false, '배경음악을 넣은 사본은 소리를 빼지 않음');
  // 같은 곡을 예약에 적어 둠 (세 곳 같은 곡) · 쓴 횟수
  const tid = crosspost.optsOf(publisher.getOwned(OWNER, job.id)).bgm.track_id;
  assert.ok(tid);
  assert.ok(a.rights_note.includes(`Openverse #${bgm.get(tid).ext_id}`));
  assert.ok(bgm.get(tid).uses >= 1);
  // 미리보기·고치기 화면: 영상 꾸미기 요약 · 올리는 미디어만
  const pv = publisher.previewInfo(OWNER, job.id);
  assert.equal(pv.video.title, '이게 장난감이라고요? 🧸');
  assert.equal(pv.video.bgm.track.id, tid);
  assert.equal(pv.media.length, 1);
  assert.ok(!assets.listForProduct(pid, OWNER).some((x) => x.id === thId), '자동 사본은 미디어 목록에 안 보임');

  // 배경음악 끄기 → 타이틀만 넣은 무음 사본
  const job2 = publisher.schedule(OWNER, pid, { scheduled_at: new Date(Date.now() + 3600000).toISOString(), media_asset_ids: [vid], post_text: '배경음악 없이', comment_text: `여기 있어요 👉 ${LINK}\n\n${DISC}`, video: { title: '', bgm: { on: false } } });
  const m2 = mockFetch([[/./, (u) => { throw new Error(`호출되면 안 됨 ${u}`); }]]);
  const none = await crosspost.finalVideo(job2, db.one('SELECT * FROM media_assets WHERE id = ?', vid));
  m2.restore();
  assert.equal(none.id, vid, '타이틀도 배경음악도 없으면 원본 그대로');
  publisher.cancel(OWNER, job2.id);
});

test('인스타그램 음악: 페이스북 페이지에 연결된 계정이면 소리 없는 사본 + 오디오 API · 실패하면 무료 배경음악 사본으로', async () => {
  const ig = social.list(OWNER, 'instagram')[0];
  const pid = product('무선 전동 소파베드');
  const vid = await video(pid, 'b.mp4');
  const caption = igcaption.assemble({ hook: '이게 소파라고요? 😳', empathy: '공감', intro: '소개', features: ['특징 하나', '특징 둘'], checklist: ['하나', '둘', '셋'], closing: '마무리', hashtags: ['소파베드'] }, ig.settings, { disclosure: DISC });
  const sched = (text) => publisher.schedule(OWNER, pid, { scheduled_at: new Date(Date.now() + 3600000).toISOString(), media_asset_ids: [vid], post_text: text, comment_text: `여기 있어요 👉 ${LINK}\n\n${DISC}`,
    targets: { instagram: { account_id: ig.id, caption } }, video: { title: '손 안 대고 침대 변신', bgm: { on: true } } });
  // Threads 는 한 시간 뒤 그대로 두고 인스타그램 줄만 지금 (이 테스트는 인스타그램만)
  const due = (j) => db.run("UPDATE platform_posts SET scheduled_at = ? WHERE publication_id = ? AND platform = 'instagram'", new Date(Date.now() - 1000).toISOString(), j.id);
  const job = sched('인스타그램 음악');
  due(job);
  Object.assign(crosspost.COMMENT, { waitMs: 0, checkMs: 0 });
  const LINKED = [/graph\.facebook\.com.*\/5550001\?fields=instagram_business_account/, () => json(200, { instagram_business_account: { id: IG_USER, username: 'headbuyer.zip' } })];
  let audioQ = []; let made = null; let published = 0;
  let m = mockFetch([
    OPENVERSE, AUDIO_FILE, LINKED,
    [/graph\.facebook\.com.*\/ig_audio\?/, (u) => { const q = new URL(u).searchParams; audioQ.push(q.get('search_query')); assert.equal(q.get('user_id'), IG_USER); assert.equal(q.get('access_token'), FB_PAGE); return json(200, { audio: [{ audio_id: 'AUD1', title: 'Sunny Day', display_artist: 'Band', duration_in_ms: 30000, is_ads_eligible: true }] }); }],
    [(u, o) => new RegExp(`graph\\.facebook\\.com.*\\/${IG_USER}\\/media\\?`).test(u) && o.method === 'POST', (u, o) => { made = Object.fromEntries(form(o)); return json(200, { id: 'IGFB1' }); }],
    [/graph\.facebook\.com.*\/IGFB1\?fields=status_code/, () => json(200, { status_code: 'FINISHED' })],
    [(u, o) => new RegExp(`graph\\.facebook\\.com.*\\/${IG_USER}\\/media_publish`).test(u) && o.method === 'POST', (u, o) => { published++; assert.equal(form(o).get('creation_id'), 'IGFB1'); return json(200, { id: '18000000000000009' }); }],
    [/graph\.instagram\.com.*\/18000000000000009\?fields=id%2Cpermalink/, () => json(200, { id: '18000000000000009', permalink: 'https://www.instagram.com/reel/AUD/' })],
    [/graph\.instagram\.com.*\/18000000000000009\/comments/, () => json(200, { id: 'IGCM1' })],
  ]);
  const link = await social.igAudioLink(OWNER, ig.id, { force: true });
  assert.equal(link.ok, true, link.reason);
  assert.equal(link.ig_user_id, IG_USER);
  for (let i = 0; i < 4; i++) await crosspost.tick();
  m.restore();
  const row = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job.id);
  assert.equal(row.status, 'published', row.last_error_message);
  assert.equal(published, 1);
  assert.equal(audioQ[0], bgm.MOODS.chill.ig[0], '상품 분위기(잔잔한) 검색어로 찾음');
  assert.equal(made.media_type, 'REELS');
  assert.deepEqual(JSON.parse(made.audio_configuration), { audio_id: 'AUD1', audio_volume: 100, video_volume: 0 });
  const reel = db.one('SELECT * FROM media_assets WHERE id = ?', tokenOf(made.video_url));
  assert.ok(reel.rights_note.includes('"손 안 대고 침대 변신 🤯"') && !reel.rights_note.includes('BGM "'), '타이틀만 넣은 사본 (음악은 인스타그램이 붙임)');
  assert.equal(reel.audio, 'silent');
  const c = JSON.parse(row.containers);
  assert.equal(c.via, 'facebook');
  assert.equal(c.ig_audio.title, 'Sunny Day');
  assert.equal(crosspost.childrenOf([job.id]).get(job.id)[0].ig_audio.title, 'Sunny Day', '예약 목록·미리보기에 붙인 음악');

  // 음악을 붙인 컨테이너를 못 만들면 → 무료 배경음악을 넣은 사본으로 인스타그램 경로
  const job2 = sched('인스타그램 음악 실패');
  due(job2);
  let igParams = null;
  m = mockFetch([
    OPENVERSE, AUDIO_FILE, LINKED,
    [/graph\.facebook\.com.*\/ig_audio\?/, () => json(200, { audio: [{ audio_id: 'AUD2', title: 'Rainy', display_artist: 'Duo', duration_in_ms: 30000 }] })],
    [(u, o) => new RegExp(`graph\\.facebook\\.com.*\\/${IG_USER}\\/media\\?`).test(u) && o.method === 'POST', () => json(400, { error: { message: 'Audio is not available for this account', type: 'OAuthException', code: 100 } })],
    [(u, o) => /graph\.instagram\.com.*\/me\/media\?/.test(u) && o.method === 'POST', (u, o) => { igParams = Object.fromEntries(form(o)); return json(200, { id: 'REEL2' }); }],
    [/graph\.instagram\.com.*\/REEL2\?fields=status_code/, () => json(200, { status_code: 'FINISHED' })],
    [/graph\.instagram\.com.*\/me\/media_publish/, () => json(200, { id: '18000000000000010' })],
    [/graph\.instagram\.com.*\/18000000000000010\?fields=id%2Cpermalink/, () => json(200, { id: '18000000000000010', permalink: 'https://www.instagram.com/reel/BGM/' })],
    [/graph\.instagram\.com.*\/18000000000000010\/comments/, () => json(200, { id: 'IGCM2' })],
  ]);
  for (let i = 0; i < 4; i++) await crosspost.tick();
  m.restore();
  const row2 = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job2.id);
  assert.equal(row2.status, 'published', row2.last_error_message);
  const c2 = JSON.parse(row2.containers);
  assert.equal(c2.audio_failed, true);
  assert.match(c2.audio_note, /무료 배경음악/);
  assert.ok(!igParams.audio_configuration, '인스타그램 경로에는 음악 설정 없음');
  const reel2 = db.one('SELECT * FROM media_assets WHERE id = ?', tokenOf(igParams.video_url));
  assert.equal(reel2.audio, 'bgm', '무료 배경음악을 넣은 사본');
  assert.ok(reel2.rights_note.includes('BGM "'));
  assert.equal(social.getOwned(OWNER, ig.id).ig_audio.ok, false, '권한 문제를 계정에 적어 둠 (6시간 뒤 다시 확인)');
});

test('영상 꾸미기 API: 곡 후보·미리 듣기·인스타그램 음악 확인은 로그인 필요', async () => {
  const app = require('../server/app').createApp();
  const server = app.listen(0);
  const port = server.address().port;
  try {
    for (const u of ['/api/bgm/candidates?mood=bright', '/api/bgm/1/audio', '/api/social-accounts/1/ig-audio', '/api/reel-title.png?t=a&emoji=off']) {
      const res = await global.fetch(`http://127.0.0.1:${port}${u}`);
      assert.equal(res.status, 401, u);
    }
  } finally { server.close(); }
});
