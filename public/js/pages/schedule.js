import { api, esc, linkNoText, dt, errorBox, busy, toast, empty, statusBadge, confirmBox, modal, toKstInput, fromKstInput, timeDial, timeSuggestions } from '../core.js';
import { threadsHtml, bindPreviewMedia } from '../threadsPreview.js';
import { igHtml, fbHtml, bindSocialPreview } from '../socialPreview.js';
import { normStyle, styleControls, bindStyleControls, hookTitleRow, bindHookTitleRow, setTailEmoji } from '../reelStyle.js';

const EDIT_BTNS = [['media', '미디어 변경'], ['post', '본문 변경'], ['comment', '댓글 변경'], ['link', '쿠팡 링크 변경']];
/** 고칠 수 있는 항목 (서버 publisher.editableParts 와 같은 기준) */
const partsOf = (x) => (x.platform_post_id ? (x.publication_status === 'comment_failed' ? ['comment', 'link'] : []) : (['scheduled', 'failed'].includes(x.publication_status) ? ['media', 'post', 'comment', 'link', 'time', 'account'] : []));
const fullEditable = (x) => partsOf(x).includes('post');
// 함께 올리는 인스타그램·페이스북 상태 (2026-12-15)
const ACTIVE = ['scheduled', 'publishing', 'waiting_media'];
const ATTN = ['failed', 'verify_needed', 'comment_failed'];
const PICON = { instagram: '📸', facebook: '📘' };
const TITLE_NOTE = { ai: '제품 특징으로 지은 제목이에요', user: '직접 고친 제목이에요', name: '상품명으로 만든 제목이에요 (Gemini를 연결하면 "다시 짓기"로 특징 제목을 지어요)', pending: '제품 특징으로 제목을 짓는 중이에요 (1분 안에). 지금은 상품명으로 보여요' };
const kids = (x) => (x.platforms || []).filter((k) => k.status !== 'cancelled' || x.publication_status === 'cancelled');
// 삭제 후 다시 올리기 (2026-12-15): 올라간 글(게시 완료·댓글 실패)만, 이미 기다리는 중이면 안 됨
const DONE = ['published', 'comment_failed'];
const canRe = (st, r) => !!r.platform_post_id && DONE.includes(st) && !r.reupload?.waiting_delete;
const anyRe = (x) => canRe(x.publication_status, x) || kids(x).some((k) => canRe(k.status, k));
/** 다시 올리기 진행 상황 한 줄 */
function reNote(r, st, posted) {
  const re = r.reupload;
  if (!re) return '';
  const old = re.old_permalink ? ` <a href="${esc(re.old_permalink)}" target="_blank" rel="noopener">예전 글 ↗</a>` : '';
  if (re.waiting_delete) return `<div class="hint" style="margin-top:4px">🔁 <b>삭제 후 다시 올리기</b> 예약됨 · 예전 글은 새 글이 준비된 뒤 올리기 직전에 지워요${old}</div>`;
  const by = re.deleted_by === 'manual' ? ' (앱에서 직접)' : '';
  if (!posted) return `<div class="hint" style="margin-top:4px">🔁 예전 글을 지웠어요${by} · ${st === 'cancelled' ? '고친 글은 올리지 않고 취소했어요' : st === 'failed' ? '고친 글을 올리지 못했어요 ("재시도"로 다시 올려요)' : '고친 글을 올리는 중이에요'}</div>`;
  return `<div class="hint" style="margin-top:4px">🔁 삭제 후 다시 올린 글이에요${re.times > 1 ? ` (${re.times}번째)` : ''}</div>`;
}
const goneBtn = (attr, id, p, r, st) => (r.reupload?.waiting_delete && st === 'failed' && r.last_error_code === 'DELETE_FAILED' ? `<button class="btn sm primary" ${attr}="gone" data-id="${id}" data-p="${p}">앱에서 지웠어요 · 올리기</button>` : '');
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('복사했어요.'); } catch {
    const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('복사했어요.'); } catch { toast('복사하지 못했어요. 직접 선택해 복사해 주세요.', 'warn'); }
    ta.remove();
  }
}

export async function render({ el, setTitle }) {
  setTitle('예약 관리');
  let filter = 'active';
  let showDone = false;
  let poll = null;
  const load = async () => {
    const [{ items }, inp] = await Promise.all([api.get('/publications'), api.get(`/inpock${filter === 'inpock' && showDone ? '?all=1' : ''}`).catch(() => ({ items: [] }))]);
    const attn = (x) => ATTN.includes(x.publication_status) || kids(x).some((k) => ATTN.includes(k.status));
    const act = (x) => !attn(x) && (ACTIVE.includes(x.publication_status) || kids(x).some((k) => ACTIVE.includes(k.status)));
    const groups = {
      active: items.filter(act),
      attention: items.filter(attn),
      done: items.filter((x) => !attn(x) && !act(x)),
    };
    const todo = inp.items.filter((i) => i.inpock_status === 'todo').length;
    const activeTodo = groups.active.filter((x) => kids(x).some((k) => k.inpock_status === 'todo')).length;
    const list = groups[filter] || [];
    el.innerHTML = `
      <div class="page-head"><div><h1>예약 관리</h1><p>모든 시간은 한국 표준시(KST) 기준입니다. 게시 실패 시 파일과 컨테이너를 보존하고 중복 게시 없이 재시도합니다.</p></div><a class="btn" href="#/daily">자동 일상글 →</a></div>
      ${activeTodo ? `<div class="alert warn" style="margin-bottom:12px"><div class="row between" style="gap:8px;flex-wrap:wrap"><span><b>인포크 미등록 예약 ${activeTodo}건</b> · 인스타그램 글이 올라가기 전에 인포크에 같은 번호로 링크를 등록해야 프로필링크로 들어온 분이 제품을 찾을 수 있어요.</span>${filter === 'inpock' ? '' : '<button class="btn sm primary" id="goInpock">인포크 등록할 것 보기 →</button>'}</div></div>` : ''}
      <div class="tabs"><button data-f="active" class="${filter === 'active' ? 'active' : ''}">예약·진행 (${groups.active.length})</button>
        <button data-f="attention" class="${filter === 'attention' ? 'active' : ''}">확인 필요 (${groups.attention.length})</button>
        <button data-f="done" class="${filter === 'done' ? 'active' : ''}">완료·취소 (${groups.done.length})</button>
        ${todo || filter === 'inpock' ? `<button data-f="inpock" class="${filter === 'inpock' ? 'active' : ''}">인포크 등록할 것 (${todo})</button>` : ''}</div>
      ${filter === 'inpock' ? inpockView(inp.items) : list.length ? `<div class="stack">${list.map(card).join('')}</div>` : empty('해당하는 게시가 없습니다.')}`;
    el.querySelector('#goInpock')?.addEventListener('click', () => { filter = 'inpock'; load(); });
    el.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => { filter = b.dataset.f; load(); }; });
    el.querySelectorAll('[data-act]').forEach((b) => { b.onclick = (e) => { e.preventDefault(); act2(b); }; });
    el.querySelectorAll('[data-pact]').forEach((b) => { b.onclick = (e) => { e.preventDefault(); pact(b); }; });
    el.querySelectorAll('[data-copy]').forEach((b) => { b.onclick = () => copyText(b.closest('[data-inp]').querySelector(`[data-v="${b.dataset.copy}"]`).textContent); });
    el.querySelector('#inpAll')?.addEventListener('change', (e) => { showDone = e.currentTarget.checked; load(); });
    if (groups.active.length && !poll) poll = setInterval(load, 8000);
    if (!groups.active.length && poll) { clearInterval(poll); poll = null; }
  };
  const card = (x) => `<div class="card">
    <div class="row between"><div style="min-width:0">${fullEditable(x)
      ? `<a href="#/create/${x.product_id}/write" data-act="full" data-id="${x.id}" style="font-weight:700;color:inherit" title="전체 수정">${esc(x.product_title)}</a>`
      : `<a href="#/create/${x.product_id}/publish" style="font-weight:700;color:inherit">${esc(x.product_title)}</a>`}
      <div class="hint">${dt(x.scheduled_at)}${x.account_username ? ` · ${esc(x.account_label || `@${x.account_username}`)}` : ''} · 미디어 ${x.media_asset_ids.length}개 · 시도 ${x.attempts}회</div></div>${statusBadge(x.publication_status, x.status_label)}</div>
    ${x.media_asset_ids.length ? `<div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap">${x.media_asset_ids.slice(0, 8).map((m) => `<img src="/api/assets/${m}/thumb" alt="" loading="lazy" style="width:44px;height:44px;object-fit:cover;border-radius:6px;background:var(--border)">`).join('')}${x.media_asset_ids.length > 8 ? `<span class="hint">+${x.media_asset_ids.length - 8}</span>` : ''}</div>` : ''}
    <div style="white-space:pre-wrap;font-size:13.5px;margin-top:8px;max-height:80px;overflow:hidden;color:var(--muted)">${esc(x.post_text)}</div>
    ${x.last_error_message ? `<div class="alert ${x.publication_status === 'verify_needed' ? 'warn' : 'bad'}" style="margin-top:8px">${esc(x.last_error_message)}<div class="code">${esc(x.last_error_code || '')}</div></div>` : ''}
    ${kids(x).length ? `<div class="stack" style="gap:6px;margin-top:8px;padding:8px 10px;border:1px solid var(--border);border-radius:10px">${kids(x).map((k) => `<div>
      <div class="row between" style="gap:6px"><span>${PICON[k.platform]} <b>${esc(k.platform_label)}</b> <span class="faint">${esc(k.account_label || (k.account_username ? `@${k.account_username}` : k.account_name || ''))}</span>${k.link_no ? ` · 프로필링크 <b>${linkNoText(k.link_no)}</b>번` : ''}${k.inpock_status === 'todo' ? ' · <span class="badge warn">인포크 등록 전</span>' : k.inpock_status === 'done' ? ' · <span class="badge ok">인포크 등록됨</span>' : ''}</span>${statusBadge(k.status, k.status_label)}</div>
      ${k.last_error_message ? `<div class="hint" style="color:${k.status === 'publishing' ? 'inherit' : 'var(--bad)'}">${esc(k.last_error_message)}</div>` : ''}
      ${reNote(k, k.status, !!k.platform_post_id)}
      <div class="row" style="gap:6px;margin-top:4px;flex-wrap:wrap">${k.permalink ? `<a class="btn sm ghost" href="${esc(k.permalink)}" target="_blank" rel="noopener">게시물 열기 ↗</a>` : ''}
        ${k.platform === 'instagram' ? `<button class="btn sm ghost" data-pact="view" data-id="${k.id}">본문 보기</button>` : ''}
        ${k.platform === 'instagram' && ['scheduled', 'failed'].includes(k.status) && !k.platform_post_id ? `<button class="btn sm" data-pact="caption" data-id="${k.id}">인스타 본문 변경</button>` : ''}
        ${['failed', 'comment_failed'].includes(k.status) ? `<button class="btn sm primary" data-pact="retry" data-id="${k.id}">${k.status === 'comment_failed' ? '댓글만 재시도' : '재시도'}</button>` : ''}
        ${goneBtn('data-act', x.id, k.platform, k, k.status)}
        ${canRe(k.status, k) ? `<button class="btn sm" data-act="reup" data-id="${x.id}" data-p="${k.platform}">삭제 후 다시 올리기</button>` : ''}
        ${['scheduled', 'failed'].includes(k.status) ? `<button class="btn sm ghost danger" data-pact="cancel" data-id="${k.id}" data-re="${k.reupload?.waiting_delete ? 1 : ''}">${k.reupload?.waiting_delete ? '다시 올리기 취소' : '이것만 취소'}</button>` : ''}
        ${k.status === 'verify_needed' ? `<button class="btn sm primary" data-pact="yes" data-id="${k.id}">올라가 있음</button><button class="btn sm" data-pact="no" data-id="${k.id}">안 올라감 → 다시 게시</button>` : ''}</div></div>`).join('')}</div>` : ''}
    ${reNote(x, x.publication_status, !!x.platform_post_id)}
    ${x.platform_post_id ? `<div class="hint" style="margin-top:6px">게시 ID <span class="mono">${esc(x.platform_post_id)}</span>${x.comment_id ? ` · 댓글 ID <span class="mono">${esc(x.comment_id)}</span>` : ''} ${x.permalink ? `· <a href="${esc(x.permalink)}" target="_blank" rel="noopener">게시물 열기 ↗</a>` : ''}</div>` : ''}
    <div class="row" style="margin-top:10px">
      <button class="btn sm" data-act="preview" data-id="${x.id}">미리보기</button>
      ${fullEditable(x) ? `<button class="btn sm primary" data-act="full" data-id="${x.id}">전체 수정</button>` : ''}
      ${x.publication_status === 'scheduled' ? `<button class="btn sm" data-act="resched" data-id="${x.id}" data-at="${x.scheduled_at}">시간 변경</button>` : ''}
      ${EDIT_BTNS.filter(([k]) => partsOf(x).includes(k)).map(([k, label]) => `<button class="btn sm" data-act="edit" data-part="${k}" data-id="${x.id}">${label}</button>`).join('')}
      ${goneBtn('data-act', x.id, 'threads', x, x.publication_status)}
      ${anyRe(x) ? `<button class="btn sm" data-act="reup" data-id="${x.id}" data-p="${canRe(x.publication_status, x) ? 'threads' : ''}">삭제 후 다시 올리기</button>` : ''}
      ${['scheduled', 'failed'].includes(x.publication_status) ? `<button class="btn sm danger" data-act="cancel" data-id="${x.id}" data-re="${x.reupload?.waiting_delete ? 1 : ''}">${x.reupload?.waiting_delete ? '다시 올리기 취소' : '예약 취소'}</button>` : ''}
      ${['failed', 'comment_failed'].includes(x.publication_status) ? `<button class="btn sm primary" data-act="retry" data-id="${x.id}">${x.publication_status === 'comment_failed' ? '댓글만 재시도' : '재시도'}</button>` : ''}
      ${x.publication_status === 'verify_needed' ? `<button class="btn sm primary" data-act="yes" data-id="${x.id}">Threads에 게시되어 있음</button><button class="btn sm" data-act="no" data-id="${x.id}">게시되지 않음 → 다시 게시</button>` : ''}
    </div></div>`;
  // 인포크 등록할 것: 번호·제목·쿠팡 링크·DM 문구·키워드 (인포크는 공개 API가 없어 직접 등록)
  function inpockView(list) {
    const dm = list.some((i) => i.dm);
    return `<div class="alert info" style="margin-bottom:12px">인포크에는 공개 API가 없어 자동으로 올리지 못해요. 아래 내용을 인포크에 그대로 등록해 주세요.
        <div class="hint" style="margin-top:4px">① 인포크 링크에 아래 <b>제목("025. 제목")·쿠팡 링크·사진(게시물 사진)</b>으로 링크 추가 ${dm ? '② 인포크 매니저 → 댓글 자동 DM에서 키워드와 DM 문구를 그 인스타그램 게시물에 연결 (게시 후 게시물 주소가 보여요) ③' : '②'} "등록 완료"</div></div>
      <label class="row hint" style="margin-bottom:8px"><input type="checkbox" id="inpAll" ${showDone ? 'checked' : ''}> 등록 완료한 것도 보기</label>
      ${list.length ? `<div class="stack">${list.map((i) => `<div class="card" data-inp="${i.id}">
        <div class="row between" style="gap:8px"><div style="min-width:0"><b>프로필링크 ${linkNoText(i.link_no)}번</b> · ${esc(i.account || '')}<div class="hint">${i.scheduled_at ? `${esc(dt(i.scheduled_at))} KST 예약` : ''} · 인스타그램 ${esc(i.ig_status_label)}${i.permalink ? ` · <a href="${esc(i.permalink)}" target="_blank" rel="noopener">게시물 ↗</a>` : ''}</div></div>
          ${i.inpock_status === 'done' ? `<button class="btn sm" data-pact="undone" data-id="${i.id}">등록 전으로</button>` : `<button class="btn sm primary" data-pact="done" data-id="${i.id}">등록 완료</button>`}</div>
        <div class="inp-body">
        <div class="inp-img">${i.image ? `<img src="${esc(i.image.url)}" alt="" loading="lazy"><a class="btn sm ghost" href="${esc(i.image.file_url)}" download="${esc(i.image.file_name)}">사진 저장</a>${i.image.from_video ? '<div class="hint">영상 첫 장면</div>' : ''}` : '<div class="hint">게시물 사진 없음</div>'}</div>
        <dl class="kv">
          <dt>제목</dt><dd><span data-v="title">${esc(i.title)}</span> <button class="btn sm ghost" data-copy="title">복사</button> <button class="btn sm ghost" data-pact="title-edit" data-id="${i.id}">고치기</button> <button class="btn sm ghost" data-pact="title-regen" data-id="${i.id}" data-busy="짓는 중…">다시 짓기</button>
            <div class="hint">${TITLE_NOTE[i.title_source] || ''}</div></dd>
          <dt>쿠팡 링크</dt><dd><span data-v="link" class="mono" style="word-break:break-all">${esc(i.link || '')}</span> <button class="btn sm ghost" data-copy="link">복사</button></dd>
          ${i.dm ? `<dt>댓글 키워드</dt><dd><span data-v="kw">${esc(i.keyword)}</span> <button class="btn sm ghost" data-copy="kw">복사</button></dd>
          <dt>DM 문구</dt><dd><div data-v="dm" style="white-space:pre-wrap;font-size:13px">${esc(i.dm_text)}</div><button class="btn sm ghost" data-copy="dm">복사</button></dd>` : ''}
        </dl></div></div>`).join('')}</div>` : empty('등록할 것이 없어요.')}`;
  }
  async function pact(b) {
    const idv = b.dataset.id;
    try {
      const a = b.dataset.pact;
      if (a === 'retry') await busy(b, () => api.post(`/platform-posts/${idv}/retry`));
      if (a === 'cancel') {
        const re = b.dataset.re === '1';
        if (!(await confirmBox(re ? '다시 올리기를 취소할까요? 예전 게시물은 지우지 않고 그대로 둬요.' : '이 플랫폼 게시만 취소할까요? (Threads 예약은 그대로)', { ok: re ? '다시 올리기 취소' : '취소', danger: !re }))) return;
        await api.post(`/platform-posts/${idv}/cancel`);
      }
      if (a === 'yes') { const url = prompt('확인한 게시물 주소(선택)') || ''; await api.post(`/platform-posts/${idv}/resolve`, { published: true, post_url: url }); }
      if (a === 'no') { if (!(await confirmBox('올라가지 않은 것을 확인했나요? 다시 게시합니다.'))) return; await api.post(`/platform-posts/${idv}/resolve`, { published: false }); }
      if (a === 'done' || a === 'undone') { await busy(b, () => api.post(`/inpock/${idv}/done`, { done: a === 'done' })); }
      if (a === 'title-regen') { await busy(b, () => api.post(`/inpock/${idv}/title`)); toast('제목을 다시 지었어요.'); }
      if (a === 'title-edit') {
        const cur = b.closest('dd').querySelector('[data-v=title]').textContent.replace(/^\d{1,5}\.\s*/, '');
        const m = modal(`<h2 style="margin-bottom:4px">인포크 제목 고치기</h2><div class="hint" style="margin-bottom:10px">번호("025. ")는 자동으로 붙어요. 제품 특징 + 제품 종류로 ${30}자 안에서 써 주세요.</div>
          <input class="input" id="tt" maxlength="40" value="${esc(cur)}"><div id="te"></div>
          <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>닫기</button><button class="btn primary" id="ts">저장</button></div>`);
        m.el.querySelector('#ts').onclick = (e) => busy(e.currentTarget, async () => {
          try { await api.patch(`/inpock/${idv}`, { title: m.el.querySelector('#tt').value }); m.close(); toast('제목을 고쳤어요.'); load(); } catch (x) { m.el.querySelector('#te').innerHTML = errorBox(x); }
        });
        return;
      }
      if (a === 'view' || a === 'caption') {
        const { post } = await api.get(`/platform-posts/${idv}`);
        const edit = a === 'caption';
        const m = modal(`<h2 style="margin-bottom:4px">인스타그램 본문${edit ? ' 변경' : ''}</h2><div class="hint" style="margin-bottom:10px">프로필링크 ${linkNoText(post.link_no)}번 · 고정 댓글: ${esc((post.comment_text || '').split('\n')[0])}</div>
          ${edit ? `<textarea class="input" id="ic" style="min-height:300px">${esc(post.caption || '')}</textarea><div class="hint" id="icn"></div>` : `<div style="white-space:pre-wrap;font-size:13.5px;max-height:60vh;overflow:auto">${esc(post.caption || '')}</div>`}
          <div id="ie"></div><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>닫기</button>${edit ? '<button class="btn primary" id="is">저장</button>' : ''}</div>`, { wide: true });
        if (edit) {
          const ta = m.el.querySelector('#ic');
          const f = () => { const n = [...ta.value].length; const c = m.el.querySelector('#icn'); c.textContent = `${n.toLocaleString()} / 2,200자 · 프로필링크 번호는 ${linkNoText(post.link_no)}번으로 유지돼요`; c.style.color = n > 2200 ? 'var(--bad)' : ''; };
          ta.oninput = f; f();
          m.el.querySelector('#is').onclick = (e) => busy(e.currentTarget, async () => {
            try { await api.patch(`/platform-posts/${idv}`, { caption: ta.value }); m.close(); toast('인스타그램 본문을 고쳤어요.'); load(); } catch (x) { m.el.querySelector('#ie').innerHTML = errorBox(x); }
          });
        }
        return;
      }
      load();
    } catch (x) { toast(x.message, 'bad'); }
  }
  async function act2(b) {
    const idv = b.dataset.id;
    try {
      if (b.dataset.act === 'cancel') {
        const re = b.dataset.re === '1';
        if (!(await confirmBox(re ? '다시 올리기를 취소할까요? 예전 게시물은 지우지 않고 그대로 둬요 (함께 다시 올리려던 인스타그램·페이스북도).' : '예약을 취소할까요? 함께 올릴 인스타그램·페이스북 예약도 취소돼요.', { ok: re ? '다시 올리기 취소' : '예약 취소', danger: !re }))) return;
        await api.post(`/publications/${idv}/cancel`);
      }
      if (b.dataset.act === 'reup') { await busy(b, () => openReupload(idv, b.dataset.p, load)); return; }
      if (b.dataset.act === 'gone') {
        const name = { threads: 'Threads', instagram: '인스타그램', facebook: '페이스북' }[b.dataset.p];
        if (!(await confirmBox(`${name} 앱에서 예전 게시물을 직접 지웠나요?\n지운 것으로 표시하고 고친 글을 바로 올려요. 안 지웠으면 같은 글이 두 개가 돼요.`, { ok: '지웠어요 · 올리기' }))) return;
        await busy(b, () => api.post(`/publications/${idv}/reupload/deleted`, { platform: b.dataset.p }));
      }
      if (b.dataset.act === 'retry') await busy(b, () => api.post(`/publications/${idv}/retry`));
      if (b.dataset.act === 'yes') { const url = prompt('확인한 게시물 주소(선택)') || ''; await api.post(`/publications/${idv}/resolve`, { published: true, post_url: url }); }
      if (b.dataset.act === 'no') { if (!(await confirmBox('Threads 프로필에서 게시되지 않은 것을 확인했나요? 다시 게시합니다.'))) return; await api.post(`/publications/${idv}/resolve`, { published: false }); }
      if (b.dataset.act === 'edit') { await busy(b, () => openEdit(idv, b.dataset.part, load)); return; }
      if (b.dataset.act === 'preview') { await busy(b, () => openPreview(idv)); return; }
      if (b.dataset.act === 'full') {
        // 전체 수정: 이 예약 글을 작업 화면으로 불러오고, 발행 단계의 "수정 저장"이 새 예약 대신 이 예약을 바꾼다
        const r = await (b.tagName === 'BUTTON' ? busy(b, () => api.post(`/publications/${idv}/open-edit`)) : api.post(`/publications/${idv}/open-edit`));
        if (!r) return;
        if (r.missing_media) toast(`예약에 넣었던 미디어 ${r.missing_media}개가 지워져서 빠졌어요.`, 'warn', { ms: 7000 });
        location.hash = `#/create/${r.product_id}/write`;
        return;
      }
      if (b.dataset.act === 'resched') {
        const at = toKstInput(b.dataset.at);
        const m = modal(`<h2 style="margin-bottom:12px">게시 시간 변경 (KST)</h2><div class="grid grid-2"><div class="field"><label>날짜</label><input class="input" type="date" id="nd" value="${at.slice(0, 10)}"></div><div class="field"><label>시간 (0~23시)</label><div id="nt"></div></div></div><div id="nb" style="margin-top:10px"></div><div id="me"></div><div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" data-close>닫기</button><button class="btn primary" id="sv">저장</button></div>`);
        const dial = timeDial(m.el.querySelector('#nt'), { value: at.slice(11, 16) }); // 오전·오후 없이 0~23시, 끝에서 멈춤
        timeSuggestions(m.el.querySelector('#nb'), (hhmm, date) => { m.el.querySelector('#nd').value = date; dial.set(hhmm); });
        m.el.querySelector('#sv').onclick = async () => {
          try { await api.post(`/publications/${idv}/reschedule`, { scheduled_at: fromKstInput(`${m.el.querySelector('#nd').value}T${dial.get()}`) }); m.close(); load(); } catch (x) { m.el.querySelector('#me').innerHTML = errorBox(x); }
        };
        return;
      }
      toast('처리했습니다.');
      load();
    } catch (x) { toast(x.message, 'bad'); }
  }
  await load();
  return () => poll && clearInterval(poll);
}

/** 미디어 고르기 칸 (누른 순서 번호) */
function gridHtml(media, picked) {
  if (!media.length) return '<div class="alert info">고를 수 있는 미디어가 없어요. 새로 올려 주세요.</div>';
  return `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px">${media.map((a) => {
    const n = picked.indexOf(a.id) + 1;
    return `<button type="button" data-m="${a.id}" style="position:relative;padding:0;border:2px solid ${n ? 'var(--brand)' : 'var(--border)'};border-radius:10px;overflow:hidden;background:#000;aspect-ratio:3/4;cursor:pointer">
      ${a.thumb_url ? `<img src="${esc(a.thumb_url)}" alt="" loading="lazy" style="width:100%;height:100%;object-fit:cover;opacity:${n ? 1 : 0.55}">` : '<span class="hint">미리보기 없음</span>'}
      ${a.asset_type === 'video' ? `<span style="position:absolute;left:4px;bottom:4px;font-size:11px;background:rgba(0,0,0,.7);color:#fff;padding:1px 5px;border-radius:4px">▶ ${Math.round(a.duration || 0)}초</span>` : ''}
      ${a.ai_generated ? '<span style="position:absolute;right:4px;bottom:4px;font-size:11px;background:rgba(0,0,0,.7);color:#fff;padding:1px 5px;border-radius:4px">AI</span>' : ''}
      ${n ? `<span style="position:absolute;left:4px;top:4px;min-width:22px;height:22px;border-radius:11px;background:var(--brand);color:#fff;font-weight:700;font-size:12px;display:flex;align-items:center;justify-content:center">${n}</span>` : ''}</button>`;
  }).join('')}</div><div class="hint" style="margin-top:6px">${picked.length}개 골랐어요</div>`;
}
/** 이 상품에 사진·영상 새로 올리기 → { media(새 목록), added(새로 생긴 ID), errs } */
async function uploadMedia(info, files, refetch) {
  if (!files.length) { toast('올릴 파일을 골라 주세요.', 'warn'); return null; }
  const before = new Set(info.media.map((a) => a.id));
  const errs = [];
  for (const f of files) {
    try {
      if (info.link_mode) await api.upload(`/products/${info.product.id}/link/upload`, f, { timeoutMs: 20 * 60000 });
      else await api(`/products/${info.product.id}/assets/upload?rights=owned`, { method: 'POST', raw: f, headers: { 'content-type': 'application/octet-stream' } });
    } catch (x) { errs.push(`${f.name}: ${x.message}`); }
  }
  const { media } = await refetch();
  return { media, added: media.filter((a) => !before.has(a.id) && !a.frame_of).map((a) => a.id), errs };
}

// ── 예약한 글 고치기: 미디어·본문·댓글·쿠팡 링크 ──
async function openEdit(id, part, reload) {
  let info = await api.get(`/publications/${id}/edit`);
  const pub = info.publication;
  const save = async (m, body) => {
    const out = m.el.querySelector('#ee');
    out.innerHTML = '';
    try {
      const r = await api.patch(`/publications/${id}`, body);
      m.close();
      toast(r.changed?.length ? '예약한 글을 고쳤어요.' : '바뀐 내용이 없어요.');
      (r.warnings || []).forEach((w) => toast(w, 'warn', { ms: 9000 }));
      reload();
    } catch (x) { out.innerHTML = errorBox(x); }
  };
  const foot = (label = '저장') => `<div id="ee" style="margin-top:10px"></div><div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" data-close>닫기</button><button class="btn primary" id="es">${label}</button></div>`;
  const head = (t) => `<h2 style="margin-bottom:4px">${t}</h2><div class="hint" style="margin-bottom:12px">${esc(info.product.title)} · ${dt(pub.scheduled_at)}</div>`;
  const counter = (ta, el, max) => { const f = () => { el.textContent = `${[...ta.value].length} / ${max}자`; el.style.color = [...ta.value].length > max ? 'var(--bad)' : ''; }; ta.addEventListener('input', f); f(); };

  if (part === 'post') {
    const m = modal(`${head('본문 변경')}<textarea class="input" id="et" style="min-height:220px">${esc(pub.post_text)}</textarea>
      <div class="row between" style="margin-top:6px"><span class="hint">광고 표시·AI 표시 문구는 지우지 마세요. 저장할 때 예약할 때와 같은 검사를 해요.</span><span class="hint" id="ec"></span></div>
      <label class="row hint" style="margin-top:8px"><input type="checkbox" id="eu2" ${info.actually_used ? 'checked' : ''}> 이 상품을 실제로 사용해 봤어요 (체크하지 않으면 써 본 것처럼 쓴 표현은 저장할 수 없어요 — 공정위 추천·보증 심사지침)</label>${foot()}`, { wide: true });
    const ta = m.el.querySelector('#et');
    counter(ta, m.el.querySelector('#ec'), info.max_post);
    m.el.querySelector('#es').onclick = (e) => busy(e.currentTarget, () => save(m, { post_text: ta.value, actually_used: m.el.querySelector('#eu2').checked }));
    return;
  }
  if (part === 'comment') {
    const m = modal(`${head('첫 댓글 변경')}<textarea class="input" id="et" style="min-height:200px">${esc(pub.comment_text || '')}</textarea>
      <div class="row between" style="margin-top:6px"><span class="hint">[광고] 표시·쿠팡 링크·공정위 문구는 그대로 두세요. 링크만 바꾸려면 "쿠팡 링크 변경"이 편해요.</span><span class="hint" id="ec"></span></div>${foot()}`, { wide: true });
    const ta = m.el.querySelector('#et');
    counter(ta, m.el.querySelector('#ec'), info.max_post);
    m.el.querySelector('#es').onclick = (e) => busy(e.currentTarget, () => save(m, { comment_text: ta.value }));
    return;
  }
  if (part === 'link') {
    const m = modal(`${head('쿠팡 링크 변경')}
      <div class="field"><label>지금 링크</label><div class="mono" style="word-break:break-all">${info.link ? `<a href="${esc(info.link)}" target="_blank" rel="noopener">${esc(info.link)} ↗</a>` : '<span class="faint">글에서 쿠팡 링크를 찾지 못했어요</span>'}</div></div>
      <div class="field"><label>새 쿠팡파트너스 링크</label><input class="input" id="el" placeholder="https://link.coupang.com/a/…" autocomplete="off"></div>
      <div class="hint">쿠팡파트너스에서 만든 상품 링크를 넣으면 본문·댓글 속 링크를 모두 새 링크로 바꿔요.</div>${foot('링크 바꾸기')}`);
    const inp = m.el.querySelector('#el');
    inp.focus();
    m.el.querySelector('#es').onclick = (e) => busy(e.currentTarget, () => save(m, { link_url: inp.value.trim() }));
    return;
  }
  // 미디어: 이 상품의 미디어에서 고르기 (누른 순서대로, 영상은 맨 앞) + 새로 올리기
  let picked = pub.media_asset_ids.filter((x) => info.media.some((a) => a.id === x));
  const m = modal(`${head('미디어 변경')}
    <div class="hint" style="margin-bottom:8px">게시할 사진·영상을 누른 순서대로 골라요(영상은 맨 앞에 올라가요). Threads는 최대 20개까지예요.</div>
    <div id="eg"></div>
    <div class="row" style="margin-top:12px;gap:8px;flex-wrap:wrap"><input type="file" id="ef" multiple accept="image/*,video/mp4,video/quicktime" style="flex:1;min-width:200px"><button class="btn sm" id="eu" data-busy="올리는 중…">새로 올리기</button></div>
    <div class="hint">${info.link_mode ? '올린 원본은 Threads 규격으로 맞춰 저장해요.' : '직접 찍었거나 쓸 권리가 있는 사진·영상만 올려 주세요.'} 영상은 원래 소리를 빼고 무음 영상으로 바꿔 저장해요.</div>${foot()}`, { wide: true });
  const draw = () => {
    const g = m.el.querySelector('#eg');
    g.innerHTML = gridHtml(info.media, picked);
    g.querySelectorAll('[data-m]').forEach((b) => { b.onclick = () => { const x = Number(b.dataset.m); picked = picked.includes(x) ? picked.filter((y) => y !== x) : [...picked, x]; draw(); }; });
  };
  draw();
  m.el.querySelector('#eu').onclick = (e) => busy(e.currentTarget, async () => {
    const r = await uploadMedia(info, [...m.el.querySelector('#ef').files], () => api.get(`/publications/${id}/edit`));
    if (!r) return;
    info = { ...info, media: r.media };
    picked = [...picked.filter((x) => info.media.some((a) => a.id === x)), ...r.added];
    m.el.querySelector('#ef').value = '';
    draw();
    if (r.errs.length) m.el.querySelector('#ee').innerHTML = errorBox({ message: `${r.errs.length}개 올리지 못했어요`, detail: r.errs.join('\n') });
  });
  m.el.querySelector('#es').onclick = (e) => busy(e.currentTarget, () => save(m, { media_asset_ids: picked }));
}

// ── 삭제 후 다시 올리기 (플랫폼별): 지금 내용을 불러와 고친 뒤 올리고, 예전 게시물은 새 글이 준비되면 올리기 직전에 지운다 ──
const PNAME = { threads: 'Threads', instagram: '인스타그램', facebook: '페이스북' };
const PEMOJI = { threads: '🧵', instagram: '📸', facebook: '📘' };
async function openReupload(id, pre, reload) {
  const info = await api.get(`/publications/${id}/reupload`);
  const P = info.platforms;
  const order = ['threads', 'instagram', 'facebook'].filter((w) => P[w]);
  const ok = order.filter((w) => P[w].eligible);
  const sel = new Set(ok.includes(pre) ? [pre] : ok.slice(0, 1));
  const first = () => order.find((w) => sel.has(w)) || ok[0] || order[0];
  let picked = [...(P[first()]?.media_asset_ids || [])];
  let mediaTouched = false;
  let pvOn = false;
  let dial = null;
  const ig0 = P.instagram;
  const st = {
    th_post: P.threads.post_text || '', th_comment: P.threads.comment_text || '',
    ig_caption: ig0?.caption || '', ig_manual: false,
    // 영상 타이틀 (다시 올리는 플랫폼 공통 — 세 곳 같은 영상): 인스타그램 줄에 따로 쓴 것 → 예약의 것
    ig_title_on: !(ig0?.video_title === '' || (info.video?.title_source === 'manual' && !info.video?.title)), ig_title: typeof ig0?.video_title === 'string' && ig0.video_title ? ig0.video_title : info.video?.title || ig0?.reel_title || '',
    ig_title_edited: false, ig_style: normStyle(ig0?.video_title_style ? ig0.reel_title_style : info.video?.style || ig0?.reel_title_style), ig_style_picked: false, ig_emoji_open: false,
    ig_titles: ig0?.reel_titles || [], ig_sug: false, ig_sug_err: '',
    fb_post: P.facebook?.post_text || '', fb_edited: false, used: !!info.actually_used, when: 'now', at: toKstInput(null),
  };
  const fbLinked = P.facebook && P.facebook.post_text === P.threads.post_text; // 페이스북 본문 = Threads 본문이면 Threads 본문을 고칠 때 같이
  const m = modal(`<h2 style="margin-bottom:4px">삭제 후 다시 올리기</h2><div class="hint" style="margin-bottom:10px">${esc(info.product.title)} · 지금 올라간 글을 불러왔어요. 고칠 부분만 고쳐 주세요.</div><div id="rb"></div>
    <div id="re" style="margin-top:10px"></div><div class="row" style="justify-content:flex-end;margin-top:14px;gap:8px;flex-wrap:wrap"><button class="btn" data-close>닫기</button><button class="btn" id="rp">미리보기</button><button class="btn danger" id="rs">삭제 후 다시 올리기</button></div>`, { wide: true });
  const box = m.el.querySelector('#rb');
  const rowsOf = (ids) => ids.map((x) => info.media.find((a) => a.id === x)).filter(Boolean).map((a) => ({ ...a, url: `/api/assets/${a.id}/file` }));
  const mediaFor = (w) => rowsOf(mediaTouched ? picked : P[w].media_asset_ids);
  const hasVideo = () => order.filter((w) => sel.has(w)).some((w) => mediaFor(w).some((a) => a.asset_type === 'video'));
  const trk = info.video?.bgm?.on !== false ? info.video?.bgm?.track : null;
  const music = info.video?.bgm?.on === false ? '' : trk ? `${trk.title}${trk.creator ? ` — ${trk.creator}` : ''} · 무료 BGM (${trk.license === 'PDM' ? '퍼블릭 도메인' : trk.license || 'CC0'})` : '무료 배경음악 (올릴 때 상품 분위기로 골라 넣어요)';
  const vpv = () => ({ title: igTitle(), title_style: st.ig_style, hint: info.product?.title || '', music });
  const saveTime = () => { const d = box.querySelector('#rd'); if (d && dial) st.at = `${d.value}T${dial.get()}`; };
  const redraw = () => { saveTime(); const sc = m.el.scrollTop; draw(); m.el.scrollTop = sc; };
  const counters = () => {
    const c = (sel2, n, max) => { const e = box.querySelector(sel2); if (e) { e.textContent = `${n.toLocaleString()} / ${max.toLocaleString()}자`; e.style.color = n > max ? 'var(--bad)' : ''; } };
    c('#cTh', [...st.th_post].length, info.max_post);
    c('#cIg', [...st.ig_caption].length, 2200);
  };
  const igTitle = () => (st.ig_title_on && hasVideo() ? (st.ig_title.trim() || info.video?.title || ig0?.reel_title || '') : '');
  const showPv = () => {
    const el = box.querySelector('#rpv');
    if (!el || !pvOn) return;
    const when = st.when === 'now' ? '방금' : '예약';
    const col = (label, inner) => `<div class="pv3-col"><div class="pv3-label">${label}</div>${inner}</div>`;
    const cols = [];
    if (sel.has('threads')) cols.push(col('🧵 스레드', threadsHtml({ username: P.threads.username, text: st.th_post, media: mediaFor('threads'), comment: st.th_comment, when, big: true, ...vpv() })));
    if (sel.has('instagram')) cols.push(col('📸 인스타그램', igHtml({ username: ig0.username, caption: st.ig_caption.replace(/\{번호\}/g, linkNoText(ig0.link_no)), comment: ig0.comment_text, media: mediaFor('instagram'), when, big: true, ...vpv() })));
    if (sel.has('facebook')) cols.push(col('📘 페이스북', fbHtml({ page: P.facebook.username, text: st.fb_post, comment: sel.has('threads') ? st.th_comment : P.threads.comment_text, media: mediaFor('facebook'), when, big: true, ...vpv() })));
    el.innerHTML = cols.length ? `<div class="pv3" style="margin-top:14px">${cols.join('')}</div><div class="hint" style="margin-top:6px">실제 화면과 글꼴·여백은 조금 다를 수 있어요.</div>` : '';
    bindSocialPreview(el);
    bindPreviewMedia(el);
  };
  const draw = () => {
    const ig = sel.has('instagram');
    box.innerHTML = `
      <div class="alert warn" style="margin-bottom:12px"><b>고른 플랫폼의 예전 게시물은 새 글이 준비된 뒤 올리기 직전에 지워요</b>좋아요·댓글·조회수는 되살릴 수 없어요. 예전 게시물을 지우지 못하면 같은 글이 두 개 남지 않게 새 글을 올리지 않고 멈춰요.</div>
      <div class="field" style="margin-bottom:14px"><label>다시 올릴 플랫폼</label><div class="stack" style="gap:6px">${order.map((w) => {
        const x = P[w];
        const why = x.eligible ? '' : x.reupload?.waiting_delete ? '다시 올리기를 기다리는 중' : `${x.status_label || x.status} — 올라간 글만 다시 올릴 수 있어요`;
        return `<label class="row" style="gap:6px;flex-wrap:wrap;${x.eligible ? '' : 'opacity:.55'}"><input type="checkbox" data-w="${w}" ${sel.has(w) ? 'checked' : ''} ${x.eligible ? '' : 'disabled'}> ${PEMOJI[w]} <b>${PNAME[w]}</b> <span class="faint">${esc(x.account || '')}</span>${why ? ` <span class="hint">(${esc(why)})</span>` : ''}${x.permalink ? ` <a href="${esc(x.permalink)}" target="_blank" rel="noopener" class="hint">지금 글 ↗</a>` : ''}</label>`;
      }).join('')}</div></div>
      ${sel.size ? `
      <div class="field"><label>사진·영상 <span class="hint">${mediaTouched ? '· 고른 플랫폼 모두 이 미디어로 올라가요' : '· 바꾸지 않으면 플랫폼마다 지금 미디어 그대로'}</span></label>
        <div id="rg"></div>
        <div class="row" style="margin-top:8px;gap:8px;flex-wrap:wrap"><input type="file" id="rf" multiple accept="image/*,video/mp4,video/quicktime" style="flex:1;min-width:200px"><button class="btn sm" id="ru" data-busy="올리는 중…">새로 올리기</button></div>
        <div class="hint" style="margin-bottom:12px">누른 순서대로 올라가요(영상은 맨 앞). 세 곳 모두 인스타그램처럼 영상이 있으면 첫 영상 하나, 아니면 사진 10장까지 올려요. 영상은 원래 소리를 빼고, 올릴 때 무료 배경음악을 넣어요.</div></div>
      ${hasVideo() ? `<div class="card" style="margin-bottom:10px"><b>🎬 영상 타이틀</b> <span class="hint">다시 올리는 플랫폼 공통 · 영상 내내 · 끝에 이모지 하나</span>
        <div class="field" style="margin-top:8px;margin-bottom:0"><label class="row" style="gap:6px"><input type="checkbox" data-k="ig_title_on" ${st.ig_title_on ? 'checked' : ''}> 타이틀 넣기 (띠 없이 윤곽선)</label>${st.ig_title_on ? `<textarea class="input" data-k="ig_title" rows="2" maxlength="44" placeholder="비우면 자동: ${esc(info.video?.title || ig0?.reel_title || '')}">${esc(st.ig_title)}</textarea>${hookTitleRow(st.ig_titles, st.ig_title.trim() || info.video?.title || '', { busy: st.ig_sug, err: st.ig_sug_err })}${styleControls(st.ig_style, { emoji: { text: st.ig_title.trim() || info.video?.title || '', open: st.ig_emoji_open } })}` : ''}
        <div class="hint" style="margin-top:6px">배경음악은 처음 예약 때 설정 그대로 넣어요${music ? ` (${esc(music)})` : ''}.</div></div></div>` : ''}
      ${sel.has('threads') ? `<div class="card" style="margin-bottom:10px"><b>🧵 Threads</b>
        <div class="field" style="margin-top:8px"><label>본문 <span class="hint" id="cTh"></span></label><textarea class="input" data-k="th_post" style="min-height:120px">${esc(st.th_post)}</textarea></div>
        <div class="field" style="margin-bottom:0"><label>첫 댓글 <span class="hint">[광고] 표시·쿠팡 링크·공정위 문구는 그대로 두세요</span></label><textarea class="input" data-k="th_comment" style="min-height:100px">${esc(st.th_comment)}</textarea></div></div>` : ''}
      ${ig ? `<div class="card" style="margin-bottom:10px"><b>📸 인스타그램</b> <span class="hint">프로필링크 ${linkNoText(ig0.link_no)}번 그대로 (인포크 등록도 그대로)</span>
        <div class="field" style="margin-top:8px"><label>본문 <span class="hint" id="cIg"></span></label><textarea class="input" data-k="ig_caption" style="min-height:200px">${esc(st.ig_caption)}</textarea></div>
        <label class="row hint" style="gap:6px"><input type="checkbox" data-k="ig_manual" ${st.ig_manual ? 'checked' : ''}> 인스타그램 앱에서 예전 게시물을 이미 지웠어요 (자동 삭제를 건너뛰어요)</label>
        <div class="hint" style="margin-top:4px">인스타그램은 API로 게시물을 지우지 못할 수 있어요. 그러면 올리기 전에 멈추고 "앱에서 지웠어요 · 올리기" 버튼이 생겨요.</div></div>` : ''}
      ${sel.has('facebook') ? `<div class="card" style="margin-bottom:10px"><b>📘 페이스북</b> <span class="hint">첫 댓글은 Threads 첫 댓글(쿠팡 링크) 그대로</span>
        <div class="field" style="margin-top:8px;margin-bottom:0"><label>본문</label><textarea class="input" data-k="fb_post" style="min-height:110px">${esc(st.fb_post)}</textarea></div></div>` : ''}
      <label class="row hint" style="gap:6px;margin-bottom:10px"><input type="checkbox" data-k="used" ${st.used ? 'checked' : ''}> 이 상품을 실제로 사용해 봤어요 (체크하지 않으면 써 본 것처럼 쓴 표현은 올릴 수 없어요 — 공정위 추천·보증 심사지침)</label>
      <div class="field"><label>올리는 시간 (KST)</label><div class="row" style="gap:14px;flex-wrap:wrap"><label class="row" style="gap:6px"><input type="radio" name="rw" value="now" ${st.when === 'now' ? 'checked' : ''}> 지금 바로</label><label class="row" style="gap:6px"><input type="radio" name="rw" value="later" ${st.when === 'later' ? 'checked' : ''}> 예약</label></div>
        ${st.when === 'later' ? `<div class="grid grid-2" style="margin-top:8px"><div class="field"><label>날짜</label><input class="input" type="date" id="rd" value="${st.at.slice(0, 10)}"></div><div class="field"><label>시간 (0~23시)</label><div id="rt"></div></div></div>` : ''}</div>
      <div id="rpv"></div>` : '<div class="alert info">다시 올릴 수 있는 플랫폼이 없어요. 올라간 글(게시 완료)만 다시 올릴 수 있어요.</div>'}`;
    bind();
  };
  const bind = () => {
    box.querySelectorAll('[data-w]').forEach((c) => { c.onchange = () => { if (c.checked) sel.add(c.dataset.w); else sel.delete(c.dataset.w); if (!mediaTouched) picked = [...(P[first()]?.media_asset_ids || [])]; redraw(); }; });
    box.querySelectorAll('textarea[data-k]').forEach((t) => {
      t.oninput = () => {
        const k = t.dataset.k;
        st[k] = t.value;
        if (k === 'ig_title') st.ig_title_edited = true;
        if (k === 'fb_post') st.fb_edited = true;
        if (k === 'th_post' && fbLinked && !st.fb_edited) { st.fb_post = t.value; const f = box.querySelector('textarea[data-k=fb_post]'); if (f) f.value = t.value; }
        counters();
        showPv();
      };
    });
    box.querySelectorAll('input[type=checkbox][data-k]').forEach((c) => { c.onchange = () => { st[c.dataset.k] = c.checked; if (c.dataset.k === 'ig_title_on') { st.ig_title_edited = true; redraw(); } else showPv(); }; });
    box.querySelectorAll('input[name=rw]').forEach((r) => { r.onchange = () => { saveTime(); st.when = r.value; redraw(); }; });
    bindStyleControls(box, () => st.ig_style, (v) => { st.ig_style = v; st.ig_style_picked = true; redraw(); }, ({ emoji, style, toggle }) => {
      if (toggle) { st.ig_emoji_open = !st.ig_emoji_open; redraw(); return; }
      st.ig_title = setTailEmoji(st.ig_title.trim() || info.video?.title || '', emoji); st.ig_title_edited = true;
      if (style) { st.ig_style = style; st.ig_style_picked = true; }
      if (emoji) st.ig_emoji_open = false;
      redraw();
    });
    bindHookTitleRow(box, () => st.ig_titles, {
      onPick: (t) => { st.ig_title = t; st.ig_title_edited = true; redraw(); },
      onMore: async () => {
        if (st.ig_sug) return;
        st.ig_sug = true; st.ig_sug_err = ''; redraw();
        try {
          const r = await api.run(`/products/${info.product.id}/reel-titles`, { actually_used: st.used, avoid: st.ig_titles.map((t) => t.text) });
          st.ig_titles = r.titles || [];
          if (r.reel_title) { st.ig_title = r.reel_title; st.ig_title_edited = true; }
        } catch (x) { st.ig_sug_err = errorBox(x); }
        st.ig_sug = false; redraw();
      },
    });
    const g = box.querySelector('#rg');
    if (g) {
      g.innerHTML = gridHtml(info.media, picked);
      g.querySelectorAll('[data-m]').forEach((b) => { b.onclick = () => { const x = Number(b.dataset.m); picked = picked.includes(x) ? picked.filter((y) => y !== x) : [...picked, x]; mediaTouched = true; redraw(); }; });
    }
    const up = box.querySelector('#ru');
    if (up) {
      up.onclick = (e) => busy(e.currentTarget, async () => {
        const r = await uploadMedia(info, [...box.querySelector('#rf').files], () => api.get(`/publications/${id}/edit`));
        if (!r) return;
        info.media = r.media;
        if (r.added.length) { picked = [...picked.filter((x) => info.media.some((a) => a.id === x)), ...r.added]; mediaTouched = true; }
        redraw();
        if (r.errs.length) m.el.querySelector('#re').innerHTML = errorBox({ message: `${r.errs.length}개 올리지 못했어요`, detail: r.errs.join('\n') });
      });
    }
    dial = st.when === 'later' && box.querySelector('#rt') ? timeDial(box.querySelector('#rt'), { value: st.at.slice(11, 16) }) : null;
    counters();
    showPv();
  };
  draw();
  m.el.querySelector('#rp').onclick = (e) => { pvOn = !pvOn; e.currentTarget.textContent = pvOn ? '미리보기 닫기' : '미리보기'; const el = box.querySelector('#rpv'); if (el && !pvOn) el.innerHTML = ''; showPv(); if (pvOn) box.querySelector('#rpv')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  m.el.querySelector('#rs').onclick = (e) => busy(e.currentTarget, async () => {
    const out = m.el.querySelector('#re');
    out.innerHTML = '';
    if (!sel.size) { out.innerHTML = errorBox({ message: '다시 올릴 플랫폼을 골라 주세요.' }); return; }
    saveTime();
    const at = st.when === 'later' ? fromKstInput(st.at) : null;
    const names = order.filter((w) => sel.has(w)).map((w) => PNAME[w]).join('·');
    if (!(await confirmBox(`${names}의 예전 게시물을 지우고 고친 글로 다시 올릴까요?\n${at ? `${dt(at)} (KST)에` : '지금 바로'} 새 글이 준비되면 예전 게시물을 지우고 올려요.\n좋아요·댓글·조회수는 되살릴 수 없어요.`, { ok: '삭제 후 다시 올리기', danger: true }))) return;
    const body = { platforms: order.filter((w) => sel.has(w)), actually_used: st.used, scheduled_at: at };
    if (mediaTouched) body.media_asset_ids = picked;
    if (sel.has('threads')) body.threads = { post_text: st.th_post, comment_text: st.th_comment };
    if (sel.has('instagram')) body.instagram = { caption: st.ig_caption, deleted_manually: st.ig_manual };
    // 영상 타이틀 (고친 것만, 다시 올리는 플랫폼 모두에): 끄면 '' · 비우면 null(자동)
    if (hasVideo() && (st.ig_title_edited || st.ig_style_picked)) body.video = { ...(st.ig_title_edited ? { title: st.ig_title_on ? (st.ig_title.trim() || null) : '' } : {}), ...(st.ig_title_on && st.ig_style_picked ? { style: st.ig_style } : {}) };
    if (sel.has('facebook')) body.facebook = { post_text: st.fb_post };
    try {
      await api.post(`/publications/${id}/reupload`, body);
      m.close();
      toast(at ? '다시 올리기를 예약했어요. 그 시간에 새 글이 준비되면 예전 게시물을 지우고 올려요.' : '다시 올리기를 시작했어요. 새 글이 준비되면 예전 게시물을 지우고 올려요.', '', { ms: 7000 });
      reload();
    } catch (x) { out.innerHTML = errorBox(x); }
  });
}

// ── 미리보기: Threads에 올라갔을 때 모습 ──
async function openPreview(id) {
  const pv = await api.get(`/publications/${id}/preview`);
  // 영상이면 세 곳 같은 영상 (타이틀·끝 이모지·배경음악)
  const v = pv.video;
  const tr = v?.bgm?.on !== false ? v?.bgm?.track : null;
  const music = !v || v.bgm?.on === false ? '' : tr ? `${tr.title}${tr.creator ? ` — ${tr.creator}` : ''} · 무료 BGM (${tr.license === 'PDM' ? '퍼블릭 도메인' : tr.license || 'CC0'})` : '무료 배경음악 (올릴 때 상품 분위기로 골라 넣어요)';
  const vv = v ? { title: v.title, title_style: v.style, hint: pv.product_title || '', music } : {};
  const w = new Date(pv.scheduled_at);
  const when = pv.status === 'published' ? '게시됨' : Number.isNaN(w.getTime()) ? '예약' : `${new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(w)} 예약`;
  const kids = (pv.platforms || []).filter((k) => k.status !== 'cancelled');
  const m = modal(`<div class="row between" style="margin-bottom:10px;gap:8px"><div style="min-width:0"><h2 style="margin:0">미리보기</h2><div class="hint">${esc(pv.product_title)} · ${esc(pv.account_label || (pv.username ? `@${pv.username}` : '연결된 Threads 계정 없음'))}${pv.account_default ? ' (기본 계정으로 올라가요)' : ''}</div></div>${statusBadge(pv.status, pv.status_label)}</div>
    <div id="pvBox" ${kids.length ? 'class="pv3"' : ''}></div>
    ${pv.media_note ? `<div class="hint" style="margin-bottom:6px">${esc(pv.media_note)}</div>` : ''}
    <div class="hint" style="margin-top:10px">실제 Threads 화면과 글꼴·여백은 조금 다를 수 있어요. 사진을 누르면 크게 봐요.${v ? ' 영상은 원래 소리를 빼고 타이틀·배경음악을 넣은 같은 영상으로 세 곳에 올라가요 (인스타그램은 인스타그램 음악을 쓸 수 있으면 그 음악으로).' : ''}${pv.permalink ? ` · <a href="${esc(pv.permalink)}" target="_blank" rel="noopener">실제 게시물 열기 ↗</a>` : ''}</div>
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>닫기</button></div>`, { cls: kids.length ? 'preview-modal wide3' : 'preview-modal' });
  const box = m.el.querySelector('#pvBox');
  const th = threadsHtml({ username: pv.username, text: pv.post_text, media: pv.media, comment: pv.comment_text, commentImg: pv.comment_image, when, big: true, ...vv });
  if (!kids.length) box.innerHTML = th;
  else {
    // 함께 올리는 인스타그램·페이스북도 나란히 (모바일은 옆으로 넘겨 보기)
    const col = (label, inner) => `<div class="pv3-col"><div class="pv3-label">${label}</div>${inner}</div>`;
    const ig = kids.find((k) => k.platform === 'instagram');
    const fb = kids.find((k) => k.platform === 'facebook');
    const st = (k) => ` ${statusBadge(k.status, k.status_label)}${k.permalink ? ` <a href="${esc(k.permalink)}" target="_blank" rel="noopener">게시물 ↗</a>` : ''}`;
    box.innerHTML = [
      col(`🧵 스레드 ${statusBadge(pv.status, pv.status_label)}`, th),
      ig ? col(`📸 인스타그램 <span class="faint">${esc(ig.account_label || (ig.account_username ? `@${ig.account_username}` : ig.account_name || ''))}${ig.link_no ? ` · 프로필링크 ${linkNoText(ig.link_no)}` : ''}</span>${st(ig)}`,
        igHtml({ username: ig.account_username || ig.account_name, caption: ig.caption, comment: ig.comment_text, media: ig.media || pv.media, when, big: true, ...vv, title: ig.reel_title, title_style: ig.reel_title_style,
          music: ig.ig_audio ? `인스타그램 음악 · ${ig.ig_audio.title}${ig.ig_audio.artist ? ` — ${ig.ig_audio.artist}` : ''}` : vv.music })) : '',
      fb ? col(`📘 페이스북 <span class="faint">${esc(fb.account_label || fb.account_name || '')}</span>${st(fb)}`,
        fbHtml({ page: fb.account_name || fb.account_label, text: fb.post_text || pv.post_text, comment: pv.comment_text, media: fb.media || pv.media, when, big: true, ...vv, ...(typeof fb.video_title === 'string' ? { title: fb.video_title } : {}) })) : '',
    ].join('');
    bindSocialPreview(box);
  }
  bindPreviewMedia(box);
}
