'use strict';
const db = require('../db');
const { AppError, scrub } = require('../errors');

/** HTTP 상태 코드 → 오류 코드 (401/402/400을 하나의 '연결 실패'로 묶지 않는다) */
function classifyStatus(status) {
  if (status === 401) return 'PROVIDER_AUTH_FAILED';
  if (status === 402) return 'PROVIDER_PAYMENT_REQUIRED';
  if (status === 400 || status === 422) return 'PROVIDER_BAD_REQUEST';
  if (status === 403) return 'PROVIDER_FORBIDDEN';
  if (status === 404) return 'PROVIDER_ENDPOINT_NOT_FOUND';
  if (status === 429) return 'PROVIDER_RATE_LIMITED';
  if (status >= 500) return 'PROVIDER_UNAVAILABLE';
  return 'PROVIDER_BAD_RESPONSE';
}

function extractMessage(body) {
  if (!body) return '';
  if (typeof body === 'string') return body.slice(0, 500);
  const cands = [body.error?.message, body.error_message, body.message, body.detail?.message, body.detail, body.msg, body.error?.error_user_msg, body.error];
  for (const c of cands) {
    if (typeof c === 'string' && c) return c;
    if (Array.isArray(c) && c.length) return JSON.stringify(c).slice(0, 500);
  }
  return JSON.stringify(body).slice(0, 500);
}

/**
 * 외부 API 호출. 실패 시 AppError(공급자/상태별 코드) 를 던진다.
 * @returns {Promise<{status:number, body:any, headers:Headers}>}
 */
async function request(provider, url, { method = 'GET', headers = {}, body, timeoutMs = 30000, ownerId = null, raw = false, endpointLabel } = {}) {
  const started = Date.now();
  const label = endpointLabel || safeEndpoint(url);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const code = e.name === 'TimeoutError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK';
    logUsage(ownerId, provider, label, null, false, code, Date.now() - started);
    throw new AppError(code, { provider, detail: scrub(e.cause?.code || e.message) });
  }
  let parsed;
  if (raw && res.ok) {
    parsed = Buffer.from(await res.arrayBuffer());
  } else {
    const text = await res.text();
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  }
  if (!res.ok) {
    let code = classifyStatus(res.status);
    const oauth = parsed && typeof parsed === 'object' && (parsed.error?.type === 'OAuthException' || parsed.error?.code === 190);
    if (oauth && [400, 401, 403].includes(res.status)) code = 'PROVIDER_AUTH_FAILED';
    logUsage(ownerId, provider, label, res.status, false, code, Date.now() - started);
    throw new AppError(code, { provider, detail: scrub(`HTTP ${res.status}: ${extractMessage(parsed)}`) });
  }
  // 일부 공급자(TikHub 등)는 HTTP 200 + 본문 code 로 오류를 전달한다
  if (parsed && typeof parsed === 'object' && !Buffer.isBuffer(parsed) && typeof parsed.code === 'number' && parsed.code >= 400 && parsed.code < 600) {
    const code = classifyStatus(parsed.code);
    logUsage(ownerId, provider, label, parsed.code, false, code, Date.now() - started);
    throw new AppError(code, { provider, detail: scrub(`code ${parsed.code}: ${extractMessage(parsed)}`) });
  }
  logUsage(ownerId, provider, label, res.status, true, null, Date.now() - started);
  return { status: res.status, body: parsed, headers: res.headers };
}

function safeEndpoint(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`.slice(0, 200);
  } catch {
    return 'unknown';
  }
}

function logUsage(ownerId, provider, endpoint, status, ok, errorCode, ms) {
  try {
    db.run('INSERT INTO api_usage (owner_id, provider, endpoint, status_code, ok, error_code, duration_ms) VALUES (?,?,?,?,?,?,?)',
      ownerId, provider, endpoint, status, ok ? 1 : 0, errorCode, ms);
  } catch { /* 사용량 기록 실패가 본 작업을 막지 않음 */ }
}

module.exports = { request, classifyStatus, extractMessage };
