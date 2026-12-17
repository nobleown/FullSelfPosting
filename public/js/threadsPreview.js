// Threads에 올라갔을 때 모습 (작업 화면 오른쪽 미리보기 · 예약 관리 미리보기 공통)
import { esc, modal } from './core.js';
import { titleBox, musicLine } from './socialPreview.js';

const ICON = {
  heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>',
  reply: '<path d="M20 12a8 8 0 0 1-11.6 7.1L4 20l.9-4.4A8 8 0 1 1 20 12z"/>',
  repost: '<path d="M7 7h10l-2.5-2.5M17 17H7l2.5 2.5M17 7v4M7 17v-4"/>',
  share: '<path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/>',
};
const svg = (k) => `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[k]}</svg>`;
const actions = () => `<div class="th-icons">${svg('heart')}${svg('reply')}${svg('repost')}${svg('share')}</div>`;
const handle = (u) => (u ? `@${String(u).replace(/^@/, '')}` : '내 Threads 계정');
const av = (name, sm = false) => `<div class="th-av ${sm ? 'sm' : ''}">${esc((name || 'A')[0].toUpperCase())}</div>`;

/**
 * pv: { username, text, media:[{id, asset_type, thumb_url, url?, deleted?}], comment, commentImg:{url, note}|null, when, big, title, title_style, hint, music }
 * big: 크게 보기(예약 관리 미리보기) — 사진은 원본, 영상은 재생 (원본 영상은 무음 — 올릴 때 배경음악을 넣음)
 * 올리는 미디어는 인스타그램과 같게: 영상이 있으면 첫 영상 하나(타이틀 title·배경음악 music 을 넣은 것), 아니면 사진 최대 10장
 */
export function postMedia(list) {
  const all = list || [];
  const v = all.find((a) => a.asset_type === 'video' && !a.deleted);
  return v ? [v] : all.filter((a) => a.asset_type !== 'video').slice(0, 10);
}
export function threadsHtml(pv) {
  const media = postMedia(pv.media);
  const single = media.length === 1;
  const m = (a) => {
    if (a.deleted) return '<div class="th-m th-gone"><span>지워진 미디어</span></div>';
    const inner = pv.big && a.asset_type === 'video' && a.url
      ? `<video src="${esc(a.url)}" ${a.thumb_url ? `poster="${esc(a.thumb_url)}"` : ''} playsinline controls preload="metadata"></video>`
      : `${a.thumb_url || (pv.big && a.url) ? `<img src="${esc(pv.big && a.asset_type !== 'video' && a.url ? a.url : a.thumb_url)}" alt="" loading="lazy">` : ''}${a.asset_type === 'video' ? '<span class="badge th-vid">▶ 영상</span>' : ''}`;
    const title = a.asset_type === 'video' && pv.title ? titleBox(pv.title, pv.title_style, a, { hint: pv.hint, cover: !(pv.big && single) }) : '';
    return `<div class="th-m" ${pv.big && a.asset_type === 'video' ? '' : `data-pv="${a.id}" data-type="${a.asset_type}" role="button" tabindex="0" title="크게 보기"`}>${inner}${title}</div>`;
  };
  const text = pv.text || '';
  return `<div class="th-phone ${pv.big ? 'big' : ''}">
    <div class="th-top">Threads</div>
    <div class="th-post">${av(String(pv.username || '').replace(/^@/, ''))}
      <div style="min-width:0;flex:1"><div class="th-user"><span class="th-name">${esc(handle(pv.username))}</span><span class="faint th-when">${esc(pv.when || '지금')}</span><span class="th-more">···</span></div>
        <div class="th-text ${text ? '' : 'faint'}">${esc(text || '글 작성 단계에서 본문이 여기에 표시됩니다.')}</div>
        ${media.length ? `<div class="th-media ${single ? 'single' : ''}">${media.map(m).join('')}</div>${media[0].asset_type === 'video' ? musicLine(pv.music) : ''}` : ''}
        ${actions()}
      </div></div>
    ${pv.comment ? `<div class="th-post th-reply">${av(String(pv.username || '').replace(/^@/, ''), true)}<div style="min-width:0;flex:1"><div class="th-user"><span class="th-name">${esc(handle(pv.username))}</span><span class="faint th-when">첫 댓글</span></div><div class="th-text">${esc(pv.comment)}</div>${pv.commentImg?.url ? `<img class="th-cimg" src="${esc(pv.commentImg.url)}" alt="" loading="lazy"><div class="faint" style="font-size:12px;margin-top:4px">${esc(pv.commentImg.note || '')}</div>` : ''}${actions()}</div></div>` : ''}
  </div>`;
}

/** 미리보기 속 사진·영상을 누르면 크게 보기 */
export function bindPreviewMedia(box) {
  box.querySelectorAll('[data-pv]').forEach((f) => { f.onclick = () => openMedia(f.dataset.pv, f.dataset.type); });
}
export function openMedia(id, type) {
  modal(type === 'video' ? `<video src="/api/assets/${id}/file" controls autoplay playsinline loop></video>` : `<img src="/api/assets/${id}/file" alt="">`, { cls: 'media-view' });
}
