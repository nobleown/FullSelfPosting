'use strict';
const { request } = require('./http');
const settings = require('../settings');
const creds = require('../credentials');
const { AppError } = require('../errors');

const base = () => settings.getSection('endpoints').threads_graph_base;

function qs(params) {
  return new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
}

async function call(ownerId, path, { method = 'GET', params = {}, token } = {}) {
  const c = token ? { access_token: token } : creds.resolve(ownerId, 'threads');
  const url = `${base()}${path}?${qs({ ...params, access_token: c.access_token })}`;
  const r = await request('threads', url, { method, ownerId, endpointLabel: `threads ${method} ${path.replace(/\d{6,}/g, ':id')}` });
  return r.body;
}

async function test(ownerId) {
  const c = creds.resolve(ownerId, 'threads');
  let me;
  try {
    me = await call(ownerId, '/me', { params: { fields: 'id,username' } });
  } catch (e) {
    if (e.code === 'PROVIDER_AUTH_FAILED') {
      e.message = 'Threads 액세스 토큰이 유효하지 않습니다(만료·형식 오류·다른 서비스 토큰).';
      e.hint = 'Meta 개발자 앱 > Threads API > 설정의 사용자 토큰 생성기에서 새 토큰을 발급하세요. 단기 토큰은 “장기 토큰으로 변환”으로 60일 토큰으로 바꿀 수 있습니다.';
    }
    throw e;
  }
  if (c.user_id && String(me.id) !== String(c.user_id)) {
    throw new AppError('VALIDATION', { message: `입력한 사용자 ID(${c.user_id})가 토큰의 계정(@${me.username}, ID ${me.id})과 다릅니다.`, hint: '사용자 ID 칸을 비우면 토큰으로 자동 설정됩니다.' });
  }
  let keywordSearch = 'unknown';
  try {
    await call(ownerId, '/keyword_search', { params: { q: '추천', search_type: 'TOP', fields: 'id', limit: 1 } });
    keywordSearch = 'granted';
  } catch (e) {
    keywordSearch = `unavailable:${e.code}`;
  }
  creds.updateMeta(c._row.id, { username: me.username, threads_user_id: me.id, keyword_search: keywordSearch });
  return { ok: true, detail: `@${me.username} 연결됨 · 키워드 검색: ${keywordSearch === 'granted' ? '사용 가능' : '권한 없음'}`, username: me.username, keyword_search: keywordSearch };
}

/** 장기 토큰 갱신 (만료 60일, 24시간 경과 후 갱신 가능) */
async function refreshToken(ownerId) {
  const c = creds.resolve(ownerId, 'threads');
  const r = await request('threads', `${base().replace(/\/v1\.0$/, '')}/refresh_access_token?${qs({ grant_type: 'th_refresh_token', access_token: c.access_token })}`, { ownerId });
  if (!r.body?.access_token) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: 'access_token 없음' });
  creds.replaceSecretField(c._row.id, 'access_token', r.body.access_token);
  const expiresAt = r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000).toISOString() : null;
  creds.updateMeta(c._row.id, { token_expires_at: expiresAt, refreshed_at: new Date().toISOString() });
  return { ok: true, expires_at: expiresAt };
}

/** 공식 키워드 검색 (threads_keyword_search 권한 필요). 타인 게시물의 반응 지표는 제공되지 않는다. */
async function keywordSearch(ownerId, q, { since, until, limit = 50 } = {}) {
  const body = await call(ownerId, '/keyword_search', {
    params: { q, search_type: 'TOP', fields: 'id,text,media_type,media_url,permalink,timestamp,username,shortcode', since, until, limit },
  });
  return body?.data || [];
}

function userId(ownerId) {
  const c = creds.resolve(ownerId, 'threads');
  return c._meta.threads_user_id || c.user_id || 'me';
}

/** 단기 토큰(1시간) → 장기 토큰(60일). 앱 시크릿은 변환에만 쓰고 저장하지 않는다. */
async function exchangeToken(ownerId, shortToken, appSecret) {
  if (!shortToken || !appSecret) throw new AppError('VALIDATION', { message: '단기 토큰과 앱 시크릿이 모두 필요합니다.' });
  const root = base().replace(/\/v1\.0$/, '');
  const r = await request('threads', `${root}/access_token?${qs({ grant_type: 'th_exchange_token', client_secret: appSecret.trim(), access_token: shortToken.trim() })}`, { ownerId, endpointLabel: 'threads access_token exchange' });
  if (!r.body?.access_token) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: 'access_token 없음' });
  creds.save(ownerId, 'threads', { access_token: r.body.access_token });
  const row = creds.resolve(ownerId, 'threads');
  creds.updateMeta(row._row.id, { token_expires_at: r.body.expires_in ? new Date(Date.now() + r.body.expires_in * 1000).toISOString() : null, exchanged_at: new Date().toISOString() });
  return { ok: true, expires_in: r.body.expires_in };
}

async function createContainer(ownerId, params) {
  const body = await call(ownerId, `/${userId(ownerId)}/threads`, { method: 'POST', params });
  if (!body?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: '컨테이너 ID 없음' });
  return body.id;
}

async function containerStatus(ownerId, id) {
  return call(ownerId, `/${id}`, { params: { fields: 'id,status,error_message' } });
}

async function publish(ownerId, creationId) {
  const body = await call(ownerId, `/${userId(ownerId)}/threads_publish`, { method: 'POST', params: { creation_id: creationId } });
  if (!body?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: '게시 ID 없음' });
  return body.id;
}

async function getPost(ownerId, id) {
  return call(ownerId, `/${id}`, { params: { fields: 'id,permalink,timestamp' } });
}

// ---------------- Threads 로그인 (OAuth) ----------------
const OAUTH_SCOPES = ['threads_basic', 'threads_content_publish', 'threads_manage_replies', 'threads_read_replies'];

function appCreds() {
  const a = creds.resolve(0, 'threads_app', { required: false });
  if (!a) throw new AppError('PROVIDER_NOT_CONFIGURED', { provider: 'threads', message: 'Threads 계정 연결용 Meta 앱 정보가 등록되어 있지 않습니다.', hint: '운영자가 API 연결 > Meta Threads > “Threads 앱 설정(운영자)”에 앱 ID와 앱 시크릿을 등록해야 합니다.' });
  return a;
}

function authorizeUrl({ redirectUri, state, keywordSearch = false }) {
  const a = appCreds();
  const scope = [...OAUTH_SCOPES, ...(keywordSearch ? ['threads_keyword_search'] : [])].join(',');
  return `https://threads.net/oauth/authorize?${qs({ client_id: a.app_id, redirect_uri: redirectUri, scope, response_type: 'code', state })}`;
}

/** 인증 코드 → 단기 토큰 → 장기 토큰(60일) → 저장 */
async function completeOAuth(ownerId, { code, redirectUri }) {
  const a = appCreds();
  const root = base().replace(/\/v1\.0$/, '');
  const short = await request('threads', `${root}/oauth/access_token`, {
    method: 'POST', ownerId, endpointLabel: 'threads oauth access_token',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: qs({ client_id: a.app_id, client_secret: a.app_secret, grant_type: 'authorization_code', redirect_uri: redirectUri, code: String(code).replace(/#_$/, '') }),
  });
  if (!short.body?.access_token) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: '단기 토큰 없음' });
  const long = await request('threads', `${root}/access_token?${qs({ grant_type: 'th_exchange_token', client_secret: a.app_secret, access_token: short.body.access_token })}`, { ownerId, endpointLabel: 'threads access_token exchange' });
  if (!long.body?.access_token) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: '장기 토큰 없음' });
  creds.save(ownerId, 'threads', { access_token: long.body.access_token });
  const row = creds.resolve(ownerId, 'threads');
  creds.updateMeta(row._row.id, { threads_user_id: short.body.user_id ? String(short.body.user_id) : undefined, token_expires_at: long.body.expires_in ? new Date(Date.now() + long.body.expires_in * 1000).toISOString() : null, connected_via: 'oauth', exchanged_at: new Date().toISOString() });
  return { ok: true, user_id: short.body.user_id, expires_in: long.body.expires_in };
}

module.exports = { authorizeUrl, completeOAuth, OAUTH_SCOPES, test, refreshToken, exchangeToken, keywordSearch, createContainer, containerStatus, publish, getPost };
