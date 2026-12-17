// 영상 타이틀 스타일 (위치·색·글꼴·끝 이모지) — 서버 server/services/reeltitle.js 의 STYLES·EMOJIS 와 같게 유지
// 타이틀은 영상 처음부터 끝까지, Threads·인스타그램·페이스북 세 곳에 같은 영상으로 올라가요.
import { esc } from './core.js';

export const POSITIONS = [
  { key: 'top', label: '상단', y: 0.25 },
  { key: 'center', label: '중앙', y: 0.5 },
  { key: 'bottom', label: '하단', y: 0.72 },
];
// 어떤 배경에서도 뚜렷한 비비드 색 (사용자 지정 6가지)
export const COLORS = [
  { key: 'white', label: '흰색 글씨 · 검정 윤곽선', fill: '#FFFFFF', line: '#000000' },
  { key: 'black', label: '검정 글씨 · 흰색 윤곽선', fill: '#000000', line: '#FFFFFF' },
  { key: 'blue', label: '흰색 글씨 · 파란색 윤곽선', fill: '#FFFFFF', line: '#0050FF' },
  { key: 'yellow', label: '검정 글씨 · 노란색 윤곽선', fill: '#000000', line: '#FFE600' },
  { key: 'red', label: '흰색 글씨 · 빨간색 윤곽선', fill: '#FFFFFF', line: '#FF1E1E' },
  { key: 'sky', label: '검정 글씨 · 하늘색 윤곽선', fill: '#000000', line: '#00BFFF' },
];
export const FONTS = [
  { key: 'round', label: '둥근체', family: "'TA Jua'", stroke: 0.11 },
  { key: 'bold', label: '굵은체', family: "'TA BlackHanSans'", stroke: 0.08 },
];
export const EMOJI_MODES = [
  { key: 'auto', label: '자동' },
  { key: 'off', label: '없음' },
];
export const DEFAULT_STYLE = { pos: 'center', color: 'white', font: 'round', emoji: 'auto' };
/** 타이틀 끝에 넣을 수 있는 이모지 (서버에 그림이 있는 것만 — Noto Emoji, SIL OFL 1.1) */
export const EMOJIS = ["😳","😮","😲","🤯","😍","🥹","😂","🤣","😱","🤔","😎","🥰","😆","🙄","😭","🫢","🤭","👀","👍","👏","🙌","👆","👇","✋","🙅","✨","🔥","💡","❗","⁉️","‼️","❓","💯","⭐","💥","🚨","🚫","⚠️","✅","💖","❤️","🎉","🎁","🏆","🛋️","🛏️","🏠","🧹","🧺","🧽","🧼","🍳","🍽️","🔌","📦","🪴","🛁","🚿","🧸","🐶","🐱","💄","👗","👟","🏕️","⛺","🚗","📱","💻","🎮","🌙","☀️","❄️","💧","🧊","🍼","👶","🪑","🚪","🧴","💤","🎀","🛒","💸","⏰","🧠","💪","🌿"];
const TAIL = /(?:\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}]|\uFE0F|\u200D\p{Extended_Pictographic})*)\s*$/u;
const keyOf = (e) => String(e || '').replace(/\uFE0F/g, '');
/** 타이틀 끝 이모지 (넣을 수 있는 것만, 없으면 '') */
export function tailEmoji(text) {
  const m = TAIL.exec(String(text || '').trim());
  if (!m) return '';
  const k = keyOf(m[0].trim());
  return EMOJIS.find((e) => keyOf(e) === k) || '';
}
/** 타이틀 끝 이모지 바꾸기 (e = '' 이면 빼기) */
export function setTailEmoji(text, e) {
  let s = String(text || '').replace(/\s+$/, '');
  for (let i = 0; i < 3; i++) { const m = TAIL.exec(s); if (!m) break; s = s.slice(0, m.index).replace(/\s+$/, ''); }
  return e ? `${s} ${e}` : s;
}

const has = (list, k) => list.some((x) => x.key === k);
/** 모르는 값은 base → 기본 */
export function normStyle(v, base = DEFAULT_STYLE) {
  const o = v && typeof v === 'object' ? v : {};
  const b = { ...DEFAULT_STYLE, ...(base && typeof base === 'object' ? base : {}) };
  const pick = (k, list) => (has(list, o[k]) ? o[k] : has(list, b[k]) ? b[k] : DEFAULT_STYLE[k]);
  return { pos: pick('pos', POSITIONS), color: pick('color', COLORS), font: pick('font', FONTS), emoji: pick('emoji', EMOJI_MODES) };
}
export const colorOf = (k) => COLORS.find((c) => c.key === k) || COLORS[0];
export const fontOf = (k) => FONTS.find((f) => f.key === k) || FONTS[0];
export const posOf = (k) => POSITIONS.find((p) => p.key === k) || POSITIONS[1];
export const styleLabel = (s) => { const x = normStyle(s); return `${posOf(x.pos).label} · ${colorOf(x.color).label} · ${fontOf(x.font).label}${x.emoji === 'off' ? ' · 이모지 없음' : ''}`; };

/**
 * 또렷한 두꺼운 윤곽선 (24방향 그림자 고리) + 윤곽선 바깥의 어두운 번짐 — 영상(서버 drawtext borderw + 흐린 번짐 판)과 같게
 * glow: false 면 번짐 없이 (작은 색 견본)
 */
export function outlineCss(line, r = 0.11, { glow = true } = {}) {
  const ring = (rad, color, n, blur = 0, dy = 0) => Array.from({ length: n }, (_, i) => {
    const a = (i * 2 * Math.PI) / n;
    return `${(Math.cos(a) * rad).toFixed(3)}em ${(Math.sin(a) * rad + dy).toFixed(3)}em ${blur}em ${color}`;
  });
  return [...ring(r, line, 24), ...ring(r / 2, line, 12), ...(glow ? ring(r + 0.06, 'rgba(0,0,0,.6)', 12, 0.14, 0.03) : [])].join(',');
}

/**
 * 서버가 영상과 똑같이 그린 타이틀 그림 주소 (투명 PNG).
 * 휴대폰 브라우저의 강제 다크 모드(삼성 인터넷 등)는 글자 색·윤곽선 효과(CSS)를 바꿔 버리지만 그림은 그대로 둬서, 미리보기는 이 그림을 겹쳐 쓴다.
 */
export function titleImgUrl(text, s, { w = 9, h = 16, swatch = false, hint = '' } = {}) {
  const x = normStyle(s);
  const q = new URLSearchParams(swatch ? { swatch: '1', color: x.color, font: x.font }
    : { t: text, pos: x.pos, color: x.color, font: x.font, emoji: x.emoji, w: String(w || 9), h: String(h || 16), ...(hint && !tailEmoji(text) && x.emoji !== 'off' ? { hint: String(hint).slice(0, 120) } : {}) });
  return `/api/reel-title.png?${q}`;
}
/** 그림이 뜨면 같은 자리의 CSS 글자(대신 보여 주던 것)를 감춤 */
export const IMG_READY = "this.parentNode.classList.add('img-ok')";

/**
 * 고르는 칸: 위치 3 · 색 6 · 글꼴 2 · 끝 이모지 (data-rs="pos|color|font|emoji", data-v="값")
 * emoji: { text, open } 을 주면 끝 이모지 줄도 (자동 · 없음 · 직접 고르기 — 고른 이모지는 타이틀 끝에 들어감, data-emo)
 */
export function styleControls(s, { emoji = null } = {}) {
  const x = normStyle(s);
  const chip = (k, v, on, inner, title = '') => `<button type="button" class="rs-chip ${on ? 'on' : ''}" data-rs="${k}" data-v="${v}" aria-pressed="${on}" ${title ? `title="${esc(title)}" aria-label="${esc(title)}"` : ''}>${inner}</button>`;
  return `<div class="rs-box">
    <div class="rs-row"><span class="rs-k">위치</span>${POSITIONS.map((p) => chip('pos', p.key, x.pos === p.key, `<i class="rs-pos rs-pos-${p.key}"></i>${esc(p.label)}`)).join('')}</div>
    <div class="rs-row"><span class="rs-k">색</span>${COLORS.map((c) => chip('color', c.key, x.color === c.key, `<span class="rs-swb"><span class="rs-sw" style="color:${c.fill};text-shadow:${outlineCss(c.line, 0.1, { glow: false })}">가</span><img class="rs-swi" src="${esc(titleImgUrl('', { color: c.key, font: x.font }, { swatch: true }))}" alt="" onload="${IMG_READY}" onerror="this.remove()"></span>`, c.label)).join('')}<span class="hint rs-name">${esc(colorOf(x.color).label)}</span></div>
    <div class="rs-row"><span class="rs-k">글꼴</span>${FONTS.map((f) => chip('font', f.key, x.font === f.key, `<span class="rs-font" style="font-family:${f.family},sans-serif">${esc(f.label)}</span>`)).join('')}</div>
    ${emoji ? emojiRow(x, emoji) : ''}
  </div>`;
}
function emojiRow(x, { text = '', open = false } = {}) {
  const typed = tailEmoji(text);
  const on = (k) => (k === 'off' ? x.emoji === 'off' : x.emoji !== 'off' && !typed);
  const chip = (k, label) => `<button type="button" class="rs-chip ${on(k) ? 'on' : ''}" data-rs="emoji" data-v="${k}" aria-pressed="${on(k)}">${esc(label)}</button>`;
  return `<div class="rs-row"><span class="rs-k">이모지</span>${chip('auto', '자동')}${chip('off', '없음')}<button type="button" class="rs-chip ${typed && x.emoji !== 'off' ? 'on' : ''}" data-emo-open aria-expanded="${open}">${typed && x.emoji !== 'off' ? `${esc(typed)} 고름` : '직접 고르기'} ${open ? '▴' : '▾'}</button>
    <span class="hint rs-name">${x.emoji === 'off' ? '타이틀 끝에 이모지를 넣지 않아요' : typed ? '고른 이모지를 타이틀 끝에 넣어요' : '타이틀에 어울리는 이모지를 끝에 하나 넣어요'}</span></div>
    ${open ? `<div class="rs-emojis">${EMOJIS.map((e) => `<button type="button" class="rs-emo ${typed === e ? 'on' : ''}" data-emo="${esc(e)}" aria-label="${esc(e)}">${esc(e)}</button>`).join('')}</div>` : ''}`;
}
/**
 * 고르면 onPick(새 스타일). 끝 이모지 줄이 있으면 onEmoji({ emoji: '😳' | '' , open }) —
 * 자동·없음을 누르면 타이틀에 넣어 둔 이모지는 뺀다(emoji: ''), 직접 고르면 그 이모지를 타이틀 끝에.
 */
export function bindStyleControls(root, cur, onPick, onEmoji = null) {
  root.querySelectorAll('[data-rs]').forEach((b) => {
    b.onclick = () => {
      const next = normStyle({ ...normStyle(cur()), [b.dataset.rs]: b.dataset.v });
      if (b.dataset.rs === 'emoji' && onEmoji) onEmoji({ emoji: '', style: next });
      else onPick(next);
    };
  });
  if (!onEmoji) return;
  const open = root.querySelector('[data-emo-open]');
  if (open) open.onclick = () => onEmoji({ toggle: true });
  root.querySelectorAll('[data-emo]').forEach((b) => { b.onclick = () => onEmoji({ emoji: b.dataset.emo, style: normStyle({ ...normStyle(cur()), emoji: 'auto' }) }); });
}

/** 상품명·스펙을 늘어놓은 타이틀인지 (서버 reelhook.nameLike 와 같게): 상품명 단어가 2개 이상이고 60% 이상 */
export function nameLike(title, name) {
  const norm = (s) => String(s || '').replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】/g, ' ').toLowerCase();
  const words = (s) => norm(s).split(/[^0-9a-z가-힣]+/).filter(Boolean);
  const nameWords = new Set(words(name).filter((w) => w.length >= 2));
  const ws = words(title);
  if (!ws.length || !nameWords.size) return false;
  const hit = ws.filter((w) => nameWords.has(w)).length;
  return hit >= 2 && hit / ws.length >= 0.6;
}

/**
 * 후킹 타이틀 추천 줄 (발행 단계·다시 올리기 공용): 후보 칩 + 추천 버튼.
 * titles: [{ text, type_label }] · cur: 지금 타이틀 · busy: 추천 받는 중 · err: 오류 HTML
 */
export function hookTitleRow(titles, cur, { busy = false, err = '' } = {}) {
  const c = String(cur || '').replace(/\s+/g, ' ').trim();
  const chips = (titles || []).map((t, i) => `<button type="button" class="rs-chip rt-pick ${c === String(t.text).replace(/\s+/g, ' ').trim() ? 'on' : ''}" data-rt="${i}" title="${esc(t.type_label || '')}">${esc(String(t.text).replace(/\n/g, ' '))}${t.type_label ? `<span class="rt-type">${esc(t.type_label)}</span>` : ''}</button>`).join('');
  return `<div class="rt-sug"><div class="rs-row"><span class="rs-k">후킹</span><div class="rs-opts">${chips}<button type="button" class="btn sm" data-rt-more ${busy ? 'disabled' : ''}>${busy ? '추천 받는 중…' : titles?.length ? '🔄 다른 타이틀 추천' : '✨ 후킹 타이틀 추천'}</button></div></div>
    <div class="hint">상품명 나열 대신 반전·경고·변신처럼 스크롤을 멈추게 하는 문구 + 끝 이모지 · 누르면 타이틀로 들어가요 · 추천 1번에 AI 약 2~20원</div>${err}</div>`;
}
export function bindHookTitleRow(root, titles, { onPick, onMore }) {
  root.querySelectorAll('.rt-pick[data-rt]').forEach((b) => { b.onclick = () => { const t = (titles() || [])[Number(b.dataset.rt)]; if (t) onPick(t.text); }; });
  const more = root.querySelector('[data-rt-more]');
  if (more) more.onclick = () => onMore();
}
