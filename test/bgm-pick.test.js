'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setupEnv, makeVideo } = require('./helpers');

/**
 * 영상 BGM 직접 고르기 (2026-12-17 사용자 요청)
 * - 예약마다 bgm_mode: 'auto'(AI 자동) · 'pick'(직접 고른 곡) · 'none'(안 넣기)
 * - GET /api/bgm 목록 · GET /api/bgm/:id/file 미리듣기
 */
const dir = setupEnv('bgm-pick');
process.env.PUBLIC_BASE_URL = 'https://autopilot.example.com';
const db = require('../server/db');
db.open();
const config = require('../server/config');
const settings = require('../server/settings');
const assets = require('../server/services/assets');
const ffmpeg = require('../server/services/ffmpeg');
const bgm = require('../server/services/bgm');
const publisher = require('../server/services/publisher');
const videotitle = require('../server/services/videotitle');
const { createApp } = require('../server/app');

const OWNER = 1;
const PW = 'Str0ng!Passw0rd';
const LINK = 'https://link.coupang.com/a/TEST123';
const DISC = settings.getSection('publishing').disclosure_text;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (?, 'owner@x.co', '테스터', 'x', 'admin')", OWNER);

function makeAudio(name, { seconds = 3, freq = 440 } = {}) {
  const f = path.join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`, '-c:a', 'libmp3lame', '-b:a', '96k', f]);
  return fs.readFileSync(f);
}

function product(title, owner = OWNER) {
  return Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, ?, 'write', ?, ?)", owner, title, JSON.stringify({ shorten_url: LINK }),
    JSON.stringify({ product_info: { summary: `${title} 설명`, features: ['수납'], target_users: ['정리'] } })).lastInsertRowid);
}
async function video(pid, name, seconds = 3, owner = OWNER) {
  const a = await assets.saveBuffer({ ownerId: owner, productId: pid, buffer: makeVideo(dir, name, { seconds }), kind: 'original_video', sourceType: 'upload', rights: 'owned' });
  return a.id;
}
const base = (vid) => ({
  scheduled_at: new Date(Date.now() + 3600000).toISOString(), media_asset_ids: [vid], video_title: '',
  post_text: '주방 살림이 확 편해지는 수납함이에요', comment_text: `여기 있어요 👉 ${LINK}\n\n${DISC}`,
});

const tracks = {};
test('BGM 처리 방법(mode) 읽기 — 예전 예약과 잘못된 값은 자동 선택', () => {
  assert.equal(bgm.modeOf({}), 'auto');
  assert.equal(bgm.modeOf({ bgm_mode: 'auto', bgm_track_id: 3 }), 'auto', '자동 선택이 기억해 둔 곡은 auto');
  assert.equal(bgm.modeOf({ bgm_mode: 'none', bgm_track_id: 3 }), 'none');
  assert.equal(bgm.modeOf({ bgm_mode: 'pick', bgm_track_id: 3 }), 'pick');
  assert.equal(bgm.modeOf({ bgm_mode: 'pick', bgm_track_id: 0 }), 'auto', '고른 곡이 없으면 자동');
  assert.equal(bgm.modeOf({ bgm_mode: '이상한값' }), 'auto');
});

test('곡 준비 + 직접 고를 수 있는 곡 확인(켜 둔 곡·운영자 공용/내 곡만)', async () => {
  tracks.bright = (await bgm.add({ buffer: makeAudio('밝은 아침.mp3', { freq: 520 }), filename: '밝은 아침.mp3', mood: 'bright' })).track;
  tracks.calm = (await bgm.add({ buffer: makeAudio('잔잔한 저녁.mp3', { freq: 320 }), filename: '잔잔한 저녁.mp3', mood: 'calm' })).track;
  assert.equal(bgm.chosen(OWNER, tracks.calm.id).id, tracks.calm.id);
  bgm.update(tracks.calm.id, { enabled: false });
  assert.equal(bgm.chosen(OWNER, tracks.calm.id), null, '꺼 둔 곡은 고를 수 없음');
  bgm.update(tracks.calm.id, { enabled: true });
  assert.equal(bgm.chosen(OWNER, 999999), null);
  assert.equal(bgm.summary({ bgm_mode: 'pick', bgm_track_id: tracks.calm.id }).label, '잔잔한 저녁');
  assert.equal(bgm.summary({ bgm_mode: 'none' }).label, 'BGM 없음');
  assert.equal(bgm.summary({}).label, 'AI 자동 선택');
});

test('BGM 안 넣기(none): 등록된 곡이 있어도 합성하지 않는다', async () => {
  const vid = await assets.saveBuffer({ ownerId: OWNER, productId: null, buffer: makeVideo(dir, 'none.mp4', { seconds: 3 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' });
  assert.ok((await bgm.ensure({ id: 0, owner_id: OWNER, bgm_mode: 'auto' }, vid)), '자동이면 곡이 깔림');
  assert.equal(await bgm.ensure({ id: 0, owner_id: OWNER, bgm_mode: 'none' }, vid), null, '안 넣기면 그대로');
  assert.equal(await bgm.ensure({ id: 0, owner_id: OWNER, bgm_mode: 'none', bgm_track_id: tracks.bright.id }, vid), null);
});

test('곡 직접 고르기(pick): 고른 곡 그대로 합성, 꺼지면 자동으로 돌아간다', async () => {
  const vid = await assets.saveBuffer({ ownerId: OWNER, productId: null, buffer: makeVideo(dir, 'pick.mp4', { seconds: 4 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' });
  const mixed = await bgm.ensure({ id: 0, owner_id: OWNER, bgm_mode: 'pick', bgm_track_id: tracks.calm.id }, vid);
  assert.ok(mixed, 'BGM 사본이 만들어짐');
  assert.equal(mixed.track.id, tracks.calm.id, '고른 곡으로 합성');
  const a = db.one('SELECT * FROM media_assets WHERE id = ?', mixed.id);
  assert.equal(a.source_type, 'bgm_mix');
  assert.equal((await ffmpeg.probe(assets.absPath(a.storage_key))).audible, true);

  // 운영자가 그 곡을 끄면 → 자동 선택으로 (예약 상태도 auto 로 맞춘다)
  const pid = product('BGM 자동 복귀');
  const jid = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, scheduled_at, dedupe_key, bgm_mode, bgm_track_id) VALUES (?,?,?,?,?,?,'pick',?)",
    pid, OWNER, db.S([]), '본문', new Date().toISOString(), `pick-fallback-${Date.now()}`, tracks.calm.id).lastInsertRowid);
  bgm.update(tracks.calm.id, { enabled: false });
  const auto = await bgm.ensure({ id: jid, owner_id: OWNER, product_id: pid, bgm_mode: 'pick', bgm_track_id: tracks.calm.id }, vid);
  assert.ok(auto, '자동 선택으로 곡이 깔림');
  assert.notEqual(auto.track.id, tracks.calm.id);
  const after = db.one('SELECT bgm_mode, bgm_track_id FROM publication_jobs WHERE id = ?', jid);
  assert.equal(after.bgm_mode, 'auto');
  assert.equal(after.bgm_track_id, auto.track.id, '자동이 고른 곡을 기억');
  bgm.update(tracks.calm.id, { enabled: true });
});

test('예약에 BGM 선택을 저장하고, 게시 영상에도 그대로 반영된다', async () => {
  // 직접 고른 곡
  const pid = product('국자 걸이');
  const vid = await video(pid, 'pick-job.mp4', 5);
  const job = publisher.schedule(OWNER, pid, { ...base(vid), bgm_mode: 'pick', bgm_track_id: tracks.calm.id });
  assert.equal(job.bgm_mode, 'pick');
  assert.equal(job.bgm_track_id, tracks.calm.id);
  assert.equal(job.bgm.label, '잔잔한 저녁', '목록·미리보기용 한 줄');
  const v = await videotitle.publishVideo(db.one('SELECT * FROM publication_jobs WHERE id = ?', job.id), vid);
  assert.ok(v.bgm && v.bgm.id === tracks.calm.id, '게시 영상에 고른 곡');
  assert.equal((await ffmpeg.probe(assets.absPath(db.one('SELECT storage_key FROM media_assets WHERE id = ?', v.id).storage_key))).audible, true);

  // 안 넣기
  const pid2 = product('행주');
  const vid2 = await video(pid2, 'none-job.mp4', 6);
  const job2 = publisher.schedule(OWNER, pid2, { ...base(vid2), bgm_mode: 'none' });
  assert.equal(job2.bgm_mode, 'none');
  assert.equal(job2.bgm_track_id, null);
  const v2 = await videotitle.publishVideo(db.one('SELECT * FROM publication_jobs WHERE id = ?', job2.id), vid2);
  assert.equal(v2.bgm, null, 'BGM 을 넣지 않음');

  // 자동 (보내지 않으면 auto)
  const pid3 = product('수세미');
  const vid3 = await video(pid3, 'auto-job.mp4', 7);
  const job3 = publisher.schedule(OWNER, pid3, base(vid3));
  assert.equal(job3.bgm_mode, 'auto');
  assert.equal(job3.bgm_track_id, null);

  // 없는 곡은 거부
  const pid4 = product('밀대');
  const vid4 = await video(pid4, 'bad-job.mp4', 8);
  assert.throws(() => publisher.schedule(OWNER, pid4, { ...base(vid4), bgm_mode: 'pick', bgm_track_id: 999999 }), (e) => e.code === 'VALIDATION');
});

test('예약 고치기: BGM 만 바꿔도 저장되고 만들어 둔 영상 컨테이너를 버린다', async () => {
  const pid = product('접이식 바구니');
  const vid = await video(pid, 'edit-job.mp4', 9);
  const job = publisher.schedule(OWNER, pid, { ...base(vid), bgm_mode: 'auto' });
  db.run("UPDATE publication_jobs SET platform_container_ids = ? WHERE id = ?", JSON.stringify({ items: { 9: 'c1' }, carousel: 'c2' }), job.id);

  const out = await publisher.edit(OWNER, job.id, { bgm_mode: 'pick', bgm_track_id: tracks.bright.id });
  assert.deepEqual(out.changed, ['bgm']);
  const after = db.one('SELECT * FROM publication_jobs WHERE id = ?', job.id);
  assert.equal(after.bgm_mode, 'pick');
  assert.equal(after.bgm_track_id, tracks.bright.id);
  assert.deepEqual(db.J(after.platform_container_ids, {}), {}, '게시 직전 컨테이너는 새로 만든다');

  const off = await publisher.edit(OWNER, job.id, { bgm_mode: 'none' });
  assert.equal(off.publication.bgm_mode, 'none');
  // 같은 값으로 다시 바꾸면 바뀐 것 없음
  const same = await publisher.edit(OWNER, job.id, { bgm_mode: 'none' });
  assert.deepEqual(same.changed, []);
});

test('API: GET /api/bgm 목록·미리듣기, 다른 회원 곡은 보이지 않는다', async () => {
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const root = `http://127.0.0.1:${server.address().port}`;
  const client = () => {
    let cookie = '';
    return async (method, p, body, { headers = {} } = {}) => {
      const res = await fetch(root + p, {
        method,
        headers: { 'x-requested-with': 'thread-autopilot', ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
      const sc = res.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      const ct = res.headers.get('content-type') || '';
      return { status: res.status, headers: res.headers, body: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
    };
  };
  try {
    const member = client();
    assert.equal((await member('POST', '/api/auth/signup', { email: 'member@x.co', name: '회원', password: PW })).status, 200);
    const memberId = db.one("SELECT id FROM users WHERE email = 'member@x.co'").id;

    let r = await member('GET', '/api/bgm');
    assert.equal(r.status, 200);
    assert.ok(r.body.items.length >= 2, '켜 둔 곡 목록');
    assert.equal(r.body.is_admin, false);
    const first = r.body.items.find((t) => t.id === tracks.bright.id);
    assert.equal(first.title, '밝은 아침');
    assert.equal(first.mood, 'bright');
    assert.equal(first.mood_label, '밝음·경쾌');
    assert.match(first.duration_text, /^\d+:\d{2}$/);
    assert.equal(first.url, `/api/bgm/${first.id}/file`);

    // 미리듣기 (범위 요청 지원)
    const file = await member('GET', `/api/bgm/${first.id}/file`, null, { headers: { range: 'bytes=0-99' } });
    assert.equal(file.status, 206, '미리듣기 범위 요청');
    assert.match(file.headers.get('content-type'), /audio/);

    // 내가 올린 곡은 나만 (다른 회원·운영자 공용 목록에는 안 보임)
    const mine = (await bgm.add({ ownerId: memberId, buffer: makeAudio('내 곡.mp3', { freq: 700 }), filename: '내 곡.mp3', mood: 'tech' })).track;
    r = await member('GET', '/api/bgm');
    assert.ok(r.body.items.some((t) => t.id === mine.id), '내 곡은 보임');
    const other = client();
    assert.equal((await other('POST', '/api/auth/signup', { email: 'other@x.co', name: '다른회원', password: PW })).status, 200);
    r = await other('GET', '/api/bgm');
    assert.equal(r.body.items.some((t) => t.id === mine.id), false, '남의 곡은 안 보임');
    assert.equal((await other('GET', `/api/bgm/${mine.id}/file`)).status, 404, '남의 곡 파일은 못 받음');

    // 꺼 둔 곡은 목록·미리듣기에서 빠짐
    bgm.update(tracks.calm.id, { enabled: false });
    r = await member('GET', '/api/bgm');
    assert.equal(r.body.items.some((t) => t.id === tracks.calm.id), false);
    assert.equal((await member('GET', `/api/bgm/${tracks.calm.id}/file`)).status, 404);
    bgm.update(tracks.calm.id, { enabled: true });

    // 운영자는 바로 올리기 버튼을 쓸 수 있다 (is_admin)
    db.run("UPDATE users SET role = 'admin' WHERE id = ?", memberId);
    r = await member('GET', '/api/bgm');
    assert.equal(r.body.is_admin, true);

    // 예약 전 확인: 예약 응답에 BGM 선택이 담긴다
    const pid = product('행거', memberId);
    const vid = await video(pid, 'api-job.mp4', 10, memberId);
    const job = publisher.schedule(memberId, pid, { ...base(vid), bgm_mode: 'pick', bgm_track_id: tracks.bright.id });
    assert.equal(job.bgm.label, '밝은 아침', '예약 응답에도 BGM 한 줄');
    const list = await member('GET', '/api/publications');
    const row = list.body.items.find((x) => x.id === job.id);
    assert.equal(row.bgm_mode, 'pick');
    assert.equal(row.bgm.label, '밝은 아침');
    const info = await member('GET', `/api/publications/${job.id}/edit`);
    assert.equal(info.body.publication.bgm_mode, 'pick');
    assert.equal(info.body.publication.bgm_track_id, tracks.bright.id);
  } finally {
    server.close();
  }
});
