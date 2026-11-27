'use strict';
const { request } = require('./http');
const settings = require('../settings');
const creds = require('../credentials');
const { AppError } = require('../errors');

function base() {
  return settings.getSection('endpoints').gemini_base;
}

/** 연결 테스트: 모델 목록 조회 (무과금) */
async function test(ownerId) {
  const c = creds.resolve(ownerId, 'gemini');
  const r = await request('gemini', `${base()}/models?pageSize=100`, { headers: { 'x-goog-api-key': c.api_key }, ownerId });
  const models = (r.body?.models || []).map((m) => m.name?.replace(/^models\//, '')).filter(Boolean);
  const textModel = settings.getSection('models').gemini_text_model;
  return {
    ok: true,
    detail: `사용 가능 모델 ${models.length}개`,
    models: models.slice(0, 50),
    text_model_available: models.includes(textModel),
  };
}

function imagePart(buf, mime) {
  return { inlineData: { mimeType: mime || 'image/jpeg', data: Buffer.from(buf).toString('base64') } };
}

/**
 * JSON 구조화 출력. 서버에서 schema 검증은 별도로 수행한다.
 */
async function generateJSON({ ownerId, model, system, parts, schema, temperature = 0.2, timeoutMs = 90000 }) {
  const c = creds.resolve(ownerId, 'gemini');
  const m = model || settings.getSection('models').gemini_text_model;
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseMimeType: 'application/json', temperature, ...(schema ? { responseSchema: schema } : {}) },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  const r = await request('gemini', `${base()}/models/${encodeURIComponent(m)}:generateContent`, {
    method: 'POST', headers: { 'x-goog-api-key': c.api_key, 'content-type': 'application/json' }, body, ownerId, timeoutMs,
  });
  const text = (r.body?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) {
    const reason = r.body?.promptFeedback?.blockReason || r.body?.candidates?.[0]?.finishReason || 'empty';
    throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'gemini', detail: `응답 없음: ${reason}` });
  }
  try {
    return { model: m, json: JSON.parse(text), usage: r.body?.usageMetadata || null };
  } catch {
    throw new AppError('GEMINI_SCHEMA_INVALID', { provider: 'gemini', detail: 'JSON 파싱 실패' });
  }
}

/** Gemini 이미지 편집 모델 (Nano Banana 계열). 텍스트 분석 모델을 이미지 모델로 호출하지 않는다. */
async function editImage({ ownerId, model, prompt, images, timeoutMs = 120000 }) {
  if (!/image/i.test(model)) throw new AppError('MODEL_DISABLED', { message: '이미지 생성용 Gemini 모델이 아닙니다.', detail: model });
  const c = creds.resolve(ownerId, 'gemini');
  const parts = [{ text: prompt }, ...images.map((i) => imagePart(i.buffer, i.mime))];
  const r = await request('gemini', `${base()}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', headers: { 'x-goog-api-key': c.api_key, 'content-type': 'application/json' },
    body: { contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '3:4' } } },
    ownerId, timeoutMs,
  });
  const out = (r.body?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
  if (!out) throw new AppError('GENERATION_FAILED', { provider: 'gemini', detail: r.body?.candidates?.[0]?.finishReason || '이미지 없음' });
  return { buffer: Buffer.from(out.inlineData.data, 'base64'), mime: out.inlineData.mimeType || 'image/png' };
}

/**
 * Google 검색 그라운딩: 웹에서 확인되는 정보를 찾아 답하고 출처(URL)를 함께 반환한다.
 * (구조화 출력과 동시에 쓸 수 없어 텍스트로 받은 뒤 서버에서 JSON 을 추출한다)
 */
async function groundedSearch({ ownerId, model, prompt, timeoutMs = 90000 }) {
  const c = creds.resolve(ownerId, 'gemini');
  const m = model || settings.getSection('models').gemini_text_model;
  const r = await request('gemini', `${base()}/models/${encodeURIComponent(m)}:generateContent`, {
    method: 'POST', headers: { 'x-goog-api-key': c.api_key, 'content-type': 'application/json' },
    body: { contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.2 } },
    ownerId, timeoutMs,
  });
  const cand = r.body?.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'gemini', detail: `검색 응답 없음: ${cand?.finishReason || r.body?.promptFeedback?.blockReason || 'empty'}` });
  const sources = [];
  for (const ch of cand?.groundingMetadata?.groundingChunks || []) {
    if (ch.web?.uri && !sources.some((s) => s.uri === ch.web.uri)) sources.push({ title: ch.web.title || ch.web.uri, uri: ch.web.uri });
  }
  return { model: m, text, sources, queries: cand?.groundingMetadata?.webSearchQueries || [] };
}

module.exports = { test, generateJSON, editImage, imagePart, groundedSearch };
