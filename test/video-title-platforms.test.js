'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setupEnv, makeVideo } = require('./helpers');

/**
 * 플랫폼별 영상 타이틀 ON/OFF (2026-12-18 사용자 요청)
 * - 예약(publication_jobs.video_title_platforms)에 스레드·인스타그램·페이스북 각각 타이틀을 넣을지 남긴다.
 * - 값이 없으면 예전처럼 셋 다 넣음. 예전 예약 중 video_title 이 '' 인 건 "타이틀 없이 올리기"라 셋 다 끔.
 * - 끈 플랫폼은 타이틀 없이 (BGM 이 있으면 BGM 만 입힌 사본, 없으면 원본) 으로 게시한다.
 * - 사전 준비(prepare)는 실제로 필요한 사본만 중복 없이 만든다.
 */
const dir = setupEnv('video-title-platforms');
process.env.PUBLIC_BASE_URL = 'https://autopilot.example.com';
const db = require('../server/db');
db.open();
const settings = require('../server/settings');
const assets = require('../server/services/assets');
const bgm = require('../server/services/bgm');
const videotitle = require('../server/services/videotitle');
const publisher = require('../server/services/publisher');
const crosspost = require('../server/services/crosspost');

const OWNER = 1;
const LINK = 'https://link.coupang.com/a/PLATTITLE1';
const DISC = settings.getSection('publishing').disclosure_text;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
settings.saveSection('budget', { gemini_cost_verified: true });

function product(title) {
  return Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, ?, 'write', ?, ?)", OWNER, title, JSON.stringify({ shorten_url: LINK }),
    JSON.stringify({ product_info: { summary: `${title} 설명`, features: ['수납'], target_users: ['정리'] } })).lastInsertRowid);
}
/** 예약 줄(platform_posts)을 만들려면 계정 줄이 필요 — 외부 호출 없이 DB 줄만 넣는다 */
function socialAccount(platform) {
  return Number(db.run("INSERT INTO social_accounts (owner_id, platform, external_id, username, name, enc_secret, settings, is_default) VALUES (?,?,?,?,?,?,?,1)",
    OWNER, platform, `ext-${platform}-${Date.now()}`, platform === 'instagram' ? 'headbuyer.zip' : null, platform === 'instagram' ? '헤드바이어' : '살림 페이지', 'x', '{}').lastInsertRowid);
}
async function video(pid, name, seconds = 3) {
  const a = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, name, { seconds }), kind: 'original_video', sourceType: 'upload', rights: 'owned' });
  return a.id;
}
const base = (vid, extra = {}) => ({
  scheduled_at: new Date(Date.now() + 3600000).toISOString(), media_asset_ids: [vid], video_title: '현관 정리 끝판왕',
  post_text: '현관 정리가 이렇게 쉬워졌어요. 신발장 위 자투리 공간이 수납 자리가 됐어요.', comment_text: `여기 있어요 👉 ${LINK}\n\n${DISC}`,
  ...extra,
});
const titleCopies = (pid) => db.all("SELECT * FROM media_assets WHERE product_id = ? AND asset_type = 'video' AND deleted_at IS NULL AND rights_note LIKE '%공통 영상 타이틀%' AND source_type != 'bgm_mix' ORDER BY id", pid);

test('플랫폼별 체크 값 읽기·저장 모양: 값이 없으면 셋 다 켜짐, 예전 \"타이틀 없이\" 예약은 셋 다 꺼짐', () => {
  assert.deepEqual(videotitle.platformsOf({ video_title: '문구' }), { threads: true, instagram: true, facebook: true }, '예전 예약(자동·직접 문구)은 셋 다 넣음');
  assert.deepEqual(videotitle.platformsOf({ video_title: '' }), { threads: false, instagram: false, facebook: false }, 'video_title "" = 타이틀 없이 올린 예전 예약');
  assert.deepEqual(videotitle.platformsOf({ video_title: null }), { threads: true, instagram: true, facebook: true }, '비우면 자동 = 셋 다 넣음');
  assert.deepEqual(videotitle.platformsOf({ video_title_platforms: '{"threads":true,"instagram":false,"facebook":true}' }),
    { threads: true, instagram: false, facebook: true }, 'DB JSON 문자열');
  assert.deepEqual(videotitle.platformsOf({ video_title_platforms: { facebook: false } }), { threads: true, instagram: true, facebook: false }, '빠진 플랫폼은 켜짐');
  assert.deepEqual(videotitle.flagsPatch({ threads: false }), { threads: false, instagram: true, facebook: true }, '보낸 값은 셋 다 채워 저장');
  assert.equal(videotitle.flagsPatch(undefined), null, '안 보내면 바꾸지 않음');
  assert.equal(videotitle.flagsPatch('전부 꺼짐'), null, '이상한 값은 무시');
});

test('타이틀 문구 결정: 끈 플랫폼은 빈 문구(off), 켠 플랫폼은 직접 쓴 문구 그대로', () => {
  const job = { id: 999, video_title: '현관 정리 끝판왕', video_title_platforms: JSON.stringify({ threads: true, instagram: false, facebook: true }) };
  assert.deepEqual(videotitle.info(job, { platform: 'threads' }), { title: '현관 정리 끝판왕', source: 'manual' });
  assert.deepEqual(videotitle.info(job, { platform: 'instagram' }), { title: '', source: 'off' }, '인스타그램만 껐다');
  assert.deepEqual(videotitle.info(job, { platform: 'facebook' }), { title: '현관 정리 끝판왕', source: 'manual' });
  assert.equal(videotitle.info(job).title, '현관 정리 끝판왕', 'platform 없이 부르면 공통 문구 (스타일 조회 등)');
  const off = { id: 998, video_title: '현관 정리 끝판왕', video_title_platforms: JSON.stringify({ threads: false, instagram: false, facebook: false }) };
  for (const p of videotitle.PLATFORMS) assert.equal(videotitle.info(off, { platform: p }).title, '', `${p}: 전부 꺼짐`);
});

test('예약 저장·고치기: 플랫폼별 체크 상태가 남고, 문구는 건드리지 않고 체크만 바꿀 수 있다', async () => {
  const pid = product('플랫폼별 타이틀 예약');
  const vid = await video(pid, 'plat-save.mp4');
  const job = publisher.schedule(OWNER, pid, base(vid, { video_title_platforms: { threads: false, instagram: true, facebook: true } }));
  assert.deepEqual(job.video_title_platforms, { threads: false, instagram: true, facebook: true }, '예약 결과에 체크 상태');
  const row = db.one('SELECT video_title, video_title_platforms FROM publication_jobs WHERE id = ?', job.id);
  assert.equal(row.video_title, '현관 정리 끝판왕');
  assert.deepEqual(JSON.parse(row.video_title_platforms), { threads: false, instagram: true, facebook: true }, 'DB 에 JSON 으로 저장');

  // 체크만 바꾸기 (+ 새 예약처럼 셋 다 켜기)
  const on = await publisher.edit(OWNER, job.id, { video_title_platforms: { threads: true, instagram: true, facebook: true } });
  assert.deepEqual(on.publication.video_title_platforms, { threads: true, instagram: true, facebook: true });
  assert.equal(on.publication.video_title, '현관 정리 끝판왕', '체크만 바꿔도 쓴 문구는 그대로');
  assert.deepEqual(on.changed, ['media']);

  // 하나만 끄기 — 다시 켜도 문구가 살아 있다
  await publisher.edit(OWNER, job.id, { video_title_platforms: { threads: true, instagram: false, facebook: true } });
  const offAgain = await publisher.edit(OWNER, job.id, { video_title: '현관 정리 끝판왕', video_title_platforms: { threads: true, instagram: true, facebook: false } });
  assert.deepEqual(offAgain.publication.video_title_platforms, { threads: true, instagram: true, facebook: false });
  assert.equal(db.one('SELECT video_title FROM publication_jobs WHERE id = ?', job.id).video_title, '현관 정리 끝판왕');

  // 예약 화면용 미리보기: 플랫폼마다 타이틀이 붙는지 그대로 알려 준다
  const pv = publisher.previewInfo(OWNER, job.id);
  assert.deepEqual(pv.video_title_platforms, { threads: true, instagram: true, facebook: false });
  assert.equal(pv.platform_titles.threads.title, '현관 정리 끝판왕');
  assert.equal(pv.platform_titles.instagram.title, '현관 정리 끝판왕');
  assert.equal(pv.platform_titles.facebook.title, '', '페이스북은 타이틀 없이');
  assert.equal(pv.platform_titles.facebook.on, false);
  assert.equal(pv.video_title, '현관 정리 끝판왕', '예전 화면(스레드 공통 타이틀)과도 맞는다');
  publisher.cancel(OWNER, job.id);
});

test('게시 영상: 끈 플랫폼은 타이틀 사본을 안 쓰고 원본 그대로 (BGM 이 있으면 BGM 만 입힌 사본)', async () => {
  const pid = product('플랫폼별 게시 영상');
  const vid = await video(pid, 'plat-publish.mp4');
  const job = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, scheduled_at, dedupe_key, video_title, video_title_platforms) VALUES (?,?,?,?,?,?,?,?)",
    pid, OWNER, db.S([vid]), '본문', new Date(Date.now() + 3600000).toISOString(), `plat-pub-${Date.now()}`, '현관 정리 끝판왕',
    db.S({ threads: false, instagram: true, facebook: true })).lastInsertRowid);
  const src = db.one('SELECT * FROM media_assets WHERE id = ?', vid);

  const threads = await videotitle.publishVideo(job, src, { platform: 'threads' });
  assert.equal(threads.id, vid, '스레드는 타이틀 사본 없이 원본');
  assert.equal(threads.title, '');
  assert.equal(titleCopies(pid).length, 0, '아직 타이틀 사본을 만들지 않음');

  const ig = await videotitle.publishVideo(job, src, { platform: 'instagram' });
  assert.notEqual(ig.id, vid, '인스타그램은 타이틀 사본');
  assert.equal(ig.title, '현관 정리 끝판왕');
  assert.equal(titleCopies(pid).length, 1);
  const fb = await videotitle.publishVideo(job, src, { platform: 'facebook' });
  assert.equal(fb.id, ig.id, '같은 문구·스타일이면 사본 하나를 같이 쓴다 (다시 인코딩 없음)');

  // 인스타그램 예약 줄(reel_title)도 이 플랫폼 기준으로
  db.run("INSERT INTO platform_posts (owner_id, publication_id, product_id, platform, account_id, caption) VALUES (?,?,?, 'instagram', ?, '본문')", OWNER, job, pid, socialAccount('instagram'));
  const kid = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job);
  assert.equal(crosspost.reelTitleFor(crosspost.decorate(kid)), '현관 정리 끝판왕');
  db.run("UPDATE publication_jobs SET video_title_platforms = ? WHERE id = ?", db.S({ threads: false, instagram: false, facebook: true }), job);
  assert.equal(crosspost.reelTitleFor(crosspost.decorate(db.one('SELECT * FROM platform_posts WHERE id = ?', kid.id))), '', '인스타그램을 끄면 릴스 타이틀도 없음');
  const igOff = await crosspost.titledVideo({ ...db.one('SELECT * FROM platform_posts WHERE id = ?', kid.id), platform: 'instagram' }, src);
  assert.equal(igOff.id, vid, '끈 플랫폼은 타이틀 없는 영상');
  assert.equal(igOff.title, '');
});

test('BGM 이 있으면 끈 플랫폼은 BGM 만 입힌 사본으로 (타이틀 글자 없음)', async () => {
  const audio = path.join(dir, 'bgm.mp3');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'libmp3lame', '-b:a', '96k', audio]);
  settings.saveSection('bgm', { ...settings.getSection('bgm'), enabled: true });
  const track = (await bgm.add({ buffer: fs.readFileSync(audio), filename: '잔잔한 저녁.mp3', mood: 'calm' })).track;
  const pid = product('BGM 만 입힌 사본');
  const vid = await video(pid, 'plat-bgm.mp4', 4);
  const job = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, scheduled_at, dedupe_key, video_title, video_title_platforms, bgm_mode, bgm_track_id) VALUES (?,?,?,?,?,?,?,?, 'pick', ?)",
    pid, OWNER, db.S([vid]), '본문', new Date(Date.now() + 3600000).toISOString(), `plat-bgm-${Date.now()}`, '현관 정리 끝판왕',
    db.S({ threads: false, instagram: true, facebook: false }), track.id).lastInsertRowid);
  const src = db.one('SELECT * FROM media_assets WHERE id = ?', vid);
  const threads = await videotitle.publishVideo(job, src, { platform: 'threads' });
  assert.notEqual(threads.id, vid, '타이틀 없이 BGM 만 입힌 사본');
  assert.equal(threads.title, '');
  assert.deepEqual(threads.bgm && { id: threads.bgm.id, title: threads.bgm.title }, { id: track.id, title: '잔잔한 저녁' });
  const mixed = db.one('SELECT * FROM media_assets WHERE id = ?', threads.id);
  assert.equal(mixed.source_type, 'bgm_mix');
  assert.equal(titleCopies(pid).length, 0, '타이틀 사본은 만들지 않음');
  const ig = await videotitle.publishVideo(job, src, { platform: 'instagram' });
  assert.equal(ig.title, '현관 정리 끝판왕');
  assert.equal(db.one('SELECT source_type FROM media_assets WHERE id = ?', ig.id).source_type, 'bgm_mix', '타이틀 사본 위에 BGM');
});

test('사전 준비: 필요한 사본만 중복 없이 (타이틀 켠 조합 1개 + 끈 플랫폼용 원본)', async () => {
  db.run("UPDATE publication_jobs SET publication_status = 'cancelled' WHERE publication_status = 'scheduled'"); // 앞 테스트 예약은 사전 준비 대상에서 빼기
  const pid = product('사전 준비 조합');
  const vid = await video(pid, 'plat-prep.mp4');
  const job = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, scheduled_at, dedupe_key, video_title, video_title_platforms) VALUES (?,?,?,?,?,?,?,?)",
    pid, OWNER, db.S([vid]), '본문', new Date(Date.now() + 60000).toISOString(), `plat-prep-${Date.now()}`, '현관 정리 끝판왕',
    db.S({ threads: true, instagram: false, facebook: true })).lastInsertRowid);
  db.run("INSERT INTO platform_posts (owner_id, publication_id, product_id, platform, account_id, caption) VALUES (?,?,?, 'instagram', ?, '본문')", OWNER, job, pid, socialAccount('instagram'));
  const fbAcc = socialAccount('facebook');
  db.run("INSERT INTO platform_posts (owner_id, publication_id, product_id, platform, account_id) VALUES (?,?,?, 'facebook', ?)", OWNER, job, pid, fbAcc);

  assert.equal(await videotitle.prepare({ hours: 6, limit: 1 }), 1, '사본을 새로 만든 것으로 셈');
  assert.equal(titleCopies(pid).length, 1, '타이틀 사본은 문구·스타일 조합마다 1개 (스레드·페이스북이 같이 씀)');
  assert.equal(await videotitle.prepare({ hours: 6, limit: 1 }), 0, '이미 다 있으면 다시 만들지 않음');

  // 셋 다 끄면 타이틀 사본 없이 (BGM 이 꺼져 있으면 원본 그대로) 준비된다
  const pid2 = product('사전 준비 전부 끔');
  const vid2 = await video(pid2, 'plat-prep-off.mp4');
  db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, scheduled_at, dedupe_key, video_title, video_title_platforms) VALUES (?,?,?,?,?,?,?,?)",
    pid2, OWNER, db.S([vid2]), '본문', new Date(Date.now() + 3600000).toISOString(), `plat-prep-off-${Date.now()}`, '현관 정리 끝판왕',
    db.S({ threads: false, instagram: false, facebook: false }));
  await videotitle.prepare({ hours: 6, limit: 5 });
  assert.equal(titleCopies(pid2).length, 0, '모두 꺼 두면 타이틀 사본을 만들지 않음');
});
