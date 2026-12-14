import { api, esc, dt, errorBox, busy, toast, empty, statusBadge, confirmBox, modal, toKstInput, fromKstInput, timeDial, timeSuggestions } from '../core.js';
import { threadsHtml, bindPreviewMedia } from '../threadsPreview.js';

const EDIT_BTNS = [['media', '미디어 변경'], ['post', '본문 변경'], ['comment', '댓글 변경'], ['link', '쿠팡 링크 변경']];
/** 고칠 수 있는 항목 (서버 publisher.editableParts 와 같은 기준) */
const partsOf = (x) => (x.platform_post_id ? (x.publication_status === 'comment_failed' ? ['comment', 'link'] : []) : (['scheduled', 'failed'].includes(x.publication_status) ? ['media', 'post', 'comment', 'link', 'time', 'account'] : []));
const fullEditable = (x) => partsOf(x).includes('post');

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
    el.querySelectorAll('[data-act]').forEach((b) => { b.onclick = (e) => { e.preventDefault(); act(b); }; });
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
    ${x.platform_post_id ? `<div class="hint" style="margin-top:6px">게시 ID <span class="mono">${esc(x.platform_post_id)}</span>${x.comment_id ? ` · 댓글 ID <span class="mono">${esc(x.comment_id)}</span>` : ''} ${x.permalink ? `· <a href="${esc(x.permalink)}" target="_blank" rel="noopener">게시물 열기 ↗</a>` : ''}</div>` : ''}
    <div class="row" style="margin-top:10px">
      <button class="btn sm" data-act="preview" data-id="${x.id}">미리보기</button>
      ${fullEditable(x) ? `<button class="btn sm primary" data-act="full" data-id="${x.id}">전체 수정</button>` : ''}
      ${x.publication_status === 'scheduled' ? `<button class="btn sm" data-act="resched" data-id="${x.id}" data-at="${x.scheduled_at}">시간 변경</button>` : ''}
      ${EDIT_BTNS.filter(([k]) => partsOf(x).includes(k)).map(([k, label]) => `<button class="btn sm" data-act="edit" data-part="${k}" data-id="${x.id}">${label}</button>`).join('')}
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
    if (!info.media.length) { g.innerHTML = '<div class="alert info">고를 수 있는 미디어가 없어요. 새로 올려 주세요.</div>'; return; }
    g.innerHTML = `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px">${info.media.map((a) => {
      const n = picked.indexOf(a.id) + 1;
      return `<button type="button" data-m="${a.id}" style="position:relative;padding:0;border:2px solid ${n ? 'var(--brand)' : 'var(--border)'};border-radius:10px;overflow:hidden;background:#000;aspect-ratio:3/4;cursor:pointer">
        ${a.thumb_url ? `<img src="${esc(a.thumb_url)}" alt="" loading="lazy" style="width:100%;height:100%;object-fit:cover;opacity:${n ? 1 : 0.55}">` : '<span class="hint">미리보기 없음</span>'}
        ${a.asset_type === 'video' ? `<span style="position:absolute;left:4px;bottom:4px;font-size:11px;background:rgba(0,0,0,.7);color:#fff;padding:1px 5px;border-radius:4px">▶ ${Math.round(a.duration || 0)}초</span>` : ''}
        ${a.ai_generated ? '<span style="position:absolute;right:4px;bottom:4px;font-size:11px;background:rgba(0,0,0,.7);color:#fff;padding:1px 5px;border-radius:4px">AI</span>' : ''}
        ${n ? `<span style="position:absolute;left:4px;top:4px;min-width:22px;height:22px;border-radius:11px;background:var(--brand);color:#fff;font-weight:700;font-size:12px;display:flex;align-items:center;justify-content:center">${n}</span>` : ''}</button>`;
    }).join('')}</div><div class="hint" style="margin-top:6px">${picked.length}개 골랐어요</div>`;
    g.querySelectorAll('[data-m]').forEach((b) => { b.onclick = () => { const x = Number(b.dataset.m); picked = picked.includes(x) ? picked.filter((y) => y !== x) : [...picked, x]; draw(); }; });
  };
  draw();
  m.el.querySelector('#eu').onclick = (e) => busy(e.currentTarget, async () => {
    const files = [...m.el.querySelector('#ef').files];
    if (!files.length) { toast('올릴 파일을 골라 주세요.', 'warn'); return; }
    const before = new Set(info.media.map((a) => a.id));
    const errs = [];
    for (const f of files) {
      try {
        if (info.link_mode) await api.upload(`/products/${info.product.id}/link/upload`, f, { timeoutMs: 20 * 60000 });
        else await api(`/products/${info.product.id}/assets/upload?rights=owned`, { method: 'POST', raw: f, headers: { 'content-type': 'application/octet-stream' } });
      } catch (x) { errs.push(`${f.name}: ${x.message}`); }
    }
    info = await api.get(`/publications/${id}/edit`);
    picked = [...picked.filter((x) => info.media.some((a) => a.id === x)), ...info.media.filter((a) => !before.has(a.id) && !a.frame_of).map((a) => a.id)];
    m.el.querySelector('#ef').value = '';
    draw();
    if (errs.length) m.el.querySelector('#ee').innerHTML = errorBox({ message: `${errs.length}개 올리지 못했어요`, detail: errs.join('\n') });
  });
  m.el.querySelector('#es').onclick = (e) => busy(e.currentTarget, () => save(m, { media_asset_ids: picked }));
}

// ── 미리보기: Threads에 올라갔을 때 모습 ──
async function openPreview(id) {
  const pv = await api.get(`/publications/${id}/preview`);
  const w = new Date(pv.scheduled_at);
  const when = pv.status === 'published' ? '게시됨' : Number.isNaN(w.getTime()) ? '예약' : `${new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(w)} 예약`;
  const m = modal(`<div class="row between" style="margin-bottom:10px;gap:8px"><div style="min-width:0"><h2 style="margin:0">미리보기</h2><div class="hint">${esc(pv.product_title)} · ${esc(pv.account_label || (pv.username ? `@${pv.username}` : '연결된 Threads 계정 없음'))}${pv.account_default ? ' (기본 계정으로 올라가요)' : ''}</div></div>${statusBadge(pv.status, pv.status_label)}</div>
    <div id="pvBox"></div>
    <div class="hint" style="margin-top:10px">실제 Threads 화면과 글꼴·여백은 조금 다를 수 있어요. 사진을 누르면 크게 봐요. 영상은 소리 트랙까지 무음인 영상으로 올라가요.${pv.permalink ? ` · <a href="${esc(pv.permalink)}" target="_blank" rel="noopener">실제 게시물 열기 ↗</a>` : ''}</div>
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>닫기</button></div>`, { cls: 'preview-modal' });
  const box = m.el.querySelector('#pvBox');
  box.innerHTML = threadsHtml({ username: pv.username, text: pv.post_text, media: pv.media, comment: pv.comment_text, commentImg: pv.comment_image, when, big: true });
  bindPreviewMedia(box);
}
