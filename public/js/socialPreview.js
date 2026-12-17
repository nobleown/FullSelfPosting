// 인스타그램·페이스북에 올라갔을 때 모습 (발행 단계 · 예약 관리 미리보기 공통)
// 서버가 올리는 방식과 같게 (세 플랫폼 같은 미디어 — 인스타그램 방식): 영상이 있으면 첫 영상 1개(타이틀·배경음악을 넣은 것), 아니면 사진 최대 10장
// 인스타그램 사진은 4:5로 맞춤. 링크는 첫 댓글(페이스북) · 프로필링크 번호(인스타그램).
import { esc } from './core.js';
import { normStyle, colorOf, fontOf, posOf, outlineCss, titleImgUrl, IMG_READY, tailEmoji } from './reelStyle.js';

const ICON = {
  heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>',
  comment: '<path d="M20 12a8 8 0 0 1-11.6 7.1L4 20l.9-4.4A8 8 0 1 1 20 12z"/>',
  send: '<path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/>',
  save: '<path d="M6 3h12v18l-6-4-6 4z"/>',
  like: '<path d="M7 10v10H4V10zM7 10l4-7a2 2 0 0 1 2 2v4h6a2 2 0 0 1 2 2.3l-1.4 7A2 2 0 0 1 17.6 20H7"/>',
  share: '<path d="M14 5l7 7-7 7M21 12H9a6 6 0 0 0-6 6"/>',
};
const svg = (k, s = 20) => `<svg viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;
const av = (name, cls = '') => `<div class="sp-av ${cls}">${esc((String(name || 'A').replace(/^@/, '')[0] || 'A').toUpperCase())}</div>`;
const live = (media) => (media || []).filter((a) => !a.deleted);

/** 올릴 미디어: 영상이 있으면 첫 영상 하나, 아니면 사진 최대 10장 */
export function platformMedia(media) {
  const m = live(media);
  const v = m.find((a) => a.asset_type === 'video');
  return v ? [v] : m.filter((a) => a.asset_type === 'image').slice(0, 10);
}

function mediaBox(a, big, cls) {
  const src = a.asset_type === 'video' ? a.thumb_url : (big && a.url) || a.thumb_url;
  if (big && a.asset_type === 'video' && a.url) return `<div class="${cls}"><video src="${esc(a.url)}" ${a.thumb_url ? `poster="${esc(a.thumb_url)}"` : ''} playsinline controls preload="metadata"></video></div>`;
  return `<div class="${cls}" ${src ? `style="--pvbg:url('${esc(src)}')"` : ''} data-pv="${a.id}" data-type="${a.asset_type}" role="button" tabindex="0" title="크게 보기">${src ? `<img src="${esc(src)}" alt="" loading="lazy">` : ''}${a.asset_type === 'video' ? '<span class="badge sp-vid">▶ 영상</span>' : ''}</div>`;
}

/** 영상 타이틀 줄 나누기 (서버 reeltitle.lines 와 같게: 이모지 빼고, 10자보다 길면 가운데에 가까운 띄어쓰기에서) */
export function titleLines(t) {
  const c = String(t || '').replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 2);
  if (!c.length) return [];
  if (c.length > 1) return c;
  const chars = [...c[0]];
  if (chars.length <= 10) return c;
  const mid = chars.length / 2;
  let best = -1;
  chars.forEach((ch, i) => { if (ch === ' ' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i; });
  const at = best > 0 ? best : Math.ceil(mid);
  return [chars.slice(0, at).join('').trim(), chars.slice(at).join('').trim()].filter(Boolean);
}
// 글자 폭 어림 (주아체·블랙한산스: 한글 약 0.84, 띄어쓰기 0.3)
const units = (s) => [...String(s)].reduce((u, ch) => u + (/[\u1100-\u11ff\u3000-\u9fff\uac00-\ud7af]/.test(ch) ? 0.84 : ch === ' ' ? 0.3 : /[A-Z0-9]/.test(ch) ? 0.64 : 0.55), 0) || 1;
/**
 * 영상 위 타이틀 (영상 내내, 끝 이모지 포함) — 서버 reeltitle.layout 과 같게: 영상 가로의 13.5% (긴 줄은 윤곽선까지 86% 안), 줄 간격 1.16
 * 서버가 영상과 똑같이 그린 타이틀 그림(영상 비율 그대로)을 영상과 같은 자리(object-fit: contain)에 겹침. 그림이 뜨기 전·못 뜨면 CSS 글자로
 * fit: 칸 가로 중 영상이 차지하는 몫 (인스타그램 4:5 칸 안의 9:16 영상 ≈ 0.703) · cover: 칸을 꽉 채워 잘린 작은 썸네일
 * hint: 끝 이모지를 자동으로 고를 때 참고할 상품명 (타이틀에 이모지가 없을 때)
 */
export function titleBox(t, style, m, { hint = '', fit = 1, cover = false } = {}) {
  const ls = titleLines(t);
  if (!ls.length) return '';
  const s = normStyle(style);
  const c = colorOf(s.color);
  const f = fontOf(s.font);
  const e = s.emoji === 'off' ? '' : tailEmoji(t);
  const cq = Math.min(13.5, 86 / (Math.max(...ls.map(units)) + 2 * f.stroke + (e ? 1.25 : 0))) * fit;
  const img = titleImgUrl(`${ls.join('\n')}${e ? ` ${e}` : ''}`, s, { w: m?.width, h: m?.height, hint });
  const shown = ls.map((l, i) => esc(i === ls.length - 1 && e ? `${l} ${e}` : l)).join('<br>');
  return `<div class="ig-tw ${cover ? 'tw-cover' : ''}" aria-label="영상 타이틀: ${esc(ls.join(' '))}"><img class="ig-title-img" src="${esc(img)}" alt="" onload="${IMG_READY}" onerror="this.remove()"><div class="ig-title" style="top:${(posOf(s.pos).y * 100).toFixed(1)}%"><div class="ig-title-t" style="font-size:${cq.toFixed(2)}cqw;font-family:${f.family},sans-serif;color:${c.fill};text-shadow:${outlineCss(c.line, f.stroke)}">${shown}</div></div></div>`;
}
/** 인스타그램 4:5 칸 안에서 영상 가로 몫 */
const igFit = (m) => Math.min(1, (m?.width && m?.height ? m.width / m.height : 9 / 16) / 0.8);
/** 배경음악 한 줄 (♫ 곡 — 작곡가 · 무료 BGM / 인스타그램 음악) */
export const musicLine = (music) => (music ? `<div class="sp-music" title="${esc(music)}">♫ ${esc(music)}</div>` : '');

/** 더 보기: 접힌 글을 누르면 펼침 (bindSocialPreview) */
const fold = (cls, html, on) => `<div class="${cls} ${on ? 'sp-fold' : ''}" ${on ? 'data-fold role="button" tabindex="0" title="눌러서 펼치기"' : ''}>${html}</div>${on ? '<div class="sp-more faint" data-fold-more>... 더 보기</div>' : ''}`;

/**
 * pv: { username, caption, comment, media, when, big, off, writing, full, title, title_style, hint, music } — full: 접지 않고 본문 전체 (발행 전 확인용)
 * title: 영상 타이틀 (영상일 때만 영상 위에 영상 내내, title_style 의 위치·색·글꼴·끝 이모지로) · music: 배경음악 한 줄
 * comment: 고정 댓글 (프로필링크 번호 안내)
 */
export function igHtml(pv) {
  const media = platformMedia(pv.media);
  const user = String(pv.username || '내 인스타그램').replace(/^@/, '');
  const cap = String(pv.caption || '');
  const reel = media[0]?.asset_type === 'video';
  return `<div class="sp-phone ig ${pv.big ? 'big' : ''} ${pv.off ? 'off' : ''}">
    <div class="sp-top">Instagram</div>
    <div class="sp-head">${av(user, 'ig')}<div style="min-width:0;flex:1"><b class="sp-name">${esc(user)}</b>${reel ? musicLine(pv.music) : ''}</div><span class="sp-dots">···</span></div>
    ${media.length ? `<div class="ig-media">${mediaBox(media[0], pv.big, 'ig-m')}${reel && pv.title ? titleBox(pv.title, pv.title_style, media[0], { hint: pv.hint, fit: igFit(media[0]) }) : ''}${reel ? '<span class="badge sp-count">릴스</span>' : media.length > 1 ? `<span class="badge sp-count">1/${media.length}</span>` : ''}</div>
      ${media.length > 1 ? `<div class="ig-dots">${media.map((_, i) => `<i class="${i ? '' : 'on'}"></i>`).join('')}</div>` : ''}
      ${media.length > 1 && pv.big ? `<div class="ig-strip">${media.slice(1).map((a) => mediaBox(a, false, 'ig-mini')).join('')}</div>` : ''}`
    : '<div class="ig-media ig-empty"><span>사진·영상이 있어야 인스타그램에 올릴 수 있어요</span></div>'}
    <div class="sp-icons">${svg('heart')}${svg('comment')}${svg('send')}<span style="margin-left:auto">${svg('save')}</span></div>
    ${fold('ig-cap', `<b>${esc(user)}</b> ${cap ? esc(cap) : `<span class="faint">${pv.writing ? '인스타그램 본문을 쓰는 중이에요… (사용자 예시 구성)' : '인스타그램 본문을 만들면 여기에 보여요.'}</span>`}`, !pv.big && !pv.full && cap.split('\n').length > 2)}
    ${pv.comment ? `<div class="ig-cmt"><div class="faint" style="font-size:11.5px">고정 댓글</div><div class="sp-row">${av(user, 'ig sm')}<div style="min-width:0"><b>${esc(user)}</b> <span class="sp-pre">${esc(pv.comment)}</span></div></div></div>` : ''}
    <div class="faint sp-when">${esc(pv.when || '지금')}</div>
  </div>`;
}

/**
 * pv: { page, text, comment, media, when, big, off, title, title_style, hint, music }
 * comment: 첫 댓글 (쿠팡파트너스 링크·광고 표시) · title·music: 영상일 때 영상 위 타이틀 · 배경음악 (Threads·인스타그램과 같은 영상)
 */
export function fbHtml(pv) {
  const media = platformMedia(pv.media);
  const page = String(pv.page || '내 페이스북 페이지');
  const text = String(pv.text || '');
  const n = media.length;
  const grid = n <= 1 ? 'one' : n === 2 ? 'two' : n === 3 ? 'three' : 'four';
  const shown = media.slice(0, 4);
  return `<div class="sp-phone fb ${pv.big ? 'big' : ''} ${pv.off ? 'off' : ''}">
    <div class="sp-top">Facebook</div>
    <div class="sp-head">${av(page, 'fb')}<div style="min-width:0;flex:1"><b class="sp-name">${esc(page)}</b><div class="faint" style="font-size:11.5px">${esc(pv.when || '지금')} · 🌐</div></div><span class="sp-dots">···</span></div>
    ${fold('fb-text sp-pre', text ? esc(text) : '<span class="faint">글 작성 단계에서 본문이 여기에 표시됩니다.</span>', !pv.big && !pv.full && text.split('\n').length > 5)}
    ${n ? `<div class="fb-media ${grid}">${shown.map((a, i) => `<div class="fb-cell">${mediaBox(a, pv.big && n === 1, 'fb-m')}${a.asset_type === 'video' && pv.title ? titleBox(pv.title, pv.title_style, a, { hint: pv.hint }) : ''}${i === 3 && n > 4 ? `<span class="fb-plus">+${n - 4}</span>` : ''}</div>`).join('')}</div>` : ''}
    ${media[0]?.asset_type === 'video' ? musicLine(pv.music) : ''}
    <div class="fb-bar"><span>${svg('like', 17)} 좋아요</span><span>${svg('comment', 17)} 댓글 달기</span><span>${svg('share', 17)} 공유하기</span></div>
    ${pv.comment ? `<div class="fb-cmt">${av(page, 'fb sm')}<div class="fb-bubble"><b>${esc(page)}</b><div class="sp-pre">${esc(pv.comment)}</div></div></div>` : ''}
  </div>`;
}

/** 더 보기 펼치기 · 사진 크게 보기 */
export function bindSocialPreview(box, openMedia) {
  box.querySelectorAll('[data-fold]').forEach((f) => {
    const open = () => { f.classList.remove('sp-fold'); f.removeAttribute('data-fold'); f.nextElementSibling?.matches('[data-fold-more]') && f.nextElementSibling.remove(); };
    f.onclick = open;
    if (f.nextElementSibling?.matches('[data-fold-more]')) f.nextElementSibling.onclick = open;
  });
  if (openMedia) box.querySelectorAll('.sp-phone [data-pv]').forEach((f) => { f.onclick = () => openMedia(f.dataset.pv, f.dataset.type); });
}
