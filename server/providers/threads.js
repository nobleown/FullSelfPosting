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
  const me = await call(ownerId, '/me', { params: { fields: 'id,username' } });
  if (c.user_id && String(me.id) !== String(c.user_id)) {
    throw new AppError('PROVIDER_BAD_REQUEST', { provider: 'threads', message: '토큰의 사용자 ID가 입력한 Threads 사용자 ID와 다릅니다.', detail: `token user ${me.id}` });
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
  return c.user_id || c._meta.threads_user_id || 'me';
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

module.exports = { test, refreshToken, keywordSearch, createContainer, containerStatus, publish, getPost };
