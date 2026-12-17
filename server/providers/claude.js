'use strict';
const SDK = require('@anthropic-ai/sdk');
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const { AppError, scrub } = require('../errors');

const Anthropic = SDK.default || SDK;

/**
 * Claude (Anthropic) — 쇼핑 스레드 글 작성 전용.
 * 공식 SDK(@anthropic-ai/sdk)로 호출하고, 오류는 사이트 공통 오류 코드로 바꿔 안내한다.
 */
function client(ownerId) {
  const c = creds.resolve(ownerId, 'anthropic');
  // fetch 를 호출 시점에 위임해 테스트의 fetch 모의(mock)도 그대로 적용되게 한다
  return new Anthropic({ apiKey: c.api_key, maxRetries: 2, timeout: 120000, fetch: (...args) => globalThis.fetch(...args) });
}

function logUsage(ownerId, endpoint, status, ok, errorCode, ms) {
  try {
    db.run('INSERT INTO api_usage (owner_id, provider, endpoint, status_code, ok, error_code, duration_ms) VALUES (?,?,?,?,?,?,?)',
      ownerId, 'anthropic', endpoint, status, ok ? 1 : 0, errorCode, ms);
  } catch { /* 사용량 기록 실패가 본 작업을 막지 않음 */ }
}

/** SDK 오류 → 사이트 오류 코드 (구체적인 것부터 확인) */
function toAppError(e) {
  const detail = scrub(`${e.status ? `HTTP ${e.status}: ` : ''}${e.error?.error?.message || e.message || ''}`).slice(0, 400);
  const P = 'anthropic';
  if (e instanceof Anthropic.AuthenticationError) return new AppError('PROVIDER_AUTH_FAILED', { provider: P, detail, hint: 'Anthropic 콘솔에서 발급한 API 키(sk-ant-로 시작)를 다시 확인하세요.' });
  if (e instanceof Anthropic.PermissionDeniedError) return new AppError('PROVIDER_FORBIDDEN', { provider: P, detail });
  if (e instanceof Anthropic.NotFoundError) return new AppError('PROVIDER_ENDPOINT_NOT_FOUND', { provider: P, detail, hint: '운영자 관리에서 Claude 글 작성 모델 ID를 확인하세요.' });
  if (e instanceof Anthropic.RateLimitError) return new AppError('PROVIDER_RATE_LIMITED', { provider: P, detail });
  if (e instanceof Anthropic.BadRequestError) {
    if (/credit balance|billing|purchase credits/i.test(detail)) {
      return new AppError('PROVIDER_PAYMENT_REQUIRED', { provider: P, detail, message: 'Claude API 크레딧 잔액이 부족합니다.', hint: 'Anthropic 콘솔(platform.claude.com) > 결제에서 크레딧을 충전하세요.' });
    }
    return new AppError('PROVIDER_BAD_REQUEST', { provider: P, detail });
  }
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new AppError('PROVIDER_TIMEOUT', { provider: P, detail });
  if (e instanceof Anthropic.APIConnectionError) return new AppError('PROVIDER_NETWORK', { provider: P, detail });
  if (e instanceof Anthropic.APIError) return new AppError(e.status >= 500 ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_BAD_RESPONSE', { provider: P, detail });
  return e;
}

async function call(ownerId, endpoint, fn) {
  const started = Date.now();
  try {
    const out = await fn(client(ownerId));
    logUsage(ownerId, endpoint, 200, true, null, Date.now() - started);
    return out;
  } catch (e) {
    const err = toAppError(e);
    logUsage(ownerId, endpoint, e.status || null, false, err.code || 'UNKNOWN', Date.now() - started);
    throw err;
  }
}

const cfg = () => settings.getSection('models');

/** 연결 테스트: 글 작성 모델 정보 조회 (무과금) */
async function test(ownerId) {
  const model = cfg().claude_writer_model;
  const m = await call(ownerId, 'models.retrieve', (c) => c.models.retrieve(model));
  return { ok: true, detail: `글 작성 모델 ${m.display_name || m.id} 사용 가능`, model: m.id };
}

/** 사용량(토큰) → 원화 비용 */
function costKrw(model, usage) {
  const price = (cfg().claude_pricing || {})[model] || (cfg().claude_pricing || {})[cfg().claude_writer_model];
  if (!price || !usage) return null;
  const rate = settings.getSection('budget').usd_krw_rate || 1500;
  const inTok = (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) * 1.25 + (usage.cache_read_input_tokens || 0) * 0.1;
  const usd = (inTok * price.input_usd_per_mtok + (usage.output_tokens || 0) * price.output_usd_per_mtok) / 1e6;
  return Math.max(1, Math.ceil(usd * rate));
}

/**
 * JSON 구조화 출력으로 글을 받는다.
 * - 사고(thinking)는 기본(적응형)으로 두고 effort 로 깊이·비용을 조절한다.
 * - 안전 분류기가 거절하면 서버측 대체 모델(fallbacks: "default")로 자동 재시도한다.
 */
/**
 * 시스템 프롬프트를 프롬프트 캐싱 블록으로 넘긴다 (2026-12-17 사용자 지시: 비용 절감).
 * 짧은 프롬프트는 Anthropic 캐시 최소 길이에 못 미쳐 그냥 통과하지만(오류 없음), 길어지면 자동으로 캐시된다.
 */
function systemBlocks(system) {
  const t = String(system || '');
  if (!t.trim()) return undefined;
  return [{ type: 'text', text: t, cache_control: { type: 'ephemeral' } }];
}

async function generateJSON({ ownerId, system, prompt, schema, model, effort }) {
  const m = model || cfg().claude_writer_model;
  const r = await call(ownerId, 'messages.create', (c) => c.beta.messages.create({
    model: m,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system: systemBlocks(system),
    messages: [{ role: 'user', content: prompt }],
    output_config: { effort: effort || cfg().claude_effort || 'low', format: { type: 'json_schema', schema } },
  }));
  if (r.stop_reason === 'refusal') {
    throw new AppError('GENERATION_FAILED', { provider: 'anthropic', message: 'Claude가 이 요청의 작성을 거절했습니다.', detail: r.stop_details?.explanation || r.stop_details?.category || 'refusal', hint: '상품 정보나 추가 요청 문구를 조정해 다시 시도하세요.' });
  }
  if (r.stop_reason === 'max_tokens') throw new AppError('GENERATION_FAILED', { provider: 'anthropic', detail: '응답이 길이 제한에서 잘렸습니다.' });
  const text = (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let json;
  try { json = JSON.parse(text); } catch { throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'anthropic', detail: 'JSON 파싱 실패' }); }
  return { model: r.model || m, json, usage: r.usage || null, cost_krw: costKrw(r.model || m, r.usage) };
}

function configured(ownerId) {
  return !!creds.resolve(ownerId, 'anthropic', { required: false });
}

module.exports = { test, generateJSON, configured, costKrw, toAppError, systemBlocks };
