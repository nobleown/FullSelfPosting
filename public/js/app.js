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

async function route() {
  if (state.cleanup) { try { state.cleanup(); } catch { /* noop */ } state.cleanup = null; }
  const h = location.hash || '#/';
  const pub = PUBLIC.find(([re]) => re.test(h.split('?')[0]));
  if (pub) {
    if (state.user && pub[1] !== 'reset') { location.hash = '#/'; return; }
    document.body.classList.remove('has-actionbar');
    const mod = await import('./pages/auth.js');
    const root = $('#app');
    root.innerHTML = '';
    mod[pub[1]](root, { onLogin: (u) => { state.user = u; location.hash = '#/'; } });
    return;
  }
  if (!state.user) { location.hash = '#/login'; return; }
  if (!$('#shell')) { $('#app').innerHTML = shellHtml(); bindShell(); }
  markActive();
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
    const ctx = {
      el: view, params, query, user: state.user,
      setTitle: (t) => { $('#pageTitle').textContent = t; document.title = `${t} · 스레드 오토파일럿`; },
      setActions: (html) => { $('#topActions').innerHTML = html; return $('#topActions'); },
      refreshUser: async () => { state.user = (await api.get('/auth/me')).user; },
    };
    const cleanup = await mod.render(ctx);
    if (typeof cleanup === 'function') state.cleanup = cleanup;
    window.scrollTo(0, 0);
  } catch (e) {
    view.innerHTML = `<div class="alert bad"><b>${esc(e.message)}</b>${e.hint ? `<div>${esc(e.hint)}</div>` : ''}</div>`;
  }
}

async function boot() {
  applyTheme();
  try { state.user = (await api.get('/auth/me')).user; } catch { state.user = null; }
  window.addEventListener('hashchange', route);
  window.addEventListener('ta:unauth', () => {
    if (state.user) { state.user = null; toast('세션이 만료되었습니다. 다시 로그인하세요.', 'bad'); location.hash = '#/login'; }
  });
  route();
}

boot();
