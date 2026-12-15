import { api, esc, dt, ago, n, won, errorBox, busy, toast, empty, icon, modal, confirmBox } from '../core.js';

/**
 * 상품 발굴: 검색어 없이 실제 반응 신호(추적 계정·해외 선행·구매 문의 댓글)로 찾은 상품.
 * 유니크·트렌드·니즈·관심 네 점수와 근거를 보여주고, 쿠팡에서 같은 상품이 확인된 것만 추천한다.
 */
const SCORE = [['interest', '관심', '평소 대비 반응 배수와 반응 크기'], ['needs', '니즈', '구매 문의 댓글 비율 (어디서 사요·링크 등)'], ['trend', '트렌드', '최근 소개 계정 수·증가세·해외 선행'], ['unique', '유니크', '새로움 + 아직 국내에 덜 알려진 정도']];
const STAGE = { early: ['🌱 초기', 'ok', '국내 소개 계정이 아직 적어요'], rising: ['📈 확산 중', 'brand', '여러 계정이 소개하기 시작했어요'], saturated: ['포화', 'warn', '이미 많이 소개됐거나 쿠팡 베스트에 있어요'] };
const PLAT_CLS = { threads: 'th', instagram: 'ig', douyin: 'dy', xiaohongshu: 'xhs' };
const platBadge = (p) => `<span class="plat plat-${PLAT_CLS[p.platform] || 'th'}">${esc(p.platform_label || p.platform)}</span>`;
const CP = { unchecked: '쿠팡 확인 전', not_found: '쿠팡에서 같은 상품을 못 찾음', packaging: '쿠팡 사진이 포장만 보임', error: '쿠팡 확인 실패 (다시 확인 예정)' };

function stageBadge(d) {
  const s = STAGE[d.stage];
  return s ? `<span class="badge ${s[1]}" title="${esc(s[2])}">${s[0]}</span>` : '';
}
function scoreBars(d, th) {
  return `<div class="disc-scores">${SCORE.map(([k, label, tip]) => {
    const v = d.scores?.[k] ?? 0;
    const pass = v >= (th?.[k] ?? 0);
    return `<div class="disc-score ${pass ? 'pass' : ''}" title="${esc(tip)} · 기준 ${th?.[k] ?? 0}점">
      <span class="lbl">${label}</span><span class="bar"><i style="width:${Math.max(3, Math.min(100, v))}%"></i><em style="left:${th?.[k] ?? 0}%"></em></span><b>${v}</b></div>`;
  }).join('')}</div>`;
}
function coupangLine(d) {
  const c = d.coupang;
  if (d.coupang_status !== 'found' || !c) return `<div class="disc-cp muted">${esc(CP[d.coupang_status] || '쿠팡 확인 전')}</div>`;
  return `<div class="disc-cp">${c.image ? `<img src="${esc(c.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}
    <div style="min-width:0"><div class="nm">${esc(c.name)}</div>
    <div class="faint">${c.price ? won(c.price) : ''}${c.is_rocket ? ' · 로켓' : ''} · 같은 상품 ${Math.round((c.confidence || 0) * 100)}%${c.best_rank ? ` · 쿠팡 베스트 ${c.best_rank}위` : ''}</div></div>
    ${c.url ? `<a class="btn sm" href="${esc(c.url)}" target="_blank" rel="noopener">${icon('ext')}쿠팡</a>` : ''}</div>`;
}
function evidenceBlock(d) {
  const ev = d.evidence || [];
  if (!ev.length) return '';
  const m = d.metrics || {};
  const samples = ev.flatMap((p) => p.intent_samples || []).slice(0, 3);
  return `<details class="disc-ev"><summary>근거 게시물 ${n(m.posts || ev.length)}개${m.intents ? ` · 구매 문의 댓글 ${n(m.intents)}개` : ''}</summary>
    ${samples.length ? `<div class="disc-quotes">${samples.map((s) => `<q>${esc(s)}</q>`).join('')}</div>` : ''}
    <div class="stack" style="gap:8px;margin-top:8px">${ev.map((p) => `<div class="disc-post">
      ${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div class="ph"></div>'}
      <div style="min-width:0;flex:1">
        <div class="metrics">${platBadge(p)}<span>@${esc(p.username || '')}</span><span class="faint">${ago(p.posted_at)}</span></div>
        <div class="txt">${esc(p.text || '')}</div>
        <div class="metrics"><span>♥ <b>${n(p.like_count)}</b></span><span>💬 <b>${n(p.reply_count)}</b></span>${p.save_count != null ? `<span>☆ <b>${n(p.save_count)}</b></span>` : ''}${p.follower_count ? `<span class="faint">팔로워 ${n(p.follower_count)}</span>` : ''}${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noopener">원본</a>` : ''}</div>
      </div></div>`).join('')}</div></details>`;
}
function actions(d) {
  if (d.status === 'picked' && d.product_id) {
    return `<div class="row disc-actions"><a class="btn sm primary" href="#/create/${d.product_id}/match">만드는 중인 상품 열기</a>
      <button type="button" class="btn sm" data-reset="${d.id}" data-busy="초기화 중…" title="만들던 작업을 지우고 처음 상태(관심 없음·직접 만들기)로 돌아가요">↺ 초기화</button></div>`;
  }
  const ok = d.coupang_status === 'found';
  return `<div class="row disc-actions">
    <button type="button" class="btn sm ghost" data-dismiss="${d.id}" title="이 상품은 추천에서 빼요">관심 없음</button>
    <button type="button" class="btn sm primary" data-start="${d.id}" data-busy="준비 중…" ${ok ? '' : 'disabled'}>만들기</button></div>`;
}
/** 샤오홍슈에서 같은 상품을 찾을 중국어 검색어: 누르면 복사, ↗는 샤오홍슈 웹 검색 */
const xhsSearch = (k) => `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(k)}`;
function xhsLine(d) {
  const ks = d.xhs_keywords || [];
  if (!ks.length) return '';
  return `<div class="disc-xhs"><span class="lbl" title="샤오홍슈(小红书)에서 같은 상품을 찾을 때 쓰는 중국어 검색어예요">샤오홍슈 검색어</span>${ks.map((k) => `<span class="xhs-kw"><button type="button" data-xhs="${esc(k)}" title="눌러서 복사">${esc(k)}</button><a href="${esc(xhsSearch(k))}" target="_blank" rel="noopener" title="샤오홍슈에서 검색">↗</a></span>`).join('')}</div>`;
}

/** 사진·제목을 누르면 원문 게시물을 새 창으로 연다 */
const srcLink = (d, inner, cls = '') => (d.source_url
  ? `<a class="${cls}" href="${esc(d.source_url)}" target="_blank" rel="noopener" title="원문 게시물 보기">${inner}</a>` : inner);
function card(d, th) {
  const passN = SCORE.filter(([k]) => (d.scores?.[k] ?? 0) >= (th?.[k] ?? 0)).length;
  const img = d.image_url ? `<img class="disc-img" src="${esc(d.image_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div class="disc-img"></div>';
  return `<div class="card disc-card" data-id="${d.id}">
    <div class="disc">
      ${srcLink(d, img, 'disc-src')}
      <div class="disc-body">
        <div class="row" style="gap:6px;flex-wrap:wrap">${srcLink(d, `<b class="disc-name">${esc(d.name)}</b>${d.source_url ? '<span class="disc-ext">↗</span>' : ''}`, 'disc-title')}${stageBadge(d)}
          ${d.qualified ? '<span class="badge ok" title="관심·니즈·트렌드·유니크 모두 기준 이상">4가지 조건 충족</span>' : `<span class="badge" title="기준을 넘은 점수 개수">조건 ${passN}/4</span>`}</div>
        ${d.category || d.feature ? `<div class="faint disc-sub">${esc([d.category, d.feature].filter(Boolean).join(' · '))}</div>` : ''}
        ${scoreBars(d, th)}
        ${d.reasons?.length ? `<div class="chips">${d.reasons.map((r) => `<span class="badge ${/쿠팡 베스트/.test(r) ? 'warn' : ''}">${esc(r)}</span>`).join('')}</div>` : ''}
        ${d.novelty_reason ? `<div class="hint">💡 ${esc(d.novelty_reason)}</div>` : ''}
        ${xhsLine(d)}
        ${coupangLine(d)}
        ${evidenceBlock(d)}
        ${actions(d)}
      </div>
    </div></div>`;
}

/** 카드 버튼 공통 처리 (발굴 화면·만들기 화면 TOP 5) */
function bindActions(root, onChange) {
  root.addEventListener('click', async (e) => {
    const kw = e.target.closest('[data-xhs]');
    if (kw) {
      navigator.clipboard.writeText(kw.dataset.xhs).then(() => toast(`"${kw.dataset.xhs}" 복사했어요. 샤오홍슈 검색창에 붙여 넣으세요.`), () => toast('복사하지 못했어요. 글자를 길게 눌러 복사하세요.', 'bad'));
      return;
    }
    const dis = e.target.closest('[data-dismiss]');
    if (dis) {
      try { await api.post(`/discovery/${dis.dataset.dismiss}/dismiss`); toast('추천에서 뺐어요.'); onChange?.(); } catch (x) { toast(x.message, 'bad'); }
      return;
    }
    const rs = e.target.closest('[data-reset]');
    if (rs) {
      const yes = await confirmBox('초기화할까요?\n만들던 작업(AI 이미지 생성 포함)을 멈추고 작업 목록에서 지워요. 이미 발행했거나 예약한 글은 작업 목록에 남겨 둬요.', { ok: '초기화', cancel: '그대로 두기', danger: true });
      if (!yes) return;
      busy(rs, async () => {
        try {
          const r = await api.post(`/discovery/${rs.dataset.reset}/reset`);
          toast(r.kept ? '초기화했어요. 발행·예약한 작업은 작업 목록에 남겨 뒀어요.' : '초기화했어요. 다시 고를 수 있어요.');
          window.dispatchEvent(new Event('ta:jobs'));
          onChange?.();
        } catch (x) { toast(x.message, 'bad'); }
      });
      return;
    }
    const b = e.target.closest('[data-start]');
    if (!b) return;
    busy(b, async () => {
      try {
        const r = await api.post(`/discovery/${b.dataset.start}/start`, {});
        location.hash = `#/create/${r.product.id}/match`;
      } catch (x) { toast(x.message, 'bad'); }
    });
  });
}

/** 만들기 화면: 오늘의 발굴 상품 TOP 5 */
export async function mountTop(el) {
  el.innerHTML = `<div class="card-head" style="gap:8px;flex-wrap:wrap"><div><h2>🔥 오늘의 발굴 상품 TOP 5</h2>
      <div class="hint">평소보다 크게 터진 글·구매 문의 댓글·해외 선행 유행을 모아 고른 상품이에요. 쿠팡에서 같은 상품이 확인된 것만 보여줘요.</div></div>
      <a class="btn sm" href="#/discover">상품 발굴에서 더 보기</a></div><div id="topList"><div class="skeleton"></div></div>`;
  const [r, th] = await Promise.all([api.get('/discovery/top?limit=5'), api.get('/discovery?tab=today').then((v) => v.thresholds).catch(() => null)]);
  const list = el.querySelector('#topList');
  list.innerHTML = r.items.length ? `<div class="stack" style="gap:10px">${r.items.map((d, i) => `<div class="hot-item">
      <div class="hot-rank">${i + 1}</div>
      ${srcLink(d, d.image_url ? `<img class="hot-thumb" src="${esc(d.image_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div class="hot-thumb"></div>', 'disc-src')}
      <div style="min-width:0;flex:1">
        <div class="row" style="gap:6px;flex-wrap:wrap">${srcLink(d, `<b>${esc(d.name)}</b>${d.source_url ? '<span class="disc-ext">↗</span>' : ''}`, 'disc-title')}${stageBadge(d)}${d.qualified ? '<span class="badge ok">4가지 조건 충족</span>' : ''}</div>
        <div class="disc-mini">${SCORE.map(([k, l]) => `<span class="${(d.scores?.[k] ?? 0) >= (th?.[k] ?? 0) ? 'pass' : ''}">${l} <b>${d.scores?.[k] ?? 0}</b></span>`).join('')}</div>
        ${d.reasons?.length ? `<div class="chips" style="margin-top:4px">${d.reasons.slice(0, 3).map((x) => `<span class="badge">${esc(x)}</span>`).join('')}</div>` : ''}
        ${xhsLine(d)}
        ${actions(d).replace(/<button type="button" class="btn sm ghost"[^>]*>관심 없음<\/button>/, '')}
      </div></div>`).join('')}</div>`
    : empty('오늘 추천할 발굴 상품이 아직 없어요.', r.running ? '지금 찾는 중이에요. 잠시 뒤 다시 확인하세요.' : '상품 발굴 화면에서 "지금 찾기"를 누르거나, 서버가 15분마다 자동으로 찾아요.');
  bindActions(list, () => mountTop(el));
}

async function openSettings(onSaved) {
  const r = await api.get('/discovery/settings');
  const SRC = [['threads', 'Threads', '추적 계정의 새 글'], ['instagram', 'Instagram', '추적 계정의 새 글'], ['douyin', '도우인', '중국에서 먼저 뜬 생활용품 (좋아요순·저팔로워 급상승)'], ['xiaohongshu', '샤오홍슈', '응답이 불안정해 결과가 없을 때가 있어요']];
  const m = modal(`<h2 style="margin-top:0">발굴 설정</h2>
    <h3 style="font-size:15px;margin:12px 0 6px">어디서 찾을까요?</h3>
    <div class="stack" style="gap:6px">${SRC.map(([k, l, h]) => `<label class="row" style="gap:8px;align-items:flex-start"><input type="checkbox" data-src="${k}" ${r.settings.sources[k] ? 'checked' : ''}><span><b>${l}</b> <span class="faint" style="font-size:12px">${h}</span></span></label>`).join('')}</div>
    <h3 style="font-size:15px;margin:16px 0 6px">추적 계정 <span class="faint" style="font-size:12px;font-weight:400">상품 글로 반응이 컸던 계정을 자동으로 모아요. 직접 추가·삭제할 수 있어요.</span></h3>
    <form class="row" id="wAdd" style="gap:6px"><select id="wPlat" style="width:auto"><option value="threads">Threads</option><option value="instagram">Instagram</option></select>
      <input id="wName" placeholder="@아이디 또는 프로필 주소" style="flex:1;min-width:0"><button class="btn sm" type="submit">${icon('plus')}추가</button></form>
    <div id="wList" class="disc-watch"></div>
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" data-close>닫기</button><button class="btn primary" id="sSave">저장</button></div>`, { wide: true });
  const drawWatch = (list) => {
    m.el.querySelector('#wList').innerHTML = list.length ? list.map((w) => `<div class="row between disc-w"><span style="min-width:0">${platBadge({ platform: w.platform, platform_label: w.platform === 'instagram' ? 'Instagram' : 'Threads' })} <b>@${esc(w.username)}</b>
      <span class="faint" style="font-size:12px">${w.source === 'manual' ? '직접 추가' : '자동'}${w.follower_count ? ` · 팔로워 ${n(w.follower_count)}` : ''}${w.hits ? ` · 발굴 근거 ${w.hits}회` : ''}${w.last_error ? ' · 확인 실패' : w.last_fetched_at ? ` · ${ago(w.last_fetched_at)} 확인` : ' · 확인 전'}</span></span>
      <button type="button" class="btn sm ghost" data-wdel="${w.id}">삭제</button></div>`).join('') : empty('아직 추적 계정이 없어요.', '첫 발굴 때 반응이 컸던 계정을 자동으로 채워요.');
  };
  drawWatch(r.watch);
  m.el.querySelector('#wAdd').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const out = await api.post('/discovery/watch', { platform: m.el.querySelector('#wPlat').value, username: m.el.querySelector('#wName').value });
      m.el.querySelector('#wName').value = '';
      drawWatch(out.watch);
    } catch (x) { toast(x.message, 'bad'); }
  };
  m.el.querySelector('#wList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-wdel]');
    if (!b) return;
    try { drawWatch((await api.del(`/discovery/watch/${b.dataset.wdel}`)).watch); } catch (x) { toast(x.message, 'bad'); }
  });
  m.el.querySelector('#sSave').onclick = (e) => busy(e.currentTarget, async () => {
    const sources = Object.fromEntries([...m.el.querySelectorAll('[data-src]')].map((c) => [c.dataset.src, c.checked]));
    try { await api.put('/discovery/settings', { sources }); toast('저장했어요.'); m.close(); onSaved?.(); } catch (x) { toast(x.message, 'bad'); }
  });
}

function summary(v) {
  const lr = v.last_run;
  const st = lr?.stats || {};
  const parts = [];
  if (lr) parts.push(`마지막 발굴 ${ago(lr.started_at)}${lr.finished_at ? '' : ' (진행 중)'}`);
  if (v.next_run_at && !v.running) parts.push(`다음 자동 발굴 ${dt(v.next_run_at)}`);
  parts.push(`추적 계정 ${n(v.watch_count)}개`);
  if (v.overseas) parts.push(`해외 확인 ${ago(v.overseas.at)} (도우인 ${n(v.overseas.douyin)}·샤오홍슈 ${n(v.overseas.xiaohongshu)})`);
  const missing = Object.entries(v.connected).filter(([, ok]) => !ok).map(([k]) => ({ tikhub: 'TikHub', gemini: 'Gemini', coupang: '쿠팡파트너스' }[k]));
  return `<div class="disc-sum">
    <div class="disc-kpi"><span>오늘 추천</span><b>${n(v.today_count)}<small>/${n(v.target)}</small></b></div>
    <div class="disc-kpi"><span>발굴 후보</span><b>${n(v.pool.total)}</b></div>
    <div class="disc-kpi"><span>4가지 조건 충족</span><b>${n(v.pool.qualified)}</b></div>
    <div class="disc-kpi"><span>쿠팡 동일 상품 확인</span><b>${n(v.pool.coupang_found)}</b></div>
  </div>
  <div class="hint" style="margin-top:8px">${parts.map(esc).join(' · ')}${lr && (st.new_products || st.coupang_found) ? ` · 직전 발굴: 새 상품 ${n(st.new_products)}개, 쿠팡 확인 ${n(st.coupang_found)}개` : ''}</div>
  ${missing.length ? `<div class="alert warn" style="margin-top:8px">${esc(missing.join('·'))} 연결이 필요해요. <a href="#/connections">API 연결</a>에서 연결하면 자동으로 발굴해요.</div>` : ''}
  ${lr?.errors?.length ? `<details style="margin-top:6px"><summary class="faint">직전 발굴에서 일부 단계가 실패했어요 (${lr.errors.length})</summary><div class="mono" style="font-size:12px">${lr.errors.map((e) => esc(`${e.step}: ${e.message}`)).join('<br>')}</div></details>` : ''}`;
}

export async function render({ el, setTitle }) {
  setTitle('상품 발굴');
  let tab = 'today';
  let min30k = false;
  let sortBy = 'score';
  try { tab = sessionStorage.getItem('ta.disc.tab') || 'today'; } catch { /* 기본값 */ }
  el.innerHTML = `
    <div class="page-head"><div><h1>상품 발굴</h1><p>검색어 없이 실제 반응으로 찾아요. 반응이 컸던 계정을 계속 추적하고, 도우인·샤오홍슈에서 먼저 뜬 상품과 "어디서 사요" 같은 구매 문의 댓글을 모아
      <b>유니크·트렌드·니즈·관심</b> 네 점수가 높은 상품을 매일 10개 이상 추천해요. 쿠팡에서 같은 상품이 확인된 것만 올라와요.</p></div>
      <div class="row"><button class="btn" id="dSet">${icon('spark')}발굴 설정</button><button class="btn primary" id="dRun" data-busy="찾는 중… (몇 분 걸려요)">지금 찾기</button></div></div>
    <div class="card" id="dSum"><div class="skeleton"></div></div>
    <div class="row between" style="gap:8px;flex-wrap:wrap;align-items:center">
      <div class="tabs" id="dTabs" style="margin-bottom:0"><button data-tab="today">오늘의 추천</button><button data-tab="recent">지난 7일</button><button data-tab="all">후보 전체</button></div>
      <div class="row" style="gap:8px;align-items:center">
        <label class="row" style="gap:4px;font-size:13px;cursor:pointer"><input type="checkbox" id="dMin30k"> 3만 원 이상만 보기</label>
        <select id="dSort" class="input" style="width:auto;padding:4px 8px;font-size:13px"><option value="score">추천 점수순</option><option value="price_desc">가격 높은 순</option></select>
      </div>
    </div>
    <div id="dList" style="margin-top:10px"><div class="skeleton"></div></div>`;
  let timer = null;
  let polls = 0;
  let lastView = null;
  function drawList() {
    if (!lastView || !el.isConnected) return;
    const v = lastView;
    const list = el.querySelector('#dList');
    let items = v.items || [];
    if (min30k) items = items.filter((d) => Number(d.coupang?.price || 0) >= 30000);
    if (sortBy === 'price_desc') items = [...items].sort((a, b) => Number(b.coupang?.price || 0) - Number(a.coupang?.price || 0));
    const note = tab === 'all' ? '<div class="hint" style="margin-bottom:10px">아직 추천 목록에 오르지 않은 후보까지 점수 순으로 보여줘요. 쿠팡에서 같은 상품을 찾은 후보만 만들 수 있어요.</div>' : '';
    const filterNote = min30k ? `<div class="hint" style="margin-bottom:8px">3만 원 이상 상품 ${n(items.length)}개 표시 중 (전체 ${n(v.items.length)}개)</div>` : '';
    list.innerHTML = items.length ? `${note}${filterNote}<div class="stack" style="gap:12px">${items.map((d) => card(d, v.thresholds)).join('')}</div>`
      : empty(min30k ? '3만 원 이상 조건에 맞는 상품이 없어요.' : (tab === 'today' ? '오늘 추천할 상품을 아직 찾는 중이에요.' : '보여줄 상품이 없어요.'),
        min30k ? '"3만 원 이상만 보기"를 해제하면 전체 추천을 볼 수 있어요.' : (v.running ? '지금 발굴 중이에요. 끝나면 자동으로 새로고침돼요.' : '서버가 15분마다 자동으로 발굴해요. 처음에는 계정을 모으고 상품을 묶는 데 한두 시간 걸릴 수 있어요.'));
  }
  async function load() {
    el.querySelectorAll('#dTabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    let v;
    try { v = await api.get(`/discovery?tab=${tab}`); } catch (x) { el.querySelector('#dList').innerHTML = errorBox(x); return; }
    if (!el.isConnected) return;
    lastView = v;
    el.querySelector('#dSum').innerHTML = summary(v);
    drawList();
    clearTimeout(timer);
    if (v.running && polls < 40) { polls += 1; timer = setTimeout(() => { if (el.isConnected) load(); }, 15000); }
  }
  el.querySelector('#dMin30k').addEventListener('change', (e) => { min30k = e.currentTarget.checked; drawList(); });
  el.querySelector('#dSort').addEventListener('change', (e) => { sortBy = e.currentTarget.value; drawList(); });
  el.querySelector('#dTabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    tab = b.dataset.tab;
    try { sessionStorage.setItem('ta.disc.tab', tab); } catch { /* 무시 */ }
    load();
  });
  el.querySelector('#dSet').onclick = () => openSettings(load).catch((x) => toast(x.message, 'bad'));
  el.querySelector('#dRun').onclick = (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api.run('/discovery/run', {}, { interval: 3000, timeoutMs: 15 * 60000 });
      if (r?.skipped === 'running') toast('이미 발굴 중이에요. 끝나면 자동으로 반영돼요.');
      else toast(`발굴을 마쳤어요. 새 상품 ${n(r?.stats?.new_products || 0)}개, 쿠팡 확인 ${n(r?.stats?.coupang_found || 0)}개`);
      load();
    } catch (x) { toast(x.message, 'bad'); }
  });
  bindActions(el.querySelector('#dList'), load);
  await load();
  return () => clearTimeout(timer);
}

