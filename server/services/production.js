'use strict';
const creativeSvc = require('./creative');
const variety = require('./variety');
const imageModel = require('./imageModel');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('../db');
const settings = require('../settings');
const config = require('../config');
const fal = require('../providers/fal');
const gemini = require('../providers/gemini');
const sec = require('../security');
const assets = require('./assets');
const analysisSvc = require('./analysis');
const planner = require('./planner');
const budget = require('./budget');
const review = require('./review');
const templates = require('./templates');
const ffmpeg = require('./ffmpeg');
const watermark = require('./watermark');
const products = require('./products');
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * 비동기 제작 작업 상태 머신 (작업지시서 제16장)
 * 브라우저를 닫아도 서버 워커가 진행하며, 재시작 시 DB 상태로 복원한다.
 */
const STATUS_LABEL = {
  queued: '제작 대기', analyzing: '상품 분석 중', selecting_template: '촬영 템플릿 선택 중', planning_scenes: '장면 구성 중',
  checking_assets: '소재 확인 중', checking_budget: '제작비 확인 중', budget_reserved: '예산 예약 완료', fetching_real_video: '기존 상품 영상 확보 중',
  generating_ai_image: 'AI 실사 이미지 생성 중', ai_video_pending: 'AI 영상 생성 대기', generating_ai_video: 'AI 영상 생성 중',
  downloading: '생성 파일 다운로드 중', editing: '영상 편집 중', reviewing: '품질 검수 중', completed: '제작 완료', partial_failed: '일부 제작 실패',
  failed: '제작 실패', budget_blocked: '예산 초과로 중단', needs_review: '사용자 검토 필요', settlement_pending: '비용 정산 대기', cancelled: '작업 취소',
};
const TERMINAL = ['completed', 'partial_failed', 'failed', 'budget_blocked', 'needs_review', 'settlement_pending', 'cancelled'];
const UNKNOWN_BILLING = ['PROVIDER_NETWORK', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'];

// ---------------- 생성 ----------------
function idempotencyKey(ownerId, productId, plan, analysisId) {
  const tpl = plan.template_id ? templates.get(plan.template_id) : null;
  const basis = [ownerId, productId, JSON.stringify(plan.options), plan.reference_asset_id, plan.template_id, tpl?.template_version,
    plan.ai_video?.model_id, plan.target_seconds, plan.ai_video?.resolution, analysisSvc.PROMPT_VERSION, analysisId].join('|');
  return crypto.createHash('sha256').update(basis).digest('hex');
}

/** 새 제작이 스레드 상한 계산에 쓰는 장수·모델 */
function wantOf(rawOptions) {
  try {
    const o = planner.normalizeOptions(rawOptions || {});
    return { count: o.image_count, modelId: o.image_model };
  } catch { return {}; }
}

/**
 * 이 스레드(상품)에서 이번 제작에 쓸 수 있는 금액.
 * - job: 스레드 상한 − 이미 쓴 돈 − 글 작성 몫 (검수 불합격 재생성까지 이 안에서)
 * - plan: 처음 만드는 장면들의 예상 비용 상한 = min(제작 1건 상한, job)
 */
function jobCapFor(productId, rawOptions) {
  const b = settings.getSection('budget');
  const ps = budget.productSpent(productId, wantOf(rawOptions));
  const job = Math.max(0, ps.cap - ps.committed - (b.text_reserve_krw ?? 35));
  return { job, plan: Math.min(b.video_cap_krw, job) };
}

/** 화면에 보여줄 한도 내역: 이번 제작 최대 = min(제작 1건 상한, 스레드 한도 − 이미 쓴 금액 − 글 작성 몫) */
function capInfo(productId, rawOptions) {
  const b = settings.getSection('budget');
  const ps = budget.productSpent(productId, wantOf(rawOptions));
  const { job, plan } = jobCapFor(productId, rawOptions);
  return {
    thread_cap_krw: ps.cap, spent_krw: ps.committed, text_reserve_krw: b.text_reserve_krw ?? 35, room_krw: job,
    video_cap_krw: b.video_cap_krw, plan_cap_krw: plan, max_thread_cap_krw: budget.MAX_THREAD_CAP_KRW,
    extra_krw: Number(db.one('SELECT cap_extra_krw FROM products WHERE id = ?', productId)?.cap_extra_krw) || 0,
    limited_by: job < b.video_cap_krw ? 'thread' : 'video_cap',
  };
}

/**
 * 이 스레드 한도 올리기 (사용자 요청): 이번 제작에 쓸 수 있는 금액이 roomKrw 가 되도록 이 상품의 한도만 늘린다.
 * 다른 상품·운영자 설정은 그대로. 줄이지는 않고, 스레드 1개 최대 한도(MAX_THREAD_CAP_KRW)는 넘지 않는다.
 */
function raiseRoom(ownerId, productId, roomKrw, rawOptions) {
  products.getOwned(productId, ownerId);
  const max = budget.MAX_THREAD_CAP_KRW;
  const target = Math.floor(Number(roomKrw));
  if (!Number.isFinite(target) || target < 1 || target > max) throw new AppError('VALIDATION', { message: `금액은 1~${max}원 사이로 입력하세요.` });
  const before = capInfo(productId, rawOptions);
  const add = target - before.room_krw;
  if (add <= 0) return { ...before, added: 0 };
  if (before.thread_cap_krw + add > max) {
    throw new AppError('BUDGET_EXCEEDED', { message: `스레드 1개 한도는 최대 ${max}원이에요. 지금 ${before.thread_cap_krw}원이라 ${Math.max(0, max - before.thread_cap_krw)}원까지만 더 올릴 수 있어요.` });
  }
  db.run('UPDATE products SET cap_extra_krw = cap_extra_krw + ?, updated_at = ? WHERE id = ?', add, db.now(), productId);
  console.log(`[budget] 스레드 한도 올림 상품 #${productId} +${add}원 → 한도 ${before.thread_cap_krw + add}원 (이번 제작 최대 ${target}원)`);
  return { ...capInfo(productId, rawOptions), added: add };
}

function previewPlan(ownerId, productId, rawOptions) {
  products.getOwned(productId, ownerId);
  const analysisRow = analysisSvc.latest(productId);
  const alreadySpent = analysisRow && !analysisRow.attributed_job_id ? analysisRow.cost_krw : 0;
  const plan = planner.build({ ownerId, productId, rawOptions, analysisRow, alreadySpentKrw: alreadySpent, capKrw: jobCapFor(productId, rawOptions).plan });
  return { ...plan, cap_info: capInfo(productId, rawOptions) };
}

function createJob(ownerId, productId, rawOptions) {
  const p = products.getOwned(productId, ownerId);
  const analysisRow = analysisSvc.latest(productId);
  const alreadySpent = analysisRow && !analysisRow.attributed_job_id ? analysisRow.cost_krw : 0;
  const jobCap = jobCapFor(productId, rawOptions);
  const plan = planner.build({ ownerId, productId, rawOptions, analysisRow, alreadySpentKrw: alreadySpent, capKrw: jobCap.plan });
  if (plan.blockers.length) {
    const b = plan.blockers[0];
    throw new AppError(b.code, { message: b.message, alternatives: b.alternatives, detail: plan.blockers.slice(1).map((x) => x.message).join(' / ') || undefined });
  }
  if (!plan.finals.length && !plan.ai_images.length) {
    // 선택 없음: 기존 이미지 기반 게시물 — 유료 작업 없음
    products.patch(ownerId, productId, { options: plan.options, stage: 'edit' });
    return { job: null, plan, message: '선택된 제작 옵션이 없어 기존 이미지 기반 게시물로 진행합니다.' };
  }
  let key = idempotencyKey(ownerId, productId, plan, analysisRow?.id);
  const existing = db.one('SELECT * FROM generation_jobs WHERE idempotency_key = ?', key);
  if (existing && existing.job_status !== 'cancelled') return { job: getJob(existing.id, ownerId), plan: db.J(existing.plan, {}), duplicate: true };
  if (existing) key = `${key}:${Date.now()}`;

  const cap = jobCap.job; // 검수 불합격 재생성(이미지당 최대 3회 시도)까지 스레드 상한 안에서
  const jobId = db.tx(() => {
    const r = db.run(`INSERT INTO generation_jobs (owner_id, product_id, generation_options, plan, job_status, selected_model, reference_asset_id, template_id, prompt_version,
                       idempotency_key, budget_cap_krw, estimated_cost) VALUES (?,?,?,?, 'queued', ?,?,?,?,?,?,?)`,
    ownerId, productId, db.S(plan.options), db.S(plan), plan.ai_video?.model_id || null, plan.reference_asset_id, plan.template_id, analysisSvc.PROMPT_VERSION,
    key, cap, plan.estimate.total_krw);
    const id = Number(r.lastInsertRowid);
    let order = 0;
    for (const img of plan.ai_images) {
      db.run(`INSERT INTO generation_scenes (job_id, scene_order, scene_type, purpose, template_id, duration, model_id, extra) VALUES (?,?,?,?,?,?,?,?)`,
        id, ++order, 'ai_image', img.purpose, img.template_id, 0, img.model_id, db.S({ attempts: 0 }));
    }
    if (plan.ai_video) {
      const s = plan.finals.flatMap((f) => f.scenes).find((x) => x.type === 'ai_video');
      db.run(`INSERT INTO generation_scenes (job_id, scene_order, scene_type, purpose, template_id, action, camera, duration, model_id, extra) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        id, ++order, 'ai_video', s?.purpose || '상품 외관 소개', plan.template_id, s?.action || null, s?.camera || null, plan.ai_video.gen_seconds, plan.ai_video.model_id,
        db.S({ attempts: 0, input: plan.ai_video.input, billed_seconds: plan.ai_video.billed_seconds }));
    }
    for (const f of plan.finals) {
      for (const s of f.scenes) {
        if (s.type === 'ai_video') continue;
        db.run(`INSERT INTO generation_scenes (job_id, scene_order, scene_type, purpose, template_id, action, duration, source_asset_id, extra) VALUES (?,?,?,?,?,?,?,?,?)`,
          id, ++order, s.type, s.purpose, s.template_id || null, s.action || null, s.duration, s.source_asset_id || null, db.S({ final_key: f.key, start: s.start || 0, motion: s.motion }));
      }
    }
    if (analysisRow && !analysisRow.attributed_job_id && analysisRow.cost_krw > 0) {
      budget.recordSpent({ ownerId, jobId: id, provider: 'gemini', modelId: analysisRow.analysis_model, krw: analysisRow.cost_krw, note: '상품 분석(사전 실행)' });
      db.run('UPDATE product_analysis SET attributed_job_id = ? WHERE id = ?', id, analysisRow.id);
    }
    return id;
  });
  products.patch(ownerId, productId, { options: plan.options, stage: 'produce' });
  return { job: getJob(jobId, ownerId), plan };
}

// ---------------- 이미지 다시 만들기 ----------------
/**
 * AI 이미지 1장을 다시 만든다 (이미지 1장짜리 작업). instruction(선택)이 없으면 검수 지적·이전 장면을 바탕으로 개선한 장면으로.
 * 같은 모델이 스레드 한도에 안 들어가면 가성비 모델로, 그것도 안 되면 막는다.
 */
async function createRegenJob(ownerId, assetId, { instruction = '' } = {}) {
  const asset = assets.getOwned(assetId, ownerId);
  if (asset.kind !== 'ai_image') throw new AppError('VALIDATION', { message: 'AI 이미지만 다시 만들 수 있어요.' });
  const scene = db.one("SELECT * FROM generation_scenes WHERE generated_asset_id = ? AND scene_type = 'ai_image' ORDER BY id DESC LIMIT 1", asset.id);
  const srcJob = scene ? db.one('SELECT * FROM generation_jobs WHERE id = ?', scene.job_id) : db.one('SELECT * FROM generation_jobs WHERE product_id = ? ORDER BY id DESC LIMIT 1', asset.product_id);
  if (!srcJob) throw new AppError('NOT_FOUND', { message: '이 이미지를 만든 작업을 찾을 수 없어요.' });
  const running = db.one(`SELECT id FROM generation_jobs WHERE product_id = ? AND job_status NOT IN (${TERMINAL.map(() => '?').join(',')})`, asset.product_id, ...TERMINAL);
  if (running) throw new AppError('CONFLICT', { message: '진행 중인 제작이 끝난 뒤에 다시 만들 수 있어요.' });
  const srcPlan = db.J(srcJob.plan, {});
  const sx = db.J(scene?.extra, {});
  const idx = scene ? scenesOf(srcJob.id, 'ai_image').findIndex((x) => x.id === scene.id) : 0;
  const role = sx.role || (idx === 0 ? 'hook' : idx === 1 ? 'usage' : 'effect');
  const effectIndex = sx.effect_index ?? Math.max(0, idx - 2);
  // 모델: 같은 모델 → 한도에 안 들어가면 가성비 모델
  const m = settings.getSection('models');
  const b = settings.getSection('budget');
  const ps = budget.productSpent(asset.product_id);
  const hasDraft = !!db.J(products.getOwned(asset.product_id, ownerId).draft, {}).post_text;
  const room = ps.cap - ps.committed - (hasDraft ? 0 : (b.text_reserve_krw ?? 35)); // 글을 이미 썼으면 글 몫을 남기지 않음
  const cheap = settings.getSection('production').effect_image_model;
  const cost = (id) => budget.estimate({ aiImages: [{ model_id: id }], geminiCalls: 2 }).total_krw;
  const cands = [scene?.model_id, cheap, 'fal-ai/flux-pro/kontext', 'fal-ai/flux-2-pro/edit'].filter((id, i, arr) => id && arr.indexOf(id) === i && imageModel.usableModel(id))
    .sort((x, y) => (x === scene?.model_id ? -1 : y === scene?.model_id ? 1 : 0) || cost(x) - cost(y));
  const model = cands.find((id) => cost(id) <= room);
  if (!model) {
    throw new AppError('BUDGET_EXCEEDED', { message: `이 스레드의 ${ps.cap}원 한도에서 남은 금액(${Math.max(0, room)}원)으로는 다시 만들 수 없어요.`,
      hint: `가장 저렴한 모델도 약 ${cands.length ? cost(cands[cands.length - 1]) : '?'}원이 필요해요. 새 상품으로 시작하거나 다른 이미지를 게시에 고르세요.` });
  }
  // 장면 개선 (의도 반영 또는 자동 개선)
  const rv = db.one('SELECT * FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', asset.id);
  const issues = rv ? [...db.J(rv.failure_reasons, []), ...db.J(rv.uncertain_items, [])].map(String) : [];
  if (process.env.NODE_ENV !== 'test') await require('./refimages').collectUsageRefs(ownerId, asset.product_id).catch(() => null);
  const design = await creativeSvc.ensureDesign(ownerId, asset.product_id, { effects: role === 'effect' }).catch(() => ({}));
  const optics = await creativeSvc.ensureOptics(ownerId, asset.product_id).catch(() => null);
  const imp = await creativeSvc.improveScene(ownerId, asset.product_id, { role, prevPrompt: scene?.generation_prompt, issues, instruction: String(instruction || '').trim().slice(0, 300), physical: design.physical, operation: design.operation, optics });
  const variety = require('./variety').pick(ownerId, role, [sx.variety].filter(Boolean));
  const est = budget.estimate({ aiImages: [{ model_id: model }], geminiCalls: 1, capKrw: Math.max(0, room) });
  const plan = { ...srcPlan, options: { ...(srcPlan.options || {}), ai_image: true, ai_video: false, image_count: 1 }, ai_images: [{ order: 1, model_id: model, role, template_id: scene?.template_id || srcPlan.template_id || null, purpose: `다시 만들기 · ${imp.summary_ko}` }],
    ai_video: null, finals: [], estimate: est, blockers: [], warnings: model !== scene?.model_id ? [{ code: 'AUTO_OPTIMIZED', message: `스레드 한도(${ps.cap}원)의 남은 금액에 맞춰 가성비 모델로 다시 만들어요.` }] : [], regen: { asset_id: asset.id, role, instruction: instruction || null } };
  const key = `regen:${asset.id}:${Date.now()}`;
  const jobId = db.tx(() => {
    const id = Number(db.run(`INSERT INTO generation_jobs (owner_id, product_id, generation_options, plan, job_status, reference_asset_id, template_id, prompt_version, idempotency_key, budget_cap_krw, estimated_cost)
        VALUES (?,?,?,?, 'queued', ?,?,?,?,?,?)`, ownerId, asset.product_id, db.S(plan.options), db.S(plan), plan.reference_asset_id || null, plan.template_id || null, analysisSvc.PROMPT_VERSION, key, Math.max(0, room), est.total_krw).lastInsertRowid);
    db.run(`INSERT INTO generation_scenes (job_id, scene_order, scene_type, purpose, template_id, duration, model_id, extra) VALUES (?, 1, 'ai_image', ?, ?, 0, ?, ?)`,
      id, plan.ai_images[0].purpose, plan.ai_images[0].template_id, model,
      db.S({ attempts: 0, role, effect_index: effectIndex, prev_asset_id: role === 'effect' && effectIndex === 1 ? (scenesOf(srcJob.id, 'ai_image').find((x, i) => (x.extra.role || (i === 0 ? 'hook' : i === 1 ? 'usage' : 'effect')) === 'effect' && (x.extra.effect_index ?? Math.max(0, i - 2)) === 0)?.generated_asset_id || null) : null, regen_of: asset.id, fix_notes: issues.length ? analysisSvc.fixNotesEn(issues, db.J(rv?.technical, {}).fix_en) : null, fix_reasons_ko: issues.slice(0, 5).join('; ').slice(0, 600) || null, scene_override: imp.scene || null, instruction_en: imp.instruction_en || null, instruction_ko: instruction || null, variety }));
    return id;
  });
  return { job: getJob(jobId, ownerId), summary: imp.summary_ko, model, estimated_krw: est.total_krw };
}

/** 검수 불합격 재생성 모델 순서: 상품 모양·색 보존이 가장 좋은 모델부터 (처음 모델보다 싼 모델은 쓰지 않음) */
const QA_RETRY_MODELS = ['fal-ai/flux-2-pro/edit', 'fal-ai/flux-pro/kontext', 'fal-ai/gpt-image-1.5/edit'];

/** 재생성 고칠 점: 이번 검수 지적을 앞에, 지난 지적은 뒤에 (같은 문장은 한 번만) */
function mergeFixNotes(latest, previous) {
  const seen = new Set();
  const out = [];
  for (const part of [latest, previous].filter(Boolean).join(' ').split(/(?<=[.!?])\s+/)) {
    const k = part.trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(part.trim());
  }
  return out.join(' ').slice(0, 1000) || null;
}

// ---------------- 이미지 → 짧은 시연 영상 ----------------
/** 시연 영상 시작 장면(변화 전)을 만들 이미지 편집 모델: 사진을 그대로 두고 상태만 바꾸는 데 강한 순서 */
const START_FRAME_MODELS = ['fal-ai/flux-pro/kontext', 'fal-ai/flux-2-pro/edit', 'gemini-image-auto'];

/**
 * 영상 모델별 지난 시연 영상 검수 결과 (최종본 기준). 실패가 잦은 모델은 자동 선택에서 뒤로 미룬다.
 */
function clipModelStats() {
  const rows = db.all(`SELECT generation_model AS m, job_id, MAX(CASE WHEN validation_status IN ('pass','approved') THEN 1 ELSE 0 END) AS ok
    FROM media_assets WHERE ai_generated = 1 AND kind = 'final_video' AND validation_status IN ('pass','approved','fail')
      AND job_id IS NOT NULL AND generation_model IS NOT NULL GROUP BY generation_model, job_id`);
  const out = {};
  for (const r of rows) { const x = out[r.m] || (out[r.m] = { tries: 0, passes: 0 }); x.tries += 1; x.passes += r.ok; }
  return out;
}
const demotedModel = (st) => !!st && st.tries >= 2 && st.passes / st.tries < 0.5;

/** 지난 검수 사유 → 다음 영상 지시문에 넣을 짧은 영어 (글자·그래픽 같은 단어는 넣지 않음: 그 단어가 오히려 그림을 부름) */
const FIX_EN = [
  [/저절로|닿지 않|손보다 빠르|그리는 속도|흔적/, 'new marks appear only under the tool tip while it touches, as slowly as the hand moves; nothing else on the surface changes, and the person keeps drawing in place'],
  [/화면 숫자|숫자가 바뀜|숫자·글자 변형|디스플레이/, 'the display keeps exactly the same digits in every frame, and nothing turns on, off or moves'],
  [/색상|색이|색깔/, 'keep the exact product color and pattern from the photo'],
  [/형태|변형|구조|모양/, 'the product keeps exactly its shape the whole time'],
  [/AI 생성 티|부자연/, 'it must look like ordinary real phone footage'],
  [/손가락|인체|손이/, 'natural hands with five fingers'],
  [/허위|존재하지 않는 기능|과장/, 'show only the real action, nothing invented'],
  [/다른 상품/, 'only this one product'],
  [/글자|자막|로고|그래픽|화면|UI|계기판|숫자|아이콘|겹쳐|덧씌/, 'every frame stays plain real footage until the very end, and the single action fills the whole clip'],
];
/** 이 이미지로 만든 마지막 시연 영상이 불합격이었으면 그 이유 (다시 만들 때 피하도록) */
function lastClipFailure(assetId) {
  const j = db.one(`SELECT id, outcomes FROM generation_jobs WHERE reference_asset_id = ? AND (CASE WHEN json_valid(plan) THEN json_extract(plan, '$.clip_mode') END) IS NOT NULL
      AND job_status IN (${TERMINAL.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`, assetId, ...TERMINAL);
  if (!j) return null;
  const o = db.J(j.outcomes, {});
  const fin = Object.values(o.finals || {})[0];
  const rv = fin?.asset_id ? db.one('SELECT review_status, failure_reasons FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', fin.asset_id) : null;
  if (rv && rv.review_status !== 'FAIL') return null;
  const reasons = [...(rv ? db.J(rv.failure_reasons, []) : []), ...(fin?.error ? [fin.error] : [])].map((x) => String(x).replace(/^\[즉시 탈락\]\s*/, '')).filter(Boolean);
  if (o.overlay?.bad_at != null) reasons.unshift(`${o.overlay.bad_at}초부터 ${o.overlay.issue || '실제 영상이 아닌 화면'}`);
  if (!reasons.length) return null;
  const fixes = [...new Set(reasons.flatMap((r) => FIX_EN.filter(([re]) => re.test(r)).map(([, t]) => t)))];
  return { job_id: j.id, reasons_ko: reasons.slice(0, 3), fix_en: fixes.length ? `${fixes.join('; ')}.` : 'make it look like ordinary real phone footage of one simple action.' };
}

const CLIP_MODES = ['motion', 'shorts', 'demo'];
/** "이 장면 움직이기"는 5초 고정 (운영자 요청 2026-12). 5초보다 길게만 만드는 모델은 5초로 잘라 씀 */
const MOTION_SECONDS = 5;
const CLIP_MODE_LABEL = { motion: '이 장면 움직이기', shorts: '쇼츠처럼 새로 시작', demo: '변화 과정 보여주기' };

/**
 * 고른 AI 이미지(검수 통과·승인)로 3~5초 쇼츠형 영상을 만든다. 동작은 딱 하나 (AI 가 이미지에 맞춰 정하고, 판매자가 고칠 수 있음).
 * - motion(기본): 고른 이미지에서 시작해 실제 동작 하나 (예: 들린 커튼 모서리를 창틀에 눌러 붙이자 새던 빛이 사라짐)
 * - shorts: 쇼츠 광고처럼 사람이 상품을 막 쓰려는 첫 장면을 새로 만들고 → 그 장면에서 동작 하나
 * - demo(눈에 보이는 변화가 있는 상품 추천): 변화 전 시작 장면 → 고른 이미지로 끝나는 변화 과정
 * preview=true 면 만들지 않고 예상 비용·남은 금액·기본 문구만 돌려준다 (만들기 전에 비용을 보여주기 위해).
 * 모델: 시드댄스 Lite 기본 → Veo 3.1 Lite. 품질이 낮은 초저가 모델(LongCat)은 직접 고를 때만, 검수 실패가 잦은 모델은 뒤로.
 * 비용: 운영자가 "시연 영상 1개 상한"을 정했으면 그 한도로(스레드 한도와 따로), 아니면 이 스레드의 남은 한도 안에서만.
 */
async function videoFromImage(ownerId, assetId, opts = {}) {
  const { preview = false } = opts;
  const asset = assets.getOwned(assetId, ownerId);
  if (asset.kind !== 'ai_image' || asset.deleted_at) throw new AppError('VALIDATION', { message: 'AI 실사 이미지로만 영상을 만들 수 있어요.' });
  const SS = require('./sourcescene');
  const ss = SS.get(asset.product_id);
  const srcOk = SS.usable(ss); // 판매 상품과 작동이 다른 원문이면 그 움직임은 쓰지 않음
  const okImage = ['pass', 'approved'].includes(asset.validation_status);
  const m = settings.getSection('models');
  const b = settings.getSection('budget');
  const prod = settings.getSection('production');
  const ps = budget.productSpent(asset.product_id);
  const hasDraft = !!db.J(products.getOwned(asset.product_id, ownerId).draft, {}).post_text;
  const threadRoom = Math.max(0, ps.cap - ps.committed - (hasDraft ? 0 : (b.text_reserve_krw ?? 35)));
  const clipCap = budget.clipCap();
  const scope = clipCap > 0 ? 'clip' : 'thread';
  const room = scope === 'clip' ? clipCap : threadRoom;
  const all = Object.entries(m.video).filter(([, c]) => c.enabled && !c.retired);
  const flf = all.filter(([, c]) => c.input_style === 'first_last');
  const i2v = all.filter(([, c]) => c.input_style !== 'first_last' || c.end_frame_optional); // 시드댄스는 끝 장면 없이도 됨
  const startModelId = START_FRAME_MODELS.find((id) => m.image[id] && imageModel.usableModel(id)) || null;
  const changeProduct = srcOk && (ss.has_transformation || (ss.process_steps || []).length > 1);
  const modes = { motion: !!i2v.length, shorts: !!i2v.length, demo: !!flf.length };
  // 쇼츠형 동작 계획 (이미지마다 한 번, 약 2원). 없으면 원문 영상 분석 문구로
  const cp = await require('./clipplan').ensure(ownerId, asset).catch(() => null);
  // 숫자·글자 화면이 있는 상품(시계 등): 화면 내용은 영상 내내 고정. "화면이 켜지는 변화"는 영상 모델이 숫자를 틀리게 그려서 변화 과정 방식을 추천하지 않음
  const display = cp?.has_display ? cp.display_text_en || '' : '';
  // 흔적이 남는 동작(그리기 등)도 처음→끝 장면 방식은 피함: 두 그림 사이를 섞으면서 펜이 닿지 않은 곳에 그림이 저절로 나타남
  const an0 = analysisSvc.latest(asset.product_id)?.analysis || {};
  // 계획이 없을 때만 추정: 이 영상에서 실제로 찍을 동작 문장 + 상품명만 본다 (과정 설명·특징까지 보면 발포펜의 "드라이기" 영상도 그리기로 오인)
  const marks = cp?.marks || (cp ? null : require('./clipplan').guessMarks([srcOk && ss.video_motion, an0.product_name]));
  const suggested = changeProduct && modes.demo && !display && !marks ? 'demo' : modes.motion ? 'motion' : 'demo';
  const mode = CLIP_MODES.includes(opts.mode) && modes[opts.mode] ? opts.mode : suggested;
  const needsStart = mode !== 'motion';
  const startModel = needsStart ? startModelId : null;
  const fixedSec = mode === 'motion' ? MOTION_SECONDS : null;
  const want = fixedSec || Math.max(3, Math.min(8, Number(opts.seconds) || cp?.seconds || 4)); // 쇼츠·변화 과정: 3~5초, 동작 길이에 맞춤
  const stats = clipModelStats();
  const tries = (mode === 'demo' ? flf : i2v).map(([id, cfg]) => {
    const opt = budget.pickVideoOption(cfg, want);
    const est = opt ? budget.estimate({ aiImages: startModel ? [{ model_id: startModel }] : [], aiVideos: [{ model_id: id, option: opt }], geminiCalls: needsStart ? 3 : 2, needsFfmpeg: true, capKrw: room }) : null;
    const st = stats[id] || { tries: 0, passes: 0 };
    return { id, cfg, opt, est, st, auto: cfg.clip_auto !== false && !demotedModel(st) };
  }).filter((t) => t.opt && (!fixedSec || t.opt.gen_seconds >= fixedSec - 0.01)) // 5초 고정: 5초를 못 만드는 모델 제외
    // 자동 선택 가능 → 단가 확인됨 → 기본 순서(시드댄스 → Veo) → 저렴한 순
    .sort((x, y) => (y.auto - x.auto) || (!!y.cfg.pricing_verified - !!x.cfg.pricing_verified) || ((x.cfg.clip_rank || 5) - (y.cfg.clip_rank || 5)) || (x.est.total_krw - y.est.total_krw));
  const wanted = opts.model_id ? tries.find((t) => t.id === opts.model_id) : null;
  const autos = tries.filter((t) => t.auto);
  const pick = wanted ? (wanted.est.within_cap ? wanted : null) : autos.find((t) => t.est.within_cap) || null;
  const cheapest = (autos.length ? autos : tries).reduce((x, c) => (!x || c.est.total_krw < x.est.total_krw ? c : x), null);
  const blockers = [];
  if (!okImage) blockers.push({ code: 'QA_FAILED', message: '검수를 통과했거나 직접 승인한 이미지로 만들 수 있어요.' });
  if (!prod.feature_ai_clip) blockers.push({ code: 'FEATURE_DISABLED', message: 'AI 시연 영상 만들기가 운영자 설정에서 꺼져 있어요.', hint: '운영자 설정 → 제작 기본값에서 "AI 시연 영상"을 켜면 만들 수 있어요.' });
  if (!tries.length) blockers.push({ code: 'MODEL_DISABLED', message: '사용할 수 있는 AI 영상 모델이 없어요.', hint: '운영자 설정에서 영상 모델을 켜세요.' });
  else if (needsStart && !startModel) blockers.push({ code: 'MODEL_DISABLED', message: '시작 장면을 만들 이미지 모델을 지금 쓸 수 없어요.', hint: '운영자 설정에서 이미지 편집 모델(FLUX Kontext 등)의 단가를 확인·저장하세요.' });
  else if (!pick) {
    blockers.push(scope === 'clip'
      ? { code: 'BUDGET_EXCEEDED', message: `시연 영상 1개 상한(${room}원)보다 비싸요. ${wanted ? `이 모델은 약 ${wanted.est.total_krw}원` : `가장 저렴한 구성도 약 ${cheapest.est.total_krw}원`}이 필요해요.`, hint: '다른 모델·짧은 길이를 고르거나, 운영자 설정 → 예산 정책에서 "시연 영상 1개 상한"을 조정하세요.' }
      : { code: 'BUDGET_EXCEEDED', message: `이 스레드의 남은 금액(${room}원)으로는 영상을 만들 수 없어요. ${wanted ? `이 모델은 약 ${wanted.est.total_krw}원` : `가장 저렴한 구성도 약 ${cheapest.est.total_krw}원`}이 필요해요.`, hint: '운영자 설정 → 예산 정책에서 "시연 영상 1개 상한"을 정하면 스레드 한도와 따로 만들 수 있어요.' });
  }
  const chosen = pick || wanted || autos[0] || tries[0] || null;
  if (chosen && !chosen.cfg.pricing_verified) blockers.push({ code: 'PRICING_UNVERIFIED', message: `영상 모델(${chosen.cfg.label}) 단가가 아직 확인되지 않았어요.`, hint: '운영자 설정 → 모델에서 현재 공식 단가를 확인하고 저장하면 만들 수 있어요.' });
  const running = db.one(`SELECT id FROM generation_jobs WHERE product_id = ? AND job_status NOT IN (${TERMINAL.map(() => '?').join(',')})`, asset.product_id, ...TERMINAL);
  if (running) blockers.push({ code: 'CONFLICT', message: '진행 중인 제작이 끝난 뒤에 영상을 만들 수 있어요.' });
  // 기본 문구: 쇼츠 = 새 첫 장면 + 동작, 변화 과정 = 원문 영상 분석 우선, 이 장면 움직이기 = 동작 계획 우선
  const dflt = {
    motion: { start_ko: '', start_en: null, motion_ko: cp?.action_ko || (srcOk && ss.video_motion_ko) || '', motion_en: cp?.action_en || (srcOk && ss.video_motion) || null },
    shorts: { start_ko: cp?.shorts_start_ko || '', start_en: cp?.shorts_start_en || null, motion_ko: cp?.shorts_action_ko || '', motion_en: cp?.shorts_action_en || null },
    // 화면이 있는 상품은 원문 영상의 "화면이 켜지는" 문구 대신 화면을 그대로 두는 동작 계획을 먼저
    // 흔적이 남는 동작도: 원문 영상의 "빈 보드 → 완성된 그림" 대신 계획의 작은 차이(선 하나)와 동작 하나 (두 그림을 섞으면 그림이 저절로 떠오름)
    demo: (display || marks) && cp?.before_en ? { start_ko: cp.before_ko || '', start_en: cp.before_en, motion_ko: cp.action_ko || '', motion_en: cp.action_en || null }
      : { start_ko: (srcOk && ss.before_state_ko) || cp?.before_ko || '', start_en: (srcOk && ss.before_state) || cp?.before_en || null,
        motion_ko: (srcOk && (ss.video_motion_ko || ss.process_ko)) || cp?.action_ko || '', motion_en: (srcOk && ss.video_motion) || cp?.action_en || null },
  }[mode];
  const last = lastClipFailure(asset.id);
  const info = {
    ok: !blockers.length, blockers, room_krw: room, scope, clip_cap_krw: clipCap, thread_room_krw: threadRoom,
    mode, suggested_mode: suggested, modes, mode_labels: CLIP_MODE_LABEL,
    model_id: chosen?.id || null, label: chosen?.cfg.label || null, resolution: chosen?.cfg.resolution || null,
    seconds: chosen ? fixedSec || Math.round(chosen.opt.gen_seconds * 10) / 10 : null, estimated_krw: chosen?.est.total_krw ?? null, fixed_seconds: fixedSec,
    second_choices: !chosen ? [] : fixedSec ? [fixedSec] : budget.videoOptions(chosen.cfg).map((o) => Math.round(o.gen_seconds * 10) / 10),
    model_choices: tries.map((t) => ({ id: t.id, label: t.cfg.label, tier: t.cfg.tier || null, seconds: fixedSec || Math.round(t.opt.gen_seconds * 10) / 10, estimated_krw: t.est.total_krw, fits: t.est.within_cap, verified: !!t.cfg.pricing_verified,
      auto: t.auto, manual_only: t.cfg.clip_auto === false, demoted: demotedModel(t.st), tries: t.st.tries, passes: t.st.passes })),
    start_model: startModel ? { id: startModel, label: m.image[startModel].label } : null,
    start_ko: dflt.start_ko, motion_ko: dflt.motion_ko,
    planned: !!cp, plan_seconds: cp?.seconds || null, result_ko: cp?.result_ko || null, invisible_benefit: !!cp?.invisible_benefit, display: display || null,
    last_failure: last ? { reasons_ko: last.reasons_ko } : null,
    recommended: srcOk ? !!ss.video_recommended || !!ss.has_transformation : null, reason: srcOk ? ss.video_reason_ko || ss.selling_point_ko || null : null,
    motion: dflt.motion_en || null, source_summary: ss?.status === 'ok' ? ss.summary_ko : null,
  };
  if (preview) return info;
  if (blockers.length) { const x = blockers[0]; throw new AppError(x.code, { message: x.message, hint: x.hint }); }
  // 사용자가 고친 문구만 번역 (그대로면 계획·원문 분석의 영어 문장 사용)
  const startKo = String(opts.start_ko ?? dflt.start_ko).trim().slice(0, 300);
  const motionKo = String(opts.motion_ko ?? dflt.motion_ko).trim().slice(0, 300);
  const startEn = !needsStart ? null : startKo && startKo !== dflt.start_ko ? await creativeSvc.toEnglish(ownerId, asset.product_id, startKo) : dflt.start_en;
  const motionEn = motionKo && motionKo !== dflt.motion_ko ? await creativeSvc.toEnglish(ownerId, asset.product_id, motionKo) : dflt.motion_en;
  const secs = fixedSec ? Math.min(fixedSec, chosen.opt.gen_seconds) : Math.round(chosen.opt.gen_seconds * 100) / 100;
  // result_en 은 "이 장면 움직이기" 동작의 결과 → 쇼츠(다른 첫 장면·동작)에는 넣지 않음 (서로 다른 동작을 지시하면 영상이 뭉개짐)
  const clip = { look: cp?.product_look_en || null, result: mode === 'motion' ? cp?.result_en || null : null, end: mode === 'demo' ? null : cp?.end_en || null, fix: last?.fix_en || null, display: display || null, marks };
  const summary = { motion: `${Math.round(secs)}초 영상: 고른 이미지에서 동작 하나`, shorts: `${Math.round(secs)}초 쇼츠: 새 첫 장면 → 동작 하나`, demo: `${Math.round(secs)}초 시연 영상: 시작 장면(변화 전) → 고른 이미지로 끝남` }[mode];
  const plan = {
    options: { ai_image: needsStart, ai_video: true, use_real_video: false },
    ai_images: needsStart ? [{ order: 1, model_id: startModel, role: 'before', template_id: null, purpose: mode === 'shorts' ? '쇼츠 첫 장면' : '시연 영상 시작 장면(변화 전)' }] : [],
    reference_asset_id: asset.id, template_id: null, blockers: [], warnings: [], from_image: asset.id, budget_scope: scope, clip_mode: mode,
    ai_video: { model_id: chosen.id, label: chosen.cfg.label, resolution: chosen.cfg.resolution, orientation: chosen.cfg.orientation, gen_seconds: chosen.opt.gen_seconds, billed_seconds: chosen.opt.billed_seconds, input: chosen.opt.input, source_fps: chosen.cfg.fps || prod.output_fps },
    finals: [{ key: 'clip', label: `${Math.round(secs)}초 ${mode === 'demo' ? '시연' : '쇼츠'} 영상`, target_seconds: secs, scenes: [{ type: 'ai_video', duration: secs }] }],
    output: { width: prod.output_width, height: prod.output_height, fps: prod.output_fps },
    estimate: chosen.est,
    composition_summary: [summary],
  };
  const jobId = db.tx(() => {
    const id = Number(db.run(`INSERT INTO generation_jobs (owner_id, product_id, generation_options, plan, job_status, selected_model, reference_asset_id, prompt_version, idempotency_key, budget_cap_krw, estimated_cost)
        VALUES (?,?,?,?, 'queued', ?,?,?,?,?,?)`, ownerId, asset.product_id, db.S(plan.options), db.S(plan), chosen.id, asset.id, analysisSvc.PROMPT_VERSION, `i2v:${asset.id}:${Date.now()}`, room, chosen.est.total_krw).lastInsertRowid);
    if (needsStart) {
      db.run(`INSERT INTO generation_scenes (job_id, scene_order, scene_type, purpose, template_id, duration, model_id, extra) VALUES (?, 1, 'ai_image', ?, NULL, 0, ?, ?)`,
        id, plan.ai_images[0].purpose, startModel, db.S({ attempts: 0, role: 'before', start_kind: mode === 'shorts' ? 'shorts' : 'before', from_asset_id: asset.id, start_en: startEn, start_ko: startKo || null, look: clip.look, display: clip.display }));
    }
    db.run(`INSERT INTO generation_scenes (job_id, scene_order, scene_type, purpose, duration, model_id, extra) VALUES (?, ?, 'ai_video', ?, ?, ?, ?)`,
      id, needsStart ? 2 : 1, { motion: '고른 이미지로 영상', shorts: '쇼츠 첫 장면 → 동작', demo: '시작 장면 → 고른 이미지 시연 영상' }[mode], chosen.opt.gen_seconds, chosen.id,
      db.S({ attempts: 0, input: chosen.opt.input, billed_seconds: chosen.opt.billed_seconds, from_asset_id: asset.id, first_last: mode === 'demo', start_from_before: mode === 'shorts', motion: motionEn, motion_ko: motionKo || null, clip }));
    return id;
  });
  return { job: getJob(jobId, ownerId), estimate: info };
}

// ---------------- 조회 ----------------
function getJob(id, ownerId) {
  const j = db.one('SELECT * FROM generation_jobs WHERE id = ?', id);
  if (!j || (ownerId != null && j.owner_id !== ownerId)) throw new AppError('NOT_FOUND');
  const scenes = db.all('SELECT * FROM generation_scenes WHERE job_id = ? ORDER BY scene_order', id).map((s) => ({ ...s, extra: db.J(s.extra, {}) }));
  const ledger = db.all('SELECT id, transaction_type, provider, model_id, billing_unit, quantity, usd_micros, exchange_rate, reserved_krw, actual_krw, reconciliation_status, note, created_at FROM budget_ledger WHERE job_id = ? ORDER BY id', id);
  return {
    ...j,
    status_label: STATUS_LABEL[j.job_status] || j.job_status,
    terminal: TERMINAL.includes(j.job_status),
    generation_options: db.J(j.generation_options, {}),
    plan: db.J(j.plan, {}),
    outcomes: db.J(j.outcomes, {}),
    scenes: scenes.map((s) => ({ ...s, extra: { ...s.extra, status_url: undefined, response_url: undefined, cancel_url: undefined } })),
    ledger,
    totals: budget.jobTotals(id),
    progress: jobProgress(j, scenes),
  };
}

// ---------------- 진행률·남은 시간 ----------------
const DEFAULT_SECONDS = { prep: 8, ai_image: 50, ai_video_480p: 100, ai_video_720p: 160, ai_video: 130, edit: 35, review: 25 };
const secs = (a, b) => Math.max(0, (new Date(b).getTime() - new Date(a).getTime()) / 1000);
/** 지난 제작 기록으로 모델별 평균 소요 시간 추정 (최근 20건) */
function expectedSceneSeconds(s) {
  const rows = db.all(`SELECT (julianday(finished_at) - julianday(started_at)) * 86400 AS sec FROM generation_scenes
    WHERE model_id = ? AND scene_status = 'done' AND started_at IS NOT NULL AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 20`, s.model_id || '');
  const vals = rows.map((r) => r.sec).filter((x) => x > 0 && x < 3600);
  if (vals.length >= 2) return vals.reduce((a, b) => a + b, 0) / vals.length;
  if (s.scene_type === 'ai_video') return /720p/.test(s.model_id || '') ? DEFAULT_SECONDS.ai_video_720p : /480p/.test(s.model_id || '') ? DEFAULT_SECONDS.ai_video_480p : DEFAULT_SECONDS.ai_video;
  return DEFAULT_SECONDS[s.scene_type] || 30;
}
function expectedPhaseSeconds(from, to, fallback) {
  const rows = db.all("SELECT outcomes FROM generation_jobs WHERE job_status IN ('completed','partial_failed','needs_review') ORDER BY id DESC LIMIT 20");
  const vals = rows.map((r) => db.J(r.outcomes, {}).timeline || {}).filter((t) => t[from] && t[to]).map((t) => secs(t[from], t[to])).filter((x) => x > 0 && x < 1800);
  return vals.length >= 2 ? vals.reduce((a, b) => a + b, 0) / vals.length : fallback;
}
function jobProgress(j, scenes) {
  const now = new Date().toISOString();
  if (TERMINAL.includes(j.job_status)) return { percent: 100, eta_seconds: 0, stage: STATUS_LABEL[j.job_status] || j.job_status };
  const tl = db.J(j.outcomes, {}).timeline || {};
  const plan = db.J(j.plan, {});
  const order = ['queued', 'checking_budget', 'budget_reserved', 'fetching_real_video', 'generating_ai_image', 'ai_video_pending', 'generating_ai_video', 'downloading', 'editing', 'reviewing'];
  const at = order.indexOf(j.job_status);
  const units = [];
  // 준비
  units.push({ w: DEFAULT_SECONDS.prep, done: at >= order.indexOf('budget_reserved'), started: tl.queued || j.created_at });
  // AI 이미지·영상 장면
  for (const s of scenes.filter((x) => ['ai_image', 'ai_video'].includes(x.scene_type))) {
    const w = expectedSceneSeconds(s);
    const done = ['done', 'failed', 'skipped'].includes(s.scene_status);
    units.push({ w, done, started: !done && s.started_at ? s.started_at : null });
  }
  // 편집·검수 (최종 영상이 있을 때)
  if ((plan.finals || []).length) {
    units.push({ w: expectedPhaseSeconds('editing', 'reviewing', DEFAULT_SECONDS.edit * plan.finals.length), done: at > order.indexOf('editing'), started: j.job_status === 'editing' ? tl.editing : null });
    units.push({ w: expectedPhaseSeconds('reviewing', 'completed', DEFAULT_SECONDS.review), done: false, started: j.job_status === 'reviewing' ? tl.reviewing : null });
  }
  const total = units.reduce((a, u) => a + u.w, 0) || 1;
  let doneW = 0;
  let remain = 0;
  for (const u of units) {
    if (u.done) { doneW += u.w; continue; }
    if (u.started) {
      const el = secs(u.started, now);
      doneW += Math.min(el / u.w, 0.95) * u.w;
      remain += Math.max(u.w - el, 8);
    } else remain += u.w;
  }
  return { percent: Math.max(1, Math.min(99, Math.round((doneW / total) * 100))), eta_seconds: Math.round(remain), stage: STATUS_LABEL[j.job_status] || j.job_status };
}

// ---------------- 상태 갱신 헬퍼 ----------------
function setStatus(jobId, status, patch = {}) {
  // 단계별 시작 시각 기록 (진행률·남은 시간 계산)
  try {
    const o = db.J(db.one('SELECT outcomes FROM generation_jobs WHERE id = ?', jobId)?.outcomes, {});
    o.timeline = o.timeline || {};
    if (!o.timeline[status]) { o.timeline[status] = db.now(); db.run('UPDATE generation_jobs SET outcomes = ? WHERE id = ?', db.S(o), jobId); }
  } catch { /* 기록 실패는 무시 */ }
  const sets = ['job_status = ?', 'updated_at = ?'];
  const vals = [status, db.now()];
  for (const [k, v] of Object.entries(patch)) { sets.push(`${k} = ?`); vals.push(v); }
  if (TERMINAL.includes(status)) { sets.push('completed_at = ?'); vals.push(db.now()); }
  db.run(`UPDATE generation_jobs SET ${sets.join(', ')} WHERE id = ?`, ...vals, jobId);
}

function sceneUpdate(id, patch) {
  const sets = [];
  const vals = [];
  if (patch.scene_status === 'running') sets.push(`started_at = COALESCE(started_at, '${db.now()}')`);
  if (['done', 'failed', 'skipped'].includes(patch.scene_status)) sets.push(`finished_at = '${db.now()}'`);
  if (patch.scene_status === 'pending') sets.push('started_at = NULL, finished_at = NULL');
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'extra') { sets.push('extra = ?'); vals.push(db.S(v)); } else { sets.push(`${k} = ?`); vals.push(v); }
  }
  db.run(`UPDATE generation_scenes SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
}

const scenesOf = (jobId, type) => db.all('SELECT * FROM generation_scenes WHERE job_id = ? AND scene_type = ? ORDER BY scene_order', jobId, type).map((s) => ({ ...s, extra: db.J(s.extra, {}) }));
const outcomesOf = (job) => db.J(db.one('SELECT outcomes FROM generation_jobs WHERE id = ?', job.id).outcomes, {});
const saveOutcomes = (jobId, o) => db.run('UPDATE generation_jobs SET outcomes = ? WHERE id = ?', db.S(o), jobId);

function geminiCall(job) {
  const o = outcomesOf(job);
  o.gemini_calls = (o.gemini_calls || 0) + 1;
  saveOutcomes(job.id, o);
}

function dataUri(asset) {
  return `data:${asset.mime};base64,${assets.readFile(asset).toString('base64')}`;
}

/** fal 에 전달할 이미지 URL: 공개 HTTPS 서명 URL 우선, 없으면 data URI */
function imageUrlFor(asset) {
  if (config.publicBaseUrl.startsWith('https://')) return `${config.publicBaseUrl}/m/${sec.signMediaToken(asset.id, 3 * 3600)}`;
  return dataUri(asset);
}

// ---------------- 예산 예약 ----------------
function reserveAll(job) {
  const plan = db.J(job.plan, {});
  const est = budget.estimate({
    aiImages: plan.ai_images.map((x) => ({ model_id: x.model_id })),
    aiVideos: plan.ai_video ? [{ model_id: plan.ai_video.model_id, option: { billed_seconds: plan.ai_video.billed_seconds, usd_micros: plan.estimate.items.find((i) => i.model_id === plan.ai_video.model_id)?.usd_micros } }] : [],
    geminiCalls: 0, needsFfmpeg: false,
  });
  if (est.pricing_unverified.length) throw new AppError('PRICING_UNVERIFIED', { detail: est.pricing_unverified.join(', ') });
  const reserves = {};
  const itemsByScene = [];
  const imgScenes = scenesOf(job.id, 'ai_image');
  const vidScenes = scenesOf(job.id, 'ai_video');
  plan.estimate.items.forEach((it) => {
    if (it.model_id === plan.ai_video?.model_id) itemsByScene.push({ scene: vidScenes[0], item: it });
  });
  const imgItems = plan.estimate.items.filter((i) => i.label === 'AI 실사 이미지 생성');
  imgScenes.forEach((s, i) => itemsByScene.push({ scene: s, item: imgItems[i] }));
  try {
    for (const { scene, item } of itemsByScene) {
      if (!scene || !item) continue;
      const rid = budget.reserve({ ownerId: job.owner_id, jobId: job.id, sceneId: scene.id, item, capKrw: job.budget_cap_krw });
      sceneUpdate(scene.id, { estimated_cost: budget.itemMaxKrw(item), extra: { ...scene.extra, reserve_id: rid } });
    }
    for (const it of plan.estimate.items.filter((i) => ['gemini', 'internal'].includes(i.provider) && i.usd_micros === 0)) {
      reserves[it.model_id] = budget.reserve({ ownerId: job.owner_id, jobId: job.id, item: it, capKrw: job.budget_cap_krw });
    }
  } catch (e) {
    releaseOpen(job.id, '예약 실패로 해제');
    throw e;
  }
  const o = outcomesOf(job);
  o.reserves = reserves;
  saveOutcomes(job.id, o);
}

function releaseOpen(jobId, note) {
  for (const r of db.all("SELECT id FROM budget_ledger WHERE job_id = ? AND transaction_type = 'reserve' AND reconciliation_status = 'open'", jobId)) budget.release(r.id, note);
}

// ---------------- 단계 처리 ----------------
async function advance(jobId) {
  const job = db.one('SELECT * FROM generation_jobs WHERE id = ?', jobId);
  if (!job || TERMINAL.includes(job.job_status)) return;
  if (job.cancel_requested) return handleCancel(job);
  try {
    switch (job.job_status) {
      case 'queued': return stepPrepare(job);
      case 'checking_budget': return stepBudget(job);
      case 'budget_reserved':
      case 'fetching_real_video': return stepRealVideo(job);
      case 'generating_ai_image': return stepAiImages(job);
      case 'ai_video_pending':
      case 'generating_ai_video':
      case 'downloading': return stepAiVideo(job);
      case 'editing': return stepEdit(job);
      case 'reviewing': return stepReview(job);
      default: return undefined;
    }
  } catch (e) {
    logError(job.owner_id, 'production', e, { job_id: job.id, status: job.job_status });
    if (e.code === 'BUDGET_EXCEEDED' || e.code === 'PRICING_UNVERIFIED') {
      setStatus(job.id, 'budget_blocked', { error_code: e.code, error_message: `${e.message}${e.detail ? ` (${e.detail})` : ''}` });
      return undefined;
    }
    setStatus(job.id, 'failed', { error_code: e.code || 'UNKNOWN', error_message: `${e.message}${e.detail ? ` (${e.detail})` : ''}` });
    finalizeBilling(db.one('SELECT * FROM generation_jobs WHERE id = ?', job.id));
    return undefined;
  }
}

function stepPrepare(job) {
  // 분석·템플릿·장면 구성은 계획 단계에서 서버 규칙으로 확정됨 → 소재 권리 재확인
  setStatus(job.id, 'checking_assets');
  const plan = db.J(job.plan, {});
  const ids = new Set([plan.reference_asset_id, ...plan.finals.flatMap((f) => f.scenes.map((s) => s.source_asset_id))].filter(Boolean));
  for (const id of ids) {
    const a = db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id);
    if (!a) throw new AppError('ASSETS_INSUFFICIENT', { message: `소재 #${id}이(가) 삭제되었습니다.` });
    if (!assets.USABLE_RIGHTS.includes(a.rights_status)) throw new AppError('RIGHTS_UNVERIFIED', { detail: `소재 #${id}` });
  }
  setStatus(job.id, 'checking_budget');
}

function stepBudget(job) {
  reserveAll(job);
  setStatus(job.id, 'budget_reserved', { billing_status: 'reserved' });
}

function nextAfter(job, stage) {
  const order = ['real', 'ai_image', 'ai_video', 'edit'];
  const has = {
    real: scenesOf(job.id, 'real_video').length > 0,
    ai_image: scenesOf(job.id, 'ai_image').some((s) => !['done', 'failed', 'skipped'].includes(s.scene_status)),
    ai_video: scenesOf(job.id, 'ai_video').some((s) => !['done', 'failed', 'skipped'].includes(s.scene_status)),
    edit: true,
  };
  for (const st of order.slice(order.indexOf(stage) + 1)) {
    if (!has[st]) continue;
    return { real: 'fetching_real_video', ai_image: 'generating_ai_image', ai_video: 'ai_video_pending', edit: 'editing' }[st];
  }
  return 'editing';
}

function stepRealVideo(job) {
  const scenes = scenesOf(job.id, 'real_video');
  for (const s of scenes) {
    const a = db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', s.source_asset_id);
    if (!a) sceneUpdate(s.id, { scene_status: 'failed', error_code: 'REAL_VIDEO_MISSING', error_message: '실제 영상 소재 없음' });
    else sceneUpdate(s.id, { scene_status: 'done' });
  }
  setStatus(job.id, nextAfter(job, 'real'));
}

const slow = async (label, jobId, fn) => { const t = Date.now(); try { return await fn(); } finally { const ms = Date.now() - t; if (ms > 10000) console.log(`[production] job=${jobId} ${label} ${Math.round(ms / 1000)}s`); } };
async function stepAiImages(job) {
  const plan = db.J(job.plan, {});
  const analysis = analysisSvc.latest(job.product_id)?.analysis;
  const ref = db.one('SELECT * FROM media_assets WHERE id = ?', plan.reference_asset_id);
  // 상품만 나온 참고 이미지(웹 검색 출처, 같은 상품 확인) — 상품마다 처음 한 번, 생성 기준 전용
  if (process.env.NODE_ENV !== 'test') { try { await slow('webrefs', job.id, () => require('./refimages').collectWebRefs(job.owner_id, job.product_id)); } catch (e) { logError(job.owner_id, 'refimages', e, { job_id: job.id }); } }
  // 같은 모델명으로 구글 검색 → 실제 사용 사진 자동 확보 (작동 방식 분석·생성·검수 근거) — 상품마다 처음 한 번
  if (process.env.NODE_ENV !== 'test') { try { await slow('usagerefs', job.id, () => require('./refimages').collectUsageRefs(job.owner_id, job.product_id)); } catch (e) { logError(job.owner_id, 'refimages', e, { job_id: job.id, step: 'usage' }); } }
  // 장면 설명서(벤치마킹): 같은 기능 상품·이 상품의 실제 사진에서 시연(B)·배경(C)만 글로 — 자동 검색은 상품마다 처음 한 번
  // "A는 사진으로, B·C는 설명서로": 이미지 모델에는 판매 상품 사진만 넣고, 다른 사진은 글로만 전달
  const scenebook = require('./scenebook');
  try { await slow('scenebook', job.id, () => scenebook.collect(job.owner_id, job.product_id, { web: process.env.NODE_ENV !== 'test' })); } catch (e) { logError(job.owner_id, 'scenebook', e, { job_id: job.id }); }
  const book = scenebook.get(job.product_id);
  const refs = analysisSvc.referenceImages(job.product_id, job.owner_id).slice(0, 3);
  const usage = analysisSvc.usageRefs(job.product_id, job.owner_id).slice(0, 1); // 실제 사용 사진: 검수 비교 기준으로만 (생성 입력에는 넣지 않음)
  const mcfg = settings.getSection('models');
  // 원문 영상 장면 분석 (상품마다 처음 한 번): 원문의 실제 상황·분위기를 후킹·사용 장면에 반영
  if (process.env.NODE_ENV !== 'test') { try { await slow('source', job.id, () => require('./sourcescene').analyze(job.owner_id, job.product_id)); } catch (e) { logError(job.owner_id, 'sourcescene', e, { job_id: job.id }); } }
  const sourceScene = require('./sourcescene').get(job.product_id);
  // 투사·빛·분사 방향(상품마다 처음 한 번): 후킹 콘셉트보다 먼저 정해 콘셉트·지시문·검수가 같은 물리를 따르게
  let optics = null;
  try { optics = await slow('optics', job.id, () => creativeSvc.ensureOptics(job.owner_id, job.product_id)); } catch { optics = null; }
  let creative = null;
  try { creative = await slow('creative', job.id, () => creativeSvc.ensure(job.owner_id, job.product_id)); } catch { creative = null; }
  // 실제 크기·사용법(원근·비율 왜곡 방지) + ③④ 효과 장면 — 상품마다 처음 한 번만 설계
  const roleOf = (sc, i) => sc.extra.role || (i === 0 ? 'hook' : i === 1 ? 'usage' : 'effect');
  const needFx = scenesOf(job.id, 'ai_image').some((sc, i) => roleOf(sc, i) === 'effect');
  try {
    const d = await slow('design', job.id, () => creativeSvc.ensureDesign(job.owner_id, job.product_id, { effects: needFx }));
    creative = { ...(creative || {}), physical: d.physical, operation: d.operation, look: d.look || null, effect_scenes: d.effect_scenes || creative?.effect_scenes, effect_shared: d.effect_shared || creative?.effect_shared };
  } catch { /* 설계 없이 진행 */ }
  if (optics?.emits) creative = { ...(creative || {}), optics };
  // 제작 옵션: 인물 성별·연령, 이미지 요청사항(영문 변환은 작업당 1번)
  const opts = plan.options || {};
  const oc = outcomesOf(job);
  if (opts.image_request && oc.image_request_en === undefined) {
    oc.image_request_en = await creativeSvc.toEnglish(job.owner_id, job.product_id, opts.image_request);
    saveOutcomes(job.id, oc);
  }
  const person = { gender: opts.person_gender, age: opts.person_age };
  for (const s of scenesOf(job.id, 'ai_image')) {
    if (['done', 'failed', 'skipped'].includes(s.scene_status)) continue;
    const cfg = mcfg.image[s.model_id];
    const tpl = templates.get(s.template_id);
    if (s.scene_status === 'pending') {
      if (s.submit_state === 'submitting') return failUnknown(job, s);
      const all = scenesOf(job.id, 'ai_image');
      const imgIdx = all.findIndex((x) => x.id === s.id);
      const role = roleOf(s, imgIdx);
      // 효과 장면이 1장뿐이면(3장 구성) 작동·결과가 보이는 장면(설계의 두 번째 장면) 한 장으로
      const effCount = all.filter((x, i) => roleOf(x, i) === 'effect').length;
      const single = role === 'effect' && effCount === 1 && !s.extra.regen_of;
      const effIdx = single ? 1 : (s.extra.effect_index ?? Math.max(0, imgIdx - 2));
      // ④(효과 2번째 장면)는 같은 영상의 다음 장면: ③이 끝나길 기다렸다가 ③ 결과를 이전 프레임으로 쓴다
      let prevFrame = null;
      if (role === 'effect' && effIdx === 1) {
        const sib = all.find((x, i) => x.id !== s.id && roleOf(x, i) === 'effect' && (x.extra.effect_index ?? Math.max(0, i - 2)) === 0);
        const sibNow = sib ? db.one('SELECT scene_status, generated_asset_id, extra FROM generation_scenes WHERE id = ?', sib.id) : null;
        if (sibNow && !['done', 'failed', 'skipped'].includes(sibNow.scene_status)) continue;
        const pid = sibNow?.generated_asset_id || s.extra.prev_asset_id;
        prevFrame = pid ? db.one("SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL", pid) : null;
        if (!s.extra.variety && sibNow) { const v = db.J(sibNow.extra, {}).variety; if (v) s.extra = { ...s.extra, variety: { ...v, role: 'effect' } }; } // 같은 빛·인테리어·느낌
        if (!s.extra.recipe && sibNow) { const rc = db.J(sibNow.extra, {}).recipe; if (rc) s.extra = { ...s.extra, recipe: rc }; } // 같은 시연·배경 (같은 영상의 다음 장면)
        if (!s.extra.recipe && prevFrame) { const ps = db.one('SELECT extra FROM generation_scenes WHERE generated_asset_id = ? ORDER BY id DESC LIMIT 1', prevFrame.id); const rc = ps && db.J(ps.extra, {}).recipe; if (rc) s.extra = { ...s.extra, recipe: rc }; } // 다시 만들기: 이전 장면과 같은 조합
      }
      // 시연 영상 시작 장면: 고른 이미지(끝 장면)를 첫 기준으로, 같은 사진의 몇 초 전 모습으로 고친다
      const isBefore = role === 'before';
      const endFrame = isBefore ? db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', s.extra.from_asset_id) : null;
      if (isBefore && !endFrame) {
        if (s.extra.reserve_id) budget.release(s.extra.reserve_id, '고른 이미지가 삭제됨 · 생성 안 함');
        sceneUpdate(s.id, { scene_status: 'failed', submit_state: 'none', error_code: 'ASSETS_INSUFFICIENT', error_message: '영상으로 만들 이미지가 삭제되어 만들지 않았어요(비용 미발생).' });
        continue;
      }
      // 이미지마다 다른 구도·배경·빛·느낌 (같은 글 안에서 겹치지 않고, 최근 이미지와도 다르게). 재시도 때는 같은 연출 유지
      if (!s.extra.variety && !isBefore) s.extra = { ...s.extra, variety: variety.pick(job.owner_id, role, all.filter((x) => x.id !== s.id).map((x) => x.extra.variety)) };
      // 이 이미지의 조합: A(판매 상품 사진) + B(시연 설명) + C(배경 설명). 재시도 때는 같은 조합 유지, 다시 만들기마다 다른 조합
      if (!s.extra.recipe && !isBefore && book) { const rc = scenebook.pick(book, { seq: scenebook.uses(job.product_id) }); if (rc) s.extra = { ...s.extra, recipe: rc }; }
      // 기준 이미지는 판매 상품 사진만 (사용 사진·참고 사진은 글로만 전달: 상품이 섞이거나 그 사진을 베끼지 않게)
      const sceneRefs = isBefore ? [endFrame, ...refs.slice(0, 2)] : [...refs];
      if (prevFrame && !s.extra.safe_retry) sceneRefs.push(prevFrame);
      const extras = { source: sourceScene, single, prevFrameIndex: prevFrame && !s.extra.safe_retry ? sceneRefs.length : 0, physical: creative?.physical, operation: creative?.operation, look: creative?.look, optics: creative?.optics, recipe: isBefore ? null : scenebook.resolve(book, s.extra.recipe), sceneOverride: s.extra.scene_override, instruction: s.extra.instruction_en, person, request: oc.image_request_en, fixNotes: s.extra.fix_notes };
      const prompt = isBefore ? (s.extra.start_kind === 'shorts' ? analysisSvc.buildStartScenePrompt(analysis, s.extra.start_en, s.extra.look, s.extra.display) : analysisSvc.buildBeforeFramePrompt(analysis, sourceScene, s.extra.start_en, s.extra.display))
        : s.extra.safe_retry || s.extra.qa_retry ? analysisSvc.buildImagePrompt(analysis, null, null, 'plain', null, 0, { physical: creative?.physical, operation: creative?.operation, look: creative?.look, optics: creative?.optics, fixNotes: s.extra.fix_notes, attempt: (Number(s.extra.qa_tries) || 1) + 1, person })
        : analysisSvc.buildImagePrompt(analysis, tpl, creative, role, s.extra.variety, effIdx, extras);
      sceneUpdate(s.id, { submit_state: 'submitting', generation_prompt: prompt, extra: s.extra });
      if (cfg.provider === 'gemini') {
        let out;
        try {
          out = await gemini.editImage({ ownerId: job.owner_id, model: s.model_id, prompt, images: sceneRefs.map((r) => ({ buffer: assets.readFile(r), mime: r.mime })) });
        } catch (e) { return submitError(job, s, e); }
        sceneUpdate(s.id, { submit_state: 'sync', scene_status: 'running', extra: { ...s.extra, resolved_model: out.model } });
        const comp = await composeProjection(job, s, out.buffer, 'image/png', creative?.optics);
        await finishImage(job, s, comp.buffer, refs, ref, { ...creative, usage, projection: comp.info });
        continue;
      }
      let sub;
      try {
        // 모델마다 입력 형식이 다름: image_urls(여러 장) / image_url(1장) + 모델별 추가 입력
        const urls = sceneRefs.map(imageUrlFor);
        const input = cfg.input_style === 'image_url'
          ? { prompt, image_url: urls[0], num_images: 1, ...(cfg.extra_input || {}) }
          : { prompt, image_urls: urls, num_images: 1, ...(cfg.extra_input || { aspect_ratio: '3:4', output_format: 'jpeg' }) };
        sub = await fal.submit(job.owner_id, s.model_id, input);
        if (imageModel.falExhausted()) imageModel.clearFalExhausted(); // 충전되어 다시 성공
      } catch (e) {
        if (e.code === 'PROVIDER_PAYMENT_REQUIRED' || e.code === 'PROVIDER_BAD_REQUEST') {
          if (e.code === 'PROVIDER_PAYMENT_REQUIRED') imageModel.markFalExhausted(e.detail);
          else logError(job.owner_id, 'production', e, { job_id: job.id, scene_id: s.id, note: 'fal 이미지 요청 형식 거절 → Gemini 전환' });
          const fb = imageModel.fallbackModel();
          if (fb) {
            // 같은 이미지를 Gemini 로 즉시 재생성 (fal 예약 해제 → Gemini 비용으로 다시 예약)
            if (s.extra.reserve_id) budget.release(s.extra.reserve_id, 'fal.ai 잔액 소진 → Gemini 전환 (fal 미과금)');
            let rid = null;
            try {
              const item = budget.estimate({ aiImages: [{ model_id: fb }], geminiCalls: 0, needsFfmpeg: false }).items.find((i) => i.model_id === fb);
              if (item) rid = budget.reserve({ ownerId: job.owner_id, jobId: job.id, sceneId: s.id, item, capKrw: job.budget_cap_krw });
            } catch (re) { return submitError(job, { ...s, extra: { ...s.extra, reserve_id: null } }, re); }
            sceneUpdate(s.id, { model_id: fb, submit_state: 'none', extra: { ...s.extra, reserve_id: rid, fallback_from: s.model_id } });
            return undefined; // 다음 틱에서 Gemini 로 생성
          }
        }
        return submitError(job, s, e);
      }
      sceneUpdate(s.id, { submit_state: 'submitted', provider_request_id: sub.request_id, scene_status: 'running', extra: { ...s.extra, ...sub } });
      return undefined; // 다음 틱에서 상태 조회
    }
    if (s.scene_status === 'running' || s.scene_status === 'download_failed') {
      const ref2 = { request_id: s.provider_request_id, status_url: s.extra.status_url, response_url: s.extra.response_url };
      if (s.scene_status === 'running') {
        let st;
        try { st = await fal.status(job.owner_id, s.model_id, ref2); } catch (e) {
          if (isDownstream(e)) return providerFailed(job, s, e);
          if (!TRANSIENT.includes(e.code)) throw e;
          return pollTrouble(job, s, e);
        }
        if (st.status !== 'COMPLETED') {
          // 공급자가 너무 오래 끝내지 못하면(대기열 정체·내부 오류) 기다리지 않고 다른 모델로 한 번 다시 만든다
          if (secsSince(s.started_at) > STUCK_SECONDS) return pollTrouble(job, s, new AppError('PROVIDER_UNAVAILABLE', { provider: 'fal', detail: `${Math.round(secsSince(s.started_at) / 60)}분째 ${st.status || '응답 없음'}` }), { force: true });
          sceneUpdate(s.id, { extra: { ...s.extra, provider_status: st.status, queue_position: st.queue_position ?? null, poll_errors: 0 } });
          return undefined;
        }
      }
      let url;
      try {
        let res;
        try { res = await fal.result(job.owner_id, s.model_id, ref2); } catch (e) {
          if (isDownstream(e)) return providerFailed(job, s, e);
          if (!TRANSIENT.includes(e.code)) throw e;
          return pollTrouble(job, s, e);
        }
        url = res.images?.[0]?.url || res.image?.url;
        if (!url) throw new AppError('GENERATION_FAILED', { provider: 'fal', detail: res.detail ? JSON.stringify(res.detail).slice(0, 300) : '결과 이미지 없음' });
      } catch (e) {
        // 콘텐츠 필터에 걸리면 장면 연출을 뺀 기본 지시문으로 1회 다시 생성 (같은 예약 사용)
        const flagged = /content_policy|content check|flagged|safety|nsfw/i.test(`${e.message} ${e.detail || ''}`);
        if (flagged && !s.extra.safe_retry) {
          sceneUpdate(s.id, { scene_status: 'pending', submit_state: 'none', provider_request_id: null, error_code: null, error_message: null, extra: { ...s.extra, safe_retry: true, status_url: null, response_url: null } });
          return undefined;
        }
        // 두 번째도 걸리면 이 모델의 필터가 상품 자체에 반응하는 것 → 가격 확인된 다른 이미지 모델로 1회 전환
        if (flagged && !s.extra.alt_model_from) {
          const mm = settings.getSection('models').image;
          const alt = ['fal-ai/flux-pro/kontext', 'fal-ai/gpt-image-1.5/edit', 'fal-ai/flux-2-pro/edit', 'fal-ai/flux-pro/kontext/max']
            .find((id) => id !== s.model_id && mm[id]?.enabled && mm[id]?.pricing_verified);
          if (alt) {
            sceneUpdate(s.id, { model_id: alt, scene_status: 'pending', submit_state: 'none', provider_request_id: null, error_code: null, error_message: null, extra: { ...s.extra, alt_model_from: s.model_id, status_url: null, response_url: null } });
            return undefined;
          }
        }
        if (e.code === 'GENERATION_FAILED' || e.code === 'PROVIDER_BAD_REQUEST') return generationFailed(job, s, e);
        throw e;
      }
      imageModel.recordSuccess(s.model_id);
      let buf;
      try { buf = await fal.download(job.owner_id, url); } catch (e) { return downloadFailed(job, s, e, url); }
      const comp = await composeProjection(job, s, buf, 'image/jpeg', creative?.optics);
      await finishImage(job, s, comp.buffer, refs, ref, { ...creative, usage, projection: comp.info });
    }
  }
  if (scenesOf(job.id, 'ai_image').every((s) => ['done', 'failed', 'skipped'].includes(s.scene_status))) setStatus(job.id, nextAfter(job, 'ai_image'));
  return undefined;
}

/**
 * 시간 투사 상품: 이미지 모델이 그린 "투사 꺼진 방"에 투사된 시간·렌즈 불빛·빛줄기를 렌즈 위치에 맞춰 그려 넣는다 (projection.js).
 * 위치 찾기에 Gemini 1회. 못 그리면(모델이 이미 투사를 그렸거나 빈 벽이 없음) 원본 그대로 → 평소처럼 물리 검사.
 */
async function composeProjection(job, s, buffer, mime, optics) {
  const projection = require('./projection');
  if (s.extra.role === 'before' || !projection.active(optics)) return { buffer, info: null };
  try {
    geminiCall(job);
    // 투사 크기·빛줄기는 참고 사진에서 본 대로 (근거가 없으면 빛줄기 없음)
    const r = await projection.apply(job.owner_id, buffer, sniffMime(buffer, mime), optics, { seed: s.id, style: require('./scenebook').projectionStyle(require('./scenebook').get(job.product_id)) });
    const { read, ...brief } = r.info;
    sceneUpdate(s.id, { extra: { ...s.extra, projection: { ...brief, note: read?.note || '' } } });
    s.extra = { ...s.extra, projection: { ...brief, note: read?.note || '' } };
    return { buffer: r.buffer, info: r.info };
  } catch (e) {
    logError(job.owner_id, 'projection', e, { job_id: job.id, scene_id: s.id });
    return { buffer, info: { applied: false, reason: 'error', error: e.message } };
  }
}
const sniffMime = (b, fallback) => (b?.[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b?.[0] === 0x89 && b[1] === 0x50 ? 'image/png' : b?.slice(8, 12).toString() === 'WEBP' ? 'image/webp' : fallback);

async function finishImage(job, s, buf, refs, ref, design = null) {
  const reserveId = s.extra.reserve_id;
  const actual = reserveId ? budget.settle(reserveId, { status: 'unit_based', note: 'AI 이미지 생성 (과금 단위 기준)' }) : 0;
  const asset = await assets.saveBuffer({ ownerId: job.owner_id, productId: job.product_id, buffer: buf, kind: 'ai_image', sourceType: 'ai_generation',
    rights: 'ai_from_verified', rightsNote: s.extra.role === 'before' ? `시연 영상 시작 장면 · 고른 이미지 #${s.extra.from_asset_id}` : `기준 소재 #${ref?.id}`, aiGenerated: true, model: s.model_id, jobId: job.id, costKrw: actual || 0, allowDuplicate: true });
  sceneUpdate(s.id, { generated_asset_id: asset.id, actual_cost: actual || 0, scene_status: 'done', submit_state: s.submit_state === 'submitting' ? 'sync' : s.submit_state });
  if (s.extra.role === 'before') {
    // 시연 영상 시작 장면: 게시하지 않고 영상 재료로만 쓴다 (검수는 완성된 영상에서). 같은 파일이 돌아오면 고른 이미지는 그대로 둠
    if (asset.id !== s.extra.from_asset_id) db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', asset.id);
    sceneUpdate(s.id, { validation_status: 'skipped' });
    return;
  }
  // 게시 이미지: 1장 후킹, 2장 실사용 느낌 (원문 이미지는 게시에서 빼고 참고용으로 보관)
  const idx = scenesOf(job.id, 'ai_image').findIndex((x) => x.id === s.id);
  const old = s.extra.regen_of ? db.one('SELECT id, sort_order FROM media_assets WHERE id = ? AND product_id = ?', s.extra.regen_of, job.product_id) : null;
  if (old) {
    // 다시 만들기: 같은 자리(순서)에 새 이미지, 이전 이미지는 게시에서 빼고 보관 (마음에 들면 다시 선택 가능)
    db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', old.id);
    db.run('UPDATE media_assets SET include_in_post = 1, sort_order = ? WHERE id = ?', old.sort_order, asset.id);
  } else {
    db.run("UPDATE media_assets SET include_in_post = 0 WHERE product_id = ? AND kind = 'original_image'", job.product_id);
    db.run('UPDATE media_assets SET include_in_post = 1, sort_order = ? WHERE id = ?', idx + 1, asset.id);
  }
  try {
    geminiCall(job);
    const ssNow = require('./sourcescene').get(job.product_id);
    const isHook = (s.extra.role || (s.scene_order === 1 ? 'hook' : '')) === 'hook';
    const mustShow = isHook && require('./sourcescene').usable(ssNow) ? (ssNow.must_show_ko || ssNow.key_moment_ko || '') : '';
    // 참고 사진(다른 상품 사진 포함)과 거의 같은 이미지면 복제로 보고 탈락
    const copyOf = await require('./scenebook').copyCheck(require('./scenebook').get(job.product_id), buf).catch(() => null);
    const r = await review.reviewImage(job.owner_id, asset, refs, { physical: design?.physical, operation: design?.operation, optics: design?.optics, projection: design?.projection, usageRefs: design?.usage || [], sceneNote: require('./sourcescene').reviewNote(ssNow), mustShow, copyOf });
    for (let i = 0; i < (r.extra_calls || 0); i++) geminiCall(job); // 투사·빛 물리 검사 (따로 1회)
    sceneUpdate(s.id, { validation_status: r.status });
    if (r.status === 'FAIL') {
      // 상품 모양이 바뀐 이미지는 게시에서 빼고, AI 이미지가 하나도 남지 않으면 원문 이미지로 되돌림
      db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', asset.id);
      if (old) db.run('UPDATE media_assets SET include_in_post = 1 WHERE id = ?', old.id); // 다시 만든 것이 불합격이면 이전 이미지 유지
      // 이미지 1장당 최대 3회 시도(처음 + 재생성 2회): 처음 모델보다 싼 모델로는 내리지 않음(같은 품질)
      // + 안전한 지시문(연출·콘셉트 없이 상품 사실·실제 설치 상태·본래 색만) + 지난 검수들의 고칠 점 누적
      // (예전에는 가장 싼 모델로 같은 연출을 다시 시도 → 더 약한 모델이 충돌하는 지시를 더 잘못 그려 두 장 모두 불합격)
      const tries = Number(s.extra.qa_tries) || (s.extra.qa_retry ? 1 : 0); // 지금까지 한 불합격 재생성 횟수
      if (tries < budget.imageAttempts() - 1) {
        const mm = settings.getSection('models').image;
        const reasons = [...(r.critical || []), ...(r.failure_reasons || [])].map(String).filter(Boolean);
        const first = s.extra.first_model || s.model_id;
        const floor = budget.imageAttemptKrw(first);
        const ladder = [...QA_RETRY_MODELS, first, s.model_id]
          .filter((id, i, arr) => id && arr.indexOf(id) === i && mm[id] && imageModel.usableModel(id) && (id === first || budget.imageAttemptKrw(id) >= floor));
        const notes = mergeFixNotes(analysisSvc.fixNotesEn(reasons, r.fix_en), s.extra.fix_notes);
        const reasonsKo = [reasons.slice(0, 5).join('; '), s.extra.fix_reasons_ko].filter(Boolean).join(' / ').slice(0, 600) || null;
        for (const id of ladder) {
          try {
            const item = budget.estimate({ aiImages: [{ model_id: id }] }).items.find((i) => i.model_id === id);
            const rid = budget.reserve({ ownerId: job.owner_id, jobId: job.id, sceneId: s.id, item, capKrw: job.budget_cap_krw });
            sceneUpdate(s.id, { model_id: id, scene_status: 'pending', submit_state: 'none', provider_request_id: null, validation_status: 'unchecked',
              extra: { ...s.extra, qa_retry: true, qa_tries: tries + 1, first_model: first, fix_notes: notes, fix_reasons_ko: reasonsKo,
                failed_asset_id: asset.id, failed_asset_ids: [...(s.extra.failed_asset_ids || []), asset.id], failed_model: s.model_id, reserve_id: rid, status_url: null, response_url: null } });
            return;
          } catch (re) {
            if (re.code !== 'BUDGET_EXCEEDED') { logError(job.owner_id, 'production', re, { job_id: job.id, scene_id: s.id, note: '검수 불합격 재생성 준비 실패' }); break; }
          }
        }
        logError(job.owner_id, 'production', new AppError('BUDGET_EXCEEDED', { message: `검수 불합격 재생성 예산 부족 (${tries + 2}번째 시도)` }), { job_id: job.id, scene_id: s.id, models: ladder });
      }
      const left = db.one("SELECT COUNT(*) AS c FROM media_assets WHERE product_id = ? AND kind = 'ai_image' AND include_in_post = 1 AND deleted_at IS NULL", job.product_id).c;
      if (!left) db.run("UPDATE media_assets SET include_in_post = 1 WHERE product_id = ? AND kind = 'original_image' AND deleted_at IS NULL", job.product_id);
    }
  } catch (e) {
    // 검수 실패(네트워크 등): 원본 보존, 검수만 재시도 가능
    sceneUpdate(s.id, { validation_status: 'error', error_code: e.code, error_message: e.message });
  }
}

function submitError(job, s, e) {
  if (UNKNOWN_BILLING.includes(e.code)) return failUnknown(job, s, e);
  // 명확한 4xx 거절 → 생성 미제출 → 예약 해제
  if (s.extra.reserve_id) budget.release(s.extra.reserve_id, `요청 거절(${e.code})로 미과금`);
  sceneUpdate(s.id, { submit_state: 'rejected', scene_status: 'failed', error_code: e.code, error_message: `${e.message}${e.detail ? ` (${e.detail})` : ''}` });
  logError(job.owner_id, 'production', e, { job_id: job.id, scene_id: s.id });
  return undefined;
}

function failUnknown(job, s, e) {
  if (s.extra.reserve_id) budget.markPending(s.extra.reserve_id, '제출 결과 불명확 — 정산 대기');
  sceneUpdate(s.id, { submit_state: 'unknown', scene_status: 'failed', error_code: 'SUBMIT_UNKNOWN', error_message: `유료 요청 제출 결과 확인 불가${e ? ` (${e.code})` : ''}. 중복 과금 방지를 위해 자동 재전송하지 않습니다.` });
  return undefined;
}

// ---------------- 공급자 응답 이상(5xx·네트워크) 처리 ----------------
const TRANSIENT = ['PROVIDER_UNAVAILABLE', 'PROVIDER_NETWORK', 'PROVIDER_TIMEOUT', 'PROVIDER_RATE_LIMITED', 'RATE_LIMITED'];
const STUCK_SECONDS = 6 * 60; // 이미지 한 장이 6분 넘게 안 끝나면 정체로 본다 (평소 30~90초)
const POLL_ERROR_LIMIT = 10; // 상태 조회 오류가 연속 10번(약 1분)이면 정체로 본다
const secsSince = (t) => (t ? (Date.now() - new Date(t).getTime()) / 1000 : 0);
/**
 * 상태·결과 조회가 계속 실패하거나 너무 오래 걸리는 장면: 예전에는 예외를 던져 같은 조회만 무한 반복(제작이 멈춘 것처럼 보임).
 * 잠깐의 오류는 조용히 다시 확인하고, 계속되면 이 요청은 포기(과금 여부는 정산 대기)하고 검증된 다른 이미지 모델로 1회 다시 만든다.
 * 다른 모델도 없거나 이미 한 번 바꿨으면 이 장면만 실패로 끝내 나머지 이미지로 제작을 마친다.
 */
/** 이미지 모델 쪽 내부 오류(요청은 받았지만 생성 중 실패): 같은 결과를 다시 조회해도 계속 실패 → 바로 다시 만든다 */
const DOWNSTREAM_RE = /downstream_service_error|downstream service error/i;
const isDownstream = (e) => DOWNSTREAM_RE.test(`${e?.detail || ''} ${e?.message || ''}`);
const IMAGE_ALTS = ['fal-ai/flux-2-pro/edit', 'fal-ai/flux-pro/kontext', 'fal-ai/gpt-image-1.5/edit'];

/** 화면에 보여줄 짧은 사유 (공급자 원문 JSON·지시문은 로그에만) */
function shortDetail(e) {
  const d = String(e?.detail || '');
  return /^\d+분째/.test(d) ? ` (${d})` : '';
}

function reserveImage(job, s, modelId) {
  try {
    const item = budget.estimate({ aiImages: [{ model_id: modelId }], geminiCalls: 0, needsFfmpeg: false }).items.find((i) => i.model_id === modelId);
    return item ? budget.reserve({ ownerId: job.owner_id, jobId: job.id, sceneId: s.id, item, capKrw: job.budget_cap_krw }) : null;
  } catch { return null; }
}

/**
 * 공급자 내부 오류로 생성이 실패한 장면: 1번째는 같은 모델로, 2번째는 검증된 다른 모델로 다시 만든다.
 * 실패한 요청의 과금 여부는 정산으로 확인(정산 대기)하고, 다시 만들 때는 예산을 새로 예약한다(상품 예산 안에서만).
 */
function providerFailed(job, s, e) {
  logError(job.owner_id, 'production', e, { job_id: job.id, scene_id: s.id, model: s.model_id, note: '이미지 공급자 내부 오류 → 다시 생성' });
  // fal 정책: HTTP 5xx 로 실패한 요청은 과금하지 않음 → 예약을 풀어 다시 만들 때 쓸 수 있게
  if (s.extra.reserve_id) budget.release(s.extra.reserve_id, '공급자 서버 오류(5xx)로 생성 실패 — fal 정책상 미과금');
  imageModel.recordFailure(s.model_id, 'downstream_service_error');
  const tries = s.extra.provider_retries || 0;
  // 다른 모델(남은 한도 안에서 가장 싼 것)부터, 없으면 같은 모델로 한 번 더 (같은 모델이 쉬는 중이면 제외)
  const others = [...IMAGE_ALTS, 'fal-ai/gpt-image-1.5/edit'].filter((id, i, arr) => arr.indexOf(id) === i && id !== s.model_id && imageModel.usableModel(id));
  const order = tries < 2 ? [...others, ...(imageModel.usableModel(s.model_id) && tries === 0 ? [s.model_id] : [])] : [];
  let next = null; let rid = null;
  for (const id of order) { rid = reserveImage(job, s, id); if (rid) { next = id; break; } }
  if (!next && order.length) next = order[0]; // 예산 부족 안내용
  if (next && rid) {
    sceneUpdate(s.id, { model_id: next, scene_status: 'pending', submit_state: 'none', provider_request_id: null, error_code: null, error_message: null,
      extra: { ...s.extra, reserve_id: rid, provider_retries: tries + 1, ...(next !== s.model_id ? { stuck_from: s.model_id } : {}), poll_errors: 0, provider_status: null, status_url: null, response_url: null, cancel_url: null } });
    return undefined;
  }
  const label = settings.getSection('models').image[s.model_id]?.label || s.model_id;
  sceneUpdate(s.id, { scene_status: 'failed', error_code: 'PROVIDER_ERROR',
    error_message: next && !rid
      ? `이미지 모델(${label})이 공급자 쪽 오류로 만들지 못했어요(요금은 나가지 않았어요). 남은 한도로 쓸 수 있는 다른 모델이 없어 이 이미지는 건너뛰었어요.`
      : `이미지 모델(${label})이 공급자 쪽 오류로 계속 실패해 이 이미지는 건너뛰었어요(요금은 나가지 않았어요). 잠시 뒤 '다시 만들기'로 만들 수 있어요.` });
  return undefined;
}

function pollTrouble(job, s, e, { force = false } = {}) {
  const n = (s.extra.poll_errors || 0) + 1;
  if (!force && n < POLL_ERROR_LIMIT && secsSince(s.started_at) < STUCK_SECONDS) {
    sceneUpdate(s.id, { extra: { ...s.extra, poll_errors: n, provider_status: 'RETRYING' } });
    return undefined;
  }
  logError(job.owner_id, 'production', e, { job_id: job.id, scene_id: s.id, model: s.model_id, note: '공급자 응답 정체 → 다른 모델로 다시 생성' });
  try { if (s.provider_request_id) fal.cancel(job.owner_id, s.model_id, { request_id: s.provider_request_id, cancel_url: s.extra.cancel_url }).catch(() => {}); } catch { /* 취소 실패 무시 */ }
  if (s.extra.reserve_id) budget.markPending(s.extra.reserve_id, '공급자 응답 정체 — 과금 여부 정산 확인');
  const mm = settings.getSection('models').image;
  const alt = !s.extra.stuck_from && IMAGE_ALTS
    .find((id) => id !== s.model_id && mm[id]?.enabled && mm[id]?.pricing_verified)
    || (() => { const fb = !s.extra.stuck_from && imageModel.fallbackModel(); return fb && fb !== s.model_id ? fb : null; })();
  const rid = alt ? reserveImage(job, s, alt) : null;
  if (alt && rid) {
    sceneUpdate(s.id, { model_id: alt, scene_status: 'pending', submit_state: 'none', provider_request_id: null, error_code: null, error_message: null,
      extra: { ...s.extra, reserve_id: rid, stuck_from: s.model_id, poll_errors: 0, provider_status: null, status_url: null, response_url: null, cancel_url: null } });
    return undefined;
  }
  sceneUpdate(s.id, { scene_status: 'failed', error_code: 'PROVIDER_STUCK',
    error_message: `AI 이미지 서버가 응답하지 않아 이 이미지는 건너뛰었어요${shortDetail(e)}. 나중에 '다시 만들기'로 만들 수 있어요.` });
  return undefined;
}

function generationFailed(job, s, e) {
  // 실패 생성의 과금 여부는 공급자 정산으로 확인 → 정산 대기
  if (s.extra.reserve_id) budget.markPending(s.extra.reserve_id, '생성 실패 — 공급자 과금 여부 확인 필요');
  logError(job.owner_id, 'production', e, { job_id: job.id, scene_id: s.id, model: s.model_id });
  sceneUpdate(s.id, { scene_status: 'failed', error_code: 'GENERATION_FAILED', error_message: `${e.message}${e.detail && !/[{[]|HTTP \d/.test(e.detail) ? ` (${String(e.detail).slice(0, 80)})` : ''}` });
  return undefined;
}

function downloadFailed(job, s, e, url) {
  const tries = (s.extra.download_tries || 0) + 1;
  sceneUpdate(s.id, { scene_status: tries >= 3 ? 'failed' : 'download_failed', error_code: 'DOWNLOAD_FAILED', error_message: e.message, extra: { ...s.extra, download_tries: tries, result_url: url } });
  if (tries >= 3 && s.extra.reserve_id) budget.settle(s.extra.reserve_id, { status: 'unit_based', note: '생성 완료·다운로드 실패 (과금됨)' });
  return undefined;
}

async function stepAiVideo(job) {
  const [s] = scenesOf(job.id, 'ai_video');
  if (!s || ['done', 'failed', 'skipped'].includes(s.scene_status)) { setStatus(job.id, nextAfter(job, 'ai_video')); return; }
  const plan = db.J(job.plan, {});
  const vcfg = settings.getSection('models').video[s.model_id];
  if (!vcfg) throw new AppError('MODEL_DISABLED', { detail: s.model_id });
  const endpoint = vcfg.endpoint || s.model_id;

  if (s.scene_status === 'pending') {
    if (s.submit_state === 'submitting') return failUnknown(job, s);
    // 기준 이미지: 검수 통과한 AI 이미지 우선 (AI 이미지 옵션 선택 시에만)
    let refAsset = s.extra.from_asset_id ? db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', s.extra.from_asset_id) : null;
    if (!refAsset && plan.options.ai_image) {
      const passed = scenesOf(job.id, 'ai_image').find((x) => x.validation_status === 'PASS' && x.generated_asset_id);
      if (passed) refAsset = db.one('SELECT * FROM media_assets WHERE id = ?', passed.generated_asset_id);
    }
    if (!refAsset) {
      const orig = db.one('SELECT * FROM media_assets WHERE id = ?', plan.reference_asset_id);
      if (orig && orig.source_type !== 'coupang') refAsset = orig; // 직접 올린 생활 사진은 그대로 사용
    }
    if (!refAsset) {
      // 흰 배경 상품 사진(쿠팡 원문)에서 바로 영상을 만들면 배경이 갑자기 바뀌고 손이 어색해져 품질이 크게 떨어진다
      if (s.extra.reserve_id) budget.release(s.extra.reserve_id, 'AI 실사 이미지 없음 · 영상 생성 안 함');
      sceneUpdate(s.id, { scene_status: 'failed', submit_state: 'none', error_code: 'AI_IMAGE_REQUIRED', error_message: 'AI 실사 이미지가 없어 영상을 만들지 않았어요(비용 미발생). 흰 배경 상품 사진으로 만들면 부자연스러워요. “실패한 것만 다시 생성”으로 이미지부터 다시 만드세요.' });
      setStatus(job.id, nextAfter(job, 'ai_video'));
      return;
    }
    // 처음→끝 장면 지정 모델: 이 작업에서 만든 시작 장면(변화 전)이 첫 장면, 고른 이미지가 끝 장면
    // (시드댄스처럼 끝 장면이 선택인 모델은 "이 장면 움직이기"·"쇼츠"에서 첫 장면만 받음)
    const firstLast = vcfg.input_style === 'first_last' && s.extra.first_last !== false;
    let firstAsset = null;
    if (firstLast || s.extra.start_from_before) {
      const bs = scenesOf(job.id, 'ai_image').find((x) => x.extra.role === 'before');
      firstAsset = bs?.generated_asset_id ? db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', bs.generated_asset_id) : null;
      if (!firstAsset) {
        if (s.extra.reserve_id) budget.release(s.extra.reserve_id, '시작 장면 없음 · 영상 생성 안 함');
        sceneUpdate(s.id, { scene_status: 'failed', submit_state: 'none', error_code: 'START_FRAME_MISSING', error_message: '시작 장면(변화 전)을 만들지 못해 영상은 만들지 않았어요(영상 비용 미발생). 잠시 뒤 다시 만들어 주세요.' });
        setStatus(job.id, nextAfter(job, 'ai_video'));
        return;
      }
    }
    const analysis = analysisSvc.latest(job.product_id)?.analysis;
    const tpl = templates.get(plan.template_id);
    const ssNow = require('./sourcescene').get(job.product_id);
    const cx = s.extra.clip || null; // 쇼츠형 동작 계획 (보이는 결과·끝 상태·상품 생김새·지난 불합격 이유)
    const pr = firstLast
      ? analysisSvc.buildDemoMotionPrompt(analysis, ssNow, s.extra.motion, s.extra.billed_seconds, vcfg.supports_negative_prompt, cx || {})
      : cx
        ? analysisSvc.buildClipPrompt({ action: s.extra.motion, result: cx.result, end: cx.end, look: cx.look, fix: cx.fix, display: cx.display, marks: cx.marks, seconds: s.extra.billed_seconds,
          people: s.extra.start_from_before ? 'only the person and hands already in the first frame' : undefined }, vcfg.supports_negative_prompt)
        : s.extra.from_asset_id
          ? analysisSvc.buildMotionPrompt(analysis, ssNow, s.extra.motion, vcfg.supports_negative_prompt)
          : analysisSvc.buildVideoPrompt(analysis, tpl, { purpose: s.purpose, action: s.action, camera: s.camera, duration: s.duration }, vcfg.supports_negative_prompt);
    const [firstKey, lastKey] = vcfg.frame_keys || ['first_frame_url', 'last_frame_url']; // 모델마다 처음·끝 장면 입력 이름이 다름
    const startAsset = s.extra.start_from_before ? firstAsset : refAsset; // 쇼츠: 새로 만든 첫 장면에서 시작
    const startKey = vcfg.input_style === 'first_last' ? firstKey : 'image_url';
    const input = firstLast
      ? { prompt: pr.prompt, [firstKey]: imageUrlFor(firstAsset), [lastKey]: imageUrlFor(refAsset), ...(s.extra.input || {}), ...(vcfg.extra_input || {}) }
      : { [startKey]: imageUrlFor(startAsset), prompt: pr.prompt, ...(s.extra.input || {}), ...(vcfg.extra_input || {}) };
    if (pr.negative_prompt) input.negative_prompt = pr.negative_prompt;
    if (vcfg.family === 'longcat') { input.fps = vcfg.fps; input.enable_prompt_expansion = false; }
    if (vcfg.family === 'mischief') input.resolution = vcfg.resolution;
    sceneUpdate(s.id, { submit_state: 'submitting', generation_prompt: pr.prompt, source_asset_id: startAsset.id });
    setStatus(job.id, 'generating_ai_video', { reference_asset_id: refAsset.id });
    let sub;
    try { sub = await fal.submit(job.owner_id, endpoint, input); } catch (e) { if (e.code === 'PROVIDER_PAYMENT_REQUIRED') imageModel.markFalExhausted(e.detail); submitError(job, s, e); setStatus(job.id, nextAfter(job, 'ai_video')); return; }
    sceneUpdate(s.id, { submit_state: 'submitted', provider_request_id: sub.request_id, scene_status: 'running', extra: { ...s.extra, ...sub } });
    return;
  }
  const ref = { request_id: s.provider_request_id, status_url: s.extra.status_url, response_url: s.extra.response_url };
  if (s.scene_status === 'running') {
    let st;
    try { st = await fal.status(job.owner_id, endpoint, ref); } catch (e) { if (isDownstream(e)) return videoProviderFailed(job, s, vcfg, e); throw e; }
    if (st.status !== 'COMPLETED') {
      sceneUpdate(s.id, { extra: { ...s.extra, provider_status: st.status, queue_position: st.queue_position ?? null } });
      if (job.job_status !== 'generating_ai_video') setStatus(job.id, 'generating_ai_video');
      return;
    }
    setStatus(job.id, 'downloading');
  }
  let url = s.extra.result_url;
  if (!url) {
    try {
      const res = await fal.result(job.owner_id, endpoint, ref);
      url = res.video?.url || res.videos?.[0]?.url;
      if (!url) throw new AppError('GENERATION_FAILED', { provider: 'fal', detail: res.detail ? JSON.stringify(res.detail).slice(0, 300) : '결과 영상 없음' });
    } catch (e) {
      if (isDownstream(e)) return videoProviderFailed(job, s, vcfg, e);
      if (['GENERATION_FAILED', 'PROVIDER_BAD_REQUEST'].includes(e.code)) { generationFailed(job, s, e); setStatus(job.id, 'editing'); return; }
      throw e;
    }
  }
  let buf;
  try { buf = await fal.download(job.owner_id, url); } catch (e) {
    downloadFailed(job, s, e, url);
    if ((s.extra.download_tries || 0) + 1 >= 3) setStatus(job.id, 'editing');
    return;
  }
  const actual = s.extra.reserve_id ? budget.settle(s.extra.reserve_id, { status: 'unit_based', note: `AI 영상 ${s.extra.billed_seconds}초 (과금 단위 기준)` }) : 0;
  const asset = await assets.saveBuffer({ ownerId: job.owner_id, productId: job.product_id, buffer: buf, kind: 'ai_video', sourceType: 'ai_generation',
    rights: 'ai_from_verified', rightsNote: `기준 소재 #${s.source_asset_id}`, aiGenerated: true, model: s.model_id, jobId: job.id, costKrw: actual || 0, allowDuplicate: true });
  sceneUpdate(s.id, { generated_asset_id: asset.id, actual_cost: actual || 0, scene_status: 'done', extra: { ...s.extra, result_url: url } });
  setStatus(job.id, 'editing');
}

/** 영상 공급자 서버 오류(5xx): fal 은 실패 요청에 요금을 받지 않으므로 예약을 풀고 이 영상만 실패로 둔다 */
function videoProviderFailed(job, s, vcfg, e) {
  if (s.extra.reserve_id) budget.release(s.extra.reserve_id, '공급자 서버 오류 (fal 실패 요청 미과금)');
  logError(job.owner_id, 'production', e, { job_id: job.id, scene_id: s.id, model: s.model_id });
  sceneUpdate(s.id, { scene_status: 'failed', error_code: 'PROVIDER_ERROR', error_message: `영상 모델(${vcfg.label})이 공급자 쪽 오류로 영상을 만들지 못했어요(요금은 나가지 않았어요). 잠시 뒤 다시 만들어 주세요.` });
  setStatus(job.id, 'editing');
  return undefined;
}

/** 최종 영상 편집 (AI 재생성 없이 기존 결과물 재사용) */
async function stepEdit(job) {
  const plan = db.J(job.plan, {});
  const out = plan.output;
  const o = outcomesOf(job);
  o.finals = o.finals || {};
  const aiScene = scenesOf(job.id, 'ai_video')[0];
  const aiAsset = aiScene?.generated_asset_id ? db.one('SELECT * FROM media_assets WHERE id = ?', aiScene.generated_asset_id) : null;
  for (const f of plan.finals) {
    if (o.finals[f.key]?.asset_id) continue;
    const needsAi = f.scenes.some((s) => s.type === 'ai_video');
    if (needsAi && !aiAsset) { o.finals[f.key] = { status: 'failed', error: 'AI 영상 생성 실패로 이 영상을 편집할 수 없습니다.' }; continue; }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ta-job${job.id}-`));
    try {
      const clips = [];
      let i = 0;
      let framingNote = null;
      let trimmed = null;
      let overlayFail = null;
      for (const s of f.scenes) {
        const clip = path.join(tmp, `c${i++}.mp4`);
        if (s.type === 'real_video') {
          const a = db.one('SELECT * FROM media_assets WHERE id = ?', s.source_asset_id);
          const framing = ffmpeg.decideFraming(a.width, a.height, out.width, out.height, null);
          await ffmpeg.normalizeClip(assets.absPath(a.storage_key), clip, { w: out.width, h: out.height, fps: out.fps, start: s.start || 0, duration: s.duration, framing });
        } else if (s.type === 'ai_video') {
          let bbox = null;
          if (aiAsset.width > aiAsset.height) {
            try { geminiCall(job); bbox = await review.framingBox(job.owner_id, assets.absPath(aiAsset.storage_key), aiAsset.duration || 3); } catch { bbox = null; }
          }
          let dur = Math.min(s.duration, aiAsset.duration || s.duration);
          // 쇼츠·시연 영상: 0.5초마다 "실제 원본 영상"인지 확인 → 중간부터 그래픽·글자가 생기면 앞부분만 쓰거나 불합격
          if (plan.clip_mode) {
            if (!o.overlay) {
              try { geminiCall(job); o.overlay = await review.overlayCheck(job.owner_id, assets.absPath(aiAsset.storage_key), aiAsset.duration || dur, { display: aiScene.extra?.clip?.display || '', marks: aiScene.extra?.clip?.marks || null }); } catch (e) { o.overlay = { error: e.message }; }
              const fr = outcomesOf(job); fr.overlay = o.overlay; saveOutcomes(job.id, fr);
            }
            if (o.overlay?.bad_at != null) {
              if (o.overlay.clean_seconds >= 2.9) { dur = Math.min(dur, o.overlay.clean_seconds); trimmed = { from: o.overlay.bad_at, seconds: dur, issue: o.overlay.issue }; }
              else overlayFail = o.overlay;
            }
          }
          const framing = ffmpeg.decideFraming(aiAsset.width, aiAsset.height, out.width, out.height, bbox);
          framingNote = framing.reason || framing.mode;
          await ffmpeg.normalizeClip(assets.absPath(aiAsset.storage_key), clip, { w: out.width, h: out.height, fps: out.fps, start: 0, duration: dur, framing });
        } else if (s.type === 'image_motion') {
          const a = db.one('SELECT * FROM media_assets WHERE id = ?', s.source_asset_id);
          await ffmpeg.imageMotion(assets.absPath(a.storage_key), clip, { w: out.width, h: out.height, fps: out.fps, duration: s.duration, motion: s.motion });
        }
        clips.push(clip);
      }
      const final = path.join(tmp, 'final.mp4');
      await ffmpeg.concat(clips, final, { maxDuration: Math.min(10, f.target_seconds + 0.05) });
      // 워터마크: 계정 설정이 켜져 있을 때만. 실패해도 영상은 살리고 결과에 남긴다
      let wmInfo = null;
      const wm = watermark.get(job.owner_id);
      if (wm.enabled && wm.text) {
        const marked = path.join(tmp, 'final_wm.mp4');
        try {
          wmInfo = await watermark.apply(final, marked, wm, { width: out.width, height: out.height });
          fs.renameSync(marked, final);
        } catch (e) {
          wmInfo = { error: `${e.message}${e.detail ? ` (${e.detail})` : ''}`, text: wm.text };
          logError(job.owner_id, 'watermark', e, { job_id: job.id, final: f.key });
        }
      }
      const info = await ffmpeg.probe(final);
      const v = ffmpeg.validateOutputSpec(info, { minSeconds: plan.clip_mode ? 2.9 : 4.9 }); // 시연 영상은 3~6초
      if (!v.ok) throw new AppError('FILE_CORRUPT', { detail: v.issues.join(', ') });
      const srcMeta = needsAi && aiAsset ? { width: Math.min(aiAsset.width, info.width), height: Math.min(aiAsset.height, info.height), fps: aiAsset.fps } : null;
      const realRights = f.scenes.filter((s) => s.type !== 'ai_video').map((s) => db.one('SELECT rights_status FROM media_assets WHERE id = ?', s.source_asset_id)?.rights_status);
      const saved = await assets.saveBuffer({ ownerId: job.owner_id, productId: job.product_id, buffer: fs.readFileSync(final), kind: 'final_video', sourceType: 'edit',
        rights: needsAi ? 'ai_from_verified' : (realRights[0] || 'owned'), rightsNote: `${f.label} · ${plan.composition_summary?.find((x) => x.startsWith(f.label)) || ''}`,
        aiGenerated: needsAi, model: needsAi ? aiScene.model_id : null, jobId: job.id, allowDuplicate: true, sourceMeta: srcMeta });
      o.finals[f.key] = { status: 'edited', asset_id: saved.id, label: f.label, duration: info.duration, framing: framingNote, ...(trimmed ? { trimmed } : {}), ...(overlayFail ? { overlay_fail: overlayFail } : {}), ...(wmInfo ? { watermark: wmInfo } : {}) };
    } catch (e) {
      o.finals[f.key] = { status: 'failed', error: `${e.message}${e.detail ? ` (${e.detail})` : ''}`, code: e.code || 'ENCODE_FAILED' };
      logError(job.owner_id, 'edit', e, { job_id: job.id, final: f.key });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  const fresh = outcomesOf(job); // geminiCall 이 갱신한 호출 수 보존
  fresh.finals = o.finals;
  if (o.overlay) fresh.overlay = o.overlay;
  saveOutcomes(job.id, fresh);
  setStatus(job.id, 'reviewing');
}

async function stepReview(job) {
  const o = outcomesOf(job);
  const refs = analysisSvc.referenceImages(job.product_id, job.owner_id).slice(0, 3);
  for (const [key, f] of Object.entries(o.finals || {})) {
    if (!f.asset_id || f.review) continue;
    const a = db.one('SELECT * FROM media_assets WHERE id = ?', f.asset_id);
    try {
      let r;
      if (f.overlay_fail) r = review.storeOverlayFail(a.id, f.overlay_fail); // 쓸 수 있는 앞부분이 3초 미만: 전체 검수 없이 불합격
      else {
        if (a.ai_generated) geminiCall(job);
        const vx = scenesOf(job.id, 'ai_video')[0]?.extra?.clip || {};
        r = await review.reviewVideo(job.owner_id, a, refs, { sceneNote: require('./sourcescene').reviewNote(require('./sourcescene').get(job.product_id)), display: vx.display || '', marks: vx.marks || null, watermark: f.watermark });
      }
      f.review = r.status;
      f.score = r.total;
      if (r.status === 'FAIL') db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', a.id);
    } catch (e) {
      f.review = 'error';
      f.review_error = e.message;
    }
    o.finals[key] = f;
    const fresh = outcomesOf(job);
    fresh.finals = o.finals;
    saveOutcomes(job.id, fresh);
  }
  // AI 시연 영상이 불합격이면 합격한 이미지로 사진 움직임 영상을 바로 만든다 (비용 0원) → 발행할 영상이 항상 남게
  const plan = db.J(job.plan, {});
  const finalsNow = Object.values(o.finals || {});
  if (plan.clip_mode && !o.fallback && !finalsNow.some((f) => ['PASS', 'REVIEW'].includes(f.review))) {
    try {
      const r = await require('./photovideo').make(job.owner_id, job.product_id, { first: plan.reference_asset_id, reason: 'ai_video_failed' });
      o.fallback = { asset_id: r.asset.id, seconds: r.seconds, sources: r.sources };
    } catch (e) {
      o.fallback = { error: `${e.message}${e.hint ? ` ${e.hint}` : ''}` };
      logError(job.owner_id, 'photo_video', e, { job_id: job.id });
    }
    const fresh = outcomesOf(job); fresh.fallback = o.fallback; saveOutcomes(job.id, fresh);
  }
  finalize(db.one('SELECT * FROM generation_jobs WHERE id = ?', job.id));
}

function finalizeBilling(job) {
  const o = outcomesOf(job);
  const b = settings.getSection('budget');
  const calls = o.gemini_calls || 0;
  for (const [modelId, rid] of Object.entries(o.reserves || {})) {
    const row = db.one('SELECT * FROM budget_ledger WHERE id = ?', rid);
    if (!row || row.reconciliation_status === 'closed') continue;
    if (row.provider === 'gemini') {
      if (calls === 0) budget.release(rid, 'Gemini 호출 없음');
      else budget.settle(rid, { actualKrw: Math.min(row.reserved_krw, budget.itemMaxKrw({ krw_milli: calls * b.gemini_call_krw * 1000, taxable: true })), status: 'estimated', note: `Gemini ${calls}회` });
    } else if (modelId === 'ffmpeg') {
      if (Object.values(o.finals || {}).some((f) => f.asset_id || f.status === 'failed')) budget.settle(rid, { status: 'estimated' }); else budget.release(rid, '편집 미실행');
    } else {
      budget.settle(rid, { status: 'estimated' });
    }
  }
  // 아직 제출되지 않은 장면의 예약은 해제
  for (const s of db.all("SELECT * FROM generation_scenes WHERE job_id = ? AND scene_type IN ('ai_image','ai_video') AND submit_state IN ('none')", job.id)) {
    const rid = db.J(s.extra, {}).reserve_id;
    if (rid) budget.release(rid, '미제출 장면');
  }
  const t = budget.jobTotals(job.id);
  const billing = t.pending > 0 ? 'pending' : 'settled';
  db.run('UPDATE generation_jobs SET actual_cost = ?, billing_status = ? WHERE id = ?', t.spent, billing, job.id);
  return { totals: t, billing };
}

function finalize(job) {
  const plan = db.J(job.plan, {});
  const o = outcomesOf(job);
  const imgs = scenesOf(job.id, 'ai_image');
  const vid = scenesOf(job.id, 'ai_video')[0];
  const finals = Object.values(o.finals || {});
  const result = {
    ai_image: plan.options.ai_image ? (imgs.some((s) => s.validation_status === 'PASS') ? 'ok' : imgs.some((s) => s.generated_asset_id && s.validation_status !== 'FAIL') ? 'review' : 'failed') : 'not_selected',
    ai_video: plan.options.ai_video ? (vid?.generated_asset_id ? 'ok' : 'failed') : 'not_selected',
    real_video: plan.options.use_real_video ? (finals.some((f) => f.asset_id) || !plan.finals.length ? 'ok' : 'failed') : 'not_selected',
    finals: finals.map((f) => ({ label: f.label, status: f.status, review: f.review, score: f.score })),
  };
  const anyFail = Object.entries(result).some(([k, v]) => k !== 'finals' && v === 'failed') || finals.some((f) => f.status === 'failed' || f.review === 'FAIL');
  const anyUsable = finals.some((f) => f.asset_id && f.review !== 'FAIL') || imgs.some((s) => s.generated_asset_id && s.validation_status !== 'FAIL');
  const anyReview = finals.some((f) => f.review === 'REVIEW' || f.review === 'error') || imgs.some((s) => ['REVIEW', 'error'].includes(s.validation_status));
  const aiInvolved = plan.options.ai_image || plan.options.ai_video;
  let status;
  if (anyFail) status = anyUsable ? 'partial_failed' : 'failed';
  else if (anyReview || (aiInvolved && settings.getSection('production').operator_review_required)) status = 'needs_review';
  else status = 'completed';
  o.result = result;
  saveOutcomes(job.id, o);
  const bill = finalizeBilling(job);
  if (bill.billing === 'pending' && status === 'completed') status = 'settlement_pending';
  const err = anyFail ? firstError(job.id, o) : null;
  setStatus(job.id, status, { error_code: err?.code || null, error_message: err?.message || null });
  if (anyUsable || status === 'completed') products.patch(job.owner_id, job.product_id, { stage: 'edit' });
}

function firstError(jobId, o) {
  const s = db.one("SELECT error_code, error_message FROM generation_scenes WHERE job_id = ? AND scene_status = 'failed' ORDER BY scene_order LIMIT 1", jobId);
  if (s) return { code: s.error_code, message: s.error_message };
  const f = Object.values(o.finals || {}).find((x) => x.status === 'failed' || x.review === 'FAIL');
  if (f) return { code: f.code || (f.review === 'FAIL' ? 'QA_FAILED' : 'ENCODE_FAILED'), message: f.error || `${f.label}: 품질 검수 불합격` };
  return null;
}

// ---------------- 사용자 조작 ----------------
function requestCancel(jobId, ownerId) {
  const j = getJob(jobId, ownerId);
  if (j.terminal) throw new AppError('CONFLICT', { message: '이미 종료된 작업입니다.' });
  db.run('UPDATE generation_jobs SET cancel_requested = 1 WHERE id = ?', jobId);
  return getJob(jobId, ownerId);
}

/**
 * 취소 요청을 기다리지 않고 바로 처리 (다른 처리가 이 작업을 잡고 있지 않을 때만).
 * 처리 중이면 그 처리가 끝난 뒤 다음 순서(약 5초 안)에 취소된다.
 */
async function cancelNow(jobId) {
  const r = db.run('UPDATE generation_jobs SET lock_until = ? WHERE id = ? AND (lock_until IS NULL OR lock_until < ?)', new Date(Date.now() + 60000).toISOString(), jobId, db.now());
  if (!r.changes) return false;
  try {
    const job = db.one('SELECT * FROM generation_jobs WHERE id = ?', jobId);
    if (job?.cancel_requested && !TERMINAL.includes(job.job_status)) await handleCancel(job);
  } finally { db.run('UPDATE generation_jobs SET lock_until = NULL WHERE id = ?', jobId); }
  return true;
}

async function handleCancel(job) {
  const cur = db.one('SELECT job_status FROM generation_jobs WHERE id = ?', job.id);
  if (!cur || TERMINAL.includes(cur.job_status)) return; // 이미 끝났거나 취소됨
  for (const s of scenesOf(job.id, 'ai_image').concat(scenesOf(job.id, 'ai_video'))) {
    if (s.scene_status === 'running' && s.provider_request_id) {
      const vcfg = settings.getSection('models').video[s.model_id];
      try { await fal.cancel(job.owner_id, vcfg?.endpoint || s.model_id, { request_id: s.provider_request_id, cancel_url: s.extra.cancel_url }); } catch { /* 취소 실패도 정산 대기 유지 */ }
      if (s.extra.reserve_id) budget.markPending(s.extra.reserve_id, '제출 후 취소 — 공급자 과금 여부 확인 필요');
      sceneUpdate(s.id, { scene_status: 'cancelled' });
    } else if (!['done', 'failed'].includes(s.scene_status)) {
      if (s.extra.reserve_id && s.submit_state === 'none') budget.release(s.extra.reserve_id, '실행 전 취소');
      sceneUpdate(s.id, { scene_status: 'cancelled' });
    }
  }
  const bill = finalizeBilling(job);
  setStatus(job.id, 'cancelled', { billing_status: bill.billing });
}

/** 실패 장면만 재생성 (같은 작업 ID 유지, 남은 예산 내) */
function retry(jobId, ownerId, sceneIds) {
  const j = getJob(jobId, ownerId);
  if (!j.terminal || j.job_status === 'cancelled') throw new AppError('JOB_NOT_RETRYABLE');
  const failed = j.scenes.filter((s) => ['ai_image', 'ai_video'].includes(s.scene_type) && s.scene_status === 'failed' && (!sceneIds?.length || sceneIds.includes(s.id)));
  if (!failed.length) throw new AppError('JOB_NOT_RETRYABLE');
  const plan = j.plan;
  const b = settings.getSection('budget');
  // 공급자 서버 오류(5xx)로 실패한 요청은 fal 정책상 미과금 → 정산 대기로 묶인 예약을 풀어 다시 만들 때 쓴다
  const fivexx = (s) => s.error_code === 'PROVIDER_ERROR' || (s.error_code === 'PROVIDER_STUCK' && /HTTP 5\d\d|downstream/i.test(s.error_message || ''));
  for (const s of failed) if (fivexx(s) && s.extra.reserve_id) budget.release(s.extra.reserve_id, '공급자 서버 오류(5xx)로 생성 실패 — fal 정책상 미과금');
  // 이미지 모델이 공급자 오류로 쉬는 중이면 남은 한도 안의 다른 모델로
  const itemFor = (id) => plan.estimate.items.find((i) => i.model_id === id) || budget.estimate({ aiImages: [{ model_id: id }] }).items.find((i) => i.model_id === id);
  const modelFor = (s) => {
    if (s.scene_type !== 'ai_image' || imageModel.usableModel(s.model_id)) return s.model_id;
    const alts = ['fal-ai/flux-pro/kontext', 'fal-ai/flux-2-pro/edit', 'fal-ai/gpt-image-1.5/edit'].filter((id) => imageModel.usableModel(id))
      .sort((x, y) => budget.itemMaxKrw(itemFor(x)) - budget.itemMaxKrw(itemFor(y)));
    return alts[0] || s.model_id;
  };
  const chosen = new Map(failed.map((s) => [s.id, modelFor(s)]));
  db.tx(() => {
    for (const s of failed) {
      if (s.submit_state === 'unknown') throw new AppError('JOB_NOT_RETRYABLE', { message: '제출 결과가 불명확한 장면은 운영자 정산 확인 전 재생성할 수 없습니다.' });
      const item = itemFor(chosen.get(s.id));
      if (!item) throw new AppError('JOB_NOT_RETRYABLE');
      const t = budget.jobTotals(jobId);
      const need = budget.itemMaxKrw(item) + budget.itemMaxKrw({ krw_milli: 2 * b.gemini_call_krw * 1000, taxable: true });
      if (t.committed + need > j.budget_cap_krw) {
        throw new AppError('BUDGET_EXCEEDED', { message: `이 제작의 비용 한도에서 남은 금액(${Math.max(0, j.budget_cap_krw - t.committed)}원)으로는 다시 만들 수 없어요(약 ${need}원 필요).`,
          hint: '다른 이미지를 게시에 고르거나, 운영자 설정에서 스레드 비용 상한을 조정하세요.', detail: `남은 예산 ${j.budget_cap_krw - t.committed}원 < 재생성 예상 ${need}원` });
      }
    }
  });
  for (const s of failed) {
    const item = itemFor(chosen.get(s.id));
    const rid = budget.reserve({ ownerId, jobId, sceneId: s.id, item, capKrw: j.budget_cap_krw });
    sceneUpdate(s.id, { model_id: chosen.get(s.id), scene_status: 'pending', submit_state: 'none', provider_request_id: null, error_code: null, error_message: null, generated_asset_id: null,
      validation_status: 'unchecked', extra: { ...db.J(db.one('SELECT extra FROM generation_scenes WHERE id = ?', s.id).extra, {}), reserve_id: rid, attempts: (s.extra.attempts || 0) + 1, result_url: null, download_tries: 0 } });
  }
  const gid = budget.reserve({ ownerId, jobId, item: { label: '재생성 검수 Gemini', provider: 'gemini', model_id: settings.getSection('models').gemini_text_model, billing_unit: 'call', quantity: 2, usd_micros: 0, krw_milli: 2 * b.gemini_call_krw * 1000, taxable: true }, capKrw: j.budget_cap_krw });
  const o = j.outcomes;
  o.reserves = { ...(o.reserves || {}), [`retry_gemini_${Date.now()}`]: gid };
  // 재생성된 AI 영상이 들어가는 편집본만 다시 편집
  if (failed.some((s) => s.scene_type === 'ai_video')) for (const k of Object.keys(o.finals || {})) if (o.finals[k].status === 'failed') delete o.finals[k];
  saveOutcomes(jobId, o);
  setStatus(jobId, failed.some((s) => s.scene_type === 'ai_image') ? 'generating_ai_image' : 'ai_video_pending', { completed_at: null, error_code: null, error_message: null });
  return getJob(jobId, ownerId);
}

/** 재편집 (영상 구간 수정 등) — AI API 재호출 없음 */
function recompose(jobId, ownerId) {
  const j = getJob(jobId, ownerId);
  if (!j.terminal || j.job_status === 'cancelled') throw new AppError('CONFLICT', { message: '진행 중이거나 취소된 작업은 재편집할 수 없습니다.' });
  const b = settings.getSection('budget');
  budget.reserve({ ownerId, jobId, item: { label: '재편집 연산', provider: 'internal', model_id: 'ffmpeg', billing_unit: 'job', quantity: 1, usd_micros: 0, krw_milli: b.ffmpeg_job_krw * 1000, taxable: false }, capKrw: j.budget_cap_krw });
  const o = j.outcomes;
  for (const f of Object.values(o.finals || {})) if (f.asset_id) db.run('UPDATE media_assets SET deleted_at = ? WHERE id = ?', db.now(), f.asset_id);
  // 사용자가 수정한 실제 영상 구간 반영
  const plan = j.plan;
  for (const f of plan.finals) for (const s of f.scenes) {
    if (s.type !== 'real_video') continue;
    const a = db.one('SELECT trim_start, trim_end, duration FROM media_assets WHERE id = ?', s.source_asset_id);
    if (a?.trim_start != null) {
      s.start = a.trim_start;
      if (a.trim_end != null) s.duration = Math.max(1, Math.min(s.duration, a.trim_end - a.trim_start));
    }
  }
  o.finals = {};
  o.gemini_calls = o.gemini_calls || 0;
  db.run('UPDATE generation_jobs SET plan = ? WHERE id = ?', db.S(plan), jobId);
  saveOutcomes(jobId, o);
  setStatus(jobId, 'editing', { completed_at: null });
  return getJob(jobId, ownerId);
}

/** 품질 재검수 (원본 보존, 검수만 재시도) */
function revalidate(jobId, ownerId) {
  const j = getJob(jobId, ownerId);
  if (!j.terminal) throw new AppError('CONFLICT');
  const o = j.outcomes;
  const targets = Object.values(o.finals || {}).filter((f) => f.asset_id);
  const b = settings.getSection('budget');
  const n = targets.length || 1;
  const gid = budget.reserve({ ownerId, jobId, item: { label: '재검수 Gemini', provider: 'gemini', model_id: settings.getSection('models').gemini_text_model, billing_unit: 'call', quantity: n, usd_micros: 0, krw_milli: n * b.gemini_call_krw * 1000, taxable: true }, capKrw: j.budget_cap_krw });
  o.reserves = { ...(o.reserves || {}), [`revalidate_${Date.now()}`]: gid };
  for (const f of targets) delete f.review;
  saveOutcomes(jobId, o);
  setStatus(jobId, 'reviewing', { completed_at: null });
  return getJob(jobId, ownerId);
}

/** 워커: 진행 가능한 작업 처리 */
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const jobs = db.all(`SELECT id FROM generation_jobs WHERE job_status NOT IN (${TERMINAL.map(() => '?').join(',')}) AND (lock_until IS NULL OR lock_until < ?) ORDER BY id LIMIT 10`, ...TERMINAL, db.now());
    for (const { id } of jobs) {
      // 앞 작업을 처리하는 동안 다른 곳(즉시 취소)이 잡았으면 건너뜀
      const got = db.run('UPDATE generation_jobs SET lock_until = ? WHERE id = ? AND (lock_until IS NULL OR lock_until < ?)', new Date(Date.now() + 5 * 60000).toISOString(), id, db.now());
      if (!got.changes) continue;
      try { await advance(id); } finally { db.run('UPDATE generation_jobs SET lock_until = NULL WHERE id = ?', id); }
    }
  } finally {
    ticking = false;
  }
}

module.exports = { raiseRoom, capInfo, createRegenJob, videoFromImage, lastClipFailure, clipModelStats, STATUS_LABEL, TERMINAL, previewPlan, createJob, getJob, advance, tick, requestCancel, cancelNow, retry, recompose, revalidate, finalize };
