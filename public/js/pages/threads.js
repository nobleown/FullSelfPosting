import { api, esc, dt, ago, n, errorBox, busy, toast, empty, icon, statusBadge, modal } from '../core.js';

const PLAT = { threads: ['Threads', '@'], instagram: ['Instagram', '@'] };
const platBadge = (p) => `<span class="plat plat-${p.platform === 'instagram' ? 'ig' : 'th'}">${p.platform === 'instagram' ? 'Instagram' : 'Threads'}</span>`;

/** 원클릭 자동 만들기 시작 → 진행 화면으로 이동 */
export async function autoStart(b, postId) {
  return busy(b, async () => {
    try {
      const r = await api.post('/autopilot/start', { post_id: Number(postId) });
      toast('자동 만들기를 시작했어요. 다른 화면으로 가도 계속 진행돼요.');
      location.hash = `#/create/${r.product.id}/match`;
    } catch (x) { toast(x.message, 'bad'); }
  });
}

function postCard(p) {
  const thumb = p.media?.[0]?.thumb || (p.media?.[0]?.type === 'image' ? p.media[0].url : null);
  return `<div class="card post-card">
    <div class="post">
      ${thumb ? `<img class="thumb" src="${esc(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div class="thumb"></div>'}
      <div class="stack" style="gap:6px;min-width:0">
        <div class="row" style="gap:6px">${platBadge(p)}<b style="font-size:13px">@${esc(p.username || '알 수 없음')}</b><span class="faint" style="font-size:12px">${dt(p.posted_at)}</span></div>
        ${p.url ? `<a class="text" href="${esc(p.url)}" target="_blank" rel="noopener" style="color:inherit" title="원본 게시물 열기">${esc(p.text || '(본문 없음)')}</a>` : `<div class="text">${esc(p.text)}</div>`}
        <div class="metrics"><span>♥ <b>${n(p.like_count)}</b></span><span>💬 <b>${n(p.reply_count)}</b></span>${p.platform === 'instagram' ? (p.view_count != null ? `<span>▶ <b>${n(p.view_count)}</b></span>` : '') : `<span>↻ <b>${n(p.repost_count)}</b></span>`}
          ${p.metrics_source ? `<span class="faint">출처 ${esc(p.metrics_source)} · ${ago(p.observed_at)} 관측</span>` : '<span class="faint">지표 미제공</span>'}</div>
        <div class="chips">${p.shopping_signals.slice(0, 4).map((s) => `<span class="badge">${esc(s)}</span>`).join('')}</div>
        <div class="row" style="margin-top:2px">
          ${p.url ? `<a class="btn sm" href="${esc(p.url)}" target="_blank" rel="noopener">${icon('ext')}원본</a>` : ''}
          <button type="button" class="btn sm" data-pick="${p.id}" data-busy="준비 중…">직접 만들기</button><button type="button" class="btn sm primary" data-auto="${p.id}" data-busy="시작 중…" title="상품 매칭·링크·이미지·글까지 자동으로 만들고, 발행 전 확인만 하면 돼요">⚡ 자동으로 만들기</button>
        </div>
      </div>
    </div></div>`;
}

const METRICS = [['likes', '좋아요'], ['replies', '댓글'], ['reposts', '리포스트']];
const SORT_KEY = 'ta.threads.sort.v2';
const getSort = () => { try { return localStorage.getItem(SORT_KEY) || 'recent'; } catch { return 'recent'; } };
const setSort = (v) => { try { localStorage.setItem(SORT_KEY, v); } catch { /* 무시 */ } };
const SOURCES = [['threads', 'Threads'], ['instagram', 'Instagram']];
const filterSummary = (f) => [(f.sources || ['threads', 'instagram']).map((x) => (x === 'instagram' ? 'Instagram' : 'Threads')).join('+'), `게시 7~${f.days}일 전`, ...METRICS.filter(([k]) => f[k].on).map(([k, l]) => `${l} ${n(f[k].min)}+`)].join(' · ');

/**
 * 만들기 화면: 지금 가장 핫한 쇼핑 스레드 상품 TOP 5 (서버 핫 점수 알고리즘)
 */
export async function mountHot(el) {
  el.innerHTML = `
    <div class="card-head" style="gap:8px;flex-wrap:wrap"><div><h2>🔥 지금 가장 핫한 상품 TOP 5</h2><div class="hint" id="hotStatus">게시 7~90일 된 쇼핑 게시물(Threads·Instagram 중 필터에서 고른 곳) 중 반응이 빠르게 몰렸고 사진에 상품 실물이 보이는 글만 골랐어요.</div></div>
      <a class="btn sm" href="#/threads">인기 탭에서 더 보기</a></div>
    <div id="hotList"><div class="skeleton"></div></div>`;
  // 기다리지 않고 지금 확인된 글부터 보여주고, 사진 확인 중인 글이 있으면 잠시 뒤 다시 불러온다
  const [hot, st] = await Promise.all([api.get('/threads/hot?limit=5&wait=0'), api.get('/threads/status').catch(() => null)]);
  mountHot._tries = (mountHot._tries || 0);
  if (hot.checking && mountHot._tries < 3 && el.isConnected) { mountHot._tries += 1; setTimeout(() => { if (el.isConnected) mountHot(el); }, 8000); } else mountHot._tries = 0;
  const ls = st?.last_success;
  if (ls) el.querySelector('#hotStatus').textContent = `게시 7~90일 된 쇼핑 게시물(Threads·Instagram 중 필터에서 고른 곳) 중 반응이 빠르게 몰렸고 사진에 상품 실물이 보이는 글만 골랐어요 · 마지막 수집 ${dt(ls.finished_at)}${ls.trigger === 'schedule' ? ' (자동)' : ''}`;
  if (hot.checking) el.querySelector('#hotStatus').textContent += ` · 사진 확인 중인 글 ${hot.checking}개는 곧 반영돼요`;
  const list = el.querySelector('#hotList');
  list.innerHTML = hot.items.length ? `<div class="stack" style="gap:10px">${hot.items.map((p, i) => {
    const thumb = p.media?.[0]?.thumb || (p.media?.[0]?.type === 'image' ? p.media[0].url : null);
    return `<div class="hot-item">
      <div class="hot-rank">${i + 1}</div>
      ${thumb ? `<img class="hot-thumb" src="${esc(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div class="hot-thumb"></div>'}
      <div style="min-width:0;flex:1">
        <div class="hot-text">${esc(p.text || '(본문 없음)')}</div>
        <div class="metrics">${platBadge(p)}<span>@${esc(p.username || '')}</span><span>♥ <b>${n(p.like_count)}</b></span><span>💬 <b>${n(p.reply_count)}</b></span>${p.platform === 'instagram' ? (p.view_count != null ? `<span>▶ <b>${n(p.view_count)}</b></span>` : '') : `<span>↻ <b>${n(p.repost_count)}</b></span>`}</div>
        <div class="chips" style="margin-top:4px">${p.hot_reasons.map((r) => `<span class="badge">${esc(r)}</span>`).join('')}</div>
        <div class="row" style="margin-top:6px">${p.url ? `<a class="btn sm" href="${esc(p.url)}" target="_blank" rel="noopener">${icon('ext')}원본</a>` : ''}<button type="button" class="btn sm" data-pick="${p.id}" data-busy="준비 중…">직접 만들기</button><button type="button" class="btn sm primary" data-auto="${p.id}" data-busy="시작 중…" title="상품 매칭·링크·이미지·글까지 자동으로 만들고, 발행 전 확인만 하면 돼요">⚡ 자동으로 만들기</button></div>
      </div></div>`;
  }).join('')}</div>`
    : empty('추천할 핫한 상품이 아직 없어요.', st?.provider ? '서버가 주기적으로 자동 수집해요. 인기 탭에서 "지금 수집"을 눌러도 돼요.' : 'API 연결에서 TikHub를 연결하면 자동으로 수집돼요.');
  list.addEventListener('click', (e) => {
    const a = e.target.closest('[data-auto]');
    if (a) { autoStart(a, a.dataset.auto); return; }
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    busy(b, async () => {
      try { const r = await api.post('/products', { post_id: Number(b.dataset.pick) }); location.hash = `#/create/${r.product.id}/match`; } catch (x) { toast(x.message, 'bad'); }
    });
  });
}

/**
 * 인기 탭: 트렌드 키워드 + 상품명 검색 + 저장 필터, 1페이지 20개, 기본 최신순
 */
export async function mountPopular(el) {
  let filter = (await api.get('/threads/filter')).filter;
  let sort = getSort();
  let q = '';
  let page = 1;
  let polling = null;

  el.innerHTML = `
    <div class="card-head" style="gap:8px;flex-wrap:wrap"><div><h2>인기 쇼핑 게시물 검색</h2><div class="hint" id="popStatus">수집 상태 확인 중…</div></div>
      <button class="btn sm" id="collect" data-busy="수집 중…">${icon('refresh')}지금 수집</button></div>
    <div id="popAlert"></div>
    <div id="trends" style="margin-bottom:10px"></div>
    <form id="searchForm" class="row" style="gap:8px;flex-wrap:nowrap">
      <input class="input" id="pq" placeholder="상품명" style="flex:1;min-width:0" autocomplete="off" enterkeyhint="search">
      <button class="btn primary" data-busy="검색 중…">${icon('search')}검색</button>
      <button type="button" class="btn" id="openFilter" title="검색 필터 설정">${icon('filter')}필터</button>
    </form>
    <div class="hint" id="filterSummary" style="margin:8px 0 10px"></div>
    <div class="row between" style="margin-bottom:10px;gap:8px;flex-wrap:wrap">
      <b id="resultHead">검색 결과</b>
      <div class="seg" id="sort">${[['recent', '최신'], ['likes', '좋아요'], ['replies', '댓글'], ['reposts', '리포스트']].map(([k, l]) => `<button type="button" data-sort="${k}" class="${sort === k ? 'active' : ''}">${l}</button>`).join('')}</div>
    </div>
    <div id="list"></div>
    <div class="row" id="pager" style="justify-content:center;gap:10px;margin-top:12px"></div>`;

  const showSummary = () => { el.querySelector('#filterSummary').textContent = `적용 중인 필터: ${filterSummary(filter)}`; };
  showSummary();

  function openFilter() {
    const m = modal(`
      <h2 style="margin:0 0 4px">검색 필터</h2>
      <p class="hint" style="margin:0 0 14px">같은 상품이 너무 가까운 시기에 겹치지 않도록 게시된 지 7일이 지난 글만 보여줘요. 기간은 항상 적용되고, 체크한 항목은 모두 만족(AND)해야 해요. 좋아요·댓글·리포스트 중 최소 1개는 체크해야 해요. 저장하면 이후 추천·검색에 계속 사용돼요.</p>
      <form class="stack" style="gap:12px">
        <div class="row" style="gap:10px;align-items:center;flex-wrap:wrap"><label style="width:96px;flex-shrink:0"><b>끌어올 곳</b></label>
          <div class="acc-pick">${SOURCES.map(([k, l]) => `<label><input type="checkbox" name="src" value="${k}" ${(filter.sources || ['threads', 'instagram']).includes(k) ? 'checked' : ''}>${l}</label>`).join('')}</div>
          <span class="hint" style="flex-basis:100%">고른 곳에서 인기 쇼핑 게시물을 수집하고, 추천·검색에도 그곳 글만 보여줘요. 인스타그램은 수집 키워드를 해시태그로 찾아요(예: 쿠팡 추천템 → #쿠팡추천템). 인스타그램에는 리포스트 수가 없어 리포스트 조건을 켜면 빠져요.</span></div>
        <div class="row" style="gap:10px;align-items:center"><label style="width:96px;flex-shrink:0"><b>기간</b></label>
          <select class="input" name="days" style="width:auto">${[14, 30, 60, 90].map((d) => `<option value="${d}" ${filter.days === d ? 'selected' : ''}>7일 전 ~ ${d}일 전</option>`).join('')}</select></div>
        ${METRICS.map(([k, label]) => `<div class="row" style="gap:10px;align-items:center">
          <label class="row" style="gap:6px;width:96px;flex-shrink:0;cursor:pointer"><input type="checkbox" name="on_${k}" ${filter[k].on ? 'checked' : ''}><b>${label}</b></label>
          <input class="input" type="number" min="0" step="1" inputmode="numeric" name="min_${k}" value="${filter[k].min}" style="width:120px" ${filter[k].on ? '' : 'disabled'}>
          <span class="hint">개 이상</span></div>`).join('')}
        <div class="fout"></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>취소</button><button class="btn primary" data-busy="저장 중…">저장</button></div>
      </form>`);
    const form = m.el.querySelector('form');
    form.querySelectorAll('[name=src]').forEach((cb) => {
      cb.onchange = () => { if (![...form.querySelectorAll('[name=src]')].some((x) => x.checked)) { cb.checked = true; toast('Threads·Instagram 중 하나는 꼭 선택해야 해요.', 'bad'); } };
    });
    METRICS.forEach(([k]) => {
      const cb = form.querySelector(`[name=on_${k}]`);
      cb.onchange = () => {
        if (!METRICS.some(([x]) => form.querySelector(`[name=on_${x}]`).checked)) { cb.checked = true; toast('좋아요·댓글·리포스트 중 하나는 꼭 선택해야 해요.', 'bad'); }
        form.querySelector(`[name=min_${k}]`).disabled = !cb.checked;
      };
    });
    form.onsubmit = (e) => {
      e.preventDefault();
      const next = { days: Number(form.days.value), sources: [...form.querySelectorAll('[name=src]:checked')].map((x) => x.value) };
      METRICS.forEach(([k]) => { next[k] = { on: form.querySelector(`[name=on_${k}]`).checked, min: Number(form.querySelector(`[name=min_${k}]`).value || 0) }; });
      busy(e.submitter, async () => {
        try {
          filter = (await api.put('/threads/filter', { filter: next })).filter;
          m.close();
          showSummary();
          toast(`필터를 저장했어요. 다음 수집부터 ${filter.sources.map((x) => (x === 'instagram' ? 'Instagram' : 'Threads')).join('·')}에서 끌어와요.`);
          page = 1;
          await loadList();
          loadTrends();
        } catch (x) { form.querySelector('.fout').innerHTML = errorBox(x); }
      });
    };
  }

  const statusEl = el.querySelector('#popStatus');
  const alertEl = el.querySelector('#popAlert');
  async function loadStatus() {
    const s = await api.get('/threads/status');
    const ls = s.last_success;
    const lf = s.last_failure;
    const failedNewer = lf && (!ls || lf.id > ls.id);
    statusEl.innerHTML = s.running ? '수집 중이에요…'
      : ls ? `마지막 수집 ${dt(ls.finished_at)}${ls.trigger === 'schedule' ? ' (자동)' : ''} · 게시물 ${n(ls.fetched_count)}건${ls.status === 'partial' ? ' · <span style="color:var(--warn)">일부 키워드 실패</span>' : ''}` : '아직 수집 기록이 없어요. TikHub가 연결되어 있으면 자동으로 수집돼요.';
    alertEl.innerHTML = !s.provider ? `<div class="alert warn" style="margin-bottom:10px"><b>수집 공급자가 연결되어 있지 않아요.</b>TikHub를 연결하세요. <a href="#/connections">API 연결 →</a></div>`
      : failedNewer ? `<div class="alert bad" style="margin-bottom:10px"><b>최근 수집 실패 · ${dt(lf.finished_at || lf.started_at)}</b>${esc(lf.error_message || '')}</div>` : '';
    if (s.running && !polling) polling = setInterval(async () => { const st = await api.get('/threads/status'); if (!st.running) { clearInterval(polling); polling = null; loadStatus(); loadList(); } }, 4000);
  }

  const listEl = el.querySelector('#list');
  const pagerEl = el.querySelector('#pager');
  async function loadList() {
    const qs = new URLSearchParams({ sort, page, page_size: 20, ...(q ? { q } : {}) });
    try {
      const r = await api.get(`/threads/search?${qs}`);
      page = r.page;
      el.querySelector('#resultHead').innerHTML = `검색 결과 <span class="faint" style="font-weight:400">${n(r.total)}건 · ${r.page}/${r.pages}페이지${q ? ` · “${esc(q)}”` : ''}</span>`;
      const dg = r.diagnostics;
      const why = dg ? `<div class="hint" style="text-align:left;max-width:520px;margin:10px auto 0;line-height:1.7">
          수집된 게시물 ${n(dg.total)}건 중 쇼핑 글 ${n(dg.shopping)}건 · 그중 게시 7~${filter.days}일 전 ${n(dg.in_period)}건${dg.too_recent ? ` (최근 7일 글 ${n(dg.too_recent)}건은 겹침 방지로 제외)` : ''}<br>
          ${dg.in_period === 0 && dg.total ? '→ 기간 안의 쇼핑 글이 없어요. 필터에서 기간을 늘려 보세요. 새로 수집한 글은 7일이 지나면 추천에 나와요.' : '→ 필터의 최소 수치를 낮추면 더 많은 글이 나와요.'}</div>` : '';
      const vz = r.visual || {};
      const viewNote = vz.checking || vz.hidden ? `<div class="hint" style="margin-bottom:8px">사진에 상품 실물이 보이는 글만 보여줘요${vz.hidden ? ` · 상자·포장만 보이거나 상품을 알 수 없는 글 ${n(vz.hidden)}건 제외` : ''}${vz.checking ? ` · ${n(vz.checking)}건은 사진 확인 중(잠시 후 새로고침)` : ''}</div>` : '';
      listEl.innerHTML = viewNote + (r.items.length ? `<div class="grid grid-2">${r.items.map(postCard).join('')}</div>` : empty('조건에 맞는 게시물이 없어요.', q ? '상품명을 바꾸거나 필터 기준을 낮춰 보세요.' : '') + why);
      pagerEl.innerHTML = r.pages > 1 ? `<button type="button" class="btn sm" data-pg="${page - 1}" ${page <= 1 ? 'disabled' : ''}>이전</button><span class="hint">${page} / ${r.pages}</span><button type="button" class="btn sm" data-pg="${page + 1}" ${page >= r.pages ? 'disabled' : ''}>다음</button>` : '';
    } catch (x) { listEl.innerHTML = errorBox(x); pagerEl.innerHTML = ''; }
  }

  async function loadTrends() {
    const box = el.querySelector('#trends');
    try {
      const t = (await api.get('/threads/trends')).items;
      box.innerHTML = t.length ? `<div class="hint" style="margin-bottom:6px">📈 최근 14일 트렌드 키워드 <span class="faint">(누르면 검색)</span></div>
        <div class="chips">${t.map((x) => `<button type="button" class="pchip ${q === x.word ? 'on' : ''}" data-trend="${esc(x.word)}" title="${x.posts}개 글">${esc(x.word)}</button>`).join('')}</div>` : '';
      box.querySelectorAll('[data-trend]').forEach((b) => { b.onclick = () => { q = q === b.dataset.trend ? '' : b.dataset.trend; el.querySelector('#pq').value = q; page = 1; loadTrends(); loadList(); }; });
    } catch { box.innerHTML = ''; }
  }
  el.querySelector('#searchForm').onsubmit = (e) => { e.preventDefault(); q = el.querySelector('#pq').value.trim(); page = 1; busy(e.submitter, async () => { await loadList(); loadTrends(); }); };
  el.querySelector('#openFilter').onclick = openFilter;
  pagerEl.addEventListener('click', (e) => { const b = e.target.closest('[data-pg]'); if (!b || b.disabled) return; page = Number(b.dataset.pg); loadList().then(() => el.scrollIntoView({ behavior: 'smooth', block: 'start' })); });
  el.querySelectorAll('[data-sort]').forEach((b) => { b.onclick = () => { sort = b.dataset.sort; setSort(sort); page = 1; el.querySelectorAll('[data-sort]').forEach((x) => x.classList.toggle('active', x === b)); loadList(); }; });
  el.querySelector('#collect')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api.run('/threads/collect', {});
      toast(r.run.status === 'success' ? `수집 완료: 게시물 ${r.run.fetched_count}건` : `수집 ${r.run.status === 'partial' ? '일부 실패' : '실패'}: ${r.run.error_message || ''}`, r.run.status === 'success' ? '' : 'bad');
    } catch (x) { alertEl.innerHTML = errorBox(x); }
    await loadStatus();
    page = 1;
    await loadList();
  }));
  listEl.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-auto]');
    if (a) { autoStart(a, a.dataset.auto); return; }
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    busy(b, async () => {
      try {
        const r = await api.post('/products', { post_id: Number(b.dataset.pick) });
        location.hash = `#/create/${r.product.id}/match`;
      } catch (x) { toast(x.message, 'bad'); }
    });
  });

  await Promise.all([loadStatus(), loadList(), loadTrends()]);
  return () => polling && clearInterval(polling);
}

export async function render({ el, setTitle }) {
  setTitle('인기 쇼핑 게시물');
  el.innerHTML = `
    <div class="page-head"><div><h1>인기 쇼핑 게시물</h1><p>Threads·Instagram에서 트렌드 키워드와 검색 조건에 맞는 쇼핑 게시물을 최신순으로 20개씩 보여줘요. 서버가 주기적으로 자동 수집하고, 다이소 상품은 제외돼요.</p></div></div>
    <div class="card" id="popular"></div>`;
  return mountPopular(el.querySelector('#popular'));
}
