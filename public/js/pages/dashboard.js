import { api, esc, dt, ago, n, won, statusBadge, STAGES, empty } from '../core.js';

export async function render({ el, setTitle }) {
  setTitle('대시보드');
  const d = await api.get('/dashboard');
  const c = d.collection;
  const notConnected = d.connections.filter((x) => !x.configured || x.status !== 'connected');
  const jobsRunning = d.active_jobs.length;
  const pubsScheduled = (d.publications.scheduled || 0) + (d.publications.waiting_media || 0) + (d.publications.publishing || 0);
  const cp = d.coupang_30d || {};
  const attention = (d.jobs.needs_review || 0) + (d.jobs.partial_failed || 0) + (d.publications.failed || 0) + (d.publications.verify_needed || 0) + (d.publications.comment_failed || 0);

  el.innerHTML = `
  <div class="page-head"><div><h1>오늘의 작업 현황</h1><p>수집 → 매칭 → 제작 → 예약까지 한 화면에서 확인하세요.</p></div>
    <a class="btn primary" href="#/create">쇼핑 스레드 만들기</a></div>

  ${notConnected.length ? `<div class="alert warn" style="margin-bottom:14px"><b>연결이 필요한 API ${notConnected.length}개</b>
    ${notConnected.map((x) => `${esc(x.label)} ${statusBadge(x.status, x.configured ? (x.status === 'error' ? '오류' : '테스트 필요') : '미연결')}`).join(' · ')}
    <div style="margin-top:6px"><a href="#/connections">API 연결로 이동 →</a></div></div>` : ''}

  <div class="grid grid-4">
    <div class="card stat"><span class="label">수집된 인기 게시물</span><span class="value">${n(c.accepted)}</span>
      <span class="sub">제외 ${n(c.rejected)}건 · ${c.last_success ? `마지막 성공 ${ago(c.last_success.finished_at)}` : '성공 기록 없음'}</span></div>
    <div class="card stat"><span class="label">제작 진행 중</span><span class="value">${n(jobsRunning)}</span><span class="sub">완료 ${n(d.jobs.completed || 0)} · 실패 ${n(d.jobs.failed || 0)}</span></div>
    <div class="card stat"><span class="label">예약된 게시</span><span class="value">${n(pubsScheduled)}</span><span class="sub">게시 완료 ${n(d.publications.published || 0)}</span></div>
    <div class="card stat"><span class="label">확인 필요</span><span class="value" style="color:${attention ? 'var(--warn)' : 'inherit'}">${n(attention)}</span><span class="sub">최근 30일 제작비 ${won(d.cost_30d_krw)}</span></div>
  </div>

  <div class="card" style="margin-top:14px">
    <div class="card-head"><h2>쿠팡 성과</h2><span class="hint">최근 ${cp.days || 30}일 · 스레드·인스타그램·페이스북 통합</span><a class="btn sm" href="#/insights">성과 보기</a></div>
    <div class="grid grid-4">
      ${[['클릭', n(cp.clicks), 'clicks'], [cp.purchases_source === 'site' ? '구매건수 (사이트 기준)' : '구매건수 (추정)', n(cp.purchases), 'purchases'], ['합산금액', won(cp.gmv), 'gmv'], ['클릭율', cp.ctr == null ? '—' : `${cp.ctr}%`, 'ctr'], ['수익', won(cp.commission), 'commission']].map(([l, v, k]) => `<div class="stat" data-metric="${k}" role="button" tabindex="0" title="클릭하면 세부분석" style="cursor:pointer"><span class="label">${l} ›</span><span class="value" style="font-size:20px">${v}</span></div>`).join('')}
    </div>
    <div id="metric-detail" hidden style="margin-top:12px"></div>
  </div>

  <div class="grid grid-2" style="margin-top:14px">
    <div class="card">
      <div class="card-head"><h2>수집 상태</h2><a class="btn sm" href="#/discover">상품 발굴</a></div>
      <dl class="kv">
        <dt>데이터 공급자</dt><dd>${c.provider ? esc(c.provider === 'tikhub' ? 'TikHub (반응 지표 포함)' : 'Threads 공식 키워드 검색 (지표 미제공)') : '<span class="badge bad">미연결</span>'}</dd>
        <dt>마지막 성공</dt><dd>${c.last_success ? `${dt(c.last_success.finished_at)} · 채택 ${n(c.last_success.accepted_count)}/${n(c.last_success.fetched_count)}` : '-'}</dd>
        <dt>마지막 실패</dt><dd>${c.last_failure ? `${dt(c.last_failure.finished_at || c.last_failure.started_at)} · <span class="mono">${esc(c.last_failure.error_code)}</span>` : '-'}</dd>
      </dl>
    </div>
    <div class="card">
      <div class="card-head"><h2>단계별 상품</h2></div>
      <div class="grid grid-3">
        ${STAGES.map((s) => `<a class="stat" href="#/drafts" style="color:inherit"><span class="label">${s.label}</span><span class="value" style="font-size:20px">${n(d.products[s.id] || 0)}</span></a>`).join('')}
      </div>
    </div>
  </div>

  <div class="grid grid-2" style="margin-top:14px">
    <div class="card">
      <div class="card-head"><h2>진행 중인 제작</h2></div>
      ${d.active_jobs.length ? `<div class="stack">${d.active_jobs.map((j) => `<a class="row between" href="#/create/${j.product_id}/media" style="color:inherit"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(j.title)}</span>${statusBadge('running', j.status_label)}</a>`).join('')}</div>` : empty('진행 중인 제작이 없습니다.')}
    </div>
    <div class="card">
      <div class="card-head"><h2>다가오는 예약</h2><a class="btn sm" href="#/schedule">전체</a></div>
      ${d.upcoming.length ? `<div class="stack">${d.upcoming.map((p) => `<div class="row between"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(p.title)}</span><span class="muted num">${dt(p.scheduled_at)}</span></div>`).join('')}</div>` : empty('예약된 게시가 없습니다.')}
    </div>
  </div>`;

  const METRIC = { clicks: ['클릭', (x) => n(x.clicks)], purchases: ['구매건수', (x) => n(x.purchases || 0)], gmv: ['합산금액', (x) => won(x.gmv)], commission: ['수익', (x) => won(x.commission)], ctr: ['클릭율', (x) => n(x.clicks)] };
  const tbl = (head, rows) => `<div class="table-wrap"><table class="table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  el.querySelectorAll('[data-metric]').forEach((b) => { const open = () => { const key = b.dataset.metric; const [label, fmt] = METRIC[key] || METRIC.clicks; const box = el.querySelector('#metric-detail');
    box.innerHTML = `<h3>${label} 세부분석 <span class="hint">최근 ${cp.days || 30}일 · 스레드·인스타그램·페이스북·기존 통합${key === 'purchases' ? (cp.purchases_source === 'site' ? ` · 구매건수 ${n(cp.purchases)}건은 쿠팡파트너스 사이트 기준 · 입력 ${dt(cp.purchases_override?.updated_at)} · 아래 채널별·날짜별은 리포트 행 기준 추정` : ' · 쿠팡 리포트 행 기준 추정(주문번호가 제공되지 않아 같은 주문의 복수 상품은 1건으로 셀 수 있어요)') : ''}${key === 'ctr' ? ` · 클릭율 ${cp.ctr == null ? '—' : `${cp.ctr}%`} (조회 ${n(cp.views)} 대비 클릭 ${n(cp.clicks)}; 플랫폼별 조회는 수집되지 않아 플랫폼별 클릭으로 보여줘요)` : ''}</span></h3>
      ${tbl(['채널', '채널 아이디(subId)', label, '클릭', '구매건수', '합산금액', '수익'], (cp.by_channel || []).map((x) => [esc(x.label || x.sub_id || ''), `<span class="mono">${esc(x.sub_id || '')}</span>`, fmt(x), n(x.clicks), n(x.purchases || 0), won(x.gmv), won(x.commission)]))}
      <h3 style="margin-top:12px">날짜별 추이 <span class="hint">최근 14일</span></h3>
      ${tbl(['날짜(KST)', '클릭', '구매건수', '합산금액', '수익'], (cp.detail_daily || []).map((day) => [esc(day.date), n(day.totals.clicks), n(day.totals.purchases || 0), won(day.totals.gmv), won(day.totals.commission)]))}`;
    box.hidden = false; }; b.onclick = open; b.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }; });
}
