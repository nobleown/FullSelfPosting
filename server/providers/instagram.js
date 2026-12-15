'use strict';
const { request } = require('./http');
const settings = require('../settings');
const { AppError } = require('../errors');

/**
 * 인스타그램 게시 (Instagram 로그인 방식 API · graph.instagram.com) — 프로페셔널(비즈니스·크리에이터) 계정만 가능.
 * 미디어는 공개 HTTPS 주소로 넘기고(사진은 JPEG), 컨테이너 → 처리 완료 확인 → 게시 → 댓글 순서.
 * acct: { access_token, external_id } (services/social.resolve 결과)
 */
const base = () => settings.getSection('endpoints').instagram_graph_base;
const root = () => base().replace(/\/v\d+\.\d+$/, '');
const qs = (p) => new URLSearchParams(Object.entries(p).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

async function call(ownerId, path, acct, { method = 'GET', params = {} } = {}) {
  // POST 는 본문(form)으로 보냄: 인스타그램 본문은 최대 2,200자라 주소에 넣으면 길이 제한에 걸릴 수 있음
  const post = method === 'POST';
  const url = `${base()}${path}?${qs(post ? { access_token: acct.access_token } : { ...params, access_token: acct.access_token })}`;
  const r = await request('instagram', url, { method, ownerId, endpointLabel: `instagram ${method} ${path.replace(/\d{6,}/g, ':id')}`,
    ...(post ? { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: qs(params) } : {}) });
  return r.body;
}

/** 토큰 확인: 프로페셔널 계정 ID·아이디 */
async function me(ownerId, token) {
  const r = await request('instagram', `${base()}/me?${qs({ fields: 'user_id,username,name,account_type,profile_picture_url', access_token: token })}`, { ownerId, endpointLabel: 'instagram GET /me' });
  return r.body || {};
}

async function createContainer(ownerId, acct, params) {
  const body = await call(ownerId, '/me/media', acct, { method: 'POST', params });
  if (!body?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'instagram', detail: '컨테이너 ID 없음' });
  return String(body.id);
}
/** status_code: IN_PROGRESS | FINISHED | ERROR | EXPIRED | PUBLISHED */
async function containerStatus(ownerId, acct, id) {
  const b = await call(ownerId, `/${id}`, acct, { params: { fields: 'status_code,status' } });
  return { status: b?.status_code || null, error_message: b?.status || null };
}
async function publish(ownerId, acct, creationId) {
  const body = await call(ownerId, '/me/media_publish', acct, { method: 'POST', params: { creation_id: creationId } });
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
  const b = await call(ownerId, '/me/content_publishing_limit', acct, { params: { fields: 'quota_usage,config' } });
  const d = b?.data?.[0] || {};
  return { used: d.quota_usage ?? null, total: d.config?.quota_total ?? null };
}
/** 장기 토큰(60일) 갱신 — 발급 24시간 뒤부터 가능 */
async function refreshToken(ownerId, token) {
  const r = await request('instagram', `${root()}/refresh_access_token?${qs({ grant_type: 'ig_refresh_token', access_token: token })}`, { ownerId, endpointLabel: 'instagram refresh_access_token' });
  if (!r.body?.access_token) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'instagram', detail: 'access_token 없음' });
  return { access_token: r.body.access_token, expires_in: r.body.expires_in || null };
}

/**
 * 게시물 삭제 시도. 메타는 2025-12 "IG Media Deleting API"를 페이스북 로그인 방식으로 안내했고,
 * 이 앱이 쓰는 인스타그램 로그인 방식(graph.instagram.com)에서 되는지는 확인되지 않아
 * 거부되면 호출한 쪽이 "앱에서 직접 지우기"로 안내한다.
 */
async function deleteMedia(ownerId, acct, id) {
  const body = await call(ownerId, `/${id}`, acct, { method: 'DELETE' });
  if (body && body.success === false) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'instagram', detail: '삭제 응답 success=false' });
  return true;
}

module.exports = { me, createContainer, containerStatus, publish, getMedia, comment, publishingLimit, refreshToken, deleteMedia };
