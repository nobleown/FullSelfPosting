'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');
const settings = require('../settings');
const http = require('../providers/http');
const ffmpeg = require('./ffmpeg');
const { AppError } = require('../errors');

/**
 * 무료 배경음악 (사용자 요청 2026-12-15: 페이스북·스레드 영상에 상품·영상과 어울리는, 상업적 이용이 허용된 무료 BGM을 자동으로)
 * - 출처: Openverse (WordPress 재단의 공개 저작물 검색, api.openverse.org) 에서 CC0·퍼블릭 도메인(PDM)만.
 *   CC0·PDM 은 상업적 이용·편집이 자유롭고 저작자 표시도 필요 없다 → 게시 본문에 출처를 붙이지 않아도 된다.
 *   (출처·라이선스는 곡 목록과 만든 영상의 소재 메모에 남겨 둔다)
 * - 분위기: AI가 타이틀을 지을 때 고른 분위기 → 상품명 규칙 → 밝고 경쾌한. 분위기마다 검색어 몇 개로 찾아 둔다 (7일에 한 번).
 * - 곡 파일은 처음 쓸 때 내려받아 보관 (storage/bgm), 읽을 수 없는 파일은 다시 쓰지 않음.
 * - 같은 사람이 최근에 쓴 곡은 피해서 돌려 쓴다.
 * 인스타그램은 인스타그램 음악(오디오 API)을 먼저 쓰고, 못 쓰면 이 곡을 영상에 넣어 올린다 (crosspost).
 */
const MOODS = {
  bright: { label: '밝고 경쾌한', q: ['happy upbeat', 'upbeat', 'happy'], ig: ['happy', 'upbeat'] },
  chill: { label: '잔잔하고 편안한', q: ['chill lofi', 'lofi', 'relaxing'], ig: ['chill', 'lofi'] },
  cute: { label: '귀엽고 통통 튀는', q: ['cute ukulele', 'ukulele', 'playful'], ig: ['cute', 'playful'] },
  energetic: { label: '신나고 힘찬', q: ['energetic', 'electronic upbeat', 'rock'], ig: ['energetic', 'workout'] },
  elegant: { label: '세련되고 감성적인', q: ['piano', 'ambient', 'acoustic guitar'], ig: ['aesthetic', 'piano'] },
  funny: { label: '재미있고 엉뚱한', q: ['funny', 'quirky', 'comedy'], ig: ['funny', 'quirky'] },
};
const MOOD_IDS = Object.keys(MOODS);
const DEFAULT_MOOD = 'bright';
const MOOD_RULES = [
  [/아기|유아|신생아|키즈|어린이|장난감|인형|강아지|반려|애견|고양이|펫|캐릭터/, 'cute'],
  [/침대|매트리스|베개|이불|토퍼|수면|소파|쇼파|무드등|조명|캔들|디퓨저|향|커튼|안마|마사지|족욕|찜질|휴식/, 'chill'],
  [/운동|헬스|홈트|덤벨|자전거|러닝|등산|캠핑|차량|자동차|세차|공구|드릴|청소기|고압/, 'energetic'],
  [/화장품|뷰티|향수|주얼리|귀걸이|목걸이|반지|가방|원피스|패션|스킨케어|세럼/, 'elegant'],
  [/신기|특이|엉뚱|웃긴|아이디어|기발/, 'funny'],
];
const SEARCH_EVERY_MS = 7 * 86400000;
const RETRY_MS = 30 * 60 * 1000;
const MIN_MS = 8000;            // 너무 짧은 효과음은 빼고
const MAX_MS = 10 * 60000;      // 너무 긴 곡도 빼고
const MAX_BYTES = 25 * 1024 * 1024;
const OK_TYPES = ['mp3', 'ogg', 'oga', 'wav', 'flac', 'm4a', 'aac', 'opus', 'mpeg'];
const UA = 'thread-autopilot/1.0 (+https://github.com/WordPress/openverse)';

const base = () => (settings.getSection('endpoints').openverse_base || 'https://api.openverse.org/v1').replace(/\/+$/, '');
const moodOf = (m) => (MOOD_IDS.includes(m) ? m : null);

/** 상품에 맞는 분위기: 정한 것 → AI가 고른 것(초안) → 상품명 규칙 → 밝고 경쾌한 */
function moodFor(p, want = null) {
  if (moodOf(want)) return want;
  const d = db.J(p?.draft, {});
  if (moodOf(d.ig?.bgm_mood)) return d.ig.bgm_mood;
  const text = `${p?.title || ''} ${(db.J(p?.attributes, {}).product_info?.category) || ''}`;
  for (const [re, m] of MOOD_RULES) if (re.test(text)) return m;
  return DEFAULT_MOOD;
}

/** 곡 정보 (화면용) */
function view(t) {
  if (!t) return null;
  return {
    id: t.id, title: t.title || '제목 없음', creator: t.creator || '', license: String(t.license || '').toUpperCase(), license_url: t.license_url || null,
    landing_url: t.landing_url || null, provider: t.provider || null, duration: t.duration_ms ? Math.round(t.duration_ms / 1000) : null, mood: t.mood, mood_label: MOODS[t.mood]?.label || '',
    ready: t.status === 'ready',
  };
}
const get = (id) => (id ? db.one('SELECT * FROM bgm_tracks WHERE id = ?', Number(id)) : null);

/** Openverse 검색 결과 하나 → 저장할 곡 (조건에 안 맞으면 null) */
function fromOpenverse(x) {
  const lic = String(x?.license || '').toLowerCase();
  if (!['cc0', 'pdm'].includes(lic)) return null;                       // 저작자 표시 없이 상업적 이용 가능한 것만
  if (x.mature) return null;
  const url = String(x.url || '');
  if (!/^https:\/\//.test(url)) return null;
  const ext = String(x.filetype || url.split('?')[0].split('.').pop() || '').toLowerCase();
  if (ext && !OK_TYPES.includes(ext)) return null;
  const ms = Number(x.duration) || 0;
  if (ms && (ms < MIN_MS || ms > MAX_MS)) return null;
  return {
    ext_id: String(x.id), title: String(x.title || '').slice(0, 200), creator: String(x.creator || '').slice(0, 120), license: lic, license_version: x.license_version || null,
    license_url: x.license_url || null, landing_url: x.foreign_landing_url || null, provider: x.source || x.provider || null, url, filetype: ext || null, duration_ms: ms || null,
    tags: JSON.stringify((Array.isArray(x.tags) ? x.tags : []).map((t) => t?.name || t).filter(Boolean).slice(0, 12)), category: x.category || null,
  };
}

/** 분위기 하나로 검색해서 곡 목록에 담기 (7일 안에 같은 검색을 했으면 건너뜀). 반환: 새로 담은 수 */
async function search(mood, { force = false, ownerId = null } = {}) {
  const m = MOODS[mood] ? mood : DEFAULT_MOOD;
  let added = 0;
  for (const q of MOODS[m].q) {
    const last = db.one('SELECT * FROM bgm_searches WHERE mood = ? AND query = ?', m, q);
    if (!force && last && Date.now() - Date.parse(last.searched_at) < (last.error ? RETRY_MS : SEARCH_EVERY_MS)) continue; // 실패한 검색은 30분 뒤에 다시
    let found = 0; let error = null;
    try {
      for (const category of ['music', null]) {
        const params = new URLSearchParams({ q, license: 'cc0,pdm', page_size: '20', mature: 'false', ...(category ? { category } : {}) });
        const r = await http.request('openverse', `${base()}/audio/?${params}`, { ownerId, headers: { 'User-Agent': UA, Accept: 'application/json' }, timeoutMs: 20000, endpointLabel: 'openverse GET /audio' });
        const list = (Array.isArray(r.body?.results) ? r.body.results : []).map(fromOpenverse).filter(Boolean)
          .filter((t) => category || t.category === 'music' || (t.duration_ms || 0) >= 15000);
        for (const t of list) {
          const have = db.one('SELECT id FROM bgm_tracks WHERE source = ? AND ext_id = ?', 'openverse', t.ext_id);
          if (have) continue;
          db.run(`INSERT INTO bgm_tracks (source, ext_id, mood, title, creator, license, license_version, license_url, landing_url, provider, url, filetype, duration_ms, tags, found_at)
                  VALUES ('openverse',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, t.ext_id, m, t.title, t.creator, t.license, t.license_version, t.license_url, t.landing_url, t.provider, t.url, t.filetype, t.duration_ms, t.tags, db.now());
          found++;
        }
        if (found >= 3) break; // 음악 분류로 충분히 찾았으면 분류 없이 다시 찾지 않음
      }
    } catch (e) { error = `${e.code || 'ERROR'}: ${e.message || ''}`.slice(0, 300); }
    db.run(`INSERT INTO bgm_searches (mood, query, found, error, searched_at) VALUES (?,?,?,?,?)
            ON CONFLICT(mood, query) DO UPDATE SET found = excluded.found, error = excluded.error, searched_at = excluded.searched_at`, m, q, found, error, db.now());
    if (error) console.warn(`[bgm] Openverse 검색 실패 (${m} "${q}"): ${error}`);
    added += found;
  }
  if (added) console.log(`[bgm] ${MOODS[m].label} 배경음악 ${added}곡 찾음 (Openverse CC0·퍼블릭 도메인)`);
  return added;
}

/** 곡 파일 준비 (처음이면 내려받아 확인). 반환: 절대 경로 (못 쓰는 곡이면 null, 다시 쓰지 않음) */
async function ensureFile(t, { ownerId = null } = {}) {
  if (!t) return null;
  if (t.status === 'bad') return null;
  if (t.storage_key) { const f = path.join(config.storageDir, t.storage_key); if (fs.existsSync(f)) return f; }
  const dir = path.join(config.storageDir, 'bgm');
  fs.mkdirSync(dir, { recursive: true });
  const name = `${t.source}-${crypto.createHash('sha1').update(String(t.ext_id)).digest('hex').slice(0, 16)}`;
  const tmp = path.join(dir, `${name}.part`);
  try {
    await http.downloadToFile('openverse', t.url, { file: tmp, maxBytes: MAX_BYTES, timeoutMs: 60000, ownerId, headers: { 'User-Agent': UA }, endpointLabel: 'openverse GET audio file' });
    const info = await ffmpeg.probe(tmp);
    if (!info.has_audio || !(info.duration >= MIN_MS / 1000)) throw new AppError('FILE_CORRUPT', { message: '소리가 없거나 너무 짧은 파일' });
    const key = `bgm/${name}.${String(info.audio_codec || 'audio').replace(/[^a-z0-9]/gi, '') || 'audio'}`;
    fs.renameSync(tmp, path.join(config.storageDir, key));
    db.run("UPDATE bgm_tracks SET storage_key = ?, status = 'ready', error = NULL, duration_ms = COALESCE(duration_ms, ?) WHERE id = ?", key, Math.round(info.duration * 1000), t.id);
    return path.join(config.storageDir, key);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    const permanent = !['PROVIDER_TIMEOUT', 'PROVIDER_NETWORK', 'PROVIDER_UNAVAILABLE', 'PROVIDER_RATE_LIMITED'].includes(e.code);
    db.run(`UPDATE bgm_tracks SET ${permanent ? "status = 'bad', " : ''}error = ? WHERE id = ?`, `${e.code || 'ERROR'}: ${e.message || ''}`.slice(0, 300), t.id);
    console.warn(`[bgm] 곡 #${t.id} 내려받기 실패${permanent ? ' (다시 쓰지 않음)' : ''}: ${e.code || ''} ${e.message || ''}`);
    return null;
  }
}

/** 이 사람이 최근 쓴 곡 (돌려 쓰기용) */
function recentFor(ownerId, n = 8) {
  const rows = db.all("SELECT video_opts FROM publication_jobs WHERE owner_id = ? AND video_opts IS NOT NULL ORDER BY id DESC LIMIT 30", ownerId);
  const out = [];
  for (const r of rows) { const id = Number(db.J(r.video_opts, {})?.bgm?.track_id); if (id && !out.includes(id)) out.push(id); if (out.length >= n) break; }
  return out;
}

/** 분위기 후보 (검색해 둔 곡, 못 쓰는 곡 빼고, 최근 쓴 곡은 뒤로). 모자라면 검색 */
async function candidates(mood, { ownerId = null, exclude = [], limit = 6 } = {}) {
  const m = MOODS[mood] ? mood : DEFAULT_MOOD;
  const pool = () => db.all("SELECT * FROM bgm_tracks WHERE mood = ? AND status != 'bad' ORDER BY uses ASC, id DESC LIMIT 60", m);
  let rows = pool();
  if (rows.length < 5) { await search(m, { ownerId }); rows = pool(); }
  const ex = new Set((exclude || []).map(Number));
  const recent = ownerId ? recentFor(ownerId) : [];
  const score = (t) => {
    const s = (t.duration_ms || 0) / 1000;
    return (s >= 20 && s <= 240 ? 2 : s >= 12 ? 1 : 0) + (t.status === 'ready' ? 1 : 0) - (recent.includes(t.id) ? 3 : 0) - Math.min(2, (t.uses || 0) * 0.2);
  };
  return rows.filter((t) => !ex.has(t.id)).sort((a, b) => score(b) - score(a)).slice(0, limit);
}

/**
 * 영상에 넣을 곡 하나 고르기 (파일까지 준비). 반환 { track, file } 또는 null (찾지 못함 — 배경음악 없이 올림)
 * trackId: 고른 곡이 있으면 그것 (파일을 못 받으면 같은 분위기의 다른 곡)
 */
async function pickFor(ownerId, p, { mood = null, trackId = null, exclude = [] } = {}) {
  const want = get(trackId);
  if (want && want.status !== 'bad') { const f = await ensureFile(want, { ownerId }); if (f) return { track: get(want.id), file: f }; }
  const m = moodFor(p, mood || want?.mood);
  const list = await candidates(m, { ownerId, exclude: [...exclude, ...(want ? [want.id] : [])], limit: 6 });
  // 위쪽 후보 중에서 고르되 매번 같은 곡이 되지 않게 조금 섞음
  const top = list.slice(0, 3).sort(() => Math.random() - 0.5).concat(list.slice(3));
  for (const t of top) {
    const f = await ensureFile(t, { ownerId });
    if (f) return { track: get(t.id), file: f };
  }
  return null;
}
/** 곡을 썼다고 기록 (돌려 쓰기) */
function markUsed(trackId) {
  if (trackId) db.run('UPDATE bgm_tracks SET uses = uses + 1, used_at = ? WHERE id = ?', db.now(), trackId);
}

/** 미리 듣기 파일 (화면의 재생 버튼) */
async function audioFile(id) {
  const t = get(id);
  if (!t) throw new AppError('NOT_FOUND');
  const f = await ensureFile(t);
  if (!f) throw new AppError('NOT_FOUND', { message: '이 곡은 내려받지 못했어요. 다른 곡을 골라 주세요.' });
  return { file: f, track: get(id) };
}

/** 소재 메모에 남길 출처 한 줄 */
const creditOf = (t) => (t ? `BGM "${t.title || '제목 없음'}"${t.creator ? ` — ${t.creator}` : ''} (${String(t.license || '').toUpperCase()}, Openverse #${t.ext_id}${t.landing_url ? ` ${t.landing_url}` : ''})` : '');

module.exports = { MOODS, MOOD_IDS, DEFAULT_MOOD, moodFor, view, get, fromOpenverse, search, ensureFile, candidates, pickFor, markUsed, audioFile, creditOf, recentFor };
