'use strict';
const db = require('../db');
const products = require('./products');
const { logError } = require('./logs');

/**
 * 링크(샤오홍슈·도우인)로 만든 상품의 준비 작업. 쿠팡 상품 고르기 직전까지만 서버에서 진행한다.
 *   원본 영상·사진 가져오기 → 상품 식별 → 웹에서 같은 상품 찾기(판매 상품명·쿠팡 번호) → 쿠팡 후보 찾기·일치도 순위
 *   100%에 가까운 같은 상품만 자동으로 골라 두고, 아니면 쿠팡 매칭 화면에서 사용자가 고른다.
 *   이후(소재 확인·글 작성·발행)는 사용자가 단계마다 직접 진행한다.
 * 상태는 상품(attributes.link_prep)에 저장해 서버가 다시 시작돼도 작업 루프가 이어서 진행한다.
 */
const STEPS = [['media', '원본 확보'], ['identify', '상품 사진 추출·분석'], ['web', '이미지 역검색·웹·네이버쇼핑 검색'], ['match', '쿠팡 후보 검증·파트너스 검색']];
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
  const WV = require('./linkimport').WEB_V;
  const RV = require('./coupangmatch').REVERSE_V;
  let step = !attrs.link_import?.imported_at ? 'media' : (!attrs.extracted_at || attrs.identify_v !== V) ? 'identify'
    : (attrs.web_find?.v !== WV || (attrs.match_images && attrs.reverse_find?.v !== RV)) ? 'web' : 'match';
  // 다시 시작(같은 링크 다시 넣기·다시 비교)이면 역검색·웹 검색부터 다시 (같은 사진 역검색은 캐시), 쿠팡도 새로 검색
  if (force && step === 'match' && attrs.match_images) step = 'web';
  return save(ownerId, productId, { status: 'running', step, phase: null, message: null, error: null, research: !!force, started_at: db.now(), try_step: null, tries: 0, resume_at: null, waits: 0 });
}

/**
 * 시도 기록: 단계를 시작하기 전에 저장해 둔다. 같은 단계가 끝나지 못한 채 다시 시작되면(서버가 그 단계에서 멈춤 — 예: 메모리 부족)
 * 횟수가 쌓인다. 두 번째 시도(원본 단계는 영상을 빼고)까지만 하고, 세 번째면 멈추고 이유를 남긴다 (재시작 무한 반복 방지).
 */
const MAX_TRIES = 2;
const MAX_WAITS = 2; // 쿠팡 검색 한도 대기 후 이어서 찾기 최대 횟수
function mark(ownerId, productId) {
  const st = state(products.getOwned(productId, ownerId)) || {};
  const tries = st.try_step === st.step ? (st.tries || 0) + 1 : 1;
  return save(ownerId, productId, { try_step: st.step, tries, tried_at: db.now() });
}

/** 한 단계 진행 */
async function advance(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const st = state(p);
  if (st?.status !== 'running') return st;
  if (st.resume_at && Date.parse(st.resume_at) > Date.now()) return st; // 쿠팡 검색 한도 대기 중
  const link = require('./linkimport');
  const { tries = 1 } = mark(ownerId, productId);
  if (tries > MAX_TRIES) {
    console.warn(`[linkprep] #${productId} ${st.step} 단계가 ${tries - 1}번 끝나지 못해 멈춤`);
    return save(ownerId, productId, { status: 'failed', error: `${LABEL[st.step] || st.step} 단계에서 서버가 여러 번 멈춰서 중단했어요. 잠시 뒤 "영상·사진과 다시 비교"를 누르거나, 소재를 직접 올려 주세요.` });
  }
  if (tries > 1) console.warn(`[linkprep] #${productId} ${st.step} 단계 다시 시도 (${tries}번째, 지난번에 끝나지 못함)`);
  switch (st.step) {
    case 'media': {
      // 지난번에 이 단계에서 서버가 멈췄으면 영상은 빼고 사진만 (영상은 소재 단계에서 다시 가져올 수 있음)
      const noVideo = tries > 1;
      console.log(`[linkprep] #${productId} 원본 가져오기 시작${noVideo ? ' (영상 제외)' : ''} rss ${Math.round(process.memoryUsage().rss / 1048576)}MB`);
      await link.importMedia(ownerId, productId, { noVideo });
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
      return save(ownerId, productId, { step: 'web', research: research || !!st.research });
    }
    case 'web': {
      // 이미지 역검색(키가 연결된 공급자만) → 텍스트 웹 검색. 하나가 안 돼도(미연결·오류) 상태만 남기고 다음 경로로 계속
      const matching = require('./matching');
      const cm = require('./coupangmatch');
      let research = !!st.research;
      if (db.J(p.attributes, {}).match_images) {
        save(ownerId, productId, { phase: '상품 사진으로 이미지 역검색' });
        try { await cm.reverseFind(ownerId, productId); } catch (e) { logError(ownerId, 'linkprep', e, { step: 'reverse', product_id: productId }); }
      }
      const prevWeb = db.J(db.one('SELECT attributes FROM products WHERE id = ?', productId).attributes, {}).web_find || {};
      if (require('../credentials').resolve(ownerId, 'gemini', { required: false })) {
        save(ownerId, productId, { phase: '웹에서 쿠팡 판매 페이지 찾기' });
        try {
          const w = await link.webFind(ownerId, productId);
          if (w.keywords.length || w.coupang_ids.length) research = research || matching.listCandidates(productId).length > 0;
        } catch (e) {
          logError(ownerId, 'linkprep', e, { step: 'web', product_id: productId });
          products.patch(ownerId, productId, { attributes: { web_find: { ...prevWeb, status: cm.statusOf(e), failed_at: db.now() } } });
        }
      } else products.patch(ownerId, productId, { attributes: { web_find: { ...prevWeb, status: 'NOT_CONFIGURED' } } });
      // 네이버쇼핑 (선택·무료): 한 번 100개씩 찾아 사진으로 같은 상품 → 그 상품명으로 쿠팡 검색
      if (require('../credentials').resolve(ownerId, 'gemini', { required: false })) {
        save(ownerId, productId, { phase: '네이버쇼핑에서 같은 상품 찾기' });
        try {
          const nf = await link.naverFind(ownerId, productId);
          if ((nf.titles || []).length || (nf.keywords || []).length) research = research || matching.listCandidates(productId).length > 0;
        } catch (e) {
          logError(ownerId, 'linkprep', e, { step: 'naver', product_id: productId });
          products.patch(ownerId, productId, { attributes: { naver_find: { v: link.NAVER_V, at: db.now(), status: cm.statusOf(e) } } });
        }
      }
      return save(ownerId, productId, { step: 'match', phase: null, research });
    }
    case 'match': {
      const waits = st.waits || 0;
      const r = await link.rankCandidates(ownerId, productId, { broaden: true, autoPick: true, research: !!st.research, autoResume: waits < MAX_WAITS });
      // 쿠팡 검색 시간당 한도에 걸렸으면 지금까지 찾은 후보는 두고, 한도가 비는 시각에 이어서 찾기 (최대 MAX_WAITS 번)
      if (r.retryAt) {
        console.log(`[linkprep] #${productId} 쿠팡 검색 한도 대기 → ${r.retryAt} 이어서 (${waits + 1}/${MAX_WAITS})`);
        return save(ownerId, productId, { status: 'running', step: 'match', phase: '쿠팡 검색 시간당 한도 대기', resume_at: r.retryAt, waits: waits + 1, research: false, tries: 0, try_step: null, message: r.message });
      }
      return save(ownerId, productId, { status: 'done', step: 'done', phase: null, resume_at: null, message: r.message, picked: r.picked?.id || null, result: r.result || null });
    }
    default: return save(ownerId, productId, { status: 'failed', error: `알 수 없는 단계: ${st.step}` });
  }
}

const busy = new Set();
const MAX_PARALLEL = 3;
// 영상 내려받기·변환은 메모리를 많이 써서 한 번에 하나만
const heavy = new Set();
async function runOne(ownerId, productId) {
  try { await advance(ownerId, productId); } catch (e) {
    logError(ownerId, 'linkprep', e, { product_id: productId });
    const st = state(db.one('SELECT attributes FROM products WHERE id = ?', productId)) || {};
    save(ownerId, productId, { status: 'failed', error: `${LABEL[st.step] || st.step} 단계에서 멈췄어요: ${e.message}${e.hint ? ` (${e.hint})` : ''}` });
  } finally { busy.delete(productId); heavy.delete(productId); }
}
/** 작업 루프에서 호출: 준비 중인 링크 상품을 한 단계씩 (기다리지 않고 백그라운드, 동시에 최대 3개 · 원본 가져오기는 1개) */
function tick() {
  const rows = db.all("SELECT id, owner_id, json_extract(attributes, '$.link_prep.step') AS step, json_extract(attributes, '$.link_prep.resume_at') AS resume_at FROM products WHERE archived = 0 AND json_extract(attributes, '$.link_prep.status') = 'running' ORDER BY updated_at LIMIT 50");
  for (const r of rows) {
    if (r.resume_at && Date.parse(r.resume_at) > Date.now()) continue; // 쿠팡 검색 한도 대기 중
    if (busy.size >= MAX_PARALLEL) break;
    if (busy.has(r.id)) continue;
    if (r.step === 'media' || r.step === 'identify') { // 영상 장면 뽑기도 메모리를 써서 원본 가져오기와 같이 하나씩
      if (heavy.size) continue;
      heavy.add(r.id);
    }
    busy.add(r.id);
    runOne(r.owner_id, r.id);
  }
}

/** 지금 바로 끝까지 진행 ('영상·사진과 다시 비교' 버튼): 작업 루프와 겹치지 않게 */
async function runNow(ownerId, productId) {
  if (busy.has(productId)) return state(products.getOwned(productId, ownerId));
  start(ownerId, productId, { force: true });
  busy.add(productId);
  try {
    for (let i = 0; i < STEPS.length + 1; i++) {
      const st = await advance(ownerId, productId);
      if (st?.status !== 'running' || st.resume_at) return st; // 끝남 또는 쿠팡 검색 한도 대기
    }
    return state(products.getOwned(productId, ownerId));
  } catch (e) {
    logError(ownerId, 'linkprep', e, { product_id: productId });
    const st = state(products.getOwned(productId, ownerId)) || {};
    save(ownerId, productId, { status: 'failed', error: `${LABEL[st.step] || st.step} 단계에서 멈췄어요: ${e.message}${e.hint ? ` (${e.hint})` : ''}` });
    throw e;
  } finally { busy.delete(productId); }
}

/**
 * 정상 종료(배포·재시작 신호 SIGTERM) 때 진행 중이던 단계의 시도 기록을 되돌린다:
 * 배포로 끊긴 건 서버가 멈춘 게 아니니 다음 시작 때 같은 방식(영상 포함)으로 다시. 메모리 부족 강제 종료(SIGKILL)는 여기까지 오지 못해 기록이 남는다.
 */
function releaseOnShutdown(ids = busy) {
  for (const id of ids) {
    try {
      const p = db.one('SELECT owner_id, attributes FROM products WHERE id = ?', id);
      const st = state(p);
      if (st?.status === 'running' && st.try_step === st.step && st.tries > 0) save(p.owner_id, id, { tries: st.tries - 1 });
    } catch { /* 종료 중 기록 실패는 무시 */ }
  }
}

module.exports = { start, advance, tick, runNow, state, releaseOnShutdown, STEPS, LABEL, MAX_TRIES, MAX_WAITS };
