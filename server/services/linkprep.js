'use strict';
const db = require('../db');
const products = require('./products');
const { logError } = require('./logs');

/**
 * 링크(샤오홍슈·도우인)로 만든 상품의 준비 작업. 쿠팡 상품 고르기 직전까지만 서버에서 진행한다.
 *   원본 영상·사진 가져오기 → 상품 식별 → 쿠팡 후보 찾기·일치도 순위
 *   100%에 가까운 같은 상품만 자동으로 골라 두고, 아니면 쿠팡 매칭 화면에서 사용자가 고른다.
 *   이후(소재 확인·글 작성·발행)는 사용자가 단계마다 직접 진행한다.
 * 상태는 상품(attributes.link_prep)에 저장해 서버가 다시 시작돼도 작업 루프가 이어서 진행한다.
 */
const STEPS = [['media', '원본 영상·사진'], ['identify', '상품 식별'], ['match', '쿠팡 후보 찾기·비교']];
const LABEL = Object.fromEntries(STEPS);

const state = (p) => db.J(p?.attributes, {}).link_prep || null;
function save(ownerId, productId, patch) {
  const cur = state(products.getOwned(productId, ownerId)) || {};
  const next = { ...cur, ...patch, updated_at: db.now() };
  products.patch(ownerId, productId, { attributes: { link_prep: next } });
  return next;
}

/** 시작 (같은 상품이 이미 준비 중이면 그대로) */
function start(ownerId, productId, { force = false } = {}) {
  const p = products.getOwned(productId, ownerId);
  const cur = state(p);
  if (cur?.status === 'running' && !force) return cur;
  const attrs = db.J(p.attributes, {});
  const V = require('./matching').IDENTIFY_V;
  const step = !attrs.link_import?.imported_at ? 'media' : (!attrs.extracted_at || attrs.identify_v !== V) ? 'identify' : 'match';
  return save(ownerId, productId, { status: 'running', step, message: null, error: null, research: false, started_at: db.now() });
}

/** 한 단계 진행 */
async function advance(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const st = state(p);
  if (st?.status !== 'running') return st;
  const link = require('./linkimport');
  switch (st.step) {
    case 'media': {
      await link.importMedia(ownerId, productId);
      return save(ownerId, productId, { step: 'identify' });
    }
    case 'identify': {
      // 처음이거나 식별 방식이 바뀐 뒤면 다시 식별 → 예전 검색어로 찾은 후보는 새 검색어로 다시 찾기
      const matching = require('./matching');
      const a = db.J(p.attributes, {});
      let research = false;
      if (!a.extracted_at || a.identify_v !== matching.IDENTIFY_V) {
        research = !!a.extracted_at || matching.listCandidates(productId).length > 0;
        await matching.extractAttributes(ownerId, productId);
      }
      return save(ownerId, productId, { step: 'match', research });
    }
    case 'match': {
      const r = await link.rankCandidates(ownerId, productId, { broaden: true, autoPick: true, research: !!st.research });
      return save(ownerId, productId, { status: 'done', step: 'done', message: r.message, picked: r.picked?.id || null });
    }
    default: return save(ownerId, productId, { status: 'failed', error: `알 수 없는 단계: ${st.step}` });
  }
}

const busy = new Set();
const MAX_PARALLEL = 3;
async function runOne(ownerId, productId) {
  try { await advance(ownerId, productId); } catch (e) {
    logError(ownerId, 'linkprep', e, { product_id: productId });
    const st = state(db.one('SELECT attributes FROM products WHERE id = ?', productId)) || {};
    save(ownerId, productId, { status: 'failed', error: `${LABEL[st.step] || st.step} 단계에서 멈췄어요: ${e.message}${e.hint ? ` (${e.hint})` : ''}` });
  } finally { busy.delete(productId); }
}
/** 작업 루프에서 호출: 준비 중인 링크 상품을 한 단계씩 (기다리지 않고 백그라운드, 동시에 최대 3개) */
function tick() {
  const rows = db.all("SELECT id, owner_id FROM products WHERE archived = 0 AND json_extract(attributes, '$.link_prep.status') = 'running' ORDER BY updated_at LIMIT 50");
  for (const r of rows) {
    if (busy.size >= MAX_PARALLEL) break;
    if (busy.has(r.id)) continue;
    busy.add(r.id);
    runOne(r.owner_id, r.id);
  }
}

module.exports = { start, advance, tick, state, STEPS, LABEL };
