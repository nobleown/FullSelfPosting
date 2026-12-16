'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const config = require('../config');
const db = require('../db');
const ffmpeg = require('./ffmpeg');
const { request } = require('../providers/http');
const { AppError } = require('../errors');

const MAX_BYTES = 200 * 1024 * 1024;
const RIGHTS = {
  unverified: '권리 미확인',
  owned: '직접 촬영·소유',
  licensed: '사용 허락 받음',
  supplier: '제조사·공급업체 제공(허가)',
  ai_from_verified: '권리 확인 소재 기반 AI 생성',
  reference_only: 'AI 생성 참고용 (게시 안 함)',
  sns_original: 'SNS 원본 (링크로 가져옴 · 권리 확인 안 함)',
};
const USABLE_RIGHTS = ['owned', 'licensed', 'supplier', 'ai_from_verified'];
// 게시할 수 있는 소재: 위 + 링크로 가져온 SNS 원본(운영자 결정으로 권리 확인 없이 게시, AI 생성 기준으로는 쓰지 않음)
const POSTABLE_RIGHTS = [...USABLE_RIGHTS, 'sns_original'];
const KINDS = ['original_image', 'original_video', 'ai_image', 'ai_video', 'final_video', 'motion_clip', 'scene_ref']; // scene_ref = 비슷한 상품 장면 참고 사진(글로만 씀, 생성·게시 안 함)

function sniff(buf) {
  const h = buf.subarray(0, 16);
  if (h[0] === 0xff && h[1] === 0xd8) return { mime: 'image/jpeg', ext: 'jpg', type: 'image' };
  if (h.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png', type: 'image' };
  if (h.subarray(0, 4).toString() === 'RIFF' && h.subarray(8, 12).toString() === 'WEBP') return { mime: 'image/webp', ext: 'webp', type: 'image' };
  if (h.subarray(4, 8).toString() === 'ftyp') {
    const brand = h.subarray(8, 12).toString();
    if (/^(heic|heix|mif1|avif)/.test(brand)) return null;
    return brand.startsWith('qt') ? { mime: 'video/quicktime', ext: 'mov', type: 'video' } : { mime: 'video/mp4', ext: 'mp4', type: 'video' };
  }
  if (h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3) return { mime: 'video/webm', ext: 'webm', type: 'video' };
  return null;
}

const absPath = (key) => path.join(config.storageDir, key);
function readHead(file, n = 64) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(n); const got = fs.readSync(fd, b, 0, n, 0); return b.subarray(0, got); } finally { fs.closeSync(fd); }
}
function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 파일 저장 + 메타데이터 기록.
 * 동일 해시 파일이 같은 상품에 이미 있으면 ASSET_DUPLICATE (allowDuplicate=true 면 기존 항목 반환)
 */
async function saveBuffer(opts) {
  if (!KINDS.includes(opts.kind)) throw new AppError('VALIDATION', { message: `알 수 없는 소재 유형: ${opts.kind}` });
  const size = opts.filePath ? fs.statSync(opts.filePath).size : opts.buffer.length;
  if (size > MAX_BYTES) throw new AppError('ASSET_TOO_LARGE');
  const t = sniff(opts.filePath ? readHead(opts.filePath) : opts.buffer);
  if (!t) throw new AppError('ASSET_UNSUPPORTED');
  if (t.type !== 'video') return saveFile(opts);
  // BGM 을 깐 사본은 소리를 남긴다 (무음 변환하면 BGM 이 사라짐)
  if (opts.keepAudio) return markAudio(await saveFile(opts), 'bgm');
  // 영상은 항상 무음 영상으로 바꿔 저장 (올린 영상·링크로 가져온 영상·자른 영상·편집한 최종 영상): 원래 소리를 빼고 무음 소리 트랙을 넣음
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-mute-'));
  try {
    let src = opts.filePath;
    if (!src) { src = path.join(dir, `in.${t.ext}`); fs.writeFileSync(src, opts.buffer); }
    let info = null;
    try { info = await ffmpeg.probe(src); } catch { info = null; }
    if (!info) return await saveFile(opts); // 읽을 수 없는 파일은 saveFile 이 판단
    if (info.silent_audio) return markAudio(await saveFile(opts), 'silent');
    // AI 공급자가 만든 원본 그대로인 영상(소리 트랙 없음)은 파일을 건드리지 않음
    if (keepAsIs(opts.sourceType, info)) return markAudio(await saveFile(opts), 'kept');
    const out = await ffmpeg.silentAudio(src, dir, t.ext, { duration: info.duration });
    return markAudio(await saveFile({ ...opts, buffer: null, filePath: out }), 'silent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// AI 공급자가 만든 원본 그대로(소리 트랙 없음)이거나, 우리가 BGM 을 깐 사본이거나, 썸네일 앞프레임 사본이면 건드리지 않는다
const keepAsIs = (sourceType, info) => (sourceType === 'ai_generation' && !info.has_audio) || ['bgm_mix', 'thumb_lead'].includes(sourceType);
const audioState = (asset, info) => (info.silent_audio ? 'silent' : asset?.source_type === 'bgm_mix' ? 'bgm' : 'kept');
function markAudio(asset, state) {
  if (asset?.id) { db.run('UPDATE media_assets SET audio = ? WHERE id = ?', state, asset.id); asset.audio = state; }
  return asset;
}

const silentInflight = new Map(); // 같은 영상을 두 플랫폼이 동시에 무음 변환하지 않게 (인코딩 한 번)
/**
 * 이미 저장된 영상을 무음 영상으로 바꾼다 (예전에 올린 영상: 게시 직전·일괄 변환). 바꿨으면 true.
 * encode=false 면 화면을 다시 인코딩해야 하는 파일은 바꾸지 않고 실패 (일괄 변환은 가볍게만)
 */
function ensureSilent(assetId, opts = {}) {
  const key = `${assetId}:${opts.encode === false ? 0 : 1}`;
  if (silentInflight.has(key)) return silentInflight.get(key);
  const p = ensureSilentNow(assetId, opts).finally(() => silentInflight.delete(key));
  silentInflight.set(key, p);
  return p;
}
async function ensureSilentNow(assetId, { encode = true } = {}) {
  const a = db.one('SELECT * FROM media_assets WHERE id = ?', assetId);
  if (!a || a.asset_type !== 'video') return false;
  const file = absPath(a.storage_key);
  const info = await ffmpeg.probe(file);
  if (info.silent_audio || keepAsIs(a.source_type, info)) {
    const state = audioState(a, info);
    if (a.audio !== state) db.run('UPDATE media_assets SET audio = ? WHERE id = ?', state, a.id);
    return false;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-mute-'));
  try {
    const out = await ffmpeg.silentAudio(file, dir, path.extname(a.storage_key).slice(1) || 'mp4', { duration: info.duration, encode });
    const t = sniff(readHead(out));
    if (!t || t.type !== 'video') throw new AppError('FILE_CORRUPT', { message: '무음으로 바꾼 영상 파일을 확인하지 못했어요.' });
    const hash = await hashFile(out);
    const key = a.storage_key.replace(/[^/]+$/, `${hash.slice(0, 32)}.${t.ext}`);
    const dest = absPath(key);
    if (!fs.existsSync(dest)) fs.copyFileSync(out, dest);
    db.run('UPDATE media_assets SET storage_key = ?, file_hash = ?, size_bytes = ?, mime = ?, audio = ? WHERE id = ?', key, hash, fs.statSync(dest).size, t.mime, 'silent', a.id);
    if (key !== a.storage_key && !db.one('SELECT id FROM media_assets WHERE storage_key = ?', a.storage_key)) fs.rmSync(file, { force: true });
    console.log(`[assets] 영상 무음 변환 #${a.id}${info.has_audio ? ' (원래 소리 뺌)' : ''} (${a.storage_key} → ${key})`);
    return true;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 예전에 저장한 영상을 백그라운드에서 조금씩 무음 영상으로 (1분에 최대 3개, 화면은 다시 인코딩하지 않음).
 * 게시 중인 영상은 건너뛰고, 실패한 영상은 'failed' 로 표시해 게시 때 다시 시도.
 */
let lastBackfill = 0;
async function backfillSilent({ max = 3, force = false } = {}) {
  if (!force && Date.now() - lastBackfill < 60000) return 0;
  lastBackfill = Date.now();
  const busy = new Set(db.all("SELECT media_asset_ids FROM publication_jobs WHERE publication_status IN ('publishing', 'waiting_media')").flatMap((r) => db.J(r.media_asset_ids, [])).map(Number));
  const rows = db.all("SELECT id FROM media_assets WHERE asset_type = 'video' AND deleted_at IS NULL AND audio IS NULL ORDER BY id DESC LIMIT ?", max + busy.size);
  let n = 0;
  for (const { id } of rows) {
    if (busy.has(id) || n >= max) continue;
    n += 1;
    try { await ensureSilent(id, { encode: false }); } catch (e) {
      db.run("UPDATE media_assets SET audio = 'failed' WHERE id = ?", id);
      console.log(`[assets] 영상 무음 변환 실패 #${id} (게시 때 다시 시도): ${String(e.detail || e.message).slice(0, 160)}`);
    }
  }
  return n;
}

async function saveFile({ ownerId, productId, buffer, filePath = null, kind, sourceType, sourceUrl = null, rights = 'unverified', rightsNote = null,
  aiGenerated = false, model = null, jobId = null, costKrw = 0, allowDuplicate = false, sourceMeta = null }) {
  // filePath: 큰 영상은 메모리에 올리지 않고 파일에서 바로 (머리 부분만 읽어 형식 확인, 해시는 스트림으로)
  const size = filePath ? fs.statSync(filePath).size : buffer.length;
  if (size > MAX_BYTES) throw new AppError('ASSET_TOO_LARGE');
  const t = sniff(filePath ? readHead(filePath) : buffer);
  if (!t) throw new AppError('ASSET_UNSUPPORTED');
  const hash = filePath ? await hashFile(filePath) : crypto.createHash('sha256').update(buffer).digest('hex');
  const dup = db.one('SELECT * FROM media_assets WHERE product_id IS ? AND file_hash = ? AND deleted_at IS NULL', productId, hash);
  if (dup) {
    if (allowDuplicate) return dup;
    throw new AppError('ASSET_DUPLICATE', { detail: `소재 #${dup.id}` });
  }
  const folder = { original_image: 'original-images', original_video: 'original-videos', ai_image: 'ai-images', ai_video: 'ai-videos', final_video: 'final-videos', motion_clip: 'motion-clips', scene_ref: 'scene-refs' }[kind];
  const key = `products/${productId || 'none'}/${folder}/${hash.slice(0, 32)}.${t.ext}`;
  const file = absPath(key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) { // 동일 해시는 파일 참조 재사용
    if (filePath) fs.copyFileSync(filePath, file); else fs.writeFileSync(file, buffer);
  }

  let info = {};
  try { info = await ffmpeg.probe(file); } catch { info = {}; }
  let dh = null;
  let thumbKey = null;
  if (t.type === 'image') {
    try { dh = await ffmpeg.dhash(file); } catch { dh = null; }
  } else {
    try {
      thumbKey = key.replace(/\.[a-z0-9]+$/, '.thumb.jpg');
      await ffmpeg.thumbnail(file, absPath(thumbKey), Math.min(0.5, (info.duration || 1) / 2));
    } catch { thumbKey = null; }
  }
  const order = db.one('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM media_assets WHERE product_id IS ?', productId).n;
  const r = db.run(
    `INSERT INTO media_assets (owner_id, product_id, job_id, asset_type, kind, source_type, source_url, storage_key, mime, size_bytes, file_hash, dhash,
      rights_status, rights_note, ai_generated, generation_model, width, height, fps, duration, source_width, source_height, source_fps, sort_order, cost_krw, thumb_key,
      include_in_post)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ownerId, productId, jobId, t.type, kind, sourceType, sourceUrl, key, t.mime, size, hash, dh,
    rights, rightsNote, aiGenerated ? 1 : 0, model, info.width || null, info.height || null, info.fps || null, info.duration || null,
    sourceMeta?.width ?? info.width ?? null, sourceMeta?.height ?? info.height ?? null, sourceMeta?.fps ?? info.fps ?? null, order, costKrw, thumbKey,
    // 게시 기본 포함: 원본 이미지·AI 이미지·최종 편집 영상 (원본/AI 원시 영상은 편집본으로 게시)
    ['original_image', 'ai_image', 'final_video'].includes(kind) ? 1 : 0,
  );
  return db.one('SELECT * FROM media_assets WHERE id = ?', r.lastInsertRowid);
}

async function importFromUrl({ ownerId, productId, url, kind, sourceType, rights, rightsNote }) {
  let u;
  try { u = new URL(url); } catch { throw new AppError('VALIDATION', { message: 'URL 형식이 올바르지 않습니다.' }); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new AppError('VALIDATION', { message: 'http(s) URL만 사용할 수 있습니다.' });
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0|\[?::1)/.test(u.hostname)) throw new AppError('VALIDATION', { message: '내부 주소는 사용할 수 없습니다.' });
  let buf;
  try {
    const r = await request('download', url, { raw: true, ownerId, timeoutMs: 120000, endpointLabel: `download ${u.host}` });
    buf = r.body;
  } catch (e) {
    throw new AppError('IMAGE_URL_FETCH_FAILED', { detail: e.detail || e.message });
  }
  const t = sniff(buf);
  if (!t) throw new AppError('ASSET_UNSUPPORTED');
  const k = kind || (t.type === 'image' ? 'original_image' : 'original_video');
  return saveBuffer({ ownerId, productId, buffer: buf, kind: k, sourceType, sourceUrl: url, rights, rightsNote });
}

function nearDuplicates(productId) {
  const imgs = db.all("SELECT id, dhash FROM media_assets WHERE product_id = ? AND asset_type = 'image' AND deleted_at IS NULL AND dhash IS NOT NULL", productId);
  const pairs = [];
  for (let i = 0; i < imgs.length; i++) {
    for (let j = i + 1; j < imgs.length; j++) {
      const d = ffmpeg.hamming(imgs[i].dhash, imgs[j].dhash);
      if (d <= 6) pairs.push({ a: imgs[i].id, b: imgs[j].id, distance: d });
    }
  }
  return pairs;
}

function listForProduct(productId, ownerId) {
  const rows = db.all('SELECT * FROM media_assets WHERE product_id = ? AND owner_id = ? AND deleted_at IS NULL ORDER BY sort_order, id', productId, ownerId);
  const reviews = db.all(`SELECT q.* FROM quality_reviews q JOIN media_assets a ON a.id = q.asset_id WHERE a.product_id = ? ORDER BY q.id DESC`, productId);
  const latest = new Map();
  for (const r of reviews) if (!latest.has(r.asset_id)) latest.set(r.asset_id, r);
  return rows.map((a) => decorate(a, latest.get(a.id)));
}

/** '구간 12.0~17.0초 (영상 #5에서 자름)' → { start, end, from } */
function clipRange(note) {
  const m = String(note || '').match(/구간 (\d+(?:\.\d+)?)~(\d+(?:\.\d+)?)초 \(영상 #(\d+)에서 자름\)/);
  return m ? { start: Number(m[1]), end: Number(m[2]), from: Number(m[3]) } : null;
}

/** 영상에서 캡처한 사진: 몇 초 장면인지와 원래 영상 번호 {at, video} (첫 장면 자동 캡처·직접 고른 장면 캡처 모두) */
function frameOf(note) {
  const m = String(note || '').match(/캡처\((\d+(?:\.\d+)?)초, 영상 #(\d+)\)/);
  return m ? { at: Number(m[1]), video: Number(m[2]), auto: /첫 장면 캡처/.test(note) } : null;
}

/**
 * 게시에 넣은 사진 중 표지가 없으면 표지를 정한다 (첫 댓글 사진·대표 이미지에 씀).
 * 원본(샤오홍슈·도우인) 사진을 먼저, 없으면 게시 순서상 첫 사진.
 */
function ensureCover(productId) {
  const inc = db.all("SELECT id, is_cover, source_type FROM media_assets WHERE product_id = ? AND asset_type = 'image' AND include_in_post = 1 AND deleted_at IS NULL ORDER BY sort_order, id", productId);
  if (!inc.length || inc.some((x) => x.is_cover)) return null;
  const pick = inc.find((x) => ['douyin', 'xiaohongshu'].includes(x.source_type)) || inc[0];
  db.run('UPDATE media_assets SET is_cover = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE product_id = ?', pick.id, productId);
  return pick.id;
}

/** 소재 지우기 (복구할 수 있게 표시만). 영상이면 그 영상에서 캡처한 사진도 함께 지울 수 있다. */
function remove(ownerId, id, { withFrames = false } = {}) {
  const a = getOwned(id, ownerId);
  const ids = [a.id];
  if (withFrames && a.asset_type === 'video' && a.product_id) {
    ids.push(...db.all("SELECT id, rights_note FROM media_assets WHERE product_id = ? AND asset_type = 'image' AND deleted_at IS NULL", a.product_id)
      .filter((x) => frameOf(x.rights_note)?.video === a.id).map((x) => x.id));
  }
  const now = db.now();
  for (const x of ids) db.run('UPDATE media_assets SET deleted_at = ?, include_in_post = 0, is_cover = 0 WHERE id = ?', now, x);
  if (a.product_id) ensureCover(a.product_id);
  return ids;
}

function decorate(a, review) {
  // 썸네일 시점(thumb_sec)을 바꾸면 주소도 바뀌게 해서 브라우저 캐시의 예전 썸네일이 보이지 않게
  const tv = a.thumb_sec != null ? `?s=${encodeURIComponent(a.thumb_sec)}` : '';
  return {
    ...a,
    rights_label: RIGHTS[a.rights_status] || a.rights_status,
    usable: POSTABLE_RIGHTS.includes(a.rights_status),
    clip_start: String(a.rights_note || '').startsWith('시연 영상 시작 장면'), // 시연 영상 재료(게시 안 함)
    clip_range: clipRange(a.rights_note), // 원본 영상에서 잘라낸 구간 {start, end, from}
    frame_of: frameOf(a.rights_note), // 영상에서 캡처한 사진 {at, video, auto}
    url: `/api/assets/${a.id}/file`,
    thumb_url: a.thumb_key ? `/api/assets/${a.id}/thumb${tv}` : (a.asset_type === 'image' ? `/api/assets/${a.id}/file` : null),
    review: review ? { ...review, failure_reasons: db.J(review.failure_reasons, []), uncertain_items: db.J(review.uncertain_items, []), technical: db.J(review.technical, {}) } : null,
  };
}

/**
 * 영상 첫 썸네일(커버) 시점 지정 (2026-12-16)
 * value: 초(0 이상) 또는 null(기본 = 앞부분 자동 추출). 그 시점의 프레임을 뽑아 thumb_key 미리보기도 갱신한다.
 */
async function setThumbSec(ownerId, id, value) {
  const a = getOwned(id, ownerId);
  if (a.asset_type !== 'video') throw new AppError('VALIDATION', { message: '영상 소재만 첫 썸네일 시점을 정할 수 있어요.' });
  let sec = null;
  if (value !== null && value !== undefined && value !== '') {
    sec = Number(value);
    if (!Number.isFinite(sec) || sec < 0) throw new AppError('VALIDATION', { message: '첫 썸네일 시점은 0초 이상의 숫자여야 해요.' });
    const dur = Number(a.duration) || 0;
    if (dur > 0.1) sec = Math.min(sec, Math.max(0, dur - 0.1));
    sec = Math.round(sec * 100) / 100;
  }
  const file = absPath(a.storage_key);
  const thumbKey = a.thumb_key || a.storage_key.replace(/\.[a-z0-9]+$/i, '.thumb.jpg');
  const dur = Number(a.duration) || 0;
  const at = sec == null ? Math.min(0.5, (dur || 1) / 2) : sec;
  let thumb = a.thumb_key;
  try {
    await ffmpeg.thumbnail(file, absPath(thumbKey), at);
    thumb = thumbKey;
  } catch (e) {
    if (sec != null) throw new AppError('ENCODE_FAILED', { message: '이 시점의 장면을 뽑지 못했어요. 다른 시점으로 다시 시도해 주세요.', detail: e.detail || e.message });
  }
  db.run('UPDATE media_assets SET thumb_sec = ?, thumb_key = ? WHERE id = ?', sec, thumb, a.id);
  return decorate(db.one('SELECT * FROM media_assets WHERE id = ?', a.id));
}

function getOwned(id, ownerId) {
  const a = db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id);
  if (!a || a.owner_id !== ownerId) throw new AppError('NOT_FOUND');
  return a;
}

function readFile(a) {
  return fs.readFileSync(absPath(a.storage_key));
}

module.exports = { sniff, saveBuffer, ensureSilent, ensureMuted: ensureSilent, backfillSilent, importFromUrl, nearDuplicates, listForProduct, decorate, setThumbSec, clipRange, frameOf, ensureCover, remove, getOwned, readFile, absPath, RIGHTS, USABLE_RIGHTS, POSTABLE_RIGHTS, KINDS, MAX_BYTES };
