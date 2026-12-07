'use strict';
const { request } = require('./http');
const settings = require('../settings');
const creds = require('../credentials');
const { AppError } = require('../errors');
const db = require('../db');

function base() {
  return settings.getSection('endpoints').gemini_base;
}

/** 사용 가능한 모델 목록 (무과금) */
async function listModels(ownerId) {
  const c = creds.resolve(ownerId, 'gemini');
  const out = [];
  let token = '';
  for (let i = 0; i < 5; i++) {
    const r = await request('gemini', `${base()}/models?pageSize=200${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, { headers: { 'x-goog-api-key': c.api_key }, ownerId, endpointLabel: 'gemini models' });
    for (const m of r.body?.models || []) out.push({ id: String(m.name || '').replace(/^models\//, ''), methods: m.supportedGenerationMethods || [] });
    token = r.body?.nextPageToken;
    if (!token) break;
  }
  return out.filter((m) => m.id);
}

/**
 * 텍스트(분석·작성)용 모델 자동 선택 — 비용 우선.
 * 안정판 gemini-X.Y-flash-lite 최신 → flash-lite-latest → 안정판 flash → flash-latest → 기타 flash → pro.
 * 미리보기·이미지·음성·임베딩 모델은 제외한다.
 */
const PICKER_VERSION = 2;
function pickTextModel(models) {
  const gen = models.filter((m) => !m.methods.length || m.methods.includes('generateContent')).map((m) => m.id);
  const bad = /(image|tts|audio|live|embed|vision|aqa|thinking|exp|preview|robotics|computer|nano|veo|imagen|gemma|learnlm)/i;
  const ver = (id) => Number((id.match(/^gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const newest = (re) => gen.filter((id) => re.test(id)).sort((a, b) => ver(b) - ver(a))[0];
  return newest(/^gemini-\d+(\.\d+)?-flash-lite$/)
    || (gen.includes('gemini-flash-lite-latest') ? 'gemini-flash-lite-latest' : null)
    || newest(/^gemini-\d+(\.\d+)?-flash$/)
    || (gen.includes('gemini-flash-latest') ? 'gemini-flash-latest' : null)
    || gen.filter((id) => /flash/i.test(id) && !bad.test(id)).sort((a, b) => ver(b) - ver(a))[0]
    || newest(/^gemini-\d+(\.\d+)?-pro$/)
    || (gen.includes('gemini-pro-latest') ? 'gemini-pro-latest' : null)
    || null;
}

/** 고품질 추천: 안정판 gemini-X.Y-flash(경량 아님) 최신 → 없으면 pro */
function pickQualityModel(models) {
  const gen = models.filter((m) => !m.methods.length || m.methods.includes('generateContent')).map((m) => m.id);
  const ver = (id) => Number((id.match(/^gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const newest = (re) => gen.filter((id) => re.test(id)).sort((a, b) => ver(b) - ver(a))[0];
  return newest(/^gemini-\d+(\.\d+)?-flash$/) || newest(/^gemini-\d+(\.\d+)?-pro$/) || null;
}

/** 운영자 선택 목록용: 글·분석에 쓸 수 있는 Gemini 텍스트 모델만 */
function textModelChoices(models) {
  const bad = /(image|tts|audio|live|embed|vision|aqa|thinking|exp|robotics|computer|nano|veo|imagen|gemma|learnlm|customtools)/i;
  return models.filter((m) => /^gemini-/.test(m.id) && (!m.methods.length || m.methods.includes('generateContent')) && !bad.test(m.id)).map((m) => m.id)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
}

/** 실제로 쓸 텍스트 모델: 설정 모델이 종료되어 자동 교체된 기록이 있으면 그 모델 */
function textModel() {
  const configured = settings.getSection('models').gemini_text_model;
  const row = db.one('SELECT value FROM settings WHERE key = ?', 'gemini_auto_model');
  const auto = row ? db.J(row.value, null) : null;
  return auto && auto.from === configured && auto.to && auto.picker === PICKER_VERSION ? auto.to : configured;
}

async function resolveTextModel(ownerId, failed) {
  const picked = pickTextModel(await listModels(ownerId));
  if (!picked || picked === failed) return null;
  const configured = settings.getSection('models').gemini_text_model;
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('gemini_auto_model', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ from: configured, to: picked, failed, picker: PICKER_VERSION, at: new Date().toISOString() }), db.now());
  return picked;
}

/** 모델 종료(404) 시 사용 가능한 모델로 자동 교체 후 1회 재시도 (모델을 직접 지정한 호출은 제외) */
async function withTextModel(ownerId, explicit, fn) {
  const m = explicit || textModel();
  try {
    return await fn(m);
  } catch (e) {
    if (explicit || e.code !== 'PROVIDER_ENDPOINT_NOT_FOUND') throw e;
    const next = await resolveTextModel(ownerId, m).catch(() => null);
    if (!next) throw e;
    return fn(next);
  }
}

/**
 * 사고(thinking) 토큰은 출력 요금으로 과금되므로 낮게 설정한다 (Gemini 3 이상: thinkingLevel=low).
 * 모델이 지원하지 않아 400이 나면 설정 없이 1회 재시도한다.
 */
function thinkingFor(m) {
  const major = Number((m.match(/^gemini-(\d+)/) || [])[1] || 0);
  return major >= 3 ? { thinkingLevel: 'low' } : null;
}
async function withThinking(m, fn) {
  const t = thinkingFor(m);
  try {
    return await fn(t);
  } catch (e) {
    if (t && e.code === 'PROVIDER_BAD_REQUEST' && /thinking/i.test(`${e.message} ${e.detail || ''}`)) return fn(null);
    throw e;
  }
}

/** 연결 테스트: 모델 목록 조회 (무과금). 설정 모델이 없으면 사용 가능한 모델로 자동 교체 */
async function test(ownerId) {
  const list = await listModels(ownerId);
  const models = list.map((m) => m.id);
  let current = textModel();
  let switched = null;
  if (!models.includes(current)) {
    const picked = pickTextModel(list);
    if (picked) { switched = { from: current, to: picked }; current = await resolveTextModel(ownerId, current) || picked; }
  }
  return {
    ok: true,
    detail: `사용 가능 모델 ${models.length}개 · 분석 모델 ${current}${switched ? ` (종료된 ${switched.from} 대신 자동 선택)` : ''}`,
    models: models.slice(0, 50),
    text_model: current,
    text_model_available: models.includes(current),
  };
}

function imagePart(buf, mime) {
  return { inlineData: { mimeType: mime || 'image/jpeg', data: Buffer.from(buf).toString('base64') } };
}

/**
 * JSON 구조화 출력. 서버에서 schema 검증은 별도로 수행한다.
 */
async function generateJSON({ ownerId, model, system, parts, schema, temperature = 0.2, timeoutMs = 90000 }) {
  return withTextModel(ownerId, model, (m) => generateJSONWith({ ownerId, m, system, parts, schema, temperature, timeoutMs }));
}

async function generateJSONWith({ ownerId, m, system, parts, schema, temperature, timeoutMs }) {
  const c = creds.resolve(ownerId, 'gemini');
  const r = await withThinking(m, (thinking) => {
    const body = {
      contents: [{ role: 'user', parts }],
      generationConfig: { responseMimeType: 'application/json', temperature, ...(schema ? { responseSchema: schema } : {}), ...(thinking ? { thinkingConfig: thinking } : {}) },
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    return request('gemini', `${base()}/models/${encodeURIComponent(m)}:generateContent`, {
      method: 'POST', headers: { 'x-goog-api-key': c.api_key, 'content-type': 'application/json' }, body, ownerId, timeoutMs,
    });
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

/** 이미지 편집용 최신 모델 자동 선택: 안정판 flash-image 최신 → 미리보기 flash-image → pro-image (24시간 캐시) */
function pickImageModel(models) {
  const gen = models.filter((m) => !m.methods.length || m.methods.includes('generateContent')).map((m) => m.id).filter((id) => /^gemini-/.test(id) && /image/i.test(id) && !/(tts|audio|live|embed|imagen)/i.test(id));
  const ver = (id) => Number((id.match(/^gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const newest = (re) => gen.filter((id) => re.test(id)).sort((a, b) => ver(b) - ver(a))[0];
  return newest(/^gemini-\d+(\.\d+)?-flash-image$/) || newest(/flash-image/) || newest(/pro-image/) || gen.sort((a, b) => ver(b) - ver(a))[0] || null;
}
async function resolveImageModel(ownerId) {
  const row = db.one("SELECT value FROM settings WHERE key = 'gemini_image_model'");
  const c = row ? db.J(row.value, null) : null;
  if (c?.id && Date.now() - new Date(c.at).getTime() < 24 * 3600000) return c.id;
  const id = pickImageModel(await listModels(ownerId));
  if (!id) throw new AppError('MODEL_DISABLED', { provider: 'gemini', message: '연결된 Gemini 키로 쓸 수 있는 이미지 생성 모델이 없습니다.' });
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('gemini_image_model', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ id, at: new Date().toISOString() }), db.now());
  return id;
}

/** Gemini 이미지 편집 모델 (Nano Banana 계열). 텍스트 분석 모델을 이미지 모델로 호출하지 않는다. */
async function editImage({ ownerId, model, prompt, images, timeoutMs = 120000 }) {
  if (model === 'gemini-image-auto') model = await resolveImageModel(ownerId);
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
  return { buffer: Buffer.from(out.inlineData.data, 'base64'), mime: out.inlineData.mimeType || 'image/png', model };
}

/**
 * Google 검색 그라운딩: 웹에서 확인되는 정보를 찾아 답하고 출처(URL)를 함께 반환한다.
 * (구조화 출력과 동시에 쓸 수 없어 텍스트로 받은 뒤 서버에서 JSON 을 추출한다)
 */
async function groundedSearch({ ownerId, model, prompt, parts = [], timeoutMs = 90000 }) {
  return withTextModel(ownerId, model, (m) => groundedSearchWith({ ownerId, m, prompt, parts, timeoutMs }));
}

async function groundedSearchWith({ ownerId, m, prompt, parts = [], timeoutMs }) {
  const c = creds.resolve(ownerId, 'gemini');
  const r = await withThinking(m, (thinking) => request('gemini', `${base()}/models/${encodeURIComponent(m)}:generateContent`, {
    method: 'POST', headers: { 'x-goog-api-key': c.api_key, 'content-type': 'application/json' },
    body: { contents: [{ role: 'user', parts: [{ text: prompt }, ...parts] }], tools: [{ google_search: {} }], generationConfig: { temperature: 0.2, ...(thinking ? { thinkingConfig: thinking } : {}) } },
    ownerId, timeoutMs,
  }));
  const cand = r.body?.candidates?.[0];
  const text = (cand?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'gemini', detail: `검색 응답 없음: ${cand?.finishReason || r.body?.promptFeedback?.blockReason || 'empty'}` });
  const sources = [];
  for (const ch of cand?.groundingMetadata?.groundingChunks || []) {
    if (ch.web?.uri && !sources.some((s) => s.uri === ch.web.uri)) sources.push({ title: ch.web.title || ch.web.uri, uri: ch.web.uri });
  }
  return { model: m, text, sources, queries: cand?.groundingMetadata?.webSearchQueries || [] };
}

module.exports = { test, generateJSON, editImage, imagePart, groundedSearch, listModels, pickImageModel, resolveImageModel, pickTextModel, pickQualityModel, textModelChoices, textModel };
