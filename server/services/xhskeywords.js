'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const { logError } = require('./logs');

/**
 * 상품별 샤오홍슈(小红书) 검색어 (2026-12-14 사용자 요청).
 * 쿠팡 링크·상품명으로 바로 시작한 상품은 발굴 카드가 없어 검색어가 없었다 → 상품 단위로 확보해 상품 카드 아래에 계속 보여 준다.
 *  1) 발굴 카드에서 시작한 상품: 발굴이 현지 글을 근거로 만든 검색어를 그대로 이어받는다 (무료)
 *  2) 그 밖의 상품: 고른 쿠팡 상품명으로 Gemini 에 한 번 물어 만든다 (약 2원, 이 스레드 비용에 기록)
 * 결과는 상품 attributes(xhs_keywords·xhs_keywords_by·xhs_keywords_for·xhs_keywords_at)에 저장해 다시 묻지 않는다.
 * 쿠팡 상품이 바뀌면(이름이 달라지면) 한 번 더 만든다. 못 만든 경우도 같은 이름으로는 다시 묻지 않고, "다시 만들기"(force)로만 다시 묻는다.
 */
const SCHEMA = { type: 'OBJECT', required: ['keywords'], properties: { keywords: { type: 'ARRAY', items: { type: 'STRING' } } } };

function recordCost(ownerId, productId, model, note) {
  const krw = settings.getSection('budget').gemini_call_krw || 0;
  if (krw > 0) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: model, krw, status: 'estimated', note });
  return krw;
}

/**
 * 이 상품의 샤오홍슈 검색어를 돌려준다 (없으면 만든다).
 * @returns {{ keywords: string[], source: 'discovery'|'ai'|null, generated: boolean, cost_krw: number, reason?: string, message?: string }}
 */
async function ensure(ownerId, productId, { force = false } = {}) {
  const products = require('./products');
  const discovery = require('./discovery');
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  const saved = discovery.cleanXhsKeywords(attrs.xhs_keywords);
  const result = (keywords, extra = {}) => ({ keywords, source: keywords.length ? (attrs.xhs_keywords_by || null) : null, generated: false, cost_krw: 0, ...extra });
  const save = (keywords, by, forName) => {
    products.patch(ownerId, productId, { attributes: { xhs_keywords: keywords, xhs_keywords_by: by, xhs_keywords_for: forName || null, xhs_keywords_at: db.now() } });
    return keywords;
  };
  const cand = p.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const name = String(cand?.name || p.title || '').replace(/\s+/g, ' ').trim();

  if (!force) {
    // 1) 발굴에서 온 검색어 (현지 글 근거) — 있으면 그대로
    if (saved.length && attrs.xhs_keywords_by === 'discovery') return result(saved);
    const d = db.one('SELECT xhs_keywords FROM discovery_products WHERE owner_id = ? AND (product_id = ? OR id = ?) ORDER BY product_id = ? DESC LIMIT 1',
      ownerId, productId, Number(attrs.discovery_id) || 0, productId);
    const dk = discovery.cleanXhsKeywords(db.J(d?.xhs_keywords, []));
    if (dk.length) { save(dk, 'discovery', null); return { keywords: dk, source: 'discovery', generated: false, cost_krw: 0 }; }
    // 2) 같은 쿠팡 상품 이름으로 이미 만들었으면(결과가 비었어도) 다시 묻지 않음
    if (attrs.xhs_keywords_at && (attrs.xhs_keywords_for || '') === name) return result(saved);
  }
  if (!name) return result(saved, { reason: 'NO_NAME', message: '쿠팡 상품을 고르면 샤오홍슈 검색어를 만들어 드려요.' });
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return result(saved, { reason: 'NO_GEMINI', message: 'Gemini 키가 연결되어 있지 않아 샤오홍슈 검색어를 만들 수 없어요. 설정 → 연결에서 Gemini 키를 넣어 주세요.' });
  const cost = settings.getSection('budget').gemini_call_krw || 0;
  const budget = require('./budget');
  if (!budget.inProbe() && cost > 0 && budget.productSpent(productId).remaining < cost) {
    return result(saved, { reason: 'BUDGET', message: '이 스레드의 비용 상한에 거의 닿아 샤오홍슈 검색어를 만들지 않았어요.' });
  }
  const gemini = require('../providers/gemini');
  const info = [['상품명(쿠팡)', name], ['브랜드', attrs.brand], ['모델', attrs.model], ['품목', attrs.product_name || attrs.category]].filter(([, v]) => v && String(v).trim());
  let r;
  try {
    r = await gemini.generateJSON({ ownerId, temperature: 0, schema: SCHEMA,
      system: '당신은 중국 생활용품 쇼핑(샤오홍슈·타오바오)에 밝은 상품 검색 전문가입니다.',
      parts: [{ text: ['아래 한국 쿠팡 상품과 같은 상품의 영상·사진을 샤오홍슈에서 찾으려고 해요.', `keywords: ${discovery.XHS_KEYWORD_RULE}`, '상품 정보에 없는 기능·브랜드를 지어내지 마세요.', '', ...info.map(([k, v]) => `${k}: ${String(v).slice(0, 120)}`)].join('\n') }] });
  } catch (e) {
    logError(ownerId, 'xhs_keywords', e, { product_id: productId });
    return result(saved, { reason: 'FAILED', message: '샤오홍슈 검색어를 만들지 못했어요. 잠시 뒤 다시 만들어 주세요.' });
  }
  const keywords = discovery.cleanXhsKeywords(r.json?.keywords);
  const krw = recordCost(ownerId, productId, r.model, `샤오홍슈 검색어 · 상품 #${productId}`);
  save(keywords, 'ai', name);
  return { keywords, source: keywords.length ? 'ai' : null, generated: true, cost_krw: krw, ...(keywords.length ? {} : { reason: 'EMPTY', message: '이 상품에 맞는 검색어를 찾지 못했어요. 다시 만들어 보거나 쿠팡 상품명으로 직접 검색해 보세요.' }) };
}

module.exports = { ensure };
