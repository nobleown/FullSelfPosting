'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const products = require('./products');
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * 원클릭 자동 만들기: 상품 하나를 고르면 마지막 확인(발행) 전까지 자동으로 진행한다.
 *   식별 → 쿠팡 매칭(동일 상품·실물 사진일 때만 자동 확정) → 파트너스 링크·원문 이미지 → 상품 정보 → 촬영 분석
 *   → AI 이미지 제작(기본 옵션) → 제작 완료 대기 → 글 작성 → 검토 대기
 * 상태는 상품(attributes.autopilot)에 저장해 서버가 다시 시작돼도 이어서 진행한다. 백그라운드 작업 루프가 한 번에 한 단계씩 처리.
 * 자동으로 확정하기 어려운 곳(동일 상품 불확실, 비용 상한, 연결 누락)은 멈추고 "확인 필요"로 사용자에게 넘긴다.
 */
const STEPS = [
  ['media', '원본 영상·사진 가져오기'], ['identify', '상품 식별'], ['match', '쿠팡 동일 상품 매칭'], ['info', '상품 정보 수집'], ['analyze', '촬영 분석'],
  ['produce', 'AI 이미지 제작'], ['producing', 'AI 이미지 제작'], ['write', '글 작성'],
];
const LABEL = Object.fromEntries(STEPS);

function state(p) { return db.J(p.attributes, {}).autopilot || null; }
function save(ownerId, productId, patch) {
  const p = products.getOwned(productId, ownerId);
  const cur = state(p) || {};
  const next = { ...cur, ...patch, updated_at: db.now() };
  products.patch(ownerId, productId, { attributes: { autopilot: next } });
  return next;
}

/** 시작: 인기 글(postId) 또는 이미 만든 상품(productId) */
function start(ownerId, { postId, productId } = {}) {
  if (!creds.resolve(ownerId, 'gemini', { required: false })) throw new AppError('PROVIDER_NOT_CONFIGURED', { provider: 'gemini', message: '자동 만들기는 Gemini 연결이 필요해요.' });
  if (!creds.resolve(ownerId, 'coupang', { required: false })) throw new AppError('PROVIDER_NOT_CONFIGURED', { provider: 'coupang', message: '자동 만들기는 쿠팡파트너스 연결이 필요해요.' });
  const p = productId ? products.getOwned(productId, ownerId) : products.createFromPost(ownerId, postId);
  const cur = state(p);
  if (cur?.status === 'running') return { product: products.decorate(products.getOwned(p.id, ownerId)), autopilot: cur };
  const linked = require('./linkimport').isLink(p);
  // 링크로 만들기: 원본 소재를 먼저 받아 두고(식별에 장면을 씀) AI 제작 단계는 건너뜀
  const step = p.matched_candidate_id && db.J(p.affiliate, {}).shorten_url ? 'info'
    : linked && !db.J(p.attributes, {}).link_import?.imported_at ? 'media' : 'identify';
  const st = save(ownerId, p.id, { status: 'running', step, message: null, error: null, job_id: null, started_at: db.now() });
  return { product: products.decorate(products.getOwned(p.id, ownerId)), autopilot: st };
}
function stop(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  if (!['running', 'needs_user', 'failed'].includes(state(p)?.status)) return state(p);
  return save(ownerId, productId, { status: 'stopped', message: '자동 만들기를 멈췄어요. 이어서 직접 진행할 수 있어요.' });
}
function retry(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const st = state(p);
  if (!st || st.status === 'running') return st;
  return save(ownerId, productId, { status: 'running', error: null, message: null });
}

const needsUser = (ownerId, pid, step, message) => save(ownerId, pid, { status: 'needs_user', step, message });

/** 한 단계 진행 */
async function advance(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const st = state(p);
  if (st?.status !== 'running') return st;
  const matching = require('./matching');
  const link = require('./linkimport');
  const linked = link.isLink(p);
  switch (st.step) {
    case 'media': {
      await link.importMedia(ownerId, productId);
      return save(ownerId, productId, { step: 'identify' });
    }
    case 'identify': {
      // 상품 발굴에서 온 상품처럼 이미 식별된 상품은 건너뜀
      if (!db.J(p.attributes, {}).extracted_at) await matching.extractAttributes(ownerId, productId);
      return save(ownerId, productId, { step: 'match' });
    }
    case 'match': {
      if (!p.matched_candidate_id && linked) {
        // 링크로 만들기: 같은 상품이 없으면 영상·사진 속 상품과 비슷한 상품까지 고른다
        const m = await link.matchSimilar(ownerId, productId);
        if (!m.ok) return needsUser(ownerId, productId, 'match', m.message);
      } else if (!p.matched_candidate_id) {
        let cands = matching.listCandidates(productId);
        if (!cands.length) cands = (await matching.searchCandidates(ownerId, productId)).candidates;
        // 동일 상품으로 판정되고 쿠팡 사진에 실물이 보이는 후보만 자동 확정 (일치도 높은 순)
        const best = cands.filter((c) => c.verdict === 'same' && c.image_view === 'visible').sort((a, b) => b.score - a.score)[0];
        if (!best) return needsUser(ownerId, productId, 'match', '쿠팡에서 같은 상품을 자동으로 확정하지 못했어요. 쿠팡 매칭에서 상품을 골라 주시면 이어서 진행해요.');
        await matching.confirmMatch(ownerId, productId, best.id);
      }
      const p2 = products.getOwned(productId, ownerId);
      if (!db.J(p2.affiliate, {}).shorten_url) await matching.createAffiliateLink(ownerId, productId);
      if (linked) {
        // 원본 소재가 있어도 쿠팡 상품 이미지를 받아 둔다 (권리를 확인할 수 없을 때 대신 게시)
        if (!db.one("SELECT id FROM media_assets WHERE product_id = ? AND source_type = 'coupang' AND deleted_at IS NULL LIMIT 1", productId)) {
          try { await matching.importCoupangImages(ownerId, productId); } catch (e) { logError(ownerId, 'autopilot', e, { product_id: productId, step: 'coupang_images' }); }
        }
        link.preferLinkMedia(productId);
      } else if (!db.one("SELECT id FROM media_assets WHERE product_id = ? AND kind = 'original_image' AND deleted_at IS NULL LIMIT 1", productId)) await matching.importCoupangImages(ownerId, productId);
      return save(ownerId, productId, { step: 'info' });
    }
    case 'info': {
      if (!db.J(p.attributes, {}).product_info) {
        try { await require('./productinfo').collectWeb(ownerId, productId); } catch (e) { logError(ownerId, 'autopilot', e, { product_id: productId, step: 'info' }); } // 정보 없이도 진행
      }
      return save(ownerId, productId, { step: linked ? 'write' : 'analyze' });
    }
    case 'analyze': {
      if (!require('./analysis').latest(productId)) await require('./analysis').analyze(ownerId, productId);
      return save(ownerId, productId, { step: 'produce' });
    }
    case 'produce': {
      const prod = settings.getSection('production');
      const opts = { ...(db.J(p.options, {})), ai_image: true, ai_video: false, use_real_video: false, image_count: db.J(p.options, {}).image_count || prod.default_image_count, auto_optimize: true };
      let r;
      try { r = require('./production').createJob(ownerId, productId, opts); } catch (e) {
        return needsUser(ownerId, productId, 'produce', `AI 이미지 제작을 시작하지 못했어요: ${e.message}`);
      }
      if (!r.job) return save(ownerId, productId, { step: 'write' });
      return save(ownerId, productId, { step: 'producing', job_id: r.job.id });
    }
    case 'producing': {
      const job = st.job_id ? db.one('SELECT job_status FROM generation_jobs WHERE id = ?', st.job_id) : null;
      const prod = require('./production');
      if (job && !prod.TERMINAL.includes(job.job_status)) return st; // 기다림
      if (job?.job_status === 'cancelled') return save(ownerId, productId, { status: 'stopped', message: 'AI 이미지 제작을 취소해서 자동 만들기를 멈췄어요. 이어서 직접 진행할 수 있어요.' });
      const imgs = db.one("SELECT COUNT(*) AS c FROM media_assets WHERE product_id = ? AND include_in_post = 1 AND deleted_at IS NULL AND asset_type = 'image'", productId).c;
      if (!imgs) return needsUser(ownerId, productId, 'producing', 'AI 이미지가 검수를 통과하지 못했어요. 이미지 생성 단계에서 다시 만들거나 이미지를 골라 주세요.');
      return save(ownerId, productId, { step: 'write' });
    }
    case 'write': {
      await require('./writer').generate(ownerId, productId, {});
      const v = db.J(products.getOwned(productId, ownerId).draft, {}).validation;
      products.patch(ownerId, productId, { stage: 'write' });
      if (linked) {
        // 원본을 하나도 못 가져왔으면 쿠팡 상품 이미지로 자동 대체 (사용자 선택 없이 진행)
        if (!db.one('SELECT id FROM media_assets WHERE product_id = ? AND include_in_post = 1 AND deleted_at IS NULL LIMIT 1', productId)) {
          try { link.useCoupangImages(ownerId, productId); } catch { /* 쿠팡 이미지도 없으면 글만 */ }
        }
        const none = !db.one('SELECT id FROM media_assets WHERE product_id = ? AND include_in_post = 1 AND deleted_at IS NULL LIMIT 1', productId);
        const msg = none ? '다 만들었어요. 게시할 영상·사진이 없어요. 소재 확인에서 원본을 다시 가져오거나 직접 올린 뒤 발행하세요.'
          : v?.ok ? '다 만들었어요. 글과 영상·사진을 확인하고 발행하세요.' : '다 만들었어요. 글 검사에서 고칠 점이 있으니 확인 후 발행하세요.';
        return save(ownerId, productId, { status: 'review', step: 'done', message: msg });
      }
      return save(ownerId, productId, { status: 'review', step: 'done', message: v?.ok ? '다 만들었어요. 글과 이미지를 확인하고 발행하세요.' : '다 만들었어요. 글 검사에서 고칠 점이 있으니 확인 후 발행하세요.' });
    }
    default: return save(ownerId, productId, { status: 'failed', error: `알 수 없는 단계: ${st.step}` });
  }
}

const busy = new Set();
const MAX_PARALLEL = 3;
async function runOne(ownerId, productId) {
  try { await advance(ownerId, productId); } catch (e) {
    logError(ownerId, 'autopilot', e, { product_id: productId });
    const st = state(db.one('SELECT attributes FROM products WHERE id = ?', productId) || {}) || {};
    save(ownerId, productId, { status: 'failed', error: `${LABEL[st.step] || st.step} 단계에서 멈췄어요: ${e.message}${e.hint ? ` (${e.hint})` : ''}` });
  } finally { busy.delete(productId); }
}
/**
 * 작업 루프에서 호출: 진행 중인 자동 만들기를 한 단계씩 진행한다.
 * 한 단계(분석·검색)가 수십 초 걸릴 수 있어 기다리지 않고 백그라운드로 돌린다 → 이미지 제작 등 다른 작업이 밀리지 않음. 동시에 최대 3개.
 */
function tick() {
  const rows = db.all("SELECT id, owner_id FROM products WHERE archived = 0 AND json_extract(attributes, '$.autopilot.status') = 'running' ORDER BY updated_at LIMIT 50");
  for (const r of rows) {
    if (busy.size >= MAX_PARALLEL) break;
    if (busy.has(r.id)) continue;
    busy.add(r.id);
    runOne(r.owner_id, r.id);
  }
}

module.exports = { start, stop, retry, advance, tick, STEPS, LABEL };
