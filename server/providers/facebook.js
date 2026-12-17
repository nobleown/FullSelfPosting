'use strict';
const { request } = require('./http');
const settings = require('../settings');
const { AppError } = require('../errors');

/**
 * 페이스북 페이지 게시 (graph.facebook.com) — 개인 프로필에는 API로 올릴 수 없고 페이지만 가능.
 * 페이지 액세스 토큰(pages_manage_posts · pages_manage_engagement · pages_read_engagement)으로
 * 사진(여러 장이면 비공개 업로드 후 한 게시물로 묶음)·영상·글을 올리고, 게시물에 댓글(쿠팡 링크)을 단다.
 * acct: { access_token, external_id(페이지 ID) }
 */
const base = () => settings.getSection('endpoints').facebook_graph_base;
const qs = (p) => new URLSearchParams(Object.entries(p).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

async function call(ownerId, path, token, { method = 'GET', params = {} } = {}) {
  // POST 는 본문(form)으로 보냄 (긴 본문이 주소 길이 제한에 걸리지 않게)
  const post = method === 'POST';
  const url = `${base()}${path}?${qs(post ? { access_token: token } : { ...params, access_token: token })}`;
  const r = await request('facebook', url, { method, ownerId, endpointLabel: `facebook ${method} ${path.replace(/\d{6,}(_\d+)?/g, ':id')}`,
    ...(post ? { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: qs(params) } : {}) });
  return r.body;
}

/** 사용자 토큰이면 관리하는 페이지 목록(페이지 토큰 포함), 페이지 토큰이면 빈 목록 */
async function managedPages(ownerId, token) {
  try {
    const b = await call(ownerId, '/me/accounts', token, { params: { fields: 'id,name,access_token,tasks,picture{url}', limit: 50 } });
    return (b?.data || []).filter((x) => x.id && x.access_token);
  } catch (e) {
    // 페이지 토큰으로 /me/accounts 를 부르면 오류 → 페이지 토큰으로 본다
    if (['PROVIDER_BAD_REQUEST', 'PROVIDER_FORBIDDEN'].includes(e.code)) return [];
    throw e;
  }
}
/** 단기 사용자 토큰(그래프 API 탐색기, 1시간) → 60일 장기 사용자 토큰. 장기 사용자 토큰으로 받은 페이지 토큰은 만료되지 않는다 */
async function exchangeToken(ownerId, { app_id, app_secret, token }) {
  const r = await request('facebook', `${base()}/oauth/access_token?${qs({ grant_type: 'fb_exchange_token', client_id: app_id, client_secret: app_secret, fb_exchange_token: token })}`,
    { ownerId, endpointLabel: 'facebook GET /oauth/access_token' });
  if (!r.body?.access_token) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: 'access_token 없음' });
  return { access_token: r.body.access_token, expires_in: r.body.expires_in || null };
}
async function page(ownerId, token) {
  return call(ownerId, '/me', token, { params: { fields: 'id,name,picture{url}' } });
}

/** 사진 1장 비공개 업로드 (여러 장 게시물용) */
async function uploadPhoto(ownerId, acct, url) {
  const b = await call(ownerId, `/${acct.external_id}/photos`, acct.access_token, { method: 'POST', params: { url, published: 'false' } });
  if (!b?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: '사진 ID 없음' });
  return String(b.id);
}
/** 사진 1장 게시 */
async function postPhoto(ownerId, acct, url, message) {
  const b = await call(ownerId, `/${acct.external_id}/photos`, acct.access_token, { method: 'POST', params: { url, caption: message, published: 'true' } });
  if (!b?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: '게시 ID 없음' });
  return String(b.post_id || b.id);
}
/** 글(+미리 올린 사진들) 게시 */
async function postFeed(ownerId, acct, message, photoIds = []) {
  const params = { message };
  photoIds.forEach((id, i) => { params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id }); });
  const b = await call(ownerId, `/${acct.external_id}/feed`, acct.access_token, { method: 'POST', params });
  if (!b?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: '게시 ID 없음' });
  return String(b.id);
}
/** 영상 게시 (공개 주소에서 페이스북이 직접 내려받음 · 처리에 시간이 걸림) */
async function postVideo(ownerId, acct, fileUrl, description) {
  const b = await call(ownerId, `/${acct.external_id}/videos`, acct.access_token, { method: 'POST', params: { file_url: fileUrl, description } });
  if (!b?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: '영상 ID 없음' });
  return String(b.id);
}
async function permalink(ownerId, acct, id) {
  try {
    const b = await call(ownerId, `/${id}`, acct.access_token, { params: { fields: 'permalink_url' } });
    const u = b?.permalink_url || null;
    return u && u.startsWith('/') ? `https://www.facebook.com${u}` : u;
  } catch { return null; }
}
async function comment(ownerId, acct, objectId, message) {
  const b = await call(ownerId, `/${objectId}/comments`, acct.access_token, { method: 'POST', params: { message } });
  if (!b?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: '댓글 ID 없음' });
  return String(b.id);
}

/** 게시물이 아직 있는지 확인용 (없으면 공급자 오류를 그대로 던짐) */
async function getPost(ownerId, acct, id) {
  return call(ownerId, `/${id}`, acct.access_token, { params: { fields: 'id' } });
}

/** 페이지 게시물(글·사진·영상) 삭제: 페이지 토큰(pages_manage_posts) */
async function deletePost(ownerId, acct, id) {
  const body = await call(ownerId, `/${id}`, acct.access_token, { method: 'DELETE' });
  if (body && body.success === false) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: '삭제 응답 success=false' });
  return true;
}

// ── 인스타그램 음악 (Instagram Audio API) — 페이스북 로그인으로만 쓸 수 있음 (Instagram 로그인 토큰은 안 됨) ──
// 페이지에 연결된 인스타그램 비즈니스 계정이 있고, 토큰에 instagram_basic · instagram_content_publish 권한이 있어야 한다.
// 출처: Meta "Instagram Audio API" (developers.facebook.com/docs/instagram-platform/content-publishing/audio-api)
/** 이 페이지에 연결된 인스타그램 비즈니스 계정 { id, username } (없으면 null) */
async function linkedInstagram(ownerId, acct) {
  const b = await call(ownerId, `/${acct.external_id}`, acct.access_token, { params: { fields: 'instagram_business_account{id,username}' } });
  const ig = b?.instagram_business_account;
  return ig?.id ? { id: String(ig.id), username: ig.username || null } : null;
}
/** 인스타그램 음악 검색 (search_query 없으면 인기 곡) — 제3자 앱에서 쓸 수 있게 허락된 곡만 나온다 */
async function igAudioSearch(ownerId, acct, igUserId, query = '', type = 'music') {
  const b = await call(ownerId, '/ig_audio', acct.access_token, { params: { audio_type: type, user_id: igUserId, ...(query ? { search_query: query } : {}) } });
  const list = Array.isArray(b?.audio) ? b.audio : Array.isArray(b?.data) ? b.data : [];
  return list.filter((a) => a?.audio_id).map((a) => ({ audio_id: String(a.audio_id), title: a.title || '', artist: a.display_artist || '', duration_ms: Number(a.duration_in_ms) || null, ads: a.is_ads_eligible ?? null, preview: a.on_platform_audio_preview_link || null }));
}
/** 인스타그램 미디어 컨테이너 (페이스북 로그인 경로: /{ig-user-id}/media) — 릴스에 audio_configuration 으로 음악을 붙인다 */
async function igCreateContainer(ownerId, acct, igUserId, params) {
  const b = await call(ownerId, `/${igUserId}/media`, acct.access_token, { method: 'POST', params });
  if (!b?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: '인스타그램 컨테이너 ID 없음' });
  return String(b.id);
}
async function igContainerStatus(ownerId, acct, id) {
  const b = await call(ownerId, `/${id}`, acct.access_token, { params: { fields: 'status_code,status' } });
  return { status: b?.status_code || null, error_message: b?.status || null };
}
async function igPublish(ownerId, acct, igUserId, creationId) {
  const b = await call(ownerId, `/${igUserId}/media_publish`, acct.access_token, { method: 'POST', params: { creation_id: creationId } });
  if (!b?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: '인스타그램 게시 ID 없음' });
  return String(b.id);
}

module.exports = { managedPages, exchangeToken, page, uploadPhoto, postPhoto, postFeed, postVideo, permalink, comment, getPost, deletePost, linkedInstagram, igAudioSearch, igCreateContainer, igContainerStatus, igPublish };
