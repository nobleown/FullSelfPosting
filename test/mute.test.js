'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { setupEnv } = require('./helpers');

/**
 * 영상 소리 정책 (2026-12-19 사용자 요청)
 * - 기존 무음 기본값 폐기: 기본은 원래 소리 유지, 예약에서 '무음'을 체크했을 때만 무음으로 게시
 * - 무음 체크 시 BGM 도 넣지 않는다 (무음 = 소리 없음)
 * - 무음은 발행용 사본으로만 만들고 원본 자산은 바꾸지 않는다
 */
const dir = setupEnv('mute');
process.env.PUBLIC_BASE_URL = 'https://autopilot.example.com';
const db = require('../server/db');
db.open();
const settings = require('../server/settings');
const assets = require('../server/services/assets');
const ffmpeg = require('../server/services/ffmpeg');
const bgm = require('../server/services/bgm');
const publisher = require('../server/services/publisher');
const videotitle = require('../server/services/videotitle');

const OWNER = 1;
const LINK = 'https://link.coupang.com/a/TEST123';
const DISC = settings.getSection('publishing').disclosure_text;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (?, 'owner@x.co', '테스터', 'x', 'admin')", OWNER);

function makeSoundVideo(name, { seconds = 4, freq = 440 } = {}) {
  const f = path.join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=360x640:rate=30:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', f]);
  return fs.readFileSync(f);
}
function makeAudio(name, { seconds = 3, freq = 660 } = {}) {
  const f = path.join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`, '-c:a', 'libmp3lame', '-b:a', '96k', f]);
  return fs.readFileSync(f);
}
const maxVol = (file) => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  return Number(r.stderr.match(/max_volume: (-?[\d.]+)/)?.[1]);
};
const product = (title) => Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, ?, 'write', ?, ?)",
  OWNER, title, JSON.stringify({ shorten_url: LINK }),
  JSON.stringify({ product_info: { summary: `${title} 설명`, features: ['수납'], target_users: ['정리'] } })).lastInsertRowid);
async function soundVideo(pid, name, freq) {
  const a = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeSoundVideo(name, { freq }), kind: 'original_video', sourceType: 'upload', rights: 'owned' });
  assert.ok((await ffmpeg.probe(assets.absPath(a.storage_key))).audible, '준비: 소리 있는 영상 저장 시 유지');
  return a;
}
const base = (vid) => ({
  scheduled_at: new Date(Date.now() + 3600000).toISOString(), media_asset_ids: [vid], video_title: '',
  post_text: '주방 살림이 확 편해지는 수납함이에요', comment_text: `여기 있어요 👉 ${LINK}\n\n${DISC}`,
});
const jobRow = (id) => db.one('SELECT * FROM publication_jobs WHERE id = ?', id);
const assetFile = (id) => assets.absPath(db.one('SELECT storage_key FROM media_assets WHERE id = ?', id).storage_key);

test('BGM 곡 준비', async () => {
  const t = (await bgm.add({ buffer: makeAudio('밝은 곡.mp3'), filename: '밝은 곡.mp3', mood: 'bright' })).track;
  assert.ok(t.id);
});

test('기본값(무음 체크 해제): 원래 소리 유지 + BGM 믹싱, 예약에 mute=0 저장', async () => {
  const pid = product('수납함 기본');
  const vid = await soundVideo(pid, 'default.mp4', 440);
  const job = publisher.schedule(OWNER, pid, base(vid.id));
  assert.equal(job.mute, false, '기본은 무음 아님');
  assert.equal(jobRow(job.id).mute, 0);
  const v = await videotitle.publishVideo(jobRow(job.id), vid);
  assert.equal(v.mute, false);
  assert.ok(v.bgm && v.bgm.id, 'BGM 이 깔림');
  assert.ok((await ffmpeg.probe(assetFile(v.id))).audible && maxVol(assetFile(v.id)) > -20, '게시 영상에 소리 있음');
  // BGM 안 넣기(none)여도 원래 소리는 그대로
  const pid2 = product('수납함 BGM없음');
  const vid2 = await soundVideo(pid2, 'none.mp4', 445);
  const job2 = publisher.schedule(OWNER, pid2, { ...base(vid2.id), bgm_mode: 'none' });
  const v2 = await videotitle.publishVideo(jobRow(job2.id), vid2);
  assert.equal(v2.id, vid2.id, 'BGM 없으면 원본 영상 그대로');
  assert.ok(maxVol(assetFile(v2.id)) > -20, '원래 소리 유지');
});

test('무음 체크: 무음 사본으로 게시하고 BGM 도 넣지 않으며 원본은 그대로', async () => {
  const pid = product('수납함 무음');
  const vid = await soundVideo(pid, 'muted.mp4', 450);
  const job = publisher.schedule(OWNER, pid, { ...base(vid.id), mute: true });
  assert.equal(job.mute, true);
  assert.equal(jobRow(job.id).mute, 1);
  assert.equal(job.bgm.label, '무음');
  const v = await videotitle.publishVideo(jobRow(job.id), vid);
  assert.equal(v.mute, true);
  assert.equal(v.bgm, null, '무음이면 BGM 없음');
  assert.notEqual(v.id, vid.id, '무음 사본으로 게시');
  const info = await ffmpeg.probe(assetFile(v.id));
  assert.ok(info.has_audio && info.silent_audio && !info.audible && maxVol(assetFile(v.id)) < -80, '게시 영상은 진짜 무음');
  // 원본 자산은 바뀌지 않아 다른 예약에서 소리 있게 쓸 수 있다
  assert.ok(maxVol(assetFile(vid.id)) > -20, '원본 소리 그대로');
  assert.equal(db.one('SELECT audio FROM media_assets WHERE id = ?', vid.id).audio, 'kept');
  // bgm.ensure 도 무음 예약에는 곡을 깔지 않는다
  assert.equal(await bgm.ensure(jobRow(job.id), vid), null);
  assert.equal(await bgm.choose(jobRow(job.id)), null);
});

test('타이틀이 있어도 무음 체크하면 타이틀 사본을 무음으로, 아니면 소리 유지', async () => {
  const pid = product('수납함 타이틀무음');
  const vid = await soundVideo(pid, 'title-muted.mp4', 455);
  const job = publisher.schedule(OWNER, pid, { ...base(vid.id), video_title: '이거 진짜 편해요', mute: true });
  const v = await videotitle.publishVideo(jobRow(job.id), vid);
  assert.equal(v.title, '이거 진짜 편해요');
  assert.ok(maxVol(assetFile(v.id)) < -80, '타이틀 있는 무음 영상');
  const pid2 = product('수납함 타이틀소리');
  const vid2 = await soundVideo(pid2, 'title-sound.mp4', 460);
  const job2 = publisher.schedule(OWNER, pid2, { ...base(vid2.id), video_title: '이거 진짜 편해요', bgm_mode: 'none' });
  const v2 = await videotitle.publishVideo(jobRow(job2.id), vid2);
  assert.ok(maxVol(assetFile(v2.id)) > -20, '타이틀 사본도 원래 소리 유지');
});

test('예약 고치기로 무음 켜고 끄기', async () => {
  const pid = product('수납함 고치기');
  const vid = await soundVideo(pid, 'edit.mp4', 465);
  const job = publisher.schedule(OWNER, pid, base(vid.id));
  const on = await publisher.edit(OWNER, job.id, { mute: true });
  assert.equal(on.publication.mute, true);
  assert.equal(jobRow(job.id).mute, 1);
  const v = await videotitle.publishVideo(jobRow(job.id), vid);
  assert.ok(maxVol(assetFile(v.id)) < -80, '고친 뒤 무음으로 게시');
  const off = await publisher.edit(OWNER, job.id, { mute: false });
  assert.equal(off.publication.mute, false);
  assert.equal(jobRow(job.id).mute, 0);
  const same = await publisher.edit(OWNER, job.id, { mute: false });
  assert.deepEqual(same.changed, [], '같은 값이면 바꿀 것 없음');
});
