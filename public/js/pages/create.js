// 쇼핑 스레드 만들기 — 상품 발견 → 쿠팡 매칭 → 미디어 추가(AI 영상·이미지 제작 또는 미디어 불러오기) → 글 작성 → 발행
import { api, esc, linkNoText, dt, ago, n, won, errorBox, busy, toast, modal, confirmBox, debounce, empty, icon, statusBadge, toKstInput, fromKstInput, timeDial, timeSuggestions } from '../core.js';
import { watermarkPanel, watermarkNote } from '../watermark.js';
import { threadsHtml, bindPreviewMedia, openMedia } from '../threadsPreview.js';
import { igHtml, fbHtml, bindSocialPreview, videoPlusOne } from '../socialPreview.js';
import { normStyle, styleControls, bindStyleControls, nameLike, hookTitleRow, bindHookTitleRow } from '../reelStyle.js';
import { bgmState, bgmPayload, bgmLabel, loadBgm, bgmCard } from '../bgmPicker.js';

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
const KIND = { original_image: '원문 이미지', original_video: '상품 영상', ai_image: 'AI 실사 이미지', ai_video: 'AI 영상(원본)', final_video: '최종 영상' };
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
  // 샤오홍슈·도우인 링크로 만든 상품: AI 이미지·영상 제작 없이 원본 영상·사진으로 (3단계는 '소재 확인')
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
    <div class="hero"><div><div class="hero-kicker">${icon('spark')} Threads × 쿠팡 파트너스</div><h1>쇼핑 스레드 만들기</h1><p>${LINK ? '샤오홍슈·도우인 원본 영상·사진을 가져오고, 쿠팡에서 같은 상품(없으면 가장 비슷한 상품)을 골라 글과 댓글을 만들어요.' : '상품을 찾고, 동일 상품으로 링크를 만들고, AI 실사 이미지와 글까지 한 번에 발행하세요.'}</p></div></div>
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
  const fn = { discover: stepDiscover, match: stepMatch, media: LINK ? stepLinkMedia : stepMediaAdd, write: stepWrite, publish: stepPublish }[step];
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
  const link = p.affiliate?.shorten_url;
  const matched = p.match_status && p.match_status !== 'none';
  // 매칭된 쿠팡 상품 페이지 (파트너스 링크가 가리키는 상품). 매칭 전에는 원본 게시물
  const cpId = matched ? String(p.matched?.coupang_product_id || '') : '';
  const cpPage = /^\d+$/.test(cpId) ? `https://www.coupang.com/vp/products/${cpId}` : null;
  const linkHtml = link
    ? `<a class="badge ok ph-link" href="${esc(link)}" target="_blank" rel="noopener" title="${esc(`${p.affiliate.via === 'search' ? `쿠팡파트너스 공식 링크(검색 API) · 상품 ID 검증 완료 · ${p.affiliate.note || ''}` : p.affiliate.via === 'user_link' ? '직접 넣은 쿠팡파트너스 링크 · 상품 번호 확인 완료' : '쿠팡파트너스 링크 · 상품 ID 검증 완료'} · 채널 아이디 ${p.affiliate.sub_id || '없음'}`)}">🔗 ${p.affiliate.via === 'search' ? '쿠팡파트너스 공식 링크 (긴 주소)' : esc(link.replace(/^https?:\/\//, ''))}</a><button type="button" class="ph-copy" data-copy="${esc(link)}" title="링크 복사">복사</button>`
    : matched ? `<span class="badge ${linkBusy ? '' : 'warn'}">${linkBusy ? '<span class="spin" style="width:10px;height:10px"></span>파트너스 링크 만드는 중…' : '파트너스 링크 없음'}</span>` : '';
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
      </div>${xhsHead(p, xhs)}</div></div>`;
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
      <div class="card-head"><div><h2>직접 상품 찾기</h2><div class="hint">찾아둔 상품명이나 Threads 게시물 주소로 쿠팡 매칭을 시작하세요. <b>샤오홍슈·도우인 링크</b>(공유 문구째 붙여 넣어도 돼요)를 넣으면 원본 영상·사진을 가져오고 쿠팡 후보를 영상·사진과 비교해 일치도 순으로 보여드려요(AI 이미지·영상 제작 없음).</div></div></div>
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
    abInfo.innerHTML = affNow.shorten_url ? `${affNow.via === 'search' ? '✓ 링크 생성 완료 (쿠팡이 단축 변환을 거부해 검색 API의 공식 파트너스 링크 사용)' : affNow.via === 'user_link' ? '✓ 직접 넣은 파트너스 링크 사용' : '✓ 링크 생성 완료'}${affNow.sub_id && !/^ta\d+$/.test(affNow.sub_id) ? ` · 채널 ${esc(affNow.sub_id)}` : ''}` : '';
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

// ================= 3. 이미지 선택 (원문 분석 + AI 생성) =================
/**
 * 3. 미디어 추가: 게시할 영상·사진을 넣는 방법 고르기
 *  - AI 영상·이미지 제작: 쿠팡 상품 사진으로 AI 실사 이미지·영상 (기존 흐름)
 *  - 미디어 불러오기: 샤오홍슈·도우인 링크로 원본 영상·사진 가져오기, 또는 저장해 둔 파일 직접 첨부 (쿠팡 매칭은 그대로)
 */
async function stepMediaAdd(env) {
  const mode = env.p().options?.media_mode === 'import' ? 'import' : 'ai';
  const wrap = env.body;
  wrap.innerHTML = `<div class="card"><div class="card-head"><div><h2>미디어 추가</h2><div class="hint">게시할 영상·사진을 어떻게 넣을지 고르세요. 언제든 바꿀 수 있어요.</div></div></div>
    <div class="mode-pick" role="radiogroup" aria-label="미디어 추가 방법">
      <button type="button" role="radio" aria-checked="${mode === 'ai'}" class="mode-opt ${mode === 'ai' ? 'on' : ''}" data-mode="ai"><b>${icon('spark')} AI 영상·이미지 제작</b><small>쿠팡 상품 사진으로 AI 실사 이미지·영상을 만들어요 (제작 비용 있음)</small></button>
      <button type="button" role="radio" aria-checked="${mode === 'import'}" class="mode-opt ${mode === 'import' ? 'on' : ''}" data-mode="import"><b>📥 미디어 불러오기</b><small>샤오홍슈 링크로 원본 영상·사진을 가져오거나, 저장해 둔 파일을 직접 첨부해요</small></button>
    </div></div><div id="modeBody"></div>`;
  wrap.querySelectorAll('[data-mode]').forEach((b) => {
    b.onclick = async () => {
      if (b.dataset.mode === mode) return;
      b.disabled = true;
      try { await api.patch(`/products/${env.id}`, { options: { media_mode: b.dataset.mode } }); } catch (x) { b.disabled = false; toast(x.message, 'bad'); return; }
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    };
  });
  env.body = wrap.querySelector('#modeBody');
  return mode === 'import' ? stepLinkMedia(env, { importMode: true }) : stepMedia(env);
}

async function stepMedia(env) {
  const { id, p, body, gate, abInfo } = env;
  const [{ items: templates }, caps, jobsRes] = await Promise.all([api.get('/media/templates'), api.get('/media/capabilities'), api.get(`/media/jobs?product_id=${id}`)]);
  let job = jobsRes.items[0] || null;
  let analysis = env.data().analysis;
  const prod = caps.production;
  const saved = p().options || {};
  let thumbLead = saved.thumb_lead !== false; // 스레드·페이스북도 첫 썸네일 맞추기 (기본 켜짐)
  const o = {
    use_real_video: false, ai_image: saved.ai_image ?? prod.default_ai_image, ai_video: false,
    image_count: saved.image_count || prod.default_image_count, duration: saved.duration ?? prod.default_duration ?? 5, quality: saved.quality || prod.default_quality,
    template: saved.template || 'auto', mix_mode: saved.mix_mode || 'mixed', auto_optimize: saved.auto_optimize ?? true,
    image_model: saved.image_model || caps.default_image_model,
    person_gender: saved.person_gender || 'auto', person_age: saved.person_age || 'auto', image_request: saved.image_request || '',
  };
  let plan = null; let planErr = null; let poll = null; let etaTimer = null; let etaEnd = null;
  const prep = { img: 'idle', info: 'idle', an: 'idle', infoErr: null, anErr: null };
  const includedCount = () => env.assets.filter((a) => a.include_in_post && a.kind !== 'ai_video' && a.kind !== 'original_video').length;
  const jobRunning = () => !!(job && !job.terminal);
  gate.ok = () => !jobRunning() && includedCount() > 0;
  gate.reason = () => (jobRunning() ? 'AI 제작이 끝날 때까지 기다려 주세요.' : includedCount() === 0 ? '2번에서 게시할 이미지를 1개 이상 고르세요.' : '');
  gate.msg = '';
  const hasVideo = () => env.assets.some((a) => a.kind === 'original_video' && a.usable);
  if (!hasVideo()) o.use_real_video = false;

  const refreshPlan = debounce(async () => {
    try { plan = (await api.post('/media/plan', { product_id: id, options: o })).plan; planErr = null; } catch (x) { plan = null; planErr = x; }
    drawPlan();
  }, 300);

  const draw = () => {
    const a = analysis?.analysis;
    const originals = env.assets.filter((x) => x.kind === 'original_image' || x.kind === 'original_video');
    body.innerHTML = `
      <div class="card" id="prepCard">
        <div class="card-head"><div><h2>자동 준비</h2><div class="hint">선택한 쿠팡 상품으로 아래 작업을 자동으로 진행해요. 확인만 하면 돼요.</div></div><span id="prepBadge"></span></div>
        <ul class="steps-list" id="prepList"></ul>
        <details id="prepDetails" style="margin-top:6px"><summary>자세히 보기 · 직접 보완하기</summary>
      <div class="card" style="margin-top:10px">
        <div class="card-head"><div><h2>쿠팡 원문 이미지</h2><div class="hint">선택한 쿠팡 상품의 이미지를 기준으로 분석·생성해요.</div></div>
          <button class="btn sm" id="reimp" data-busy="가져오는 중…">원문 이미지 다시 가져오기</button></div>
        ${originals.length ? `<div class="media-grid">${originals.map(assetMini).join('')}</div>` : '<div class="alert warn">원문 이미지가 없어요. “원문 이미지 다시 가져오기” 또는 아래에서 직접 추가하세요.</div>'}
        <details style="margin-top:10px"><summary>이미지 직접 추가 (업로드 / URL)</summary>
          <div class="grid grid-2" style="margin-top:10px">
            <div class="stack"><input type="file" id="files" multiple accept="image/jpeg,image/png,image/webp" class="input"><button class="btn sm" id="upBtn" data-busy="업로드 중…">업로드 (직접 촬영·소유)</button></div>
            <div class="stack"><input class="input" id="url" placeholder="이미지 URL"><select class="input" id="urlRights">${Object.entries(RIGHTS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select><button class="btn sm" id="urlBtn" data-busy="가져오는 중…">URL 가져오기</button></div>
          </div><div id="addOut"></div></details>
        <div id="impOut"></div>
      </div>
      <div class="card" id="infoCard" style="margin-top:10px"></div>
      <div class="card" style="margin-top:10px">
        <div class="card-head"><div><h2>촬영 분석 (Gemini)</h2><div class="hint">수집한 정보와 이미지로 AI가 만들기 적합한 장면과 위험도를 판단해요.</div></div>
          <button class="btn ${a ? 'sm' : 'primary'}" id="anBtn" data-busy="분석 중…">${a ? '다시 분석' : '원문 분석하기'}</button></div>
        ${a ? `<div class="grid grid-2"><div><h3>확인된 특징·장점</h3><div class="chips" style="margin-top:6px">${[...a.verified_features, ...a.visual_selling_points].map((f) => `<span class="badge ok">${esc(f)}</span>`).join('') || '<span class="faint">없음</span>'}</div>
            ${a.unverified_features.length ? `<h3 style="margin-top:10px">확인되지 않은 특징 <span class="faint">(글에서 단정하지 않아요)</span></h3><div class="chips" style="margin-top:6px">${a.unverified_features.map((f) => `<span class="badge warn">${esc(f)}</span>`).join('')}</div>` : ''}</div>
          <dl class="kv"><dt>품목</dt><dd>${esc(a.product_name)}</dd><dt>AI 생성 위험도</dt><dd>${riskBadge(a.generation_risk_level)}</dd><dt>추천 촬영</dt><dd>${a.recommended_templates.map((t) => esc(templates.find((x) => x.id === t)?.name || t)).join(', ')}</dd>${a.real_video_required ? '<dt>참고</dt><dd><span class="badge warn">작동 장면은 만들지 않아요 (제품 자체만 연출)</span></dd>' : ''}</dl></div>` : ''}
        <div id="anOut"></div>
      </div>
        </details>
      </div>
      <div class="card task-card" id="taskMake">
        <div class="card-head"><div><h2><span class="task-no">1</span>AI 실사 이미지 만들기</h2><div class="hint">기본 1장: ① 후킹 콘셉트 장면. 2장이면 ② 상품을 실제로 쓰는 사진(고품질), 3장이면 ③ 작동·효과가 보이는 순간. 4장을 고르면 ③④가 사용 영상의 연속 두 장면(쓰기 시작 → 효과가 보이는 순간)이 돼요. ②③④는 휴대폰으로 시연 영상을 찍다 멈춘 듯한 역동적인 사용기 느낌으로 만들고, AI 티(매끈한 피부·과한 보정·손가락 이상)가 나면 검수에서 걸러요. 상품 모양은 원문 그대로 유지하고, 사람이 나와도 얼굴은 보이지 않게 해요. 검수에서 불합격하면 같은 품질 모델로 이미지마다 최대 3번까지 다시 만들어요(스레드 한도에 3번 시도 비용 포함). 처음 만드는 비용이 제작 1건 상한을 넘으면 ④부터 줄여요. 끄면 원문 이미지만으로 진행해요(비용 없음).</div></div><span id="makeBadge"></span></div>
        <div id="srcBox" style="margin-bottom:12px"></div>
        <div id="conceptBox" style="margin-bottom:12px"></div>
        <div id="opBox" style="margin-bottom:12px"></div>
        <div id="sbBox" style="margin-bottom:12px"></div>
        ${checkCard('ai_image', 'AI 실사 이미지 만들기', '생활 공간에서 찍은 듯한 상품 사진', o.ai_image, !prod.feature_ai_image)}
        <div class="grid grid-2" style="margin-top:12px">
          <div class="field" ${o.ai_image ? '' : 'hidden'}><label>AI 이미지 수량</label><div class="seg" id="cnt">${[1, 2, 3, 4].slice(0, prod.max_image_count).map((c) => `<button type="button" data-v="${c}" class="${Number(o.image_count) === c ? 'active' : ''}">${c}장</button>`).join('')}</div></div>
          <div class="field" ${o.ai_image ? '' : 'hidden'}><label>①② 이미지 모델 <span class="faint">(③④ 효과 장면은 가성비 모델)</span></label><select class="input" id="imgModel">${(caps.image_models || []).map((mm) => `<option value="${esc(mm.id)}" ${o.image_model === mm.id ? 'selected' : ''} ${mm.verified ? '' : 'disabled'}>${esc(mm.label)}${mm.tier ? ` (${({ value: '가성비', balanced: '밸런스', quality: '고품질' })[mm.tier]})` : ''} · 약 ${Math.round(mm.usd * 1500)}원/장${mm.verified ? '' : ' · 가격 미확인'}</option>`).join('')}</select></div>
          <div class="grid grid-2" ${o.ai_image ? '' : 'hidden'}>
            <div class="field"><label>이미지 속 인물 성별</label><select class="input" id="pGender">${[['auto', '자동 (상품에 맞게)'], ['female', '여성'], ['male', '남성']].map(([k, l]) => `<option value="${k}" ${o.person_gender === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
            <div class="field"><label>이미지 속 인물 연령</label><select class="input" id="pAge">${[['auto', '자동'], ['20s', '20대'], ['30s', '30대'], ['40s', '40대'], ['50s', '50대 이상']].map(([k, l]) => `<option value="${k}" ${o.person_age === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
          </div>
          <div class="field" ${o.ai_image ? '' : 'hidden'}><label>이미지 요청사항 <span class="faint">(선택)</span></label><textarea class="input" id="imgReq" rows="2" maxlength="300" placeholder="예: 홈트하는 20대 여성, 밝은 거실, 운동 후 땀이 살짝 맺힌 느낌">${esc(o.image_request || '')}</textarea><div class="hint">인물은 얼굴이 보이지 않게 나와요. 상품 모양을 바꾸는 요청은 반영하지 않아요.</div></div>
          <div class="field" ${o.ai_image ? '' : 'hidden'}><label>촬영 스타일</label><select class="input" id="tpl"><option value="auto">AI 자동 추천</option>${templates.map((t) => `<option value="${t.id}" ${o.template === t.id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></div>
        </div>
        <div id="planBox" style="margin-top:14px"></div>
      </div>
      <div id="jobPanel"></div>
      <div class="card task-card" id="taskPick"><div class="card-head"><div><h2><span class="task-no">2</span>게시할 이미지 고르기</h2><div class="hint">선택한 순서대로 캐러셀에 올라가요. 2~4개를 권장해요. 영상은 원하는 장면을 첫 썸네일(커버)로 정할 수 있어요.</div></div><span id="pickBadge"></span></div><div id="pick"></div><div id="thumbOpt" style="margin-top:10px"></div></div>`;

    body.querySelector('#reimp').onclick = (e) => busy(e.currentTarget, async () => {
      const r = await api.post(`/products/${id}/coupang/images`);
      if (r.imported) toast('원문 이미지를 가져왔어요.'); else body.querySelector('#impOut').innerHTML = r.duplicate ? '<div class="alert info">이미 가져온 이미지예요.</div>' : errorBox({ message: '원문 이미지를 가져오지 못했어요.', detail: (r.errors || []).join('\n') });
      await refreshAssets(); draw(); refreshPlan();
    });
    body.querySelector('#upBtn').onclick = (e) => busy(e.currentTarget, async () => {
      const errs = [];
      for (const f of body.querySelector('#files').files) { try { await api(`/products/${id}/assets/upload?rights=owned`, { method: 'POST', raw: f, headers: { 'content-type': 'application/octet-stream' } }); } catch (x) { errs.push(`${f.name}: ${x.message}`); } }
      await refreshAssets(); draw(); refreshPlan();
      if (errs.length) body.querySelector('#addOut').innerHTML = errorBox({ message: `${errs.length}개 실패`, detail: errs.join('\n') });
    });
    body.querySelector('#urlBtn').onclick = (e) => busy(e.currentTarget, async () => {
      const r = await api.post(`/products/${id}/assets/import`, { urls: [body.querySelector('#url').value], rights: body.querySelector('#urlRights').value });
      await refreshAssets(); draw(); refreshPlan();
      const bad = r.results.filter((x) => !x.ok);
      if (bad.length) body.querySelector('#addOut').innerHTML = errorBox(bad[0].error);
    });
    body.querySelectorAll('[data-rights]').forEach((s) => { s.onchange = async () => { await api.patch(`/assets/${s.dataset.rights}`, { rights_status: s.value }); await refreshAssets(); draw(); refreshPlan(); }; });
    body.querySelector('#anBtn').onclick = (e) => busy(e.currentTarget, async () => {
      try { analysis = (await api.run('/media/analyze', { product_id: id })).analysis; draw(); refreshPlan(); } catch (x) { body.querySelector('#anOut').innerHTML = errorBox(x); }
    });
    body.querySelectorAll('[data-opt]').forEach((c) => { c.onchange = () => { o[c.dataset.opt] = c.checked; draw(); refreshPlan(); }; });
    const seg = (sel, key, cast = (v) => v) => body.querySelectorAll(`${sel} button`).forEach((b) => { b.onclick = () => { o[key] = cast(b.dataset.v); body.querySelectorAll(`${sel} button`).forEach((x) => x.classList.toggle('active', x === b)); refreshPlan(); }; });
    seg('#cnt', 'image_count', Number);
    const tplSel = body.querySelector('#tpl'); if (tplSel) tplSel.onchange = (ev) => { o.template = ev.target.value; refreshPlan(); };
    const imSel = body.querySelector('#imgModel'); if (imSel) imSel.onchange = (ev) => { o.image_model = ev.target.value; refreshPlan(); };
    const pg = body.querySelector('#pGender'); if (pg) pg.onchange = (ev) => { o.person_gender = ev.target.value; refreshPlan(); };
    const pa = body.querySelector('#pAge'); if (pa) pa.onchange = (ev) => { o.person_age = ev.target.value; refreshPlan(); };
    const ir = body.querySelector('#imgReq'); if (ir) ir.oninput = (ev) => { o.image_request = ev.target.value; refreshPlan(); };
    const opt = body.querySelector('#opt'); if (opt) opt.onchange = () => { o.auto_optimize = opt.checked; refreshPlan(); };
    drawPlan(); drawJob(); drawPick(); drawInfo(); drawPrep(); drawTasks(); drawSrc(); drawConcept(); drawOp(); drawSb();
    autoOp(); loadSb();
  };

  // 원문 장면: 원문 SNS 영상에서 장면을 뽑아 "사람들이 '와' 한 핵심 순간"을 찾고, 첫 이미지를 그 순간으로 새로 연출 (원문은 참고만)
  let src = null; let srcBusy = false; let srcLoaded = false;
  const SRC_BADGE = { transform: '눈에 보이는 변화', child: '아이 등장', dark: '어두운 장면', pet: '반려동물' };
  function drawSrc(err) {
    const box = body.querySelector('#srcBox');
    if (!box) return;
    const ss = src;
    const ok = ss?.status === 'ok';
    const mism = ok && ss.function_matches_product === false && !ss.user_confirmed_match;
    const pm = ss?.permissions || {};
    const badges = ok && !mism ? Object.entries(SRC_BADGE).filter(([k]) => pm[k]).map(([, l]) => `<span class="badge ok">${l}</span>`).join('') : '';
    box.innerHTML = `<div class="src-card">
      <div class="row between" style="gap:8px;flex-wrap:wrap"><b>🎬 원문 장면 · 핵심 순간</b>
        <div class="row" style="gap:6px;flex-wrap:wrap">
          <button type="button" class="btn sm" id="srcRe" ${srcBusy || !srcLoaded ? 'disabled' : ''}>${srcBusy ? '분석 중…' : ss ? '다시 분석' : '원문 분석하기'}</button>
          <label class="btn sm ${srcBusy ? 'disabled' : ''}" for="srcFile" title="원문 주소가 만료됐거나, 더 잘 보여주는 참고 영상·캡처가 있을 때 (여러 개 선택 가능)">참고 영상·사진 올리기</label>
          <input type="file" id="srcFile" accept="video/mp4,video/quicktime,video/webm,image/jpeg,image/png,image/webp" multiple hidden ${srcBusy ? 'disabled' : ''}></div></div>
      ${srcBusy ? `<div class="hint" style="margin-top:6px">${srcBusy === true ? '원문 영상에서 장면을 뽑아 분석하는 중이에요… (30초~1분)' : esc(srcBusy)}</div>` : ''}
      ${ok ? `
        ${ss.frame_urls?.length ? `<div class="src-frames">${ss.frame_urls.map((u, i) => `<img src="${esc(u)}" alt="원문 장면 ${i + 1}" loading="lazy">`).join('')}</div>` : ''}
        <div class="hint" style="margin-top:6px;line-height:1.6">
          ${ss.selling_point_ko ? `💡 사람들이 반응한 이유: <b>${esc(ss.selling_point_ko)}</b><br>` : ''}
          ${ss.key_moment_ko ? `✨ 핵심 순간: ${esc(ss.key_moment_ko)}<br>` : ''}
          ${ss.process_ko ? `🧭 사용 과정: ${esc(ss.process_ko)}<br>` : ''}
          ${!mism && ss.must_show_ko ? `🖼 첫 장에 꼭 보일 것: ${esc(ss.must_show_ko)}<br>` : ''}
          ${ss.summary_ko ? `📍 ${esc(ss.summary_ko)}` : ''}</div>
        ${badges ? `<div class="chips" style="margin-top:6px">${badges}</div>` : ''}
        ${mism ? `<div class="alert warn" style="margin-top:8px"><b>원문 속 상품과 선택한 쿠팡 상품이 달라 보여요.</b><br>${esc(ss.mismatch_ko || '작동 방식이 달라요.')}<br>원문의 작동 장면은 이미지에 쓰지 않아요(실제와 다른 시연이 되기 때문이에요). 같은 상품이 맞다면 아래 버튼을 눌러 주세요. 다른 상품이면 <a href="#/create/${id}/match">쿠팡 매칭</a>에서 다시 골라 보세요.
          <div class="row" style="margin-top:8px"><button type="button" class="btn sm" id="srcSame" data-busy="반영 중…">같은 상품이 맞아요</button></div></div>` : ''}
        ${ok && ss.user_confirmed_match && ss.function_matches_product === false ? '<div class="hint" style="margin-top:6px">✅ 판매자 확인: 원문 속 상품과 같은 상품으로 보고 원문 장면을 써요.</div>' : ''}
        ${!mism && !ss.has_usage_scene ? '<div class="hint" style="margin-top:6px">원문에 실제로 쓰는 장면이 없어 상품 특징으로 장면을 정해요.</div>' : ''}
        ${!mism && (ss.video_recommended || ss.has_transformation) ? `<div class="hint" style="margin-top:6px">🎥 영상 추천: ${esc(ss.video_reason_ko || '움직임이 매력인 상품이에요.')}<br>만든 이미지 중 마음에 드는 것에서 “🎬 시연 영상”을 누르면 돼요.</div>` : ''}
        <div class="faint" style="margin-top:6px">원문·참고 자료는 분석에만 쓰고 게시하지 않아요. 장면은 새 장소·새 인물·새 구도로 AI가 새로 만들어요.</div>`
    : ss?.status === 'none' ? `<div class="hint" style="margin-top:6px">${esc(ss.reason || '원문 장면을 찾지 못했어요.')} 원문 영상이나 캡처가 있으면 “참고 영상·사진 올리기”로 올려 주세요.</div>`
      : '<div class="hint" style="margin-top:6px">원문 SNS 영상에서 장면을 뽑아, 사람들이 “와” 한 핵심 순간을 찾고 첫 이미지를 그 순간으로 새로 만들어요.</div>'}
      ${err ? errorBox(err) : ''}</div>`;
    box.querySelector('#srcRe').onclick = () => runSrc({ force: !!src });
    const same = box.querySelector('#srcSame');
    if (same) same.onclick = (e) => busy(e.currentTarget, async () => {
      try { const r = await api.post(`/products/${id}/source-scene/confirm`, { same: true }); src = r.scene; if (r.creative) concept = r.creative; drawSrc(); drawConcept(); toast('같은 상품으로 확인했어요. 원문의 핵심 순간으로 이미지를 만들어요.'); } catch (x) { drawSrc(x); }
    });
    box.querySelector('#srcFile').onchange = (ev) => {
      // 영상 먼저(장면을 새로 뽑음) → 사진은 그 장면에 더해서 분석
      const files = [...(ev.target.files || [])].sort((x, y) => (y.type.startsWith('video') ? 1 : 0) - (x.type.startsWith('video') ? 1 : 0));
      if (!files.length) return;
      if (files.some((f) => f.size > 80 * 1024 * 1024)) { drawSrc({ message: '파일이 너무 커요. 80MB 이하로 올려 주세요.' }); return; }
      if (files.filter((f) => f.type.startsWith('video')).length > 1) { drawSrc({ message: '영상은 한 번에 하나만 올려 주세요. (사진은 여러 장 가능)' }); return; }
      runSrc({ files });
    };
  }
  async function runSrc({ force = false, files = null } = {}) {
    srcBusy = true; drawSrc();
    try {
      let r;
      if (files?.length) {
        for (const [i, f] of files.entries()) {
          srcBusy = `${files.length > 1 ? `${i + 1}/${files.length} ` : ''}${f.type.startsWith('video') ? '참고 영상에서 장면을 뽑아 분석하는 중이에요… (30초~1분)' : '참고 사진을 더해 다시 분석하는 중이에요…'}`; drawSrc();
          r = await api(`/products/${id}/source-scene/upload`, { method: 'POST', raw: f, headers: { 'content-type': 'application/octet-stream' } });
        }
      } else r = await api.run(`/products/${id}/source-scene`, { force });
      src = r.scene; if (r.creative) concept = r.creative;
      srcBusy = false; drawSrc(); drawConcept();
      if (src?.status === 'ok') toast(src.function_matches_product === false ? '원문 속 상품이 쿠팡 상품과 달라 보여요. 확인해 주세요.' : `핵심 순간: ${src.key_moment_ko || '분석 완료'}`, src.function_matches_product === false ? 'bad' : '');
    } catch (x) { srcBusy = false; drawSrc(x); }
  }

  // 후킹 콘셉트: 이미지 장면과 본문이 같은 이야기가 되도록 상품마다 콘셉트를 정함 (계정 최근 콘셉트는 피함)
  let concept = p().attributes?.creative || null;
  // 실제 작동 방식: AI 이미지가 흔한 비슷한 제품처럼 잘못 그리지 않도록 (잡는 곳·누르는 곳·나오는 곳과 방향)
  let op = p().attributes?.creative?.operation || null;
  let optics = p().attributes?.optics || null;
  let opBusy = false;
  function drawOp(err) {
    const box = body.querySelector('#opBox');
    if (!box) return;
    box.innerHTML = `<div class="concept-card">
      <div class="row between" style="gap:8px;flex-wrap:wrap"><b>🔧 실제 작동 방식 <span class="faint" style="font-weight:400">(AI 이미지·검수 기준)</span></b>
        <div class="row" style="gap:6px"><label class="btn sm ghost" style="cursor:pointer" title="자동으로 못 찾았을 때만">직접 올리기<input type="file" id="opPhoto" accept="image/*" multiple hidden></label>${op ? '<button type="button" class="btn sm" id="opEdit">바로잡기</button>' : `<button type="button" class="btn sm" id="opMake" ${opBusy ? 'disabled' : ''}>${opBusy ? '확인 중…' : '미리 확인'}</button>`}</div></div>
      ${(() => {
        const u = env.assets.filter((a) => a.source_type === 'usage_ref');
        const auto = u.filter((a) => a.source_url);
        return u.length ? `<div class="hint" style="margin-top:6px">${auto.length ? `🔎 구글에서 찾은 실제 사용 사진 ${auto.length}장` : ''}${auto.length && u.length > auto.length ? ' + ' : ''}${u.length > auto.length ? `직접 올린 사진 ${u.length - auto.length}장` : ''}을 근거로 분석했어요 (생성·검수 참고용, 게시 안 함)</div>
          <div class="row" style="gap:6px;margin-top:6px">${u.map((a) => `<img src="${a.thumb_url}" alt="" data-view="${a.id}" data-type="image" style="width:56px;height:56px;object-fit:cover;border-radius:8px;cursor:zoom-in">`).join('')}</div>` : '';
      })()}
      ${op && (op.evidence === 'product_photo_only' || (op.confidence != null && op.confidence < 0.6)) && !op.user_note_ko ? '<div class="alert warn" style="margin-top:8px">구글 검색에서 이 상품을 실제로 쓰는 장면 사진을 찾지 못해 상품 사진과 설명으로 추정했어요. 내용이 틀렸다면 "바로잡기"로 고치거나, 사용 장면 사진이 있으면 "직접 올리기"를 이용하세요.</div>' : ''}
      <div class="hint" style="margin-top:6px;line-height:1.6">${op ? `${esc(op.summary_ko || [op.grip, op.actuation, op.output, op.direction].filter(Boolean).join(' · '))}${op.user_note_ko ? `<br>✏️ 내가 바로잡은 내용(최우선): ${esc(op.user_note_ko)}` : ''}<br><span class="faint">이와 다르게 잡거나·누르거나·분사되는 이미지는 검수에서 탈락시키고 다시 만들어요. 틀렸다면 "바로잡기"로 고쳐 주세요.</span>`
        : (opBusy ? '같은 모델명으로 구글에서 실제 사용 사진을 찾고, 어디를 잡고 무엇을 눌러 어디서 어느 방향으로 나오는지 분석하는 중이에요… (30초~1분)' : '같은 모델명으로 구글에서 실제 사용 사진을 자동으로 찾아, 어디를 잡고 무엇을 눌러 어디서 어느 방향으로 나오는지 분석해요. AI 이미지를 만들기 전에 자동으로 진행돼요.')}</div>
      ${optics?.emits && optics.summary_ko ? `<div class="hint" style="margin-top:6px;line-height:1.6">💡 빛·투사 방향: ${esc(optics.summary_ko)}<br><span class="faint">${optics.composite ? `AI는 투사를 끈 방만 그리고, 투사된 시간(${esc(optics.output_text || '')})과 렌즈 불빛은 렌즈 바로 위 빈 벽에 맞춰 자동으로 그려 넣어요(빛줄기는 참고 사진에 보일 때만). 빛 방향과 시간 위치가 항상 일치해요.` : '투사·빛이 나오는 부위가 향하지 않는 곳(예: 렌즈는 앞을 보는데 뒤 벽)에 맺힌 이미지는 검수에서 탈락시키고 다시 만들어요. 틀렸다면 "바로잡기"에 함께 적어 주세요.'}</span></div>` : ''}
      ${err ? errorBox(err) : ''}</div>`;
    box.querySelector('#opPhoto')?.addEventListener('change', async (ev) => {
      const files = [...ev.target.files].slice(0, 3);
      if (!files.length) return;
      opBusy = true; drawOp();
      try {
        let r = null;
        for (const f of files) r = await api(`/products/${id}/usage-refs`, { method: 'POST', raw: f, headers: { 'content-type': 'application/octet-stream' } });
        op = r?.operation || op; optics = r?.optics || optics;
        await refreshAssets(); opBusy = false; drawOp(); drawPick();
        toast('사용 사진으로 작동 방식을 다시 확인했어요. 다음 이미지부터 그대로 따라 그려요.');
      } catch (x) { opBusy = false; drawOp(x); }
    });
    box.querySelectorAll('[data-view]').forEach((f) => { f.onclick = () => openMedia(f.dataset.view, 'image'); });
    box.querySelector('#opMake')?.addEventListener('click', async () => {
      opBusy = true; drawOp();
      try { const r = await api.run(`/products/${id}/design`); op = r.operation; optics = r.optics || optics; if (r.scene_book) { sbView = r.scene_book; drawSb(); } opBusy = false; drawOp(); } catch (x) { opBusy = false; drawOp(x); }
    });
    box.querySelector('#opEdit')?.addEventListener('click', () => {
      const m = modal(`<h2 style="margin:0 0 4px">작동 방식 바로잡기</h2><p class="hint" style="margin:0 0 10px">AI가 파악한 내용: ${esc(op.summary_ko || '')}</p>
        <div class="field"><label>실제 사용 방법 (비우면 수정 내용 삭제)</label><textarea class="input" id="opNote" rows="3" maxlength="300" placeholder="예: 흰 본체를 세워서 잡고, 앞쪽 회색 레버를 엄지로 누르면 바닥 노즐에서 아래로 분사돼요. 유리 용기는 잡지 않아요.">${esc(op.user_note_ko || '')}</textarea></div>
        <div id="opOut"></div><div class="row" style="justify-content:flex-end;margin-top:10px"><button class="btn" data-close>취소</button><button class="btn primary" id="opSave" data-busy="저장 중…">저장</button></div>`);
      m.el.querySelector('#opSave').onclick = (e) => busy(e.currentTarget, async () => {
        try { op = (await api.put(`/products/${id}/design/operation`, { note: m.el.querySelector('#opNote').value })).operation; m.close(); drawOp(); toast('작동 방식을 바로잡았어요. 다음 이미지부터 적용돼요.'); } catch (x) { m.el.querySelector('#opOut').innerHTML = errorBox(x); }
      });
    });
  }
  // 이미지 단계에 들어오면 (상품 분석이 끝났고 작동 방식이 아직 없을 때) 실제 사용 사진 검색·분석을 자동으로 시작
  let opAutoStarted = false;
  function autoOp() {
    if (opAutoStarted || op || opBusy || !analysis) return;
    opAutoStarted = true; opBusy = true; drawOp();
    api.run(`/products/${id}/design`).then(async (r) => { op = r.operation; optics = r.optics || optics; if (r.scene_book) { sbView = r.scene_book; drawSb(); } await refreshAssets(); }).catch(() => {}).finally(() => { opBusy = false; drawOp(); drawPick(); });
  }
  // 장면 참고(벤치마킹): A는 사진으로, B(시연)·C(배경)는 같은 기능 상품의 실제 사진에서 글로만
  let sbView = null; let sbBusy = '';
  const SB_SRC = { web: '🔎 검색', upload: '📎 직접 올림', usage: '✅ 이 상품 사용 사진' };
  async function loadSb() { try { sbView = (await api.get(`/products/${id}/scene-book`)).scene_book; drawSb(); } catch { /* 표시만 생략 */ } }
  function drawSb(err) {
    const box = body.querySelector('#sbBox');
    if (!box) return;
    const items = sbView?.items || [];
    const ok = items.filter((i) => i.usable); const bad = items.filter((i) => !i.usable);
    const thumb = (i) => { const a = i.asset_id && env.assets.find((x) => x.id === i.asset_id); return a?.thumb_url ? `<img src="${a.thumb_url}" alt="" data-view="${a.id}" data-type="image" style="width:48px;height:48px;object-fit:cover;border-radius:8px;cursor:zoom-in;flex:none">` : ''; };
    const st = sbView?.style;
    box.innerHTML = `<div class="concept-card">
      <div class="row between" style="gap:8px;flex-wrap:wrap"><b>📚 장면 참고 <span class="faint" style="font-weight:400">(A는 사진으로, B·C는 설명서로)</span></b>
        <div class="row" style="gap:6px"><label class="btn sm ghost ${sbBusy ? 'disabled' : ''}" style="cursor:pointer" title="같은 기능의 다른 상품 상세페이지·후기 사진">참고 사진 올리기<input type="file" id="sbPhoto" accept="image/*" multiple hidden ${sbBusy ? 'disabled' : ''}></label><button type="button" class="btn sm" id="sbFind" ${sbBusy ? 'disabled' : ''}>${sbView?.web_checked_at ? '다시 찾기' : '자동으로 찾기'}</button></div></div>
      <div class="hint" style="margin-top:6px;line-height:1.6">같은 기능의 다른 상품 실제 사진에서 <b>시연 방법(B)</b>과 <b>배경·빛·구도(C)</b>만 글로 뽑아, 이미지마다 다르게 조합해요. AI에는 <b>이 상품 사진(A)만</b> 넣어요. 다른 상품 사진은 넣지 않아서 상품이 섞이거나 남의 사진을 베끼지 않아요.</div>
      ${sbBusy ? `<div class="hint" style="margin-top:6px">${esc(sbBusy)}</div>` : ''}
      ${ok.length ? `<div style="margin-top:8px;display:flex;flex-direction:column;gap:6px">${ok.map((i) => `<div class="row" style="gap:8px;align-items:flex-start">${thumb(i)}<div style="flex:1;min-width:0;line-height:1.5"><span class="badge">${SB_SRC[i.src] || i.src}</span>${i.same_product ? ' <span class="faint">같은 모델</span>' : ''}
          ${i.demo_ko ? `<div class="hint">🎬 시연: ${esc(i.demo_ko)}</div>` : ''}${i.background_ko ? `<div class="hint">🏠 배경: ${esc(i.background_ko)}</div>` : ''}${i.page ? `<div class="hint" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><a href="${esc(i.page)}" target="_blank" rel="noopener noreferrer">출처${i.title ? `: ${esc(i.title)}` : ' 보기'}</a></div>` : ''}</div>
          <button type="button" class="btn sm ghost" data-sbdel="${esc(i.id)}" title="이 참고 장면 빼기">✕</button></div>`).join('')}</div>`
        : `<div class="hint" style="margin-top:6px">${sbView?.web_checked_at ? '쓸 만한 실제 사용 사진을 아직 찾지 못했어요. 비슷한 상품의 상세페이지·후기 사진을 "참고 사진 올리기"로 올려 주시면 가장 정확해요. 없으면 예전처럼 정해진 배경·구도 목록에서 골라 만들어요.' : 'AI 이미지를 만들기 전에 같은 기능 상품의 실제 사용 사진을 자동으로 찾아요 (상품마다 한 번, 약 4~8원). 직접 고른 사진을 올리면 가장 정확해요.'}</div>`}
      ${bad.length ? `<div class="hint faint" style="margin-top:6px">실제 사용·생활 장면이 아니라서(제품만 찍은 컷·붙인 사진·배너 등) 쓰지 않는 사진 ${bad.length}장 ${bad.map((i) => `<button type="button" class="btn sm ghost" data-sbdel="${esc(i.id)}" title="빼기">✕</button>`).join('')}</div>` : ''}
      ${optics?.composite && st?.evidence ? `<div class="hint" style="margin-top:6px">💡 투사 그리기: 참고 사진 ${st.evidence}장 기준 · 크기 상품 폭의 ${st.size_ratio ? `${Math.round(st.size_ratio * 10) / 10}배` : '기본'} · 빛줄기 ${st.beam ? '옅게 그림' : '안 그림(실제 사진처럼)'}</div>` : ''}
      ${err ? errorBox(err) : ''}</div>`;
    box.querySelectorAll('[data-view]').forEach((f) => { f.onclick = () => openMedia(f.dataset.view, 'image'); });
    box.querySelector('#sbPhoto')?.addEventListener('change', async (ev) => {
      const files = [...ev.target.files].slice(0, 5);
      if (!files.length) return;
      let used = 0; let r = null;
      try {
        for (const [n, f] of files.entries()) {
          sbBusy = `${files.length > 1 ? `${n + 1}/${files.length} ` : ''}사진에서 시연·배경을 글로 뽑는 중이에요… (10~20초)`; drawSb();
          r = await api(`/products/${id}/scene-refs`, { method: 'POST', raw: f, headers: { 'content-type': 'application/octet-stream' } });
          if (r.item?.usable) used++;
        }
        sbView = r?.scene_book || sbView; sbBusy = ''; await refreshAssets(); drawSb();
        toast(used ? `참고 사진 ${used}장에서 장면을 뽑았어요. 다음 이미지부터 써요.` : '올린 사진이 실제 사용·생활 장면이 아니라서 쓰지 않아요 (제품만 찍은 컷·붙인 사진·배너 등).');
      } catch (x) { sbBusy = ''; drawSb(x); }
    });
    box.querySelector('#sbFind')?.addEventListener('click', async () => {
      sbBusy = '같은 기능 상품의 실제 사용 사진을 찾아 시연·배경을 글로 뽑는 중이에요… (30초~1분, 약 4~8원)'; drawSb();
      try { const r = await api.run(`/products/${id}/scene-book`, { force: !!sbView?.web_checked_at }); sbView = r.scene_book; sbBusy = ''; drawSb(); toast(r.added ? `참고 장면 ${r.added}개를 찾았어요.` : '새로 쓸 만한 사진을 찾지 못했어요. 직접 올려 주시면 가장 정확해요.'); } catch (x) { sbBusy = ''; drawSb(x); }
    });
    box.querySelectorAll('[data-sbdel]').forEach((b) => { b.onclick = async () => {
      try { sbView = (await api.del(`/products/${id}/scene-book/${encodeURIComponent(b.dataset.sbdel)}`)).scene_book; await refreshAssets(); drawSb(); } catch (x) { drawSb(x); }
    }; });
  }
  let conceptBusy = false;
  function drawConcept(err) {
    const box = body.querySelector('#conceptBox');
    if (!box) return;
    box.innerHTML = `<div class="concept-card">
      <div class="row between" style="gap:8px;flex-wrap:wrap"><b>🎯 후킹 콘셉트${concept ? ` · ${esc(concept.label)}` : ''}</b>
        <button type="button" class="btn sm" id="conceptBtn" ${conceptBusy ? 'disabled' : ''}>${conceptBusy ? '고르는 중…' : concept ? '다른 콘셉트로' : '콘셉트 정하기'}</button></div>
      ${concept ? `<div class="hint" style="margin-top:6px;line-height:1.6">${concept.reason ? `${esc(concept.reason)}<br>` : ''}🖼 장면: ${esc(concept.scene_ko || '')}${concept.hook_idea ? `<br>✍️ 첫 줄 아이디어: “${esc(concept.hook_idea)}”` : ''}</div>`
    : '<div class="hint" style="margin-top:6px">상품 특징·시즌·트렌드에 맞는 후킹 콘셉트를 골라 이미지와 본문에 함께 써요. 최근에 쓴 콘셉트는 피해서 매번 달라져요.</div>'}
      ${err ? errorBox(err) : ''}</div>`;
    box.querySelector('#conceptBtn').onclick = async () => {
      conceptBusy = true; drawConcept();
      try { concept = (await api.post(`/products/${id}/creative`, { change: !!concept })).creative; conceptBusy = false; drawConcept(); toast(`콘셉트: ${concept.label}`); } catch (x) { conceptBusy = false; drawConcept(x); }
    };
  }

  async function refreshAssets() { await loadPreviewMedia(env); env.drawPreview(); drawPrep(); drawTasks(); }

  const ICON = { done: ['ok', '✓'], running: ['run', '…'], error: ['bad', '!'], idle: ['', '·'] };
  function drawPrep() {
    const list = body.querySelector('#prepList');
    if (!list) return;
    const a = analysis?.analysis;
    const imgs = env.assets.filter((x) => x.kind === 'original_image' && !x.deleted_at);
    const imgState = imgs.length ? 'done' : prep.img === 'running' ? 'running' : prep.img === 'error' ? 'error' : 'idle';
    const infoState = info ? 'done' : prep.info;
    const anState = a ? 'done' : prep.an;
    const row = (st, title, desc) => `<li><span class="ic ${ICON[st][0]}">${ICON[st][1]}</span><div style="min-width:0"><b>${title}</b><div class="hint" style="overflow:hidden;text-overflow:ellipsis">${desc}</div></div></li>`;
    list.innerHTML = [
      row(imgState, '쿠팡 원문 이미지', imgs.length ? `${imgs.length}장 확보` : imgState === 'running' ? '가져오는 중…' : '없음 · 자세히 보기에서 다시 가져오거나 직접 추가하세요'),
      row(infoState, '상품 정보 수집', info ? esc([info.summary, ...(info.benefits || []).slice(0, 2)].filter(Boolean).join(' · ')) : infoState === 'running' ? '웹에서 특징·장점을 찾는 중…' : infoState === 'error' ? `실패 · ${esc(prep.infoErr?.message || '')} (자세히 보기에서 다시 시도)` : '대기 중 (Gemini 연결 필요)'),
      row(anState, '촬영 분석', a ? `AI 생성 위험도 ${riskBadge(a.generation_risk_level)} · ${esc([...a.verified_features].slice(0, 3).join(', ') || '특징 확인됨')}` : anState === 'running' ? '이미지를 분석하는 중…' : anState === 'error' ? `실패 · ${esc(prep.anErr?.message || '')} (자세히 보기에서 다시 시도)` : '원문 이미지가 있으면 자동으로 분석해요'),
    ].join('');
    const allDone = imgState === 'done' && infoState === 'done' && anState === 'done';
    const anyRun = [imgState, infoState, anState].includes('running');
    const anyErr = [imgState, infoState, anState].includes('error');
    body.querySelector('#prepBadge').innerHTML = allDone ? '<span class="badge ok">준비 완료</span>' : anyRun ? '<span class="badge">진행 중</span>' : anyErr ? '<span class="badge warn">확인 필요</span>' : '<span class="badge">대기</span>';
  }
  function drawTasks() {
    const mk = body.querySelector('#makeBadge');
    const pk = body.querySelector('#pickBadge');
    const noAi = !o.ai_image;
    if (mk) mk.innerHTML = jobRunning() ? '<span class="badge">생성 중</span>' : job?.terminal && job.job_status !== 'cancelled' ? '<span class="badge ok">완료</span>' : noAi ? '<span class="badge ok">원문 이미지로 진행</span>' : '<span class="badge warn">해야 할 일</span>';
    if (pk) pk.innerHTML = includedCount() ? `<span class="badge ok">${includedCount()}개 선택됨</span>` : '<span class="badge warn">해야 할 일</span>';
  }

  let info = p().attributes?.product_info || null;
  function drawInfo(err) {
    const box = body.querySelector('#infoCard');
    if (!box) return;
    box.innerHTML = `<div class="card-head"><div><h2>상품 정보 수집</h2><div class="hint">쿠팡 API는 링크 생성에만 쓰고, 특징·장점은 공개 웹 정보(출처 표시)나 상세페이지 캡처에서 가져와요.</div></div>
        <button class="btn ${info ? 'sm' : 'primary'}" id="infoWeb" data-busy="검색 중…">${icon('refresh')}${info ? '웹에서 다시 수집' : '웹에서 자동 수집'}</button></div>
      ${err ? errorBox(err) : ''}
      ${info ? `<div class="stack" style="gap:8px">
          ${info.summary ? `<div><b>${esc(info.summary)}</b></div>` : ''}
          <div class="grid grid-2"><div><h3>특징</h3><div class="chips" style="margin-top:6px">${info.features.map((f) => `<span class="badge ok">${esc(f)}</span>`).join('') || '<span class="faint">없음</span>'}</div></div>
            <div><h3>장점</h3><div class="chips" style="margin-top:6px">${info.benefits.map((f) => `<span class="badge brand">${esc(f)}</span>`).join('') || '<span class="faint">없음</span>'}</div></div></div>
          ${info.specs.length ? `<details><summary>사양 ${info.specs.length}개</summary><table class="table"><tbody>${info.specs.map((s) => `<tr><td>${esc(s.name)}</td><td>${esc(s.value)}</td></tr>`).join('')}</tbody></table></details>` : ''}
          ${info.cautions.length ? `<div class="hint">주의: ${info.cautions.map(esc).join(' · ')}</div>` : ''}
          <div class="hint">${info.method === 'web_search' ? '웹 검색' : info.method === 'detail_capture' ? '상세페이지 캡처·텍스트' : '직접 입력'} · 신뢰도 ${Math.round((info.confidence || 0) * 100)}% · ${ago(info.collected_at)}
            ${info.sources?.filter((s) => s.uri).length ? `<div style="margin-top:4px">출처: ${info.sources.filter((s) => s.uri).map((s) => `<a href="${esc(s.uri)}" target="_blank" rel="noopener">${esc(s.title)}</a>`).join(' · ')}</div>` : (info.method === 'web_search' ? '<div style="color:var(--warn)">출처를 찾지 못해 신뢰도를 낮췄어요. 상세페이지 캡처로 보완하세요.</div>' : '')}</div>
        </div>` : '<p class="hint" style="margin:0">아직 수집한 정보가 없어요.</p>'}
      <details style="margin-top:10px"><summary>상세페이지 캡처·텍스트로 분석 (정확도 높음)</summary>
        <div class="stack" style="margin-top:10px">
          <p class="hint" style="margin:0">쿠팡 상품 페이지의 상세 설명을 캡처(이미지)하거나 텍스트를 복사해 넣으세요. 캡처는 분석에만 쓰고 게시물에는 올라가지 않아요.</p>
          <input type="file" class="input" id="capFiles" multiple accept="image/jpeg,image/png,image/webp">
          <textarea class="input" id="capText" placeholder="상세페이지 텍스트 붙여넣기 (선택)" style="min-height:90px"></textarea>
          <button class="btn" id="capBtn" data-busy="분석 중…">캡처·텍스트 분석</button></div></details>`;
    box.querySelector('#infoWeb').onclick = (e) => busy(e.currentTarget, async () => {
      try { info = (await api.run(`/products/${id}/info/web`)).info; drawInfo(); drawPrep(); toast('상품 정보를 수집했어요. 촬영 분석도 다시 하면 반영돼요.'); } catch (x) { prep.info = 'error'; prep.infoErr = x; drawInfo(x); drawPrep(); }
    });
    box.querySelector('#capBtn').onclick = (e) => busy(e.currentTarget, async () => {
      const files = [...box.querySelector('#capFiles').files].slice(0, 6);
      const images = await Promise.all(files.map((f) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(f); })));
      try { info = (await api.post(`/products/${id}/info/capture`, { text: box.querySelector('#capText').value, images })).info; drawInfo(); toast('상세페이지 내용을 분석했어요.'); } catch (x) { drawInfo(x); }
    });
  }

  function drawPlan() {
    const box = body.querySelector('#planBox');
    if (!box) return;
    const noAi = !o.ai_image;
    const busyJob = job && !job.terminal;
    // 생성 중이면 견적 상태와 관계없이 '생성 취소' 버튼을 항상 보여준다
    const runningRow = busyJob ? `<div class="job-cancel-row"><button class="btn" disabled><span class="spin"></span>AI 이미지 생성 중…</button>
        <button class="btn danger" id="runCancel" data-busy="취소 중…" ${job.cancel_requested ? 'disabled' : ''}>${job.cancel_requested ? '취소 중…' : '■ 생성 취소'}</button></div>` : '';
    const bindCancel = () => box.querySelector('#runCancel')?.addEventListener('click', (ev) => cancelJob(ev.currentTarget));
    const simple = (html) => { box.innerHTML = `${busyJob ? `<div style="margin-bottom:10px">${runningRow}</div>` : ''}${html}`; bindCancel(); };
    if (noAi) { simple('<div class="alert info">AI 이미지 없이 원문 이미지로 진행해요. 비용이 들지 않아요.</div>'); abInfo.textContent = 'AI 제작 없음'; return; }
    if (planErr && busyJob) { simple(''); return; } // 생성 중에는 새 견적 오류(예산 예약 등)를 보여주지 않음
    if (planErr) { simple(errorBox(planErr)); return; }
    if (!plan) { simple('<div class="skeleton"></div>'); return; }
    const e = plan.estimate;
    const pct = Math.min(100, Math.round((e.total_krw / e.cap_krw) * 100));
    // 이 스레드에서 이미 쓴 금액 때문에 막혔으면 이 상품 한도만 올릴 수 있게 (제작 1건 상한 때문이면 운영자 설정)
    const ci = plan.cap_info;
    const capBlocked = !busyJob && ci && plan.blockers.some((b) => b.code === 'BUDGET_EXCEEDED');
    const canRaise = capBlocked && ci.limited_by === 'thread' && e.total_krw <= ci.video_cap_krw;
    const suggest = canRaise ? Math.min(ci.video_cap_krw, Math.max(e.total_krw, Math.ceil(e.total_krw / 50) * 50)) : 0;
    const raiseBox = canRaise ? `<div class="alert info" style="margin-top:8px"><b>이 스레드 한도 올리기</b>
        <div class="hint">이 상품(스레드)에 이미 ${won(ci.spent_krw)}을 써서, 한도 ${won(ci.thread_cap_krw)}에서 글 작성 몫 ${won(ci.text_reserve_krw)}을 빼면 이번 제작에 ${won(ci.room_krw)}까지 쓸 수 있어요. 이 상품의 한도만 올리고 다른 상품은 그대로예요.</div>
        <div class="row" style="gap:6px;margin-top:8px;align-items:center;flex-wrap:wrap"><span>이번 제작 최대</span><input class="input" id="capTarget" type="number" inputmode="numeric" min="${e.total_krw}" max="${ci.video_cap_krw}" value="${suggest}" style="width:96px"><span>원으로</span>
          <button class="btn sm primary" id="capGo" data-busy="올리는 중…">한도 올리기</button></div></div>`
      : capBlocked && ci.limited_by === 'video_cap' ? `<div class="hint" style="margin-top:6px">제작 1건 최대 ${won(ci.video_cap_krw)}은 운영자 설정 → 예산 정책에서 바꿀 수 있어요.</div>` : '';
    abInfo.innerHTML = `예상 <b class="num">${won(e.total_krw)}</b> / 최대 ${won(e.cap_krw)}`;
    box.innerHTML = `
      ${plan.finals.map((f) => `<div style="margin-bottom:8px"><div class="row between" style="font-size:13px;margin-bottom:4px"><b>${esc(f.label)}</b><span class="faint">${f.target_seconds}초 · 3:4</span></div>
        <div class="timeline">${f.scenes.map((s) => `<div class="${s.type === 'real_video' ? 'tl-real' : s.type === 'ai_video' ? 'tl-ai' : 'tl-motion'}" style="flex:${s.duration}">${s.type === 'real_video' ? '실제' : s.type === 'ai_video' ? 'AI' : '모션'} ${s.duration}초</div>`).join('')}</div></div>`).join('')}
      <div class="row between" style="align-items:end;gap:14px">
        <div style="flex:1;min-width:200px"><div class="hint">예상 제작비 (세금·예비비·검수 포함)${plan.ai_video ? ` · AI 영상 ${esc(plan.ai_video.resolution)}` : ''}${plan.ai_images.length ? ` · AI 이미지 ${plan.ai_images.length}장` : ''}</div>
          <div class="cost-big">${won(e.total_krw)}</div><div class="meter ${pct > 100 ? 'bad' : pct > 85 ? 'warn' : ''}"><i style="width:${pct}%"></i></div>
          <div class="row between hint"><span>0원</span><span>최대 ${won(e.cap_krw)}</span></div></div>
        ${busyJob ? runningRow
          : `<button class="btn primary" id="runBtn" data-busy="제출 중…" ${plan.blockers.length ? 'disabled' : ''}>${icon('spark')}AI 이미지 생성</button>`}
      </div>
      <details style="margin-top:8px"><summary>비용 상세 (환율 ${n(e.exchange_rate)}원/USD)</summary><table class="table"><tbody>${e.items.map((i) => `<tr><td>${esc(i.label)}</td><td class="num" style="text-align:right">${won(i.krw)}</td></tr>`).join('')}<tr><td>세금·수수료</td><td class="num" style="text-align:right">${won(e.fees_krw)}</td></tr><tr><td>가격 변동 예비비</td><td class="num" style="text-align:right">${won(e.contingency_krw)}</td></tr>${e.already_spent_krw ? `<tr><td>원문 분석</td><td class="num" style="text-align:right">${won(e.already_spent_krw)}</td></tr>` : ''}</tbody></table></details>
      ${plan.warnings.map((w) => `<div class="alert warn" style="margin-top:8px">${esc(w.message)}</div>`).join('')}
      ${raiseBox}
      ${(busyJob ? [] : plan.blockers).map((b) => `<div class="alert bad" style="margin-top:8px"><b>${esc(b.message)}</b>${(b.alternatives || []).map((alt) => (typeof alt === 'string' ? `<div>• ${esc(alt)}</div>` : `<button class="btn sm" style="margin:4px 4px 0 0" data-alt='${esc(JSON.stringify(alt.patch))}' ${alt.feasible ? '' : 'disabled'}>${esc(alt.label)} · ${won(alt.total_krw)}</button>`)).join('')}</div>`).join('')}
      <div id="runOut"></div>`;
    box.querySelectorAll('[data-alt]').forEach((b) => { b.onclick = () => { Object.assign(o, JSON.parse(b.dataset.alt)); draw(); refreshPlan(); }; });
    const capGo = box.querySelector('#capGo');
    if (capGo) capGo.onclick = (ev) => busy(ev.currentTarget, async () => {
      try {
        const r = await api.post(`/products/${id}/cap`, { room_krw: Number(box.querySelector('#capTarget').value), options: o });
        toast(r.cap.added ? `이 스레드 한도를 ${won(r.cap.thread_cap_krw)}으로 올렸어요 (+${won(r.cap.added)}).` : '이미 그 금액까지 쓸 수 있어요.');
        refreshPlan();
      } catch (x) { box.querySelector('#runOut').innerHTML = errorBox(x); }
    });
    bindCancel();
    const run = box.querySelector('#runBtn');
    if (run) run.onclick = (ev) => busy(ev.currentTarget, async () => {
      try {
        const r = await api.post('/media/jobs', { product_id: id, options: o });
        if (!r.job) { toast(r.message); return; }
        job = r.job; drawJob(); drawPlan(); startPoll();
        window.dispatchEvent(new Event('ta:jobs'));
        body.querySelector('#jobPanel').scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch (x) { box.querySelector('#runOut').innerHTML = errorBox(x); }
    });
  }

  /** 진행 중인 AI 제작 취소: 이미 완성된 이미지는 남기고, 진행 중인 것은 중단 */
  async function cancelJob(btn) {
    if (!job || job.terminal || job.cancel_requested) return;
    const ok = await confirmBox('AI 이미지 생성을 취소할까요? 이미 완성된 이미지는 남고, 만들고 있는 이미지는 중단돼요. AI 서버에 이미 보낸 이미지는 비용이 청구될 수 있어요.', { ok: '생성 취소', cancel: '계속 생성', danger: true });
    if (!ok) return;
    await busy(btn, async () => {
      try {
        job = (await api.post(`/media/jobs/${job.id}/cancel`)).job;
        window.dispatchEvent(new Event('ta:jobs'));
        if (job.terminal) { await onJobEnd(); toast('AI 이미지 생성을 취소했어요.'); } else { drawJob(); drawPlan(); startPoll(); toast('취소를 요청했어요. 진행 중인 처리가 끝나는 대로 멈춰요.'); }
      } catch (x) { toast(x.message, 'bad'); }
    });
  }
  async function onJobEnd() {
    clearInterval(poll); poll = null; clearInterval(etaTimer); etaTimer = null; etaEnd = null;
    drawJob();
    await refreshAssets(); drawPick(); drawPlan();
    // 위쪽 "이 스레드 비용"도 새로 (예전에는 화면을 처음 열 때 값에 머물러 0원으로 보였음)
    try { await env.reload(); env.drawHead(); } catch { /* 비용 표시만 못 바꿈 */ }
  }

  function drawJob() {
    const panel = body.querySelector('#jobPanel');
    if (!panel || !job) { if (panel) { panel.innerHTML = ''; delete panel.dataset.job; } return; }
    panel.dataset.job = job.terminal ? '' : String(job.id);
    const sc = job.scenes.filter((s) => ['ai_image', 'ai_video'].includes(s.scene_type));
    const finals = Object.values(job.outcomes.finals || {});
    const canRetry = job.terminal && sc.some((s) => s.scene_status === 'failed' && s.submit_state !== 'unknown');
    panel.innerHTML = `<div class="card" style="border-color:var(--brand)">
      <div class="card-head"><div><h2>AI 제작 #${job.id}</h2><div class="hint">${dt(job.created_at)} · 다른 화면이나 다른 상품으로 가도 서버에서 계속 진행되고, 작업 목록에서 이어 볼 수 있어요.</div></div>
        <div class="row" style="gap:6px">${job.cancel_requested && !job.terminal ? '<span class="badge warn">취소 중…</span>' : statusBadge(job.job_status, job.status_label)}${!job.terminal && !job.cancel_requested ? '<button class="btn sm danger" id="cancelJob" data-busy="취소 중…">■ 생성 취소</button>' : ''}</div></div>
      ${!job.terminal && job.progress ? `<div class="job-progress"><div class="row between" style="align-items:baseline"><b class="num" style="font-size:22px">${job.progress.percent}%</b><span class="hint">${esc(job.progress.stage)} · <b id="etaLive" class="num" style="color:var(--text)"></b></span></div>
        <div class="meter"><i style="width:${job.progress.percent}%;transition:width .6s ease"></i></div></div>` : ''}
      ${job.error_message ? errorBox({ message: job.error_message, code: job.error_code, hint: job.error_code === 'PROVIDER_PAYMENT_REQUIRED' || /balance|잔액/i.test(job.error_message) ? '공급자 대시보드에서 크레딧을 충전한 뒤 “실패한 것만 다시 생성”을 누르세요. 실패한 요청은 과금되지 않았어요. (fal.ai: fal.ai/dashboard/billing)' : undefined }) : ''}
      <ul class="steps-list">${sc.map((s) => `<li><span class="ic ${s.scene_status === 'done' ? 'ok' : s.scene_status === 'failed' ? 'bad' : s.scene_status === 'running' ? 'run' : ''}">${s.scene_status === 'done' ? '✓' : s.scene_status === 'failed' ? '!' : '…'}</span>
        <div><b>${s.scene_type === 'ai_image' ? 'AI 실사 이미지' : 'AI 영상'}</b>${s.scene_status === 'running' ? ` <span class="hint">${esc(({ IN_QUEUE: `fal.ai 대기열에서 순서 기다리는 중${s.extra.queue_position != null ? ` (${s.extra.queue_position}번째)` : ''}`, IN_PROGRESS: '생성 중', COMPLETED: '마무리 중' })[s.extra.provider_status] || s.extra.provider_status || '생성 중')}</span>` : ''}${s.validation_status && s.validation_status !== 'unchecked' ? ` <span class="hint">· 검수 ${esc(s.validation_status)}</span>` : ''}${s.actual_cost ? ` <span class="hint">· ${won(s.actual_cost)}</span>` : ''}${s.error_message ? `<div class="hint" style="color:var(--bad)">${esc(s.error_message)}</div>` : ''}</div></li>`).join('')}
        ${finals.map((f) => `<li><span class="ic ${f.review === 'PASS' ? 'ok' : f.status === 'failed' || f.review === 'FAIL' ? 'bad' : 'run'}">${f.review === 'PASS' ? '✓' : f.status === 'failed' || f.review === 'FAIL' ? '!' : '…'}</span><div><b>${esc(f.label || '최종 영상')}</b> <span class="hint">${f.duration ? `${f.duration.toFixed(1)}초` : ''}${f.score != null ? ` · ${f.score}점` : ''}</span>${f.error ? `<div class="hint" style="color:var(--bad)">${esc(f.error)}</div>` : ''}${watermarkNote(f.watermark)}</div></li>`).join('')}
        ${job.outcomes.fallback ? (job.outcomes.fallback.asset_id
    ? `<li><span class="ic ok">✓</span><div><b>사진 움직임 영상 (대신 만듦)</b> <span class="hint">${job.outcomes.fallback.seconds}초 · 이미지 ${job.outcomes.fallback.sources.length}장 · 무료</span><div class="hint">AI 영상이 불합격이라 합격한 이미지로만 만든 영상을 게시에 넣어 뒀어요. 새로 그린 장면이 없어 숫자·모양이 틀어지지 않아요. 아래 소재 목록에서 확인하세요.</div></div></li>`
    : `<li><span class="ic bad">!</span><div><b>사진 움직임 영상</b><div class="hint" style="color:var(--bad)">${esc(job.outcomes.fallback.error)}</div></div></li>`) : ''}</ul>
      <div class="row between" style="margin-top:10px"><span class="hint">사용 ${won(job.totals.spent)}${job.totals.reserved ? ` · 예약 ${won(job.totals.reserved)}` : ''}${job.totals.pending ? ` · 정산 대기 ${won(job.totals.pending)}` : ''} / 최대 ${won(job.budget_cap_krw)}</span>
        <div class="row">${canRetry ? '<button class="btn sm" id="retryJob" data-busy="요청 중…">실패한 것만 다시 생성</button>' : ''}</div></div><div id="jobOut"></div></div>`;
    drawTasks();
    liveEta(panel);
    panel.querySelector('#cancelJob')?.addEventListener('click', (e) => cancelJob(e.currentTarget));
    panel.querySelector('#retryJob')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { try { job = (await api.post(`/media/jobs/${job.id}/retry`, {})).job; drawJob(); drawPlan(); startPoll(); window.dispatchEvent(new Event('ta:jobs')); } catch (x) { panel.querySelector('#jobOut').innerHTML = errorBox(x); } }));
  }

  function drawPick() {
    const box = body.querySelector('#pick');
    if (!box) return;
    const list = env.assets.filter((a) => a.kind !== 'ai_video' && a.kind !== 'original_video' && a.kind !== 'scene_ref' && !a.clip_start);
    const included = list.filter((a) => a.include_in_post);
    drawTasks();
    const photoOk = list.some((a) => a.asset_type === 'image' && ((a.kind === 'ai_image' && ['pass', 'approved'].includes(a.validation_status)) || (a.kind === 'original_image' && a.usable && a.rights_status !== 'reference_only' && a.source_type !== 'usage_ref')));
    const photoBar = photoOk ? `<div class="row between" style="gap:8px;flex-wrap:wrap;margin-bottom:10px"><span class="hint" style="flex:1 1 220px;min-width:0;white-space:normal">🎞 <b>사진 움직임 영상</b>: 합격한 이미지만 이어 붙이고 확대·이동만 줘요. 새로 그리는 장면이 없어 숫자·모양·손이 틀어지지 않고, 무료로 몇 초면 만들어져요.</span><button class="btn sm" id="photoVid" data-busy="만드는 중…">🎞 사진으로 영상 만들기 (무료)</button></div><div id="photoOut"></div>` : '';
    box.innerHTML = list.length ? `${photoBar}<div class="media-grid">${list.map((a) => {
      const order = included.indexOf(a) + 1 + (included.includes(a) ? env.assets.filter((v) => v.include_in_post && v.asset_type === 'video').length : 0); // 영상이 맨 앞
      const needsApprove = a.ai_generated && !['pass', 'approved', 'fail'].includes(a.validation_status);
      return `<div class="media ${a.include_in_post ? 'picked' : 'excluded'}">
        <div class="frame" data-view="${a.id}" data-type="${a.asset_type}">${a.thumb_url ? `<img src="${a.thumb_url}" alt="" loading="lazy">` : ''}${a.asset_type === 'video' ? '<div class="play"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg></div>' : ''}${order ? `<span class="order">${order}</span>` : ''}${a.ai_generated ? '<span class="tag badge brand">AI</span>' : ''}</div>
        <div class="meta"><div class="row"><span class="badge">${a.generation_model === 'photo-motion' ? '사진 움직임 영상' : a.kind === 'final_video' && a.ai_generated ? 'AI 시연 영상' : KIND[a.kind] || a.kind}</span>${a.validation_status !== 'unchecked' ? statusBadge(a.validation_status, ({ pass: '검수 통과', review: '확인 필요', fail: '불합격', approved: '승인', error: '검수 오류' })[a.validation_status]) : ''}</div>
          ${a.asset_type === 'video' ? `<button type="button" class="btn sm" data-thumb="${a.id}" title="영상의 원하는 장면을 첫 화면(커버)으로 지정">🖼 첫 썸네일${a.thumb_sec != null ? ` · ${Number(a.thumb_sec).toFixed(1)}초` : ''}</button>` : ''}
          ${a.quality_score != null ? `<span class="faint">품질 ${a.quality_score}점${a.cost_krw ? ` · ${won(a.cost_krw)}` : ''}</span>` : ''}
          ${needsApprove ? `<button class="btn sm" data-approve="${a.id}">확인 후 사용 승인</button>` : ''}
          ${a.kind === 'ai_image' ? `<button class="btn sm" data-regen="${a.id}" title="마음에 들지 않으면 다시 만들기">↻ 다시 만들기</button>` : ''}
          ${a.kind === 'ai_image' && ['pass', 'approved'].includes(a.validation_status) ? `<button class="btn sm" data-vid="${a.id}" title="이 이미지로 상품 특징이 보이는 3~6초 시연 영상 만들기 (비용 먼저 보여드려요)">🎬 시연 영상</button>` : ''}
          ${a.rights_status === 'reference_only' ? '<span class="hint">AI 생성 참고용 (게시 안 함)</span>' : ''}
          ${a.review?.failure_reasons?.length ? `<details><summary>검수 사유</summary><div class="hint">${a.review.failure_reasons.map(esc).join('<br>')}</div></details>` : ''}</div>
        <div class="acts">${order ? `<button data-move="-1" data-id="${a.id}" ${order === 1 ? 'disabled' : ''}>←</button><button data-move="1" data-id="${a.id}" ${order === included.length ? 'disabled' : ''}>→</button>` : ''}
          <button data-include="${a.id}" data-on="${a.include_in_post ? 1 : 0}" ${(a.validation_status === 'fail' && !a.include_in_post) || a.rights_status === 'reference_only' ? 'disabled' : ''}>${a.include_in_post ? '✓ 선택됨' : '선택'}</button><button data-del="${a.id}">삭제</button></div></div>`;
    }).join('')}</div>` : empty('아직 이미지가 없어요.');
    box.querySelectorAll('[data-view]').forEach((f) => { f.onclick = () => openMedia(f.dataset.view, f.dataset.type); });
    box.querySelectorAll('[data-include]').forEach((b) => { b.onclick = async () => { await api.patch(`/assets/${b.dataset.include}`, { include_in_post: b.dataset.on !== '1' }); await refreshAssets(); drawPick(); }; });
    box.querySelectorAll('[data-regen]').forEach((b) => { b.onclick = () => regen(Number(b.dataset.regen)); });
    box.querySelectorAll('[data-vid]').forEach((b) => { b.onclick = () => videoModal(Number(b.dataset.vid)); });
    box.querySelectorAll('[data-thumb]').forEach((b) => { b.onclick = () => openThumbPicker(env.assets.find((x) => String(x.id) === b.dataset.thumb), async () => { await refreshAssets(); drawPick(); }); });
    const to = body.querySelector('#thumbOpt');
    if (to) {
      const hasVid = list.some((a) => a.asset_type === 'video');
      to.innerHTML = hasVid ? `<label class="row hint" style="cursor:pointer;align-items:flex-start"><input type="checkbox" id="thumbLead" ${thumbLead ? 'checked' : ''}> <span><b>스레드·페이스북도 첫 썸네일 맞추기</b> — 켜면 지정한 시점의 정지 장면을 발행용 영상 맨 앞에 아주 짧게(약 0.12초) 붙여 첫 화면을 맞춰요(인스타그램 릴스는 thumb_offset 으로 처리). 끄면 스레드·페이스북은 영상 첫 장면이 그대로 보여요.</span></label>` : '';
      const tl = to.querySelector('#thumbLead');
      if (tl) tl.onchange = async () => { thumbLead = tl.checked; try { await api.patch(`/products/${id}`, { options: { thumb_lead: thumbLead } }); } catch (x) { toast(x.message, 'bad'); } };
    }
    box.querySelector('#photoVid')?.addEventListener('click', (e) => busy(e.currentTarget, () => makePhotoVideo(null, box.querySelector('#photoOut'))));
    box.querySelectorAll('[data-approve]').forEach((b) => { b.onclick = async () => { try { await api.patch(`/assets/${b.dataset.approve}`, { approve: true }); await refreshAssets(); drawPick(); } catch (x) { toast(x.message, 'bad'); } }; });
    box.querySelectorAll('[data-del]').forEach((b) => { b.onclick = async () => { if (await confirmBox('삭제할까요?', { ok: '삭제', danger: true })) { await api.del(`/assets/${b.dataset.del}`); await refreshAssets(); draw(); } }; });
    box.querySelectorAll('[data-move]').forEach((b) => {
      b.onclick = async () => {
        const ids = included.map((a) => a.id); const i = ids.indexOf(Number(b.dataset.id)); const j = i + Number(b.dataset.move);
        [ids[i], ids[j]] = [ids[j], ids[i]];
        await api.post(`/products/${id}/assets/reorder`, { ids: [...ids, ...env.assets.filter((a) => !a.include_in_post).map((a) => a.id)] });
        await refreshAssets(); drawPick();
      };
    });
  }

  // AI 이미지 다시 만들기: 원하는 방향(선택) → 없으면 검수 지적·이전 장면을 바탕으로 더 나은 콘셉트로 자동 개선
  function regen(assetId) {
    const a = env.assets.find((x) => x.id === assetId);
    const m = modal(`<h2 style="margin:0 0 4px">이 이미지 다시 만들기</h2>
      <div class="row" style="gap:12px;align-items:flex-start;margin:8px 0 12px">${a?.thumb_url ? `<img src="${a.thumb_url}" alt="" style="width:84px;height:112px;object-fit:cover;border-radius:10px;flex:none">` : ''}
        <p class="hint" style="margin:0">원하는 방향을 적으면 그대로 반영하고, 비워 두면 검수에서 지적된 점(비율·모양·어색함)을 고치고 더 실제 사용기 같은 콘셉트로 자동으로 다시 만들어요. 상품 모양은 원문 그대로 유지해요. 새 이미지는 같은 순서 자리에 들어가고, 이전 이미지는 보관돼요.</p></div>
      <div class="field"><label>원하는 방향 (선택)</label><textarea class="input" id="rgText" rows="3" maxlength="300" placeholder="예: 로프를 바닥에 길게 펼치고 양 끝을 잡고 흔드는 장면, 땀 흘리는 20대 남성, 헬스장 말고 거실"></textarea></div>
      <p class="hint" style="margin:0">사용 방법(잡는 법·나오는 위치)이 틀리게 나온다면, 위 "🔧 실제 작동 방식"에서 <b>상세페이지의 사용 장면 사진</b>을 올리면 가장 정확해져요.<br>비용은 이 스레드 한도(화면 위 "이 스레드 비용") 안에서만 써요. 남은 금액이 부족하면 가성비 모델로 만들고, 그것도 안 되면 알려 드려요.</p>
      <div id="rgOut"></div>
      <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>취소</button><button class="btn primary" id="rgGo" data-busy="콘셉트 다듬는 중…">↻ 다시 만들기</button></div>`);
    m.el.querySelector('#rgGo').onclick = (e) => busy(e.currentTarget, async () => {
      try {
        const r = await api.run(`/media/assets/${assetId}/regenerate`, { instruction: m.el.querySelector('#rgText').value });
        m.close();
        job = r.job; drawJob(); drawPlan(); startPoll();
        window.dispatchEvent(new Event('ta:jobs'));
        toast(`다시 만드는 중 · ${r.summary || ''}`);
      } catch (x) { m.el.querySelector('#rgOut').innerHTML = errorBox(x); }
    });
  }

  // 사진 움직임 영상: 합격한 이미지(게시에 넣은 순서, first 가 있으면 그 이미지부터)로만 만든 영상. 비용 0원, 바로 게시에 들어감
  async function makePhotoVideo(first, outEl) {
    try {
      const r = await api.run(`/products/${id}/photo-video`, first ? { first } : {});
      await refreshAssets(); drawPick();
      toast(`사진 움직임 영상을 만들었어요 (${r.seconds}초 · 이미지 ${r.sources.length}장 · 무료). 게시에 넣어 뒀어요.`);
      return r;
    } catch (x) { if (outEl) outEl.innerHTML = errorBox(x); else toast(x.message, 'bad'); return null; }
  }

  // 고른 AI 이미지 → 3~6초 시연 영상: 방식(변화 과정 / 장면 움직이기)·길이·장면 문구를 고르고, 만들기 전에 예상 비용·남은 금액을 먼저 보여줌
  async function videoModal(assetId) {
    const a = env.assets.find((x) => x.id === assetId);
    const m = modal(`<h2 style="margin:0 0 4px">이 이미지로 쇼츠 영상 만들기</h2><div id="vdBody"><p class="hint">이 이미지에 맞는 동작을 정하고 예상 비용을 계산하는 중… (처음 한 번은 10초쯤 걸려요)</p></div>`);
    const st = { mode: null, seconds: null, model_id: null, start_ko: null, motion_ko: null, wmOpen: false };
    const load = async () => {
      const q = new URLSearchParams(Object.entries({ mode: st.mode, seconds: st.seconds, model_id: st.model_id }).filter(([, v]) => v != null));
      return api.get(`/media/assets/${assetId}/video${q.toString() ? `?${q}` : ''}`);
    };
    let info;
    try { info = await load(); } catch (x) { m.el.querySelector('#vdBody').innerHTML = `${errorBox(x)}<div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>닫기</button></div>`; return; }
    if (st.start_ko == null) st.start_ko = info.start_ko || '';
    if (st.motion_ko == null) st.motion_ko = info.motion_ko || '';
    const paint = () => {
      const cost = info.estimated_krw != null ? `약 ${won(info.estimated_krw)}` : '-';
      const demo = info.mode === 'demo';
      const shorts = info.mode === 'shorts';
      const modeList = ['motion', 'shorts', 'demo'].filter((k) => info.modes[k]);
      const MODE_HINT = {
        motion: '이 이미지에서 시작해 실제 동작 하나만 보여줘요. 길이는 5초로 고정이에요. 예) 들린 커튼 모서리를 창틀에 눌러 붙이자 새던 빛이 사라짐',
        shorts: '쇼츠 광고처럼 사람이 상품을 막 쓰려는 첫 장면을 새로 만들고, 그 장면에서 동작 하나로 이어가요. 예) 뒤돌아 선 사람이 커튼을 창에 대고 눌러 붙임',
        demo: '변화 전 시작 장면을 먼저 만들고, 이 이미지로 끝나는 영상이에요. 예) 납작한 그림 → 드라이기 바람 → 폭신하게 부풀어 오름',
      };
      m.el.querySelector('#vdBody').innerHTML = `
        <div class="row" style="gap:12px;align-items:flex-start;margin:8px 0 12px">${a?.thumb_url ? `<img src="${a.thumb_url}" alt="" style="width:84px;height:112px;object-fit:cover;border-radius:10px;flex:none">` : ''}
          <div class="stack" style="gap:6px;min-width:0">
            ${info.recommended === true ? '<span class="badge ok">AI 추천: 움직임이 있어야 매력이 보여요</span>' : info.recommended === false ? '<span class="badge">AI 의견: 사진만으로도 충분해요</span>' : ''}
            ${info.reason ? `<div class="hint">${esc(info.reason)}</div>` : ''}
            <dl class="kv"><dt>예상 비용</dt><dd><b>${cost}</b></dd><dt>${info.scope === 'clip' ? '시연 영상 1개 상한' : '이 스레드 남은 금액'}</dt><dd>${won(info.room_krw)}</dd>${info.label ? `<dt>영상</dt><dd>${esc(info.label)}${info.seconds ? ` · ${info.seconds}초` : ''}</dd>` : ''}${(demo || shorts) && info.start_model ? `<dt>${shorts ? '첫 장면' : '시작 장면'}</dt><dd>${esc(info.start_model.label)}</dd>` : ''}</dl></div></div>
        <div class="alert info" style="margin-bottom:10px"><b>🎞 오류 없는 영상이 필요하면: 사진 움직임 영상 (무료)</b>
          <div class="hint">이 이미지부터 합격한 이미지들을 이어 붙이고 확대·이동만 줘요. AI가 새로 그리는 장면이 없어서 숫자가 바뀌거나 모양·손이 틀어질 일이 없고, 몇 초면 끝나요. 아래 AI 시연 영상이 불합격해도 이 영상이 자동으로 만들어져요.</div>
          <div class="row" style="justify-content:flex-end;margin-top:6px"><button class="btn sm" id="vdPhoto" data-busy="만드는 중…">🎞 사진 움직임 영상 바로 만들기</button></div><div id="vdPhotoOut"></div></div>
        ${info.last_failure ? `<div class="alert warn" style="margin-bottom:10px"><b>이 이미지로 만든 지난 영상은 불합격했어요.</b> ${esc(info.last_failure.reasons_ko.join(' · '))}<div class="hint">이번에는 이 점을 피하도록 지시해요.</div></div>` : ''}
        ${modeList.length > 1 ? `<div class="field" style="margin-bottom:10px"><label>영상 방식</label><div class="row" style="gap:6px;flex-wrap:wrap">
          ${modeList.map((k) => `<button class="btn sm ${info.mode === k ? 'primary' : ''}" data-mode="${k}">${esc(info.mode_labels?.[k] || k)}${info.suggested_mode === k ? ' · 추천' : ''}</button>`).join('')}</div>
          <div class="hint">${esc(MODE_HINT[info.mode] || '')}</div></div>` : ''}
        ${info.model_choices.length > 1 ? `<div class="field" style="margin-bottom:10px"><label>영상 모델</label><div class="row" style="gap:6px;flex-wrap:wrap">${info.model_choices.map((c) => `<button class="btn sm ${c.id === info.model_id ? 'primary' : ''}" data-model="${esc(c.id)}" title="${c.tries ? `지난 시연 영상 검수 합격 ${c.passes}/${c.tries}` : '아직 시연 영상 기록 없음'}${c.manual_only ? ' · 품질이 낮아 자동으로 고르지 않아요' : c.demoted ? ' · 불합격이 잦아 뒤로 미뤘어요' : ''}">${esc(c.label.split(' · ')[0])}${c.manual_only ? ' (저가·품질 낮음)' : c.tier === 'value' ? ' (가성비)' : c.tier === 'quality' ? ' (고품질)' : ''} · 약 ${won(c.estimated_krw)}${c.tries ? ` · 합격 ${c.passes}/${c.tries}` : ''}</button>`).join('')}</div></div>` : ''}
        ${info.second_choices.length > 1 ? `<div class="field" style="margin-bottom:10px"><label>길이</label><div class="row" style="gap:6px">${info.second_choices.map((sec) => `<button class="btn sm ${sec === info.seconds ? 'primary' : ''}" data-sec="${sec}">${sec}초</button>`).join('')}</div></div>` : ''}
        ${demo || shorts ? `<div class="field"><label>${shorts ? '첫 장면' : '시작 장면 (변화 전)'}</label><textarea class="input" id="vdStart" rows="2" maxlength="300" placeholder="${shorts ? '예: 뒤돌아 선 사람이 커튼 아래 양쪽 모서리를 잡고 창 앞에 들고 있음' : '예: 공룡 스케치 위에 매직펜으로 색을 칠하는 중, 그림은 아직 납작함'}">${esc(st.start_ko)}</textarea></div>` : ''}
        <div class="field"><label>영상 속 동작 (하나만)</label><textarea class="input" id="vdMotion" rows="2" maxlength="300" placeholder="예: 들린 커튼 모서리를 창틀에 눌러 붙이자 새던 빛이 사라짐">${esc(st.motion_ko)}</textarea>
          <div class="hint">${info.planned ? `AI가 이 이미지에 맞는 동작 하나를 정했어요${info.plan_seconds ? ` (약 ${info.plan_seconds}초)` : ''}.` : '원문 영상 분석으로 채웠어요.'} 고치면 그대로 반영해요. 동작이 끝나면 영상 끝까지 그대로 멈춰요.${info.result_ko ? `<br>보이는 결과: ${esc(info.result_ko)}` : ''}${info.invisible_benefit ? '<br>단열·보온처럼 눈에 안 보이는 효과는 글자·그래픽 없이 보이는 결과로만 보여줘요.' : ''}</div></div>
        ${info.display ? `<div class="alert info" style="margin-bottom:8px"><b>화면 숫자 고정</b> 이 상품은 자체 화면·투사 숫자가 있어서(${esc(info.display)}) 영상 내내 같은 숫자로 고정하도록 지시하고, 숫자가 바뀌거나 깨지면 그 앞부분만 쓰거나 불합격으로 알려줘요.${info.modes?.demo ? ' 숫자가 새로 나타나는 변화 과정 방식은 숫자가 틀어지기 쉬워 추천하지 않아요.' : ''}</div>` : ''}
        ${info.blockers.map((b) => `<div class="alert warn" style="margin-bottom:8px">${esc(b.message)}${b.hint ? `<div class="hint">${esc(b.hint)}</div>` : ''}</div>`).join('')}
        <details id="vdWmBox" style="margin:0 0 10px" ${st.wmOpen ? 'open' : ''}><summary><b>워터마크</b> <span class="hint" id="vdWmSum"></span></summary><div id="vdWm" style="margin-top:8px"></div></details>
        <p class="hint" style="margin:0">글자·로고·그래픽 없이 실제 촬영 영상처럼 만들어요. 중간부터 화면이 이상해지면 깨끗한 앞부분(3초 이상)만 잘라 쓰고, 그보다 짧으면 불합격으로 알려줘요. 만든 영상은 아래 목록에 추가되고, 게시할지는 직접 골라요.</p>
        <div id="vdOut"></div>
        <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>닫기</button><button class="btn primary" id="vdGo" ${info.ok ? '' : 'disabled'} data-busy="요청 중…">🎬 만들기 (${cost})</button></div>`;
      const keep = () => {
        const s1 = m.el.querySelector('#vdStart'); if (s1) st.start_ko = s1.value;
        const s2 = m.el.querySelector('#vdMotion'); if (s2) st.motion_ko = s2.value;
      };
      // 방식을 바꾸면 그 방식에 맞는 기본 문구로 (첫 장면·동작이 방식마다 다름)
      const reload = async (patch, reset = false) => {
        keep(); Object.assign(st, patch);
        if (reset) { st.start_ko = null; st.motion_ko = null; }
        try {
          info = await load();
          if (st.start_ko == null) st.start_ko = info.start_ko || '';
          if (st.motion_ko == null) st.motion_ko = info.motion_ko || '';
          paint();
        } catch (x) { m.el.querySelector('#vdOut').innerHTML = errorBox(x); }
      };
      // 워터마크: 계정 설정 (켜면 이 영상과 앞으로 만드는 영상에 들어감)
      const wmBox = m.el.querySelector('#vdWmBox');
      const wmSum = (w) => { const el = m.el.querySelector('#vdWmSum'); if (el) el.textContent = w ? (w.enabled ? `켜짐 · "${w.text}"` : '꺼짐') : ''; };
      wmBox.ontoggle = () => { st.wmOpen = wmBox.open; };
      watermarkPanel(m.el.querySelector('#vdWm'), { thumb: a?.thumb_url }).then((p) => { if (p) wmSum(p.get()); });
      m.el.querySelector('#vdWm').addEventListener('change', () => setTimeout(() => api.get('/watermark').then((r) => wmSum(r.watermark)).catch(() => {}), 900));
      m.el.querySelector('#vdPhoto').onclick = (e) => busy(e.currentTarget, async () => { const r = await makePhotoVideo(assetId, m.el.querySelector('#vdPhotoOut')); if (r) m.close(); });
      m.el.querySelectorAll('[data-mode]').forEach((b) => { b.onclick = () => reload({ mode: b.dataset.mode, seconds: null, model_id: null }, true); });
      m.el.querySelectorAll('[data-model]').forEach((b) => { b.onclick = () => reload({ mode: info.mode, model_id: b.dataset.model }); });
      m.el.querySelectorAll('[data-sec]').forEach((b) => { b.onclick = () => reload({ mode: info.mode, model_id: info.model_id, seconds: Number(b.dataset.sec) }); });
      m.el.querySelector('#vdGo').onclick = (e) => busy(e.currentTarget, async () => {
        keep();
        try {
          const r = await api.post(`/media/assets/${assetId}/video`, { mode: info.mode, model_id: info.model_id, seconds: info.seconds, start_ko: info.mode !== 'motion' ? st.start_ko : undefined, motion_ko: st.motion_ko });
          m.close();
          job = r.job; drawJob(); drawPlan(); startPoll();
          window.dispatchEvent(new Event('ta:jobs'));
          toast(`${info.seconds || ''}초 시연 영상을 만드는 중이에요. 보통 2~4분 걸려요.`);
        } catch (x) { m.el.querySelector('#vdOut').innerHTML = errorBox(x); }
      });
    };
    paint();
  }

  /** 남은 시간을 1초마다 줄여서 보여줌 (서버 추정치가 조금씩 바뀌어도 숫자가 튀지 않게) */
  function liveEta(panel) {
    const el = panel.querySelector('#etaLive');
    if (!el || !job?.progress) { clearInterval(etaTimer); etaTimer = null; etaEnd = null; return; }
    const next = Date.now() + (job.progress.eta_seconds || 0) * 1000;
    if (!etaEnd || Math.abs(next - etaEnd) > 20000 || next < etaEnd) etaEnd = next;
    const started = new Date(job.created_at).getTime();
    const paint = () => {
      const node = body.querySelector('#etaLive');
      if (!node) return;
      const left = Math.ceil((etaEnd - Date.now()) / 1000);
      const el2 = Math.max(0, Math.round((Date.now() - started) / 1000));
      node.textContent = left > 0 ? `${secText(left)} 남음 · 경과 ${secText(el2)}` : `마무리 중… · 경과 ${secText(el2)}`;
    };
    paint();
    if (!etaTimer) etaTimer = setInterval(paint, 1000);
  }
  function startPoll() {
    if (poll) return;
    poll = setInterval(async () => {
      if (!body.isConnected) { clearInterval(poll); poll = null; return; } // 화면을 떠남: 제작은 서버에서 계속
      try {
        const wasCancel = job.cancel_requested;
        job = (await api.get(`/media/jobs/${job.id}`)).job;
        if (!body.isConnected) return;
        drawJob();
        if (job.terminal) { await onJobEnd(); toast(`AI 제작 ${job.status_label}`); } else if (wasCancel !== job.cancel_requested) drawPlan();
      } catch { /* 일시 오류 무시 */ }
    }, 3000);
  }

  // 원문 이미지가 없으면 자동 확보, 분석이 없고 Gemini 가 연결되어 있으면 자동 분석
  // (몇십 초~몇 분 걸릴 수 있어 화면 준비를 막지 않는다 → 그사이 다른 상품으로 가도 이 화면이 새 화면에 섞이지 않음)
  draw();
  if (job && !job.terminal) startPoll();
  const gem = env.conn.items.find((x) => x.provider === 'gemini');
  const prepare = async () => {
    if (!env.assets.some((x) => x.kind === 'original_image') && p().matched) {
      prep.img = 'running'; drawPrep();
      try { const r = await api.post(`/products/${id}/coupang/images`); prep.img = r.imported ? 'done' : 'error'; if (r.imported) { await refreshAssets(); draw(); } } catch { prep.img = 'error'; /* 수동 버튼으로 재시도 */ }
      drawPrep();
    }
    if (gem?.status === 'connected' && !info) {
      prep.info = 'running'; drawPrep();
      const b = body.querySelector('#infoWeb');
      await busy(b, async () => { try { info = (await api.run(`/products/${id}/info/web`)).info; prep.info = 'done'; } catch (x) { prep.info = 'error'; prep.infoErr = x; drawInfo(x); drawPrep(); return; } drawInfo(); drawPrep(); });
    }
    if (!analysis && gem?.status === 'connected' && env.assets.some((x) => x.kind === 'original_image' && x.usable)) {
      prep.an = 'running'; drawPrep();
      const b = body.querySelector('#anBtn');
      busy(b, async () => { try { analysis = (await api.run('/media/analyze', { product_id: id })).analysis; prep.an = 'done'; draw(); } catch (x) { prep.an = 'error'; prep.anErr = x; body.querySelector('#anOut').innerHTML = errorBox(x); drawPrep(); } refreshPlan(); });
    } else refreshPlan();
  };
  prepare().catch(() => {});
  (async () => {
    try { src = (await api.get(`/products/${id}/source-scene`)).scene; } catch { src = null; }
    srcLoaded = true; drawSrc();
    if (gem?.status !== 'connected') return;
    // 원문 장면이 먼저 있어야 첫 장(핵심 순간)과 콘셉트가 맞게 정해져요
    if (!src || (src.version || 0) < 5) { await runSrc(); if (concept) return; }
    if (!concept) {
      conceptBusy = true; drawConcept();
      try { concept = (await api.post(`/products/${id}/creative`, {})).creative; } catch { /* 버튼으로 다시 */ }
      conceptBusy = false; drawConcept();
    }
  })();
  return () => {
    if (poll) clearInterval(poll);
    if (etaTimer) clearInterval(etaTimer);
    // 생성 중에 다른 화면·다른 상품으로 이동: 제작은 서버에서 계속되고 작업 목록에 남는다
    if (jobRunning() && !(location.hash || '').startsWith(`#/create/${id}/media`)) {
      toast('AI 이미지 생성은 백그라운드에서 계속돼요. 작업 목록이나 상단 표시에서 확인할 수 있어요.', '', { href: '#/drafts', ms: 6000 });
      window.dispatchEvent(new Event('ta:jobs'));
    }
  };
}

function secText(sec) {
  const m = Math.floor(sec / 60); const s = sec % 60;
  return m ? `${m}분 ${String(s).padStart(2, '0')}초` : `${s}초`;
}
function etaText(sec) {
  if (sec == null) return '';
  if (sec < 45) return '곧 완료돼요';
  if (sec < 90) return '약 1분 남음';
  return `약 ${Math.round(sec / 60)}분 남음`;
}

// ================= 3'. 소재 확인 (샤오홍슈·도우인 링크로 만든 상품) =================
// AI 이미지·영상 제작 화면 대신: 가져온 원본 영상·사진을 확인하고, 필요하면 게시할 소재만 바꾼다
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
    // 불러오기로 바꾸기 전에 만든 AI 이미지·영상 (게시 여부를 여기서도 볼 수 있게)
    const aiA = importMode ? env.assets.filter((a) => a.kind === 'ai_image' || a.kind === 'final_video') : [];
    abInfo.textContent = included().length ? `게시할 소재 ${included().length}개 (영상이 맨 앞)` : '';
    body.innerHTML = `
      ${err ? errorBox(err) : ''}
      <div class="card">
        <div class="card-head"><div><h2>${importMode ? '미디어 불러오기' : `${esc(src)} 원본 영상·사진`}</h2>
          <div class="hint">${li.username ? `@${esc(li.username)} · ` : ''}${li.url ? `<a href="${esc(li.url)}" target="_blank" rel="noopener">원문 보기 ↗</a> · ` : ''}${importMode ? '고른 쿠팡 상품은 그대로 두고 원본 영상·사진만 가져와요. ' : 'AI 이미지·영상 제작 없이 원본을 그대로 써요. '}워터마크·자막은 손대지 않고, 영상은 원래 소리를 빼고 무음 영상으로 바꿔요.</div></div>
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
  draw();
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

function assetMini(a) {
  return `<div class="media"><div class="frame" style="aspect-ratio:1">${a.thumb_url ? `<img src="${a.thumb_url}" alt="" loading="lazy">` : ''}${a.is_cover ? '<span class="tag badge brand">대표</span>' : ''}</div>
    <div class="meta"><span class="faint">${esc(a.source_type === 'coupang' ? '쿠팡 원문' : a.source_type)} · ${a.width || '?'}×${a.height || '?'}</span>
      <select class="input" data-rights="${a.id}" style="min-height:32px;padding:2px 6px;font-size:12px">${Object.entries(RIGHTS).map(([k, v]) => `<option value="${k}" ${a.rights_status === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div></div>`;
}
function checkCard(key, title, desc, on, disabled) {
  return `<label class="check-card ${on ? 'on' : ''}" ${disabled ? 'style="opacity:.5"' : ''}><input type="checkbox" data-opt="${key}" ${on ? 'checked' : ''} ${disabled ? 'disabled' : ''}><div><b>${title}</b><small class="muted">${desc}</small></div></label>`;
}
const riskBadge = (r) => ({ low: '<span class="badge ok">낮음</span>', medium: '<span class="badge warn">보통</span>', high: '<span class="badge bad">높음</span>', very_high: '<span class="badge bad">매우 높음</span>' }[r] || esc(r));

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
        <button class="btn primary" id="gen" data-busy="후보 쓰고 다듬고 심사하는 중…">${icon('spark')}${d.post_text ? '다시 만들기' : 'AI로 만들기'}</button></div>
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
  // 본문 기준: 2~4줄(최대 4줄) · 첫 줄 다음 빈 줄 1개까지 · 공백 포함 100자 이내(줄바꿈 제외, 광고 고지 줄 제외)
  const shape = { min: d.shape?.minLines || 2, max: d.shape?.maxLines || 4, chars: d.shape?.max || 100 };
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
      ${q ? `<div class="row" style="gap:6px;margin-top:8px;align-items:center"><b>품질 점수</b>${q.score != null ? scoreBadge(q.score, q.passed !== false) : '<span class="badge">심사 없음</span>'}<span class="faint" style="font-size:12.5px">기준 ${q.threshold}점 · ${q.passed ? '통과' : q.passed === false ? '기준 미달 (직접 다듬거나 다른 후보를 골라 보세요)' : '서버 검사만'} · 후보 ${q.written}개${q.polished ? ` 중 ${q.polished}개 다듬음` : ''}${q.screened_out ? ` · 검사 탈락 ${q.screened_out}개` : ''}${q.passing != null ? ` · 기준 통과 ${q.passing}개` : ''}${q.rounds > 1 ? ` · 기준 미달 후보 보충 ${q.rounds - 1}회` : ''}</span></div>
        ${q.note ? `<div class="hint" style="margin-top:4px">${esc(q.note)}</div>` : ''}` : ''}
      ${an ? `<details class="hook-insight" style="margin-top:8px"><summary>상품 분석 · 작성 전략</summary><ul style="margin:6px 0 0">
        ${an.problem ? `<li>해결하는 불편: ${esc(an.problem)}</li>` : ''}${an.target ? `<li>공감할 사람: ${esc(an.target)}</li>` : ''}${an.moment ? `<li>불편한 순간: ${esc(an.moment)}</li>` : ''}${an.selling ? `<li>셀링포인트: ${esc(an.selling)}</li>` : ''}${an.emotion ? `<li>건드릴 감정: ${esc(an.emotion)}</li>` : ''}</ul>
        ${dr.strategy ? `<div style="margin-top:6px">${esc(dr.strategy)}</div>` : ''}</details>` : ''}
      ${cands.length ? `<details class="hook-insight" style="margin-top:8px" ${cands.length > 1 ? 'open' : ''}><summary>후보 ${cands.length}개 · 점수 높은 순 (누르면 본문이 바뀌어요)</summary>
        <div class="stack" style="gap:8px;margin-top:8px">${cands.map((c, i) => `<div class="cand ${i === ci ? 'on' : ''} ${c.ok ? '' : 'off'}">
          <div class="cand-head">${scoreBadge(c.score, c.ok)}${c.angle ? `<b>${esc(c.angle)}</b>` : ''}${c.round > 1 ? '<span class="faint">2차</span>' : ''}${c.polished ? '<span class="faint">다듬음</span>' : ''}<span class="sp"></span>${i === ci ? '<span class="badge brand">지금 본문</span>' : `<button type="button" class="btn sm" data-cand="${i}">이걸로</button>`}</div>
          ${c.scene ? `<div class="faint" style="font-size:12px">장면: ${esc(c.scene)}</div>` : ''}<div class="cand-text">${esc(c.text)}</div>
          ${c.comment ? `<div class="faint" style="font-size:12px">첫 댓글 첫 줄: ${esc(c.comment)}${c.comment_ok === false ? ' · 검사 경고' : ''}</div>` : ''}
          ${c.fail ? `<div class="hint" style="color:var(--bad)">탈락: ${esc(c.fail)}</div>` : ''}${c.issues?.length ? `<div class="faint" style="font-size:12px">${c.issues.map(esc).join(' · ')}</div>` : ''}${c.note && !c.fail ? `<div class="faint" style="font-size:12px">아쉬운 점: ${esc(c.note)}</div>` : ''}</div>`).join('')}</div></details>` : ''}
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
      ? `쿠팡 베스트 리뷰 ${nrv}개에서 구매자들이 공통으로 말한 장점·장면을 기초로, 장면을 먼저 정하고 친구한테 말하듯 후보를 넉넉히 써요(리뷰 문장은 옮기지 않고, 실제로 써 보지 않았으면 써 본 것처럼 쓰지 않아요). 어색한 말을 한 번 더 다듬고, 자연스러움 위주 100점 기준으로 심사해 기준을 통과한 후보만 보여 줘요. 통과한 후보가 3개보다 적으면 탈락 사유를 알려 줘 다시 써서 채워요.`
      : `AI가 상품 특성과 최신 트렌드에 맞춰 주변 인물 썰·생활 공감·반전·어그로·발견·고민 해결 중 가장 어울리는 각도를 스스로 골라 후보를 넉넉히 서로 다른 각도로 써요. 장면을 먼저 정하고 친구한테 말하듯 모바일에서 보기 좋은 최대 4줄로 쓰고, 상품 설명서 말·억지로 끼운 단어·넘치는 글자 수는 한 번 더 다듬어요(줄을 잘라 내지 않고). 확인된 특징에 없는 작동 원리·수치·효과는 쓰지 않고, 전해 들은 말투 대신 직접 본 것처럼 써요. 자연스러움 위주 100점 기준으로 심사해 **기준을 통과한 후보만** 보여 주고, 통과한 후보가 3개보다 적으면 탈락 사유를 알려 줘 다시 써서 채워요. 강조할 포인트를 적으면 그 말을 후보마다 본문에 그대로 넣어요(빠지면 점수를 깎고 경고해요).${useReviews && rv ? ' (리뷰가 부족하면 지금 방식으로 써요)' : ''}`;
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
        fbHtml({ page: x.facebook.page, text: d.post_text, comment: d.comment_text, media: videoPlusOne(media), off: !x.facebook.on, full: true, title: x.title, title_style: x.title_style, commentImg: fbCommentPic(media) })) : col('📘 페이스북', '', none('페이스북 페이지')),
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
  const st = {
    instagram: { on: ej ? !!kids.instagram && kids.instagram.status !== 'cancelled' : igs.length > 0 && media.length > 0, account_id: kids.instagram?.account_id || pick(igs, pref.ig_acct), caption: kids.instagram?.caption || d.ig?.caption || '',
      // 영상 타이틀 (영상일 때만 · 세 플랫폼 공통): 예약 수정이면 그 예약의 것, 아니면 인스타그램 본문을 쓸 때 지은 것
      title_on: kids.instagram ? kids.instagram.video_title !== '' : true, title: kids.instagram ? kids.instagram.video_title || kids.instagram.reel_title || '' : d.ig?.reel_title || d.ig?.parts?.reel_title || '', title_edited: false,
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
  const shownTitle = () => (hasVideo && st.instagram.title_on ? typedTitle() || autoTitle() : '');
  const igUsesDm = () => { const s = igAcct()?.settings || {}; return /\{키워드\}/.test(`${s.body_block || ''}\n${s.comment_block || ''}`); };
  // 영상 타이틀: 스레드·인스타그램·페이스북이 같은 영상에 영상 내내 (2026-12-16) — 계정 연결과 상관없이 고를 수 있다
  const titleBlock = () => (hasVideo ? `<div class="xp-row" style="padding:10px 0;border-top:1px solid var(--line)">
      <label class="row" style="gap:8px"><input type="checkbox" id="igTitleOn" ${st.instagram.title_on ? 'checked' : ''}> <b>🎬 영상 타이틀</b> <span class="hint">스레드·인스타그램·페이스북 공통 · 영상 내내</span></label>
      ${st.instagram.title_on ? `<textarea class="input" id="igTitle" rows="2" maxlength="40" style="margin-top:6px;min-height:0" placeholder="비우면 자동: ${esc(autoTitle())}">${esc(st.instagram.title)}</textarea>
      ${hookTitleRow(st.instagram.titles, typedTitle() || autoTitle(), { busy: suggesting, err: sugErr })}
      <div class="hint">2줄·24자까지 (줄바꿈으로 나눌 수 있어요, 길면 자동으로 두 줄) · 이모지는 영상 글꼴에 없어 빠져요 · 타이틀을 넣은 같은 영상이 세 플랫폼에 올라가요</div>
      ${styleControls(titleStyle())}
      <div class="hint">고른 스타일은 다음 예약에도 그대로 써요 · 미리보기에서 바로 확인할 수 있어요</div>` : '<div class="hint">타이틀 없이 원본 영상으로 올려요.</div>'}
    </div>` : '');
  /** 타이틀 고르는 칸의 조작 (계정 연결이 없어도 동작) */
  function bindTitle() {
    const tOn = root.querySelector('#igTitleOn');
    if (tOn) tOn.onchange = () => { st.instagram.title_on = tOn.checked; draw(); autoSuggest(); };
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
    if (sugTried || writing || !ctx.id || !hasVideo || !st.instagram.title_on || !igs.length || locked(kids.instagram) || st.instagram.title_typed) return;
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
        // 영상 타이틀: 세 플랫폼 공통 (미리보기 영상 위에 같이 보여 줌)
        title: shownTitle(), title_style: titleStyle(),
        instagram: ig ? { on: st.instagram.on && media.length > 0, display: ig.display, username: ig.username || ig.display, caption: withNo(st.instagram.caption), writing, comment: igComment(), no: linkNoText(linkNo()), title: shownTitle(), title_style: titleStyle() } : null,
        facebook: fb ? { on: st.facebook.on, display: fb.display, page: fb.name || fb.display } : null,
      };
    },
    /** 보낼 값: 영상 타이틀 (스레드·인스타그램·페이스북 공통 · 영상 내내) — 끄면 '', 비우면 null(자동) */
    videoTitle() {
      if (!hasVideo) return null;
      return { video_title: st.instagram.title_on ? (typedTitle() || null) : '', video_title_style: titleStyle() };
    },
    /** 보낼 값: 새 예약은 켠 플랫폼만, 예약 수정은 끈 플랫폼도 알려 취소 */
    targets(editing) {
      const t = {};
      for (const k of ['instagram', 'facebook']) {
        const list = k === 'instagram' ? igs : fbs;
        if (!list.length || locked(kids[k])) continue;
        // 타이틀: 끄면 '' (넣지 않음), 비우면 null (서버가 자동 문구)
        if (st[k].on) t[k] = k === 'instagram' ? { account_id: st[k].account_id, caption: st[k].caption, ...(hasVideo ? { video_title: st.instagram.title_on ? (st.instagram.title.trim() || null) : '', ...(st.instagram.title_on ? { video_title_style: titleStyle() } : {}) } : {}) } : { account_id: st[k].account_id };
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
