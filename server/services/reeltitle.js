'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const ffmpeg = require('./ffmpeg');
const { AppError } = require('../errors');

/**
 * 영상 타이틀 (사용자 요청 2026-12-15) — Threads·인스타그램·페이스북에 올리는 영상에 똑같이, 영상 내내 크게 넣는다.
 * - 뒤에 띠 없이, 굵은 글자 + 두꺼운 윤곽선 + 옅은 그림자 → 밝은 화면·복잡한 화면에서도 잘 보이게.
 * - 위치(상단·중앙·하단), 색(글자·윤곽선 6가지), 글꼴(둥근체·굵은체)을 고를 수 있다.
 *   글꼴: 주아체·블랙한산스 (SIL Open Font License, server/assets/fonts). 글꼴에 없는 글자가 있으면 그 타이틀만 나눔 글꼴로.
 * - 최대 2줄, 24자. 글 끝에 타이틀에 어울리는 이모지 하나 (Noto Emoji 그림, SIL OFL — server/assets/emoji):
 *   타이틀 끝에 쓴 이모지(고를 수 있는 것)를 쓰고, 없으면 문구·상품에 맞춰 자동으로 고른다 (스타일 emoji: 'off' = 넣지 않음).
 *   글 가운데의 이모지는 뺀다 (글꼴에 없어 네모로 나옴).
 * - 배경음악(bgm)을 주면 원래 소리 대신 그 음악을 영상 길이에 맞춰 넣는다 (bgm.js).
 * 타이틀 문구·스타일은 crosspost.videoSpec (예약 단위, 세 플랫폼 공통)
 */
const SECONDS = null; // 영상 내내 (예전: 첫 1초)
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
const EMOJI_MODES = { auto: { label: '끝에 이모지' }, off: { label: '이모지 없이' } };
const DEFAULT_STYLE = { pos: 'center', color: 'white', font: 'round', emoji: 'auto' };

// ── 끝 이모지 (Noto Emoji 그림 128px, 파일 이름 = 코드포인트 16진수, FE0F 뺌) ──
const EMOJI_DIR = path.join(__dirname, '..', 'assets', 'emoji');
// 고를 수 있는 이모지 (화면 고르기 순서). 그림 파일이 모두 있어야 함 (테스트에서 확인)
const EMOJIS = ['😳', '😮', '😲', '🤯', '😍', '🥹', '😂', '🤣', '😱', '🤔', '😎', '🥰', '😆', '🙄', '😭', '🫢', '🤭', '👀', '👍', '👏', '🙌', '👆', '👇', '✋', '🙅',
  '✨', '🔥', '💡', '❗', '⁉️', '‼️', '❓', '💯', '⭐', '💥', '🚨', '🚫', '⚠️', '✅', '💖', '❤️', '🎉', '🎁', '🏆',
  '🛋️', '🛏️', '🏠', '🧹', '🧺', '🧽', '🧼', '🍳', '🍽️', '🔌', '📦', '🪴', '🛁', '🚿', '🧸', '🐶', '🐱', '💄', '👗', '👟', '🏕️', '⛺', '🚗', '📱', '💻', '🎮',
  '🌙', '☀️', '❄️', '💧', '🧊', '🍼', '👶', '🪑', '🚪', '🧴', '💤', '🎀', '🛒', '💸', '⏰', '🧠', '💪', '🌿'];
const emojiKey = (e) => [...String(e || '')].map((c) => c.codePointAt(0)).filter((cp) => cp !== 0xfe0f && !(cp >= 0x1f3fb && cp <= 0x1f3ff)).map((cp) => cp.toString(16)).join('_');
const EMOJI_BY_KEY = new Map(EMOJIS.map((e) => [emojiKey(e), e]));
/** 고를 수 있는 이모지면 그 모양(표시용 FE0F 포함), 아니면 '' */
const emojiOf = (e) => EMOJI_BY_KEY.get(emojiKey(e)) || '';
const emojiFile = (e) => { const k = emojiKey(emojiOf(e)); return k ? path.join(EMOJI_DIR, `${k}.png`) : null; };
// 글 끝의 이모지 한 덩어리 (변형 선택자·피부색·ZWJ 이어 붙임 포함)
const TAIL_EMOJI = /(?:\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}]|️|‍\p{Extended_Pictographic})*)\s*$/u;
const ANY_EMOJI = /\p{Extended_Pictographic}|️|‍|[\u{1F3FB}-\u{1F3FF}]|[\u{1F1E6}-\u{1F1FF}]/gu;

/**
 * 타이틀에 어울리는 이모지 자동 고르기 (AI 없이 규칙): 문구의 후킹 결(놀람·경고·발견·정답…) → 문구의 상품 종류 → 물음표 → 상품명의 종류 → ✨
 * hint: 상품명 등 (문구에 종류가 안 드러날 때)
 */
const EMOJI_RULES = [
  [/착각|몰랐|모르고|반전|알고 보니|이게\s*(된|되|돼)|진짜|실화|말이\s*돼/, '😳'],
  [/사지\s*마|하지\s*마|쓰지\s*마|금지|마세요|절대/, '🚫'],
  [/변신|순간|한\s*번에|1초|뚝딱|싹|사라/, '🤯'],
  [/왜\s*아무도|알려|발견|찾았|숨은|아는\s*사람/, '👀'],
  [/만든\s*사람|천재|누가\s*만든|상\s*줘/, '👏'],
  [/정답|이거면|끝|해결|종결/, '👍'],
  [/갈아타|바꿨|버렸|졸업/, '🙌'],
  [/아직도|여태|아직\s*안/, '🙄'],
  [/불편|귀찮|짜증|고생|힘들|지겹|스트레스/, '😭'],
];
const EMOJI_KINDS = [
  [/소파|쇼파/, '🛋️'], [/침대|매트리스|베개|이불|토퍼|수면/, '🛏️'], [/프라이팬|냄비|주방|요리|조리|에어프라이|도마|칼|식기|그릇/, '🍳'],
  [/청소|먼지|걸레|청소기|밀대|물걸레/, '🧹'], [/빨래|세탁|건조대|옷걸이/, '🧺'], [/욕실|화장실|샤워|욕조|변기/, '🛁'], [/수납|정리함|선반|보관/, '📦'],
  [/충전|멀티탭|콘센트|케이블|전기/, '🔌'], [/장난감|인형|블록|키즈|유아|어린이/, '🧸'], [/아기|육아|신생아|젖병/, '👶'], [/강아지|반려견|댕댕|애견/, '🐶'],
  [/고양이|냥이|냥냥|집사/, '🐱'], [/화장품|메이크업|립스틱|립밤|틴트|쿠션팩트|파운데이션/, '💄'], [/캠핑|텐트|차박/, '⛺'], [/차량|자동차|운전|세차/, '🚗'],
  [/조명|램프|무드등|전구|LED/i, '💡'], [/식물|화분|가드닝/, '🪴'], [/옷|원피스|티셔츠|바지|코트/, '👗'], [/신발|운동화|슬리퍼/, '👟'],
  [/휴대폰|폰|스마트폰|아이폰|갤럭시/, '📱'], [/노트북|키보드|마우스|모니터/, '💻'], [/게임/, '🎮'], [/의자|체어/, '🪑'], [/현관|도어|방문|중문|문고리|문틀/, '🚪'],
  [/가습|물병|텀블러/, '💧'], [/얼음|냉감|쿨|선풍기/, '🧊'], [/운동|헬스|홈트|덤벨/, '💪'], [/선물/, '🎁'], [/집안|집콕|자취|원룸|인테리어|우리\s?집/, '🏠'],
];
function pickEmoji(text, hint = '') {
  const t = String(text || '');
  for (const [re, e] of EMOJI_RULES) if (re.test(t)) return e;
  for (const [re, e] of EMOJI_KINDS) if (re.test(t)) return e;
  if (/\?/.test(t)) return '🤔';
  for (const [re, e] of EMOJI_KINDS) if (re.test(String(hint || ''))) return e;
  return '✨';
}

const STYLES = { positions: POSITIONS, colors: COLORS, fonts: FONTS, emoji: EMOJI_MODES, emojis: EMOJIS, default: DEFAULT_STYLE };

/** 스타일 정리 (JSON 문자열·객체, 모르는 값은 기본) */
function style(v, base = DEFAULT_STYLE) {
  let o = v;
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
  o = o && typeof o === 'object' ? o : {};
  const b = { ...DEFAULT_STYLE, ...(base && typeof base === 'object' ? base : {}) };
  const pick = (k, set) => (Object.hasOwn(set, o[k]) ? o[k] : Object.hasOwn(set, b[k]) ? b[k] : DEFAULT_STYLE[k]);
  return { pos: pick('pos', POSITIONS), color: pick('color', COLORS), font: pick('font', FONTS), emoji: pick('emoji', EMOJI_MODES) };
}
const styleKey = (s) => { const x = style(s); return `${x.pos}-${x.color}-${x.font}${x.emoji === 'off' ? '-noemoji' : ''}`; };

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

/** 타이틀을 글과 끝 이모지로 나눔 { text, emoji } — emoji 는 고를 수 있는 것만 (아니면 '') */
function parse(t) {
  let s = String(t ?? '').replace(/\r/g, '').replace(/[\s"'“”‘’「」『』]+$/g, '');
  const m = TAIL_EMOJI.exec(s);
  const emoji = m ? emojiOf(m[0].trim()) : '';
  if (m) s = s.slice(0, m.index);
  return { text: cleanText(s), emoji };
}
/** 글 부분 다듬기: 이모지·제어문자·따옴표 빼고, 줄마다 공백 정리, 최대 2줄·24자 */
function cleanText(t) {
  const ls = String(t ?? '')
    .replace(/\r/g, '')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .replace(ANY_EMOJI, '')
    .replace(/^[\s"'“”‘’「」『』]+|[\s"'“”‘’「」『』]+$/g, '')
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, MAX_LINES);
  let left = MAX_LEN;
  const out = [];
  for (const l of ls) {
    if (left <= 0) break;
    const cut = [...l].slice(0, left).join('').trim();
    if (cut) { out.push(cut); left -= [...cut].length; }
  }
  return out.join('\n');
}
/** 타이틀 다듬기: 글(최대 2줄·24자) + 끝 이모지 하나(고를 수 있는 것이면 그대로 둠) */
function clean(t) {
  const { text, emoji } = parse(t);
  return text ? (emoji ? `${text} ${emoji}` : text) : '';
}
/** 이모지를 뺀 글만 */
const textOf = (t) => parse(t).text;

/** 화면에 넣을 줄: 직접 줄바꿈했으면 그대로, 아니면 길 때 가운데에 가까운 띄어쓰기에서 나눔 (띄어쓰기가 없으면 글자 수 절반). 끝 이모지는 빼고 */
function lines(t) {
  const c = textOf(t);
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

/**
 * 영상에 넣을 모습 { lines, emoji }: 끝 이모지 = 직접 쓴 것 → 자동(문구·상품에 맞춰) · 스타일 emoji 'off' 면 없음
 * hint: 상품명 (자동 이모지를 고를 때 참고)
 */
function resolve(title, st = null, hint = '') {
  const { text, emoji } = parse(title);
  const ls = lines(text);
  if (!ls.length) return { lines: [], emoji: '', text: '' };
  const e = style(st).emoji === 'off' ? '' : emoji || pickEmoji(text, hint);
  return { lines: ls, emoji: e, text: e ? `${text} ${e}` : text };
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

// 끝 이모지: 크기 = 글자 크기 × 1.0, 글(윤곽선 바깥)과 사이 0.14
const EMOJI_SIZE = 1.0;
const EMOJI_GAP = 0.14;

/** 크기·위치 (픽셀): 글자 크기, 줄 간격, 윤곽선, 줄마다 가운데 y. tail: 마지막 줄 뒤에 붙는 폭(글자 크기 단위, 이모지) */
function layout(ls, w, h, { pos = 'center', adv = null, stroke: sk = STROKE, px: fixed = 0, tail = 0 } = {}) {
  let px = fixed || Math.round(Math.min(h * SIZE_H, w * SIZE_W));
  const widest = Math.max(...ls.map((l, i) => units(l, adv) + (i === ls.length - 1 ? tail : 0)));
  const fit = (p) => widest * p + 2 * sk * p; // 윤곽선까지 포함한 가로
  if (fit(px) > w * MAX_WIDTH) px = Math.floor((w * MAX_WIDTH) / (widest + 2 * sk));
  px = Math.max(MIN_FONT, px);
  const lh = Math.round(px * LINE);
  const stroke = Math.max(2, Math.round(px * sk));
  const blockH = lh * ls.length;
  const y = (POSITIONS[pos] || POSITIONS.center).y;
  const margin = Math.round(h * 0.04) + stroke;
  const top = Math.min(Math.max(margin, Math.round(h * y - blockH / 2)), Math.max(margin, h - margin - blockH));
  return { px, lh, stroke, glow: { spread: Math.max(2, Math.round(px * GLOW.spread)), blur: Math.max(1.5, +(px * GLOW.blur).toFixed(1)), dy: Math.max(1, Math.round(px * GLOW.dy)) }, top, centers: ls.map((_, i) => top + i * lh + Math.round(lh / 2)) };
}

const SAFE_PATH = /^[\w./-]+$/;
const hex = (c) => `0x${String(c).replace('#', '')}`;

/**
 * 타이틀 그리기 준비 (영상·미리보기 그림 공통): 글꼴·크기·위치를 정하고 drawtext 필터 두 묶음을 만든다.
 * glow: 윤곽선보다 넓게 그린 검은 판(흐리게 해서 바깥 번짐으로) · main: 글자 + 두꺼운 윤곽선
 * emoji: 마지막 줄 끝에 붙일 이모지 그림 { file, size, x, y, shadow } (없으면 null)
 * dir: 줄마다 글자 파일·글꼴 사본을 둘 임시 폴더
 */
function drawPlan(ls, st, w, h, dir, px = 0, emoji = '') {
  const sty = style(st);
  const font = fontFor(sty.font, ls);
  if (!font.file) throw new AppError('ENCODE_FAILED', { message: '타이틀 글꼴을 찾지 못했어요.', detail: 'Korean font missing' });
  const eFile = emoji ? emojiFile(emoji) : null;
  const em = eFile && fs.existsSync(eFile) ? eFile : null;
  const gap = EMOJI_GAP + font.stroke; // 윤곽선 바깥에서 띄움
  const tail = em ? EMOJI_SIZE + gap : 0;
  const lay = layout(ls, w, h, { pos: sty.pos, adv: font.adv, stroke: font.stroke, px, tail });
  const col = COLORS[sty.color];
  let fontPath = font.file;
  if (!SAFE_PATH.test(fontPath)) { fontPath = path.join(dir, `font${path.extname(font.file)}`); fs.copyFileSync(font.file, fontPath); }
  const tailPx = em ? Math.round(lay.px * tail) : 0;
  const glow = [];
  const main = [];
  ls.forEach((l, i) => {
    const f = path.join(dir, `t${i}.txt`);
    fs.writeFileSync(f, l);
    const last = i === ls.length - 1;
    // 이모지가 붙는 마지막 줄은 글+이모지 덩어리가 가운데에 오게 왼쪽으로 비킴
    const base = `drawtext=fontfile=${fontPath}:textfile=${f}:expansion=none:fontsize=${lay.px}:x=(w-tw${last && tailPx ? `-${tailPx}` : ''})/2`;
    const y = `${lay.centers[i]}-th/2`;
    glow.push(`${base}:fontcolor=black@${GLOW.alpha}:borderw=${lay.stroke + lay.glow.spread}:bordercolor=black@${GLOW.alpha}:y=${y}+${lay.glow.dy}`);
    main.push(`${base}:fontcolor=${hex(col.fill)}:borderw=${lay.stroke}:bordercolor=${hex(col.line)}:y=${y}`);
  });
  let emo = null;
  if (em) {
    let file = em;
    if (!SAFE_PATH.test(file)) { file = path.join(dir, 'emoji.png'); fs.copyFileSync(em, file); }
    const size = Math.max(16, Math.round(lay.px * EMOJI_SIZE));
    const lastW = units(ls[ls.length - 1], font.adv) * lay.px; // 글꼴 폭 표로 잰 마지막 줄 가로
    const x = Math.round((w + lastW - tailPx) / 2 + lay.px * gap);
    const y = Math.round(lay.centers[ls.length - 1] - size / 2);
    const pad = Math.ceil(lay.glow.blur * 3);
    emo = { file, size, x, y, pad, blur: lay.glow.blur, dy: lay.glow.dy };
  }
  // 투명한 판에 번짐을 그려 흐리게 (영상에는 이 판 한 장을 영상 내내 겹치고, 미리보기 그림은 이 판 위에 글자까지 그림)
  const glowSrc = `color=c=black@0:s=${w}x${h}:r=10:d=0.1,format=yuva444p,${glow.join(',')},gblur=sigma=${lay.glow.blur}`;
  return { sty, font, lay, glowSrc, main, emoji: emo };
}
/** 이모지 그림 겹치기 필터: [in] 에 그림자(옅은 검정 번짐) → 이모지 순으로. inp = 이모지 그림 입력 라벨 */
function emojiFilters(e, inp, base, out, fmt = '') {
  const S = e.size + 2 * e.pad;
  return `${inp}scale=${e.size}:${e.size}:flags=lanczos,format=rgba,split[em][es];`
    + `[es]colorchannelmixer=rr=0:rg=0:rb=0:gr=0:gg=0:gb=0:br=0:bg=0:bb=0:aa=${GLOW.alpha},pad=${S}:${S}:${e.pad}:${e.pad}:color=black@0,gblur=sigma=${e.blur}[esh];`
    + `${base}[esh]overlay=${e.x - e.pad}:${e.y - e.pad + e.dy}:eof_action=repeat${fmt}[e1];[e1][em]overlay=${e.x}:${e.y}:eof_action=repeat${fmt}${out}`;
}

/**
 * 타이틀·배경음악을 넣은 새 영상 파일을 만든다. 넣을 게 없으면 null.
 * title: 타이틀 ('' = 넣지 않음) · st: { pos, color, font, emoji } · hint: 상품명 (자동 이모지)
 * bgm: { file, start } 배경음악 파일 (원래 소리 대신 영상 길이만큼 이어 붙이고 앞뒤를 부드럽게) — 없으면 원래 소리 트랙 그대로
 * 반환: { text, lines, emoji, font_px, style, font, bgm }
 */
async function apply(input, output, title, st = null, { width, height, hint = '', bgm = null } = {}) {
  const r = resolve(title, st, hint);
  if (!r.lines.length && !bgm?.file) return null;
  const info = await ffmpeg.probe(input);
  const w = width || info.width; const h = height || info.height;
  const dur = Math.max(0.5, Number(info.duration) || 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-title-'));
  try {
    const args = ['-i', input];
    const parts = [];
    let v = '[0:v]';
    let plan = null;
    if (r.lines.length) {
      plan = drawPlan(r.lines, st, w, h, dir, 0, r.emoji);
      parts.push(`${plan.glowSrc}[g];[0:v]setpts=PTS-STARTPTS[b];[b][g]overlay=0:0:eof_action=repeat,${plan.main.join(',')}[t0]`);
      v = '[t0]';
      if (plan.emoji) {
        args.push('-i', plan.emoji.file);
        parts.push(emojiFilters(plan.emoji, '[1:v]', v, '[t1]'));
        v = '[t1]';
      }
    }
    parts.push(`${v}format=yuv420p[v]`);
    let audio = ['-map', '0:a?'];
    let tag = [];
    if (bgm?.file) {
      const ai = plan?.emoji ? 2 : 1;
      args.push('-stream_loop', '-1', '-i', bgm.file);
      const s0 = Math.max(0, Number(bgm.start) || 0);
      const fadeOut = Math.min(1.2, dur / 4);
      parts.push(`[${ai}:a]atrim=start=${s0.toFixed(2)},asetpts=PTS-STARTPTS,atrim=0:${dur.toFixed(2)},afade=t=in:st=0:d=${Math.min(0.4, dur / 6).toFixed(2)},afade=t=out:st=${(dur - fadeOut).toFixed(2)}:d=${fadeOut.toFixed(2)},loudnorm=I=-16:TP=-1.5:LRA=11,aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a]`);
      audio = ['-map', '[a]', '-t', dur.toFixed(2)];
    } else if (info.silent_audio) {
      // 무음 소리 트랙 표시를 그대로 (없으면 저장할 때 다시 무음 변환을 하게 됨)
      tag = ['-metadata:s:a:0', `handler_name=${ffmpeg.SILENT_TAG}`, '-metadata:s:a:0', `title=${ffmpeg.SILENT_TAG}`];
    }
    await ffmpeg.ff([...args, '-filter_complex', parts.join(';'), '-map', '[v]', ...audio,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', bgm?.file ? '128k' : '96k', ...tag, '-movflags', '+faststart', output], { timeoutMs: 300000 });
    return { text: r.text, lines: r.lines, emoji: r.emoji, font_px: plan?.lay.px || null, style: style(st), font: plan?.font.key || null, bgm: !!bgm?.file };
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
async function renderPng(title, st, { width, height, swatch = false, hint = '' } = {}) {
  const r = swatch ? { lines: ['가'], emoji: '' } : resolve(title, st, hint);
  const ls = r.lines;
  if (!ls.length) return null;
  // swatch: 색 고르는 칸의 견본 (128×128 가운데에 큰 "가")
  const { w, h } = swatch ? { w: 128, h: 128 } : previewSize(width, height);
  const sty = swatch ? { ...style(st), pos: 'center' } : st;
  const key = `${ls.join('\n')}\u0000${r.emoji}\u0000${styleKey(sty)}\u0000${w}x${h}`;
  if (PNG_CACHE.has(key)) { const v = PNG_CACHE.get(key); PNG_CACHE.delete(key); PNG_CACHE.set(key, v); return v; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-title-png-'));
  try {
    const plan = drawPlan(ls, sty, w, h, dir, swatch ? 78 : 0, r.emoji);
    const txt = `${plan.glowSrc},${plan.main.join(',')},format=rgba`;
    const args = plan.emoji
      ? ['-f', 'lavfi', '-i', txt, '-i', plan.emoji.file, '-filter_complex', emojiFilters(plan.emoji, '[1:v]', '[0:v]', ',format=rgba[v]', ':format=rgb'), '-map', '[v]']
      : ['-f', 'lavfi', '-i', txt];
    const png = await ffmpeg.ff([...args, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'], { binary: true, timeoutMs: 20000 });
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
  return c && [...String(first).replace(ANY_EMOJI, '').trim()].length <= MAX_LEN ? c : '';
}

module.exports = { SECONDS, MAX_LEN, MAX_LINES, STYLES, DEFAULT_STYLE, EMOJIS, emojiOf, emojiFile, pickEmoji, parse, textOf, resolve, style, styleKey, fontFor, clean, lines, layout, units, apply, renderPng, previewSize, fromName, fromCaption };
