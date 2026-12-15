'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const ffmpeg = require('./ffmpeg');
const { AppError } = require('../errors');

/**
 * 인스타그램 릴스 첫 1초 타이틀 (사용자 요청 2026-12-15)
 * - 인스타그램에 올리는 영상에만, 시작부터 약 1초 동안 화면 정중앙에 크게 넣는다. Threads·페이스북 영상은 그대로.
 * - 흰 굵은 글자 + 검은 테두리·그림자 + 뒤에 옅은 검은 띠 → 밝은 화면·복잡한 화면에서도 잘 보이게.
 * - 최대 2줄, 24자. 이모지는 글꼴에 없어 뺀다 (네모로 나옴).
 * 타이틀 문구: 예약의 video_title (NULL = 자동: 인스타그램 본문을 쓸 때 AI가 지은 타이틀 → 본문 첫 줄(짧을 때) → 상품명, '' = 넣지 않음)
 */
const SECONDS = 1.0;
const MAX_LEN = 24;
const MAX_LINES = 2;
const SPLIT_AT = 10;        // 한 줄이 이보다 길면 띄어쓰기에서 두 줄로
const MAX_WIDTH = 0.84;     // 가장 긴 줄의 가로 = 영상 가로의 84% 이하
const SIZE_H = 0.068;       // 글자 크기 = 영상 높이 × 6.8% (1080×1920 기준 약 130px, 가로에 맞춰 줄어듦)
const SIZE_W = 0.12;        // 가로가 좁은 영상에서도 너무 크지 않게
const MIN_FONT = 24;
const LINE = 1.3;           // 줄 간격
const BAND = 'black@0.38';  // 글자 뒤 띠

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

/** 글자 폭 어림 (한글·한자 1, 영문·숫자 0.6, 띄어쓰기 0.33) */
function units(s) {
  let u = 0;
  for (const ch of String(s)) u += /[ᄀ-ᇿ　-鿿가-힯＀-￯]/.test(ch) ? 1 : ch === ' ' ? 0.33 : /[A-Z0-9]/.test(ch) ? 0.66 : 0.58;
  return Math.max(1, u);
}

/** 크기·위치 (픽셀): 줄마다 가운데 y, 띠 영역 */
function layout(ls, w, h) {
  let px = Math.round(Math.min(h * SIZE_H, w * SIZE_W));
  const widest = Math.max(...ls.map(units));
  if (widest * px > w * MAX_WIDTH) px = Math.floor((w * MAX_WIDTH) / widest);
  px = Math.max(MIN_FONT, px);
  const lh = Math.round(px * LINE);
  const blockH = lh * ls.length;
  const top = Math.round((h - blockH) / 2);
  const pad = Math.round(px * 0.5);
  return { px, lh, centers: ls.map((_, i) => top + i * lh + Math.round(lh / 2)), band: { y: Math.max(0, top - pad), h: Math.min(h, blockH + pad * 2) } };
}

const SAFE_PATH = /^[\w./-]+$/;
/**
 * 타이틀을 넣은 새 영상 파일을 만든다 (소리 트랙은 그대로). 타이틀이 없으면 null.
 * 반환: { text, lines, font_px, seconds }
 */
async function apply(input, output, title, { width, height } = {}) {
  const ls = lines(title);
  if (!ls.length) return null;
  const font = require('./watermark').fontFile();
  if (!font) throw new AppError('ENCODE_FAILED', { message: '타이틀 글꼴을 찾지 못했어요.', detail: 'Korean font missing' });
  const info = await ffmpeg.probe(input);
  const w = width || info.width; const h = height || info.height;
  const lay = layout(ls, w, h);
  // 무음 소리 트랙 표시를 그대로 (없으면 저장할 때 다시 무음 변환을 하게 됨)
  const tag = info.silent_audio ? ['-metadata:s:a:0', `handler_name=${ffmpeg.SILENT_TAG}`, '-metadata:s:a:0', `title=${ffmpeg.SILENT_TAG}`] : [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-title-'));
  try {
    let fontPath = font;
    if (!SAFE_PATH.test(fontPath)) { fontPath = path.join(dir, `font${path.extname(font)}`); fs.copyFileSync(font, fontPath); }
    const on = `enable='lt(t,${SECONDS})'`;
    const border = Math.max(2, Math.round(lay.px / 11));
    const shadow = Math.max(2, Math.round(lay.px / 16));
    const filters = [`drawbox=x=0:y=${lay.band.y}:w=iw:h=${lay.band.h}:color=${BAND}:t=fill:${on}`];
    ls.forEach((l, i) => {
      const f = path.join(dir, `t${i}.txt`);
      fs.writeFileSync(f, l);
      filters.push(`drawtext=fontfile=${fontPath}:textfile=${f}:expansion=none:fontsize=${lay.px}:fontcolor=white:borderw=${border}:bordercolor=black@0.9:shadowcolor=black@0.55:shadowx=0:shadowy=${shadow}:x=(w-tw)/2:y=${lay.centers[i]}-th/2:${on}`);
    });
    await ffmpeg.ff(['-i', input, '-vf', filters.join(','), '-map', '0:v:0', '-map', '0:a?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', ...tag, '-movflags', '+faststart', output], { timeoutMs: 300000 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { text: ls.join('\n'), lines: ls, font_px: lay.px, seconds: SECONDS };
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

module.exports = { SECONDS, MAX_LEN, MAX_LINES, clean, lines, layout, units, apply, fromName, fromCaption };
