import { api, esc, dt, n, won, errorBox, busy, toast, empty } from '../core.js';

const PERIODS = [[7, '7일'], [30, '30일'], [90, '90일']];

export async function render({ el, setTitle }) {
  setTitle('성과');
  let days = 30;
  try { days = Number(localStorage.getItem('ta.insights.days')) || 30; } catch { /* 기본값 */ }

  async function load(data) {
    let d = data;
    if (!d) {
      el.innerHTML = '<div class="card"><div class="skeleton"></div><div class="skeleton" style="margin-top:10px"></div></div>';
      try { d = await api.get(`/insights?days=${days}`); } catch (x) { el.innerHTML = errorBox(x); return; }
    }
    const t = d.totals;
    const noPerm = d.permissions.filter((p) => p.insights === 'missing_permission');
    const badToken = d.permissions.filter((p) => p.insights === 'token_error');
    const why = (list) => list.map((p) => `<div class="hint" style="margin-top:6px">${esc(p.display)} · 마지막 확인 ${p.checked_at ? dt(p.checked_at) : '—'}${p.error ? ` · Meta 응답: <span class="mono">${esc(p.error)}</span>` : ''}</div>`).join('');
    const ctr = t.views ? `${Math.round((t.clicks / t.views) * 1000) / 10}%` : '—';
    const cp = d.coupang || {};
    const cpNote = cp.synced ? `<p class="hint" style="margin:10px 0 0">클릭·주문은 쿠팡파트너스 리포트의 상품별 수치예요. 쿠팡은 글 단위로 알려주지 않아서, 같은 상품·같은 채널 아이디 링크의 클릭을 글이 올라간 날부터 그 상품을 다시 올리기 전날까지 그 글에 세요. 리포트는 보통 하루 늦게 반영돼요.
      ${cp.channel_clicks > (t.clicks || 0) ? ` 이 기간 채널 전체 클릭 ${n(cp.channel_clicks)}번 중 ${n(t.clicks)}번이 글에 연결됐어요(나머지는 글 올리기 전 클릭이거나 글에 없는 상품).` : ''} · 받은 때 ${dt(cp.fetched_at)}</p>` : '';
    const clickCell = (p) => `${n(p.clicks)}${p.coupang_shared ? `<div class="hint">같은 날 같은 상품 글 ${p.coupang_shared}개 합계</div>` : ''}${(p.channel_stats || []).length ? `<div class="hint">${p.channel_stats.map((c) => `${esc(c.label || c.sub_id)} ${n(c.clicks)}`).join(' · ')}</div>` : ''}`;
    const chanName = (x) => `${esc(x.label || x.sub_id || '')}`;
    const chanTable = (list, withTotal = false) => { const rows = list.map((x) => [chanName(x), `<span class="mono">${esc(x.sub_id || '')}</span>`, n(x.clicks), n(x.purchases || 0), won(x.gmv), won(x.commission)]); if (withTotal && list.length) { const s = (k) => list.reduce((a, x) => a + (x[k] || 0), 0); rows.push(['<b>통합 합계</b>', '', `<b>${n(s('clicks'))}</b>`, `<b>${n(t.purchases)}</b>`, `<b>${won(s('gmv'))}</b>`, `<b>${won(s('commission'))}</b>`]); } return table(['채널', '채널 아이디(subId)', '클릭', '구매건수', '합산금액', '수익'], rows); };
    const METRIC = { clicks: ['클릭', (x) => n(x.clicks)], purchases: ['구매건수', (x) => n(x.purchases || 0)], gmv: ['합산금액', (x) => won(x.gmv)], commission: ['수익', (x) => won(x.commission)], ctr: ['클릭율', (x) => n(x.clicks)] };
    const detailHtml = (key) => { const [label, fmt] = METRIC[key] || METRIC.clicks;
      const plat = (d.by_channel || []).map((x) => [chanName(x), `<span class="mono">${esc(x.sub_id || '')}</span>`, fmt(x), n(x.clicks), n(x.purchases || 0), won(x.gmv), won(x.commission)]);
      const daily = (d.detail_daily || []).map((day) => [esc(day.date), n(day.totals.clicks), n(day.totals.purchases || 0), won(day.totals.gmv), won(day.totals.commission)]);
      return `<div class="card-head"><h2>${label} 세부분석</h2><span class="hint">최근 ${days}일 · 스레드·인스타그램·페이스북·기존 통합${key === 'purchases' ? (t.purchases_source === 'site' ? ` · 구매건수 ${n(t.purchases)}건은 쿠팡파트너스 사이트 기준${t.purchases_override?.period_start ? ` (${esc(t.purchases_override.period_start)}~${esc(t.purchases_override.period_end || '')})` : ''} · 입력 ${dt(t.purchases_override?.updated_at)} · 아래 채널별·날짜별은 리포트 행 기준 추정` : ' · 쿠팡 리포트 행 기준 추정(주문번호가 제공되지 않아 같은 주문의 복수 상품은 1건으로 셀 수 있어요)') : ''}${key === 'ctr' ? ` · 클릭율 ${ctr} (조회 ${n(t.views)} 대비 클릭 ${n(t.clicks)}; 플랫폼별 조회는 수집되지 않아 플랫폼별 클릭으로 보여줘요)` : ''}</span></div>
        <h3>플랫폼별</h3>${table(['채널', '채널 아이디(subId)', label, '클릭', '구매건수', '합산금액', '수익'], plat)}
        <h3 style="margin-top:12px">날짜별 추이</h3>${daily.length ? table(['날짜(KST)', '클릭', '구매건수', '합산금액', '수익'], daily) : empty('아직 데이터가 없어요.')}`; };
    const y = d.yesterday || { by_channel: [], totals: {}, date: '' };
    const trend = d.channel_daily || [];
    const trendCols = [['threads', '스레드'], ['instagram', '인스타'], ['facebook', '페북'], ['legacy', '기존']];
    const trendCell = (day, key) => { const c = (day.by_channel || []).find((x) => x.key === key); return c ? n(c.clicks) : '0'; };
    el.innerHTML = `
      <div class="page-head"><div><h1>성과</h1><p>내가 올린 글의 Threads 반응과 쿠팡 클릭·구매·수익이에요. 상단 합계는 스레드·인스타그램·페이스북 채널과 기존 headbuyer까지 통합한 쿠팡 리포트 기준이에요. 잘 된 콘셉트는 다음 글의 콘셉트 고르기에 자동으로 반영되고, 반응이 좋은 시간은 예약할 때 추천돼요.</p></div>
        <div class="row" style="gap:6px"><div class="seg" id="per">${PERIODS.map(([k, l]) => `<button type="button" data-d="${k}" class="${days === k ? 'active' : ''}">${l}</button>`).join('')}</div>
          <button class="btn" id="refresh" data-busy="가져오는 중…">지금 새로 가져오기</button></div></div>
      ${noPerm.length ? `<div class="alert warn"><b>${noPerm.map((p) => esc(p.display)).join(', ')} 계정은 조회수·반응을 가져올 권한이 없어요.</b>Meta 개발자 앱 → 사용 사례 “Threads API 액세스” → 권한에서 <code>threads_manage_insights</code>를 추가한 뒤, 사용자 토큰 생성기에서 토큰을 다시 발급해 “설정 → Threads 계정 → 수정 → 토큰 교체”로 넣어 주세요. 토큰을 바꾸면 바로 다시 확인해요.${why(noPerm)}</div>` : ''}
      ${badToken.length ? `<div class="alert warn"><b>${badToken.map((p) => esc(p.display)).join(', ')} 계정의 토큰이 만료됐거나 잘못됐어요.</b>Meta 개발자 앱의 사용자 토큰 생성기에서 새 토큰을 발급해 “설정 → Threads 계정 → 수정 → 토큰 교체”로 넣어 주세요.${why(badToken)}</div>` : ''}
      ${!cp.synced ? `<div class="alert info">${cp.has_key ? '쿠팡 리포트를 아직 받지 않았어요. “지금 새로 가져오기”를 누르면 바로 받아서 글별 쿠팡 클릭·구매를 보여줘요.' : '설정 → 연결에서 쿠팡파트너스 키를 넣으면 글별 쿠팡 클릭·구매를 보여줘요.'}</div>` : ''}
      <div class="kpis">${[
        ['게시한 쇼핑글', n(t.posts)], ['조회', n(t.views)], ['좋아요', n(t.likes)], ['댓글', n(t.replies)],
        ['쿠팡 클릭', n(t.clicks), 'clicks'], ['클릭률', ctr, 'ctr'], [t.purchases_source === 'site' ? '구매건수 (사이트 기준)' : '구매건수 (추정)', n(t.purchases), 'purchases'], ['합산금액', won(t.gmv), 'gmv'], ['수익', won(t.commission), 'commission'],
      ].map(([l, v, k]) => `<div class="kpi" ${k ? `data-metric="${k}" role="button" tabindex="0" title="클릭하면 세부분석" style="cursor:pointer"` : ''}><div class="hint">${l}${k ? ' ›' : ''}</div><b>${v}</b></div>`).join('')}</div>
      <div class="card" id="metric-detail" hidden></div>
      <div class="card"><div class="card-head"><h2>구매건수 보정</h2><span class="hint">최근 ${days}일 · 쿠팡파트너스 사이트에서 확인한 정확한 구매건수</span></div>
        <p class="hint" style="margin:0 0 8px">쿠팡 리포트 API에는 주문번호가 없어 행 기준 추정(${n(t.purchases_estimated ?? t.purchases)}건)이 사이트 구매건수와 다를 수 있어요. 사이트에서 확인한 값을 입력하면 홈·성과 구매건수가 그 값으로 표시돼요.${t.purchases_override ? ` 현재 보정값 ${n(t.purchases_override.purchases)}건${t.purchases_override.period_start ? ` · 기준 기간 ${esc(t.purchases_override.period_start)}~${esc(t.purchases_override.period_end || '')}` : ''} · 입력 ${dt(t.purchases_override.updated_at)}` : ''}</p>
        <div class="row" style="gap:6px;align-items:center">
          <input id="pc-input" type="number" min="0" step="1" inputmode="numeric" placeholder="사이트 구매건수" value="${t.purchases_override ? t.purchases_override.purchases : ''}" style="width:160px">
          <button class="btn" id="pc-save">저장</button>
          ${t.purchases_override ? '<button class="btn" id="pc-clear">보정 해제</button>' : ''}
        </div></div>
      <div class="card"><div class="card-head"><h2>채널별 성과</h2><span class="hint">최근 ${days}일 · 쿠팡 리포트 subId 기준</span></div>
        ${chanTable(d.by_channel || [], true)}
        <p class="hint" style="margin:8px 0 0">스레드 본문·첫 댓글은 스레드 채널, 인포크 프로필링크는 인스타그램 채널, 페이스북 본문·첫 댓글은 페이스북 채널 링크로 나가요. 기존 headbuyer 링크로 낸 과거 클릭·주문은 “기존 (headbuyer)” 줄에 남아 있어요.</p></div>
      <div class="grid grid-2">
        <div class="card"><div class="card-head"><h2>어제 성과 <span class="hint">${esc(y.date || '')} (KST)</span></h2></div>
          <div class="kpis">${[['클릭', n(y.totals?.clicks)], ['구매건수', n(y.totals?.purchases || 0)], ['합산금액', won(y.totals?.gmv)], ['수익', won(y.totals?.commission)]].map(([l, v]) => `<div class="kpi"><div class="hint">${l}</div><b>${v}</b></div>`).join('')}</div>
          ${chanTable((y.by_channel || []).filter((x) => x.clicks || x.orders || x.gmv || x.commission))}
          <p class="hint" style="margin:8px 0 0">리포트는 보통 하루 늦게 반영돼요. 어제 중 최신 수치까지 받았다면 그 값이에요.</p></div>
        <div class="card"><div class="card-head"><h2>최근 7일 채널별 클릭</h2></div>
          ${trend.length ? table(['날짜(KST)', ...trendCols.map(([, l]) => l), '합계'], trend.map((day) => [`${esc(day.date || day.ymd)}`, ...trendCols.map(([k]) => trendCell(day, k)), n(day.totals?.clicks)])) : empty('아직 데이터가 없어요.')}</div>
      </div>
      <div class="grid grid-2">
        <div class="card"><div class="card-head"><h2>반응이 좋은 시간</h2></div>
          ${d.best_hours.hours.length ? `<div class="chips">${d.best_hours.hours.map((h, i) => `<span class="badge ${i === 0 ? 'brand' : ''}">${i + 1}위 · ${h}시</span>`).join('')}</div>
            <p class="hint" style="margin:8px 0 0">${d.best_hours.source === 'mine' ? '내 글의 실제 조회·반응 기준이에요.' : '내 글 데이터가 쌓이기 전이라 수집한 인기 쇼핑 글의 시간대별 반응 기준이에요.'} 발행 화면의 추천 시간(07:30·10:00·12:30·18:30·21:30)과는 별개로, 참고용 통계예요.</p>` : empty('아직 데이터가 부족해요.')}</div>
        <div class="card"><div class="card-head"><h2>콘셉트별 성과</h2></div>
          ${d.by_angle.length ? table(['콘셉트', '글', '평균 조회', '클릭률', '구매건수'], d.by_angle.map((x) => [esc(x.label), x.posts, n(x.avg_views), x.ctr == null ? '—' : `${x.ctr}%`, n(x.orders)])) : empty('글이 쌓이면 콘셉트별로 비교해요.')}</div>
      </div>
      ${d.by_account.length > 1 ? `<div class="card"><div class="card-head"><h2>계정별 성과</h2></div>${table(['계정', '글', '평균 조회', '클릭률', '구매건수'], d.by_account.map((x) => [esc(x.label), x.posts, n(x.avg_views), x.ctr == null ? '—' : `${x.ctr}%`, n(x.orders)]))}</div>` : ''}
      <div class="card"><div class="card-head"><h2>쇼핑글</h2><span class="hint">최근 ${days}일</span></div>
        ${d.posts.length ? table(['게시', '계정', '글', '조회', '좋아요', '댓글', '쿠팡 클릭', '주문', ''], d.posts.map((p) => [dt(p.published_at), esc(p.account_label || (p.account_username ? `@${p.account_username}` : '')),
          `${esc(p.title || '')}<div class="hint">${esc(p.angle_label || '')}${p.ai_images ? ` · AI 이미지 ${p.ai_images}장` : ''}</div>`, n(p.views), n(p.likes), n(p.replies), clickCell(p), n(p.orders),
          p.permalink ? `<a href="${esc(p.permalink)}" target="_blank" rel="noopener">보기 ↗</a>` : '']))
        : empty('아직 게시한 쇼핑글이 없어요.')}${d.posts.length ? cpNote : ''}</div>
      ${d.daily.length ? `<div class="card"><div class="card-head"><h2>일상글</h2><span class="hint">조회 ${n(t.daily_views)} · 좋아요 ${n(t.daily_likes)}</span></div>
        ${table(['게시', '계정', '글', '조회', '좋아요', '댓글'], d.daily.map((p) => [dt(p.published_at), esc(p.account_label || (p.account_username ? `@${p.account_username}` : '')), esc(p.post_text), n(p.views), n(p.likes), n(p.replies)]))}</div>` : ''}`;
    el.querySelectorAll('[data-metric]').forEach((b) => { const open = () => { const box = el.querySelector('#metric-detail'); box.innerHTML = detailHtml(b.dataset.metric); box.hidden = false; box.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }; b.onclick = open; b.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } }; });
    el.querySelectorAll('[data-d]').forEach((b) => { b.onclick = () => { days = Number(b.dataset.d); try { localStorage.setItem('ta.insights.days', String(days)); } catch { /* 저장 안 됨 */ } load(); }; });
    const pcSave = el.querySelector('#pc-save'); if (pcSave) pcSave.onclick = (e) => busy(e.currentTarget, async () => {
      try { const v = el.querySelector('#pc-input').value; const r = await api.put('/insights/purchase-count', { days, purchases: Number(v) }); toast('사이트 기준 구매건수를 저장했어요.'); load(r.summary); } catch (x) { toast(x.message, 'bad'); }
    });
    const pcClear = el.querySelector('#pc-clear'); if (pcClear) pcClear.onclick = (e) => busy(e.currentTarget, async () => {
      try { await api.del(`/insights/purchase-count?days=${days}`); toast('구매건수 보정을 해제했어요.'); load(); } catch (x) { toast(x.message, 'bad'); }
    });
    el.querySelector('#refresh').onclick = (e) => busy(e.currentTarget, async () => {
      try { const r = await api.run('/insights/refresh', {}); toast('최신 성과를 가져왔어요.'); load(days === 30 ? r : null); } catch (x) { toast(x.message, 'bad'); }
    });
  }
  const table = (head, rows) => `<div class="table-wrap"><table class="table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  await load();
}
