import { api, esc, icon, $, toast } from './core.js';

const state = { user: null, cleanup: null };

const NAV = [
  { group: '작업' },
  { href: '#/', icon: 'home', label: '대시보드', match: /^#\/?$/ },
  { href: '#/create', icon: 'spark', label: '쇼핑 스레드 만들기', match: /^#\/(create|work)/ },
  { href: '#/discover', icon: 'fire', label: '상품 발굴', match: /^#\/(discover|threads)$/ },
  { href: '#/drafts', icon: 'pen', label: '작업 목록' },
  { href: '#/schedule', icon: 'calendar', label: '예약 관리' },
  { href: '#/daily', icon: 'pen', label: '자동 일상글' },
  { href: '#/insights', icon: 'chart', label: '성과' },
  { group: '설정' },
  { href: '#/connections', icon: 'plug', label: 'API 연결' },
  { href: '#/me', icon: 'user', label: '내 정보' },
  { href: '#/admin', icon: 'shield', label: '운영자 관리', admin: true },
  { href: '#/guide', icon: 'pen', label: '제작 가이드', admin: true },
];
const BOTTOM = [
  { href: '#/', icon: 'home', label: '홈', match: /^#\/?$/ },
  { href: '#/create', icon: 'spark', label: '만들기', match: /^#\/(create|work)/ },
  { href: '#/discover', icon: 'fire', label: '발굴', match: /^#\/(discover|threads)$/ },
  { href: '#/schedule', icon: 'calendar', label: '예약', match: /^#\/(schedule|daily)/ },
  { href: '#/connections', icon: 'plug', label: '설정', match: /^#\/(connections|me|admin)/ },
];

const ROUTES = [
  [/^#\/?$/, () => import('./pages/dashboard.js')],
  [/^#\/(?:discover|threads)$/, () => import('./pages/discover.js')],
  [/^#\/create(?:\/(\d+)(?:\/(\w+))?)?$/, () => import('./pages/create.js'), ['id', 'step']],
  [/^#\/drafts$/, () => import('./pages/stage.js')],
  [/^#\/(?:work\/(\d+)(?:\/\w+)?|stage\/\w+)$/, () => import('./pages/redirect.js'), ['id']],
  [/^#\/schedule$/, () => import('./pages/schedule.js')],
  [/^#\/daily$/, () => import('./pages/daily.js')],
  [/^#\/insights$/, () => import('./pages/insights.js')],
  [/^#\/connections$/, () => import('./pages/connections.js')],
  [/^#\/me$/, () => import('./pages/me.js')],
  [/^#\/admin(?:\/(\w+))?$/, () => import('./pages/admin.js'), ['tab']],
  [/^#\/guide$/, () => import('./pages/guide.js')],
];
const PUBLIC = [
  [/^#\/login$/, 'login'], [/^#\/admin-login$/, 'adminLogin'], [/^#\/signup$/, 'signup'], [/^#\/find$/, 'find'], [/^#\/reset$/, 'reset'],
];

function applyTheme() {
  let t = null;
  try { t = localStorage.getItem('ta_theme'); } catch { t = null; }
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
}

function shellHtml() {
  const u = state.user;
  const links = NAV.filter((x) => !x.admin || u.role === 'admin').map((x) => (x.group
    ? `<div class="nav-group">${x.group}</div>`
    : `<a href="${x.href}" data-nav="${x.href}">${icon(x.icon)}<span>${x.label}</span></a>`)).join('');
  return `
  <div class="shell" id="shell">
    <aside class="sidebar" aria-label="주 메뉴">
      <div class="brand"><div class="brand-mark">TA</div><div>THREAD AUTOPILOT<small>스레드 오토파일럿</small></div></div>
      <nav class="nav">${links}</nav>
      <div class="sidebar-foot">
        <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(u.name || u.email)}</div>
        <div class="row" style="margin-top:6px"><span class="badge ${u.role === 'admin' ? 'brand' : ''}">${u.role === 'admin' ? '운영자' : '회원'}</span>
          <span class="spacer"></span>
          <button class="btn ghost sm" id="themeBtn" title="화면 테마">${icon('moon')}</button>
          <button class="btn ghost sm" id="logoutBtn" title="로그아웃">${icon('logout')}</button></div>
      </div>
    </aside>
    <div class="scrim" id="scrim"></div>
    <div class="main">
      <header class="topbar">
        <button class="icon-btn menu-btn" id="menuBtn" aria-label="메뉴">${icon('menu')}</button>
        <div class="title" id="pageTitle"></div>
        <a id="bgJobs" class="bg-jobs" hidden></a>
        <div id="topActions" class="row"></div>
      </header>
      <main class="content" id="view"></main>
    </div>
    <nav class="bottombar">${BOTTOM.map((b) => `<a href="${b.href}" data-bnav="${b.href}">${icon(b.icon)}<span>${b.label}</span></a>`).join('')}</nav>
  </div>`;
}

function markActive() {
  const h = location.hash || '#/';
  document.querySelectorAll('[data-nav]').forEach((a) => {
    const item = NAV.find((x) => x.href === a.dataset.nav);
    const on = item.match ? item.match.test(h) : h.startsWith(item.href);
    a.classList.toggle('active', on);
  });
  document.querySelectorAll('[data-bnav]').forEach((a) => {
    const item = BOTTOM.find((x) => x.href === a.dataset.bnav);
    a.classList.toggle('active', item.match ? item.match.test(h) : h.startsWith(item.href));
  });
}

function bindShell() {
  const shell = $('#shell');
  $('#menuBtn').onclick = () => shell.classList.add('nav-open');
  // 모바일: 긴 안내문은 두 줄로 접어 두고, 누르면 펼침
  shell.addEventListener('click', (e) => {
    const h = e.target.closest('.card-head div.hint');
    if (h && window.matchMedia('(max-width: 600px)').matches && !e.target.closest('a,button,input,select,label')) h.classList.toggle('open');
  });
  $('#scrim').onclick = () => shell.classList.remove('nav-open');
  shell.querySelectorAll('.nav a').forEach((a) => a.addEventListener('click', () => shell.classList.remove('nav-open')));
  $('#logoutBtn').onclick = async () => { await api.post('/auth/logout'); state.user = null; location.hash = '#/login'; };
  $('#themeBtn').onclick = () => {
    const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const next = cur === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('ta_theme', next); } catch { /* 저장 불가 환경 */ }
    applyTheme();
  };
}

// ---------- 백그라운드 AI 이미지 생성 ----------
// 다른 화면·다른 상품으로 가도 제작은 서버에서 계속된다. 상단에 진행 상황을 보여주고, 끝나면 알려준다.
const bg = { timer: null, known: new Map(), busy: false };
async function checkJobs() {
  const pill = $('#bgJobs');
  if (!state.user || !pill || bg.busy) return;
  bg.busy = true;
  clearTimeout(bg.timer);
  let r = null;
  try { r = await api.get('/media/jobs/active'); } catch { r = null; } finally { bg.busy = false; }
  if (!r) { bg.timer = setTimeout(checkJobs, 20000); return; }
  for (const f of r.finished) {
    if (!bg.known.has(f.id)) continue;
    // 그 상품의 이미지 화면을 보고 있으면 화면에서 알려줌
    if (document.querySelector(`#jobPanel[data-job="${f.id}"]`)) continue;
    toast(`‘${f.title}’ AI 이미지 ${f.status_label} · 눌러서 보기`, ['failed', 'budget_blocked'].includes(f.job_status) ? 'bad' : '', { href: `#/create/${f.product_id}/media`, ms: 9000 });
  }
  bg.known = new Map(r.items.map((j) => [j.id, j]));
  if (!r.items.length) { pill.hidden = true; return; }
  const one = r.items.length === 1 ? r.items[0] : null;
  pill.hidden = false;
  pill.href = one ? `#/create/${one.product_id}/media` : '#/drafts';
  pill.title = r.items.map((j) => `${j.title} · ${j.cancel_requested ? '취소 중' : `${j.percent ?? 0}%`}`).join('\n');
  pill.innerHTML = `<span class="spin"></span><span>${one ? `이미지 생성 중 ${one.cancel_requested ? '(취소 중)' : `${one.percent ?? 0}%`}` : `이미지 생성 ${r.items.length}개 진행 중`}</span>`;
  bg.timer = setTimeout(checkJobs, 5000);
}

let renderSeq = 0;
async function route() {
  if (state.cleanup) { try { state.cleanup(); } catch { /* noop */ } state.cleanup = null; }
  // 화면 번호: 이전 화면이 늦게 끝나도 새 화면을 덮어쓰거나 정리 함수를 바꾸지 못하게
  const seq = ++renderSeq;
  const h = location.hash || '#/';
  const pub = PUBLIC.find(([re]) => re.test(h.split('?')[0]));
  if (pub) {
    if (state.user && pub[1] !== 'reset') { location.hash = '#/'; return; }
    document.body.classList.remove('has-actionbar');
    const mod = await import('./pages/auth.js');
    const root = $('#app');
    root.innerHTML = '';
    mod[pub[1]](root, { onLogin: (u) => { state.user = u; location.hash = '#/'; } });
    window.__taBooted = true;
    return;
  }
  if (!state.user) { location.hash = '#/login'; return; }
  if (!$('#shell')) { $('#app').innerHTML = shellHtml(); bindShell(); }
  window.__taBooted = true;
  markActive();
  checkJobs();
  const path = h.split('?')[0];
  const query = Object.fromEntries(new URLSearchParams(h.split('?')[1] || ''));
  const found = ROUTES.find(([re]) => re.test(path));
  const view = $('#view');
  document.body.classList.remove('has-actionbar', 'in-product');
  $('#topActions').innerHTML = '';
  if (!found) { view.innerHTML = '<div class="empty">페이지를 찾을 수 없습니다.</div>'; return; }
  const [re, loader, names = []] = found;
  const m = path.match(re);
  const params = Object.fromEntries(names.map((nm, i) => [nm, m[i + 1]]));
  view.innerHTML = '<div class="card"><div class="skeleton" style="width:40%"></div><div class="skeleton" style="margin-top:10px"></div></div>';
  try {
    const mod = await loader();
    if (seq !== renderSeq) return;
    const ctx = {
      el: view, params, query, user: state.user, alive: () => seq === renderSeq,
      setTitle: (t) => { $('#pageTitle').textContent = t; document.title = `${t} · 스레드 오토파일럿`; },
      setActions: (html) => { $('#topActions').innerHTML = html; return $('#topActions'); },
      refreshUser: async () => { state.user = (await api.get('/auth/me')).user; },
    };
    const cleanup = await mod.render(ctx);
    // 그사이 다른 화면으로 넘어갔으면 이 화면의 타이머·폴링을 바로 정리 (작업 자체는 서버에서 계속)
    if (seq !== renderSeq) { if (typeof cleanup === 'function') { try { cleanup(); } catch { /* noop */ } } return; }
    if (typeof cleanup === 'function') state.cleanup = cleanup;
    window.scrollTo(0, 0);
  } catch (e) {
    if (seq !== renderSeq) return;
    view.innerHTML = `<div class="alert bad"><b>${esc(e.message)}</b>${e.hint ? `<div>${esc(e.hint)}</div>` : ''}</div>`;
  }
}

async function boot() {
  applyTheme();
  // 로그인 확인: 서버가 응답하지 않으면 빈(검은) 화면으로 멈추지 않고 이유와 다시 시도 버튼
  let me = null;
  for (let i = 0; i < 2 && !me; i++) {
    try { me = await api('/auth/me', { timeoutMs: 12000 }); } catch (e) {
      if (e.status && e.status < 500) { me = { user: null }; break; } // 4xx: 로그인 안 됨
      if (i === 1) { window.__taBooted = true; window.__taReport?.('boot_me', e.message, String(e.status)); window.__taBootFail?.(`${esc(e.message)} ${esc(e.hint || '')}`); return; }
      await new Promise((r) => setTimeout(r, 2500));
    }
  }
  state.user = me.user;
  window.addEventListener('hashchange', route);
  window.addEventListener('ta:jobs', () => checkJobs());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkJobs(); });
  window.addEventListener('ta:unauth', () => {
    if (state.user) { state.user = null; toast('세션이 만료되었습니다. 다시 로그인하세요.', 'bad'); location.hash = '#/login'; }
  });
  route();
}

boot();
