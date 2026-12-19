// 쇼핑 스레드 만들기 — 상품 발견 → 쿠팡 매칭 → 미디어 불러오기(원본 링크·파일 첨부) → 글 작성 → 발행
import { api, esc, linkNoText, dt, ago, n, won, errorBox, busy, toast, modal, confirmBox, debounce, empty, icon, statusBadge, toKstInput, fromKstInput, timeDial, timeSuggestions } from '../core.js';
import { watermarkPanel, watermarkNote } from '../watermark.js';
import { threadsHtml, bindPreviewMedia, openMedia } from '../threadsPreview.js';
import { igHtml, fbHtml, bindSocialPreview, videoPlusOne } from '../socialPreview.js';
import { normStyle, styleControls, bindStyleControls, nameLike, hookTitleRow, bindHookTitleRow } from '../reelStyle.js';
import { bgmState, bgmPayload, bgmLabel, loadBgm, bgmCard } from '../bgmPicker.js';

// 채널별 쿠팡파트너스 링크 (스레드 buyerthread · 인스타그램 buyerinsta · 페이스북 buyerfacebook)
const CH_LABEL = [['threads', '스레드'], ['instagram', '인스타그램'], ['facebook', '페이스북']];
const BASE_STEPS = [
  { id: 'discover', label: '상품 발견' },
  { id: 'match', label: '쿠팡 매칭' },
  { id: 'media', label: '미디어 추가' },
  { id: 'write', label: '글 작성' },
  { id: 'publish', label: '발행' },
];
const STAGE_TO_STEP = { match: 'match', assets: 'media', produce: 'media', edit: 'media', write: 'write', schedule: 'publish', done: 'publish' };
const STEP_TO_STAGE = { match: 'match', media: 'produce', write: 'write', publish: 'schedule' };
const RIGHTS = { unverified: '권리 미확인', owned: '직접 촬영·소유', licensed: '사용 허락 받음', supplier: '제조사·판매처 제공' };
const VERDICT = { same: ['ok', '동일 상품'], review: ['warn', '추가 확인 필요'], different: ['bad', '불일치'], unchecked: ['', '미판정'] };
const VIEW_BADGE = { visible: ['ok', '실물 사진'], packaging: ['bad', '상자 사진 · 선택 불가'], unclear: ['bad', '상품 모습 불명 · 선택 불가'], no_image: ['bad', '사진 없음 · 선택 불가'], unavailable: ['', '사진 확인 필요'] };

export async function render(ctx) {
  const { params, setTitle } = ctx;
  setTitle('쇼핑 스레드 만들기');
  // 이 화면 전용 영역: 다른 상품·화면으로 넘어간 뒤 이 화면의 늦은 처리가 새 화면을 건드리지 않게 한다
  ctx.el.innerHTML = '<div class="page-root"><div class="card"><div class="skeleton" style="width:40%"></div><div class="skeleton" style="margin-top:10px"></div></div></div>';
  const el = ctx.el.firstElementChild;
  const id = params.id ? Number(params.id) : null;
  let data = id ? await api.get(`/products/${id}`) : null;
  const [conn, accRes] = await Promise.all([api.get('/connections'), api.get('/threads-accounts').catch(() => ({ items: [] }))]);
  if (!el.isConnected) return undefined; // 불러오는 사이 다른 화면으로 이동함
  const accounts = accRes.items || [];
  const p = () => data?.product;
  // 샤오홍슈·도우인 링크로 만든 상품: 3단계는 가져온 원본을 확인하는 '소재 확인'
  const LINK = !!id && p()?.options?.source_mode === 'link';
  const STEPS = LINK ? BASE_STEPS.map((s) => (s.id === 'media' ? { ...s, label: '소재 확인' } : s)) : BASE_STEPS;
  let step = params.step && STEPS.some((s) => s.id === params.step) ? params.step : (id ? STAGE_TO_STEP[p().stage] || 'match' : 'discover');
  if (id && step === 'discover') step = 'match';
  const curIdx = STEPS.findIndex((s) => s.id === step);
  // 샤오홍슈 검색어: 쿠팡 매칭·미디어 찾기 단계 내내 상품 카드 아래에 보여 준다
  const xhsShow = !!id && (step === 'match' || step === 'media');
  const reachedIdx = id ? STEPS.findIndex((s) => s.id === (STAGE_TO_STEP[p().stage] || 'match')) : 0;
  document.body.classList.add('has-actionbar');
  document.body.classList.toggle('in-product', !!id); // 모바일: 상품 작업 중에는 하단 탭 대신 단계 버튼만

  // 게시 계정: 마지막으로 고른 계정 → 기본 계정
  let savedAcc = null;
  try { savedAcc = Number(localStorage.getItem('ta.publish.account')) || null; } catch { savedAcc = null; }
  const prodAcc = Number(p()?.options?.account_id) || null;
  const acc0 = accounts.find((x) => x.id === prodAcc) || accounts.find((x) => x.id === savedAcc) || accounts.find((x) => x.is_default) || accounts[0] || null;
  const preview = { username: acc0?.username || '내 Threads 계정', account_id: acc0?.id || null, text: p()?.draft?.post_text || '', comment: p()?.draft?.comment_text || '', media: [] };
  // 예약 글 전체 수정 중 (예약 관리 → 전체 수정): 발행 단계의 "수정 저장"이 새 예약 대신 그 예약을 바꾼다
  let editJob = null;
  const eid = Number(p()?.draft?.editing_publication_id) || null;
  if (eid) {
    const info = await api.get(`/publications/${eid}/edit`).catch(() => null);
    if (info?.parts?.includes('post')) editJob = info.publication;
    else api.patch(`/products/${id}`, { draft: { editing_publication_id: null } }).catch(() => {}); // 이미 올라갔거나 취소된 예약
    if (!el.isConnected) return undefined;
  }

  el.innerHTML = `
    <div class="hero"><div><div class="hero-kicker">${icon('spark')} Threads × 쿠팡 파트너스</div><h1>쇼핑 스레드 만들기</h1><p>${LINK ? '샤오홍슈·도우인 원본 영상·사진을 가져오고, 쿠팡에서 같은 상품(없으면 가장 비슷한 상품)을 골라 글과 댓글을 만들어요.' : '상품을 찾고, 동일 상품으로 링크를 만들고, 원본 영상·사진과 글까지 한 번에 발행하세요.'}</p></div></div>
    <nav class="flow" aria-label="작업 단계">${STEPS.map((s, i) => {
    const can = i === 0 || (id && i <= Math.max(reachedIdx, curIdx));
    return `<a ${can ? `href="${i === 0 ? '#/create' : `#/create/${id}/${s.id}`}"` : ''} class="${i === curIdx ? 'current' : i < curIdx || (id && i <= reachedIdx) ? 'done' : ''} ${can ? '' : 'locked'}"><span class="num">${i + 1}</span><span class="lbl">${s.label}</span></a>`;
  }).join('')}</nav>
    <div class="create-grid">
      <section class="create-main">
        ${id ? productHead(p(), data.thread_cost, { xhs: xhsShow }) : ''}
        ${id && accounts.length ? `<div class="acc-switch" id="accSwitch"><span class="hint">작성 계정</span><div class="acc-pick">${accounts.map((a) => `<label><input type="radio" name="accsw" value="${a.id}" ${a.id === preview.account_id ? 'checked' : ''}>${esc(a.label || `@${a.username}`)}${a.status !== 'connected' ? ' <span class="badge warn">확인 필요</span>' : ''}</label>`).join('')}</div><a class="hint" href="#/connections">계정 관리</a></div>` : ''}
        ${editJob ? `<div class="alert info edit-banner" id="editBanner"><div style="min-width:0"><strong>✏️ 예약 글 수정 중</strong> · 원래 예약 ${esc(dt(editJob.scheduled_at))} KST${editJob.publication_status === 'failed' ? ' · 게시 실패한 글' : ''}<div class="hint" style="margin-top:2px">미디어·본문·댓글·계정·시간을 고친 뒤 발행 단계에서 <strong>수정 저장</strong>을 누르면 새 예약이 생기지 않고 이 예약이 바뀌어요.</div></div>
          <div class="row" style="gap:6px;flex:none">${step !== 'publish' ? `<a class="btn sm primary" href="#/create/${id}/publish">발행 단계로</a>` : ''}<button type="button" class="btn sm" data-stop-edit>수정 그만두기</button></div></div>` : ''}
        ${id ? '<div id="apBanner"></div>' : ''}
        <div id="stepBody"></div>
      </section>
      <aside class="create-side">
        <div class="card side-card"><div class="card-head"><h3>모바일 미리보기</h3><span class="badge" id="pvCount"></span></div><div id="preview"></div></div>
        <div class="card side-card"><div class="card-head"><h3>${icon('link')} 연결 상태</h3><a class="hint" href="#/connections">관리</a></div>
          <div class="stack" style="gap:6px">${[{ label: 'Threads 계정', status: accounts.some((x) => x.status === 'connected') ? 'connected' : accounts.length ? 'error' : 'not_configured', configured: accounts.length > 0 }, ...conn.items].map((c) => `<div class="row between" style="font-size:13.5px"><span>${esc(c.label.replace(' API', ''))}</span>${c.status === 'connected' ? '<b style="color:var(--ok)">연결 완료</b>' : c.status === 'error' ? '<b style="color:var(--bad)">오류</b>' : c.configured ? '<span class="faint">테스트 필요</span>' : '<span class="faint">미연결</span>'}</div>`).join('')}</div></div>
      </aside>
    </div>
    <div class="actionbar">
      ${curIdx > 0 ? `<a class="btn" href="${curIdx === 1 ? '#/create' : `#/create/${id}/${STEPS[curIdx - 1].id}`}">이전</a>` : '<a class="btn" href="#/drafts">작업 목록</a>'}
      <div class="grow" style="min-width:0"><div class="muted" id="abInfo"></div><div class="hint" id="nextWhy" style="color:var(--warn)"></div></div>
      ${curIdx > 0 && curIdx < STEPS.length - 1 ? `<button class="btn primary" id="nextBtn">다음: ${STEPS[curIdx + 1].label}</button>` : ''}
    </div>`;

  const drawHeadRaw = (opts) => { const h = el.querySelector('#productHead'); if (h && data) h.outerHTML = productHead(data.product, data.thread_cost, { xhs: xhsShow, ...opts }); };
  const env = {
    id, p, data: () => data, conn, accounts, body: el.querySelector('#stepBody'), abInfo: el.querySelector('#abInfo'),
    gate: { ok: () => true, msg: '', reason: null }, preview, editJob,
    reload: async () => { data = await api.get(`/products/${id}`); return data; },
    drawPreview: () => drawPreview(el.querySelector('#preview'), el.querySelector('#pvCount'), preview),
    drawHead: (opts) => { drawHeadRaw(opts); env.ensureXhs(); },
    /** 샤오홍슈 검색어 확보: 발굴에서 온 검색어를 이어받거나 쿠팡 상품명으로 한 번 만들어 저장 (force=다시 만들기) */
    ensureXhs: ({ force = false } = {}) => {
      const pr = p();
      const name = xhsName(pr);
      if (!xhsShow || !pr || !name) return;
      if (!force && (LINK || !xhsNeeded(pr) || XHS_UI.failed.get(id)?.name === name)) return;
      if (force) XHS_UI.failed.delete(id);
      const job = xhsRequest(id, force);
      drawHeadRaw();
      job.then((out) => {
        if (out.r) {
          if (out.r.reason) XHS_UI.failed.set(id, { name, message: out.r.message || '샤오홍슈 검색어를 만들지 못했어요.' });
          if (out.r.generated && !out.told) { out.told = true; toast(out.r.keywords?.length ? `샤오홍슈 검색어를 만들었어요${out.r.cost_krw ? ` (약 ${out.r.cost_krw}원)` : ''}.` : '샤오홍슈 검색어를 찾지 못했어요.'); }
        } else XHS_UI.failed.set(id, { name, message: out.e?.message || '샤오홍슈 검색어를 만들지 못했어요.' });
        if (!el.isConnected || !data?.product) return;
        if (out.r) data.product.attributes = { ...data.product.attributes, xhs_keywords: out.r.keywords || [], xhs_keywords_by: out.r.source || null, xhs_keywords_for: name, ...(out.r.reason ? {} : { xhs_keywords_at: new Date().toISOString() }) };
        drawHeadRaw();
        // 새로 만들었으면 이 스레드 비용 표시도 함께 갱신
        if (out.r?.generated) env.reload().then(() => { if (el.isConnected) drawHeadRaw(); }).catch(() => {});
      });
    },
    /** 작성 계정 전환: 이 글의 계정으로 저장 → 말투·미리보기·발행 계정이 함께 바뀐다 */
    setAccount: async (accId, { rerender = true } = {}) => {
      const a = accounts.find((x) => x.id === Number(accId));
      if (!a) return;
      preview.account_id = a.id; preview.username = a.username || preview.username;
      try { localStorage.setItem('ta.publish.account', String(a.id)); } catch { /* 저장 안 됨 */ }
      el.querySelectorAll('[name=accsw]').forEach((r) => { r.checked = Number(r.value) === a.id; });
      try { data = { ...data, product: (await api.patch(`/products/${id}`, { options: { account_id: a.id } })).product }; } catch (x) { toast(x.message, 'bad'); }
      env.drawPreview();
      toast(`작성 계정: ${a.label || `@${a.username}`}`);
      if (rerender && (step === 'write' || step === 'publish')) window.dispatchEvent(new HashChangeEvent('hashchange'));
    },
  };
  el.querySelectorAll('[name=accsw]').forEach((r) => { r.onchange = () => env.setAccount(r.value); });
  el.addEventListener('click', async (e) => {
    if (!e.target.closest('[data-stop-edit]')) return;
    if (!(await confirmBox('예약 글 수정을 그만둘까요? 예약은 원래 내용 그대로 남아요.', { ok: '수정 그만두기' }))) return;
    try { await api.patch(`/products/${id}`, { draft: { editing_publication_id: null } }); location.hash = '#/schedule'; } catch (x) { toast(x.message, 'bad'); }
  });
  el.addEventListener('click', (e) => {
    const kw = e.target.closest('[data-xhs]');
    if (kw) {
      navigator.clipboard.writeText(kw.dataset.xhs).then(() => toast(`"${kw.dataset.xhs}" 복사했어요. 샤오홍슈 검색창에 붙여 넣으세요.`), () => toast('복사하지 못했어요. 글자를 길게 눌러 복사하세요.', 'bad'));
      return;
    }
    if (e.target.closest('[data-xhs-redo]')) { env.ensureXhs({ force: true }); return; }
    const c = e.target.closest('[data-copy]');
    if (!c) return;
    navigator.clipboard.writeText(c.dataset.copy).then(() => toast('파트너스 링크를 복사했어요.'), () => toast('복사하지 못했어요. 링크를 길게 눌러 복사하세요.', 'bad'));
  });
  const next = el.querySelector('#nextBtn');
  const why = () => (env.gate.reason ? env.gate.reason() : '') || env.gate.msg || '이 단계를 먼저 완료하세요.';
  // 다음 버튼: 이 단계의 작업이 끝나야 활성화 (0.4초마다 상태 확인)
  const syncNext = () => {
    if (!next) return;
    const ok = !!env.gate.ok();
    next.classList.toggle('is-disabled', !ok);
    next.setAttribute('aria-disabled', String(!ok));
    const w = el.querySelector('#nextWhy');
    if (w) w.textContent = ok ? '' : why();
  };
  const gateTimer = next ? setInterval(() => { if (el.isConnected) syncNext(); else clearInterval(gateTimer); }, 400) : null;
  if (next) next.onclick = async () => {
    if (!env.gate.ok()) { toast(why(), 'bad'); return; }
    const ns = STEPS[curIdx + 1].id;
    const order = ['match', 'assets', 'produce', 'edit', 'write', 'schedule', 'done'];
    if (order.indexOf(p().stage) < order.indexOf(STEP_TO_STAGE[ns])) await api.patch(`/products/${id}`, { stage: STEP_TO_STAGE[ns] });
    location.hash = `#/create/${id}/${ns}`;
  };
  if (id) env.ensureXhs();
  if (id) await loadPreviewMedia(env);
  if (!el.isConnected) { if (gateTimer) clearInterval(gateTimer); return undefined; }
  env.drawPreview();
  env.link = LINK;
  // 3단계(미디어 추가)는 이제 원본 영상·사진을 불러오는 화면 하나다 (AI 영상·이미지 제작 화면 없음)
  const fn = { discover: stepDiscover, match: stepMatch, media: LINK ? stepLinkMedia : (e) => stepLinkMedia(e, { importMode: true }), write: stepWrite, publish: stepPublish }[step];
  const stepCleanup = await fn(env);
  syncNext();
  const apCleanup = id && el.isConnected ? mountPrep(el.querySelector('#apBanner'), env, step) : null;
  return () => { if (gateTimer) clearInterval(gateTimer); if (typeof stepCleanup === 'function') stepCleanup(); if (apCleanup) apCleanup(); };
}

/** 작업 목록 배지: 링크 상품 준비 상태 */
function prepBadge(d) {
  const attrs = typeof d.attributes === 'string' ? (() => { try { return JSON.parse(d.attributes); } catch { return {}; } })() : d.attributes || {};
  const st = attrs.link_prep;
  if (!st) return '';
  if (st.status === 'running' && st.resume_at && Date.parse(st.resume_at) > Date.now()) return '<span class="badge warn">⏸ 쿠팡 검색 대기</span>';
  if (st.status === 'running') return '<span class="badge">⏳ 준비 중</span>';
  if (st.status === 'failed') return '<span class="badge bad">⚠️ 준비 멈춤</span>';
  if (st.status === 'done' && !d.matched_candidate_id) return '<span class="badge warn">✋ 쿠팡 상품 고르기</span>';
  return '';
}
// ================= 링크 상품 준비 진행 (원본 소재 → 상품 식별 → 쿠팡 후보 비교) =================
/** 쿠팡 검색 시간당 한도로 잠시 멈춘 상태 (지금까지 찾은 후보는 보여줌) */
const prepWaiting = (st) => !!(st?.status === 'running' && st.resume_at && Date.parse(st.resume_at) > Date.now());
const hhmm = (iso) => { try { return new Date(iso).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false }); } catch { return ''; } };
const PREP_STEPS = [['media', '원본 확보'], ['identify', '상품 사진 추출·분석'], ['web', '이미지 역검색·웹 검색'], ['match', '쿠팡 후보 검증·파트너스 검색']];
function mountPrep(el, env, step) {
  if (!el || !env.link) return null;
  let timer = null;
  let last = env.p().attributes?.link_prep || null;
  const draw = () => {
    const st = env.p().attributes?.link_prep;
    if (!st || st.status === 'done') { el.innerHTML = ''; return; }
    if (prepWaiting(st)) {
      el.innerHTML = `<div class="ap-banner warn"><b>⏸ 쿠팡 검색 한도로 잠시 멈췄어요</b>
        <div class="hint" style="margin-top:6px">쿠팡파트너스 검색은 시간당 약 10번까지만 쓸 수 있어요. ${esc(hhmm(st.resume_at))}쯤 자동으로 이어서 찾아요. 지금까지 찾은 후보는 아래에서 바로 볼 수 있고, 같은 상품이 있으면 먼저 골라도 돼요.</div></div>`;
      return;
    }
    const i = PREP_STEPS.findIndex(([k]) => k === st.step);
    const run = st.status === 'running';
    el.innerHTML = `<div class="ap-banner ${run ? '' : 'warn'}">
      <div class="row between" style="gap:8px;flex-wrap:wrap"><b>${run ? '⏳ 원본을 가져오고 쿠팡 후보를 비교하는 중' : '⚠️ 준비가 멈췄어요'}</b>
        ${run ? '' : '<button class="btn sm primary" data-prep-retry data-busy="다시 시작…">다시 시도</button>'}</div>
      <ol class="ap-steps">${PREP_STEPS.map(([, l], k) => `<li class="${k < i ? 'done' : k === i ? (run ? 'now' : 'stuck') : ''}">${k < i ? '✓' : `${k + 1}/${PREP_STEPS.length}`} ${l}</li>`).join('')}</ol>
      ${run && st.phase ? `<div class="hint" style="margin-top:4px">지금: ${esc(st.phase)}</div>` : ''}
      <div class="hint" style="margin-top:6px">${st.error ? esc(st.error) : '다른 화면으로 가거나 창을 닫아도 서버에서 계속 진행돼요. 끝나면 쿠팡 후보를 일치도 순으로 보여드려요. 쿠팡 상품 선택·글 작성·발행은 직접 해요.'}</div>
    </div>`;
    const b = el.querySelector('[data-prep-retry]');
    if (b) b.onclick = () => busy(b, async () => {
      try { await api.post(`/products/${env.id}/link/prep`); await env.reload(); last = env.p().attributes?.link_prep || null; draw(); poll(); } catch (x) { toast(x.message, 'bad'); }
    });
  };
  const poll = () => {
    clearTimeout(timer);
    if (env.p().attributes?.link_prep?.status !== 'running') return;
    const slow = prepWaiting(env.p().attributes?.link_prep); // 한도 대기 중에는 천천히 확인
    timer = setTimeout(async () => {
      if (!el.isConnected) return;
      try { await env.reload(); } catch { /* 다음에 다시 */ }
      const st = env.p().attributes?.link_prep || {};
      if (st.status === 'done') {
        toast(env.p().matched_candidate_id ? '쿠팡에서 같은 상품을 찾아 골라 뒀어요. 확인해 주세요.' : '쿠팡 후보를 일치도 순으로 정리했어요. 골라 주세요.');
        if (step !== 'match') location.hash = `#/create/${env.id}/match`; else window.dispatchEvent(new HashChangeEvent('hashchange'));
        return;
      }
      // 단계가 바뀌면 화면을 새로 그려 가져온 영상·사진을 바로 보여준다
      if (last && (st.step !== last.step || st.status !== last.status || prepWaiting(st) !== prepWaiting(last))) { last = st; window.dispatchEvent(new HashChangeEvent('hashchange')); return; }
      last = st; draw(); poll();
    }, slow ? 30000 : 3000);
  };
  env.redrawBanner = draw;
  draw(); poll();
  return () => clearTimeout(timer);
}

/** 맨 위 상품 카드: 선택한 쿠팡 상품과 파트너스 링크를 한 곳에서 보여준다 (매칭 단계에서 따로 반복하지 않음) */
const XHS_UI = { pending: new Map(), failed: new Map() };
const xhsSearch = (k) => `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(k)}`;
const xhsName = (p) => String(p?.matched?.name || '').replace(/\s+/g, ' ').trim();
const xhsList = (p) => (Array.isArray(p?.attributes?.xhs_keywords) ? p.attributes.xhs_keywords.filter(Boolean) : []);
/** 이 상품에 검색어를 새로 확보해야 하는지: 쿠팡 상품이 정해졌고, 발굴에서 온 검색어가 없고, 같은 상품명으로 이미 만든 적이 없을 때 */
function xhsNeeded(p) {
  const a = p?.attributes || {};
  const name = xhsName(p);
  if (!name) return false;
  if (a.xhs_keywords_by === 'discovery' && xhsList(p).length) return false;
  if (a.xhs_keywords_at && (a.xhs_keywords_for || '') === name) return false;
  return true;
}
/** 같은 상품에 대한 요청은 화면을 옮겨도 한 번만 보냄 */
function xhsRequest(id, force) {
  let t = XHS_UI.pending.get(id);
  if (!t) {
    t = api.post(`/products/${id}/xhs-keywords`, { force }).then((r) => ({ r }), (e) => ({ e })).finally(() => XHS_UI.pending.delete(id));
    XHS_UI.pending.set(id, t);
  }
  return t;
}
/** 상품 카드 아래 '샤오홍슈 검색어' 줄: 눌러서 복사, ↗는 샤오홍슈 웹 검색. 쿠팡 상품이 정해진 뒤 미디어 찾기 단계까지 계속 보인다 */
function xhsHead(p, on) {
  if (!on || !p) return '';
  const lbl = '<span class="lbl" title="샤오홍슈(小红书)에서 같은 상품의 영상·사진을 찾을 때 쓰는 중국어 검색어예요">샤오홍슈 검색어</span>';
  const redo = (txt, tip) => `<button type="button" class="xhs-redo" data-xhs-redo title="${tip}">${txt}</button>`;
  const ks = xhsList(p);
  if (XHS_UI.pending.has(p.id) && xhsName(p)) return `<div class="disc-xhs" id="xhsLine">${lbl}<span class="faint"><span class="spin" style="width:10px;height:10px"></span> 만드는 중…</span></div>`;
  if (ks.length) {
    return `<div class="disc-xhs" id="xhsLine">${lbl}${ks.map((k) => `<span class="xhs-kw"><button type="button" data-xhs="${esc(k)}" title="눌러서 복사">${esc(k)}</button><a href="${esc(xhsSearch(k))}" target="_blank" rel="noopener" title="샤오홍슈에서 검색">↗</a></span>`).join('')}${redo('↻', '검색어 다시 만들기 (약 2원)')}</div>`;
  }
  const name = xhsName(p);
  if (!name) return '';
  const fail = XHS_UI.failed.get(p.id);
  if (fail && fail.name === name) return `<div class="disc-xhs" id="xhsLine">${lbl}<span class="faint">${esc(fail.message)}</span>${redo('다시 만들기', '검색어 다시 만들기 (약 2원)')}</div>`;
  // 같은 상품명으로 이미 시도했지만 비어 있음
  if (p.options?.source_mode !== 'link' && p.attributes?.xhs_keywords_at && (p.attributes.xhs_keywords_for || '') === name) {
    return `<div class="disc-xhs" id="xhsLine">${lbl}<span class="faint">이 상품에 맞는 검색어를 찾지 못했어요.</span>${redo('다시 만들기', '검색어 다시 만들기 (약 2원)')}</div>`;
  }
  return '';
}

function productHead(p, cost, { linkBusy = false, xhs = false } = {}) {
  const link = p.affiliate?.channels?.threads?.shorten_url || p.affiliate?.shorten_url;
  const matched = p.match_status && p.match_status !== 'none';
  // 매칭된 쿠팡 상품 페이지 (파트너스 링크가 가리키는 상품). 매칭 전에는 원본 게시물
  const cpId = matched ? String(p.matched?.coupang_product_id || '') : '';
  const cpPage = /^\d+$/.test(cpId) ? `https://www.coupang.com/vp/products/${cpId}` : null;
  const linkHtml = link
    ? `<a class="badge ok ph-link" href="${esc(link)}" target="_blank" rel="noopener" title="${esc(`${p.affiliate.via === 'search' ? `쿠팡파트너스 공식 링크(검색 API) · 상품 ID 검증 완료 · ${p.affiliate.note || ''}` : p.affiliate.via === 'user_link' ? '직접 넣은 쿠팡파트너스 링크 · 상품 번호 확인 완료' : '쿠팡파트너스 링크 · 상품 ID 검증 완료'} · 채널 아이디 ${p.affiliate.sub_id || '없음'}`)}">🔗 ${p.affiliate.via === 'search' ? '쿠팡파트너스 공식 링크 (긴 주소)' : esc(link.replace(/^https?:\/\//, ''))}</a><button type="button" class="ph-copy" data-copy="${esc(link)}" title="링크 복사">복사</button>`
    : matched ? `<span class="badge ${linkBusy ? '' : 'warn'}">${linkBusy ? '<span class="spin" style="width:10px;height:10px"></span>파트너스 링크 만드는 중…' : '파트너스 링크 없음'}</span>` : '';
  const chans = p.affiliate?.channels || null;
  const chanHtml = chans ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;font-size:12px;align-items:center"><span class="faint">채널별 링크</span>${CH_LABEL.map(([k, l]) => {
    const c = chans[k];
    if (!c?.shorten_url) return '';
    const u = c.shorten_url;
    return `<span class="badge" title="${esc(`${l} 채널 아이디 ${c.sub_id || '없음'} · ${u}`)}">${l} <span class="mono">${esc(c.sub_id || '')}</span> <a href="${esc(u)}" target="_blank" rel="noopener">${c.via === 'search' ? '공식 링크' : esc(u.replace(/^https?:\/\//, ''))}</a><button type="button" class="ph-copy" data-copy="${esc(u)}" title="${l} 링크 복사">복사</button></span>`;
  }).join('')}</div>` : '';
  return `<div class="product-head card" id="productHead" style="padding:12px 14px">
    ${p.matched?.image ? `<img src="${esc(p.matched.image)}" alt="" referrerpolicy="no-referrer" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'ph'}))">` : '<div class="ph"></div>'}
    <div style="min-width:0"><div class="t">${esc(p.matched?.name || p.title)}</div>
      <div class="row" style="gap:6px;font-size:12px">
        ${matched ? (p.attributes?.link_match?.kind === 'similar' ? `<span class="badge warn" title="${esc(p.attributes.link_match.reason || '원본과 같은 기능의 비슷한 상품')}">쿠팡 비슷한 상품</span>` : '<span class="badge ok">쿠팡 매칭 완료</span>') : '<span class="badge">매칭 전</span>'}
        ${linkHtml}
        ${cost ? `<span class="badge ${cost.committed > cost.cap * 0.9 ? 'warn' : ''}" title="분석·이미지·재시도·글 작성 모두 포함">이 스레드 비용 ${cost.committed}원 / ${cost.cap}원</span>` : ''}
        ${p.matched?.price ? `<span class="faint num">${won(p.matched.price)}${p.matched.is_rocket ? ' · 로켓' : ''}</span>` : ''}
        ${cpPage ? `<a href="${esc(cpPage)}" target="_blank" rel="noopener" class="faint" title="파트너스 링크가 연결된 쿠팡 상품 페이지 (내 클릭이 파트너스 실적에 섞이지 않게 상품 페이지로 바로 열어요)">쿠팡 상품 페이지 ↗</a>`
    : p.source_post?.url ? `<a href="${esc(p.source_post.url)}" target="_blank" rel="noopener" class="faint">원본 게시물 ↗</a>` : ''}
      </div>${chanHtml}${xhsHead(p, xhs)}</div></div>`;
}

async function loadPreviewMedia(env) {
  const { items } = await api.get(`/products/${env.id}/assets`);
  env.assets = items;
  // 영상이 캐러셀 맨 앞 (게시할 때도 서버에서 같은 순서로 올림)
  const inc = items.filter((a) => a.include_in_post);
  env.preview.media = [...inc.filter((a) => a.asset_type === 'video'), ...inc.filter((a) => a.asset_type !== 'video')];
}

/** 첫 댓글에 함께 붙는 사진: 본문 사진(표지 → 첫 사진), 영상뿐이면 영상 첫 장면 (서버 publisher.commentImage 와 같은 순서) */
function commentPic(media = []) {
  const imgs = media.filter((a) => a.asset_type !== 'video');
  const img = imgs.find((a) => a.is_cover) || imgs[0];
  if (img) return { url: img.thumb_url, note: '본문 사진이 댓글 아래에 함께 올라가요 (링크 미리보기 카드 없이)' };
  const vid = media.find((a) => a.asset_type === 'video');
  return vid ? { url: vid.thumb_url, note: '본문 영상의 첫 장면이 댓글 아래에 함께 올라가요 (링크 미리보기 카드 없이)' } : null;
}

function drawPreview(box, countEl, pv) {
  if (!box) return;
  countEl.textContent = `${pv.media.length}개 미디어`;
  box.innerHTML = threadsHtml({ ...pv, commentImg: commentPic(pv.media) });
  // 미리보기 이미지를 누르면 크게 보기 (오른쪽 위 X 또는 바깥을 누르면 닫힘)
  bindPreviewMedia(box);
}

// ================= 1. 상품 발견 =================
async function stepDiscover(env) {
  const { body, abInfo } = env;
  abInfo.textContent = '상품명 또는 Threads 게시물 주소로 시작하세요.';
  const drafts = await api.get('/products');
  body.innerHTML = `
    <div class="card">
      <div class="card-head"><div><h2>직접 상품 찾기</h2><div class="hint">찾아둔 상품명이나 Threads 게시물 주소로 쿠팡 매칭을 시작하세요. <b>샤오홍슈·도우인 링크</b>(공유 문구째 붙여 넣어도 돼요)를 넣으면 원본 영상·사진을 가져오고 쿠팡 후보를 영상·사진과 비교해 일치도 순으로 보여드려요.</div></div></div>
      <form class="row" id="disc"><input class="input" id="q" placeholder="예: 이동식 행거 / Threads 게시물 주소 / 샤오홍슈·도우인 링크" style="flex:1;min-width:200px" autofocus>
        <button class="btn primary" data-busy="찾는 중…">상품 찾기</button></form>
      <div id="discOut" style="margin-top:10px"></div>
    </div>
    <div class="card" id="naverPop"><div class="hint">네이버쇼핑 인기검색어를 불러오는 중…</div></div>
    <div class="card" id="popular"><div class="hint">핫한 상품을 고르는 중…</div></div>
    ${drafts.items.length ? `<div class="card"><div class="card-head"><h2>이어서 작업하기</h2><a class="btn sm" href="#/drafts">작업 목록</a></div><div class="stack">${drafts.items.slice(0, 5).map((d) => `<a class="row between" href="#/create/${d.id}" style="color:inherit;padding:6px 0"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(d.title)}</span>${prepBadge(d) || `<span class="badge">${esc(BASE_STEPS.find((s) => s.id === (STAGE_TO_STEP[d.stage] || 'match'))?.label || '')}</span>`}</a>`).join('')}</div></div>` : ''}`;
  body.querySelector('#disc').onsubmit = (e) => {
    e.preventDefault();
    busy(e.submitter, async () => {
      try {
        const r = await api.run('/products/discover', { query: body.querySelector('#q').value });
        if (r.link) {
          toast(r.kept ? '이 글의 상품은 이미 직접 고른 쿠팡 상품이 있어 그대로 뒀어요. 다시 찾으려면 쿠팡 매칭에서 "영상·사진과 다시 비교"를 누르세요.'
            : `${r.link.platform === 'douyin' ? '도우인' : '샤오홍슈'} 글을 읽었어요. 원본 ${r.link.kind === 'video' ? '영상' : '사진'}을 가져오고, 웹과 쿠팡에서 같은 상품을 찾는 중이에요.`);
          location.hash = `#/create/${r.product.id}/match`;
          return;
        }
        if (r.evaluation && r.evaluation.status === 'rejected') toast(`참고: 인기 기준 미충족 (${r.evaluation.reasons.map((x) => x.label).join(', ')})`);
        location.hash = `#/create/${r.product.id}/match`;
      } catch (x) { body.querySelector('#discOut').innerHTML = errorBox(x); }
    });
  };
  // 네이버쇼핑 인기검색어: 누르면 위 '직접 상품 찾기'에 검색어가 들어감 (상품 찾기는 직접 누름)
  mountNaver(body.querySelector('#naverPop'), (kw) => {
    const q = body.querySelector('#q');
    q.value = kw;
    q.scrollIntoView({ behavior: 'smooth', block: 'center' });
    q.focus();
    q.classList.add('flash'); setTimeout(() => q.classList.remove('flash'), 1200);
  });
  const { mountTop } = await import('./discover.js');
  try { await mountTop(body.querySelector('#popular')); } catch (x) { body.querySelector('#popular').innerHTML = errorBox(x); }
  return undefined;
}

/** 네이버쇼핑 인기검색어 카드 (네이버 데이터랩 분야별 순위, 화면을 열 때만 최신화) */
async function mountNaver(el, onPick) {
  const KEY = 'ta.naverpop.v1';
  let st = { cid: '50000008', gender: '', age: '' };
  try { st = { ...st, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { /* 기본값 */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* 저장 안 됨 */ } };
  const mark = { up: '<span class="nv-ch up" title="순위 상승">▲</span>', down: '<span class="nv-ch down" title="순위 하락">▼</span>', new: '<span class="nv-ch new">NEW</span>', same: '<span class="nv-ch same">–</span>' };
  async function load() {
    el.innerHTML = `<div class="card-head"><div><h2>네이버쇼핑 인기검색어</h2></div></div><div class="skeleton"></div>`;
    let r;
    try { r = await api.get(`/naver/popular?${new URLSearchParams(st)}`); } catch (x) { el.innerHTML = `<div class="card-head"><h2>네이버쇼핑 인기검색어</h2></div>${errorBox(x)}<button class="btn sm" id="nvRetry">다시 불러오기</button>`; el.querySelector('#nvRetry').onclick = load; return; }
    el.innerHTML = `
      <div class="card-head" style="gap:8px;flex-wrap:wrap"><div><h2 style="display:inline">인기검색어</h2> <span class="faint" style="font-size:13px">${esc(r.label)} · ${esc(r.category.name)}</span>
        <div class="hint">네이버 데이터랩 쇼핑인사이트 기준 · 누르면 위 '직접 상품 찾기'에 들어가요</div></div>
        <div class="row" style="gap:6px">
          <select class="input" id="nvG" style="width:auto;padding:6px 10px">${[['', '전체 성별'], ['f', '여성'], ['m', '남성']].map(([k, l]) => `<option value="${k}" ${st.gender === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <select class="input" id="nvA" style="width:auto;padding:6px 10px">${[['', '전체 연령'], ['20', '20대'], ['30', '30대'], ['40', '40대'], ['50', '50대'], ['60', '60대+']].map(([k, l]) => `<option value="${k}" ${st.age === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
        </div></div>
      <div class="nv-cats">${r.categories.map((c) => `<button type="button" data-cid="${c.id}" class="${c.id === r.category.id ? 'on' : ''}">${esc(c.name)}</button>`).join('')}</div>
      ${r.items.length ? `<ol class="nv-grid">${r.items.map((x) => `<li><button type="button" data-kw="${esc(x.keyword)}" title="${esc(x.keyword)} 으로 상품 찾기"><b class="nv-rank ${x.rank <= 3 ? 'top' : ''}">${x.rank}</b>${mark[x.change] || ''}<span class="nv-kw">${esc(x.keyword)}</span></button></li>`).join('')}</ol>`
        : empty('이 조건의 인기검색어가 아직 없어요.')}
      ${r.items.length > 10 ? '<button type="button" class="btn sm only-mobile nv-more" id="nvMore" style="margin-top:6px;width:100%">11~20위 더 보기</button>' : ''}`;
    const more = el.querySelector('#nvMore');
    if (more) more.onclick = () => { el.querySelector('.nv-grid')?.classList.add('all'); more.remove(); };
    el.querySelectorAll('[data-kw]').forEach((b) => { b.onclick = () => onPick(b.dataset.kw); });
    el.querySelectorAll('[data-cid]').forEach((b) => { b.onclick = () => { st.cid = b.dataset.cid; save(); load(); }; });
    el.querySelector('#nvG').onchange = (e) => { st.gender = e.target.value; save(); load(); };
    el.querySelector('#nvA').onchange = (e) => { st.age = e.target.value; save(); load(); };
  }
  await load();
}

// ================= 2. 쿠팡 매칭 =================
async function stepMatch(env) {
  const { id, p, body, gate, abInfo } = env;
  const boxed = (c) => ['packaging', 'unclear', 'no_image'].includes(c?.image_view);
  gate.ok = () => !!env.p().affiliate?.shorten_url && !boxed(env.p().matched);
  gate.reason = () => (boxed(env.p().matched) ? '선택한 쿠팡 상품 사진이 상자 모습이라 진행할 수 없어요. 실물 사진이 있는 다른 후보를 고르세요.' : '');
  gate.msg = '쿠팡 상품을 선택하면 파트너스 링크가 만들어지고 다음으로 넘어갈 수 있어요.';
  let linkErr = null;
  let linkTried = false;
  /** 쿠팡 상품을 골랐는데 파트너스 링크가 없으면 자동으로 만든다 (실패하면 한 번만 알리고 '다시 만들기' 버튼) */
  const ensureLink = async () => {
    if (!p().matched || p().affiliate?.shorten_url || boxed(p().matched) || ensureLink.busy || linkTried) return;
    ensureLink.busy = true; linkTried = true; linkErr = null;
    env.drawHead({ linkBusy: true });
    try { await api.post(`/products/${id}/affiliate`); await env.reload(); } catch (x) { linkErr = x; }
    ensureLink.busy = false;
    if (!body.isConnected) return;
    env.drawHead(); draw();
    if (!linkErr) toast(p().affiliate?.via === 'search' ? '쿠팡이 이 상품은 단축 링크를 안 만들어 줘서, 쿠팡 검색 API가 준 공식 파트너스 링크로 연결했어요.' : '쿠팡파트너스 링크를 만들었어요.');
  };
  const prep = () => (env.link ? p().attributes?.link_prep || null : null);
  const preparing = () => prep()?.status === 'running' && !prepWaiting(prep());
  const isLinkAsset = (x) => x.source_type === 'douyin' || x.source_type === 'xiaohongshu';
  const draw = (searchErr) => {
    const a = p().attributes || {};
    const sel = p().matched;
    // 이미 고른 상품은 맨 위 상품 카드에 있으니 후보 목록에서는 뺀다
    const cands = env.data().candidates.filter((c) => c.id !== p().matched_candidate_id);
    const affNow = p().affiliate || {};
    const chSum = affNow.channels ? CH_LABEL.map(([k, l]) => affNow.channels[k]?.sub_id ? `${l} ${esc(affNow.channels[k].sub_id)}` : '').filter(Boolean).join(' · ') : '';
    abInfo.innerHTML = affNow.shorten_url ? `${affNow.via === 'search' ? '✓ 링크 생성 완료 (쿠팡이 단축 변환을 거부해 검색 API의 공식 파트너스 링크 사용)' : affNow.via === 'user_link' ? '✓ 직접 넣은 파트너스 링크 사용' : '✓ 링크 생성 완료'}${chSum ? ` · 채널별 링크: ${chSum}` : affNow.sub_id && !/^ta\d+$/.test(affNow.sub_id) ? ` · 채널 ${esc(affNow.sub_id)}` : ''}` : '';
    // 링크 상품: 원본(SNS) 상품 장면을 위에 두고 쿠팡 후보와 눈으로 비교할 수 있게
    const src = env.link ? (env.assets || []).filter(isLinkAsset).slice(0, 6) : [];
    const mimgs = env.link ? (a.match_images || []) : [];
    const srcStrip = mimgs.length ? matchSourceCard(id, a) : src.length ? `<div class="card"><div class="card-head"><div><h2>원본 상품 장면</h2><div class="hint">아래 쿠팡 후보와 비교해 보세요. 누르면 크게 보여요.</div></div></div>
      <div class="row" style="gap:8px;overflow-x:auto;flex-wrap:nowrap">${src.map((x) => `<button type="button" class="th-m" data-src="${x.id}" data-type="${x.asset_type}" style="flex:0 0 auto;width:84px;height:84px;padding:0;border:0;border-radius:10px;overflow:hidden;position:relative">${x.thumb_url ? `<img src="${x.thumb_url}" alt="" style="width:100%;height:100%;object-fit:cover">` : ''}${x.asset_type === 'video' ? '<span class="badge th-vid">▶</span>' : ''}</button>`).join('')}</div></div>` : '';
    if (preparing()) {
      body.innerHTML = `${srcStrip}<div class="card"><div class="alert"><span class="spin" style="width:12px;height:12px"></span> 쿠팡 후보를 찾고 영상·사진 속 상품과 비교하는 중이에요. 끝나면 일치도 순으로 보여드려요.</div><div class="skeleton" style="height:90px;margin-top:10px"></div><div class="skeleton" style="height:90px;margin-top:10px"></div></div>`;
      body.querySelectorAll('[data-src]').forEach((f) => { f.onclick = () => openMedia(f.dataset.src, f.dataset.type); });
      return;
    }
    const rankMsg = env.link && !sel ? (a.link_rank?.message || (prep()?.status === 'done' ? prep().message : '')) : '';
    const v2 = env.link && a.link_rank?.v === 2;
    body.innerHTML = `
      ${srcStrip}
      ${v2 ? matchResultBanner(a, rankMsg) : rankMsg ? `<div class="alert ${a.link_rank?.best?.level === 'identical' ? '' : 'warn'}">${esc(rankMsg)}</div>` : ''}
      ${env.link && sel && a.link_match?.kind === 'similar' ? `<div class="alert warn">원본과 100% 같은 상품이 아니라 <b>비슷한 상품</b>으로 골랐어요${a.link_match.reason ? ` (${esc(a.link_match.reason)})` : ''}. 댓글에도 "비슷한 상품"이라고 밝혀요.</div>` : ''}
      ${sel && boxed(sel) ? `<div class="alert bad"><b>선택한 쿠팡 상품 사진이 상자 모습이에요.</b>상품의 실제 모습을 알 수 없어 다음 단계로 진행할 수 없어요. 아래에서 실물 사진이 있는 다른 후보를 고르세요.</div>` : ''}
      ${linkErr ? `<div class="alert bad"><b>파트너스 링크를 만들지 못했어요.</b> ${esc(linkErr.message)}${linkErr.hint ? `<div>${esc(linkErr.hint)}</div>` : ''}
        <div style="margin-top:6px"><button class="btn sm" id="affRetry" data-busy="만드는 중…">링크 다시 만들기</button></div></div>` : ''}
      <div class="card">
        <div class="card-head"><div><h2>${sel ? '다른 쿠팡 상품 찾기' : env.link ? '쿠팡에서 같은 상품 고르기' : '쿠팡에서 동일 상품 찾기'}</h2><div class="hint">${sel
          ? '선택한 상품은 맨 위에 있어요. 다른 상품으로 바꾸고 싶을 때만 검색하세요. 검색하면 선택한 상품을 뺀 다른 상품만 보여줘요.'
          : env.link ? '영상·사진 속 상품과 비교한 일치도 순서예요(모델명·상품명·사진). 100% 같은 상품이 없으면 가장 비슷한 상품을 고르거나 검색어로 직접 찾아 주세요. 다른 품목과 상자 사진 상품은 고를 수 없어요.'
            : '일치도와 판정 근거를 참고해 고르세요. 규격·색상이 명확히 다른 상품과 사진이 상자 모습인 상품은 선택할 수 없어요.'}</div></div>
          ${env.link ? '<button type="button" class="btn sm" id="rerank" data-busy="찾는 중… (1~2분)" title="웹에서 같은 상품을 다시 찾고, 쿠팡을 새로 검색해 영상·사진과 비교해요">영상·사진과 다시 비교</button>' : ''}</div>
        <form class="row" id="search"><input class="input" id="kw" value="${esc(a.search_queries?.[0] || [a.brand, a.model, a.product_name].filter(Boolean).join(' ') || (p().source_post ? '' : p().title))}" placeholder="${p().source_post && !a.extracted_at ? '원본 게시물에서 상품명을 찾는 중…' : '쿠팡 검색어'}" style="flex:1;min-width:200px"><button class="btn primary" data-busy="검색 중…">쿠팡 검색</button></form>
        ${env.link && (a.search_plan || []).length ? `<div class="row" style="gap:6px;flex-wrap:wrap;margin-top:8px"><span class="faint" style="font-size:12px">추천 검색어</span>${a.search_plan.slice(0, 10).map((q) => { const done = (a.searched_queries || []).some((x) => String(x).replace(/\s/g, '') === q.replace(/\s/g, '')); return `<button type="button" class="badge ${done ? 'ok' : ''}" data-kw="${esc(q)}" title="${done ? '이미 검색했어요. 다시 누르면 다시 검색해요' : '이 검색어로 쿠팡 검색'}" style="cursor:pointer;border:0">${done ? '✓ ' : ''}${esc(q)}</button>`; }).join('')}</div>` : ''}
        <form class="row" id="byUrl" style="margin-top:8px"><input class="input" id="cpUrl" placeholder="쿠팡에서 찾은 상품 주소 붙여넣기" style="flex:2;min-width:220px"><input class="input" id="cpName" placeholder="상품명 (선택)" style="flex:1;min-width:120px"><button class="btn" data-busy="가져오는 중…">주소로 추가</button></form>
        <div class="own-link" style="margin-top:12px;padding:10px 12px;border:1px dashed var(--line, #d0d7e2);border-radius:10px">
          <div style="font-weight:600;font-size:14px">내 파트너스 링크로 바로 완료</div>
          <div class="hint" style="margin:2px 0 8px">쿠팡파트너스 사이트에서 만든 링크(link.coupang.com/a/…)를 넣으면 그 링크를 댓글에 그대로 쓰고 이 단계를 끝내요. 쿠팡 상품 주소를 넣으면 파트너스 링크로 바꿔 줘요. 쿠팡 검색 횟수를 쓰지 않아요.</div>
          <form class="row" id="ownLink" style="flex-wrap:wrap;gap:8px"><input class="input" id="olUrl" placeholder="https://link.coupang.com/a/…" style="flex:2;min-width:220px" autocomplete="off">
            <input class="input" id="olName" placeholder="상품명 (선택)" style="flex:1;min-width:120px" autocomplete="off">
            ${env.link ? '<select class="input" id="olKind" style="flex:none;width:auto"><option value="same">원본과 같은 상품</option><option value="similar">비슷한 상품</option></select>' : ''}
            <button class="btn primary" data-busy="확인 중…">이 링크로 완료</button></form>
          <div id="olOut"></div>
        </div>
        <details style="margin-top:10px"><summary>상품 식별 정보 (판정 기준)</summary>
          <form class="grid grid-3" id="attrs" style="margin-top:10px">${[['product_name', '품목명'], ['brand', '브랜드'], ['model', '모델명'], ['spec', '규격'], ['color', '색상'], ['shape', '핵심 단어'], ...(env.link ? [['look', '외형 특징']] : [])].map(([k, l]) => `<div class="field"><label>${l}</label><input class="input" name="${k}" value="${esc(a[k] || '')}"></div>`).join('')}</form>
          ${env.link ? `<div class="hint" style="margin-top:8px">${a.web_find ? `웹 검색: ${a.web_find.meaning ? `원문 뜻 "${esc(a.web_find.meaning)}" · ` : ''}같은 상품 판매 페이지 ${a.web_find.titles?.length || 0}개${a.web_find.coupang_ids?.length ? ` · 쿠팡 상품 번호 ${a.web_find.coupang_ids.length}개` : ''}${a.web_find.titles?.length ? `<br><span class="faint">${a.web_find.titles.slice(0, 3).map(esc).join('<br>')}</span>` : ''}<br>` : ''}${a.alt_names?.length ? `다른 이름: ${esc(a.alt_names.join(' · '))}<br>` : ''}쿠팡 검색에 쓴 검색어: ${esc((a.link_rank?.queries?.length ? a.link_rank.queries : a.searched_queries || a.search_queries || []).join(' · ') || '아직 없음')}${a.link_rank?.compared != null ? `<br>영상·사진과 비교한 후보 ${a.link_rank.compared}개` : ''}<br><span class="faint">쿠팡은 사진으로 검색할 수 없어서, 위 검색어로 찾은 후보의 사진을 원본 영상·사진과 하나씩 비교해 순위를 매겨요.</span></div>` : ''}
          <div class="row" style="margin-top:8px"><button class="btn sm" id="saveAttrs">저장 후 재판정</button>${p().source_post ? '<button class="btn sm" id="extract" data-busy="분석 중…">원본 게시물에서 AI 추출</button>' : ''}</div></details>
        <div id="searchOut" style="margin-top:10px">${searchErr ? errorBox(searchErr) : ''}</div>
        ${!sel && cands.length && cands.every(boxed) ? '<div class="alert warn" style="margin-top:12px"><b>모든 후보의 쿠팡 사진이 상자 모습이에요.</b>상품의 실제 모습을 알 수 없어 진행할 수 없어요. 다른 검색어로 찾아보거나 다른 상품으로 시작하세요.</div>' : ''}
        <div class="stack" style="margin-top:12px">${cands.length ? (v2 ? candGroups(cands, p().matched_candidate_id) : cands.map((c, k) => candCard(c, p().matched_candidate_id, env.link && c.sim_level ? k + 1 : 0, env.link)).join(''))
          : sel ? '<div class="hint">다른 후보가 아직 없어요. 다른 상품으로 바꾸려면 쿠팡 검색을 누르세요.</div>' : ''}</div>
      </div>`;
    const doSearch = async (kw) => {
      try { await api.run(`/products/${id}/coupang/search`, { keyword: kw }); await env.reload(); draw(); } catch (x) { await env.reload().catch(() => {}); draw(x); }
    };
    body.querySelector('#search').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, () => doSearch(body.querySelector('#kw').value)); };
    body.querySelectorAll('[data-kw]').forEach((b) => { b.onclick = () => { body.querySelector('#kw').value = b.dataset.kw; busy(body.querySelector('#search button'), () => doSearch(b.dataset.kw)); }; });
    body.querySelectorAll('[data-src]').forEach((f) => { f.onclick = () => openMedia(f.dataset.src, f.dataset.type); });
    body.querySelector('#rerank')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { const r = await api.run(`/products/${id}/link/rank`, {}); await env.reload(); draw(); if (r.message) toast(r.message); } catch (x) { await env.reload().catch(() => {}); draw(x); }
    }));
    body.querySelector('#byUrl').onsubmit = (e) => {
      e.preventDefault();
      const url = body.querySelector('#cpUrl').value.trim();
      if (!url) { toast('쿠팡 상품 주소를 붙여 넣어 주세요.', 'bad'); return; }
      busy(e.submitter, async () => {
        try {
          const r = await api.run(`/products/${id}/coupang/url`, { url, name: body.querySelector('#cpName').value.trim() });
          await env.reload(); draw();
          const c = r.candidate;
          if (c) toast(c.sim_level ? `추가했어요: ${c.name.slice(0, 30)} · 일치도 ${c.sim_score}%` : `추가했어요: ${c.name.slice(0, 30)}`);
        } catch (x) { body.querySelector('#searchOut').innerHTML = errorBox(x); }
      });
    };
    body.querySelector('#ownLink').onsubmit = (e) => {
      e.preventDefault();
      const url = body.querySelector('#olUrl').value.trim();
      if (!url) { toast('쿠팡파트너스 링크를 붙여 넣어 주세요.', 'bad'); return; }
      busy(e.submitter, async () => {
        try {
          const r = await api.run(`/products/${id}/coupang/own-link`, { url, name: body.querySelector('#olName').value.trim(), kind: body.querySelector('#olKind')?.value || 'same' });
          await env.reload();
          linkErr = null; linkTried = true;
          env.drawHead(); draw();
          window.scrollTo({ top: 0, behavior: 'smooth' });
          const via = r.product?.affiliate?.via;
          toast(`${via === 'user_link' ? '넣은 파트너스 링크로 연결했어요' : '파트너스 링크를 만들어 연결했어요'}${r.product?.affiliate?.sub_id ? ` · 채널 ${r.product.affiliate.sub_id}` : ''}${r.name_from === 'product' ? ' · 상품명은 이 상품 이름으로 넣었어요' : ''}`);
          if (r.warnings?.length) toast(r.warnings.join(' '), 'bad');
        } catch (x) { body.querySelector('#olOut').innerHTML = errorBox(x); }
      });
    };
    body.querySelector('#saveAttrs').onclick = (e) => busy(e.currentTarget, async () => {
      await api.patch(`/products/${id}`, { attributes: Object.fromEntries(new FormData(body.querySelector('#attrs'))) });
      await api.post(`/products/${id}/coupang/rescore`); await env.reload(); draw();
    });
    body.querySelector('#extract')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { await api.post(`/products/${id}/attributes/extract`); await api.post(`/products/${id}/coupang/rescore`); await env.reload(); draw(); } catch (x) { body.querySelector('#searchOut').innerHTML = errorBox(x); }
    }));
    body.querySelectorAll('[data-pick]').forEach((b) => {
      b.onclick = () => busy(b, async () => {
        const cid = b.dataset.pick;
        try {
          const r = await api.post(`/products/${id}/coupang/${cid}/confirm`, {});
          await env.reload();
          linkErr = r.steps.affiliate?.ok === false ? (r.steps.affiliate.error || { message: '알 수 없는 오류' }) : null;
          linkTried = true;
          env.drawHead(); draw();
          window.scrollTo({ top: 0, behavior: 'smooth' });
          const lm = p().attributes?.link_match;
          if (!linkErr) toast(`${env.link && lm?.kind === 'similar' ? '비슷한 상품으로 연결' : '동일 상품 연결 완료'} · 파트너스 링크 생성${r.steps.images?.imported ? ' · 쿠팡 상품 사진 확보' : ''}`);
        } catch (x) { body.querySelector(`#co-${cid}`).innerHTML = errorBox(x); }
      });
    });
    // "쿠팡 ↗": 쿠팡파트너스 단축 링크로 열기 (새 창은 클릭 즉시 열어 팝업 차단을 피함)
    body.querySelectorAll('[data-plink]').forEach((b) => {
      b.onclick = async () => {
        const cid = b.dataset.plink;
        const w = window.open('about:blank', '_blank');
        try {
          const r = await api.post(`/products/${id}/coupang/${cid}/link`, {});
          if (w) w.location.href = r.url; else location.href = r.url;
        } catch (x) { if (w) w.close(); body.querySelector(`#co-${cid}`).innerHTML = errorBox(x, { title: '파트너스 링크를 만들지 못했어요' }); }
      };
    });
    const retry = body.querySelector('#affRetry');
    if (retry) retry.onclick = () => busy(retry, async () => { linkTried = false; await ensureLink(); });
    // 처음 들어오거나 아직 상품 식별 전이면 자동으로 식별 → 검색 (검색어는 서버가 본문·사진에서 뽑은 상품명 사용)
    if ((!cands.length || (!a.extracted_at && p().source_post)) && !searchErr && !draw.auto && !p().matched_candidate_id && !prep()) { draw.auto = true; const btn = body.querySelector('#search button'); busy(btn, () => doSearch(a.extracted_at ? body.querySelector('#kw').value : '')); }
  };
  draw();
  ensureLink();
}

const SIM_BADGE = { identical: ['ok', '같은 상품'], similar: ['warn', '비슷한 상품'], related: ['', '같은 종류'], different: ['bad', '다른 품목 · 선택 불가'] };
// ---- 링크 상품 매칭 결과 (지시서 §6: 같은 상품 확인 → 확인 필요 → 비슷한 상품, 공급자 상태) ----
const CLASS_BADGE = { EXACT_VERIFIED: ['ok', '같은 상품 확인'], EXACT_UNCERTAIN: ['warn', '같은 상품 · 확인 필요'], SIMILAR: ['', '비슷한 상품'], REJECTED: ['bad', '제외'] };
const LEGACY_CLASS = { identical: 'EXACT_UNCERTAIN', similar: 'SIMILAR', related: 'REJECTED', different: 'REJECTED' };
const classOf = (c) => c.match_class || LEGACY_CLASS[c.sim_level] || null;
const PATH_BADGE = { PARTNERS_EXACT_TITLE: ['ok', '실제 쿠팡 상품명으로 확인', '이미지 역검색·웹 검색에서 찾은 쿠팡 상품을, 실제 상품명 그대로 쿠팡파트너스 검색해서 같은 상품 번호를 확인했어요'], VERIFIED_DEEPLINK: ['', '쿠팡 주소 → 파트너스 링크', '파트너스 검색에는 없어서, 찾은 실제 쿠팡 주소를 파트너스 링크로 바꿨어요'], PARTNERS_FEATURES: ['', '특징 검색', '상품 특징 검색어로 쿠팡파트너스에서 찾은 후보'] };
const PROVIDER_LABEL = { reverse_google_vision: '이미지 역검색 (Google Vision)', reverse_serpapi: '이미지 역검색 (Google Lens · SerpApi)', web_search: '웹 검색', coupang_search: '쿠팡파트너스 검색', coupang_deeplink: '쿠팡 링크 변환' };
const PROVIDER_STATUS = { OK: ['ok', '정상'], NO_RESULTS: ['', '결과 없음'], NOT_CONFIGURED: ['', '미연결'], AUTH_ERROR: ['bad', '인증 오류'], RATE_LIMITED: ['warn', '호출 제한'], TIMEOUT: ['warn', '시간 초과'], ACCESS_RESTRICTED: ['bad', '권한·결제 필요'], ERROR: ['bad', '오류'] };
const RESULT_LABEL = { EXACT_MATCH: ['ok', '같은 상품 확인'], EXACT_UNCERTAIN: ['warn', '같은 상품 추정 · 확인 필요'], SIMILAR_ONLY: ['warn', '비슷한 상품만'], NO_VERIFIED_MATCH: ['bad', '확인된 상품 없음'], NOT_DETERMINED: ['bad', '판단 못 함'] };
const JOB_LABEL = { COMPLETED: '완료', PARTIAL: '일부 실패', FAILED: '실패', RUNNING: '진행 중', CANCELLED: '취소' };

/** 매칭에 쓴 원본 사진 (영상 장면·상품 영역) + 상품 프로필 */
function matchSourceCard(pid, a) {
  const ms = a.match_images || [];
  const prof = [a.name_zh && `중국어 상품명 ${a.name_zh}`, a.brand ? `브랜드 ${a.brand}` : a.brand_guess ? `브랜드 추정 ${a.brand_guess} (확인 안 됨)` : '', a.model ? `모델 ${a.model}` : a.model_guess ? `모델 추정 ${a.model_guess} (확인 안 됨)` : ''].filter(Boolean);
  const srcN = a.match_sources || {};
  return `<div class="card"><div class="card-head"><div><h2>원본 상품 사진</h2><div class="hint">원본 영상·사진에서 상품이 잘 보이는 장면만 골랐어요${srcN.video_sampled ? ` (영상 장면 ${srcN.video_sampled}장 중 흐리거나 겹치는 ${srcN.dropped || 0}장 제외)` : ''}. 누르면 크게 보여요.</div></div></div>
    <div class="row" style="gap:8px;overflow-x:auto;flex-wrap:nowrap">${ms.map((m) => `<a href="/api/products/${pid}/match-image/${esc(m.crop || m.name)}" target="_blank" rel="noopener" style="flex:0 0 auto;width:84px;text-decoration:none"><img src="/api/products/${pid}/match-image/${esc(m.crop || m.name)}" alt="" style="width:84px;height:84px;object-fit:cover;border-radius:10px;display:block"><div class="faint" style="font-size:11px;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(m.label || '')}</div></a>`).join('')}</div>
    ${prof.length || a.must_match?.length ? `<div class="hint" style="margin-top:8px">${prof.map(esc).join(' · ')}${a.must_match?.length ? `${prof.length ? '<br>' : ''}꼭 같아야 하는 특징: ${a.must_match.map((x) => `<span class="badge">${esc(x)}</span>`).join(' ')}` : ''}</div>` : ''}</div>`;
}

/** 매칭 결과 요약: 결과·작업 상태·공급자 상태 */
function matchResultBanner(a, msg) {
  const r = a.link_rank || {};
  // 후보를 비교했지만 검색을 다 못 한 경우는 '판단 못 함' 대신 '검색 미완료'
  const [rc, rl] = r.result === 'NOT_DETERMINED' && r.counts?.compared ? ['warn', '검색 미완료 · 같은 상품 못 찾음'] : RESULT_LABEL[r.result] || ['', r.result || ''];
  const prov = Object.entries(r.providers || {});
  const notConfigured = prov.some(([k, v]) => k.startsWith('reverse_') && v === 'NOT_CONFIGURED') && !prov.some(([k, v]) => k.startsWith('reverse_') && v !== 'NOT_CONFIGURED');
  const cn = r.counts || {};
  return `<div class="alert ${r.result === 'EXACT_MATCH' ? '' : 'warn'}">
    <div class="row" style="gap:6px;flex-wrap:wrap"><span class="badge ${rc}">${esc(rl)}</span><span class="badge">${esc(JOB_LABEL[r.status] || r.status || '')}</span><span class="faint">같은 상품 ${cn.exact || 0} · 확인 필요 ${cn.uncertain || 0} · 비슷한 상품 ${cn.similar || 0} · 비교 ${cn.compared || 0}개${r.searches != null ? ` · 쿠팡 검색 ${r.searches}번${r.cached ? `(캐시 ${r.cached})` : ''}` : ''}</span></div>
    ${msg ? `<div style="margin-top:6px">${esc(msg)}</div>` : ''}
    ${prov.length ? `<div class="row" style="gap:6px;flex-wrap:wrap;margin-top:6px">${prov.map(([k, v]) => { const [c, l] = PROVIDER_STATUS[v] || ['', v]; return `<span class="badge ${c}" title="${esc(k)}">${esc(PROVIDER_LABEL[k] || k)}: ${esc(l)}</span>`; }).join('')}</div>` : ''}
    ${notConfigured ? '<div class="hint" style="margin-top:6px">이미지 역검색이 연결되지 않아 사진으로 쿠팡 페이지를 찾는 단계는 건너뛰었어요. <a href="#/connections">연결 설정</a>에서 Google Cloud Vision 또는 SerpApi 키를 넣으면 다음 매칭부터 사용해요 (유료, 키 없이도 나머지 검색은 동작해요).</div>' : ''}
  </div>`;
}

/** 후보를 결과 묶음으로: 같은 상품 확인 → 확인 필요 → 비슷한 상품(최대 10개) → 비교 전 → 제외(접어 둠) */
function candGroups(cands, selectedId) {
  const g = { EXACT_VERIFIED: [], EXACT_UNCERTAIN: [], SIMILAR: [], none: [], REJECTED: [] };
  for (const c of cands) (g[classOf(c)] || g.none).push(c);
  const sec = (title, hint, list, total = list.length) => (list.length ? `<div style="margin-top:4px"><h3 style="margin:6px 0">${title} <span class="faint">${total > list.length ? `${list.length} / ${total}개 중 일치도 높은 순` : list.length}</span></h3>${hint ? `<div class="hint" style="margin-bottom:6px">${hint}</div>` : ''}<div class="stack">${list.map((c) => candCard(c, selectedId, 0, true)).join('')}</div></div>` : '');
  const simShown = g.SIMILAR.slice(0, 10);
  return [
    sec('같은 상품 확인', '외형·구조·기능이 같고, 같은 사진·모델명·역검색 일치 같은 독립 증거가 있어요.', g.EXACT_VERIFIED),
    sec('같은 상품일 가능성 · 확인 필요', '대부분 같지만 모델명·규격처럼 확인할 수 없는 부분이 있어요. 상세 페이지에서 확인하고 골라 주세요.', g.EXACT_UNCERTAIN),
    sec('비슷한 상품', '같은 상품은 아니지만 품목·핵심 기능이 비슷해요. 고르면 글과 댓글에 "비슷한 상품"이라고 밝혀요.', simShown, g.SIMILAR.length),
    sec('아직 비교하지 않은 후보', '', g.none),
    g.REJECTED.length ? `<details style="margin-top:6px"><summary>제외한 후보 ${g.REJECTED.length}개 (품목·기능이 다르거나 판단 근거 부족)</summary><div class="stack" style="margin-top:8px">${g.REJECTED.map((c) => candCard(c, selectedId, 0, true)).join('')}</div></details>` : '',
  ].join('');
}

function candCard(c, selectedId, rank = 0, link = false) {
  const cl = link ? classOf(c) : null;
  const [cls, label] = (cl && c.match_class && CLASS_BADGE[cl]) || (c.sim_level && SIM_BADGE[c.sim_level]) || VERDICT[c.verdict] || VERDICT.unchecked;
  const sel = selectedId === c.id;
  const vb = VIEW_BADGE[c.image_view];
  const blockedView = ['packaging', 'unclear', 'no_image'].includes(c.image_view);
  const pct = c.sim_level ? c.sim_score : c.score;
  const md = (() => { try { return typeof c.match_detail === 'string' ? JSON.parse(c.match_detail) : c.match_detail || null; } catch { return null; } })();
  const pb = PATH_BADGE[c.search_path];
  const chips = md?.v === 2 ? `<div class="row" style="gap:4px;flex-wrap:wrap">${(md.matched || []).map((x) => `<span class="badge ok" title="같은 특징">✓ ${esc(x)}</span>`).join('')}${(md.different || []).map((x) => `<span class="badge bad" title="다른 특징">✗ ${esc(x)}</span>`).join('')}${(md.unknown || []).map((x) => `<span class="badge" title="확인할 수 없는 특징">? ${esc(x)}</span>`).join('')}</div>${md.critical ? `<div class="hint" style="color:var(--bad)">중대한 차이: ${esc(md.critical)}</div>` : ''}${md.option_note ? `<div class="hint">옵션 차이: ${esc(md.option_note)}</div>` : ''}` : '';
  return `<div class="card" style="padding:14px;margin:0;${sel ? 'border-color:var(--brand)' : ''}">
    <div class="post" style="grid-template-columns:72px minmax(0,1fr)">
      ${c.image ? `<img class="thumb" style="height:72px" src="${esc(c.image)}" alt="" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div class="thumb" style="height:72px"></div>'}
      <div class="stack" style="gap:6px;min-width:0">
        <div style="font-weight:600;font-size:14px">${rank ? `<span class="faint">${rank}위 · </span>` : ''}${esc(c.name)}</div>
        <div class="row" style="gap:6px"><span class="badge ${cls}">${label}</span>${link && !c.sim_level ? '<span class="badge" title="영상·사진과 아직 비교하지 않았어요. 위의 \'영상·사진과 다시 비교\'를 누르세요.">사진 비교 전</span>' : md?.v === 2 ? `<span class="badge" title="확인한 항목 기준 일치 정도">일치도 ${md.observed ?? '-'}%</span><span class="badge" title="외형·구조·기능·브랜드·규격 중 확인할 수 있었던 비중">확인율 ${md.coverage ?? 0}%</span>` : `<span class="badge">일치도 ${pct}%</span>`}${pb ? `<span class="badge ${pb[0]}" title="${esc(pb[2])}">${pb[1]}</span>` : ''}${c.affiliate_status === 'ERROR' ? '<span class="badge bad" title="파트너스 링크로 바꾸지 못했어요">링크 확인 실패</span>' : ''}${c.photo_match ? '<span class="badge ok" title="쿠팡 판매자가 원본 SNS와 같은 사진을 써요">같은 사진</span>' : ''}${c.price ? `<span class="faint num">${won(c.price)}</span>` : ''}${c.is_rocket ? '<span class="badge brand">로켓</span>' : ''}${vb ? `<span class="badge ${vb[0]}">${vb[1]}</span>` : ''}${sel ? '<span class="badge ok">선택됨</span>' : ''}</div>
        ${chips}
        ${c.sim_reason ? `<div class="hint">${esc(c.sim_reason)}</div>` : ''}
        <details><summary>판정 근거</summary><div class="table-wrap"><table class="table evidence"><tbody>
          ${c.evidence.map((e) => `<tr><td>${esc(e.field)}</td><td>${esc(e.expected)}</td><td>${esc(e.found)}</td><td>${e.result === 'match' ? '<span class="badge ok">일치</span>' : e.result === 'mismatch' ? '<span class="badge bad">불일치</span>' : '<span class="badge">확인 불가</span>'}</td></tr>`).join('')}
        </tbody></table></div></details>
        <div class="row">
          ${c.verdict !== 'different' && !blockedView && !sel ? `<button class="btn sm primary" data-pick="${c.id}" data-busy="사진 확인·연결 중…">이 상품 선택</button>` : ''}
          <button type="button" class="btn sm ghost" data-plink="${c.id}" title="쿠팡파트너스 링크로 열기">쿠팡 ↗</button>
        </div><div id="co-${c.id}"></div>
      </div></div></div>`;
}

// ================= 3. 미디어 불러오기 =================
// 상품만으로 AI 영상·이미지를 만들던 화면은 2026-12-17 사용자 요청으로 없앴다. 3단계는 게시할 원본 영상·사진을
// 넣는 화면 하나다: 샤오홍슈·도우인 링크로 가져오기, 저장해 둔 파일 직접 첨부. 링크 상품이면 그 링크에서 가져온
// 원본을 그대로 보여 주고('소재 확인'), 예전에 만들어 둔 AI 이미지·영상은 게시 여부를 여기서 그대로 고를 수 있다.
const LINK_SRC = { douyin: '도우인', xiaohongshu: '샤오홍슈' };
const LINK_FILE_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif,image/avif,.heic,.heif,video/mp4,video/quicktime,video/webm,.mov,.m4v';
async function stepLinkMedia(env, { importMode = false } = {}) {
  const { id, p, body, gate, abInfo } = env;
  let linkInput = '';
  const fileLbl = importMode ? '파일 첨부' : '파일로 직접 넣기';
  const isLinkAsset = (a) => a.source_type === 'douyin' || a.source_type === 'xiaohongshu';
  let thumbLead = p().options?.thumb_lead !== false;
  const running = () => p().attributes?.link_prep?.status === 'running' && p().attributes?.link_prep?.step === 'media';
  const included = () => env.assets.filter((a) => a.include_in_post);
  let busyMsg = '';
  // 글 작성은 '상품 정보(특징·장점)'와 '촬영 분석의 확인된 특징'을 근거로 쓴다. 예전 3단계(상품만으로 AI 제작)의
  // '자동 준비'가 이 둘을 모아 두었으므로, 그 화면을 없앤 뒤에도 글이 뻔해지지 않게 여기서 상품당 한 번 모은다.
  let factsMsg = '';
  let factsBusy = false;
  gate.ok = () => !running() && !busyMsg && included().length > 0;
  gate.reason = () => (running() ? '원본 영상·사진을 가져오는 중이에요.' : busyMsg ? '불러오는 중이에요.' : !included().length ? (importMode && !env.assets.some(isLinkAsset) ? '샤오홍슈 링크로 불러오거나 파일을 첨부하세요.' : '게시할 영상·사진을 1개 이상 고르세요.') : '');
  gate.msg = '';
  const refresh = async () => { await env.reload(); await loadPreviewMedia(env); env.drawPreview(); draw(); env.redrawBanner?.(); };

  const canCap = (a) => a.asset_type === 'video' && a.kind === 'original_video';
  const card = (a, label) => `<div class="media ${a.include_in_post ? 'picked' : 'excluded'}">
      <div class="frame" data-view="${a.id}" data-type="${a.asset_type}" title="${canCap(a) ? '눌러서 재생 · 원하는 장면을 캡처' : '크게 보기'}">${a.thumb_url ? `<img src="${a.thumb_url}" alt="" loading="lazy">` : ''}${a.asset_type === 'video' ? '<div class="play"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg></div>' : ''}
        <button type="button" class="media-x" data-del="${a.id}" title="지우기" aria-label="지우기">×</button></div>
      <div class="meta"><div class="row"><span class="badge">${esc(label)}</span></div>
        <span class="faint">${a.width || '?'}×${a.height || '?'}${a.asset_type === 'video' && a.duration ? ` · ${Math.round(a.duration)}초` : ''}</span>
        ${a.asset_type === 'video' ? `<button type="button" class="btn sm" data-thumb="${a.id}" title="영상의 원하는 장면을 첫 화면(커버)으로 지정">🖼 첫 썸네일${a.thumb_sec != null ? ` · ${Number(a.thumb_sec).toFixed(1)}초` : ''}</button>` : ''}</div>
      <div class="acts ${canCap(a) && !a.clip_range && a.duration > 1.5 ? 'acts3' : ''}"><button data-include="${a.id}" data-on="${a.include_in_post ? 1 : 0}">${a.include_in_post ? '✓ 게시' : '게시 안 함'}</button>${canCap(a) ? `<button data-cap="${a.id}" title="영상에서 원하는 장면을 골라 사진으로">📸 캡처</button>` : ''}${a.asset_type === 'video' && !a.clip_range && a.duration > 1.5 ? `<button data-clip="${a.id}" title="필요한 구간만 잘라 게시용 영상으로">✂ 자르기</button>` : ''}</div></div>`;
  const fmtS = (x) => `${Number(x).toFixed(1)}초`;
  const own = (a) => (isLinkAsset(a) && /직접 올림/.test(a.rights_note || '') ? ' (직접 올림)' : '');
  const labelOf = (a) => (a.kind === 'ai_image' ? 'AI 이미지' : a.kind === 'ai_video' || a.kind === 'final_video' ? 'AI 영상' : a.clip_range ? `구간 ${Number(a.clip_range.start).toFixed(1)}~${fmtS(a.clip_range.end)}` : a.asset_type === 'video' ? `원본 영상${own(a)}` : a.frame_of ? (a.frame_of.auto ? '영상 첫 장면' : `영상 장면 ${fmtS(a.frame_of.at)}`) : a.source_type === 'coupang' ? '쿠팡 상품 이미지' : a.source_type === 'upload' ? '직접 올림' : `원본 사진${own(a)}`);

  function draw(err) {
    const li = p().attributes?.link_import || {};
    const lm = p().attributes?.link_match || null;
    const src = LINK_SRC[li.platform] || '원문';
    const linkA = env.assets.filter(isLinkAsset);
    const cp = env.assets.filter((a) => a.source_type === 'coupang' || a.source_type === 'upload');
    // 예전에 만들어 둔 AI 이미지·영상이 남아 있으면 여기서 게시 여부를 볼 수 있게
    const aiA = importMode ? env.assets.filter((a) => a.kind === 'ai_image' || a.kind === 'final_video') : [];
    abInfo.textContent = included().length ? `게시할 소재 ${included().length}개 (영상이 맨 앞)` : '';
    body.innerHTML = `
      ${err ? errorBox(err) : ''}
      <div class="card">
        <div class="card-head"><div><h2>${importMode ? '미디어 불러오기' : `${esc(src)} 원본 영상·사진`}</h2>
          <div class="hint">${li.username ? `@${esc(li.username)} · ` : ''}${li.url ? `<a href="${esc(li.url)}" target="_blank" rel="noopener">원문 보기 ↗</a> · ` : ''}${importMode ? '고른 쿠팡 상품은 그대로 두고 원본 영상·사진만 가져와요. ' : ''}워터마크·자막은 손대지 않고, 영상은 원래 소리를 빼고 무음 영상으로 바꿔요.</div></div>
          <div class="row" style="gap:6px;flex-wrap:wrap;justify-content:flex-end">
            ${li.url && (linkA.length || !running()) ? `<button class="btn sm" id="reimport" data-busy="가져오는 중…" ${running() || busyMsg ? 'disabled' : ''}>원본 다시 가져오기</button>` : ''}
            ${importMode || running() || busyMsg ? '' : `<label class="btn sm" style="cursor:pointer" title="휴대폰·PC에 저장해 둔 원문 영상·사진을 직접 넣어요">📎 파일로 직접 넣기<input type="file" id="linkFiles" multiple accept="${LINK_FILE_ACCEPT}" hidden></label>`}</div></div>
        ${importMode ? `<div class="import-ways">
          <div class="import-way">
            <label class="lbl" for="xhsUrl">🔗 샤오홍슈 링크로 불러오기</label>
            <div class="row" style="gap:6px;flex-wrap:nowrap"><input class="input" id="xhsUrl" inputmode="url" autocomplete="off" placeholder="샤오홍슈 글 주소나 앱 공유 문구 붙여 넣기" value="${esc(linkInput)}" ${busyMsg ? 'disabled' : ''}>
              <button type="button" class="btn primary" id="xhsGo" data-busy="불러오는 중…" ${busyMsg ? 'disabled' : ''}>불러오기</button></div>
            <div class="hint">원본 영상·사진을 그대로 가져와요. 도우인 링크도 돼요.</div></div>
          <div class="import-way">
            <span class="lbl">📎 파일 첨부로 넣기</span>
            <div class="row" style="gap:8px;align-items:center;flex-wrap:wrap">${busyMsg || running() ? '<button type="button" class="btn" disabled>파일 선택</button>' : `<label class="btn" style="cursor:pointer">파일 선택<input type="file" id="linkFiles" multiple accept="${LINK_FILE_ACCEPT}" hidden></label>`}
              <span class="hint">저장해 둔 원본 영상(MP4·MOV, 200MB까지)·사진(JPG·PNG·HEIC). 여러 개 한 번에 고를 수 있어요. 영상은 원래 소리를 빼고 무음 영상으로 바꿔 저장해요.</span></div></div>
        </div>` : ''}
        ${factsMsg ? `<div class="alert info" style="margin-bottom:10px">${esc(factsMsg)}</div>` : ''}
        ${running() ? '<div class="alert"><span class="spin" style="width:12px;height:12px"></span> 원본 영상·사진을 가져오는 중이에요. 영상은 길이·화질에 따라 몇 분 걸릴 수 있어요(4K는 Threads 규격으로 줄여요).</div>' : ''}
        ${busyMsg ? `<div class="alert"><span class="spin" style="width:12px;height:12px"></span> ${esc(busyMsg)}</div>` : ''}
        ${(li.import_notes || []).map((x) => `<div class="alert warn">${esc(x)}</div>`).join('')}
        ${(li.import_errors || []).length ? `<div class="alert bad"><b>일부를 가져오지 못했어요.</b> ${li.import_errors.map(esc).join(' / ')}<div class="hint">${li.import_errors.some((x) => /403/.test(x)) ? `${esc(src)} 파일 서버가 우리 서버의 다운로드를 막았어요. "원본 다시 가져오기"로 다시 시도하거나, 원문 영상·사진을 저장해 두었다가 "${fileLbl}"로 올려 주세요.` : `링크 주소가 만료됐을 수 있어요. "원본 다시 가져오기"를 누르거나, 저장해 둔 파일을 "${fileLbl}"로 올려 주세요.`}</div></div>` : ''}
        ${linkA.length ? `<div class="media-grid">${linkA.map((a) => card(a, labelOf(a))).join('')}</div>` : running() ? '<div class="skeleton" style="height:120px"></div>' : importMode ? '' : empty('가져온 원본 영상·사진이 없어요.', '휴대폰·PC에 저장해 둔 원문 영상·사진을 "파일로 직접 넣기"로 올릴 수 있어요.')}
      </div>
      ${aiA.length ? `<div class="card"><div class="card-head"><div><h2>AI로 만든 이미지·영상</h2><div class="hint">불러온 원본을 게시하면 자동으로 빠져요. 같이 올리고 싶으면 "게시"를 켜세요.</div></div></div>
        <div class="media-grid">${aiA.map((a) => card(a, labelOf(a))).join('')}</div></div>` : ''}
      <div class="card">
        <div class="card-head"><div><h2>쿠팡 상품 이미지</h2><div class="hint">원본 대신 쿠팡 상품 이미지로 올리고 싶을 때만 누르세요.</div></div>
          ${cp.length ? '<button class="btn sm" id="useCp" data-busy="바꾸는 중…">쿠팡 이미지로 게시</button>' : ''}</div>
        ${lm?.kind === 'similar' ? `<div class="alert warn" style="margin-bottom:10px">쿠팡에 같은 상품이 없어 <b>비슷한 상품</b>으로 연결했어요${lm.reason ? ` (${esc(lm.reason)})` : ''}. 댓글에도 "비슷한 상품"이라고 밝혀요. 다른 상품으로 바꾸려면 쿠팡 매칭에서 고르세요.</div>` : lm?.kind === 'same' ? '<div class="hint" style="margin-bottom:10px">원본과 같은 상품으로 연결했어요.</div>' : ''}
        ${cp.length ? `<div class="media-grid">${cp.map((a) => card(a, labelOf(a))).join('')}</div>` : `<div class="hint">${p().matched_candidate_id ? '쿠팡 상품 이미지가 없어요.' : '쿠팡 상품을 고르면 자동으로 가져와요.'}</div>`}
        <details style="margin-top:10px"><summary>내 사진·영상 직접 올리기 (직접 촬영·소유)</summary>
          <div class="stack" style="margin-top:8px"><input type="file" id="ownFiles" multiple accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime" class="input"><button class="btn sm" id="ownUp" data-busy="올리는 중…">올리기</button></div></details>
      </div>
      ${env.assets.some((a) => a.asset_type === 'video') ? `<div class="card"><label class="row hint" style="cursor:pointer;align-items:flex-start"><input type="checkbox" id="thumbLead" ${thumbLead ? 'checked' : ''}> <span><b>스레드·페이스북도 첫 썸네일 맞추기</b> — 켜면 지정한 시점의 정지 장면을 발행용 영상 맨 앞에 아주 짧게(약 0.12초) 붙여 첫 화면을 맞춰요(인스타그램 릴스는 thumb_offset 으로 처리). 끄면 스레드·페이스북은 영상 첫 장면이 그대로 보여요.</span></label></div>` : ''}`;
    body.querySelectorAll('[data-view]').forEach((f) => {
      f.onclick = (e) => {
        if (e.target.closest('[data-del]')) return;
        const a = env.assets.find((x) => String(x.id) === f.dataset.view);
        if (a && canCap(a)) openCapture(a); else openMedia(f.dataset.view, f.dataset.type);
      };
    });
    body.querySelectorAll('[data-cap]').forEach((b) => { b.onclick = () => openCapture(env.assets.find((x) => String(x.id) === b.dataset.cap)); });
    body.querySelectorAll('[data-thumb]').forEach((b) => { b.onclick = () => openThumbPicker(env.assets.find((x) => String(x.id) === b.dataset.thumb), async () => { await refresh(); }); });
    const tl = body.querySelector('#thumbLead');
    if (tl) tl.onchange = async () => { thumbLead = tl.checked; try { await api.patch(`/products/${id}`, { options: { thumb_lead: thumbLead } }); } catch (x) { toast(x.message, 'bad'); } };
    body.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation();
        const a = env.assets.find((x) => String(x.id) === b.dataset.del);
        if (!a) return;
        const frames = a.asset_type === 'video' ? env.assets.filter((x) => x.frame_of?.video === a.id) : [];
        const what = a.clip_range ? '잘라낸 영상' : a.asset_type === 'video' ? '이 영상' : '이 사진';
        const msg = frames.length ? `${what}을 지울까요?\n이 영상에서 만든 캡처 사진 ${frames.length}장도 함께 지워요.` : `${what}을 지울까요?${a.clip_range ? ' 원래 영상은 그대로 남아 있어요.' : ''}`;
        if (!(await confirmBox(msg, { ok: '지우기', danger: true }))) return;
        try {
          const r = await api.del(`/assets/${a.id}${frames.length ? '?with_frames=1' : ''}`);
          toast(`지웠어요${(r?.deleted?.length || 1) > 1 ? ` (캡처 사진 ${r.deleted.length - 1}장 포함)` : ''}.`);
          await refresh();
        } catch (x) { toast(x.message, 'bad'); }
      };
    });
    body.querySelectorAll('[data-include]').forEach((b) => {
      b.onclick = () => busy(b, async () => { try { await api.patch(`/assets/${b.dataset.include}`, { include_in_post: b.dataset.on !== '1' }); await refresh(); } catch (x) { toast(x.message, 'bad'); } });
    });
    body.querySelectorAll('[data-clip]').forEach((b) => { b.onclick = () => openClipper(env.assets.find((x) => String(x.id) === b.dataset.clip)); });
    body.querySelector('#useCp')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { const r = await api.post(`/products/${id}/link/use-coupang`); toast(`쿠팡 상품 이미지 ${r.included}장으로 바꿨어요. 원본 영상·사진은 게시하지 않아요.`); await refresh(); } catch (x) { toast(x.message, 'bad'); }
    }));
    const goImport = (btn) => busy(btn, async () => {
      linkInput = body.querySelector('#xhsUrl')?.value.trim() || '';
      if (!linkInput) { toast('샤오홍슈 링크를 넣어 주세요.', 'bad'); return; }
      busyMsg = '샤오홍슈 글을 읽고 원본 영상·사진을 가져오는 중이에요… 영상은 길이·화질에 따라 몇 분 걸릴 수 있어요.'; draw();
      try {
        const r = await api.run(`/products/${id}/media/import-link`, { url: linkInput });
        busyMsg = ''; linkInput = '';
        toast(`불러왔어요: 영상 ${r.video ? 1 : 0}개 · 사진 ${r.images + (r.frame ? 1 : 0)}장`);
        await refresh();
      } catch (x) { busyMsg = ''; await refresh().catch(() => {}); draw(x); }
    });
    body.querySelector('#xhsUrl')?.addEventListener('input', (e) => { linkInput = e.currentTarget.value; });
    body.querySelector('#xhsGo')?.addEventListener('click', (e) => goImport(e.currentTarget));
    body.querySelector('#xhsUrl')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); goImport(body.querySelector('#xhsGo')); } });
    body.querySelector('#reimport')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      busyMsg = '원본 글을 다시 읽고 영상·사진을 가져오는 중이에요…'; draw();
      try { const r = await api.run(`/products/${id}/link/reimport`); busyMsg = ''; toast(`가져왔어요: 영상 ${r.video ? 1 : 0}개 · 사진 ${r.images + (r.frame ? 1 : 0)}장`); await refresh(); } catch (x) { busyMsg = ''; await refresh().catch(() => {}); draw(x); }
    }));
    body.querySelector('#linkFiles')?.addEventListener('change', async (e) => {
      const files = [...e.currentTarget.files];
      if (!files.length) return;
      const errs = [];
      let v = 0;
      let im = 0;
      const notes = [];
      for (const [i, f] of files.entries()) {
        const isVid = /^video\//.test(f.type) || /\.(mp4|mov|m4v|webm)$/i.test(f.name);
        const cap = isVid ? 200 : 30;
        if (f.size > cap * 1048576) { errs.push(`${f.name}: ${isVid ? '영상' : '사진'}은 ${cap}MB까지 넣을 수 있어요`); continue; }
        busyMsg = `${files.length > 1 ? `(${i + 1}/${files.length}) ` : ''}${f.name} 올리는 중… ${isVid ? '영상은 Threads 규격으로 맞추느라 1~2분 걸릴 수 있어요.' : ''}`;
        draw();
        try {
          const r = await api.upload(`/products/${id}/link/upload`, f, { timeoutMs: 20 * 60000 });
          if (r?.video) v += 1;
          if (r?.image) im += 1;
          if (r?.frame) im += 1;
          notes.push(...(r?.notes || []));
        } catch (x) { errs.push(`${f.name}: ${x.message}`); }
      }
      busyMsg = '';
      await refresh().catch(() => draw());
      if (v || im) toast(`넣었어요: 영상 ${v}개 · 사진 ${im}장${notes.length ? ` · ${notes.join(' ')}` : ''}`);
      if (errs.length) toast(errs.join(' / '), 'bad');
    });
    body.querySelector('#ownUp')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const errs = [];
      for (const f of body.querySelector('#ownFiles').files) { try { await api(`/products/${id}/assets/upload?rights=owned`, { method: 'POST', raw: f, headers: { 'content-type': 'application/octet-stream' } }); } catch (x) { errs.push(`${f.name}: ${x.message}`); } }
      if (errs.length) toast(errs.join(' / '), 'bad'); else toast('올렸어요.');
      await refresh();
    }));
  }
  /** 장면 캡처: 영상을 보다가 원하는 위치에서 "이 장면 캡처" → 그 장면을 사진으로 (여러 장 가능) */
  function openCapture(a) {
    if (!a) return;
    let made = 0;
    const m = modal(`<h3 style="margin:0 0 6px">장면 캡처</h3>
      <div class="hint" style="margin-bottom:8px">영상을 재생하거나 막대를 움직여 원하는 장면에 멈춘 뒤 <b>📸 이 장면 캡처</b>를 누르세요. 캡처한 사진은 게시에 바로 들어가요. 여러 장 만들 수 있어요.</div>
      <video id="capV" src="/api/assets/${a.id}/file" controls playsinline preload="auto" style="width:100%;max-height:52vh;background:#000;border-radius:10px;display:block"></video>
      <div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap;align-items:center">
        <button type="button" class="btn sm" data-step="-0.1" title="0.1초 앞으로">◀ 0.1초</button>
        <button type="button" class="btn sm" data-step="0.1" title="0.1초 뒤로">0.1초 ▶</button>
        <span class="faint" id="capT" style="font-variant-numeric:tabular-nums">0.0초</span>
        <span class="faint" id="capN"></span>
      </div>
      <div class="row" style="justify-content:flex-end;gap:8px;margin-top:12px;flex-wrap:wrap">
        <button type="button" class="btn" data-close>닫기</button>
        <button type="button" class="btn primary" id="capOk" data-busy="캡처 중…">📸 이 장면 캡처</button>
      </div>`);
    const v = m.el.querySelector('#capV');
    const showT = () => { m.el.querySelector('#capT').textContent = `현재 ${(v.currentTime || 0).toFixed(1)}초${Number.isFinite(v.duration) ? ` / ${v.duration.toFixed(1)}초` : ''}`; };
    v.addEventListener('timeupdate', showT);
    v.addEventListener('seeked', showT);
    v.addEventListener('loadedmetadata', showT);
    m.el.querySelectorAll('[data-step]').forEach((b) => { b.onclick = () => { v.pause(); v.currentTime = Math.max(0, Math.min(v.duration || 0, (v.currentTime || 0) + Number(b.dataset.step))); }; });
    m.el.querySelector('#capOk').onclick = (e) => busy(e.currentTarget, async () => {
      v.pause();
      try {
        const r = await api.post(`/products/${id}/assets/${a.id}/capture`, { at: v.currentTime || 0 });
        made += 1;
        m.el.querySelector('#capN').textContent = `· 캡처 ${made}장 만들었어요`;
        toast(`${r.at.toFixed(1)}초 장면을 사진으로 만들어 게시에 넣었어요.`);
        await refresh();
      } catch (x) { toast(x.message, 'bad'); }
    });
  }
  /** 영상 구간 자르기: 보면서 시작·끝을 고르고, 구간만 미리 재생한 뒤 자르기 */
  function openClipper(a) {
    if (!a) return;
    const total = Number(a.duration) || 0;
    const m = modal(`<h3 style="margin:0 0 6px">영상 구간 자르기</h3>
      <div class="hint" style="margin-bottom:8px">영상을 보다가 원하는 장면에서 <b>시작으로</b>·<b>끝으로</b>를 누르거나 막대를 움직이세요. 잘라낸 영상은 새로 추가되고, 원래 영상은 지우지 않고 게시에서만 빼요.</div>
      <video id="cv" src="/api/assets/${a.id}/file" controls playsinline preload="auto" style="width:100%;max-height:40vh;background:#000;border-radius:10px;display:block"></video>
      <div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap">
        <button type="button" class="btn sm" id="cvS">지금 장면을 시작으로</button>
        <button type="button" class="btn sm" id="cvE">지금 장면을 끝으로</button>
        <span class="faint" style="font-size:12px">길이 빠르게:</span>${[3, 5, 10, 15].map((n) => `<button type="button" class="btn sm" data-len="${n}">${n}초</button>`).join('')}
      </div>
      <div class="stack" style="gap:6px;margin-top:10px">
        <label class="row" style="gap:8px;align-items:center"><span style="flex:none;min-width:2.4em;white-space:nowrap">시작</span><input type="range" id="rS" min="0" max="${total}" step="0.1" style="flex:1"><input class="input" id="nS" type="number" min="0" max="${total}" step="0.1" style="width:76px;flex:none"><span class="faint">초</span></label>
        <label class="row" style="gap:8px;align-items:center"><span style="flex:none;min-width:2.4em;white-space:nowrap">끝</span><input type="range" id="rE" min="0" max="${total}" step="0.1" style="flex:1"><input class="input" id="nE" type="number" min="0" max="${total}" step="0.1" style="width:76px;flex:none"><span class="faint">초</span></label>
      </div>
      <div id="cvInfo" class="hint" style="margin-top:6px"></div>
      <div class="row" style="justify-content:flex-end;gap:8px;margin-top:12px;flex-wrap:wrap">
        <button type="button" class="btn" id="cvPlay">▶ 구간 미리보기</button>
        <button type="button" class="btn" data-close>취소</button>
        <button type="button" class="btn primary" id="cvOk" data-busy="자르는 중…">이 구간으로 자르기</button>
      </div>`);
    const $ = (s) => m.el.querySelector(s);
    const v = $('#cv');
    let dur = total;
    const r1 = (x) => Math.round(x * 10) / 10;
    const st = { s: 0, e: r1(Math.min(dur || 5, 5)) };
    let stopAt = null;
    const paint = () => {
      $('#rS').value = st.s; $('#nS').value = st.s.toFixed(1); $('#rE').value = st.e; $('#nE').value = st.e.toFixed(1);
      const len = st.e - st.s;
      const bad = len < 1;
      $('#cvInfo').innerHTML = bad ? '<span style="color:var(--bad)">끝이 시작보다 1초 이상 뒤여야 해요.</span>' : `잘라낼 구간: <b>${st.s.toFixed(1)}초 ~ ${st.e.toFixed(1)}초</b> · 길이 <b>${len.toFixed(1)}초</b>`;
      $('#cvOk').disabled = bad;
    };
    const set = (k, x, seek = true) => {
      st[k] = Math.max(0, Math.min(dur, r1(Number(x) || 0)));
      if (seek) { stopAt = null; v.pause(); try { v.currentTime = st[k]; } catch { /* 아직 불러오는 중 */ } }
      paint();
    };
    v.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(v.duration) && v.duration > 0) {
        dur = r1(v.duration);
        for (const k of ['#rS', '#rE', '#nS', '#nE']) $(k).max = dur;
        if (st.e > dur || !total) st.e = r1(Math.min(dur, 5));
        paint();
      }
    });
    v.addEventListener('timeupdate', () => { if (stopAt != null && v.currentTime >= stopAt) { v.pause(); stopAt = null; } });
    $('#rS').oninput = (e) => set('s', e.target.value);
    $('#rE').oninput = (e) => set('e', e.target.value);
    $('#nS').onchange = (e) => set('s', e.target.value);
    $('#nE').onchange = (e) => set('e', e.target.value);
    $('#cvS').onclick = () => { st.s = r1(v.currentTime || 0); if (st.e - st.s < 1) st.e = r1(Math.min(dur, st.s + 5)); paint(); };
    $('#cvE').onclick = () => { st.e = r1(v.currentTime || 0); paint(); };
    m.el.querySelectorAll('[data-len]').forEach((b) => { b.onclick = () => { st.e = r1(Math.min(dur, st.s + Number(b.dataset.len))); paint(); }; });
    $('#cvPlay').onclick = () => { stopAt = st.e; v.currentTime = st.s; v.play().catch(() => {}); };
    $('#cvOk').onclick = (e) => busy(e.currentTarget, async () => {
      try {
        const r = await api.run(`/products/${id}/assets/${a.id}/clip`, { start: st.s, end: st.e });
        m.close();
        toast(`${r.start.toFixed(1)}~${r.end.toFixed(1)}초 구간 영상을 만들어 게시에 넣었어요. 원래 영상은 게시에서 뺐어요.`);
        await refresh();
      } catch (x) { toast(x.message, 'bad'); }
    });
    paint();
  }
  /** 글에 쓸 상품 사실 모으기 — 예전 3단계 '자동 준비'가 하던 일을 그대로 이어받는다 */
  const ensureFacts = async () => {
    if (!importMode || factsBusy) return;
    const gem = env.conn?.items?.find((x) => x.provider === 'gemini');
    if (!gem || gem.status !== 'connected') return; // Gemini가 없으면 상품명·가격만으로 쓴다
    const needInfo = !p().attributes?.product_info;
    const needAnalysis = !env.data()?.analysis && env.assets.some((a) => a.kind === 'original_image' && a.usable);
    if (!needInfo && !needAnalysis) return;
    factsBusy = true;
    try {
      if (needInfo) {
        factsMsg = '글에 쓸 상품 특징·장점을 웹에서 모으는 중이에요 (상품당 한 번).';
        draw();
        await api.run(`/products/${id}/info/web`).catch(() => null);
      }
      if (needAnalysis) {
        factsMsg = '상품 사진을 살펴 글에 쓸 특징을 확인하는 중이에요 (상품당 한 번).';
        draw();
        await api.run('/media/analyze', { product_id: id }).catch(() => null);
      }
    } finally {
      factsBusy = false;
      factsMsg = '';
      await refresh().catch(() => draw());
    }
  };
  draw();
  ensureFacts().catch(() => {});
  return undefined;
}

/**
 * 영상 첫 썸네일(커버) 시점 고르기 (2026-12-16 사용자 요청)
 * 영상을 보며 원하는 장면을 첫 화면으로 지정하면 그 시점 프레임을 뽑아 미리보기 썸네일도 갱신한다.
 */
function openThumbPicker(a, onSaved) {
  if (!a) return;
  const total = Number(a.duration) || 0;
  let cur = a.thumb_sec != null ? Number(a.thumb_sec) : null;
  let val = cur == null ? 0 : cur;
  let dur = total;
  const r1 = (x) => Math.round(x * 10) / 10;
  const m = modal(`<h3 style="margin:0 0 6px">영상 첫 썸네일 시점</h3>
    <div class="hint" style="margin-bottom:8px">영상을 재생하거나 막대를 움직여 <b>첫 화면(커버)</b>으로 보여 줄 장면을 고르세요. 고른 시점의 화면이 썸네일로 보이고, 재생은 처음(0초)부터 돼요. 인스타그램 릴스는 그 장면이 커버로 지정되고, 스레드·페이스북은 그 장면을 아주 짧게 앞에 붙여 커버를 맞춰요.</div>
    <video id="tpV" src="/api/assets/${a.id}/file" controls playsinline preload="auto" style="width:100%;max-height:46vh;background:#000;border-radius:10px;display:block"></video>
    <div class="row" style="gap:8px;margin-top:8px;align-items:center;flex-wrap:wrap">
      <span class="faint" style="font-variant-numeric:tabular-nums" id="tpNow">현재 0.0초</span>
      <button type="button" class="btn sm primary" id="tpUse">현재 재생 위치로 지정</button>
      <button type="button" class="btn sm" id="tpReset">기본(앞부분)으로</button>
    </div>
    <label class="row" style="gap:8px;align-items:center;margin-top:10px"><span style="flex:none;min-width:6.5em;white-space:nowrap">썸네일 시점</span><input type="range" id="tpR" min="0" max="${Math.max(0.1, total || 5)}" step="0.1" style="flex:1"><input class="input" id="tpN" type="number" min="0" max="${total || ''}" step="0.1" style="width:82px;flex:none"><span class="faint">초</span></label>
    <div class="row" style="gap:10px;align-items:center;margin-top:8px">
      <img id="tpPrev" src="${esc(a.thumb_url || '')}" alt="현재 썸네일" style="width:54px;height:72px;object-fit:cover;border-radius:8px;background:#eee;flex:none">
      <span class="hint" id="tpInfo" style="flex:1;min-width:0"></span>
    </div>
    <div id="tpOut"></div>
    <div class="row" style="justify-content:flex-end;gap:8px;margin-top:12px;flex-wrap:wrap"><button type="button" class="btn" data-close>닫기</button><button type="button" class="btn primary" id="tpOk" data-busy="썸네일 뽑는 중…">이 장면을 첫 썸네일로</button></div>`);
  const $ = (s) => m.el.querySelector(s);
  const v = $('#tpV');
  const paint = () => {
    $('#tpR').value = val; $('#tpN').value = val.toFixed(1);
    $('#tpInfo').textContent = cur == null ? `지금은 기본 썸네일(앞부분 자동)${dur ? ` · 영상 ${dur.toFixed(1)}초` : ''}` : `지정한 시점 ${cur.toFixed(1)}초${dur ? ` / ${dur.toFixed(1)}초` : ''}`;
  };
  const setVal = (x, seek = true) => {
    val = Math.max(0, Math.min(dur || 99999, r1(Number(x) || 0)));
    if (seek) { v.pause(); try { v.currentTime = val; } catch { /* 아직 불러오는 중 */ } }
    paint();
  };
  const showNow = () => { $('#tpNow').textContent = `현재 ${(v.currentTime || 0).toFixed(1)}초${dur ? ` / ${dur.toFixed(1)}초` : ''}`; };
  v.addEventListener('loadedmetadata', () => { if (Number.isFinite(v.duration) && v.duration > 0) { dur = r1(v.duration); $('#tpR').max = dur; $('#tpN').max = dur; } if (cur != null) setVal(cur, true); else paint(); });
  v.addEventListener('timeupdate', showNow);
  v.addEventListener('seeked', showNow);
  $('#tpR').oninput = (e) => setVal(e.target.value);
  $('#tpN').onchange = (e) => setVal(e.target.value);
  $('#tpUse').onclick = () => setVal(v.currentTime || 0, false);
  const save = async (value, btn) => busy(btn, async () => {
    try {
      const r = await api.patch(`/assets/${a.id}`, { thumb_sec: value });
      cur = r.asset?.thumb_sec != null ? Number(r.asset.thumb_sec) : null;
      if (cur != null) val = cur;
      if (r.asset?.thumb_url) $('#tpPrev').src = `${r.asset.thumb_url}${r.asset.thumb_url.includes('?') ? '&' : '?'}t=${Date.now()}`;
      paint();
      toast(value == null ? '기본 썸네일(앞부분)으로 되돌렸어요.' : `${Number(value).toFixed(1)}초 장면을 첫 썸네일로 정했어요.`);
      if (onSaved) await onSaved(r.asset);
    } catch (x) { $('#tpOut').innerHTML = errorBox(x); }
  });
  $('#tpReset').onclick = (e) => save(null, e.currentTarget);
  $('#tpOk').onclick = (e) => save(val, e.currentTarget);
  paint();
}

// ================= 4. 글 작성 =================
async function stepWrite(env) {
  const { id, p, body, gate, abInfo, preview } = env;
  // 참고할 최신 인기 글은 화면에 보이지 않고 서버가 알아서 고른다 (최근 스레드 본문·첫 댓글 흐름을 자동으로 학습해 반영)
  const [{ persona, comment_templates: tpls, account_persona: hasAccPersona, formats = [] }, rvRes] = await Promise.all([api.get(`/persona${preview.account_id ? `?account_id=${preview.account_id}` : ''}`), api.get(`/products/${id}/reviews`).catch(() => null)]);
  let rv = rvRes;
  const accLabel = (() => { const a = env.accounts.find((x) => x.id === preview.account_id); return a ? (a.label || `@${a.username}`) : null; })();
  const d = p().draft || {};
  let useReviews = !!p().options?.use_reviews;
  const st = { style: d.style || persona.style, tpl: d.comment_template || persona.comment_template, mode: persona.mode === 'custom' ? 'custom' : 'auto' };
  const autoMode = st.mode === 'auto';
  let validation = d.validation || null;
  gate.ok = () => validation?.ok;
  gate.msg = '본문을 만들고 검사를 통과해야 발행으로 넘어갈 수 있어요.';
  const chips = (name, opts, cur) => opts.map((v) => `<button type="button" class="pchip ${cur === v ? 'on' : ''}" data-p="${name}" data-v="${esc(v)}">${cur === v ? '✓ ' : ''}${esc(v)}</button>`).join('');
  body.innerHTML = `
    ${!p().affiliate?.shorten_url ? '<div class="alert bad" style="margin-bottom:12px"><b>파트너스 링크가 없어요.</b>쿠팡 매칭 단계에서 동일 상품을 선택하세요.</div>' : ''}
    <div class="card"><div class="card-head"><div><h2>계정 글쓰기 페르소나${accLabel ? ` · ${esc(accLabel)}` : ''}</h2><div class="hint">${accLabel ? (hasAccPersona ? '이 계정에 저장된 페르소나예요. 위에서 작성 계정을 바꾸면 그 계정의 페르소나로 바뀌어요.' : '이 계정은 아직 따로 정한 페르소나가 없어 회원 기본을 보여줘요. 저장하면 이 계정 전용이 돼요.') : '저장하면 다음 글부터 자동 적용돼요.'}</div></div><button class="btn sm" id="savePersona">이 계정에 저장</button></div>
      <div class="field" style="margin-bottom:4px"><label>캐릭터·말투 방식</label>
        <div class="row" style="gap:6px">
          <button type="button" class="pchip ${st.mode === 'auto' ? 'on' : ''}" data-pm="auto">${st.mode === 'auto' ? '✓ ' : ''}🤖 AI 완전자동</button>
          <button type="button" class="pchip ${st.mode === 'custom' ? 'on' : ''}" data-pm="custom">${st.mode === 'custom' ? '✓ ' : ''}🎭 캐릭터 설정</button>
        </div>
        <div class="hint" style="margin-top:6px" id="pmHint">${st.mode === 'auto' ? 'AI가 시간대·트렌드에 맞춰 반응이 가장 잘 나오는 캐릭터와 말투를 자동으로 골라 써요.' : '아래에 고른 캐릭터·말투를 그대로 써요.'}</div>
      </div>
      <div class="stack" id="persona" style="${autoMode ? 'display:none' : ''}">
        <div><div class="hint">연령</div><div class="chips">${chips('age', ['20대', '30대', '40대 초반', '40대 후반', '50대+', '무관'], persona.age)}</div></div>
        <div><div class="hint">성별</div><div class="chips">${chips('gender', ['남자', '여자', '무관'], persona.gender)}</div></div>
        <div><div class="hint">직업</div><div class="chips">${chips('job', ['직장인', '자영업', '사업', '주부', '학생', '무관'], persona.job)}</div></div>
        <div><div class="hint">말투</div><div class="chips">${chips('tone', ['스레드 썰체', '발랄한 해요체', '친근한 반말', '다정한 존댓말', '담백한 정보체', '유머러스'], persona.tone)}</div></div>
      </div></div>
    ${p().attributes?.creative ? `<div class="concept-card" style="margin-bottom:14px"><b>🎯 이번 콘셉트 · ${esc(p().attributes.creative.label)}</b><div class="hint" style="margin-top:4px">이미지 장면(${esc(p().attributes.creative.scene_ko || '')})과 어울리게 본문을 써요. 최근 글과 다른 방식으로 시작해요.</div></div>` : ''}
    <div class="card"><div class="card-head"><div><h2>본문 만들기</h2><div class="hint" id="genHint"></div></div></div>
      <div class="row" style="gap:8px"><span class="hint">글 방향</span><select class="input" id="fmtPick" style="flex:1;min-width:0;width:auto"><option value="">자동 (최신 트렌드로 새로 쓰기)</option>${formats.map((f) => `<option value="${f.id}" ${d.format_forced && d.pattern === f.id ? 'selected' : ''}>포맷 지정 · ${f.no}. ${esc(f.label)}</option>`).join('')}</select></div>
      <div class="hint" style="margin-top:10px">AI가 상품 특성과 최신 트렌드에 맞춰 <b>주변 인물 썰 · 생활 공감 · 반전·어그로 · 발견·고민 해결</b> 중 가장 어울리는 각도를 스스로 골라 후보 3개를 만들어요. 실제로 써 보지 않은 상품의 경험담은 지어내지 않아요(공정위 기준). 직접 써 본 내용이 있으면 아래 <b>강조할 포인트·추가 요청</b>에 적어 주세요.</div>
      ${rv ? `<div class="rv-opt" id="rvCard"><label class="row" style="gap:8px;align-items:center;cursor:pointer"><input type="checkbox" id="useRv" ${useReviews ? 'checked' : ''}><b>쿠팡 베스트 리뷰로 쓰기</b><span class="badge">선택</span>${rv.coupang_url ? `<a class="faint" style="margin-left:auto;font-size:12.5px" href="${esc(rv.coupang_url)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">쿠팡 리뷰 열기 ↗</a>` : ''}</label>
        <div id="rvWrap" ${useReviews ? '' : 'hidden'}><div class="hint" style="margin:6px 0 10px">쿠팡 상품 페이지의 <b>상품 리뷰(베스트순)</b>를 캡처해 올리거나 글을 복사해 붙여 넣으면, 구매자들이 실제로 말한 장점·쓰는 장면을 기초로 본문을 써요. 리뷰가 ${rv.min_reviews}개보다 적으면 지금 방식으로 써요. 서버에서는 쿠팡 페이지가 막혀 있어 리뷰를 직접 넣어 주셔야 해요.</div><div id="rvBody"></div></div></div>` : ''}
      <div class="row" style="margin-top:10px"><input class="input" id="extra" placeholder="강조할 포인트·추가 요청 (선택) 예: 혼자 논다, 집중력, 질리지 않음" style="flex:1;min-width:200px">
        <button class="btn primary" id="gen" data-busy="후보 쓰고 심사하는 중…">${icon('spark')}${d.post_text ? '다시 만들기' : 'AI로 만들기'}</button></div>
      <div id="genOut"></div></div>
    <div class="card"><div class="card-head"><h2>Threads 본문</h2><span class="counter" id="cnt"></span></div>
      <textarea class="input" id="post" style="min-height:200px" placeholder="AI로 만들거나 직접 작성하세요">${esc(d.post_text || '')}</textarea></div>
    <div class="card"><div class="card-head"><div><h2>본문 발행 후 등록할 첫 댓글</h2><div class="hint">[광고] 표시·파트너스 링크 1줄·공정위 문구가 자동으로 들어가요. 첫 줄은 본문과 이어지게 본문 후보마다 함께 써요. 본문 사진 1장을 댓글 아래에 함께 붙여서 링크 미리보기 카드는 생기지 않아요.</div></div></div>
      <div class="chips" id="tpls">${tpls.map((t) => `<button type="button" class="pchip ${Number(st.tpl) === t.id ? 'on' : ''}" data-tpl="${t.id}">${Number(st.tpl) === t.id ? '✓ ' : ''}${esc(t.label)}</button>`).join('')}</div>
      <div id="cmtHooks"></div>
      <textarea class="input" id="cmt" style="min-height:120px;margin-top:10px">${esc(d.comment_text || '')}</textarea>
      <div id="val" style="margin-top:10px"></div></div>`;
  const post = body.querySelector('#post'); const cmt = body.querySelector('#cmt');
  const personaVal = () => ({ ...Object.fromEntries([...body.querySelectorAll('#persona .pchip.on')].map((b) => [b.dataset.p, b.dataset.v])), mode: st.mode });
  // 캐릭터·말투 방식: AI 완전자동(디폴트)이면 캐릭터 칩을 접고, 캐릭터 설정을 누를 때만 펼침
  body.querySelectorAll('[data-pm]').forEach((b) => {
    b.onclick = () => {
      st.mode = b.dataset.pm === 'custom' ? 'custom' : 'auto';
      body.querySelectorAll('[data-pm]').forEach((x) => { x.classList.toggle('on', x === b); x.textContent = `${x === b ? '✓ ' : ''}${x.dataset.pm === 'custom' ? '🎭 캐릭터 설정' : '🤖 AI 완전자동'}`; });
      body.querySelector('#persona').style.display = st.mode === 'custom' ? '' : 'none';
      body.querySelector('#pmHint').textContent = st.mode === 'auto' ? 'AI가 시간대·트렌드에 맞춰 반응이 가장 잘 나오는 캐릭터와 말투를 자동으로 골라 써요.' : '아래에 고른 캐릭터·말투를 그대로 써요.';
    };
  });
  // 본문 기준: 편한 반말 3~5줄(기본 4줄) · 공백 포함 120자 · 한 줄 25자 전후 (스레드·페이스북 공통 · 줄바꿈·광고 고지 줄 제외)
  const shape = { min: d.shape?.minLines || 3, max: d.shape?.maxLines || 5, chars: d.shape?.max || 120 };
  const disc = (t) => /파트너스 활동|수수료를 제공|^#광고$|AI로 연출|^https?:\/\//.test(t);
  const sync = () => {
    preview.text = post.value; preview.comment = cmt.value; env.drawPreview();
    const raw = post.value.trim().split('\n');
    const lines = raw.map((l) => l.trim()).filter((l) => l && !disc(l));
    const n = [...lines.join('')].length;
    const bodyRaw = raw.slice(0, raw.findIndex((l) => disc(l.trim())) >= 0 ? raw.findIndex((l) => disc(l.trim())) : raw.length).join('\n').trim().split('\n');
    const blanks = bodyRaw.map((l, i) => (l.trim() ? -1 : i)).filter((i) => i >= 0);
    const badBlank = blanks.length > 1 || (blanks.length === 1 && blanks[0] !== 1);
    const off = lines.length < shape.min || lines.length > shape.max || n > shape.chars || badBlank;
    const c = body.querySelector('#cnt');
    c.textContent = `${n}자 · ${lines.length}줄 (기준 ${shape.min}~${shape.max}줄 · ${shape.chars}자)`;
    c.style.color = off ? 'var(--warn)' : '';
  };
  const drawVal = () => {
    const v = validation;
    body.querySelector('#val').innerHTML = (!v ? '' : v.ok ? '<div class="alert ok">✓ 검사 통과: 광고 고지·링크·표현 기준을 충족해요.</div>' : `<div class="alert bad"><b>수정이 필요해요</b><ul>${v.issues.map((i) => `<li>${esc(i.message)}</li>`).join('')}</ul></div>`)
      + (v?.warnings?.length ? `<div class="alert warn" style="margin-top:8px"><b>AI가 쓴 것처럼 보일 수 있는 부분</b><ul>${v.warnings.map((i) => `<li>${esc(i.message)}</li>`).join('')}</ul></div>` : '');
    abInfo.textContent = v?.ok ? '✓ 검사 통과' : '검사 필요';
  };
  const validate = debounce(async () => {
    try {
      const r = await api.post(`/products/${id}/draft/validate`, { post_text: post.value, comment_text: cmt.value, actually_used: false, media_asset_ids: preview.media.map((a) => a.id) });
      validation = r.validation;
      if (typeof r.comment_text === 'string' && r.comment_text !== cmt.value) { cmt.value = r.comment_text; sync(); } // 서버가 뺀 예전 안내 줄 반영
    } catch { validation = null; }
    drawVal();
  }, 450);
  post.oninput = () => { sync(); validate(); }; cmt.oninput = () => { sync(); validate(); };
  body.querySelectorAll('#persona .pchip').forEach((b) => { b.onclick = () => { body.querySelectorAll(`#persona .pchip[data-p="${b.dataset.p}"]`).forEach((x) => { x.classList.toggle('on', x === b); x.textContent = `${x === b ? '✓ ' : ''}${x.dataset.v}`; }); }; });
  body.querySelector('#savePersona').onclick = async () => { await api.put('/persona', { ...personaVal(), style: st.style, comment_template: st.tpl, account_id: preview.account_id || undefined }); toast(accLabel ? `${accLabel} 계정의 말투로 저장했어요.` : '페르소나를 저장했어요. 다음 글부터 적용돼요.'); };
  body.querySelectorAll('[data-tpl]').forEach((b) => {
    b.onclick = async () => {
      st.tpl = Number(b.dataset.tpl);
      body.querySelectorAll('[data-tpl]').forEach((x) => { x.classList.toggle('on', x === b); x.textContent = `${x === b ? '✓ ' : ''}${tpls[Number(x.dataset.tpl) - 1].label}`; });
      cmt.value = (await api.post(`/products/${id}/comment`, { template: st.tpl })).comment_text; sync(); validate();
    };
  });
  const scoreBadge = (s, ok = true) => (s == null ? '' : `<span class="badge ${ok && s >= 90 ? 'ok' : ok && s >= 75 ? 'brand' : 'warn'}">${s}점</span>`);
  const ago = (iso) => { const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000); return m < 60 ? `${Math.max(1, m)}분 전` : m < 1440 ? `${Math.round(m / 60)}시간 전` : `${Math.round(m / 1440)}일 전`; };
  // 첫 댓글 첫 줄 후보 (누르면 첫 댓글이 그 문장으로 바뀜)
  const drawCmtHooks = (dr) => {
    const box = body.querySelector('#cmtHooks');
    const list = dr.comment_hook_options || [];
    const cur = dr.comment_parts?.hook || '';
    box.innerHTML = list.length ? `<div class="hook-box" style="margin-top:10px"><b style="font-size:13px">첫 댓글 첫 줄 후보</b><span class="faint" style="font-size:12px"> · 누르면 바꿔요</span>
      <div class="stack" style="gap:6px;margin-top:6px">${list.map((h, i) => `<button type="button" class="hook-opt" data-ch="${i}" ${h.text === cur ? 'disabled style="border-style:solid;border-color:#e2602b"' : ''}><small>${h.text === cur ? '✓ 지금 쓰는 문장 · ' : ''}${h.paired ? '본문과 짝 · ' : ''}${esc(h.angle || '')}${h.score != null ? ` · ${h.score}점` : ''}${h.ok ? '' : ' · 검사 경고'}</small><span>${esc(h.text)}</span></button>`).join('')}</div></div>` : '';
    box.querySelectorAll('[data-ch]').forEach((b) => {
      b.onclick = () => busy(b, async () => {
        try { const r = await api.post(`/products/${id}/draft/comment-hook`, { index: Number(b.dataset.ch) }); cmt.value = r.draft.comment_text; validation = r.draft.validation; sync(); drawVal(); drawCmtHooks(r.draft); } catch (x) { toast(x.message || '바꾸지 못했어요.', 'bad'); }
      });
    });
  };
  const showGen = (dr) => {
    const bm = dr.benchmark; const hc = dr.human_check; const q = dr.quality; const tr = dr.trend; const an = dr.analysis;
    const cands = dr.candidates || [];
    const ci = Number(dr.chosen_index) || 0;
    body.querySelector('#genOut').innerHTML = `
      ${dr.basis_note ? `<div class="hint" style="margin-top:10px">${dr.basis === 'reviews' ? '📝' : 'ℹ️'} ${esc(dr.basis_note)}</div>` : ''}
      ${tr ? `<div class="hint" style="margin-top:10px">📈 ${tr.status === 'none' ? esc(tr.note || '최신 분석 없음') : `최신 분석: ${esc(tr.label || '')} 수집 ${n(tr.collected)}개 중 반응 상위 ${n(tr.sample)}개${tr.analyzed_at ? ` · ${ago(tr.analyzed_at)} 분석` : ''}${tr.note ? ` · ${esc(tr.note)}` : ''}`}</div>` : ''}
      ${q ? `<div class="row" style="gap:6px;margin-top:8px;align-items:center"><b>후보 품질</b>${q.score != null ? scoreBadge(q.score, true) : '<span class="badge">심사 없음</span>'}<span class="faint" style="font-size:12.5px">추천 점수 ${q.threshold}점 기준(참고용)${q.passed === true ? ' 이상' : q.passed === false ? ' · 점수가 낮아도 심사 주의 표시로 후보에 올려요' : ''} · 후보 ${q.written}개${q.polished ? ` 중 ${q.polished}개 다듬음` : ''} · 보여 주는 후보 ${q.passing != null ? q.passing : cands.length}개${q.caution ? ` (심사 주의 ${q.caution}개 포함)` : ''}${q.screened_out ? ` · 하드 기준 제외 ${q.screened_out}개` : ''}${q.rounds > 1 ? ` · 보충 작성 ${q.rounds - 1}회` : ''}</span></div>
        ${q.note ? `<div class="hint" style="margin-top:4px">${esc(q.note)}</div>` : ''}` : ''}
      ${an ? `<details class="hook-insight" style="margin-top:8px"><summary>상품 분석 · 작성 전략</summary><ul style="margin:6px 0 0">
        ${an.problem ? `<li>해결하는 불편: ${esc(an.problem)}</li>` : ''}${an.target ? `<li>공감할 사람: ${esc(an.target)}</li>` : ''}${an.moment ? `<li>불편한 순간: ${esc(an.moment)}</li>` : ''}${an.selling ? `<li>셀링포인트: ${esc(an.selling)}</li>` : ''}${an.emotion ? `<li>건드릴 감정: ${esc(an.emotion)}</li>` : ''}</ul>
        ${dr.strategy ? `<div style="margin-top:6px">${esc(dr.strategy)}</div>` : ''}</details>` : ''}
      ${cands.length ? `<details class="hook-insight" style="margin-top:8px" ${cands.length > 1 ? 'open' : ''}><summary>후보 ${cands.length}개 · 점수 높은 순 (누르면 본문이 바뀌어요)</summary>
        <div class="stack" style="gap:8px;margin-top:8px">${cands.map((c, i) => `<div class="cand ${i === ci ? 'on' : ''} ${c.ok ? '' : 'off'}">
          <div class="cand-head">${scoreBadge(c.score, c.ok)}${c.caution ? '<span class="badge warn">심사 주의</span>' : ''}${c.angle ? `<b>${esc(c.angle)}</b>` : ''}${c.round > 1 ? '<span class="faint">2차</span>' : ''}${c.polished ? '<span class="faint">다듬음</span>' : ''}<span class="sp"></span>${i === ci ? '<span class="badge brand">지금 본문</span>' : `<button type="button" class="btn sm" data-cand="${i}">이걸로</button>`}</div>
          ${c.scene ? `<div class="faint" style="font-size:12px">장면: ${esc(c.scene)}</div>` : ''}<div class="cand-text">${esc(c.text)}</div>
          ${c.comment ? `<div class="faint" style="font-size:12px">첫 댓글 첫 줄: ${esc(c.comment)}${c.comment_ok === false ? ' · 검사 경고' : ''}</div>` : ''}
          ${c.fail ? `<div class="hint" style="color:var(--bad)">${c.caution ? '심사 주의 사유' : '제외 사유'}: ${esc(c.fail)}</div>` : ''}${c.issues?.length ? `<div class="faint" style="font-size:12px">${c.issues.map(esc).join(' · ')}</div>` : ''}${c.note && !c.fail ? `<div class="faint" style="font-size:12px">아쉬운 점: ${esc(c.note)}</div>` : ''}</div>`).join('')}</div></details>` : ''}
      ${bm ? `<div class="alert info" style="margin-top:10px"><b>가져온 원리${dr.reference_posts ? ` (참고 글 ${dr.reference_posts}개)` : ''}</b><ul style="margin:6px 0 0">
        <li>첫 문장: ${esc(bm.hook)}</li><li>전개: ${esc(bm.structure)}</li><li>말투: ${esc(bm.tone)}</li><li>마무리: ${esc(bm.ending)}</li></ul></div>` : ''}
      ${hc ? `<div class="hint" style="margin-top:8px">${hc.ok ? '✓ AI 느낌 검사 통과' : '⚠ AI 느낌 검사: 아래 경고를 확인하세요'}</div>` : ''}
      <div class="hint" style="margin-top:4px">${dr.pattern_label ? `포맷 지정 ${esc(dr.pattern_label)} · ` : ''}작성 ${esc(dr.generated_by || '')}${q?.judge ? ` · 심사 ${esc(q.judge)}` : ''}${dr.cost_krw != null ? ` · 비용 약 ${dr.cost_krw}원` : ''}</div>`;
    body.querySelectorAll('[data-cand]').forEach((b) => {
      b.onclick = () => busy(b, async () => {
        try { const r = await api.post(`/products/${id}/draft/pick`, { index: Number(b.dataset.cand) }); post.value = r.draft.post_text; if (typeof r.draft.comment_text === 'string') cmt.value = r.draft.comment_text; validation = r.draft.validation; sync(); drawVal(); showGen(r.draft); } catch (x) { toast(x.message || '바꾸지 못했어요.', 'bad'); }
      });
    });
    drawCmtHooks(dr);
  };
  // 본문 만들기 안내: 리뷰 옵션을 켰고 리뷰가 충분하면 리뷰 기초, 아니면 최신 스레드 흐름
  const drawGenHint = () => {
    const gh = body.querySelector('#genHint');
    if (!gh) return;
    const nrv = rv?.reviews?.items?.length || 0;
    gh.textContent = useReviews && rv?.enough
      ? `쿠팡 베스트 리뷰 ${nrv}개에서 구매자들이 공통으로 말한 장점·장면을 기초로, 장면을 먼저 정하고 친구한테 말하듯 후보를 넉넉히 써요(리뷰 문장은 옮기지 않고, 실제로 써 보지 않았으면 써 본 것처럼 쓰지 않아요). 한 번에 완성본을 쓰고, 서버가 내부에서 검토해 가장 적합한 후보 3개를 골라 보여 줘요(심사 점수는 순위 참고용). 공정위·사실 확인 같은 필수 기준에 걸린 후보만 빼고, 후보가 3개보다 적으면 탈락 사유를 알려 줘 다시 써서 채우고, 그래도 부족하면 심사 주의 사유를 표시해 3개를 채워 보여 줘요.`
      : `영상(릴스)을 보며 제품을 옆에서 설명해 주는 기조는 그대로 두고, 스레드·페이스북 본문은 편한 반말(~더라·~거든·~잖아·~야·~네) 4줄·한 줄 25자 전후(80~120자)로 "정보 올려 놓을게요" 없이 써요. 인스타그램 본문은 구어체 존댓말(하십시오체+해요체) 릴스 나레이션 풀버전 5~6줄(180~300자)로 "정보 올려 놓을게요"까지 넣어요. 후보 3개는 같은 문체로 소구만 다르게(해방·반전 / 불편 공감·해결 / 핵심 기능·가성비) 쓰고, 상품 설명서 말·확인된 특징에 없는 작동 원리·수치·효과는 지어내지 않아요. 서버가 내부에서 검토해 가장 적합한 후보 3개를 골라 보여 주고(심사 점수는 순위 참고용), 공정위·사실 확인 같은 필수 기준에 걸린 후보만 빼고, 후보가 3개보다 적으면 탈락 사유를 알려 줘 다시 써서 채우고, 그래도 부족하면 심사 주의 사유를 표시해 3개를 채워 보여 줘요. 강조할 포인트를 적으면 그 말을 후보마다 본문에 그대로 넣어요(빠지면 점수를 깎고 경고해요).${useReviews && rv ? ' (리뷰가 부족하면 지금 방식으로 써요)' : ''}`;
  };
  // 쿠팡 베스트 리뷰: 체크하면 캡처·붙여넣기 → 리뷰 목록 · 충분하면 글쓰기의 기초
  let rvBusy = '';
  const drawRv = () => {
    const box = body.querySelector('#rvBody');
    if (!box || !rv) return;
    const items = rv.reviews?.items || [];
    const stars = (k) => (k ? `<span style="color:#f59e0b">${'★'.repeat(k)}</span>` : '');
    const status = rv.stale ? '<div class="alert warn" style="margin-bottom:10px">넣어 둔 리뷰는 예전에 매칭한 다른 쿠팡 상품의 리뷰라 쓰지 않아요. 지우고 새로 넣어 주세요.</div>'
      : rv.enough ? `<div class="alert ok" style="margin-bottom:10px">✓ 리뷰 ${items.length}개 · 이 리뷰를 기초로 본문을 써요${rv.reviews.review_count ? ` (쿠팡 리뷰 ${n(rv.reviews.review_count)}개${rv.reviews.top_rating_pct ? ` · 최고 ${rv.reviews.top_rating_pct}%` : ''})` : ''}</div>`
        : items.length ? `<div class="alert info" style="margin-bottom:10px">리뷰 ${items.length}개 (${n(rv.chars)}자) — ${rv.min_reviews}개 이상, ${rv.min_chars}자 이상이어야 리뷰로 써요. 지금은 기존 방식으로 써요.</div>` : '';
    box.innerHTML = `${status}
      ${items.length ? `<div class="stack" style="gap:6px;margin-bottom:10px">${items.map((r, i) => `<div class="rv-item"><div class="row" style="gap:6px;font-size:12.5px">${stars(r.rating)}${r.headline ? `<b>${esc(r.headline)}</b>` : ''}<span class="sp" style="flex:1"></span><button type="button" class="btn sm ghost" data-rvdel="${i}" title="이 리뷰 빼기" ${rvBusy ? 'disabled' : ''}>×</button></div><div class="rv-text">${esc(r.text)}</div></div>`).join('')}</div>` : ''}
      ${rvBusy ? `<div class="hint">${esc(rvBusy)}</div>` : !rv.can_extract ? '<div class="hint">리뷰를 읽으려면 설정 → 연결에서 Gemini 키가 필요해요.</div>' : `<div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
        <label class="btn sm" style="cursor:pointer">📷 리뷰 캡처 올리기<input type="file" id="rvFiles" accept="image/png,image/jpeg,image/webp,image/heic,image/heif" multiple hidden></label>
        <button type="button" class="btn sm" id="rvPasteOpen">📋 리뷰 글 붙여넣기</button>
        ${items.length ? '<button type="button" class="btn sm ghost" id="rvClear">리뷰 모두 지우기</button>' : ''}
        <span class="faint" style="font-size:12px">캡처 1장·붙여넣기 1번에 약 2원 · 최대 10개</span></div>
      <div id="rvPaste" hidden style="margin-top:8px"><textarea class="input" id="rvText" style="min-height:110px" placeholder="쿠팡 상품 리뷰(베스트순)에서 리뷰 글을 드래그해 복사한 뒤 붙여 넣으세요. 이름·날짜가 섞여 있어도 리뷰 글만 골라 넣어요."></textarea>
        <div class="row" style="margin-top:6px;justify-content:flex-end"><button type="button" class="btn sm primary" id="rvTextGo">리뷰 넣기</button></div></div>`}`;
    drawGenHint();
    box.querySelectorAll('[data-rvdel]').forEach((b) => { b.onclick = async () => { try { rv = await api.del(`/products/${id}/reviews/${b.dataset.rvdel}`); drawRv(); } catch (x) { toast(x.message, 'bad'); } }; });
    box.querySelector('#rvClear')?.addEventListener('click', async () => { if (!(await confirmBox('넣어 둔 리뷰를 모두 지울까요?', { ok: '지우기', danger: true }))) return; try { rv = await api.del(`/products/${id}/reviews`); drawRv(); } catch (x) { toast(x.message, 'bad'); } });
    box.querySelector('#rvPasteOpen')?.addEventListener('click', () => { const el = box.querySelector('#rvPaste'); el.hidden = !el.hidden; if (!el.hidden) box.querySelector('#rvText').focus(); });
    box.querySelector('#rvTextGo')?.addEventListener('click', async () => {
      const text = box.querySelector('#rvText').value.trim();
      if (text.length < 20) { toast('리뷰 글을 붙여 넣어 주세요.', 'bad'); return; }
      rvBusy = '붙여 넣은 글에서 리뷰를 고르는 중…'; drawRv();
      try { const r = await api.run(`/products/${id}/reviews/text`, { text }); rvBusy = ''; rv = r; drawRv(); toast(r.added ? `리뷰 ${r.added}개를 넣었어요.` : '새로 넣을 리뷰가 없었어요(같은 리뷰이거나 리뷰가 아님).', r.added ? undefined : 'bad'); } catch (x) { rvBusy = ''; drawRv(); toast(x.message, 'bad'); }
    });
    box.querySelector('#rvFiles')?.addEventListener('change', async (e) => {
      const files = [...e.currentTarget.files].slice(0, 6);
      let added = 0; const errs = [];
      for (const [i, f] of files.entries()) {
        if (f.size > 15 * 1048576) { errs.push(`${f.name}: 15MB까지 올릴 수 있어요`); continue; }
        rvBusy = `${files.length > 1 ? `(${i + 1}/${files.length}) ` : ''}캡처에서 리뷰 읽는 중…`; drawRv();
        try { const r = await api.upload(`/products/${id}/reviews/screen`, f); rv = r; added += r.added || 0; } catch (x) { errs.push(`${f.name}: ${x.message}`); }
      }
      rvBusy = ''; drawRv();
      if (errs.length) toast(errs.join(' / '), 'bad'); else toast(added ? `리뷰 ${added}개를 넣었어요.` : '새로 넣을 리뷰가 없었어요(이미 넣은 리뷰).');
    });
  };
  drawRv(); drawGenHint();
  body.querySelector('#useRv')?.addEventListener('change', async (e) => {
    useReviews = e.currentTarget.checked;
    body.querySelector('#rvWrap').hidden = !useReviews;
    drawGenHint();
    try { await api.patch(`/products/${id}`, { options: { use_reviews: useReviews } }); } catch (x) { toast(x.message, 'bad'); }
  });
  if (d.post_text && (d.candidates || d.benchmark || d.human_check)) showGen(d);
  body.querySelector('#gen').onclick = (e) => busy(e.currentTarget, async () => {
    const out = body.querySelector('#genOut');
    try {
      const r = await api.run(`/products/${id}/write`, { style: st.style, format: body.querySelector('#fmtPick')?.value || undefined, comment_template: st.tpl, persona: personaVal(), actually_used: false, extra: body.querySelector('#extra').value, use_reviews: useReviews, story: 'auto' });
      post.value = r.draft.post_text; cmt.value = r.draft.comment_text; validation = r.draft.validation; sync(); drawVal();
      showGen(r.draft);
      toast('새로운 본문 후보를 만들었어요.');
      // 상단 "이 스레드 비용"만 새로 갱신 (본문·추가 요청 등 입력 중인 상태는 그대로)
      await env.reload().then(() => env.drawHead()).catch(() => {});
    } catch (x) {
      // 기존 후보 목록은 남겨 두고, 맨 위에 이번 오류 안내만 추가
      const oldErr = out.querySelector('[data-gen-err]');
      if (oldErr) oldErr.remove();
      out.insertAdjacentHTML('afterbegin', `<div data-gen-err>${errorBox(x)}</div>`);
      toast(x.message || '본문을 만들지 못했어요.', 'bad');
    }
  });
  if (!cmt.value && p().affiliate?.shorten_url) cmt.value = (await api.post(`/products/${id}/comment`, { template: st.tpl })).comment_text;
  sync(); drawVal(); if (post.value) validate();
}

// ================= 5. 발행 =================
/** 페이스북은 한 게시물에 영상과 사진을 함께 못 올려서(Meta 제약) 사진 1장을 첫 댓글에 붙인다 — 미리보기용 */
function fbCommentPic(media = []) {
  if (!media.some((a) => a.asset_type === 'video')) return null;
  const img = media.find((a) => a.asset_type === 'image');
  return img ? { url: img.thumb_url, note: '페이스북은 한 게시물에 영상과 사진을 함께 올릴 수 없어서, 이 사진은 첫 댓글에 붙어요' } : null;
}

async function stepPublish(env) {
  const { id, p, body, abInfo, preview, accounts } = env;
  const pubs = (await api.get('/publications')).items.filter((x) => x.product_id === id);
  const accName = () => { const a = accounts.find((x) => x.id === preview.account_id); return a ? (a.label ? `${a.label} (@${a.username})` : `@${a.username}`) : `@${preview.username}`; };
  const d = p().draft || {};
  const media = preview.media;
  abInfo.textContent = `미디어 ${media.length}개 · ${media.length > 1 ? '캐러셀' : media.length ? '단일' : '텍스트'} 게시`;
  const ready = d.validation?.ok;
  const ej = env.editJob; // 전체 수정 중인 예약
  // 아직 올라가지 않은 이 상품의 예약: 새로 예약하면 같은 상품 글이 하나 더 올라간다
  const pending = ej ? [] : pubs.filter((x) => ['scheduled', 'failed'].includes(x.publication_status) && !x.platform_post_id);
  const t0 = ej && Date.parse(ej.scheduled_at) > Date.now() + 60000 ? toKstInput(ej.scheduled_at) : toKstInput();
  // 인스타그램·페이스북 함께 올리기 (2026-12-15)
  let soc = [];
  try { soc = (await api.get('/social-accounts')).items || []; } catch { soc = []; }
  const xp = crossState(soc, d, ej, media);
  // 영상 배경음악 (2026-12-17): 영상이 있을 때만 — AI 자동 · 직접 고르기(미리듣기) · 안 넣기
  const hasVideo = media.some((a) => a.asset_type === 'video');
  const bgm = bgmState(ej);
  const bgmInfo = hasVideo ? await loadBgm() : null;
  body.innerHTML = `
    ${!ready ? `<div class="alert bad" style="margin-bottom:12px"><b>글 검사를 통과하지 않았어요.</b><a href="#/create/${id}/write">글 작성으로 돌아가기</a></div>` : ''}
    <div class="card"><div class="card-head"><h2>발행 전 확인</h2></div>
      ${accounts.length ? `<div class="field" style="margin-bottom:12px"><label>올릴 Threads 계정</label><div class="acc-pick">${accounts.map((a) => `<label><input type="radio" name="acc" value="${a.id}" ${a.id === preview.account_id ? 'checked' : ''}>${esc(a.label || `@${a.username}`)}${a.label ? ` <span class="faint">@${esc(a.username || '')}</span>` : ''}${a.status !== 'connected' ? ' <span class="badge warn">확인 필요</span>' : ''}</label>`).join('')}</div></div>`
        : '<div class="alert warn" style="margin-bottom:12px">연결된 Threads 계정이 없어요. <a href="#/connections">API 연결 → Threads 계정</a>에서 추가하세요.</div>'}
      <dl class="kv"><dt>게시 계정</dt><dd id="accName">${esc(accName())}</dd><dt>상품</dt><dd>${esc(p().matched?.name || p().title)}</dd><dt>미디어</dt><dd>${media.length}개 ${media.filter((a) => a.ai_generated).length ? `(AI ${media.filter((a) => a.ai_generated).length}개)` : ''}</dd>
        <dt>첫 댓글</dt><dd>${d.comment_text ? '파트너스 링크·공정위 문구 포함' : '없음'}</dd></dl></div>
    <div class="card" id="xpost"></div>
    ${hasVideo ? '<div id="bgmHost"></div>' : ''}
    <div class="card"><div class="card-head"><div><h2>올라갈 모습 미리보기</h2><div class="hint">스레드 · 인스타그램 · 페이스북에 이렇게 올라가요. 확인하기 쉽게 본문은 접지 않고 다 보여 줘요 (실제 인스타그램은 2줄 뒤 "더 보기"). 사진을 누르면 크게 봐요. 실제 화면과 글꼴·여백은 조금 다를 수 있어요.</div></div></div>
      <div class="hint pv3-swipe">옆으로 넘기면 인스타그램 · 페이스북 미리보기도 있어요 →</div>
      <div class="pv3" id="pv3"></div></div>
    ${pending.length ? `<div class="alert warn" style="margin-bottom:12px"><b>이 상품은 이미 예약돼 있어요.</b> 여기서 새로 예약하면 같은 상품 글이 하나 더 올라가요. 내용을 바꾸려면 그 예약을 고치세요.
      <div class="stack" style="gap:6px;margin-top:8px">${pending.map((x) => `<div class="row between" style="gap:8px"><span class="num">${esc(dt(x.scheduled_at))} KST ${statusBadge(x.publication_status, x.status_label)}</span><button type="button" class="btn sm primary" data-edit-job="${x.id}">이 예약을 지금 글로 고치기</button></div>`).join('')}</div></div>` : ''}
    <div class="card"><div class="card-head"><h2>${ej ? '예약 시각 (KST)' : '발행 예정 시각 (KST)'}</h2></div>
      ${ej ? `<div class="alert info" style="margin-bottom:10px">원래 예약 <strong>${esc(dt(ej.scheduled_at))} KST</strong>을 고치는 중이에요. <strong>수정 저장</strong>을 누르면 새 예약을 만들지 않고 이 예약의 내용·시간이 바뀌어요.</div>` : ''}
      <div class="grid grid-2"><div class="field"><label>날짜</label><input class="input" type="date" id="date" value="${t0.slice(0, 10)}"></div>
        <div class="field"><label>시간 (0~23시)</label><div id="timeDial"></div></div></div>
      <div id="bestHours" style="margin-top:10px"></div>
      <div class="row" style="margin-top:14px">${ej
        ? `<button class="btn primary" id="sched" ${ready ? '' : 'disabled'}>${icon('calendar')}수정 저장</button><button class="btn" id="now" ${ready ? '' : 'disabled'}>고친 글 지금 올리기</button><button type="button" class="btn ghost" data-stop-edit>수정 그만두기</button>`
        : `<button class="btn primary" id="sched" ${ready ? '' : 'disabled'}>${icon('calendar')}예약 발행</button><button class="btn" id="now" ${ready ? '' : 'disabled'}>지금 올리기</button>`}</div>
      <div id="out" style="margin-top:10px"></div></div>
    ${pubs.length ? `<div class="card"><div class="card-head"><h2>이 상품의 발행 기록</h2><a class="btn sm" href="#/schedule">예약 관리</a></div><div class="stack">${pubs.map((x) => `<div class="row between"><span class="num">${dt(x.scheduled_at)}</span>${statusBadge(x.publication_status, x.status_label)}${x.permalink ? `<a href="${esc(x.permalink)}" target="_blank" rel="noopener">게시물 ↗</a>` : ''}</div>${x.last_error_message ? `<div class="hint" style="color:var(--bad)">${esc(x.last_error_message)}</div>` : ''}`).join('')}</div></div>` : ''}`;
  const dial = timeDial(body.querySelector('#timeDial'), { value: t0.slice(11, 16) }); // 오전·오후 없이 0~23시, 맨 위 0·맨 아래 23에서 멈춤
  // 세 곳 미리보기 (함께 올리기를 켜고 끄거나 인스타그램 본문을 고치면 바로 다시 그림)
  const drawPv3 = () => {
    const box = body.querySelector('#pv3');
    if (!box) return;
    const x = xp.previewData();
    const col = (label, sub, inner) => `<div class="pv3-col"><div class="pv3-label">${label}${sub}</div>${inner}</div>`;
    const off = (on) => (on ? '' : ' <span class="badge">함께 올리기 꺼짐</span>');
    const none = (what) => `<div class="pv3-empty">${what} 계정을 연결하면 미리보기가 보여요<div style="margin-top:6px"><a href="#/connections?focus=social">API 연결에서 계정 추가</a></div></div>`;
    box.innerHTML = [
      col('🧵 스레드', ` <span class="faint">${esc(accName())}</span>`, threadsHtml({ username: preview.username, text: d.post_text, media: videoPlusOne(media), comment: d.comment_text, commentImg: commentPic(media), title: x.title, title_style: x.title_style })),
      x.instagram ? col('📸 인스타그램', ` <span class="faint">${esc(x.instagram.display)}</span>${off(x.instagram.on)}`,
        igHtml({ username: x.instagram.username, caption: x.instagram.caption, writing: x.instagram.writing, comment: x.instagram.comment, media, off: !x.instagram.on, full: true, title: x.instagram.title, title_style: x.instagram.title_style })) : col('📸 인스타그램', '', none('인스타그램')),
      x.facebook ? col('📘 페이스북', ` <span class="faint">${esc(x.facebook.display)}</span>${off(x.facebook.on)}`,
        fbHtml({ page: x.facebook.page, text: d.post_text, comment: d.comment_text, media: videoPlusOne(media), off: !x.facebook.on, full: true, title: x.facebook.title, title_style: x.facebook.title_style, commentImg: fbCommentPic(media) })) : col('📘 페이스북', '', none('페이스북 페이지')),
    ].join('');
    bindPreviewMedia(box);
    bindSocialPreview(box);
  };
  xp.onChange(drawPv3);
  xp.mount(body.querySelector('#xpost'), { id, actuallyUsed: !!d.actually_used, title: p()?.title || '' });
  drawPv3();
  const bgmCardBox = hasVideo ? bgmCard(bgmInfo, bgm, { idPrefix: 'bgmPick' }) : null;
  if (bgmCardBox) body.querySelector('#bgmHost').appendChild(bgmCardBox.el);
  // 예약을 고칠 때 BGM 을 건드리지 않았으면 보내지 않는다 (서버 값 그대로)
  const bgmBody = () => (hasVideo && !(ej && bgmState(ej).mode === bgm.mode && (bgm.mode !== 'pick' || Number(bgmState(ej).track_id) === Number(bgm.track_id))) ? bgmPayload(bgm) : {});
  const go = (whenIso, label) => {
    const m = modal(`<div class="hint">${ej ? '예약 수정 확인' : '예약 전 확인'}</div><h2 style="margin:4px 0 12px">${ej ? (label === 'now' ? '고친 글을 지금 바로 올릴까요?' : '예약을 이렇게 바꿀까요?') : label === 'now' ? '지금 바로 올릴까요?' : '이 시간으로 예약할까요?'}</h2>${ej ? '<div class="hint" style="margin:-6px 0 10px">새 예약은 만들지 않아요. 원래 예약 1개가 이 내용·시간으로 바뀌어요.</div>' : ''}
      <div class="grid grid-2"><div class="card" style="padding:12px"><div class="hint">계정</div><b>${esc(accName())}</b></div><div class="card" style="padding:12px;margin:0"><div class="hint">발행 예정 시각</div><b>${label === 'now' ? '즉시' : `${dt(whenIso)} KST`}</b></div></div>
      ${xp.summary() ? `<div class="card" style="padding:12px;margin-top:10px"><div class="hint">함께 올리기 (같은 미디어·같은 시각)</div><b>${esc(xp.summary())}</b></div>` : ''}
      ${hasVideo ? `<div class="card" style="padding:12px;margin-top:10px"><div class="hint">영상 배경음악</div><b>${esc(bgmLabel(bgm, bgmInfo))}</b></div>` : ''}
      <div class="card" style="padding:12px;margin-top:10px"><div class="hint">요청할 게시글 내용</div><div style="white-space:pre-wrap;font-size:13.5px;max-height:160px;overflow:auto">${esc(d.post_text)}</div></div>
      <div id="mo"></div><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>계속 수정</button><button class="btn primary" id="ok">${ej ? (label === 'now' ? '지금 올리기' : '수정 저장') : label === 'now' ? '지금 올리기' : '예약하기'}</button></div>`);
    m.el.querySelector('#ok').onclick = (e) => busy(e.currentTarget, async () => {
      try {
        if (ej) {
          const r = await api.patch(`/publications/${ej.id}`, { media_asset_ids: media.map((a) => a.id), post_text: d.post_text, comment_text: d.comment_text || '', actually_used: !!d.actually_used, scheduled_at: whenIso, account_id: preview.account_id || undefined, finish_full_edit: true, ...(xp.videoTitle() || {}), ...(xp.targets(true) ? { targets: xp.targets(true) } : {}), ...bgmBody() });
          m.close(); toast(label === 'now' ? '고친 글을 바로 올려요.' : '예약을 고쳤어요. 새 예약은 만들지 않았어요.');
          (r.warnings || []).forEach((w) => toast(w, 'warn', { ms: 9000 }));
          location.hash = '#/schedule';
          return;
        }
        await api.post('/media/publish', { product_id: id, account_id: preview.account_id, media_asset_ids: media.map((a) => a.id), post_text: d.post_text, comment_text: d.comment_text, actually_used: !!d.actually_used, scheduled_at: whenIso, ...(xp.videoTitle() || {}), targets: xp.targets(false) || undefined, ...(hasVideo ? bgmPayload(bgm) : {}) });
        m.close(); toast(label === 'now' ? '발행을 시작했어요.' : '예약했어요.'); location.hash = '#/schedule';
      } catch (x) { m.el.querySelector('#mo').innerHTML = errorBox(x); }
    });
  };
  body.querySelector('#sched').onclick = () => {
    const when = fromKstInput(`${body.querySelector('#date').value}T${dial.get()}`);
    if (new Date(when) < new Date(Date.now() - 60000)) { body.querySelector('#out').innerHTML = errorBox({ message: '지난 시각으로는 예약할 수 없어요.' }); return; }
    go(when, 'later');
  };
  body.querySelector('#now').onclick = () => go(new Date().toISOString(), 'now');
  // 이미 있는 예약을 지금 작업 화면의 글로 고치기 (새 예약 대신)
  body.querySelectorAll('[data-edit-job]').forEach((b) => {
    b.onclick = () => busy(b, async () => {
      try { await api.patch(`/products/${id}`, { draft: { editing_publication_id: Number(b.dataset.editJob) } }); window.dispatchEvent(new HashChangeEvent('hashchange')); } catch (x) { toast(x.message, 'bad'); }
    });
  });
  // 위쪽 줄: 고정 추천 시간 · 아래 줄: 성과의 '반응이 좋은 시간' — 누르면 날짜·다이얼이 그 시각으로
  timeSuggestions(body.querySelector('#bestHours'), (hhmm, date) => { body.querySelector('#date').value = date; dial.set(hhmm); });
  body.querySelectorAll('[name=acc]').forEach((r) => {
    r.onchange = async () => {
      await env.setAccount(r.value, { rerender: false });
      body.querySelector('#accName').textContent = accName();
      drawPv3();
    };
  });
  return () => bgmCardBox?.stop();
}

/**
 * 발행 단계의 "인스타그램·페이스북에도 함께 올리기" (2026-12-15).
 * 페이스북 페이지: Threads 본문 + 첫 댓글 그대로 · 인스타그램: 인스타그램용 본문(고정 문구 + 프로필링크 번호) + 고정 댓글.
 * 연결된 계정이 있으면 기본으로 켜져요 (인스타그램은 사진·영상이 있을 때). 고른 계정만 이 브라우저에 기억 (전체 수정 중이면 그 예약에 붙은 상태부터).
 * 인스타그램 본문이 비어 있으면 발행 단계에 들어올 때 사용자 예시 구성으로 자동으로 써요.
 */
function crossState(soc, d, ej, media) {
  const igs = soc.filter((x) => x.platform === 'instagram');
  const fbs = soc.filter((x) => x.platform === 'facebook');
  let pref = {};
  try { pref = JSON.parse(localStorage.getItem('ta.xpost') || '{}') || {}; } catch { pref = {}; }
  const kids = Object.fromEntries((ej?.platforms || []).map((k) => [k.platform, k]));
  const pick = (list, want) => (list.find((a) => a.id === Number(want)) || list.find((a) => a.is_default) || list[0])?.id || null;
  const locked = (k) => k && (k.platform_post_id || !['scheduled', 'failed', 'cancelled'].includes(k.status));
  const hasVideo = media.some((a) => a.asset_type === 'video');
  const imgs = media.filter((a) => a.asset_type === 'image').length;
  // 영상 타이틀을 넣을 플랫폼 (2026-12-18 사용자 요청): 스레드·인스타그램·페이스북 각각 체크
  // 예약을 고치는 중이면 그 예약이 남긴 체크 상태 그대로 (예전 예약: video_title '' = 타이틀 없이 올린 예약 → 셋 다 끔)
  const PLATS = ['threads', 'instagram', 'facebook'];
  const TITLE_PLAT = { threads: '스레드', instagram: '인스타그램', facebook: '페이스북' };
  const flagsOf = (v) => { const o = v && typeof v === 'object' ? v : {}; return Object.fromEntries(PLATS.map((k) => [k, o[k] !== false])); };
  const initTitlePlats = () => {
    if (ej?.video_title_platforms && typeof ej.video_title_platforms === 'object') return flagsOf(ej.video_title_platforms);
    if (ej && ej.video_title === '') return { threads: false, instagram: false, facebook: false };
    if (kids.instagram && kids.instagram.video_title === '') return { threads: true, instagram: false, facebook: true };
    return { threads: true, instagram: true, facebook: true };
  };
  const st = {
    title_plats: initTitlePlats(),
    instagram: { on: ej ? !!kids.instagram && kids.instagram.status !== 'cancelled' : igs.length > 0 && media.length > 0, account_id: kids.instagram?.account_id || pick(igs, pref.ig_acct), caption: kids.instagram?.caption || d.ig?.caption || '',
      // 영상 타이틀 문구 (영상일 때만 · 세 플랫폼 같은 문구): 예약 수정이면 그 예약의 것, 아니면 인스타그램 본문을 쓸 때 지은 것
      title: kids.instagram ? kids.instagram.video_title || kids.instagram.reel_title || '' : d.ig?.reel_title || d.ig?.parts?.reel_title || '', title_edited: false,
      // 후킹 타이틀 후보 (AI 추천) · 예약에 직접 쓴 타이틀이 있으면 자동 추천으로 바꾸지 않음
      titles: Array.isArray(d.ig?.reel_titles) ? d.ig.reel_titles : [], title_typed: !!(kids.instagram && kids.instagram.video_title),
      // 타이틀 스타일 (위치·색·글꼴): 예약 수정이면 그 예약의 것, 아니면 이 계정에 마지막으로 쓴 것
      title_style: kids.instagram?.reel_title_style || null, style_picked: !!kids.instagram },
    facebook: { on: ej ? !!kids.facebook && kids.facebook.status !== 'cancelled' : fbs.length > 0, account_id: kids.facebook?.account_id || pick(fbs, pref.fb_acct) },
  };
  const save = () => { try { localStorage.setItem('ta.xpost', JSON.stringify({ ig_acct: st.instagram.account_id, fb_acct: st.facebook.account_id })); } catch { /* 저장 못 해도 괜찮음 */ } };
  const name = (list, aid) => list.find((a) => a.id === Number(aid))?.display || '';
  const igAcct = () => igs.find((a) => a.id === Number(st.instagram.account_id));
  const titleStyle = () => normStyle(st.instagram.style_picked ? st.instagram.title_style : igAcct()?.settings?.reel_title_style);
  const linkNo = () => kids.instagram?.link_no && kids.instagram.account_id === Number(st.instagram.account_id) ? kids.instagram.link_no : igAcct()?.settings?.next_link_no;
  // 본문의 프로필링크 번호를 이번에 들어갈 번호로 보여 줌 (예약할 때 서버가 같은 번호로 확정)
  const withNo = (t) => { const n = linkNoText(linkNo()); return n ? String(t || '').replace(/(프로필\s*링크\s*)(\d{1,5}|0{3}|\{번호\})/g, `$1${n}`).split('{번호}').join(n) : String(t || ''); };
  st.instagram.caption = withNo(st.instagram.caption);
  let root = null;
  let ctx = {};
  let onChange = null;
  let tmr = null;
  let writing = false;
  let autoTried = false;
  let genErr = '';
  let suggesting = false;
  let sugTried = false;
  let sugErr = '';
  const changed = (later = false) => { clearTimeout(tmr); if (onChange) tmr = setTimeout(onChange, later ? 250 : 0); };
  // 고정 댓글: 템플릿의 {키워드}·{계정} 채우기 (서버 igcaption.commentText 와 같게)
  const igComment = () => { const s = igAcct()?.settings || {}; return withNo(String(s.comment_block || '').split('{키워드}').join(s.dm_keyword || '').split('{계정}').join(s.handle || '').replace(/[ \t]+$/gm, '').trim()); };
  // 타이틀을 비워 두면 서버가 넣을 자동 문구 (본문을 쓸 때 지은 타이틀 → 본문 첫 줄이 짧으면 그 줄 → 상품명)
  const noEmoji = (t) => String(t || '').replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '').replace(/\s+/g, ' ').trim();
  const autoTitle = () => {
    const ai = noEmoji(d.ig?.reel_title || d.ig?.parts?.reel_title || ''); // 서버 reelTitleInfo 와 같은 순서 (상품명 나열인 AI 타이틀은 건너뜀)
    if (ai && !nameLike(ai, ctx.title)) return ai;
    const first = noEmoji(String(st.instagram.caption || '').split('\n').map((l) => l.trim()).find(Boolean) || '').replace(/^["'“”]+|["'“”]+$/g, '');
    if (first && [...first].length <= 24) return first;
    let out = '';
    for (const w of noEmoji(String(ctx.title || '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/[,/|+·]/g, ' ')).split(' ')) { const n = out ? `${out} ${w}` : w; if ([...n].length > 20) break; out = n; }
    return out;
  };
  const typedTitle = () => String(st.instagram.title || '').split('\n').map(noEmoji).filter(Boolean).slice(0, 2).join('\n');
  const anyTitle = () => PLATS.some((k) => st.title_plats[k]);
  const shownTitle = (platform) => (hasVideo && st.title_plats[platform] ? typedTitle() || autoTitle() : '');
  const igUsesDm = () => { const s = igAcct()?.settings || {}; return /\{키워드\}/.test(`${s.body_block || ''}\n${s.comment_block || ''}`); };
  // 영상 타이틀: 스레드·인스타그램·페이스북이 같은 영상에 영상 내내, 넣을 플랫폼은 각각 고른다 (2026-12-16 → 2026-12-18)
  const titleBlock = () => (hasVideo ? `<div class="xp-row" style="padding:10px 0;border-top:1px solid var(--line)">
      <div class="row" style="gap:8px;flex-wrap:wrap"><b>🎬 영상 타이틀</b> <span class="hint">영상 내내 · 넣을 플랫폼을 골라요</span></div>
      <div class="row" style="gap:16px;flex-wrap:wrap;margin-top:8px">${PLATS.map((k) => `<label class="row" style="gap:6px"><input type="checkbox" data-title-p="${k}" ${st.title_plats[k] ? 'checked' : ''}> ${TITLE_PLAT[k]}</label>`).join('')}</div>
      ${anyTitle() ? `<textarea class="input" id="igTitle" rows="2" maxlength="40" style="margin-top:6px;min-height:0" placeholder="비우면 자동: ${esc(autoTitle())}">${esc(st.instagram.title)}</textarea>
      ${hookTitleRow(st.instagram.titles, typedTitle() || autoTitle(), { busy: suggesting, err: sugErr })}
      <div class="hint">2줄·24자까지 (줄바꿈으로 나눌 수 있어요, 길면 자동으로 두 줄) · 이모지는 영상 글꼴에 없어 빠져요 · 고른 플랫폼에는 같은 타이틀이 들어간 영상이 올라가요</div>
      ${styleControls(titleStyle())}
      <div class="hint">고른 스타일은 다음 예약에도 그대로 써요 · 미리보기에서 바로 확인할 수 있어요</div>` : '<div class="hint">체크한 플랫폼이 없어 타이틀 없이 원본 영상으로 올려요 (BGM 은 그대로).</div>'}
    </div>` : '');
  /** 타이틀 고르는 칸의 조작 (계정 연결이 없어도 동작) */
  function bindTitle() {
    root.querySelectorAll('[data-title-p]').forEach((c) => { c.onchange = () => { st.title_plats[c.dataset.titleP] = c.checked; draw(); autoSuggest(); }; });
    const tt = root.querySelector('#igTitle');
    if (tt) tt.oninput = () => { st.instagram.title = tt.value; st.instagram.title_edited = true; st.instagram.title_typed = !!tt.value.trim(); changed(true); };
    bindHookTitleRow(root, () => st.instagram.titles, { onPick: (t) => { st.instagram.title = t; st.instagram.title_edited = true; st.instagram.title_typed = false; draw(); }, onMore: () => suggestTitles() });
    bindStyleControls(root, titleStyle, (v) => { st.instagram.title_style = v; st.instagram.style_picked = true; draw(); });
  }
  function draw() {
    changed();
    if (!root) return;
    if (!soc.length) {
      // 계정이 없어도 영상 타이틀은 고를 수 있다 (Threads 에도 같은 제목이 들어간다)
      root.innerHTML = `<div class="card-head"><div><h2>인스타그램 · 페이스북에도 함께 올리기</h2><div class="hint">계정을 연결하면 Threads와 같은 미디어·같은 시각으로 함께 올릴 수 있어요.</div></div></div>
        <a class="btn sm" href="#/connections?focus=social">API 연결에서 계정 추가</a>${titleBlock()}`;
      bindTitle();
      return;
    }
    const sel = (list, aid, key) => list.length > 1 ? `<select class="input" data-x-acct="${key}" style="max-width:260px">${list.map((a) => `<option value="${a.id}" ${a.id === Number(aid) ? 'selected' : ''}>${esc(a.display)}</option>`).join('')}</select>` : `<b>${esc(list[0]?.display || '')}</b>`;
    const lockNote = (k) => locked(k) ? `<div class="hint">이미 ${esc(k.status_label)} 상태라 바꿀 수 없어요.</div>` : '';
    const igMedia = !media.length ? '사진·영상이 없어 인스타그램에는 올릴 수 없어요' : hasVideo ? '첫 영상으로 릴스 게시 (피드에도 표시)' : imgs > 1 ? `사진 ${Math.min(imgs, 10)}장 캐러셀 (4:5 비율로 맞춰 올려요)` : '사진 1장 게시';
    const cap = st.instagram.caption;
    const len = [...cap].length;
    const igOutHtml = writing ? '<div class="alert info">사용자 예시 구성 + 최근 인스타그램 쇼핑 글 흐름으로 인스타그램 본문을 쓰는 중이에요…</div>' : genErr;
    root.innerHTML = `<div class="card-head"><div><h2>인스타그램 · 페이스북에도 함께 올리기</h2><div class="hint">Threads와 <b>같은 미디어·같은 예약 시각</b>으로 올라가요. Threads 게시가 실패해도 따로 진행돼요.</div></div></div>
      ${fbs.length ? `<div class="xp-row" style="padding:10px 0;border-top:1px solid var(--line)">
        <label class="row" style="gap:8px"><input type="checkbox" data-x-on="facebook" ${st.facebook.on ? 'checked' : ''} ${locked(kids.facebook) ? 'disabled' : ''}> <b>📘 페이스북 페이지</b> ${sel(fbs, st.facebook.account_id, 'facebook')}</label>
        <div class="hint" style="margin-left:26px">Threads 본문 그대로 + 첫 댓글(쿠팡파트너스 링크·광고 표시)</div>${lockNote(kids.facebook)}</div>` : ''}
      ${igs.length ? `<div class="xp-row" style="padding:10px 0;border-top:1px solid var(--line)">
        <label class="row" style="gap:8px"><input type="checkbox" data-x-on="instagram" ${st.instagram.on ? 'checked' : ''} ${!media.length || locked(kids.instagram) ? 'disabled' : ''}> <b>📸 인스타그램</b> ${sel(igs, st.instagram.account_id, 'instagram')}</label>
        <div class="hint" style="margin-left:26px">${esc(igMedia)} · 링크 대신 ${igUsesDm() ? '댓글 키워드 DM(인포크)·' : ''}프로필링크 <b>${esc(linkNoText(linkNo()))}</b>번 안내</div>${lockNote(kids.instagram)}
        ${st.instagram.on && !locked(kids.instagram) ? `<div class="stack" style="gap:8px;margin-top:8px">
          <div class="row" style="gap:8px;flex-wrap:wrap"><button type="button" class="btn sm primary" id="igGen" ${writing ? 'disabled' : ''}>${writing ? '인스타그램 글 쓰는 중…' : cap ? '인스타그램 본문 다시 만들기' : '인스타그램 본문 만들기 (AI)'}</button>
            <span class="hint">비어 있으면 자동으로 써요 · 사용자 예시 구성 + 최근 인스타그램 쇼핑 글 흐름 (약 2~30원)</span></div>
          <textarea class="input" id="igCap" rows="12" placeholder="인스타그램 본문 — 위 버튼으로 만들거나 직접 써 주세요. 프로필링크 번호는 예약할 때 자동으로 들어가요.">${esc(cap)}</textarea>
          <div class="hint"><span id="igLen" style="${len > 2200 ? 'color:var(--bad);font-weight:600' : ''}">${len.toLocaleString()} / 2,200자</span> · 해시태그 5개까지 · 쿠팡파트너스 광고 표시 문구 필수 · 고정 댓글: ${esc(igComment().split('\n')[0])}</div>
          <div id="igOut">${igOutHtml}</div></div>` : ''}</div>` : ''}
      ${titleBlock()}
      <div class="hint" style="border-top:1px solid var(--line);padding-top:8px">인스타그램으로 올리면 <a href="#/schedule">예약 관리 → 인포크 등록할 것</a>에 번호·제목·쿠팡 링크·DM 문구가 생겨요. 인포크에 같은 번호로 링크를 올리고 "등록 완료"를 눌러 주세요.</div>`;
    root.querySelectorAll('[data-x-on]').forEach((c) => { c.onchange = () => { st[c.dataset.xOn].on = c.checked; save(); draw(); autoWrite(); autoSuggest(); }; });
    root.querySelectorAll('[data-x-acct]').forEach((c) => { c.onchange = () => { st[c.dataset.xAcct].account_id = Number(c.value); st.instagram.caption = withNo(st.instagram.caption); save(); draw(); }; });
    const ta = root.querySelector('#igCap');
    if (ta) ta.oninput = () => { st.instagram.caption = ta.value; const n = [...ta.value].length; const l = root.querySelector('#igLen'); l.textContent = `${n.toLocaleString()} / 2,200자`; l.style.color = n > 2200 ? 'var(--bad)' : ''; changed(true); };
    const gen = root.querySelector('#igGen');
    if (gen) gen.onclick = () => writeCaption();
    bindTitle();
  }
  /** 인스타그램 본문 쓰기 (사용자 예시 구성) — 버튼 또는 비어 있을 때 자동 */
  async function writeCaption() {
    if (writing) return;
    writing = true; genErr = ''; draw();
    try {
      const r = await api.run(`/products/${ctx.id}/ig-caption`, { account_id: st.instagram.account_id, actually_used: ctx.actuallyUsed });
      st.instagram.caption = withNo(r.caption);
      if (r.reel_titles?.length) { st.instagram.titles = r.reel_titles; d.ig = { ...(d.ig || {}), reel_title: r.reel_title, reel_titles: r.reel_titles, reel_title_kind: 'hook' }; }
      if (r.reel_title && !st.instagram.title_typed) st.instagram.title = r.reel_title;
      if (r.issues?.length) genErr = `<div class="alert warn">확인해 주세요: ${esc(r.issues.join(' / '))}</div>`;
    } catch (x) { genErr = errorBox(x); }
    writing = false; draw();
    autoSuggest(); // 본문에서 후킹 타이틀이 안 나왔으면 따로 추천
  }
  /** 후킹 타이틀 추천 (버튼 또는 자동) — 직접 쓴 타이틀은 그대로 두고 후보만 바꿈 */
  async function suggestTitles() {
    if (suggesting || !ctx.id) return;
    suggesting = true; sugErr = ''; draw();
    try {
      const r = await api.run(`/products/${ctx.id}/reel-titles`, { actually_used: ctx.actuallyUsed, avoid: st.instagram.titles.map((t) => t.text) });
      st.instagram.titles = r.titles || [];
      d.ig = { ...(d.ig || {}), reel_title: r.reel_title, reel_titles: r.titles, reel_title_kind: 'hook' };
      if (r.reel_title && !st.instagram.title_typed) { st.instagram.title = r.reel_title; st.instagram.title_edited = true; }
    } catch (x) { sugErr = errorBox(x); }
    suggesting = false; draw();
  }
  /** 영상 타이틀이 비었거나 상품명 나열·예전 규칙 타이틀이면 한 번 자동으로 추천 (본문을 쓰는 중이면 끝난 뒤) */
  function autoSuggest() {
    if (sugTried || writing || !ctx.id || !hasVideo || !anyTitle() || !igs.length || locked(kids.instagram) || st.instagram.title_typed) return;
    if (!String(st.instagram.caption || '').trim()) return; // 본문을 자동으로 쓰면 그때 후킹 타이틀도 같이 나옴
    const t = typedTitle() || autoTitle();
    const hook = d.ig?.reel_title_kind === 'hook' && t && !nameLike(t, ctx.title);
    if (hook) return;
    sugTried = true;
    suggestTitles();
  }
  function autoWrite() {
    if (autoTried || !ctx.id || !st.instagram.on || !igs.length || !media.length || locked(kids.instagram) || String(st.instagram.caption || '').trim()) return;
    autoTried = true;
    writeCaption();
  }
  return {
    mount(el, c) { root = el; ctx = c; draw(); autoWrite(); autoSuggest(); },
    /** 미리보기가 다시 그려지게 (켜고 끔·계정·본문 바뀔 때) */
    onChange(fn) { onChange = fn; },
    /** 미리보기용: 연결 안 된 곳은 null */
    previewData() {
      const fb = fbs.find((a) => a.id === Number(st.facebook.account_id));
      const ig = igAcct();
      return {
        // 영상 타이틀: 세 플랫폼 같은 문구 · 플랫폼별 ON/OFF (미리보기 영상 위에 같이 보여 줌)
        title: shownTitle('threads'), title_style: titleStyle(),
        instagram: ig ? { on: st.instagram.on && media.length > 0, display: ig.display, username: ig.username || ig.display, caption: withNo(st.instagram.caption), writing, comment: igComment(), no: linkNoText(linkNo()), title: shownTitle('instagram'), title_style: titleStyle() } : null,
        facebook: fb ? { on: st.facebook.on, display: fb.display, page: fb.name || fb.display, title: shownTitle('facebook'), title_style: titleStyle() } : null,
      };
    },
    /** 보낼 값: 영상 타이틀 (같은 문구 · 영상 내내) + 플랫폼별 ON/OFF — 끈 플랫폼이 없으면 '', 비우면 null(자동) */
    videoTitle() {
      if (!hasVideo) return null;
      return { video_title: anyTitle() ? (typedTitle() || null) : '', video_title_style: titleStyle(), video_title_platforms: st.title_plats };
    },
    /** 보낼 값: 새 예약은 켠 플랫폼만, 예약 수정은 끈 플랫폼도 알려 취소 */
    targets(editing) {
      const t = {};
      for (const k of ['instagram', 'facebook']) {
        const list = k === 'instagram' ? igs : fbs;
        if (!list.length || locked(kids[k])) continue;
        // 타이틀: 끈 플랫폼은 '' (넣지 않음), 비우면 null (서버가 자동 문구)
        if (st[k].on) t[k] = k === 'instagram' ? { account_id: st[k].account_id, caption: st[k].caption, ...(hasVideo ? { video_title: st.title_plats.instagram ? (st.instagram.title.trim() || null) : '', ...(st.title_plats.instagram ? { video_title_style: titleStyle() } : {}) } : {}) } : { account_id: st[k].account_id };
        else if (editing && kids[k]) t[k] = { enabled: false };
      }
      return Object.keys(t).length ? t : null;
    },
    summary() {
      const out = [];
      if (st.facebook.on && fbs.length) out.push(`페이스북 ${name(fbs, st.facebook.account_id)}`);
      if (st.instagram.on && igs.length && media.length) out.push(`인스타그램 ${name(igs, st.instagram.account_id)} (프로필링크 ${linkNo()}번)`);
      return out.join(' · ');
    },
  };
}
