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
  return { ok: true, detail: `@${me.username} 연결됨 · 키워드 검색: ${keywordSearch === 'granted' ? '사용 가능' : '미승인(선택 기능 · 인기 게시물 수집은 TikHub로 진행)'}`, username: me.username, keyword_search: keywordSearch };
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
async function keywordSearch(ownerId, q, { since, until, limit = 50, searchType = 'TOP' } = {}) {
  const body = await call(ownerId, '/keyword_search', {
    params: { q, search_type: searchType, fields: 'id,text,media_type,media_url,permalink,timestamp,username,shortcode', since, until, limit },
  });
  return body?.data || [];
}

function userId(ownerId, acct) {
  if (acct) return acct.threads_user_id || 'me';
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

/* acct: services/accounts.resolve() 결과 (다중 계정). 없으면 예전 단일 연결 토큰 */
async function createContainer(ownerId, params, acct) {
  const body = await call(ownerId, `/${userId(ownerId, acct)}/threads`, { method: 'POST', params, token: acct?.access_token });
  if (!body?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: '컨테이너 ID 없음' });
  return body.id;
}

async function containerStatus(ownerId, id, acct) {
  return call(ownerId, `/${id}`, { params: { fields: 'id,status,error_message' }, token: acct?.access_token });
}

async function publish(ownerId, creationId, acct) {
  const body = await call(ownerId, `/${userId(ownerId, acct)}/threads_publish`, { method: 'POST', params: { creation_id: creationId }, token: acct?.access_token });
  if (!body?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: '게시 ID 없음' });
  return body.id;
}

async function getPost(ownerId, id, acct, fields = 'id,permalink,timestamp') {
  return call(ownerId, `/${id}`, { params: { fields }, token: acct?.access_token });
}

/** 게시물(글·답글) 삭제: threads_delete 권한 필요 (하루 100건) */
async function deletePost(ownerId, id, acct) {
  const body = await call(ownerId, `/${id}`, { method: 'DELETE', token: acct?.access_token });
  if (body && body.success === false) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: '삭제 응답 success=false' });
  return true;
}

module.exports = { test, refreshToken, exchangeToken, keywordSearch, createContainer, containerStatus, publish, getPost, deletePost };
