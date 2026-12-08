// 공통 유틸: API 호출, DOM 헬퍼, 포맷, 토스트/모달, 오류 표시
export class ApiError extends Error {
  constructor(status, body) {
    const e = body?.error || {};
    super(e.message || `요청 실패 (${status})`);
    this.status = status;
    this.code = e.code;
    this.hint = e.hint;
    this.detail = e.detail;
    this.alternatives = e.alternatives;
    this.fields = e.fields;
  }
}

export async function api(path, { method = 'GET', body, raw, headers = {}, timeoutMs = 0 } = {}) {
  // timeoutMs: 응답이 없으면 끝없이 기다리지 않고 연결 오류로 (화면 시작 등)
  const ctl = timeoutMs ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      credentials: 'same-origin',
      headers: { 'x-requested-with': 'thread-autopilot', ...(raw ? {} : body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: raw || (body !== undefined ? JSON.stringify(body) : undefined),
      ...(ctl ? { signal: ctl.signal } : {}),
    });
  } catch (e) {
    throw new ApiError(0, { error: { code: 'NETWORK', message: e?.name === 'AbortError' ? '서버 응답이 너무 늦어요.' : '서버에 연결하지 못했어요.', hint: '인터넷 연결을 확인하고 새로고침하세요.' } });
  } finally {
    if (timer) clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  // 서버 재시작(배포)·일시 장애: GET 은 잠시 후 1회 자동 재시도
  if ([502, 503, 504].includes(res.status) && !data?.error) {
    if (method === 'GET' && !api._retry) {
      await new Promise((r) => setTimeout(r, 4000));
      api._retry = true;
      try { return await api(path, { method, body, raw, headers }); } finally { api._retry = false; }
    }
    throw new ApiError(res.status, { error: { code: 'SERVER_RESTARTING', message: '서버가 업데이트 중이거나 잠시 응답하지 않아요.', hint: '20~30초 뒤에 새로고침하거나 다시 시도하세요.' } });
  }
  if (!res.ok) {
    const err = new ApiError(res.status, data);
    if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new CustomEvent('ta:unauth'));
    throw err;
  }
  return data;
}
api.get = (p) => api(p);
api.post = (p, body = {}) => api(p, { method: 'POST', body });
api.put = (p, body = {}) => api(p, { method: 'PUT', body });
api.patch = (p, body = {}) => api(p, { method: 'PATCH', body });
api.del = (p) => api(p, { method: 'DELETE' });
/**
 * 오래 걸리는 요청: 서버가 백그라운드 작업으로 돌리고, 여기서 결과가 나올 때까지 짧게 확인(폴링)한다.
 * 화면이 멈추지 않고, 휴대폰에서 앱을 잠깐 전환해도 작업은 서버에서 계속된다.
 */
api.run = async (p, body = {}, opts = {}) => api.wait(await api(p, { method: 'POST', body, headers: { 'x-async': '1' } }), opts);
/** 파일 하나를 그대로 올리고(본문 = 파일), 서버의 백그라운드 작업(변환 등)이 끝날 때까지 기다린다 */
api.upload = async (p, file, opts = {}) => api.wait(await api(p, { method: 'POST', raw: file, headers: { 'x-async': '1', 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name || '') } }), opts);
/** 202 {task} 응답이면 작업이 끝날 때까지 확인(폴링)해 결과를 돌려준다 */
api.wait = async (first, { interval = 1500, timeoutMs = 10 * 60000 } = {}) => {
  if (!first?.task) return first; // 예전 방식(바로 결과)
  const started = Date.now();
  let t = first.task;
  while (t.status === 'running') {
    if (Date.now() - started > timeoutMs) throw new ApiError(504, { error: { code: 'TASK_TIMEOUT', message: '작업이 너무 오래 걸려요.', hint: '잠시 뒤 새로고침해 결과를 확인하세요.' } });
    await new Promise((r) => setTimeout(r, document.hidden ? interval * 3 : interval));
    try { t = (await api(`/tasks/${t.id}`)).task; } catch (e) {
      // 다른 앱으로 전환했다 돌아오면 확인 요청이 끊길 수 있음 → 작업은 서버에서 계속되니 화면이 다시 보일 때 이어서 확인
      if (!['NETWORK', 'SERVER_RESTARTING'].includes(e?.code)) throw e;
      if (document.hidden) await new Promise((r) => document.addEventListener('visibilitychange', r, { once: true }));
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  if (t.status === 'error') throw new ApiError(400, { error: t.error });
  return t.result;
};

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// KST(Asia/Seoul) 표시
const fmtDT = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export const dt = (iso) => (iso ? fmtDT.format(new Date(iso)).replace(/\. /g, '.').replace(/\.$/, '') : '-');
export function ago(iso) {
  if (!iso) return '-';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return '방금 전';
  if (s < 3600) return `${Math.floor(s / 60)}분 전`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간 전`;
  return `${Math.floor(s / 86400)}일 전`;
}
export const n = (v) => (v == null ? '—' : Number(v).toLocaleString('ko-KR'));
export const won = (v) => (v == null ? '—' : `${Number(v).toLocaleString('ko-KR')}원`);
/** datetime-local 값 ↔ KST */
export function toKstInput(iso) {
  const d = iso ? new Date(iso) : new Date(Date.now() + 3600000);
  const k = new Date(d.getTime() + 9 * 3600000);
  return k.toISOString().slice(0, 16);
}
export const fromKstInput = (v) => new Date(`${v}:00+09:00`).toISOString();

/** 알림. href 를 주면 눌러서 그 화면으로 이동 */
export function toast(msg, kind = '', { href, ms = 3800 } = {}) {
  let box = $('.toasts');
  if (!box) { box = document.createElement('div'); box.className = 'toasts'; document.body.append(box); }
  const t = document.createElement(href ? 'a' : 'div');
  t.className = `toast ${kind}`;
  t.textContent = msg;
  if (href) { t.href = href; t.addEventListener('click', () => t.remove()); }
  box.append(t);
  setTimeout(() => t.remove(), ms);
}

export function modal(html, { wide = false, cls = '' } = {}) {
  const bg = document.createElement('div');
  bg.className = 'modal-bg';
  // 이미지·영상 크게 보기는 화면 오른쪽 위에 닫기(X) 버튼을 함께 보여준다
  const x = /media-view/.test(cls) ? '<button type="button" class="modal-x" data-close aria-label="닫기" title="닫기"><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg></button>' : '';
  bg.innerHTML = `${x}<div class="modal ${wide ? 'wide' : ''} ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  const close = () => bg.remove();
  bg.addEventListener('click', (e) => { if (e.target === bg || e.target.closest('[data-close]')) close(); });
  document.addEventListener('keydown', function onKey(e) { if (e.key === 'Escape') { close(); document.removeEventListener('keydown', onKey); } });
  document.body.append(bg);
  return { el: bg.querySelector('.modal'), close };
}

export function confirmBox(message, { ok = '확인', cancel = '취소', danger = false } = {}) {
  return new Promise((resolve) => {
    const m = modal(`<p style="margin:0 0 16px;white-space:pre-line">${esc(message)}</p><div class="row" style="justify-content:flex-end"><button class="btn" data-close>${esc(cancel)}</button><button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(ok)}</button></div>`);
    m.el.querySelector('[data-ok]').onclick = () => { m.close(); resolve(true); };
    m.el.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => resolve(false)));
  });
}

/** 오류: 원인 + 해결 방법 + 대체 방안 */
export function errorBox(err, { title } = {}) {
  if (!err) return '';
  const alts = err.alternatives?.length
    ? `<ul>${err.alternatives.map((a) => `<li>${typeof a === 'string' ? esc(a) : `${esc(a.label)}${a.total_krw != null ? ` — 예상 ${won(a.total_krw)}${a.feasible ? ' ✓' : ' (초과)'}` : ''}`}</li>`).join('')}</ul>` : '';
  return `<div class="alert bad"><b>${esc(title || err.message)}</b>${title ? `<div>${esc(err.message)}</div>` : ''}
    ${err.hint ? `<div>${esc(err.hint)}</div>` : ''}${alts}
    ${err.detail ? `<details style="margin-top:6px"><summary>상세</summary><div class="mono">${esc(err.detail)}</div></details>` : ''}
    ${err.code ? `<div class="code">${esc(err.code)}</div>` : ''}</div>`;
}

export function showError(err) {
  toast(err.message || '오류가 발생했습니다.', 'bad');
}

/** 버튼 로딩 처리 */
export async function busy(btn, fn) {
  if (!btn) return fn();
  if (btn.disabled) return undefined;
  const html = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="spin"></span>${btn.dataset.busy ? esc(btn.dataset.busy) : ''}`;
  try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = html; }
}

export function debounce(fn, ms = 600) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export const ICONS = {
  chart: '<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 5-6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  filter: '<path d="M3 5h18l-7 8v6l-4 2v-8z"/>',
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>',
  fire: '<path d="M12 22c4.4 0 7-3 7-7 0-3-2-6-4-8 0 2-1 3.5-2.5 3.5C11 10.5 12 6 9 3 9 7 5 9.5 5 15c0 4 2.6 7 7 7Z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
  spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M5.6 18.4l2.8-2.8M15.6 8.4l2.8-2.8"/>',
  film: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M7 4v16M17 4v16M2 9h5M2 15h5M17 9h5M17 15h5"/>',
  pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  plug: '<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>',
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  play: '<path d="M8 5v14l11-7z" fill="currentColor"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  ext: '<path d="M14 3h7v7M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
};
export const icon = (name, attrs = '') => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" ${attrs}>${ICONS[name] || ''}</svg>`;
export const empty = (msg, sub = '') => `<div class="empty">${icon('inbox')}<div>${esc(msg)}</div>${sub ? `<div class="hint" style="margin-top:4px">${sub}</div>` : ''}</div>`;

export const STAGES = [
  { id: 'match', label: '상품 매칭', short: '매칭' },
  { id: 'assets', label: '콘텐츠 수집', short: '소재' },
  { id: 'produce', label: 'AI 콘텐츠 제작', short: '제작' },
  { id: 'edit', label: '콘텐츠 편집', short: '편집' },
  { id: 'write', label: '게시글 작성', short: '게시글' },
  { id: 'schedule', label: '예약', short: '예약' },
];

export function statusBadge(status, label) {
  const map = {
    connected: 'ok', error: 'bad', untested: 'warn', not_configured: '',
    completed: 'ok', published: 'ok', needs_review: 'warn', partial_failed: 'warn', settlement_pending: 'warn', comment_failed: 'warn', verify_needed: 'warn', waiting_media: 'brand',
    failed: 'bad', budget_blocked: 'bad', cancelled: '', scheduled: 'brand', publishing: 'brand',
    PASS: 'ok', REVIEW: 'warn', FAIL: 'bad', pass: 'ok', review: 'warn', fail: 'bad', approved: 'ok',
    success: 'ok', partial: 'warn', running: 'brand',
    same: 'ok', review_match: 'warn', different: 'bad',
  };
  return `<span class="badge ${map[status] ?? 'brand'}">${esc(label || status)}</span>`;
}
