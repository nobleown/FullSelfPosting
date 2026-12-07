'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('../db');
const assets = require('./assets');
const ffmpeg = require('./ffmpeg');
const settings = require('../settings');

/**
 * 상품 매칭용 원본 사진 모으기 (지시서 STEP 1~2)
 *   - 원본 글 사진 + 원본 영상 장면(1초 간격 + 장면 전환)을 모으고
 *   - 너무 어둡거나 밝은 장면, 흐린 장면, 거의 같은 장면은 뺀다.
 *   - 상품이 잘 보이는 사진 고르기·상품 영역 자르기는 상품 식별(Gemini)이 정한 결과로 저장한다 (saveSelected).
 * AI 로 만든 사진은 쓰지 않는다. 장면마다 출처(원본 사진 n / 영상 n.n초)를 남긴다.
 * 고른 사진은 소재 목록(media_assets)과 섞이지 않게 storage/products/{id}/match/ 에 따로 둔다.
 */
const cfg = () => settings.getSection('match');
const EDGE_MIN = 1.5;        // 윤곽선 평균(0~255, 256px 기준)이 이보다 낮으면 빈 화면·심하게 흐림 (실측: 선명 5~14, 약간 흐림 2~5, 심하게 흐림 1 이하)
const EDGE_REL = 0.35;       // 같은 영상 장면들의 선명도 중앙값의 35% 미만이면 흔들려 흐린 장면
const DUP_BITS = 6;          // 사진 지문 64비트 중 다른 비트가 이 이하면 같은 장면

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ta-mf-')); }

/**
 * 사진 한 장의 밝기·선명도(윤곽선 평균)·지문.
 * 256px 폭으로 줄인 흑백 사진과 윤곽선 사진을 나란히 받아 JS 에서 평균을 낸다.
 * (예전 방식: 1×1 로 줄여 평균 → 가는 윤곽선이 사라져 모든 사진이 0 으로 나와 영상 장면이 전부 빠졌음)
 */
async function stats(file) {
  let bright = 128;
  let edge = null; // 측정 실패 → 선명도로 거르지 않음
  try {
    const px = await ffmpeg.ff(['-i', file, '-filter_complex', 'scale=256:-2:flags=area,format=gray,split[a][b];[b]edgedetect=low=0.08:high=0.2[e];[a][e]hstack', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'], { binary: true, timeoutMs: 30000 });
    const W = 512;
    const rows = Math.floor((px?.length || 0) / W);
    if (rows > 0) {
      let g = 0;
      let e = 0;
      for (let r = 0; r < rows; r++) {
        const o = r * W;
        for (let c = 0; c < 256; c++) { g += px[o + c]; e += px[o + 256 + c]; }
      }
      bright = Math.round(g / (rows * 256));
      edge = Math.round((e / (rows * 256)) * 10) / 10;
    }
  } catch { /* 측정 실패 → 통과 */ }
  let hash = null;
  try { hash = await ffmpeg.dhash(file); } catch { hash = null; }
  return { bright, edge, hash };
}

/**
 * 영상에서 후보 장면 뽑기: 1초 간격(긴 영상은 최대 30장이 되게 간격을 늘림) + 장면 전환(scene > 0.3, 간격의 절반 이상 떨어진 것만), 최대 60장
 * 메모리 보호: 디코딩 스레드 2개, 720px 로 줄여 저장.
 * @returns {Promise<Array<{file:string, t:number}>>}
 */
async function sampleVideo(videoFile, duration, dir) {
  const step = Math.max(1, Math.round(((duration || 0) / 30) * 10) / 10);
  // 장면 전환 장면도 간격의 절반 이상 떨어져야 뽑음 (컷이 잦은 긴 영상에서 앞부분만 뽑히고 끝나는 것 방지)
  const gap = Math.max(0.5, Math.round((step / 2) * 10) / 10);
  const times = path.join(dir, 'times.txt');
  await ffmpeg.ff(['-threads', '2', '-i', videoFile, '-vf',
    `select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,${step})+gt(scene\\,0.3)*gte(t-prev_selected_t\\,${gap})',metadata=print:file=${times.replace(/\\/g, '/').replace(/:/g, '\\:')},scale='min(720,iw)':-2`,
    '-fps_mode', 'vfr', '-frames:v', '60', '-q:v', '3', path.join(dir, 'v_%03d.jpg')], { timeoutMs: 600000 });
  const ts = fs.existsSync(times) ? [...fs.readFileSync(times, 'utf8').matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1])) : [];
  return fs.readdirSync(dir).filter((f) => /^v_\d+\.jpg$/.test(f)).sort().map((f, i) => ({ file: path.join(dir, f), t: Number((ts[i] ?? i * step).toFixed(1)) }));
}

/** 거의 같은 장면은 더 선명한 것 하나만, 흐리거나 너무 어둡거나 밝은 장면은 빼고, 시간 순으로 고르게 max 장 */
function pickFrames(frames, max) {
  const edges = frames.map((f) => f.edge).filter((e) => e != null).sort((a, b) => a - b);
  const median = edges.length ? edges[Math.floor(edges.length / 2)] : 0;
  const minEdge = Math.max(EDGE_MIN, median * EDGE_REL);
  let ok = frames.filter((f) => f.bright >= 25 && f.bright <= 235 && (f.edge == null || f.edge >= minEdge));
  // 전부 걸러지면(어두운 영상·단색 배경 등) 가장 선명한 장면이라도 쓴다
  if (!ok.length && frames.length) ok = [...frames].sort((a, b) => (b.edge ?? 0) - (a.edge ?? 0)).slice(0, Math.min(max, 3));
  const kept = [];
  for (const f of [...ok].sort((a, b) => (b.edge ?? 0) - (a.edge ?? 0))) {
    const dup = kept.find((k) => f.hash && k.hash && ffmpeg.hamming(f.hash, k.hash) <= DUP_BITS);
    if (!dup) kept.push(f);
  }
  kept.sort((a, b) => a.t - b.t);
  if (kept.length <= max) return kept;
  // 시간 순으로 고르게
  const out = [];
  for (let i = 0; i < max; i++) out.push(kept[Math.floor((i * kept.length) / max)]);
  return [...new Set(out)];
}

/**
 * 식별에 쓸 원본 사진 후보: 원본 글 사진(최대 6장) + 영상 장면(최대 frames_max 장). 거의 같은 사진은 하나만.
 * @returns {Promise<{items:Array<{buf:Buffer, mime:string, src:string, label:string, t?:number, asset_id?:number, hash?:string}>, dropped:number, sampled:number}>}
 */
async function collect(productId) {
  const items = [];
  const dir = tmpDir();
  let sampled = 0;
  let dropped = 0;
  try {
    const imgs = db.all("SELECT * FROM media_assets WHERE product_id = ? AND asset_type = 'image' AND source_type IN ('douyin','xiaohongshu') AND deleted_at IS NULL ORDER BY sort_order, id LIMIT 6", productId);
    for (const [i, a] of imgs.entries()) {
      try {
        const src = assets.absPath(a.storage_key);
        const out = path.join(dir, `p_${i}.jpg`);
        await ffmpeg.ff(['-i', src, '-frames:v', '1', '-vf', "scale='min(768,iw)':'min(768,ih)':force_original_aspect_ratio=decrease", '-q:v', '3', out], { timeoutMs: 30000 });
        const s = await stats(out);
        const capture = /캡처|표지/.test(a.rights_note || '');
        items.push({ buf: fs.readFileSync(out), mime: 'image/jpeg', src: capture ? 'video_cover' : 'post_image', label: capture ? `원본 영상 ${/표지/.test(a.rights_note || '') ? '표지' : '첫 장면'}` : `원본 사진 ${i + 1}`, asset_id: a.id, hash: s.hash, edge: s.edge });
      } catch { /* 이 사진은 건너뜀 */ }
    }
    const vid = db.one("SELECT * FROM media_assets WHERE product_id = ? AND kind = 'original_video' AND source_type IN ('douyin','xiaohongshu') AND deleted_at IS NULL ORDER BY id LIMIT 1", productId);
    if (vid) {
      try {
        const frames = await sampleVideo(assets.absPath(vid.storage_key), vid.duration, dir);
        sampled = frames.length;
        for (const f of frames) Object.assign(f, await stats(f.file));
        const picked = pickFrames(frames, cfg().frames_max);
        dropped = frames.length - picked.length;
        for (const f of picked) {
          // 원본 사진과 거의 같은 장면(첫 장면 캡처 등)은 빼기
          if (items.some((x) => x.hash && f.hash && ffmpeg.hamming(x.hash, f.hash) <= DUP_BITS)) { dropped += 1; continue; }
          items.push({ buf: fs.readFileSync(f.file), mime: 'image/jpeg', src: 'video_frame', label: `원본 영상 ${f.t}초`, t: f.t, asset_id: vid.id, hash: f.hash, edge: f.edge });
        }
      } catch (e) { console.warn(`[match] 영상 장면 뽑기 실패 #${productId}: ${e.message}`); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return { items, dropped, sampled };
}

const keyOf = (productId, name) => `products/${productId}/match/${name}`;
/** 저장된 매칭 사진 파일 경로 (이름 형식 검사) */
function filePath(productId, name) {
  if (!/^[0-9a-f]{16}(-crop)?\.jpg$/.test(String(name))) return null;
  const f = assets.absPath(keyOf(productId, name));
  return fs.existsSync(f) ? f : null;
}

/** box_2d [ymin, xmin, ymax, xmax] (0~1000) 를 둘레 8% 여유를 두고 잘라 JPEG (상품 글자·로고는 그대로) */
async function crop(buf, box) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  let [y0, x0, y1, x1] = box.map((v) => Math.max(0, Math.min(1000, Number(v) || 0)));
  if (y1 - y0 < 80 || x1 - x0 < 80) return null; // 너무 작은 영역
  if (y1 - y0 > 940 && x1 - x0 > 940) return null; // 거의 전체 → 자를 필요 없음
  const padY = (y1 - y0) * 0.08;
  const padX = (x1 - x0) * 0.08;
  [y0, y1, x0, x1] = [Math.max(0, y0 - padY), Math.min(1000, y1 + padY), Math.max(0, x0 - padX), Math.min(1000, x1 + padX)];
  const dir = tmpDir();
  try {
    const inp = path.join(dir, 'in.jpg');
    const out = path.join(dir, 'out.jpg');
    fs.writeFileSync(inp, buf);
    const f = (v) => (v / 1000).toFixed(4);
    await ffmpeg.ff(['-i', inp, '-vf', `crop=iw*${f(x1 - x0)}:ih*${f(y1 - y0)}:iw*${f(x0)}:ih*${f(y0)}`, '-frames:v', '1', '-q:v', '3', out], { timeoutMs: 30000 });
    return fs.readFileSync(out);
  } catch { return null; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/**
 * 식별이 고른 사진(상품이 잘 보이는 순서)을 저장: 전체 사진 + 상품 영역 자른 사진.
 * @param picks [{n (1부터), box, view}]
 * @returns [{name, crop, src, label, t, asset_id, view, sha}]
 */
async function saveSelected(productId, items, picks) {
  const out = [];
  const max = cfg().search_images_max;
  const seen = new Set();
  for (const pk of picks || []) {
    const it = items[Number(pk.n) - 1];
    if (!it || seen.has(pk.n) || out.length >= max) continue;
    seen.add(pk.n);
    const sha = crypto.createHash('sha256').update(it.buf).digest('hex');
    const name = `${sha.slice(0, 16)}.jpg`;
    const file = assets.absPath(keyOf(productId, name));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, it.buf);
    let cropName = null;
    let cropSha = null;
    const cb = await crop(it.buf, pk.box);
    if (cb) {
      cropSha = crypto.createHash('sha256').update(cb).digest('hex');
      cropName = `${sha.slice(0, 16)}-crop.jpg`;
      fs.writeFileSync(assets.absPath(keyOf(productId, cropName)), cb);
    }
    out.push({ name, crop: cropName, sha, crop_sha: cropSha, src: it.src, label: it.label, t: it.t ?? null, asset_id: it.asset_id || null, view: String(pk.view || '').slice(0, 40) });
  }
  return out;
}

/** 저장한 매칭 사진 읽기 (crop=true 면 자른 사진이 있으면 그것) */
function read(productId, m, { cropFirst = true } = {}) {
  const name = cropFirst && m.crop ? m.crop : m.name;
  const f = filePath(productId, name);
  return f ? { buf: fs.readFileSync(f), name, sha: cropFirst && m.crop ? m.crop_sha : m.sha } : null;
}

module.exports = { collect, saveSelected, read, filePath, crop, pickFrames, sampleVideo, stats };
