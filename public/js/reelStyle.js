// 릴스 첫 1초 타이틀 스타일 (위치·색·글꼴) — 서버 server/services/reeltitle.js 의 STYLES 와 같게 유지
import { esc } from './core.js';

export const POSITIONS = [
  { key: 'top', label: '상단', y: 0.25 },
  { key: 'center', label: '중앙', y: 0.5 },
  { key: 'bottom', label: '하단', y: 0.72 },
];
export const COLORS = [
  { key: 'white', label: '흰 글씨 · 검은 윤곽', fill: '#FFFFFF', line: '#000000' },
  { key: 'yellow', label: '노란 글씨 · 검은 윤곽', fill: '#FFE14D', line: '#000000' },
  { key: 'black', label: '검은 글씨 · 흰 윤곽', fill: '#111111', line: '#FFFFFF' },
  { key: 'red', label: '흰 글씨 · 빨간 윤곽', fill: '#FFFFFF', line: '#E5322D' },
  { key: 'blue', label: '흰 글씨 · 파란 윤곽', fill: '#FFFFFF', line: '#1E5BFF' },
];
export const FONTS = [
  { key: 'round', label: '둥근체', family: "'TA Jua'", stroke: 0.1 },
  { key: 'bold', label: '굵은체', family: "'TA BlackHanSans'", stroke: 0.075 },
];
export const DEFAULT_STYLE = { pos: 'center', color: 'white', font: 'round' };

const has = (list, k) => list.some((x) => x.key === k);
/** 모르는 값은 base → 기본 */
export function normStyle(v, base = DEFAULT_STYLE) {
  const o = v && typeof v === 'object' ? v : {};
  const b = { ...DEFAULT_STYLE, ...(base && typeof base === 'object' ? base : {}) };
  const pick = (k, list) => (has(list, o[k]) ? o[k] : has(list, b[k]) ? b[k] : DEFAULT_STYLE[k]);
  return { pos: pick('pos', POSITIONS), color: pick('color', COLORS), font: pick('font', FONTS) };
}
export const colorOf = (k) => COLORS.find((c) => c.key === k) || COLORS[0];
export const fontOf = (k) => FONTS.find((f) => f.key === k) || FONTS[0];
export const posOf = (k) => POSITIONS.find((p) => p.key === k) || POSITIONS[1];
export const styleLabel = (s) => { const x = normStyle(s); return `${posOf(x.pos).label} · ${colorOf(x.color).label} · ${fontOf(x.font).label}`; };

/** 두꺼운 윤곽선 (16방향 그림자 고리) + 아래로 옅은 그림자 — 영상(서버 drawtext borderw)과 비슷하게 */
export function outlineCss(line, r = 0.1) {
  const ring = (rad, color, dy = 0) => Array.from({ length: 16 }, (_, i) => {
    const a = (i * Math.PI) / 8;
    return `${(Math.cos(a) * rad).toFixed(3)}em ${(Math.sin(a) * rad + dy).toFixed(3)}em 0 ${color}`;
  });
  return [...ring(r, line), ...ring(r, 'rgba(0,0,0,.32)', 0.06).filter((_, i) => i < 9)].join(',');
}

/** 고르는 칸: 위치 3 · 색 5 · 글꼴 2 (data-rs="pos|color|font", data-v="값") */
export function styleControls(s) {
  const x = normStyle(s);
  const chip = (k, v, on, inner, title = '') => `<button type="button" class="rs-chip ${on ? 'on' : ''}" data-rs="${k}" data-v="${v}" aria-pressed="${on}" ${title ? `title="${esc(title)}" aria-label="${esc(title)}"` : ''}>${inner}</button>`;
  return `<div class="rs-box">
    <div class="rs-row"><span class="rs-k">위치</span>${POSITIONS.map((p) => chip('pos', p.key, x.pos === p.key, `<i class="rs-pos rs-pos-${p.key}"></i>${esc(p.label)}`)).join('')}</div>
    <div class="rs-row"><span class="rs-k">색</span>${COLORS.map((c) => chip('color', c.key, x.color === c.key, `<span class="rs-sw" style="color:${c.fill};text-shadow:${outlineCss(c.line, 0.09)}">가</span>`, c.label)).join('')}<span class="hint rs-name">${esc(colorOf(x.color).label)}</span></div>
    <div class="rs-row"><span class="rs-k">글꼴</span>${FONTS.map((f) => chip('font', f.key, x.font === f.key, `<span class="rs-font" style="font-family:${f.family},sans-serif">${esc(f.label)}</span>`)).join('')}</div>
  </div>`;
}
/** 고르면 onPick(새 스타일) */
export function bindStyleControls(root, cur, onPick) {
  root.querySelectorAll('[data-rs]').forEach((b) => {
    b.onclick = () => onPick(normStyle({ ...normStyle(cur()), [b.dataset.rs]: b.dataset.v }));
  });
}
