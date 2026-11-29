import { api, esc, dt, errorBox, busy, toast, empty, statusBadge, confirmBox, modal, toKstInput, fromKstInput } from '../core.js';

export async function render({ el, setTitle }) {
  setTitle('예약 관리');
  let filter = 'active';
  let poll = null;
  const load = async () => {
    const { items } = await api.get('/publications');
    const groups = {
      active: items.filter((x) => ['scheduled', 'publishing', 'waiting_media'].includes(x.publication_status)),
      attention: items.filter((x) => ['failed', 'verify_needed', 'comment_failed'].includes(x.publication_status)),
      done: items.filter((x) => ['published', 'cancelled'].includes(x.publication_status)),
    };
    const list = groups[filter];
    el.innerHTML = `
      <div class="page-head"><div><h1>예약 관리</h1><p>모든 시간은 한국 표준시(KST) 기준입니다. 게시 실패 시 파일과 컨테이너를 보존하고 중복 게시 없이 재시도합니다.</p></div><a class="btn" href="#/daily">자동 일상글 →</a></div>
      <div class="tabs"><button data-f="active" class="${filter === 'active' ? 'active' : ''}">예약·진행 (${groups.active.length})</button>
        <button data-f="attention" class="${filter === 'attention' ? 'active' : ''}">확인 필요 (${groups.attention.length})</button>
        <button data-f="done" class="${filter === 'done' ? 'active' : ''}">완료·취소 (${groups.done.length})</button></div>
      ${list.length ? `<div class="stack">${list.map(card).join('')}</div>` : empty('해당하는 게시가 없습니다.')}`;
    el.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => { filter = b.dataset.f; load(); }; });
    el.querySelectorAll('[data-act]').forEach((b) => { b.onclick = () => act(b); });
    if (groups.active.length && !poll) poll = setInterval(load, 8000);
    if (!groups.active.length && poll) { clearInterval(poll); poll = null; }
  };
  const card = (x) => `<div class="card">
    <div class="row between"><div style="min-width:0"><a href="#/create/${x.product_id}/publish" style="font-weight:700;color:inherit">${esc(x.product_title)}</a>
      <div class="hint">${dt(x.scheduled_at)}${x.account_username ? ` · ${esc(x.account_label || `@${x.account_username}`)}` : ''} · 미디어 ${x.media_asset_ids.length}개 · 시도 ${x.attempts}회</div></div>${statusBadge(x.publication_status, x.status_label)}</div>
    <div style="white-space:pre-wrap;font-size:13.5px;margin-top:8px;max-height:80px;overflow:hidden;color:var(--muted)">${esc(x.post_text)}</div>
    ${x.last_error_message ? `<div class="alert ${x.publication_status === 'verify_needed' ? 'warn' : 'bad'}" style="margin-top:8px">${esc(x.last_error_message)}<div class="code">${esc(x.last_error_code || '')}</div></div>` : ''}
    ${x.platform_post_id ? `<div class="hint" style="margin-top:6px">게시 ID <span class="mono">${esc(x.platform_post_id)}</span>${x.comment_id ? ` · 댓글 ID <span class="mono">${esc(x.comment_id)}</span>` : ''} ${x.permalink ? `· <a href="${esc(x.permalink)}" target="_blank" rel="noopener">게시물 열기 ↗</a>` : ''}</div>` : ''}
    <div class="row" style="margin-top:10px">
      ${x.publication_status === 'scheduled' ? `<button class="btn sm" data-act="resched" data-id="${x.id}" data-at="${x.scheduled_at}">시간 변경</button>` : ''}
      ${['scheduled', 'failed'].includes(x.publication_status) ? `<button class="btn sm danger" data-act="cancel" data-id="${x.id}">예약 취소</button>` : ''}
      ${['failed', 'comment_failed'].includes(x.publication_status) ? `<button class="btn sm primary" data-act="retry" data-id="${x.id}">${x.publication_status === 'comment_failed' ? '댓글만 재시도' : '재시도'}</button>` : ''}
      ${x.publication_status === 'verify_needed' ? `<button class="btn sm primary" data-act="yes" data-id="${x.id}">Threads에 게시되어 있음</button><button class="btn sm" data-act="no" data-id="${x.id}">게시되지 않음 → 다시 게시</button>` : ''}
    </div></div>`;
  async function act(b) {
    const idv = b.dataset.id;
    try {
      if (b.dataset.act === 'cancel') { if (!(await confirmBox('예약을 취소할까요?', { ok: '예약 취소', danger: true }))) return; await api.post(`/publications/${idv}/cancel`); }
      if (b.dataset.act === 'retry') await busy(b, () => api.post(`/publications/${idv}/retry`));
      if (b.dataset.act === 'yes') { const url = prompt('확인한 게시물 주소(선택)') || ''; await api.post(`/publications/${idv}/resolve`, { published: true, post_url: url }); }
      if (b.dataset.act === 'no') { if (!(await confirmBox('Threads 프로필에서 게시되지 않은 것을 확인했나요? 다시 게시합니다.'))) return; await api.post(`/publications/${idv}/resolve`, { published: false }); }
      if (b.dataset.act === 'resched') {
        const m = modal(`<h2 style="margin-bottom:12px">게시 시간 변경 (KST)</h2><input class="input" type="datetime-local" id="nt" value="${toKstInput(b.dataset.at)}"><div id="me"></div><div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" data-close>닫기</button><button class="btn primary" id="sv">저장</button></div>`);
        m.el.querySelector('#sv').onclick = async () => {
          try { await api.post(`/publications/${idv}/reschedule`, { scheduled_at: fromKstInput(m.el.querySelector('#nt').value) }); m.close(); load(); } catch (x) { m.el.querySelector('#me').innerHTML = errorBox(x); }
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
