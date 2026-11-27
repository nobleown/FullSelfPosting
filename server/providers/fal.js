'use strict';
const { request } = require('./http');
const settings = require('../settings');
const creds = require('../credentials');
const { AppError } = require('../errors');

function base() {
  return settings.getSection('endpoints').fal_queue_base;
}
const authHeaders = (key) => ({ Authorization: `Key ${key}`, 'content-type': 'application/json' });

/**
 * 연결 테스트 (무과금): 존재하지 않는 요청 ID의 상태를 조회한다.
 * 401/403 → 키 오류, 404/400/422 → 인증 통과(요청 없음).
 */
async function test(ownerId) {
  const c = creds.resolve(ownerId, 'fal');
  try {
    await request('fal', `${base()}/fal-ai/longcat-video/requests/00000000-0000-0000-0000-000000000000/status`, { headers: authHeaders(c.api_key), ownerId });
    return { ok: true, detail: '인증 확인' };
  } catch (e) {
    if (['PROVIDER_ENDPOINT_NOT_FOUND', 'PROVIDER_BAD_REQUEST'].includes(e.code)) {
      return { ok: true, detail: '인증 통과 (무과금 상태 조회 기준). 실제 생성 테스트는 운영자가 비용 확인 후 별도 실행합니다.' };
    }
    throw e;
  }
}

/** 큐 제출: 반드시 응답의 request_id 와 status/response/cancel URL 을 저장한다 */
async function submit(ownerId, endpoint, input) {
  const c = creds.resolve(ownerId, 'fal');
  const r = await request('fal', `${base()}/${endpoint}`, { method: 'POST', headers: authHeaders(c.api_key), body: input, ownerId, timeoutMs: 60000 });
  const b = r.body || {};
  if (!b.request_id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'fal', detail: 'request_id 없음' });
  return { request_id: b.request_id, status_url: b.status_url, response_url: b.response_url, cancel_url: b.cancel_url };
}

function appPath(endpoint) {
  // fal 큐 상태 URL 은 owner/app 두 단계만 사용
  return endpoint.split('/').slice(0, 2).join('/');
}

async function status(ownerId, endpoint, ref) {
  const c = creds.resolve(ownerId, 'fal');
  const url = ref.status_url || `${base()}/${appPath(endpoint)}/requests/${ref.request_id}/status`;
  const r = await request('fal', url, { headers: authHeaders(c.api_key), ownerId });
  return r.body || {}; // { status: IN_QUEUE | IN_PROGRESS | COMPLETED, queue_position?, error? }
}

async function result(ownerId, endpoint, ref) {
  const c = creds.resolve(ownerId, 'fal');
  const url = ref.response_url || `${base()}/${appPath(endpoint)}/requests/${ref.request_id}`;
  const r = await request('fal', url, { headers: authHeaders(c.api_key), ownerId, timeoutMs: 60000 });
  return r.body || {};
}

async function cancel(ownerId, endpoint, ref) {
  const c = creds.resolve(ownerId, 'fal');
  const url = ref.cancel_url || `${base()}/${appPath(endpoint)}/requests/${ref.request_id}/cancel`;
  const r = await request('fal', url, { method: 'PUT', headers: authHeaders(c.api_key), ownerId });
  return r.body || {};
}

async function download(ownerId, url) {
  const r = await request('fal', url, { raw: true, ownerId, timeoutMs: 120000, endpointLabel: 'fal-cdn download' });
  return r.body;
}

module.exports = { test, submit, status, result, cancel, download };
