'use strict';
const fs = require('node:fs');
const { once } = require('node:events');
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
  const cands = [body.error?.message, body.error_message, body.errorMessage, body.message, body.detail?.message, body.detail, body.msg, body.error?.error_user_msg, body.error];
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
    // Meta(Threads·Instagram)는 거의 모든 오류를 OAuthException 으로 준다. 토큰 문제(190·102·401)만 인증 실패,
    // 권한 부족(#10·#200~299)은 권한 없음, 나머지(#100 "대상 없음"·#24 등)는 상태 코드 그대로 (예: 400 → 잘못된 요청)
    const me = parsed && typeof parsed === 'object' ? parsed.error : null;
    const oauth = !!me && (me.type === 'OAuthException' || me.code === 190);
    if (oauth && [400, 401, 403].includes(res.status)) {
      const c = Number(me.code);
      if (res.status === 401 || c === 190 || c === 102 || [458, 459, 460, 463, 464, 467].includes(Number(me.error_subcode))) code = 'PROVIDER_AUTH_FAILED';
      else if (c === 10 || (c >= 200 && c < 300)) code = 'PROVIDER_FORBIDDEN';
    }
    const msg = extractMessage(parsed);
    // 잔액 소진을 403·400 등으로 돌려주는 공급자(fal.ai: "User is locked. Reason: Exhausted balance")
    const noBalance = /exhausted balance|insufficient (balance|credit|funds)|top up your balance|credit balance is too low|out of credits/i.test(String(msg));
    if (noBalance) code = 'PROVIDER_PAYMENT_REQUIRED';
    // TikHub 등이 일시적인 상위 서버 실패를 400 "Request failed. Please retry"로 돌려줌 → 형식 오류가 아니라 일시 장애(과금 없음)
    const transient400 = res.status === 400 && /please retry|try again later|temporarily/i.test(String(msg));
    if (transient400) code = 'PROVIDER_UNAVAILABLE';
    logUsage(ownerId, provider, label, res.status, false, code, Date.now() - started);
    const BILLING = { fal: 'fal.ai 대시보드 → Billing(fal.ai/dashboard/billing)', tikhub: 'TikHub 대시보드 → 잔액 충전', gemini: 'Google AI Studio → 결제 설정', coupang: '쿠팡파트너스' };
    throw new AppError(code, {
      provider, detail: scrub(`HTTP ${res.status}: ${msg}`),
      ...(noBalance ? { message: `${provider === 'fal' ? 'fal.ai' : provider} 크레딧 잔액이 부족해요.`, hint: `${BILLING[provider] || '공급자 대시보드'}에서 충전한 뒤 “실패한 것만 다시 생성”을 누르세요. 실패한 요청은 과금되지 않았어요.` } : {}),
      ...(transient400 ? { message: `${provider === 'tikhub' ? 'TikHub' : provider} 서버가 일시적으로 요청을 처리하지 못했어요(과금 없음).`, hint: '잠시 후 자동으로 다시 시도해요. 계속되면 조금 뒤 "지금 수집"을 눌러 보세요.' } : {}),
    });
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

/**
 * 큰 파일(영상) 내려받기: 메모리에 통째로 올리지 않고 바로 디스크에 쓴다 (서버 메모리 512MB 보호).
 * 크기가 maxBytes 를 넘으면(Content-Length 또는 받는 도중) 바로 끊고 ASSET_TOO_LARGE.
 * @returns {Promise<{status:number, bytes:number, type:string|null}>}
 */
async function downloadToFile(provider, url, { file, maxBytes = 0, headers = {}, timeoutMs = 180000, ownerId = null, endpointLabel } = {}) {
  const started = Date.now();
  const label = endpointLabel || safeEndpoint(url);
  const fail = (code, status, extra = {}) => {
    logUsage(ownerId, provider, label, status, false, code, Date.now() - started);
    return new AppError(code, { provider, ...extra });
  };
  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw fail(e.name === 'TimeoutError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK', null, { detail: scrub(e.cause?.code || e.message) });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw fail(classifyStatus(res.status), res.status, { detail: scrub(`HTTP ${res.status}: ${String(text).slice(0, 200)}`) });
  }
  const tooBig = () => fail('ASSET_TOO_LARGE', res.status, { message: `파일이 너무 커요(${Math.round(maxBytes / 1048576)}MB 초과).` });
  const len = Number(res.headers.get('content-length')) || 0;
  if (maxBytes && len > maxBytes) {
    try { await res.body?.cancel(); } catch { /* 무시 */ }
    throw tooBig();
  }
  let bytes = 0;
  const out = fs.createWriteStream(file);
  try {
    if (res.body) {
      for await (const chunk of res.body) {
        bytes += chunk.length;
        if (maxBytes && bytes > maxBytes) throw tooBig();
        if (!out.write(chunk)) await once(out, 'drain');
      }
    }
    await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
  } catch (e) {
    out.destroy();
    fs.rmSync(file, { force: true });
    if (e instanceof AppError) throw e;
    throw fail(e.name === 'TimeoutError' ? 'PROVIDER_TIMEOUT' : 'PROVIDER_NETWORK', res.status, { detail: scrub(e.cause?.code || e.message) });
  }
  logUsage(ownerId, provider, label, res.status, true, null, Date.now() - started);
  return { status: res.status, bytes, type: res.headers.get('content-type') };
}

module.exports = { request, downloadToFile, classifyStatus, extractMessage };
