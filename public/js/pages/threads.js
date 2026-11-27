import { api, esc, dt, ago, n, errorBox, busy, toast, empty, icon, statusBadge } from '../core.js';

function postCard(p) {
  const thumb = p.media?.[0]?.thumb || (p.media?.[0]?.type === 'image' ? p.media[0].url : null);
  return `<div class="card post-card">
    <div class="post">
      ${thumb ? `<img class="thumb" src="${esc(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div class="thumb"></div>'}
      <div class="stack" style="gap:6px;min-width:0">
        <div class="row" style="gap:6px"><b style="font-size:13px">@${esc(p.username || '알 수 없음')}</b><span class="faint" style="font-size:12px">${dt(p.posted_at)}</span></div>
        ${p.url ? `<a class="text" href="${esc(p.url)}" target="_blank" rel="noopener" style="color:inherit" title="원본 게시물 열기">${esc(p.text || '(본문 없음)')}</a>` : `<div class="text">${esc(p.text)}</div>`}
        <div class="metrics"><span>♥ <b>${n(p.like_count)}</b></span><span>💬 <b>${n(p.reply_count)}</b></span><span>↻ <b>${n(p.repost_count)}</b></span>
          ${p.metrics_source ? `<span class="faint">출처 ${esc(p.metrics_source)} · ${ago(p.observed_at)} 관측</span>` : '<span class="faint">지표 미제공</span>'}</div>
        <div class="chips">${p.shopping_signals.slice(0, 4).map((s) => `<span class="badge">${esc(s)}</span>`).join('')}</div>
        <div class="row" style="margin-top:2px">
          ${p.url ? `<a class="btn sm" href="${esc(p.url)}" target="_blank" rel="noopener">${icon('ext')}원본</a>` : ''}
          <button class="btn sm primary" data-pick="${p.id}">이 상품 작업하기</button>
        </div>
      </div>
    </div></div>`;
}

const METRICS = [['likes', '좋아요'], ['replies', '댓글'], ['reposts', '리포스트']];
const DEFAULT_FILTER = { days: 7, sort: 'likes', on: { likes: true, replies: false, reposts: false }, min: { likes: 100, replies: 10, reposts: 10 } };
const FKEY = 'ta.threads.filter';
function loadFilter() {
  try {
    const f = JSON.parse(localStorage.getItem(FKEY) || 'null');
    if (f && f.on && f.min && Object.values(f.on).some(Boolean)) return { ...DEFAULT_FILTER, ...f, on: { ...DEFAULT_FILTER.on, ...f.on }, min: { ...DEFAULT_FILTER.min, ...f.min } };
  } catch { /* 저장소 사용 불가 */ }
  return structuredClone(DEFAULT_FILTER);
}
function saveFilter(f) { try { localStorage.setItem(FKEY, JSON.stringify(f)); } catch { /* 무시 */ } }

export async function render({ el, setTitle }) {
  setTitle('인기 쇼핑 스레드');
  const f = loadFilter();
  let page = 1;
  let polling = null;

  el.innerHTML = `
    <div class="page-head"><div><h1>인기 쇼핑 스레드</h1><p>수집한 쇼핑 게시물을 기간과 반응 지표로 검색해요. 다이소 상품은 제외돼요.</p></div>
      <button class="btn primary" id="collect" data-busy="수집 중…">${icon('refresh')}지금 수집</button></div>
    <div id="status"></div>
    <div class="card">
      <div class="card-head"><div><h2>검색 필터</h2><div class="hint">기간은 항상 적용되고, 체크한 항목은 모두 만족(AND)하는 게시물만 보여줘요. 좋아요·댓글·리포스트 중 최소 1개는 체크해야 해요.</div></div></div>
      <form id="filter" class="stack" style="gap:12px">
        <div class="row" style="gap:10px;flex-wrap:wrap;align-items:center">
          <label style="width:96px;flex-shrink:0"><b>기간</b></label>
          <select class="input" name="days" style="width:auto">${[1, 3, 7, 14, 30].map((d) => `<option value="${d}" ${f.days === d ? 'selected' : ''}>최근 ${d}일</option>`).join('')}</select>
        </div>
        ${METRICS.map(([k, label]) => `<div class="row" style="gap:10px;flex-wrap:wrap;align-items:center">
          <label class="row" style="gap:6px;width:96px;flex-shrink:0;cursor:pointer"><input type="checkbox" name="on_${k}" ${f.on[k] ? 'checked' : ''}><b>${label}</b></label>
          <input class="input" type="number" min="0" step="1" inputmode="numeric" name="min_${k}" value="${f.min[k]}" style="width:120px" ${f.on[k] ? '' : 'disabled'}>
          <span class="hint">개 이상</span></div>`).join('')}
        <div class="row"><button class="btn primary" data-busy="검색 중…">${icon('search')}검색</button><span class="hint" id="filterHint"></span></div>
      </form>
    </div>
    <div class="card">
      <div class="row between" style="margin-bottom:10px;gap:8px;flex-wrap:wrap">
        <b id="resultHead">검색 결과</b>
        <div class="seg" id="sort">${[['likes', '좋아요'], ['replies', '댓글'], ['reposts', '리포스트'], ['recent', '최신']].map(([k, l]) => `<button data-sort="${k}" class="${f.sort === k ? 'active' : ''}">${l}</button>`).join('')}</div>
      </div>
      <div id="list"></div>
      <div class="row" id="pager" style="justify-content:center;gap:10px;margin-top:12px"></div>
    </div>`;

  const form = el.querySelector('#filter');
  // 체크박스: 마지막 하나는 끌 수 없음
  METRICS.forEach(([k]) => {
    const cb = form.querySelector(`[name=on_${k}]`);
    cb.onchange = () => {
      const anyOn = METRICS.some(([m]) => form.querySelector(`[name=on_${m}]`).checked);
      if (!anyOn) { cb.checked = true; toast('좋아요·댓글·리포스트 중 하나는 꼭 선택해야 해요.', 'bad'); }
      form.querySelector(`[name=min_${k}]`).disabled = !cb.checked;
    };
  });
  function readForm() {
    f.days = Number(form.days.value);
    METRICS.forEach(([k]) => { f.on[k] = form.querySelector(`[name=on_${k}]`).checked; const v = Number(form.querySelector(`[name=min_${k}]`).value); f.min[k] = Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0; });
    saveFilter(f);
  }

  const statusEl = el.querySelector('#status');
  async function loadStatus() {
    const s = await api.get('/threads/status');
    const ls = s.last_success;
    const lf = s.last_failure;
    const failedNewer = lf && (!ls || lf.id > ls.id);
    statusEl.innerHTML = `
      ${!s.provider ? `<div class="alert warn" style="margin-bottom:14px"><b>수집 공급자가 연결되어 있지 않습니다.</b>TikHub(반응 지표 포함)를 연결하세요. <a href="#/connections">API 연결 →</a></div>` : ''}
      ${failedNewer ? `<div class="alert bad" style="margin-bottom:14px"><b>최근 수집 실패 · ${dt(lf.finished_at || lf.started_at)}</b>${esc(lf.error_message || '')}<div class="code">${esc(lf.error_code || '')}</div></div>` : ''}
      <div class="grid grid-3" style="margin-bottom:14px">
        <div class="card stat"><span class="label">상태</span><span class="value" style="font-size:18px">${s.running ? statusBadge('running', '수집 중') : failedNewer ? statusBadge('failed', '최근 실패') : ls ? statusBadge(ls.status, ls.status === 'success' ? '정상' : '일부 실패') : '<span class="badge">기록 없음</span>'}</span><span class="sub">${s.provider ? `공급자 ${esc(s.provider)}` : ''}</span></div>
        <div class="card stat"><span class="label">마지막 성공 수집</span><span class="value" style="font-size:16px">${ls ? dt(ls.finished_at) : '-'}</span><span class="sub">${ls ? `${ls.trigger === 'auto' ? '자동(최초 연결)' : '수동'} · 키워드 ${ls.keywords.length}개` : ''}</span></div>
        <div class="card stat"><span class="label">마지막 수집 게시물</span><span class="value">${ls ? n(ls.fetched_count) : '-'}</span><span class="sub">건</span></div>
      </div>`;
    if (s.running && !polling) polling = setInterval(async () => { const st = await api.get('/threads/status'); if (!st.running) { clearInterval(polling); polling = null; loadStatus(); loadList(); } }, 4000);
  }

  const listEl = el.querySelector('#list');
  const pagerEl = el.querySelector('#pager');
  async function loadList() {
    const q = new URLSearchParams({ days: f.days, sort: f.sort, page });
    METRICS.forEach(([k]) => { if (f.on[k]) q.set(k, f.min[k]); });
    try {
      const r = await api.get(`/threads/search?${q}`);
      page = r.page;
      const cond = [`최근 ${f.days}일`, ...METRICS.filter(([k]) => f.on[k]).map(([k, l]) => `${l} ${n(f.min[k])}+`)].join(' · ');
      el.querySelector('#resultHead').innerHTML = `검색 결과 <span class="faint" style="font-weight:400">${n(r.total)}건 · ${esc(cond)}</span>`;
      listEl.innerHTML = r.items.length ? `<div class="grid grid-2">${r.items.map(postCard).join('')}</div>` : empty('조건에 맞는 게시물이 없어요.', '기간을 늘리거나 최소 수치를 낮춰 보세요.');
      pagerEl.innerHTML = r.pages > 1 ? `<button class="btn sm" data-pg="${page - 1}" ${page <= 1 ? 'disabled' : ''}>이전</button><span class="hint">${page} / ${r.pages}</span><button class="btn sm" data-pg="${page + 1}" ${page >= r.pages ? 'disabled' : ''}>다음</button>` : '';
    } catch (x) { listEl.innerHTML = errorBox(x); pagerEl.innerHTML = ''; }
  }

  form.onsubmit = (e) => { e.preventDefault(); readForm(); page = 1; busy(e.submitter, loadList); };
  pagerEl.addEventListener('click', (e) => { const b = e.target.closest('[data-pg]'); if (!b || b.disabled) return; page = Number(b.dataset.pg); loadList().then(() => listEl.scrollIntoView({ behavior: 'smooth', block: 'start' })); });
  el.querySelectorAll('[data-sort]').forEach((b) => { b.onclick = () => { f.sort = b.dataset.sort; saveFilter(f); page = 1; el.querySelectorAll('[data-sort]').forEach((x) => x.classList.toggle('active', x === b)); loadList(); }; });
  el.querySelector('#collect').onclick = (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api.post('/threads/collect', {});
      toast(r.run.status === 'success' ? `수집 완료: 게시물 ${r.run.fetched_count}건` : `수집 ${r.run.status === 'partial' ? '일부 실패' : '실패'}: ${r.run.error_message || ''}`, r.run.status === 'success' ? '' : 'bad');
    } catch (x) { statusEl.insertAdjacentHTML('afterbegin', errorBox(x)); }
    await loadStatus();
    page = 1;
    await loadList();
  });
  listEl.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    busy(b, async () => {
      try {
        const r = await api.post('/products', { post_id: Number(b.dataset.pick) });
        location.hash = `#/create/${r.product.id}/match`;
      } catch (x) { toast(x.message, 'bad'); }
    });
  });

  await loadStatus();
  await loadList();
  return () => polling && clearInterval(polling);
}
