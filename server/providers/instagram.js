'use strict';
const { request } = require('./http');
const settings = require('../settings');
const { AppError } = require('../errors');

/**
 * 인스타그램 게시 — 프로페셔널(비즈니스·크리에이터) 계정만 가능.
 * 미디어는 공개 HTTPS 주소로 넘기고(사진은 JPEG), 컨테이너 → 처리 완료 확인 → 게시 → 댓글 순서.
 * acct: { access_token, external_id } (services/social.resolve 결과)
 *
 * 토큰 두 종류 (2026-12-20):
 *  - IGAA… = Instagram 로그인 토큰 → graph.instagram.com, 계정은 /me
 *  - EAA…  = Meta 통합 로그인으로 바뀐 앱의 "토큰 생성" 토큰 → graph.instagram.com 은 "Cannot parse access token"으로 거부하고
 *            graph.facebook.com 에서만 읽힌다. 계정은 인스타그램 계정 ID(/{ig-user-id})로 부른다. 갱신(ig_refresh_token) 없음.
 */
const igBase = () => settings.getSection('endpoints').instagram_graph_base;
const fbBase = () => settings.getSection('endpoints').facebook_graph_base;
const root = () => igBase().replace(/\/v\d+\.\d+$/, '');
/** Meta 통합 로그인 토큰(EAA…)인지 — 이 토큰은 graph.facebook.com 으로 보낸다 */
const isFbToken = (token) => /^EAA/.test(String(token || ''));
const base = (token) => (isFbToken(token) ? fbBase() : igBase());
/** 게시할 계정 자리: Instagram 로그인 토큰은 /me, 통합 로그인 토큰은 /{인스타그램 계정 ID} */
const self = (acct) => (isFbToken(acct.access_token) ? `/${acct.external_id}` : '/me');
const qs = (p) => new URLSearchParams(Object.entries(p).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
const label = (method, path, token) => `instagram${isFbToken(token) ? '(fb)' : ''} ${method} ${path.replace(/\d{6,}/g, ':id')}`;

async function call(ownerId, path, acct, { method = 'GET', params = {} } = {}) {
  // POST 는 본문(form)으로 보냄: 인스타그램 본문은 최대 2,200자라 주소에 넣으면 길이 제한에 걸릴 수 있음
  const post = method === 'POST';
  const url = `${base(acct.access_token)}${path}?${qs(post ? { access_token: acct.access_token } : { ...params, access_token: acct.access_token })}`;
  const r = await request('instagram', url, { method, ownerId, endpointLabel: label(method, path, acct.access_token),
    ...(post ? { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: qs(params) } : {}) });
  return r.body;
}

/** 토큰 확인 (Instagram 로그인 토큰): 프로페셔널 계정 ID·아이디 */
async function me(ownerId, token) {
  const r = await request('instagram', `${igBase()}/me?${qs({ fields: 'user_id,username,name,account_type,profile_picture_url', access_token: token })}`, { ownerId, endpointLabel: 'instagram GET /me' });
  return r.body || {};
}

const IG_FIELDS = 'id,username,name,profile_picture_url';
async function fbGet(ownerId, token, path, params) {
  const r = await request('instagram', `${fbBase()}${path}?${qs({ ...params, access_token: token })}`, { ownerId, endpointLabel: label('GET', path, token) });
  return r.body || {};
}
/**
 * 통합 로그인 토큰(EAA…)으로 게시할 수 있는 인스타그램 계정 찾기 → [{ id, username, name, profile_picture_url }]
 *  - igUserId 를 주면 그 계정만 확인 (Meta "토큰 생성" 창에 계정 이름과 함께 보이는 숫자 ID)
 *  - 아니면: 토큰이 가리키는 인스타그램 계정(/me) → 연결된 페이스북 페이지의 인스타그램 계정(/me/accounts) 순서로 찾는다
 *    → 이 토큰에 맡겨진 인스타그램 계정(/me/assigned_instagram_accounts) → 토큰에 허용된 계정 ID(debug_token)
 * 토큰 자체가 틀리면(인증 실패) 바로 그 오류를 던진다. 못 찾으면 빈 배열.
 * 돌려주는 배열의 .trace = 단계별 결과 (원인 찾기용, 토큰 없음): [{ step, ok, keys?, n?, code?, detail? }]
 */
async function linkedAccounts(ownerId, token, igUserId = null) {
  if (igUserId) {
    const b = await fbGet(ownerId, token, `/${igUserId}`, { fields: IG_FIELDS });
    return b?.id ? [{ ...b, id: String(b.id) }] : [];
  }
  const found = new Map();
  const trace = [];
  const add = (x) => { const id = x?.user_id || x?.id; if (id && x.username) found.set(String(id), { ...x, id: String(id) }); };
  // 이 방법으로 못 찾는 경우(필드 없음·권한 없음)만 넘어가고, 토큰 오류·네트워크 오류는 그대로 던진다
  const attempt = async (step, fn) => {
    try { trace.push({ step, ok: true, ...(await fn()) }); } catch (e) {
      trace.push({ step, ok: false, code: e.code, detail: String(e.detail || e.message || '').slice(0, 160) });
      if (!NOT_THIS_WAY.includes(e.code)) { e.trace = trace; throw e; }
    }
  };
  const keys = (b) => ({ keys: Object.keys(b || {}).filter((k) => k !== 'paging').join(',') });
  // 1) 토큰이 인스타그램 계정 자체를 가리킴 (인스타그램 "토큰 생성" 창에서 만든 토큰). user_id = 인스타그램 계정 ID
  await attempt('/me(user_id)', async () => { const b = await fbGet(ownerId, token, '/me', { fields: 'user_id,username,name,profile_picture_url' }); add(b); return keys(b); });
  if (!found.size) await attempt('/me(id)', async () => { const b = await fbGet(ownerId, token, '/me', { fields: IG_FIELDS }); add(b); return keys(b); });
  // 2) 페이스북 사용자 토큰: 관리하는 페이지에 연결된 인스타그램 계정
  if (!found.size) {
    await attempt('/me/accounts', async () => {
      const b = await fbGet(ownerId, token, '/me/accounts', { fields: `id,name,instagram_business_account{${IG_FIELDS}}`, limit: 100 });
      for (const pg of b?.data || []) add(pg.instagram_business_account);
      return { n: (b?.data || []).length };
    });
  }
  // 3) 이 토큰(시스템 사용자 등)에 맡겨진 인스타그램 계정
  if (!found.size) {
    await attempt('/me/assigned_instagram_accounts', async () => {
      const b = await fbGet(ownerId, token, '/me/assigned_instagram_accounts', { fields: IG_FIELDS, limit: 100 });
      for (const x of b?.data || []) add(x);
      return { n: (b?.data || []).length };
    });
  }
  // 4) 토큰에 허용된 인스타그램 계정 ID (debug_token 의 granular_scopes.target_ids)
  if (!found.size) {
    await attempt('/debug_token', async () => {
      const t = await tokenInfo(ownerId, token);
      for (const id of t.ig_ids.slice(0, 5)) await attempt('/{debug_token 계정}', async () => { const b = await fbGet(ownerId, token, `/${id}`, { fields: IG_FIELDS }); add(b); return keys(b); });
      return { n: t.ig_ids.length, keys: t.scopes.join(',') };
    });
  }
  const out = [...found.values()];
  out.trace = trace;
  return out;
}
const NOT_THIS_WAY = ['PROVIDER_BAD_REQUEST', 'PROVIDER_FORBIDDEN', 'PROVIDER_ENDPOINT_NOT_FOUND', 'PROVIDER_BAD_RESPONSE'];

/**
 * 통합 로그인 토큰 정보 (debug_token): 만료 시각(초, 0 = 만료 없음)·권한·허용된 인스타그램 계정 ID
 * 토큰 자신으로 묻는다 (앱 시크릿 불필요). 못 읽으면 오류를 던진다 — 부르는 쪽에서 선택 정보로만 쓴다.
 */
async function tokenInfo(ownerId, token) {
  const d = (await fbGet(ownerId, token, '/debug_token', { input_token: token })).data || {};
  const igIds = new Set();
  for (const g of Array.isArray(d.granular_scopes) ? d.granular_scopes : []) {
    if (/^instagram_/.test(String(g.scope || ''))) for (const id of g.target_ids || []) if (/^\d{5,25}$/.test(String(id))) igIds.add(String(id));
  }
  return { expires_at: Number(d.expires_at) || 0, scopes: Array.isArray(d.scopes) ? d.scopes : [], ig_ids: [...igIds] };
}

async function createContainer(ownerId, acct, params) {
  const body = await call(ownerId, `${self(acct)}/media`, acct, { method: 'POST', params });
  if (!body?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'instagram', detail: '컨테이너 ID 없음' });
  return String(body.id);
}
/** status_code: IN_PROGRESS | FINISHED | ERROR | EXPIRED | PUBLISHED */
async function containerStatus(ownerId, acct, id) {
  const b = await call(ownerId, `/${id}`, acct, { params: { fields: 'status_code,status' } });
  return { status: b?.status_code || null, error_message: b?.status || null };
}
async function publish(ownerId, acct, creationId) {
  const body = await call(ownerId, `${self(acct)}/media_publish`, acct, { method: 'POST', params: { creation_id: creationId } });
  if (!body?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'instagram', detail: '게시 ID 없음' });
  return String(body.id);
}
async function getMedia(ownerId, acct, id) {
  return call(ownerId, `/${id}`, acct, { params: { fields: 'id,permalink,shortcode,timestamp' } });
}
async function comment(ownerId, acct, mediaId, message) {
  const body = await call(ownerId, `/${mediaId}/comments`, acct, { method: 'POST', params: { message } });
  if (!body?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'instagram', detail: '댓글 ID 없음' });
  return String(body.id);
}
/** 24시간 안에 API로 올린 게시물 수 (공식 한도 확인용) */
async function publishingLimit(ownerId, acct) {
  const b = await call(ownerId, `${self(acct)}/content_publishing_limit`, acct, { params: { fields: 'quota_usage,config' } });
  const d = b?.data?.[0] || {};
  return { used: d.quota_usage ?? null, total: d.config?.quota_total ?? null };
}
/** 장기 토큰(60일) 갱신 — 발급 24시간 뒤부터 가능 (Instagram 로그인 토큰만. 통합 로그인 토큰은 갱신하지 않음) */
async function refreshToken(ownerId, token) {
  if (isFbToken(token)) throw new AppError('VALIDATION', { message: '이 토큰(EAA…)은 갱신하지 않는 토큰이에요.' });
  const r = await request('instagram', `${root()}/refresh_access_token?${qs({ grant_type: 'ig_refresh_token', access_token: token })}`, { ownerId, endpointLabel: 'instagram refresh_access_token' });
  if (!r.body?.access_token) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'instagram', detail: 'access_token 없음' });
  return { access_token: r.body.access_token, expires_in: r.body.expires_in || null };
}

/**
 * 게시물 삭제 시도. 메타는 2025-12 "IG Media Deleting API"를 페이스북 로그인 방식으로 안내했고,
 * 인스타그램 로그인 방식(graph.instagram.com)에서 되는지는 확인되지 않아
 * 거부되면 호출한 쪽이 "앱에서 직접 지우기"로 안내한다.
 */
async function deleteMedia(ownerId, acct, id) {
  const body = await call(ownerId, `/${id}`, acct, { method: 'DELETE' });
  if (body && body.success === false) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'instagram', detail: '삭제 응답 success=false' });
  return true;
}

module.exports = { isFbToken, me, linkedAccounts, tokenInfo, createContainer, containerStatus, publish, getMedia, comment, publishingLimit, refreshToken, deleteMedia };
