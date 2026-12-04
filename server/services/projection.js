'use strict';
/**
 * 투사 합성: 시간(숫자)을 벽에 투사하는 상품(프로젝션 시계 등)
 *
 * 왜: 이미지 모델은 렌즈가 어느 쪽을 보든 기준 사진(쿠팡 광고 그래픽)의 배치대로 시간을 아무 벽에 그리고,
 *   빛줄기는 또 다른 방향으로 그린다. (#33: 지시문이 "천장"이었는데도 3번 모두 시계 뒤 벽에 그림 → 물리 검사 탈락, 품질은 93~95점)
 * 그래서 이미지 모델에는 투사를 끈 방(상품 화면만 켜짐, 위쪽 벽은 비워 둠)만 그리게 하고,
 * 투사된 시간·렌즈 불빛·옅은 빛줄기는 코드가 렌즈 위치에서 곧게 이어지는 빈 벽 위에 그린다 → 방향과 위치가 항상 맞는다.
 * 그린 위치는 렌즈 바로 위·뒤쪽 벽(투사부가 벽 쪽으로 기울어진 실제 사용 모습), 크기·밝기는 방 밝기에 맞춤.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ffmpeg = require('./ffmpeg');

/** "PM 12:00" / "12:00" → { time, ampm }. 시간 형식이 아니면 null (별빛·그림 투사는 합성하지 않음) */
function timeOf(text) {
  const t = String(text || '').toUpperCase();
  const m = t.match(/(\d{1,2})\s*:\s*(\d{2})/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  const ampm = /\bPM\b|오후/.test(t) ? 'PM' : /\bAM\b|오전/.test(t) ? 'AM' : '';
  return { time: `${Number(m[1])}:${m[2]}`, ampm };
}

/** 이 상품은 투사를 코드로 그리는가 (시간을 투사하는 상품만) */
function active(optics) {
  return !!(optics?.emits && optics.kind === 'projection' && optics.composite && timeOf(optics.output_text));
}

const COLORS = {
  red: [255, 52, 40], orange: [255, 122, 36], amber: [255, 160, 40], yellow: [255, 214, 60], green: [70, 255, 110], blue: [70, 130, 255],
  cyan: [50, 225, 255], white: [255, 244, 232], purple: [176, 90, 255], pink: [255, 84, 170],
};
const colorOf = (c) => COLORS[String(c || '').toLowerCase().split(/[^a-z]/).find((w) => COLORS[w])] || COLORS.red;

// ---------------- 7세그먼트 글자 그리기 (가로·세로 0~1 마스크) ----------------
const SEG = { 0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg', P: 'abefg', A: 'abcefg' };
const CELL = { w: 1, h: 1.8, t: 0.25, gap: 0.32, colon: 0.52 };

/** 글자 배치(단위 좌표): 큰 시간 숫자 + 왼쪽 위 작은 AM/PM */
function layout(time, ampm) {
  const items = [];
  const small = ampm ? 0.42 : 0;
  const top = small ? CELL.h * small + 0.28 : 0;
  let x = 0;
  for (const ch of time) {
    if (ch === ':') { items.push({ kind: 'colon', x, y: top, s: 1 }); x += CELL.colon; continue; }
    items.push({ kind: 'seg', segs: SEG[ch] || '', x, y: top, s: 1 });
    x += CELL.w + CELL.gap;
  }
  const width = x - CELL.gap;
  if (ampm) {
    let ax = 0;
    for (const ch of ampm) {
      if (ch === 'M') items.push({ kind: 'M', x: ax, y: 0, s: small });
      else items.push({ kind: 'seg', segs: SEG[ch] || '', x: ax, y: 0, s: small });
      ax += (ch === 'M' ? 1.25 : 1) * CELL.w * small + CELL.gap * small;
    }
  }
  return { items, width, height: top + CELL.h };
}

function capsule(mask, w, h, x1, y1, x2, y2, r) {
  const minX = Math.max(0, Math.floor(Math.min(x1, x2) - r - 1)); const maxX = Math.min(w - 1, Math.ceil(Math.max(x1, x2) + r + 1));
  const minY = Math.max(0, Math.floor(Math.min(y1, y2) - r - 1)); const maxY = Math.min(h - 1, Math.ceil(Math.max(y1, y2) + r + 1));
  const dx = x2 - x1; const dy = y2 - y1; const len2 = dx * dx + dy * dy || 1;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len2));
      const d = Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
      const a = Math.max(0, Math.min(1, r - d + 0.5));
      if (a > mask[y * w + x]) mask[y * w + x] = a;
    }
  }
}

/** 글자 마스크를 w×h 캔버스에 그림 (unit → px 배율 k) */
function drawText(lay, w, h, k) {
  const mask = new Float32Array(w * h);
  for (const it of lay.items) {
    const cw = CELL.w * it.s * k; const ch = CELL.h * it.s * k; const t = CELL.t * it.s * k;
    const ox = it.x * k; const oy = it.y * k; const m = t / 2; const g = t * 0.42; const r = m * 0.92;
    const seg = {
      a: [m + g, m, cw - m - g, m], g: [m + g, ch / 2, cw - m - g, ch / 2], d: [m + g, ch - m, cw - m - g, ch - m],
      f: [m, m + g, m, ch / 2 - g], b: [cw - m, m + g, cw - m, ch / 2 - g], e: [m, ch / 2 + g, m, ch - m - g], c: [cw - m, ch / 2 + g, cw - m, ch - m - g],
    };
    if (it.kind === 'colon') {
      const cx = ox + (CELL.colon - CELL.gap) * k / 2 + CELL.gap * k * 0.1;
      for (const fy of [0.32, 0.68]) capsule(mask, w, h, cx, oy + ch * fy, cx, oy + ch * fy, t * 0.62);
    } else if (it.kind === 'M') {
      const mw = cw * 1.25;
      for (const [x1, y1, x2, y2] of [[m, m, m, ch - m], [mw - m, m, mw - m, ch - m], [m, m, mw / 2, ch * 0.5], [mw - m, m, mw / 2, ch * 0.5]]) capsule(mask, w, h, ox + x1, oy + y1, ox + x2, oy + y2, r);
    } else {
      for (const sname of it.segs) { const [x1, y1, x2, y2] = seg[sname]; capsule(mask, w, h, ox + x1, oy + y1, ox + x2, oy + y2, r); }
    }
  }
  return mask;
}

/** 박스 블러 3번 ≈ 가우시안 */
function blur(src, w, h, r) {
  if (r < 1) return Float32Array.from(src);
  let a = Float32Array.from(src); let b = new Float32Array(w * h);
  const pass = (from, to, horiz) => {
    const n = horiz ? w : h; const lines = horiz ? h : w;
    for (let l = 0; l < lines; l++) {
      let acc = 0;
      const at = (i) => (horiz ? from[l * w + Math.max(0, Math.min(n - 1, i))] : from[Math.max(0, Math.min(n - 1, i)) * w + l]);
      for (let i = -r; i <= r; i++) acc += at(i);
      for (let i = 0; i < n; i++) {
        if (horiz) to[l * w + i] = acc / (2 * r + 1); else to[i * w + l] = acc / (2 * r + 1);
        acc += at(i + r + 1) - at(i - r);
      }
    }
  };
  for (let k = 0; k < 3; k++) { pass(a, b, true); pass(b, a, false); }
  return a;
}

/** 재현 가능한 잡음 (같은 입력 → 같은 결과) */
function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

const pm = (v, n) => Math.max(0, Math.min(n, Math.round((Number(v) || 0) / 1000 * n)));
/** Gemini 좌표(0~1000, [y,x]·[ymin,xmin,ymax,xmax]) → 픽셀 */
function toPx(read, W, H) {
  const box = (b) => (Array.isArray(b) && b.length === 4 ? { y0: pm(b[0], H), x0: pm(b[1], W), y1: pm(b[2], H), x1: pm(b[3], W) } : null);
  const lens = Array.isArray(read?.lens) && read.lens.length === 2 ? { x: pm(read.lens[1], W), y: pm(read.lens[0], H) } : null;
  return { lens, product: box(read?.product_box), wall: box(read?.wall_box) };
}

/**
 * 어디에 그릴지 (순수 함수): 렌즈 바로 위쪽 빈 벽, 상품 위로 조금 띄워서. 그릴 수 없으면 { skip: 이유 }.
 * 투사부를 벽 쪽으로 기울인 실제 모습: 렌즈에서 위·뒤로 나간 빛이 렌즈 위쪽 벽에 맺힘 (사진에서는 렌즈 바로 위).
 */
function place(px, W, H, lay, { sizeRatio = null } = {}) {
  const { lens, product } = px;
  // 화면 가장자리에 붙지 않게 좌우 3% 여백
  const wall = px.wall && { ...px.wall, x0: Math.max(px.wall.x0, Math.round(W * 0.03)), x1: Math.min(px.wall.x1, Math.round(W * 0.97)) };
  if (!lens || !product || product.x1 - product.x0 < W * 0.05 || product.y1 - product.y0 < H * 0.02) return { skip: 'not_found' };
  const padX = (product.x1 - product.x0) * 0.25; const padY = (product.y1 - product.y0) * 0.6;
  if (lens.x < product.x0 - padX || lens.x > product.x1 + padX || lens.y < product.y0 - padY || lens.y > product.y1 + padY) return { skip: 'lens_off_product' };
  if (!wall || wall.x1 - wall.x0 < W * 0.2 || wall.y1 - wall.y0 < H * 0.1) return { skip: 'no_wall_space' };
  const top = Math.max(wall.y0, Math.round(H * 0.03));
  const bottom = Math.min(wall.y1, Math.min(product.y0, lens.y) - Math.round(H * 0.05));
  const availH = bottom - top; const availW = wall.x1 - wall.x0;
  if (availH < H * 0.1) return { skip: 'no_wall_space' };
  const KEY = 1.1; // 위로 비스듬히 투사 → 윗변이 조금 더 넓음
  const ratio = lay.width / lay.height;
  // 렌즈에서 옆으로 크게 벗어나면 투사부가 옆으로 꺾여야 해서 부자연스러움 → 렌즈 바로 위 근처(가로 10% 안)에만, 자리가 좁으면 작게
  const MAX_SHIFT = W * 0.1;
  const maxPw = Math.min(W * 0.42, availW * 0.9 / KEY, availH * 0.78 * ratio);
  // 참고 사진에서 본 투사 크기(상품 폭 대비)가 있으면 그 크기로 (자리가 좁으면 줄임)
  let pw = sizeRatio > 0 ? Math.min(maxPw, Math.max(W * 0.12, sizeRatio * (product.x1 - product.x0))) : maxPw;
  const minPw = Math.min(W * 0.18, pw);
  let cx = null;
  for (; pw >= minPw; pw -= W * 0.02) {
    const half = (pw * KEY) / 2;
    const lo = Math.max(wall.x0 + half, lens.x - MAX_SHIFT); const hi = Math.min(wall.x1 - half, lens.x + MAX_SHIFT);
    if (lo <= hi) { cx = Math.round(Math.max(lo, Math.min(hi, lens.x))); break; }
  }
  if (cx === null) return { skip: 'no_wall_above_lens' };
  pw = Math.round(pw);
  const ph = Math.round(pw / ratio);
  // 남는 세로 공간의 아래쪽 45% 지점 (렌즈와 너무 붙지도, 화면 끝에 붙지도 않게)
  const y0 = Math.round(top + (availH - ph) * 0.55);
  return { pw, ph, key: KEY, cx, y0, y1: y0 + ph, lens, shift: Math.abs(cx - lens.x) / W };
}

/**
 * RGB 버퍼(w×h×3)에 투사를 그림 (순수 함수, 원본 버퍼를 바꿈).
 * 빛을 더하는 방식(가산 합성): 벽 질감이 비치고, 밝은 방에서는 흐리게, 어두운 방에서는 또렷하게.
 */
function render(rgb, W, H, pl, { time, ampm, color, seed = 1, beam = false }) {
  const lay = layout(time, ampm);
  const col = colorOf(color);
  const k = (pl.pw * pl.key) / lay.width; // 윗변 기준 해상도로 그린 뒤 사다리꼴로 줄임
  const strokePx = CELL.t * k;
  const haloR = Math.max(2, Math.round(strokePx * 1.5));
  const pad = haloR * 3 + 2; // 번짐이 캔버스 끝에서 잘려 사각형 경계가 생기지 않게
  const cw = lay.width * k; const chh = lay.height * k;
  const fw = Math.ceil(cw) + pad * 2; const fh = Math.ceil(chh) + pad * 2;
  const flat = drawText({ items: lay.items.map((it) => ({ ...it, x: it.x + pad / k, y: it.y + pad / k })) }, fw, fh, k);
  const core = blur(flat, fw, fh, Math.max(1, Math.round(strokePx * 0.22)));
  const halo = blur(flat, fw, fh, haloR);
  // 벽 밝기 (투사 자리 평균): 밝은 방일수록 투사가 흐림
  let sum = 0; let n = 0;
  for (let y = pl.y0; y < pl.y1; y += 2) for (let x = pl.cx - (pl.pw >> 1); x < pl.cx + (pl.pw >> 1); x += 2) {
    if (x < 0 || x >= W || y < 0 || y >= H) continue;
    const i = (y * W + x) * 3; sum += 0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2]; n++;
  }
  const wallLuma = n ? sum / n : 60;
  const gain = Math.max(0.38, Math.min(0.95, 1.06 - wallLuma / 230));
  const rand = rng(seed);
  const add = (x, y, a, c = col) => {
    if (a <= 0.002 || x < 0 || x >= W || y < 0 || y >= H) return;
    const i = (y * W + x) * 3;
    rgb[i] = Math.min(255, rgb[i] + c[0] * a); rgb[i + 1] = Math.min(255, rgb[i + 1] + c[1] * a); rgb[i + 2] = Math.min(255, rgb[i + 2] + c[2] * a);
  };
  // ① 옅은 빛줄기(beam=true 일 때만): 렌즈에서 투사 자리 쪽으로 퍼지며 금방 사라짐 (공기 중 먼지에 살짝 보이는 정도)
  const L = pl.lens; const C = { x: pl.cx, y: (pl.y0 + pl.y1) / 2 };
  const ax = C.x - L.x; const ay = C.y - L.y; const alen = Math.hypot(ax, ay) || 1;
  const ux = ax / alen; const uy = ay / alen;
  const bx0 = Math.max(0, Math.min(L.x, pl.cx - pl.pw) - 4); const bx1 = Math.min(W - 1, Math.max(L.x, pl.cx + pl.pw) + 4);
  const by0 = Math.max(0, pl.y0); const by1 = Math.min(H - 1, L.y);
  const lensR = Math.max(3, W * 0.008);
  // 실제 사용 사진에는 먼지·연기가 없으면 빛줄기가 거의 안 보임 → 참고 사진에서 빛줄기가 보일 때만
  if (beam) for (let y = by0; y <= by1; y++) for (let x = bx0; x <= bx1; x++) {
    const px = x - L.x; const py = y - L.y;
    const t = (px * ux + py * uy) / alen; if (t <= 0 || t >= 1) continue;
    const lat = Math.abs(px * uy - py * ux);
    const half = lensR + (pl.pw * 0.5 - lensR) * t;
    const soft = Math.max(0, Math.min(1, (half - lat) / (half * 0.45)));
    if (!soft) continue;
    add(x, y, soft * Math.pow(1 - t, 1.3) * 0.3 * gain * (0.92 + rand() * 0.16));
  }
  // ② 투사된 시간: 사다리꼴(윗변이 넓음), 위쪽이 조금 더 어두움(더 멀리 퍼짐), 가장자리는 흐림
  const hot = [255, 196, 170];
  const sy = (pl.y1 - pl.y0) / chh; // 캔버스 1px → 화면 세로 px
  const padY = Math.ceil(pad * sy);
  for (let y = pl.y0 - padY; y < pl.y1 + padY; y++) {
    const v = (y - pl.y0) / (pl.y1 - pl.y0);
    const rowW = pl.pw * (pl.key + (1 - pl.key) * Math.max(0, Math.min(1, v)));
    const fy = pad + v * chh;
    if (fy < 0 || fy >= fh - 1) continue;
    const padX = Math.ceil(pad * (rowW / cw));
    for (let x = Math.floor(pl.cx - rowW / 2 - padX); x < pl.cx + rowW / 2 + padX; x++) {
      const u = (x - (pl.cx - rowW / 2)) / rowW;
      const fx = pad + u * cw;
      if (fx < 0 || fx >= fw - 1) continue;
      const x0 = Math.floor(fx); const y0 = Math.floor(fy); const dx = fx - x0; const dy = fy - y0;
      const s = (arr) => arr[y0 * fw + x0] * (1 - dx) * (1 - dy) + arr[y0 * fw + x0 + 1] * dx * (1 - dy) + arr[(y0 + 1) * fw + x0] * (1 - dx) * dy + arr[(y0 + 1) * fw + x0 + 1] * dx * dy;
      const c = s(core); const hl = s(halo);
      if (c + hl < 0.003) continue;
      const fall = 1 - 0.14 * Math.max(0, Math.min(1, 1 - v)); // 위쪽(먼 곳)이 조금 더 어두움
      const tex = 0.92 + rand() * 0.16; // 휴대폰 사진의 잡음
      add(x, y, (c * 0.9 + hl * 0.34) * gain * fall * tex);
      if (c > 0.75) add(x, y, (c - 0.75) * 0.5 * gain, hot);
    }
  }
  // ③ 렌즈 불빛: 작고 밝은 점 + 옅은 번짐
  const r1 = Math.max(2, W * 0.0055); const r2 = Math.max(5, W * 0.02);
  for (let y = Math.floor(L.y - r2 * 3); y <= L.y + r2 * 3; y++) for (let x = Math.floor(L.x - r2 * 3); x <= L.x + r2 * 3; x++) {
    const d2 = (x - L.x) ** 2 + (y - L.y) ** 2;
    add(x, y, Math.exp(-d2 / (r1 * r1)) * 0.9, hot);
    add(x, y, Math.exp(-d2 / (r2 * r2)) * 0.32);
  }
  return { wall_luma: Math.round(wallLuma), gain: Math.round(gain * 100) / 100 };
}

// ---------------- 이미지 읽기·쓰기 (ffmpeg) ----------------
async function decode(file) {
  const info = await ffmpeg.probe(file);
  const W = info.width; const H = info.height;
  if (!W || !H) throw new Error('이미지 크기를 읽지 못함');
  const raw = await ffmpeg.ff(['-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { binary: true, timeoutMs: 60000 });
  if (raw.length < W * H * 3) throw new Error('이미지 디코딩 실패');
  return { W, H, rgb: new Uint8ClampedArray(raw.buffer, raw.byteOffset, W * H * 3).slice() };
}

async function encodeJpeg(rgb, W, H, dir) {
  const rawFile = path.join(dir, 'out.rgb'); const out = path.join(dir, 'out.jpg');
  fs.writeFileSync(rawFile, Buffer.from(rgb.buffer, rgb.byteOffset, rgb.length));
  await ffmpeg.ff(['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-i', rawFile, '-frames:v', '1', '-pix_fmt', 'yuvj420p', '-q:v', '2', out], { timeoutMs: 60000 });
  return fs.readFileSync(out);
}

/**
 * 원본 JPEG 의 메타데이터(EXIF·XMP·AI 출처 정보 등 APP1~APP15)를 새 JPEG 에 그대로 옮김.
 * 합성해도 AI 생성 표시가 사라지지 않게.
 */
function copyJpegMeta(src, dst) {
  const isJpeg = (b) => b && b.length > 4 && b[0] === 0xff && b[1] === 0xd8;
  if (!isJpeg(src) || !isJpeg(dst)) return dst;
  const segs = [];
  let i = 2;
  while (i + 4 <= src.length && src[i] === 0xff) {
    const marker = src[i + 1];
    if (marker === 0xda || marker === 0xd9) break; // 영상 데이터 시작
    const len = src.readUInt16BE(i + 2);
    if (marker >= 0xe1 && marker <= 0xef) segs.push(src.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  if (!segs.length) return dst;
  // 새 파일의 APP0(JFIF) 뒤에 넣음
  let at = 2;
  if (dst[2] === 0xff && dst[3] === 0xe0) at = 4 + dst.readUInt16BE(4);
  return Buffer.concat([dst.subarray(0, at), ...segs, dst.subarray(at)]);
}

// ---------------- 위치 찾기 (Gemini 1회) ----------------
const LOCATE_SCHEMA = { type: 'OBJECT', required: ['lens', 'product_box', 'wall_box', 'already_projected', 'display_text', 'note'], properties: {
  lens: { type: 'ARRAY', items: { type: 'INTEGER' } }, product_box: { type: 'ARRAY', items: { type: 'INTEGER' } }, wall_box: { type: 'ARRAY', items: { type: 'INTEGER' } },
  already_projected: { type: 'BOOLEAN' }, display_text: { type: 'STRING' }, note: { type: 'STRING' } } };

async function locate(ownerId, buffer, mime, optics) {
  const gemini = require('../providers/gemini');
  const r = await gemini.generateJSON({ ownerId, temperature: 0, schema: LOCATE_SCHEMA,
    system: '당신은 사진 속 물체의 위치를 정확한 좌표로 표시하는 검수자입니다. 보이는 것만 적습니다.',
    parts: [{ text: [
      `이 사진 속 상품은 ${optics.emitter} 에서 시간을 다른 면에 투사하는 상품이에요. 아래 위치를 좌표로 적으세요.`,
      '좌표는 이미지의 세로·가로를 각각 0~1000 으로 본 정수이고, 점은 [y, x], 사각형은 [ymin, xmin, ymax, xmax] 순서예요.',
      `lens: 투사 빛이 나오는 렌즈(${optics.emitter})의 중심 [y, x]. 렌즈가 직접 안 보이면 그 투사 부위의 맨 윗면 중심.`,
      'product_box: 상품 전체를 감싸는 사각형.',
      'wall_box: 상품 위쪽(뒤쪽 벽)에서 아무것도 겹치지 않는 평평한 빈 벽 사각형. 렌즈 바로 위쪽을 꼭 포함하고, 그 안에서 가능한 한 넓게. 침대 머리판·베개·액자·선반·전등·창문·커튼·가구·소품이 들어가면 안 돼요(머리판 위쪽 빈 벽은 괜찮아요). 렌즈 위쪽에 빈 벽이 없으면 [0,0,0,0].',
      'already_projected: 벽·천장·다른 물체 위에 투사된 숫자·글자·그림이나, 공중에 보이는 빛줄기가 이미 있으면 true (상품 자체 화면이 켜진 것은 제외).',
      'display_text: 상품 자체 화면에 보이는 시간을 그대로(예: 12:00). 안 읽히면 빈 문자열.',
      'note: 본 것을 한국어 한 줄로.',
    ].join('\n') }, gemini.imagePart(buffer, mime)] });
  return { read: r.json, model: r.model };
}

/**
 * 생성된 이미지(투사 꺼진 방)에 투사를 그려 넣는다.
 * @returns {{ buffer, mime, info }} — 못 그리면 buffer 는 원본, info.applied=false 와 이유
 */
async function apply(ownerId, buffer, mime, optics, { seed = 1, style = null } = {}) {
  const want = timeOf(optics?.output_text);
  if (!want) return { buffer, mime, info: { applied: false, reason: 'not_time' } };
  const { read, model } = await locate(ownerId, buffer, mime, optics);
  if (read?.already_projected) return { buffer, mime, info: { applied: false, reason: 'already_projected', read, model } };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-proj-'));
  try {
    const src = path.join(tmp, `in.${/png/.test(mime) ? 'png' : /webp/.test(mime) ? 'webp' : 'jpg'}`);
    fs.writeFileSync(src, buffer);
    const { W, H, rgb } = await decode(src);
    const shown = timeOf(read?.display_text);
    const time = shown?.time || want.time; // 상품 화면과 같은 시간
    const lay = layout(time, want.ampm);
    const pl = place(toPx(read, W, H), W, H, lay, { sizeRatio: style?.size_ratio || null });
    if (pl.skip) return { buffer, mime, info: { applied: false, reason: pl.skip, read, model } };
    const light = render(rgb, W, H, pl, { time, ampm: want.ampm, color: optics.output_color, seed, beam: !!style?.beam });
    const out = copyJpegMeta(buffer, await encodeJpeg(rgb, W, H, tmp));
    return { buffer: out, mime: 'image/jpeg', info: { applied: true, time, ampm: want.ampm, color: optics.output_color || 'red', lens: pl.lens, box: { x0: Math.round(pl.cx - pl.pw * pl.key / 2), y0: pl.y0, x1: Math.round(pl.cx + pl.pw * pl.key / 2), y1: pl.y1 }, shift: Math.round(pl.shift * 100) / 100, beam: !!style?.beam, size_ratio: style?.size_ratio || null, ...light, read, model } };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { active, timeOf, layout, drawText, place, render, toPx, apply, locate, copyJpegMeta, decode, encodeJpeg, colorOf };
