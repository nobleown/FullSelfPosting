'use strict';
const db = require('../db');
const gemini = require('../providers/gemini');
const settings = require('../settings');
const products = require('./products');
const assets = require('./assets');
const analysisSvc = require('./analysis');
const { AppError } = require('../errors');

/**
 * 상품 정보(특징·장점·사양) 수집
 * - 쿠팡파트너스 API 는 상품 검색·파트너스 링크 생성에만 사용한다.
 * - 상세 정보는 (1) Gemini + Google 검색 그라운딩으로 제조사·판매처·리뷰 등 공개 웹 정보를 출처와 함께 수집하거나
 *   (2) 사용자가 상세페이지에서 캡처한 이미지·복사한 텍스트를 분석해서 얻는다.
 * - 쿠팡 상품 페이지를 서버가 직접 크롤링하지 않는다 (이용약관·robots 정책, 봇 차단으로 불안정).
 * - 수집 비용은 제작 1건 상한(150원)과 별도로 '상품 정보 수집' 비용으로 기록한다.
 */
const INFO_VERSION = 'info-v1';
const S = { type: 'STRING' };
const SA = { type: 'ARRAY', items: S };
const INFO_SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: S, features: SA, benefits: SA,
    specs: { type: 'ARRAY', items: { type: 'OBJECT', properties: { name: S, value: S }, required: ['name', 'value'] } },
    target_users: SA, cautions: SA, confidence: { type: 'NUMBER' },
  },
  required: ['summary', 'features', 'benefits', 'specs', 'target_users', 'cautions', 'confidence'],
};

function context(p) {
  const attrs = db.J(p.attributes, {});
  const cand = p.matched_candidate_id ? db.one('SELECT * FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  return { attrs, cand, name: cand?.name || p.title };
}

function extractJson(text) {
  const t = String(text).replace(/```json|```/g, '');
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(t.slice(start, end + 1)); } catch { return null; }
}

function normalize(j) {
  const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 12) : []);
  return {
    summary: String(j?.summary || '').slice(0, 400),
    features: arr(j?.features), benefits: arr(j?.benefits),
    specs: Array.isArray(j?.specs) ? j.specs.filter((s) => s && s.name && s.value).map((s) => ({ name: String(s.name).slice(0, 40), value: String(s.value).slice(0, 120) })).slice(0, 15) : [],
    target_users: arr(j?.target_users), cautions: arr(j?.cautions),
    confidence: Math.max(0, Math.min(1, Number(j?.confidence) || 0)),
  };
}

function save(ownerId, productId, info) {
  products.patch(ownerId, productId, { attributes: { product_info: info } });
  const cost = info.cost_krw || 0;
  if (cost > 0) {
    db.run(`INSERT INTO budget_ledger (owner_id, job_id, transaction_type, provider, model_id, billing_unit, quantity, actual_krw, reconciliation_status, note)
            VALUES (?, NULL, 'settle', 'gemini', ?, 'call', 1, ?, 'estimated', ?)`, ownerId, info.model, cost, `상품 정보 수집 (${info.method === 'web_search' ? '웹 검색' : '상세페이지 캡처'}) · 상품 #${productId}`);
  }
  return info;
}

/** (1) 웹 검색 기반 수집 — 출처 URL 포함 */
async function collectWeb(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const { attrs, cand, name } = context(p);
  const prompt = [
    '다음 상품의 특징·장점·사양을 웹에서 검색해 정리하세요.',
    `상품명: ${name}`,
    attrs.brand ? `브랜드: ${attrs.brand}` : '', attrs.model ? `모델: ${attrs.model}` : '',
    cand?.coupang_product_id ? `쿠팡 상품 ID: ${cand.coupang_product_id} (https://www.coupang.com/vp/products/${cand.coupang_product_id})` : '',
    '규칙: 같은 모델의 정보만 사용하고, 비슷한 다른 제품 정보는 섞지 마세요. 출처에서 확인되지 않는 효능·수치는 쓰지 마세요.',
    '과장 광고 문구는 사실만 남기고 바꿔 쓰세요. 한국어로 작성하세요.',
    '반드시 아래 형식의 JSON 하나만 출력하세요 (설명 문장 금지):',
    '{"summary":"한 줄 요약","features":["기능적 특징"],"benefits":["소비자가 얻는 장점"],"specs":[{"name":"사양명","value":"값"}],"target_users":["추천 대상"],"cautions":["주의사항·단점"],"confidence":0.0~1.0}',
  ].filter(Boolean).join('\n');
  const r = await gemini.groundedSearch({ ownerId, prompt });
  const j = extractJson(r.text);
  if (!j) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'gemini', message: '검색 결과를 정리하지 못했습니다.', detail: r.text.slice(0, 200) });
  const info = { ...normalize(j), sources: r.sources.slice(0, 10), queries: r.queries.slice(0, 5), method: 'web_search', model: r.model, version: INFO_VERSION, collected_at: db.now(), cost_krw: settings.getSection('budget').gemini_search_krw };
  if (!info.sources.length) info.confidence = Math.min(info.confidence, 0.4); // 출처 없는 결과는 신뢰도 하향
  return save(ownerId, productId, info);
}

/** (2) 상세페이지 캡처 이미지·복사 텍스트 분석 */
async function extractCapture(ownerId, productId, { text = '', images = [] }) {
  const p = products.getOwned(productId, ownerId);
  const { name } = context(p);
  const imgs = (images || []).slice(0, 6).map((d) => {
    const m = String(d).match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
    if (!m) throw new AppError('ASSET_UNSUPPORTED', { message: '캡처는 JPG/PNG/WEBP 이미지만 가능합니다.' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 5 * 1024 * 1024) throw new AppError('ASSET_TOO_LARGE', { message: '캡처 이미지는 장당 5MB 이하만 가능합니다.' });
    if (!assets.sniff(buf)) throw new AppError('ASSET_UNSUPPORTED');
    return gemini.imagePart(buf, m[1]);
  });
  const t = String(text || '').trim().slice(0, 15000);
  if (!imgs.length && t.length < 20) throw new AppError('VALIDATION', { message: '상세페이지 캡처 이미지나 복사한 텍스트를 넣어 주세요.' });
  const parts = [{ text: `아래는 "${name}" 상품 상세페이지에서 사용자가 캡처하거나 복사한 내용입니다. 여기에 실제로 적힌 정보만으로 특징·장점·사양을 정리하세요. 적혀 있지 않은 내용은 추가하지 마세요.\n\n${t}` }, ...imgs];
  const r = await gemini.generateJSON({ ownerId, parts, schema: INFO_SCHEMA, system: '당신은 커머스 상세페이지 분석가입니다. 근거 없는 내용은 쓰지 않습니다.' });
  const errs = analysisSvc.validate(INFO_SCHEMA, r.json);
  if (errs.length) throw new AppError('GEMINI_SCHEMA_INVALID', { detail: errs.slice(0, 3).join('; ') });
  const info = { ...normalize(r.json), sources: [{ title: '사용자 제공 상세페이지 내용', uri: null }], method: 'detail_capture', model: r.model, version: INFO_VERSION, collected_at: db.now(), cost_krw: settings.getSection('budget').gemini_call_krw };
  return save(ownerId, productId, info);
}

/** 사용자가 결과를 직접 다듬어 저장 */
function update(ownerId, productId, patch) {
  const p = products.getOwned(productId, ownerId);
  const cur = db.J(p.attributes, {}).product_info || {};
  const info = { ...cur, ...normalize({ ...cur, ...patch }), edited_at: db.now(), method: cur.method || 'manual', sources: cur.sources || [] };
  products.patch(ownerId, productId, { attributes: { product_info: info } });
  return info;
}

function get(p) {
  return db.J(p.attributes, {}).product_info || null;
}

module.exports = { collectWeb, extractCapture, update, get, extractJson, normalize, INFO_SCHEMA };
