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
    const ctr = t.views ? `${Math.round((t.clicks / t.views) * 1000) / 10}%` : '—';
    el.innerHTML = `
      <div class="page-head"><div><h1>성과</h1><p>내가 올린 글의 Threads 반응과 쿠팡 클릭·주문이에요. 잘 된 콘셉트는 다음 글의 콘셉트 고르기에 자동으로 반영되고, 반응이 좋은 시간은 예약할 때 추천돼요.</p></div>
        <div class="row" style="gap:6px"><div class="seg" id="per">${PERIODS.map(([k, l]) => `<button type="button" data-d="${k}" class="${days === k ? 'active' : ''}">${l}</button>`).join('')}</div>
          <button class="btn" id="refresh" data-busy="가져오는 중…">지금 새로 가져오기</button></div></div>
      ${noPerm.length ? `<div class="alert warn"><b>${noPerm.map((p) => esc(p.display)).join(', ')} 계정은 조회수·반응을 가져올 권한이 없어요.</b>Meta 개발자 앱 → 사용 사례 “Threads API 액세스” → 권한에서 <code>threads_manage_insights</code>를 추가한 뒤, 사용자 토큰 생성기에서 토큰을 다시 발급해 “설정 → Threads 계정 → 수정 → 토큰 교체”로 넣어 주세요.</div>` : ''}
      ${!d.coupang_tracked ? '<div class="alert info">쿠팡 클릭·주문은 이번 업데이트 이후 새로 만든 파트너스 링크부터 글별로 집계돼요(쿠팡 리포트는 보통 하루 늦게 반영돼요).</div>' : ''}
      <div class="kpis">${[
        ['게시한 쇼핑글', n(t.posts)], ['조회', n(t.views)], ['좋아요', n(t.likes)], ['댓글', n(t.replies)],
        ['쿠팡 클릭', n(t.clicks)], ['클릭률', ctr], ['주문', n(t.orders)], ['수수료', won(t.commission)],
      ].map(([l, v]) => `<div class="kpi"><div class="hint">${l}</div><b>${v}</b></div>`).join('')}</div>
      <div class="grid grid-2">
        <div class="card"><div class="card-head"><h2>반응이 좋은 시간</h2></div>
          ${d.best_hours.hours.length ? `<div class="chips">${d.best_hours.hours.map((h, i) => `<span class="badge ${i === 0 ? 'brand' : ''}">${i + 1}위 · ${h}시</span>`).join('')}</div>
            <p class="hint" style="margin:8px 0 0">${d.best_hours.source === 'mine' ? '내 글의 실제 조회·반응 기준이에요.' : '내 글 데이터가 쌓이기 전이라 수집한 인기 쇼핑 글의 시간대별 반응 기준이에요.'} 발행 화면에서 추천 시간으로 보여줘요.</p>` : empty('아직 데이터가 부족해요.')}</div>
        <div class="card"><div class="card-head"><h2>콘셉트별 성과</h2></div>
          ${d.by_angle.length ? table(['콘셉트', '글', '평균 조회', '클릭률', '주문'], d.by_angle.map((x) => [esc(x.label), x.posts, n(x.avg_views), x.ctr == null ? '—' : `${x.ctr}%`, n(x.orders)])) : empty('글이 쌓이면 콘셉트별로 비교해요.')}</div>
      </div>
      ${d.by_account.length > 1 ? `<div class="card"><div class="card-head"><h2>계정별 성과</h2></div>${table(['계정', '글', '평균 조회', '클릭률', '주문'], d.by_account.map((x) => [esc(x.label), x.posts, n(x.avg_views), x.ctr == null ? '—' : `${x.ctr}%`, n(x.orders)]))}</div>` : ''}
      <div class="card"><div class="card-head"><h2>쇼핑글</h2><span class="hint">최근 ${days}일</span></div>
        ${d.posts.length ? table(['게시', '계정', '글', '조회', '좋아요', '댓글', '클릭', '주문', ''], d.posts.map((p) => [dt(p.published_at), esc(p.account_label || (p.account_username ? `@${p.account_username}` : '')),
          `${esc(p.title || '')}<div class="hint">${esc(p.angle_label || '')}${p.ai_images ? ` · AI 이미지 ${p.ai_images}장` : ''}</div>`, n(p.views), n(p.likes), n(p.replies), n(p.clicks), n(p.orders),
          p.permalink ? `<a href="${esc(p.permalink)}" target="_blank" rel="noopener">보기 ↗</a>` : '']))
        : empty('아직 게시한 쇼핑글이 없어요.')}</div>
      ${d.daily.length ? `<div class="card"><div class="card-head"><h2>일상글</h2><span class="hint">조회 ${n(t.daily_views)} · 좋아요 ${n(t.daily_likes)}</span></div>
        ${table(['게시', '계정', '글', '조회', '좋아요', '댓글'], d.daily.map((p) => [dt(p.published_at), esc(p.account_label || (p.account_username ? `@${p.account_username}` : '')), esc(p.post_text), n(p.views), n(p.likes), n(p.replies)]))}</div>` : ''}`;
    el.querySelectorAll('[data-d]').forEach((b) => { b.onclick = () => { days = Number(b.dataset.d); try { localStorage.setItem('ta.insights.days', String(days)); } catch { /* 저장 안 됨 */ } load(); }; });
    el.querySelector('#refresh').onclick = (e) => busy(e.currentTarget, async () => {
      try { const r = await api.run('/insights/refresh', {}); toast('최신 성과를 가져왔어요.'); load(days === 30 ? r : null); } catch (x) { toast(x.message, 'bad'); }
    });
  }
  const table = (head, rows) => `<div class="table-wrap"><table class="table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  await load();
}
