'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db');
const settings = require('../settings');
const ffmpeg = require('./ffmpeg');
const assets = require('./assets');
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * 무료 BGM 보관함 + 영상 자동 합성 (사용자 요청 2026-12-16)
 * - 운영자가 운영자 화면에서 무료 상업용 BGM 을 올려 두면(Render 영구 디스크 /data/bgm/), 상품·영상 분위기에 어울리는 곡 1개를 골라
 *   스레드·인스타그램·페이스북이 함께 쓰는 공통 영상에 깐다.
 * - 등록된(켜진) 곡이 0개면 아무 것도 하지 않는다 (원래 소리 그대로 오류 없이 통과).
 * - 영상은 다시 인코딩하지 않고 소리만 새로 넣는다(-c:v copy) — 서버(512MB)에서 몇 초 안에 끝난다.
 * - 고른 곡은 예약(publication_jobs.bgm_track_id)에 남겨, 다시 만들 때도 같은 곡을 쓴다.
 *   만들어진 사본은 media_assets 에 rights_note 로 표시해 두고 같은 영상·같은 곡·같은 볼륨이면 다시 만들지 않는다.
 * - 2026-12-17 사용자 요청: 예약마다 BGM 을 직접 고르거나 끌 수 있다 (publication_jobs.bgm_mode).
 *   auto = AI 자동 선택(기본, 예전과 같음) · pick = 사용자가 고른 곡(bgm_track_id) · none = 이 영상엔 BGM 안 넣기
 * - 2026-12-19 사용자 요청: 영상은 기본적으로 원래 소리를 유지한다. 원래 소리가 있으면 그 위에 BGM 을 섞고,
 *   예약에서 '무음'(publication_jobs.mute)을 체크하면 원래 소리도 BGM 도 없이 무음으로 게시한다 (무음 = 소리 없음).
 */
const TAG = '공통 BGM';      // rights_note 앞부분 (만들어 둔 사본 찾기)
const V = 'v2';              // 필터·믹싱 규칙이 바뀌면 올린다 (v2: 원래 소리 위에 BGM 믹싱 — 예전 BGM만 있던 사본 재사용 방지)
const MAX_BYTES = 30 * 1024 * 1024;   // BGM 1곡 최대 30MB
const MAX_SECONDS = 30 * 60;          // 최대 30분
const MOODS = [
  { id: 'bright', label: '밝음·경쾌', tags: ['밝', '신나', '경쾌', '활기', '상큼', 'happy', 'upbeat', 'fun', 'bright', 'energetic'] },
  { id: 'calm', label: '차분·감성', tags: ['차분', '감성', '잔잔', '포근', '따뜻', 'calm', 'soft', 'emotional', 'acoustic', 'warm'] },
  { id: 'living', label: '리빙·일상', tags: ['일상', '살림', '집', '주방', '리빙', '정리', 'home', 'living', 'daily', 'cozy'] },
  { id: 'tech', label: '테크·깔끔', tags: ['테크', '가전', '깔끔', '미니멀', '세련', 'tech', 'clean', 'minimal', 'modern', 'gadget'] },
  { id: 'trendy', label: '트렌디', tags: ['트렌디', '힙', '유행', '감각', '숏폼', 'trendy', 'hip', 'catchy', 'viral', 'fashion'] },
];
const MOOD_IDS = MOODS.map((m) => m.id);
const moodLabel = (id) => MOODS.find((m) => m.id === id)?.label || id;
/** BGM 처리 방법: auto(자동 선택) · pick(직접 고른 곡) · none(이 영상엔 안 넣기) */
const MODES = ['auto', 'pick', 'none'];

/** 올릴 수 있는 소리 파일 (확장자 허용 목록 — 내용은 아래 sniffAudio 로 다시 확인) */
const AUDIO_EXT = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg' };

const absPath = (track) => path.join(config.dataDir, track.storage_key);
const jobOf = (job) => (job && typeof job === 'object' ? job : db.one('SELECT * FROM publication_jobs WHERE id = ?', Number(job)));

/**
 * 파일 앞부분(또는 전체 버퍼)으로 소리 형식 확인 — 확장자를 믿지 않는다.
 * MP3(ID3·프레임 싱크) / M4A·MP4(ftyp) / WAV(RIFF…WAVE) / OGG(OggS)
 */
function sniffAudio(buf) {
  const h = buf.subarray(0, 16);
  if (h.subarray(0, 3).toString() === 'ID3') return { mime: 'audio/mpeg', ext: 'mp3' };
  // MP3 프레임 싱크 (11비트 1, layer≠0, bitrate≠1111) — 확장자 없는 파일도 받는다
  if (h[0] === 0xff && (h[1] & 0xe0) === 0xe0 && ((h[1] >> 1) & 3) !== 0 && (h[2] >> 4) !== 0x0f) return { mime: 'audio/mpeg', ext: 'mp3' };
  if (h.subarray(4, 8).toString() === 'ftyp') {
    const brand = h.subarray(8, 12).toString();
    if (/^(M4A|M4B|mp42|isom|dash)/.test(brand)) return { mime: 'audio/mp4', ext: 'm4a' };
    return null;
  }
  if (h.subarray(0, 4).toString() === 'RIFF' && h.subarray(8, 12).toString() === 'WAVE') return { mime: 'audio/wav', ext: 'wav' };
  if (h.subarray(0, 4).toString() === 'OggS') return { mime: 'audio/ogg', ext: 'ogg' };
  return null;
}

const extOf = (name) => String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || '';
const cleanTitle = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 80);

function titleFromName(filename) {
  return cleanTitle(String(filename || '').replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ')) || '이름 없는 BGM';
}

/** 길이(초)·소리 트랙 확인 (ffprobe) */
async function probeAudio(file) {
  let info;
  try { info = await ffmpeg.probe(file); } catch (e) {
    throw new AppError('FILE_CORRUPT', { message: 'BGM 파일을 읽지 못했어요.', detail: e.detail || e.message });
  }
  const duration = Number(info.duration) || null;
  if (!duration || duration < 0.2) throw new AppError('VALIDATION', { message: '소리 길이를 확인할 수 없는 파일이에요.', hint: 'MP3·M4A·WAV·OGG 소리 파일인지 확인해 주세요.' });
  if (!info.has_audio) throw new AppError('VALIDATION', { message: '이 파일에는 소리(오디오 트랙)가 없어요.' });
  if (duration > MAX_SECONDS) throw new AppError('VALIDATION', { message: `BGM 은 ${MAX_SECONDS / 60}분 이하만 올릴 수 있어요.` });
  return { duration, mime: info.audio_codec === 'mp3' ? 'audio/mpeg' : null, codec: info.audio_codec };
}

function decorate(t) {
  if (!t) return null;
  return {
    ...t,
    tags: db.J(t.tags, []),
    mood_label: moodLabel(t.mood),
    enabled: !!t.enabled,
    url: `/api/admin/bgm/${t.id}/file`,
    duration_text: t.duration ? `${Math.floor(t.duration / 60)}:${String(Math.round(t.duration % 60)).padStart(2, '0')}` : '',
  };
}

/** 목록: 운영자 공용(0) + 이 운영자 곡. 켜진 곡 먼저, 분위기·제목 순 */
function list({ ownerId = null, enabledOnly = false } = {}) {
  const where = [];
  const args = [];
  if (ownerId != null) { where.push('(owner_id = 0 OR owner_id = ?)'); args.push(ownerId); }
  if (enabledOnly) where.push('enabled = 1');
  const rows = db.all(`SELECT * FROM bgm_tracks${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY enabled DESC, mood, title, id`, ...args);
  return rows.map(decorate);
}

const get = (id) => decorate(db.one('SELECT * FROM bgm_tracks WHERE id = ?', Number(id)));

/**
 * 예약의 BGM 처리 방법. 예전 예약(값 없음)과 'pick' 인데 고른 곡이 없으면 자동 선택.
 */
function modeOf(job) {
  if (job?.bgm_mode === 'none') return 'none';
  if (job?.bgm_mode === 'pick' && Number(job?.bgm_track_id) > 0) return 'pick';
  return 'auto';
}

/** 이 회원이 직접 고를 수 있는 곡인지 (켜 둔 곡만 · 운영자 공용 0 + 본인 곡) */
function chosen(ownerId, trackId) {
  const id = Number(trackId);
  if (!(id > 0)) return null;
  const t = db.one('SELECT * FROM bgm_tracks WHERE id = ? AND enabled = 1', id);
  if (!t) return null;
  const owner = Number(ownerId) || 0;
  if (t.owner_id !== 0 && t.owner_id !== owner) return null;
  return decorate(t);
}

/** 예약 목록·미리보기에 보여 줄 BGM 한 줄 (고른 곡 제목까지) */
function summary(job) {
  const mode = modeOf(job);
  const mute = !!job?.mute;
  const t = job?.bgm_track_id ? db.one('SELECT id, title, mood FROM bgm_tracks WHERE id = ?', Number(job.bgm_track_id)) : null;
  return {
    mode, mute,
    track_id: t?.id || null,
    title: t?.title || null,
    mood: t?.mood || null,
    label: mute ? '무음' : mode === 'none' ? 'BGM 없음' : mode === 'pick' ? (t?.title || '고른 곡') : 'AI 자동 선택',
  };
}

/**
 * BGM 올리기. 같은 파일(같은 해시)을 다시 올리면 기존 곡을 돌려준다.
 * 반환 { track, made }
 */
async function add({ ownerId = 0, buffer, filename = '', title = '', mood = 'bright', tags = null, licenseNote = null }) {
  if (!buffer?.length) throw new AppError('VALIDATION', { message: 'BGM 파일이 비어 있습니다.' });
  if (buffer.length > MAX_BYTES) throw new AppError('ASSET_TOO_LARGE', { message: `BGM 은 한 곡당 ${Math.round(MAX_BYTES / 1048576)}MB 이하만 올릴 수 있어요.` });
  const t = sniffAudio(buffer);
  if (!t) throw new AppError('ASSET_UNSUPPORTED', { message: 'MP3·M4A·WAV·OGG 소리 파일만 올릴 수 있어요.' });
  const ext = extOf(filename);
  if (ext && !AUDIO_EXT[ext]) throw new AppError('ASSET_UNSUPPORTED', { message: 'MP3·M4A·WAV·OGG 파일만 올릴 수 있어요.', detail: `.${ext}` });

  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const key = `bgm/${hash.slice(0, 32)}.${t.ext}`;
  const file = path.join(config.dataDir, key);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buffer);
  }
  let info;
  try { info = await probeAudio(file); } catch (e) {
    if (!db.one('SELECT id FROM bgm_tracks WHERE storage_key LIKE ?', `bgm/${hash.slice(0, 32)}.%`)) fs.rmSync(file, { force: true });
    throw e;
  }
  const dup = db.one('SELECT * FROM bgm_tracks WHERE storage_key LIKE ?', `bgm/${hash.slice(0, 32)}.%`);
  if (dup) return { track: decorate(dup), made: false };

  const md = MOOD_IDS.includes(mood) ? mood : 'bright';
  const tagList = (Array.isArray(tags) ? tags : String(tags || '').split(/[,\n]/)).map((s) => String(s).trim()).filter(Boolean).slice(0, 12);
  const r = db.run(`INSERT INTO bgm_tracks (owner_id, title, mood, filename, storage_key, duration, size_bytes, mime, tags, license_note)
      VALUES (?,?,?,?,?,?,?,?,?,?)`,
    Number(ownerId) || 0, cleanTitle(title) || titleFromName(filename), md, String(filename || '').slice(0, 200), key,
    info.duration, buffer.length, t.mime, db.S(tagList), licenseNote ? String(licenseNote).slice(0, 300) : null);
  const track = db.one('SELECT * FROM bgm_tracks WHERE id = ?', r.lastInsertRowid);
  console.log(`[bgm] BGM 등록 #${track.id} "${track.title}" (${moodLabel(track.mood)}, ${Math.round(info.duration * 10) / 10}초, ${Math.round(buffer.length / 1024)}KB)`);
  return { track: decorate(track), made: true };
}

/** 제목·분위기·태그·라이선스 메모·켜기/끄기 바꾸기 */
function update(id, patch = {}) {
  const t = db.one('SELECT * FROM bgm_tracks WHERE id = ?', Number(id));
  if (!t) throw new AppError('NOT_FOUND');
  const sets = [];
  const args = [];
  if (patch.title !== undefined) {
    const v = cleanTitle(patch.title);
    if (!v) throw new AppError('VALIDATION', { message: 'BGM 제목을 입력해 주세요.' });
    sets.push('title = ?'); args.push(v);
  }
  if (patch.mood !== undefined) {
    if (!MOOD_IDS.includes(patch.mood)) throw new AppError('VALIDATION', { message: '분위기를 다시 골라 주세요.' });
    sets.push('mood = ?'); args.push(patch.mood);
  }
  if (patch.enabled !== undefined) { sets.push('enabled = ?'); args.push(patch.enabled ? 1 : 0); }
  if (patch.tags !== undefined) {
    const list2 = (Array.isArray(patch.tags) ? patch.tags : String(patch.tags || '').split(/[,\n]/)).map((s) => String(s).trim()).filter(Boolean).slice(0, 12);
    sets.push('tags = ?'); args.push(db.S(list2));
  }
  if (patch.license_note !== undefined) { sets.push('license_note = ?'); args.push(patch.license_note ? String(patch.license_note).slice(0, 300) : null); }
  if (!sets.length) return get(id);
  sets.push('updated_at = ?'); args.push(db.now());
  db.run(`UPDATE bgm_tracks SET ${sets.join(', ')} WHERE id = ?`, ...args, t.id);
  return get(id);
}

/** BGM 지우기 — 파일과 정보를 함께 지운다 (이미 만든 영상 사본은 그대로 남는다) */
function remove(id) {
  const t = db.one('SELECT * FROM bgm_tracks WHERE id = ?', Number(id));
  if (!t) throw new AppError('NOT_FOUND');
  db.run('UPDATE publication_jobs SET bgm_track_id = NULL WHERE bgm_track_id = ?', t.id);
  db.run('DELETE FROM bgm_tracks WHERE id = ?', t.id);
  const f = absPath(t);
  if (fs.existsSync(f) && !db.one('SELECT id FROM bgm_tracks WHERE storage_key = ?', t.storage_key)) fs.rmSync(f, { force: true });
  console.log(`[bgm] BGM 삭제 #${t.id} "${t.title}"`);
  return { deleted: t.id };
}

/** 영상에 넣을 곡 후보 (켜진 곡만) */
function enabledTracks(ownerId) {
  return db.all('SELECT * FROM bgm_tracks WHERE enabled = 1 AND (owner_id = 0 OR owner_id = ?) ORDER BY used_count, id', Number(ownerId) || 0);
}

/** 상품·글에서 분위기를 읽을 때 쓰는 글 (상품명·설명·영상 타이틀·본문) */
function context(job) {
  const p = job?.product_id ? db.one('SELECT id, title, draft FROM products WHERE id = ?', job.product_id) : null;
  const d = db.J(p?.draft, {});
  const cand = p ? db.one('SELECT name FROM coupang_candidates WHERE id = (SELECT matched_candidate_id FROM products WHERE id = ?)', p.id) : null;
  const text = [
    cand?.name, p?.title, d.name, d.description, d.post_text, job?.video_title, job?.post_text,
    d.ig?.caption, d.ig?.parts?.caption,
  ].filter((s) => typeof s === 'string' && s.trim()).join('\n').slice(0, 1200);
  return { name: String(cand?.name || p?.title || '').trim(), text };
}

// ── 고르기: 예약에 남은 곡 → AI(Gemini/Claude) → 태그 → 덜 쓴 곡/랜덤 ──
function tagPick(tracks, text) {
  const s = String(text || '').toLowerCase();
  let best = null;
  for (const m of MOODS) {
    const hits = m.tags.reduce((n, k) => n + (s.split(k.toLowerCase()).length - 1), 0);
    const inMood = tracks.filter((t) => t.mood === m.id);
    if (hits > 0 && inMood.length && (!best || hits > best.hits)) best = { hits, list: inMood };
  }
  if (!best) return null;
  return best.list[0];
}

/**
 * Claude 구조화 출력(output_config.format.schema)은 모든 object 에 additionalProperties: false 가 필수이고,
 * Gemini responseSchema 는 additionalProperties 를 받지 않는다 → 제공자별로 나눈다.
 * (2026-12-19 수정: Claude 호출이 "For 'object' type, 'additionalProperties' must be explicitly set to false" 400 으로 실패하던 문제)
 */
const SCHEMA = {
  claude: {
    type: 'object',
    additionalProperties: false,
    properties: { track_id: { type: 'integer', description: '고른 BGM 곡 id' }, reason: { type: 'string', description: '고른 이유 한 줄' } },
    required: ['track_id'],
  },
  gemini: {
    type: 'OBJECT',
    properties: { track_id: { type: 'INTEGER', description: '고른 BGM 곡 id' }, reason: { type: 'STRING', description: '고른 이유 한 줄' } },
    required: ['track_id'],
  },
};
function promptFor(tracks, ctx) {
  return [
    '[무료 BGM 고르기]',
    `상품·영상: ${ctx.name || '(이름 없음)'}`,
    ctx.text && ctx.text !== ctx.name ? `글·설명 일부: ${ctx.text.slice(0, 500).replace(/\n+/g, ' / ')}` : '',
    '',
    '고를 수 있는 BGM (id | 제목 | 분위기 | 태그):',
    ...tracks.map((t) => `- ${t.id} | ${t.title} | ${moodLabel(t.mood)} | ${db.J(t.tags, []).join(', ') || '-'}`),
    '',
    '이 상품과 영상에 가장 어울리는 곡 1개를 고르세요. 목록에 있는 id 만 쓰고, 다른 id 를 만들지 마세요.',
    '상품 사진이 밝고 생활감 있으면 밝음·리빙, 차분한 인테리어·감성 소품이면 차분, 가전·기능 설명이면 테크, 유행하는 소품이면 트렌디 쪽을 우선 보세요.',
  ].filter(Boolean).join('\n');
}
async function aiPick(job, tracks, ctx) {
  const ownerId = Number(job.owner_id) || 0;
  const prompt = promptFor(tracks, ctx);
  const system = '너는 쇼핑 숏폼 영상에 깔 배경음악(BGM)을 고르는 편집자다. 반드시 주어진 목록의 곡 id 중 하나만 고른다.';
  // 값싼 Gemini 를 먼저 (이 선택은 짧은 판단 1회), 없거나 실패하면 Claude
  const providers = ['gemini', 'claude'];
  for (const prov of providers) {
    try {
      const r = prov === 'claude'
        ? await require('../providers/claude').generateJSON({ ownerId, system, prompt, schema: SCHEMA.claude, effort: 'low' })
        : await require('../providers/gemini').generateJSON({ ownerId, system, parts: [{ text: prompt }], schema: SCHEMA.gemini, temperature: 0.2, timeoutMs: 45000 });
      const id = Number(r?.track_id);
      const hit = tracks.find((t) => t.id === id);
      if (hit) return hit;
    } catch (e) {
      // 키가 없거나(연결 전) 실패하면 다음 방법으로 — 태그/랜덤 폴백이 정상 동작이므로 오류 로그는 남기지 않는다
      if (!['PROVIDER_NOT_CONFIGURED', 'CONNECTION_REQUIRED'].includes(e.code)) logError(ownerId, 'bgm', e, { step: 'bgm_choose', provider: prov });
    }
  }
  return null;
}

/** 이 예약에 쓸 곡 1개 (고른 곡을 예약에 기억) */
async function choose(job, tracks = null) {
  const j = jobOf(job);
  if (!j) return null;
  if (j.mute) return null;                    // 무음 체크: BGM 도 넣지 않는다
  const mode = modeOf(j);
  if (mode === 'none') return null;                 // 이 영상엔 BGM 을 넣지 않음
  const list2 = tracks || enabledTracks(j.owner_id);
  if (mode === 'pick') {
    const want = chosen(j.owner_id, j.bgm_track_id);
    if (want) {
      console.log(`[bgm] 예약 #${j.id || '-'} 직접 고른 곡 #${want.id} "${want.title}" (${moodLabel(want.mood)})`);
      return want;
    }
    // 고른 곡이 지워졌거나 운영자가 껐다 → 자동 선택으로 (예약 상태도 auto 로 맞춘다)
    console.log(`[bgm] 예약 #${j.id || '-'} 고른 곡 #${j.bgm_track_id || '-'} 을(를) 쓸 수 없어 자동 선택으로 바꿔요`);
    if (j.id && db.one('SELECT id FROM publication_jobs WHERE id = ?', j.id)) {
      db.run("UPDATE publication_jobs SET bgm_mode = 'auto', bgm_track_id = NULL WHERE id = ?", j.id);
    }
  } else if (j.bgm_track_id) {
    // 자동 선택이 지난번에 고른 곡을 그대로 (미리보기와 실제 게시 영상의 BGM 이 달라지지 않게)
    const kept = list2.find((t) => t.id === Number(j.bgm_track_id));
    if (kept) return kept;
  }
  if (!list2.length) return null;
  const ctx = context(j);
  let picked = await aiPick(j, list2, ctx);
  let source = 'ai';
  if (!picked) { picked = tagPick(list2, `${ctx.name} ${ctx.text}`); source = 'tag'; }
  if (!picked) {
    const least = Math.min(...list2.map((t) => t.used_count || 0));
    const pool = list2.filter((t) => (t.used_count || 0) === least);
    picked = pool[Math.floor(Math.random() * pool.length)];
    source = 'random';
  }
  if (j.id && db.one('SELECT id FROM publication_jobs WHERE id = ?', j.id)) {
    db.run('UPDATE publication_jobs SET bgm_track_id = ? WHERE id = ?', picked.id, j.id);
  }
  console.log(`[bgm] 예약 #${j.id || '-'} BGM 선택(${source}): #${picked.id} "${picked.title}" (${moodLabel(picked.mood)})`);
  return picked;
}

/**
 * 영상에 BGM 깔기 (화면은 다시 인코딩하지 않고 소리만 새로 넣는다).
 * 원본 소리가 들리는 영상이면 원래 소리와 섞고, 무음 트랙이면 BGM 만 넣는다.
 * 곡이 영상보다 짧으면 반복해서 채우고, 끝은 fade 초 동안 서서히 줄인다.
 */
async function mixTo({ input, out, trackFile, duration, volume = 0.3, fadeOut = 1, fadeIn = 0.3 }) {
  const info = await ffmpeg.probe(input);
  const D = Number(duration || info.duration || 0);
  if (!(D > 0)) throw new AppError('FILE_CORRUPT', { message: '영상 길이를 확인하지 못해 BGM 을 넣지 못했어요.' });
  const vol = Math.max(0.01, Math.min(1, Number(volume) || 0.3));
  const fo = Math.max(0, Math.min(Number(fadeOut) || 0, D / 2));
  const fi = Math.max(0, Math.min(Number(fadeIn) || 0, D / 4));
  const fade = [
    fi > 0 ? `afade=t=in:st=0:d=${fi.toFixed(2)}` : '',
    fo > 0 ? `afade=t=out:st=${Math.max(0, D - fo).toFixed(3)}:d=${fo.toFixed(2)}` : '',
  ].filter(Boolean);
  const bgm = `[1:a]atrim=0:${D.toFixed(3)},asetpts=PTS-STARTPTS,volume=${vol}${fade.length ? `,${fade.join(',')}` : ''}[bgm]`;
  const original = info.audible ? '[0:a]volume=1[orig];' : '';
  const graph = info.audible
    ? `${original}${bgm};[orig][bgm]amix=inputs=2:duration=first:dropout_transition=0,alimiter=limit=0.95[a]`
    : bgm;
  const map = info.audible ? '[a]' : '[bgm]';
  await ffmpeg.ff(['-i', input, '-stream_loop', '-1', '-i', trackFile,
    '-filter_complex', graph, '-map', '0:v:0', '-map', map,
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
    '-shortest', '-map_metadata', '0', '-sn', '-dn', '-movflags', '+faststart', out], { timeoutMs: 300000 });
  return { duration: D, volume: vol, fade_out: fo, mixed_original: !!info.audible };
}

const inflight = new Map(); // 같은 사본을 두 플랫폼이 동시에 만들지 않게 (인코딩 한 번)
/**
 * 이 영상에 BGM 을 깐 사본. (이미 만든 사본이 있으면 그것)
 * 반환 { id, track, made, volume } · BGM 을 쓰지 않으면(끔·0곡·이미지 등) null
 */
async function ensure(job, video) {
  const cfg = settings.getSection('bgm');
  const j = jobOf(job);
  if (!j) return null;
  if (j.mute) return null;                    // 무음 체크: 원래 소리도 BGM 도 없이 무음으로 (videotitle.publishVideo 가 무음 사본을 만듦)
  if (modeOf(j) === 'none') return null;     // 사용자가 이 영상엔 BGM 안 넣기를 골랐다 (원래 소리는 그대로)
  if (!cfg.enabled) return null;             // 운영자가 BGM 자동 삽입을 꺼 둠
  const tracks = enabledTracks(j.owner_id);
  if (!tracks.length && modeOf(j) !== 'pick') return null; // 0곡이면 지금처럼 그대로 통과
  const src = db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', Number(video?.id ?? video));
  if (!src || src.asset_type !== 'video') return null;
  const track = await choose(j, tracks);
  if (!track) return null;
  const trackFile = absPath(track);
  if (!fs.existsSync(trackFile)) {
    logError(j.owner_id, 'bgm', new AppError('FILE_CORRUPT', { message: 'BGM 파일이 디스크에 없어요.', detail: track.storage_key }), { step: 'bgm_missing_file' });
    if (j.id) db.run('UPDATE publication_jobs SET bgm_track_id = NULL WHERE id = ? AND bgm_track_id = ?', j.id, track.id);
    return null;
  }
  // 원래 소리는 지우지 않는다 (2026-12-19): 소리가 들리는 영상이면 mixTo 가 원래 소리 위에 BGM 을 섞는다
  const fresh = db.one('SELECT * FROM media_assets WHERE id = ?', src.id);
  const volume = Math.max(0.05, Math.min(1, Number(cfg.volume) || 0.3));
  const fadeOut = Number(cfg.fade_out_seconds ?? 1);
  const key = crypto.createHash('sha256').update([fresh.id, String(fresh.file_hash || ''), track.id, volume, fadeOut, V].join('|')).digest('hex').slice(0, 10);
  const tag = `소재 #${fresh.id}(${String(fresh.file_hash || '').slice(0, 8)}) ${TAG} ${key}`;
  const have = db.one("SELECT * FROM media_assets WHERE product_id IS ? AND asset_type = 'video' AND deleted_at IS NULL AND rights_note LIKE ? ORDER BY id DESC LIMIT 1", fresh.product_id, `${tag}%`);
  if (have) return { id: have.id, track: decorate(track), made: false, volume };
  if (inflight.has(tag)) return inflight.get(tag);

  const p = (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-bgm-'));
    try {
      const out = path.join(dir, 'bgm.mp4');
      const mixed = await mixTo({ input: assets.absPath(fresh.storage_key), out, trackFile, duration: fresh.duration || null, volume, fadeOut });
      const saved = await assets.saveBuffer({
        ownerId: j.owner_id, productId: fresh.product_id, filePath: out, kind: fresh.kind || 'original_video',
        sourceType: 'bgm_mix', sourceUrl: fresh.source_url, rights: fresh.rights_status,
        rightsNote: `${tag} "${track.title}" (${moodLabel(track.mood)}, 볼륨 ${mixed.volume}${mixed.fade_out ? `, 끝 ${mixed.fade_out}초 페이드아웃` : ''})${fresh.rights_note ? ` (원본: ${String(fresh.rights_note).slice(0, 120)})` : ''}`,
        aiGenerated: !!fresh.ai_generated, model: fresh.generation_model || null, allowDuplicate: true, keepAudio: true,
      });
      db.run('UPDATE media_assets SET include_in_post = 0, is_cover = 0, audio = ? WHERE id = ?', 'bgm', saved.id);
      db.run('UPDATE bgm_tracks SET used_count = used_count + 1, last_used_at = ? WHERE id = ?', db.now(), track.id);
      console.log(`[bgm] BGM 영상 사본 #${saved.id} (소재 #${fresh.id}, #${track.id} "${track.title}", ${Math.round(mixed.duration * 10) / 10}초, 볼륨 ${mixed.volume})`);
      return { id: saved.id, track: decorate(track), made: true, volume: mixed.volume };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })().finally(() => inflight.delete(tag));
  inflight.set(tag, p);
  return p;
}

module.exports = {
  TAG, V, MOODS, MOOD_IDS, MODES, MAX_BYTES, MAX_SECONDS, AUDIO_EXT, moodLabel,
  sniffAudio, absPath, list, get, add, update, remove, enabledTracks, modeOf, chosen, summary,
  choose, context, tagPick, mixTo, ensure, decorate,
};
