'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const ffmpeg = require('./ffmpeg');
const { AppError } = require('../errors');

/**
 * 영상 타이틀 그리기 (사용자 요청 2026-12-15 → 2026-12-16 확장)
 * - 2026-12-16: 스레드·페이스북·인스타그램이 같이 쓰는 공통 영상에 "영상 내내" 표시한다 (hold: true).
 *   인스타그램 릴스 첫 1초만 넣던 예전 방식은 SECONDS(1초) 옵션으로 남아 있다.
 * - 뒤에 띠 없이, 굵은 글자 + 두꺼운 윤곽선 + 옅은 그림자 → 밝은 화면·복잡한 화면에서도 잘 보이게.
 * - 위치(상단·중앙·하단), 색(글자·윤곽선 6가지), 글꼴(둥근체·굵은체)을 고를 수 있다.
 *   글꼴: 주아체·블랙한산스 (SIL Open Font License, server/assets/fonts). 글꼴에 없는 글자가 있으면 그 타이틀만 나눔 글꼴로.
 * - 최대 2줄, 24자. 이모지는 글꼴에 없어 뺀다 (네모로 나옴).
 * - 워터마크(watermark.js)가 켜져 있으면 그 글자 자리를 피해 다른 자리로 (avoid) — 타이틀은 가운데, 워터마크는 모서리.
 * 타이틀 문구·스타일은 videotitle.js 가 예약(publication_jobs)·인스타그램 예약에서 정한다.
 */
const SECONDS = 1.0;      // 예전 인스타그램 릴스 첫 1초 타이틀
const PAD = 8;            // 워터마크 자리와 타이틀 사이 여백 (px)
const MAX_LEN = 24;
const MAX_LINES = 2;
const SPLIT_AT = 10;        // 한 줄이 이보다 길면 띄어쓰기에서 두 줄로
const MAX_WIDTH = 0.86;     // 가장 긴 줄의 가로(윤곽선 포함) = 영상 가로의 86% 이하
const SIZE_H = 0.076;       // 글자 크기 = 영상 높이 × 7.6% (1080×1920 기준 약 146px, 가로에 맞춰 줄어듦)
const SIZE_W = 0.135;       // 가로가 좁은 영상에서도 너무 크지 않게
const MIN_FONT = 24;
const LINE = 1.16;          // 줄 간격 (두 줄이 한 덩어리로 보이게 촘촘히)
const STROKE = 0.11;        // 윤곽선 두께 = 글자 크기 × 11% (획이 두꺼운 굵은체는 8%: 글자 안 빈칸이 메워지지 않게)
// 윤곽선 바깥의 어두운 번짐 (사용자 예시 이미지처럼 어떤 배경에서도 글자가 도드라지게): 윤곽선보다 6% 더 넓게, 7% 흐리게, 3% 아래로
const GLOW = { spread: 0.06, blur: 0.07, dy: 0.03, alpha: 0.8 };

/** 고를 수 있는 스타일 (화면·서버 공통) — y: 타이틀 덩어리 가운데의 높이 비율 (프로필 격자 3:4 칸 12.5~87.5% 안) */
const POSITIONS = { top: { label: '상단', y: 0.25 }, center: { label: '중앙', y: 0.5 }, bottom: { label: '하단', y: 0.72 } };
// 색 6가지 (사용자 지정 2026-12-15): 어떤 배경에서도 뚜렷한 비비드 색
const COLORS = {
  white: { label: '흰색 글씨 · 검정 윤곽선', fill: '#FFFFFF', line: '#000000' },
  black: { label: '검정 글씨 · 흰색 윤곽선', fill: '#000000', line: '#FFFFFF' },
  blue: { label: '흰색 글씨 · 파란색 윤곽선', fill: '#FFFFFF', line: '#0050FF' },
  yellow: { label: '검정 글씨 · 노란색 윤곽선', fill: '#000000', line: '#FFE600' },
  red: { label: '흰색 글씨 · 빨간색 윤곽선', fill: '#FFFFFF', line: '#FF1E1E' },
  sky: { label: '검정 글씨 · 하늘색 윤곽선', fill: '#000000', line: '#00BFFF' },
};
const FONTS = { round: { label: '둥근체', name: '주아체', stroke: STROKE }, bold: { label: '굵은체', name: '블랙한산스', stroke: 0.08 } };
const DEFAULT_STYLE = { pos: 'center', color: 'white', font: 'round' };
const STYLES = { positions: POSITIONS, colors: COLORS, fonts: FONTS, default: DEFAULT_STYLE };

/** 스타일 정리 (JSON 문자열·객체, 모르는 값은 기본) */
function style(v, base = DEFAULT_STYLE) {
  let o = v;
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
  o = o && typeof o === 'object' ? o : {};
  const b = { ...DEFAULT_STYLE, ...(base && typeof base === 'object' ? base : {}) };
  const pick = (k, set) => (Object.hasOwn(set, o[k]) ? o[k] : Object.hasOwn(set, b[k]) ? b[k] : DEFAULT_STYLE[k]);
  return { pos: pick('pos', POSITIONS), color: pick('color', COLORS), font: pick('font', FONTS) };
}
const styleKey = (s) => { const x = style(s); return `${x.pos}-${x.color}-${x.font}`; };

// 글꼴별 글자 폭 (1000 = 글자 크기) — server/assets/fonts/metrics.json (글꼴 파일의 cmap·hmtx에서 뽑음)
const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
let metrics = null;
function fontData(key) {
  if (!metrics) {
    metrics = {};
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(FONT_DIR, 'metrics.json'), 'utf8'));
      for (const [k, v] of Object.entries(raw)) {
        const adv = new Map();
        let cp = 0;
        v.cps.forEach((d, i) => { cp += d; adv.set(cp, v.adv[i] / 1000); });
        metrics[k] = { file: path.join(FONT_DIR, v.file), adv };
      }
    } catch { /* 글꼴 묶음이 없으면 나눔 글꼴로 */ }
  }
  return metrics[key] || null;
}
/** 이 타이틀에 쓸 글꼴: 고른 글꼴에 모든 글자가 있으면 그것, 아니면 나눔 글꼴 { file, adv, key } */
function fontFor(key, ls) {
  const f = fontData(key);
  if (f && fs.existsSync(f.file) && ls.every((l) => [...l].every((ch) => ch === ' ' || f.adv.has(ch.codePointAt(0))))) return { file: f.file, adv: f.adv, key, stroke: FONTS[key].stroke };
  return { file: require('./watermark').fontFile(), adv: null, key: 'fallback', stroke: STROKE };
}

/** 타이틀 다듬기: 이모지·제어문자·따옴표 빼고, 줄마다 공백 정리, 최대 2줄·24자 */
function clean(t) {
  const lines = String(t ?? '')
    .replace(/\r/g, '')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .replace(/\p{Extended_Pictographic}|️|‍|[\u{1F1E6}-\u{1F1FF}]/gu, '')
    .replace(/^[\s"'“”‘’「」『』]+|[\s"'“”‘’「」『』]+$/g, '')
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, MAX_LINES);
  let left = MAX_LEN;
  const out = [];
  for (const l of lines) {
    if (left <= 0) break;
    const cut = [...l].slice(0, left).join('').trim();
    if (cut) { out.push(cut); left -= [...cut].length; }
  }
  return out.join('\n');
}

/** 화면에 넣을 줄: 직접 줄바꿈했으면 그대로, 아니면 길 때 가운데에 가까운 띄어쓰기에서 나눔 (띄어쓰기가 없으면 글자 수 절반) */
function lines(t) {
  const c = clean(t);
  if (!c) return [];
  if (c.includes('\n')) return c.split('\n');
  const chars = [...c];
  if (chars.length <= SPLIT_AT) return [c];
  const mid = chars.length / 2;
  let best = -1;
  chars.forEach((ch, i) => { if (ch === ' ' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i; });
  const at = best > 0 ? best : Math.ceil(mid);
  return [chars.slice(0, at).join('').trim(), chars.slice(at).join('').trim()].filter(Boolean);
}

/** 글자 폭 (글자 크기 = 1): 글꼴 폭 표가 있으면 그대로, 없으면 어림 (한글·한자 1, 영문 대문자·숫자 0.66, 띄어쓰기 0.33) */
function units(s, adv = null) {
  let u = 0;
  for (const ch of String(s)) {
    const a = adv?.get(ch.codePointAt(0));
    u += a != null ? a : /[ᄀ-ᇿ　-鿿가-힯＀-￯]/.test(ch) ? 1 : ch === ' ' ? 0.33 : /[A-Z0-9]/.test(ch) ? 0.66 : 0.58;
  }
  return Math.max(1, u);
}

/**
 * 크기·위치 (픽셀): 글자 크기, 줄 간격, 윤곽선, 줄마다 가운데 y
 * avoid: 피할 자리 상자 [{ x, y, w, h }] (워터마크 글자 자리). 고른 자리가 겹치면 가운데 → 상단 → 하단 순으로.
 */
function layout(ls, w, h, { pos = 'center', adv = null, stroke: sk = STROKE, px: fixed = 0, avoid = null } = {}) {
  let px = fixed || Math.round(Math.min(h * SIZE_H, w * SIZE_W));
  const widest = Math.max(...ls.map((l) => units(l, adv)));
  const fit = (p) => widest * p + 2 * sk * p; // 윤곽선까지 포함한 가로
  if (fit(px) > w * MAX_WIDTH) px = Math.floor((w * MAX_WIDTH) / (widest + 2 * sk));
  px = Math.max(MIN_FONT, px);
  const lh = Math.round(px * LINE);
  const stroke = Math.max(2, Math.round(px * sk));
  const blockH = lh * ls.length;
  const margin = Math.round(h * 0.04) + stroke;
  const topOf = (p) => Math.min(Math.max(margin, Math.round(h * (POSITIONS[p] || POSITIONS.center).y - blockH / 2)), Math.max(margin, h - margin - blockH));
  const boxOf = (top) => ({ x: Math.round((w - widest * px) / 2) - stroke, y: top, w: Math.round(widest * px) + 2 * stroke, h: blockH });
  let use = Object.hasOwn(POSITIONS, pos) ? pos : 'center';
  if (Array.isArray(avoid) && avoid.length) {
    const boxes = avoid.filter(Boolean);
    const clear = (b) => !boxes.some((a) => b.x < a.x + a.w + PAD && a.x < b.x + b.w + PAD && b.y < a.y + a.h + PAD && a.y < b.y + b.h + PAD);
    use = [use, 'center', 'top', 'bottom'].filter((p, i, all) => all.indexOf(p) === i).find((p) => clear(boxOf(topOf(p)))) || use;
  }
  const top = topOf(use);
  return { px, lh, stroke, pos: use, top, box: boxOf(top), glow: { spread: Math.max(2, Math.round(px * GLOW.spread)), blur: Math.max(1.5, +(px * GLOW.blur).toFixed(1)), dy: Math.max(1, Math.round(px * GLOW.dy)) }, centers: ls.map((_, i) => top + i * lh + Math.round(lh / 2)) };
}

const SAFE_PATH = /^[\w./-]+$/;
const hex = (c) => `0x${String(c).replace('#', '')}`;

/**
 * 타이틀 그리기 준비 (영상·미리보기 그림 공통): 글꼴·크기·위치를 정하고 drawtext 필터 두 묶음을 만든다.
 * glow: 윤곽선보다 넓게 그린 검은 판(흐리게 해서 바깥 번짐으로) · main: 글자 + 두꺼운 윤곽선
 * dir: 줄마다 글자 파일·글꼴 사본을 둘 임시 폴더
 */
function drawPlan(ls, st, w, h, dir, on = '', px = 0, { secs = SECONDS, avoid = null } = {}) {
  const sty = style(st);
  const font = fontFor(sty.font, ls);
  if (!font.file) throw new AppError('ENCODE_FAILED', { message: '타이틀 글꼴을 찾지 못했어요.', detail: 'Korean font missing' });
  const lay = layout(ls, w, h, { pos: sty.pos, adv: font.adv, stroke: font.stroke, px, avoid });
  const col = COLORS[sty.color];
  let fontPath = font.file;
  if (!SAFE_PATH.test(fontPath)) { fontPath = path.join(dir, `font${path.extname(font.file)}`); fs.copyFileSync(font.file, fontPath); }
  const glow = [];
  const main = [];
  ls.forEach((l, i) => {
    const f = path.join(dir, `t${i}.txt`);
    fs.writeFileSync(f, l);
    const base = `drawtext=fontfile=${fontPath}:textfile=${f}:expansion=none:fontsize=${lay.px}:x=(w-tw)/2`;
    const y = `${lay.centers[i]}-th/2`;
    glow.push(`${base}:fontcolor=black@${GLOW.alpha}:borderw=${lay.stroke + lay.glow.spread}:bordercolor=black@${GLOW.alpha}:y=${y}+${lay.glow.dy}`);
    main.push(`${base}:fontcolor=${hex(col.fill)}:borderw=${lay.stroke}:bordercolor=${hex(col.line)}:y=${y}${on ? `:${on}` : ''}`);
  });
  // 투명한 판에 번짐을 그려 흐리게 (영상에는 이 판을 겹치고, 미리보기 그림은 이 판 위에 글자까지 그림)
  const glowSrc = `color=c=black@0:s=${w}x${h}:r=10:d=${secs},format=yuva444p,${glow.join(',')},gblur=sigma=${lay.glow.blur}`;
  return { sty, font, lay, glowSrc, main };
}

/**
 * 타이틀을 넣은 새 영상 파일을 만든다 (소리 트랙은 그대로). 타이틀이 없으면 null.
 * st: { pos, color, font } (모르는 값은 기본)
 * hold: true = 영상 내내 (공통 영상) · false = 시작 1초만 (예전 인스타그램 릴스)
 * avoid: 피할 자리 상자 [{ x, y, w, h }] (워터마크 글자 자리)
 * 반환: { text, lines, font_px, seconds, hold, pos_used, style, font }
 */
async function apply(input, output, title, st = null, { width, height, hold = false, avoid = null } = {}) {
  const ls = lines(title);
  if (!ls.length) return null;
  const info = await ffmpeg.probe(input);
  const w = width || info.width; const h = height || info.height;
  // 무음 소리 트랙 표시를 그대로 (원래 소리가 있는 영상은 소리를 유지한 채 타이틀만 얹음)
  const tag = info.silent_audio ? ['-metadata:s:a:0', `handler_name=${ffmpeg.SILENT_TAG}`, '-metadata:s:a:0', `title=${ffmpeg.SILENT_TAG}`] : [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-title-'));
  try {
    // 영상 내내: 글자 그림자 판도 영상 끝까지 (조금 넉넉히) · 첫 1초: 1초만
    const secs = hold ? Math.max(SECONDS, Math.round(((Number(info.duration) || 0) + 0.5) * 10) / 10) : SECONDS;
    const on = hold ? '' : `enable='lt(t,${SECONDS})'`;
    const plan = drawPlan(ls, st, w, h, dir, on, 0, { secs, avoid });
    const overlay = `overlay=0:0:eof_action=pass${on ? `:${on}` : ''}`;
    const graph = `${plan.glowSrc}[g];[0:v]setpts=PTS-STARTPTS[b];[b][g]${overlay},${plan.main.join(',')},format=yuv420p[v]`;
    // 메모리 512MB 서버(CPU 16코어 노출): 스레드·필터 스레드를 1로, x264 도 짧은 미리보기로 묶는다 (ffmpeg.silentAudio·linkimport 와 같은 기준)
    await ffmpeg.ff(['-threads', '1', '-i', input, '-filter_threads', '1', '-filter_complex_threads', '1', '-filter_complex', graph, '-map', '[v]', '-map', '0:a?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads', '1', '-x264-params', 'rc-lookahead=5:mbtree=0:sync-lookahead=0', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', ...tag, '-movflags', '+faststart', output], { timeoutMs: 300000 });
    return { text: ls.join('\n'), lines: ls, font_px: plan.lay.px, seconds: hold ? null : SECONDS, hold: !!hold, pos_used: plan.lay.pos, style: plan.sty, font: plan.font.key };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 미리보기용: 영상과 똑같이 그린 타이틀만 있는 투명 PNG (영상 크기 비율 그대로, 가로 최대 540px).
 * 휴대폰 브라우저의 강제 다크 모드가 글자 색·윤곽선(CSS)을 바꿔 버려도 그림은 그대로 보여서 미리보기는 이걸 겹쳐 쓴다.
 * 같은 문구·스타일·크기는 메모리에 담아 둔다.
 */
const PNG_CACHE = new Map();
const PNG_MAX = 80;
function previewSize(width, height) {
  let w = Math.round(Number(width) || 0); let h = Math.round(Number(height) || 0);
  if (!(w > 0 && h > 0) || w / h > 3 || h / w > 3) { w = 9; h = 16; }
  const k = 540 / w; // 가로 540px 기준
  w = 540; h = Math.round(h * k);
  if (h > 1280) { w = Math.round((w * 1280) / h); h = 1280; }
  return { w: w + (w % 2), h: h + (h % 2) };
}
async function renderPng(title, st, { width, height, swatch = false } = {}) {
  const ls = swatch ? ['가'] : lines(title);
  if (!ls.length) return null;
  // swatch: 색 고르는 칸의 견본 (128×128 가운데에 큰 "가")
  const { w, h } = swatch ? { w: 128, h: 128 } : previewSize(width, height);
  const sty = swatch ? { ...style(st), pos: 'center' } : st;
  const key = `${ls.join('\n')}\u0000${styleKey(sty)}\u0000${w}x${h}`;
  if (PNG_CACHE.has(key)) { const v = PNG_CACHE.get(key); PNG_CACHE.delete(key); PNG_CACHE.set(key, v); return v; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-title-png-'));
  try {
    const plan = drawPlan(ls, sty, w, h, dir, '', swatch ? 78 : 0);
    const png = await ffmpeg.ff(['-f', 'lavfi', '-i', `${plan.glowSrc},${plan.main.join(',')},format=rgba`, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'], { binary: true, timeoutMs: 20000 });
    PNG_CACHE.set(key, png);
    while (PNG_CACHE.size > PNG_MAX) PNG_CACHE.delete(PNG_CACHE.keys().next().value);
    return png;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 상품명에서 짧은 타이틀 (괄호·대괄호·수량 표기 빼고 24자 안에서 단어 단위로) */
function fromName(name) {
  const words = String(name || '').replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】/g, ' ').replace(/[,/|+·]/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
  let out = '';
  for (const wd of words) {
    const next = out ? `${out} ${wd}` : wd;
    if ([...next].length > 20) break;
    out = next;
  }
  return clean(out || [...String(name || '')].slice(0, 20).join(''));
}

/** 인스타그램 본문의 첫 줄(후킹)이 짧으면 그대로 타이틀로 (광고 표시·AI 표시 줄은 건너뜀) */
function fromCaption(caption, skip = []) {
  const first = String(caption || '').split('\n').map((l) => l.trim()).find((l) => l && !skip.some((s) => s && l.includes(s.slice(0, 12))));
  const c = clean(first || '');
  return c && [...c.replace(/\n/g, '')].length <= MAX_LEN && c === clean(first) && [...String(first).replace(/\p{Extended_Pictographic}|️/gu, '').trim()].length <= MAX_LEN ? c : '';
}

module.exports = { SECONDS, MAX_LEN, MAX_LINES, STYLES, DEFAULT_STYLE, style, styleKey, fontFor, clean, lines, layout, units, apply, renderPng, previewSize, fromName, fromCaption };
