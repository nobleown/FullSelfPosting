'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setupEnv, mockFetch, geminiReply, json, makeVideo } = require('./helpers');

const dir = setupEnv('bgm');
const db = require('../server/db');
db.open();
const config = require('../server/config');
const settings = require('../server/settings');
const creds = require('../server/credentials');
const assets = require('../server/services/assets');
const ffmpeg = require('../server/services/ffmpeg');
const bgm = require('../server/services/bgm');
const videotitle = require('../server/services/videotitle');

const OWNER = 1;

/** 소리 파일 만들기 (기본 MP3 3초 사인파) */
function makeAudio(name, { seconds = 3, freq = 440, ext = 'mp3' } = {}) {
  const f = path.join(dir, name);
  const codec = ext === 'wav' ? ['-c:a', 'pcm_s16le'] : ['-c:a', 'libmp3lame', '-b:a', '96k'];
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=${seconds}`, ...codec, f]);
  return fs.readFileSync(f);
}

/** 구간 평균 음량(dB) — 페이드아웃 확인용 */
function meanVolume(file, ss, t = 0.4) {
  const r = require('node:child_process').spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-ss', String(ss), '-t', String(t), '-i', file, '-af', 'volumedetect', '-f', 'null', '-']);
  const m = String(r.stderr).match(/mean_volume:\s*(-?[\d.]+) dB/);
  return m ? Number(m[1]) : null;
}

test('BGM 0곡이면 아무 것도 하지 않고 그대로 통과 (오류 없음)', async () => {
  assert.equal(bgm.list().length, 0);
  assert.equal(await bgm.ensure({ id: 0, owner_id: OWNER, post_text: '주방 살림' }, { id: 999 }), null);
  // 설정이 켜져 있어도 곡이 없으면 null
  assert.equal(settings.getSection('bgm').enabled, true);
});

test('BGM 설정: 볼륨·페이드 범위를 벗어나면 잘라서 저장', () => {
  const s = settings.saveSection('bgm', { enabled: false, volume: 5, fade_out_seconds: 99 }, null);
  assert.equal(s.enabled, false);
  assert.equal(s.volume, 1);
  assert.equal(s.fade_out_seconds, 5);
  const back = settings.saveSection('bgm', { enabled: true, volume: 0.3, fade_out_seconds: 1 }, null);
  assert.deepEqual(back, { enabled: true, volume: 0.3, fade_out_seconds: 1 });
});

test('BGM 올리기: 형식·용량 검증, 길이는 ffprobe 로 확인, 같은 파일은 한 번만', async () => {
  assert.equal(bgm.sniffAudio(Buffer.from('이건 소리가 아니에요')), null);
  assert.equal(bgm.sniffAudio(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0])).ext, 'mp3', 'ID3 없는 MP3 프레임');
  assert.equal(bgm.sniffAudio(Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt ', 'binary')).ext, 'wav');
  assert.equal(bgm.sniffAudio(Buffer.from('OggS\u0000\u0000\u0000\u0000', 'binary')).ext, 'ogg');
  await assert.rejects(bgm.add({ buffer: Buffer.from('hello world'), filename: 'x.mp3' }), (e) => e.code === 'ASSET_UNSUPPORTED');
  await assert.rejects(bgm.add({ buffer: Buffer.from('RIFF0000WAVEgarbage'), filename: 'broken.wav' }), (e) => ['FILE_CORRUPT', 'VALIDATION'].includes(e.code));
  await assert.rejects(bgm.add({ buffer: Buffer.alloc(bgm.MAX_BYTES + 1), filename: 'big.mp3' }), (e) => e.code === 'ASSET_TOO_LARGE');

  const buf = makeAudio('밝은 아침.mp3', { seconds: 3 });
  const { track, made } = await bgm.add({ buffer: buf, filename: '밝은 아침.mp3', mood: 'bright' });
  assert.equal(made, true);
  assert.equal(track.title, '밝은 아침');
  assert.equal(track.mood, 'bright');
  assert.ok(Math.abs(track.duration - 3) < 0.3, `길이 ${track.duration}`);
  assert.equal(track.enabled, true);
  assert.match(track.storage_key, /^bgm\/[0-9a-f]{32}\.mp3$/);
  assert.ok(fs.existsSync(path.join(config.dataDir, track.storage_key)), '영구 디스크의 bgm/ 에 저장');
  assert.equal(path.basename(config.bgmDir), 'bgm');

  const again = await bgm.add({ buffer: buf, filename: '같은 파일.mp3', mood: 'calm' });
  assert.equal(again.made, false);
  assert.equal(again.track.id, track.id, '같은 파일은 중복으로 쌓지 않음');
  assert.equal(bgm.list().length, 1);

  // 제목·분위기·켜기 바꾸기 / 잘못된 분위기는 거부
  const up = bgm.update(track.id, { title: '상쾌한 아침', mood: 'trendy', enabled: false });
  assert.equal(up.title, '상쾌한 아침');
  assert.equal(up.mood, 'trendy');
  assert.equal(up.enabled, false);
  assert.throws(() => bgm.update(track.id, { mood: '없는분위기' }), (e) => e.code === 'VALIDATION');
  bgm.update(track.id, { mood: 'bright', enabled: true });
});

test('AI 가 어울리는 곡을 고른다 (Gemini) — 실패하면 태그·랜덤 폴백', async () => {
  const calm = (await bgm.add({ buffer: makeAudio('잔잔한 저녁.mp3', { seconds: 2, freq: 330 }), filename: '잔잔한 저녁.mp3', mood: 'calm' })).track;
  const living = (await bgm.add({ buffer: makeAudio('주방의 하루.mp3', { seconds: 2, freq: 550 }), filename: '주방의 하루.mp3', mood: 'living' })).track;
  creds.save(0, 'gemini', { api_key: 'AIza-test-key' });

  const sent = [];
  const mock = mockFetch([[/generateContent/, (u, o) => { sent.push(JSON.parse(o.body)); return geminiReply({ track_id: calm.id, reason: '차분한 저녁 분위기' }); }]]);
  try {
    const picked = await bgm.choose({ id: 0, owner_id: OWNER, post_text: '포근한 침실 무드등' });
    assert.equal(picked.id, calm.id, 'AI 가 고른 곡');
  } finally { mock.restore(); }
  const gem = sent[0].generationConfig.responseSchema;
  assert.equal(gem.type, 'OBJECT');
  assert.equal('additionalProperties' in gem, false, 'Gemini responseSchema 에는 additionalProperties 를 보내지 않는다');

  // 저장된 곡이 있으면 AI 를 부르지 않고 그 곡 (다시 만들어도 같은 BGM)
  const kept = await bgm.choose({ id: 0, owner_id: OWNER, bgm_track_id: living.id, post_text: '포근한 침실 무드등' });
  assert.equal(kept.id, living.id);

  // AI 키가 없거나 실패하면 글의 분위기 낱말로 (주방 → 리빙·일상)
  creds.remove(0, 'gemini');
  const byTag = await bgm.choose({ id: 0, owner_id: OWNER, post_text: '주방 살림 수납 정리 꿀템' });
  assert.equal(byTag.id, living.id, `태그 폴백: ${byTag.title}`);
  // 낱말이 없어도 오류 없이 한 곡 (덜 쓴 곡)
  const any = await bgm.choose({ id: 0, owner_id: OWNER, post_text: 'ㅇㅇ' });
  assert.ok(any && any.enabled === 1);
});

test('AI 가 어울리는 곡을 고른다 (Claude) — 구조화 출력 스키마의 모든 object 에 additionalProperties: false', async () => {
  const calm = bgm.list().find((t) => t.mood === 'calm');
  creds.save(0, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const sent = [];
  const mk = mockFetch([
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
      sent.push(JSON.parse(o.body));
      return json(200, { id: 'msg_bgm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ track_id: calm.id, reason: '차분한 저녁 분위기' }) }],
        usage: { input_tokens: 200, output_tokens: 30 } });
    }],
  ]);
  let picked;
  try {
    picked = await bgm.choose({ id: 0, owner_id: OWNER, post_text: '포근한 침실 무드등' });
  } finally { mk.restore(); creds.remove(0, 'anthropic'); }
  assert.equal(picked.id, calm.id, 'Claude 가 고른 곡');
  assert.equal(sent.length, 1, 'Gemini 키 없이 Claude 1회 호출');
  const schema = sent[0].output_config.format.schema;
  assert.equal(sent[0].output_config.format.type, 'json_schema');
  assert.equal(sent[0].output_config.effort, 'low');
  // Anthropic structured outputs 규칙: 모든 object 타입에 additionalProperties: false 가 명시돼야 한다
  const walk = (node, at = 'schema') => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'object') assert.equal(node.additionalProperties, false, `${at} 에 additionalProperties: false`);
    for (const [k, v] of Object.entries(node.properties || {})) walk(v, `${at}.${k}`);
    if (node.items) walk(node.items, `${at}[]`);
  };
  walk(schema);
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['track_id']);
});

test('FFmpeg 실제 합성: 짧은 곡은 반복, 영상 길이 유지, 끝 페이드아웃, 원래 화면은 그대로', async () => {
  const track = bgm.list().find((t) => t.mood === 'living');
  const video = await assets.saveBuffer({ ownerId: OWNER, productId: null, buffer: makeVideo(dir, 'src.mp4', { seconds: 6 }), kind: 'original_video', sourceType: 'upload' });
  assert.equal((await ffmpeg.probe(assets.absPath(video.storage_key))).audible, false, '소리 트랙 없는 영상은 무음 트랙만 붙음');

  const out = path.join(dir, 'mixed.mp4');
  const r = await bgm.mixTo({ input: assets.absPath(video.storage_key), out, trackFile: bgm.absPath(track), duration: 6, volume: 0.3, fadeOut: 1 });
  assert.equal(r.volume, 0.3);
  const info = await ffmpeg.probe(out);
  assert.equal(info.audible, true, 'BGM 소리가 들어감');
  assert.ok(Math.abs(info.duration - 6) < 0.5, `2초 곡을 반복해 영상 길이(6초) 유지: ${info.duration}`);
  assert.equal(info.codec, 'h264');
  assert.equal(info.width, 720);
  assert.equal(info.height, 960);
  const mid = meanVolume(out, 2.5);
  const tail = meanVolume(out, 5.3, 0.6);
  assert.ok(mid != null && tail != null && tail < mid - 3, `끝 페이드아웃 (가운데 ${mid}dB → 끝 ${tail}dB)`);
});

test('BGM 사본은 저장할 때 소리를 지우지 않고, 같은 영상·같은 곡은 다시 만들지 않는다', async () => {
  const video = await assets.saveBuffer({ ownerId: OWNER, productId: null, buffer: makeVideo(dir, 'src2.mp4', { seconds: 5 }), kind: 'original_video', sourceType: 'upload' });
  const first = await bgm.ensure({ id: 0, owner_id: OWNER, post_text: '주방 살림' }, video);
  assert.ok(first && first.id && first.id !== video.id);
  const a = db.one('SELECT * FROM media_assets WHERE id = ?', first.id);
  assert.equal(a.asset_type, 'video');
  assert.equal(a.audio, 'bgm');
  assert.equal(a.source_type, 'bgm_mix');
  assert.match(a.rights_note, /공통 BGM/);
  assert.equal(a.include_in_post, 0, '게시 목록에 따로 끼어들지 않음');
  const info = await ffmpeg.probe(assets.absPath(a.storage_key));
  assert.equal(info.audible, true);
  assert.ok(Math.abs(info.duration - 5) < 0.6);
  // 무음 사본을 만들어도 원본(BGM 사본)은 바뀌지 않는다 (2026-12-19 비파괴)
  const muted = await assets.mutedCopy(first.id);
  assert.notEqual(muted.id, first.id);
  assert.equal((await ffmpeg.probe(assets.absPath(a.storage_key))).audible, true, '원본은 그대로 소리 있음');
  assert.equal((await ffmpeg.probe(assets.absPath(db.one('SELECT storage_key FROM media_assets WHERE id = ?', muted.id).storage_key))).audible, false, '무음 사본만 무음');
  const second = await bgm.ensure({ id: 0, owner_id: OWNER, post_text: '주방 살림' }, video);
  assert.equal(second.id, first.id, '같은 사본 재사용');
  assert.equal(second.made, false);
});

test('공통 영상: 타이틀을 넣은 뒤 BGM 까지 깔려 세 플랫폼에 같이 나간다 (미리 준비 포함)', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title) VALUES (?, '주방 살림 접이식 수납함')", OWNER).lastInsertRowid);
  const video = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, 'src3.mp4', { seconds: 6 }), kind: 'original_video', sourceType: 'upload' });
  const r = db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, scheduled_at, dedupe_key, video_title) VALUES (?,?,?,?,?,?,?)",
    pid, OWNER, db.S([video.id]), '본문', new Date(Date.now() + 3600000).toISOString(), `bgm-${Date.now()}`, '주방 살림 꿀템');
  const job = db.one('SELECT * FROM publication_jobs WHERE id = ?', r.lastInsertRowid);

  const v = await videotitle.publishVideo(job, video);
  assert.notEqual(v.id, video.id);
  assert.equal(v.title, '주방 살림 꿀템');
  assert.ok(v.bgm && v.bgm.id, 'BGM 정보도 함께 돌려줌');
  const a = db.one('SELECT * FROM media_assets WHERE id = ?', v.id);
  assert.match(a.rights_note, /공통 영상 타이틀/, '타이틀 사본 위에');
  assert.match(a.rights_note, /공통 BGM/, 'BGM 사본');
  assert.equal(a.audio, 'bgm');
  const info = await ffmpeg.probe(assets.absPath(a.storage_key));
  assert.equal(info.audible, true);
  assert.equal(info.codec, 'h264');
  assert.ok(Math.abs(info.duration - 6) < 0.6);
  assert.equal(db.one('SELECT bgm_track_id FROM publication_jobs WHERE id = ?', job.id).bgm_track_id, v.bgm.id, '고른 곡을 예약에 기억');
  assert.equal(db.one('SELECT used_count FROM bgm_tracks WHERE id = ?', v.bgm.id).used_count >= 1, true);

  const again = await videotitle.publishVideo(db.one('SELECT * FROM publication_jobs WHERE id = ?', job.id), video);
  assert.equal(again.id, v.id, '다시 만들어도 같은 영상 (게시 직전 재인코딩 없음)');
});

test('BGM 끄기·곡 모두 끄기·삭제: 영상은 원본 그대로', async () => {
  const video = await assets.saveBuffer({ ownerId: OWNER, productId: null, buffer: makeVideo(dir, 'src4.mp4', { seconds: 4 }), kind: 'original_video', sourceType: 'upload' });
  settings.saveSection('bgm', { enabled: false }, null);
  assert.equal(await bgm.ensure({ id: 0, owner_id: OWNER, post_text: '주방' }, video), null);
  settings.saveSection('bgm', { enabled: true }, null);

  for (const t of bgm.list()) bgm.update(t.id, { enabled: false });
  assert.equal(await bgm.ensure({ id: 0, owner_id: OWNER, post_text: '주방' }, video), null, '켜진 곡이 0개면 그대로');
  for (const t of bgm.list()) bgm.update(t.id, { enabled: true });

  const one = bgm.list()[0];
  const file = bgm.absPath(one);
  bgm.remove(one.id);
  assert.equal(fs.existsSync(file), false, '파일도 함께 지움');
  assert.equal(bgm.get(one.id), null);
  assert.ok(bgm.list().length >= 1, '다른 곡은 남음');
});
