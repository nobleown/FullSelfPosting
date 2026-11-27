import { api, esc, dt, ago, n, errorBox, busy, toast, empty, icon, statusBadge } from '../core.js';

const REASON_LABEL = {
  NO_TIMESTAMP: '게시 시각 없음', OLDER_THAN_WINDOW: '기간 밖', FUTURE_TIMESTAMP: '시각 오류', EXCLUDED_TERM: '다이소 등 제외어',
  NOT_SHOPPING: '쇼핑 신호 없음', METRICS_MISSING: '지표 누락', LOW_LIKES: '좋아요 미달', LOW_REPLIES: '댓글 미달', LOW_REPOSTS: '리포스트 미달',
};

function postCard(p, rejected) {
  const thumb = p.media?.[0]?.thumb || (p.media?.[0]?.type === 'image' ? p.media[0].url : null);
  return `<div class="card post-card">
    <div class="post">
      ${thumb ? `<img class="thumb" src="${esc(thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div class="thumb"></div>'}
      <div class="stack" style="gap:6px;min-width:0">
        <div class="row" style="gap:6px"><b style="font-size:13px">@${esc(p.username || '알 수 없음')}</b><span class="faint" style="font-size:12px">${dt(p.posted_at)}</span></div>
        ${p.url ? `<a class="text" href="${esc(p.url)}" target="_blank" rel="noopener" style="color:inherit" title="원본 게시물 열기">${esc(p.text || '(본문 없음)')}</a>` : `<div class="text">${esc(p.text)}</div>`}
        <div class="metrics"><span>♥ <b>${n(p.like_count)}</b></span><span>💬 <b>${n(p.reply_count)}</b></span><span>↻ <b>${n(p.repost_count)}</b></span>
          ${p.metrics_source ? `<span class="faint">출처 ${esc(p.metrics_source)} · ${ago(p.observed_at)} 관측</span>` : '<span class="faint">지표 미제공</span>'}</div>
        ${rejected ? `<div class="chips">${p.reject_reasons.map((r) => `<span class="badge bad" title="${esc(r.detail || '')}">${esc(r.label)}${r.detail ? ` · ${esc(r.detail)}` : ''}</span>`).join('')}</div>`
    : `<div class="chips">${p.shopping_signals.slice(0, 4).map((s) => `<span class="badge">${esc(s)}</span>`).join('')}</div>`}
        <div class="row" style="margin-top:2px">
          ${p.url ? `<a class="btn sm" href="${esc(p.url)}" target="_blank" rel="noopener">${icon('ext')}원본</a>` : ''}
          ${rejected ? '' : `<button class="btn sm primary" data-pick="${p.id}">이 상품 작업하기</button>`}
          <span class="faint mono" style="font-size:11px">ID ${esc(p.remote_id)}</span>
        </div>
      </div>
    </div></div>`;
}

export async function render({ el, setTitle }) {
  setTitle('인기 쇼핑 스레드');
  let tab = 'accepted';
  let sort = 'likes';
  let polling = null;

  el.innerHTML = `
    <div class="page-head"><div><h1>인기 쇼핑 스레드</h1><p>최근 7일, 반응이 높은 쇼핑 게시물을 게시물 단위로 평가합니다. 다이소 상품은 제외됩니다.</p></div>
      <button class="btn primary" id="collect" data-busy="수집 중…">${icon('refresh')}지금 수집</button></div>
    <div id="status"></div>
    <div class="card">
      <div class="card-head"><h2>원문 URL로 진단</h2><span class="hint">조건을 충족하는데 누락된 게시물이 있으면 주소를 넣어 정확한 제외 이유를 확인하세요.</span></div>
      <form class="row" id="inspect"><input class="input" id="url" placeholder="https://www.threads.com/@계정/post/코드" style="flex:1;min-width:200px"><button class="btn" data-busy="조회 중…">진단</button></form>
      <div id="inspectOut" style="margin-top:10px"></div>
    </div>
    <div class="card">
      <div class="row between" style="margin-bottom:6px">
        <div class="tabs" style="margin:0;border:0"><button data-tab="accepted" class="active">채택</button><button data-tab="rejected">제외됨 (원인)</button></div>
        <div class="seg" id="sort"><button data-sort="likes" class="active">좋아요</button><button data-sort="replies">댓글</button><button data-sort="recent">최신</button></div>
      </div>
      <div id="list"></div>
    </div>`;

  const statusEl = el.querySelector('#status');
  async function loadStatus() {
    const s = await api.get('/threads/status');
    const ls = s.last_success;
    const lf = s.last_failure;
    const failedNewer = lf && (!ls || lf.id > ls.id);
    const sum = ls?.rejection_summary?.reasons || {};
    statusEl.innerHTML = `
      ${!s.provider ? `<div class="alert warn" style="margin-bottom:14px"><b>수집 공급자가 연결되어 있지 않습니다.</b>TikHub(반응 지표 포함) 또는 키워드 검색 권한이 있는 Threads API를 연결하세요. <a href="#/connections">API 연결 →</a></div>` : ''}
      ${s.provider === 'threads' ? '<div class="alert info" style="margin-bottom:14px">Threads 공식 키워드 검색은 타인 게시물의 좋아요·댓글 수를 제공하지 않아 지표 기준을 판정할 수 없습니다. 정확한 인기 게시물 수집에는 TikHub 연결이 필요합니다.</div>' : ''}
      ${failedNewer ? `<div class="alert bad" style="margin-bottom:14px"><b>최근 수집 실패 · ${dt(lf.finished_at || lf.started_at)}</b>${esc(lf.error_message || '')}<div class="code">${esc(lf.error_code || '')}</div></div>` : ''}
      <div class="grid grid-4" style="margin-bottom:14px">
        <div class="card stat"><span class="label">상태</span><span class="value" style="font-size:18px">${s.running ? statusBadge('running', '수집 중') : failedNewer ? statusBadge('failed', '최근 실패') : ls ? statusBadge(ls.status, ls.status === 'success' ? '정상' : '일부 실패') : '<span class="badge">기록 없음</span>'}</span><span class="sub">${s.provider ? `공급자 ${esc(s.provider)}` : ''}</span></div>
        <div class="card stat"><span class="label">마지막 성공 수집</span><span class="value" style="font-size:16px">${ls ? dt(ls.finished_at) : '-'}</span><span class="sub">${ls ? `${ls.trigger === 'auto' ? '자동(최초 연결)' : '수동'} · 키워드 ${ls.keywords.length}개` : ''}</span></div>
        <div class="card stat"><span class="label">조회 / 채택</span><span class="value">${ls ? `${n(ls.fetched_count)} / ${n(ls.accepted_count)}` : '-'}</span><span class="sub">제외 ${ls ? n(ls.rejected_count) : 0}건</span></div>
        <div class="card stat"><span class="label">주요 제외 원인</span><span class="sub" style="font-size:12.5px;color:var(--text)">${Object.entries(sum).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, v]) => `${REASON_LABEL[k] || k} ${v}`).join(' · ') || '-'}</span></div>
      </div>`;
    if (s.running && !polling) polling = setInterval(async () => { const st = await api.get('/threads/status'); if (!st.running) { clearInterval(polling); polling = null; loadStatus(); loadList(); } }, 4000);
  }

  const listEl = el.querySelector('#list');
  async function loadList() {
    const r = await api.get(`/threads/posts?status=${tab}&sort=${sort}`);
    listEl.innerHTML = r.items.length
      ? `<div class="grid grid-2">${r.items.map((p) => postCard(p, tab === 'rejected')).join('')}</div>`
      : empty(tab === 'accepted' ? '채택된 게시물이 없습니다.' : '제외된 게시물이 없습니다.', tab === 'accepted' ? '수집을 실행하거나 제외됨 탭에서 원인을 확인하세요.' : '');
  }

  el.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { tab = b.dataset.tab; el.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('active', x === b)); loadList(); }; });
  el.querySelectorAll('[data-sort]').forEach((b) => { b.onclick = () => { sort = b.dataset.sort; el.querySelectorAll('[data-sort]').forEach((x) => x.classList.toggle('active', x === b)); loadList(); }; });
  el.querySelector('#collect').onclick = (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api.post('/threads/collect', {});
      toast(r.run.status === 'success' ? `수집 완료: 채택 ${r.run.accepted_count}건 / 조회 ${r.run.fetched_count}건` : `수집 ${r.run.status === 'partial' ? '일부 실패' : '실패'}: ${r.run.error_message || ''}`, r.run.status === 'success' ? '' : 'bad');
    } catch (x) { statusEl.insertAdjacentHTML('afterbegin', errorBox(x)); }
    await loadStatus();
    await loadList();
  });
  el.querySelector('#inspect').onsubmit = (e) => {
    e.preventDefault();
    const out = el.querySelector('#inspectOut');
    busy(e.submitter, async () => {
      try {
        const r = await api.post('/threads/inspect', { url: el.querySelector('#url').value });
        const ok = r.evaluation.status === 'accepted';
        out.innerHTML = `<div class="alert ${ok ? 'ok' : 'warn'}"><b>${ok ? '조건 충족 — 채택 목록에 추가되었습니다.' : '제외 대상입니다.'}</b>
          ${ok ? '' : `<ul>${r.evaluation.reasons.map((x) => `<li>${esc(x.label)}${x.detail ? ` (${esc(x.detail)})` : ''}</li>`).join('')}</ul>`}</div>${postCard(r.post, !ok)}`;
        loadList();
      } catch (x) { out.innerHTML = errorBox(x); }
    });
  };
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
