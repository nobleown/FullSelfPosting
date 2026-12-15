'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const db = require('../db');
const ffmpeg = require('./ffmpeg');
const { AppError } = require('../errors');

/**
 * 영상 워터마크 (계정별 설정)
 * - 켜면 최종 영상을 편집할 때 문구를 반투명하게 넣는다. 끄면 넣지 않는다.
 * - 위치: auto(영상마다 가장 덜 복잡하고 덜 움직이는 모서리) 또는 고정 위치.
 * - 크기: 작게·보통·크게 (영상 높이 기준 비율). 문구가 길면 가로 60% 안에 들어가게 줄인다.
 * - 글자색: 그 자리의 밝기를 보고 밝은 배경이면 어두운 글자, 아니면 흰 글자 (둘 다 반투명 + 얇은 테두리).
 */
const KEY = 'watermark';
const MAX_LEN = 24;
const POSITIONS = ['auto', 'top_left', 'top_center', 'top_right', 'bottom_left', 'bottom_center', 'bottom_right'];
const AUTO_CANDIDATES = ['top_left', 'top_right', 'bottom_left', 'bottom_right'];
const POSITION_LABEL = { auto: '자동', top_left: '왼쪽 위', top_center: '가운데 위', top_right: '오른쪽 위', bottom_left: '왼쪽 아래', bottom_center: '가운데 아래', bottom_right: '오른쪽 아래' };
/** 글자 높이 = 영상 높이 × 비율 (720×960 기준 약 25·33·42px) */
const SIZES = { small: 0.026, medium: 0.034, large: 0.044 };
const SIZE_LABEL = { small: '작게', medium: '보통', large: '크게' };
const MAX_WIDTH = 0.6;   // 문구 가로 최대 = 영상 가로의 60%
const MIN_FONT = 15;
const MARGIN_X = 0.045;  // 좌우 여백 (가로 비율)
const MARGIN_TOP = 0.04;
const MARGIN_BOTTOM = 0.05; // 스레드 화면 아래쪽 버튼과 겹치지 않게 조금 더
/** 스레드 영상의 오른쪽 아래에는 음소거 버튼이 있어 자동 위치에서 감점 */
const AUTO_PENALTY = { bottom_right: 1.25 };

const FONT_CANDIDATES = [
  '/usr/share/fonts/truetype/nanum/NanumSquareB.ttf',
  '/usr/share/fonts/truetype/nanum/NanumBarunGothicBold.ttf',
  '/usr/share/fonts/truetype/nanum/NanumGothicBold.ttf',
  '/usr/share/fonts/truetype/nanum/NanumGothic.ttf',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
];

function cleanText(t) {
  const s = String(t ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\p{Extended_Pictographic}|️|‍/gu, '') // 이모지는 글꼴에 없어 네모로 나옴
    .replace(/\s+/g, ' ')
    .trim();
  return [...s].slice(0, MAX_LEN).join('');
}

function normalize(v = {}) {
  return {
    enabled: !!v.enabled,
    text: cleanText(v.text),
    position: POSITIONS.includes(v.position) ? v.position : 'auto',
    size: SIZES[v.size] ? v.size : 'small',
  };
}

function get(ownerId) {
  const row = db.one('SELECT value FROM settings WHERE key = ?', `${KEY}:${ownerId}`);
  return normalize(db.J(row?.value, {}));
}

function save(ownerId, patch = {}) {
  const input = Object.fromEntries(Object.entries(patch || {}).filter(([, v]) => v !== undefined)); // 보낸 항목만 바꾼다
  const raw = input.text != null ? String(input.text).replace(/\s+/g, ' ').trim() : null;
  if (raw != null && [...raw].length > MAX_LEN) throw new AppError('VALIDATION', { message: `워터마크 문구는 ${MAX_LEN}자까지 넣을 수 있어요.`, fields: { text: `${MAX_LEN}자 이하` } });
  if (input.position != null && !POSITIONS.includes(input.position)) throw new AppError('VALIDATION', { message: '워터마크 위치를 다시 골라 주세요.', fields: { position: '알 수 없는 위치' } });
  if (input.size != null && !SIZES[input.size]) throw new AppError('VALIDATION', { message: '워터마크 크기를 다시 골라 주세요.', fields: { size: '알 수 없는 크기' } });
  const v = normalize({ ...get(ownerId), ...input });
  if (v.enabled && !v.text) throw new AppError('VALIDATION', { message: '워터마크 문구를 입력해 주세요.', fields: { text: '문구 필요' } });
  // 계정별 설정은 다른 개인 설정(threads_filter:<id>)처럼 settings 에 '<키>:<계정>' 으로 저장
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, `${KEY}:${ownerId}`, db.S(v), db.now());
  return v;
}

function fontFile() {
  const env = process.env.WATERMARK_FONT;
  if (env && fs.existsSync(env)) return env;
  for (const f of FONT_CANDIDATES) if (fs.existsSync(f)) return f;
  // 다른 경로에 설치된 나눔 글꼴
  try {
    const dir = '/usr/share/fonts/truetype/nanum';
    const f = fs.readdirSync(dir).find((n) => /bold/i.test(n) && /\.tt[fc]$/i.test(n)) || fs.readdirSync(dir).find((n) => /\.tt[fc]$/i.test(n));
    if (f) return path.join(dir, f);
  } catch { /* 없음 */ }
  return null;
}

/** 글자 폭 추정 (글자 높이 1 기준): 한글·한자 1.0, 대문자 0.7, 공백 0.3, 나머지 0.56 */
function textUnits(t) {
  let u = 0;
  for (const ch of t) {
    if (/[ᄀ-ᇿ㄰-㆏가-힯⺀-鿿＀-￯]/.test(ch)) u += 1.0;
    else if (/[A-Z@#%&mwMW]/.test(ch)) u += 0.72;
    else if (/\s/.test(ch)) u += 0.3;
    else u += 0.56;
  }
  return Math.max(1, u);
}

function fontPx(text, size, w, h) {
  let px = Math.round(h * (SIZES[size] || SIZES.small));
  const units = textUnits(text);
  if (units * px > w * MAX_WIDTH) px = Math.floor((w * MAX_WIDTH) / units);
  return Math.max(MIN_FONT, px);
}

/** 문구가 차지할 영역 (픽셀): 위치별 x·y 와 추정 크기 */
function layout(position, text, size, w, h) {
  const px = fontPx(text, size, w, h);
  const tw = Math.round(textUnits(text) * px);
  const th = Math.round(px * 1.25);
  const mx = Math.round(w * MARGIN_X);
  const mt = Math.round(h * MARGIN_TOP);
  const mb = Math.round(h * MARGIN_BOTTOM);
  const [v, hpos] = position.split('_');
  const x = hpos === 'left' ? mx : hpos === 'right' ? w - tw - mx : Math.round((w - tw) / 2);
  const y = v === 'top' ? mt : h - th - mb;
  // drawtext 식: 실제 글자 폭(tw)·높이(th)를 기준으로 붙인다
  const xExpr = hpos === 'left' ? String(mx) : hpos === 'right' ? `w-tw-${mx}` : '(w-tw)/2';
  const yExpr = v === 'top' ? String(mt) : `h-th-${mb}`;
  return { px, box: { x: Math.max(0, x), y: Math.max(0, y), w: Math.min(tw, w), h: th }, xExpr, yExpr };
}

const GW = 36;
const GH = 48;
/** 저해상도 회색 프레임(0.5초 간격)을 받아 영역별 복잡도·움직임·밝기를 잰다 */
async function sampleGray(file) {
  const buf = await ffmpeg.ff(['-i', file, '-vf', `fps=2,scale=${GW}:${GH}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'], { binary: true, timeoutMs: 60000 });
  const n = Math.floor(buf.length / (GW * GH));
  const frames = [];
  for (let i = 0; i < n; i++) frames.push(buf.subarray(i * GW * GH, (i + 1) * GW * GH));
  return frames;
}

function regionStats(frames, box, w, h) {
  const pad = 1;
  const x0 = Math.max(0, Math.floor((box.x / w) * GW) - pad);
  const x1 = Math.min(GW - 1, Math.ceil(((box.x + box.w) / w) * GW) + pad);
  const y0 = Math.max(0, Math.floor((box.y / h) * GH) - pad);
  const y1 = Math.min(GH - 1, Math.ceil(((box.y + box.h) / h) * GH) + pad);
  let grad = 0; let gradN = 0; let motion = 0; let motionN = 0; let lum = 0; let lumN = 0;
  frames.forEach((f, i) => {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const p = f[y * GW + x];
        lum += p; lumN++;
        if (x < x1) { grad += Math.abs(f[y * GW + x + 1] - p); gradN++; }
        if (y < y1) { grad += Math.abs(f[(y + 1) * GW + x] - p); gradN++; }
        if (i > 0) { motion += Math.abs(p - frames[i - 1][y * GW + x]); motionN++; }
      }
    }
  });
  const g = gradN ? grad / gradN : 0;
  const m = motionN ? motion / motionN : 0;
  return { busy: Number((g + 1.5 * m).toFixed(2)), lum: Math.round(lumN ? lum / lumN : 128) };
}

/** 자동 위치: 네 모서리 중 가장 덜 복잡하고 덜 움직이는 곳 (상품·손은 보통 가운데라 피해 간다) */
function pickAuto(stats) {
  let best = null;
  for (const p of AUTO_CANDIDATES) {
    const s = stats[p];
    if (!s) continue;
    const score = (s.busy + 1) * (AUTO_PENALTY[p] || 1);
    if (!best || score < best.score) best = { position: p, score };
  }
  return best ? best.position : 'top_left';
}

const SAFE_PATH = /^[\w./-]+$/;
/**
 * 워터마크를 넣은 새 파일을 만든다. 설정이 꺼져 있거나 문구가 없으면 null.
 * 반환: { text, position, requested, size, font_px, tone }
 */
async function apply(input, output, wm, { width, height } = {}) {
  const cfg = normalize(wm);
  if (!cfg.enabled || !cfg.text) return null;
  const font = fontFile();
  if (!font) throw new AppError('ENCODE_FAILED', { message: '워터마크 글꼴을 찾지 못했어요.', detail: 'Korean font missing' });
  let w = width; let h = height;
  if (!w || !h) { const info = await ffmpeg.probe(input); w = info.width; h = info.height; }
  let frames = [];
  try { frames = await sampleGray(input); } catch { frames = []; }
  const stats = {};
  for (const p of POSITIONS.slice(1)) stats[p] = frames.length ? regionStats(frames, layout(p, cfg.text, cfg.size, w, h).box, w, h) : null;
  const position = cfg.position === 'auto' ? (frames.length ? pickAuto(stats) : 'top_left') : cfg.position;
  const lay = layout(position, cfg.text, cfg.size, w, h);
  const lum = stats[position]?.lum ?? 100;
  const tone = lum > 165 ? 'dark' : 'light'; // 밝은 배경엔 어두운 글자
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-wm-'));
  try {
    const textFile = path.join(dir, 'wm.txt');
    fs.writeFileSync(textFile, cfg.text);
    let fontPath = font;
    if (!SAFE_PATH.test(fontPath)) { fontPath = path.join(dir, `font${path.extname(font)}`); fs.copyFileSync(font, fontPath); }
    const border = Math.max(1, Math.round(lay.px / 18));
    const color = tone === 'dark'
      ? `fontcolor=black@0.5:bordercolor=white@0.28:shadowcolor=white@0.18`
      : `fontcolor=white@0.62:bordercolor=black@0.25:shadowcolor=black@0.25`;
    const vf = `drawtext=fontfile=${fontPath}:textfile=${textFile}:expansion=none:fontsize=${lay.px}:${color}:borderw=${border}:shadowx=1:shadowy=1:x=${lay.xExpr}:y=${lay.yExpr}`;
    await ffmpeg.ff(['-i', input, '-map', '0:v:0', '-vf', vf, ...ffmpeg.ENC, '-movflags', '+faststart', output], { timeoutMs: 240000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { text: cfg.text, position, requested: cfg.position, size: cfg.size, font_px: lay.px, tone };
}

/** 검수자에게 알려 줄 문장 (워터마크는 감점 대상이 아님) */
function reviewNote(info) {
  if (!info || !info.text || info.error) return '';
  return `\n영상 ${POSITION_LABEL[info.position] || ''}의 반투명 문구 "${info.text}"는 판매자가 넣은 워터마크예요. 상품·영상 품질과 관계없으니 감점하거나 글자·자막 문제로 보지 마세요.`;
}

module.exports = { get, save, normalize, apply, layout, fontPx, textUnits, pickAuto, regionStats, fontFile, reviewNote, POSITIONS, POSITION_LABEL, SIZES, SIZE_LABEL, MAX_LEN, AUTO_CANDIDATES };
