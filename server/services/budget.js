'use strict';
const db = require('../db');
const settings = require('../settings');
const { AppError } = require('../errors');

/**
 * 제작 1건당 Hard Budget Limit (기본 150원, 작업지시서 제12장 구조)
 * - 모든 금액은 정수(밀리원 = 1/1000원)로 계산하고 최종 원 단위 올림.
 * - USD 금액은 micro-USD 정수.
 * - 가격 미확인 모델이 포함되면 유료 호출을 승인하지 않는다.
 */
const ceilDiv = (a, b) => Math.floor((a + b - 1) / b);

function effectiveRate(b) {
  return Math.max(Number(b.usd_krw_rate) || 1500, Number(b.usd_krw_rate_actual) || 0);
}

/** 비디오 모델 생성 옵션 (지원 길이/프레임만) */
function videoOptions(model) {
  if (model.frame_choices?.length) {
    return model.frame_choices.map((frames) => ({
      gen_seconds: frames / model.fps,
      billed_seconds: frames / model.fps,
      usd_micros: ceilDiv(frames * model.usd_per_unit_micros, model.fps),
      input: { num_frames: frames },
    }));
  }
  return (model.duration_choices || []).map((d) => ({
    gen_seconds: d, billed_seconds: d, usd_micros: d * model.usd_per_unit_micros, input: { duration: `${d}${model.duration_suffix || ''}` },
  }));
}

function pickVideoOption(model, needSeconds) {
  const opts = videoOptions(model).sort((a, b) => a.gen_seconds - b.gen_seconds);
  if (!opts.length) return null;
  return opts.find((o) => o.gen_seconds >= needSeconds) || opts[opts.length - 1];
}

/**
 * 예상 비용 계산.
 * @param {object} p { aiImages:[{model_id}], aiVideos:[{model_id, option}], geminiCalls, needsFfmpeg, alreadySpentKrw }
 */
function estimate({ aiImages = [], aiVideos = [], geminiCalls = 0, needsFfmpeg = false, alreadySpentKrw = 0, capKrw = null }) {
  const b = settings.getSection('budget');
  const m = settings.getSection('models');
  const rate = effectiveRate(b);
  const items = [];
  const unverified = [];
  const usdItem = (label, provider, modelId, unit, qty, usdMicros, verified) => {
    const mw = ceilDiv(usdMicros * rate, 1000); // micro-USD × 원/USD ÷ 1000 = 밀리원
    items.push({ label, provider, model_id: modelId, billing_unit: unit, quantity: qty, usd_micros: usdMicros, krw_milli: mw, taxable: true });
    if (!verified) unverified.push(modelId);
  };
  for (const img of aiImages) {
    const cfg = m.image[img.model_id];
    if (!cfg) throw new AppError('MODEL_DISABLED', { detail: img.model_id });
    usdItem('AI 실사 이미지 생성', cfg.provider, img.model_id, cfg.billing_unit, 1, cfg.usd_per_unit_micros, cfg.pricing_verified);
  }
  for (const v of aiVideos) {
    const cfg = m.video[v.model_id];
    if (!cfg) throw new AppError('MODEL_DISABLED', { detail: v.model_id });
    usdItem(`AI 영상 생성 (${cfg.resolution}, 과금 ${Math.round(v.option.billed_seconds * 100) / 100}초)`, cfg.provider, v.model_id, 'second', v.option.billed_seconds, v.option.usd_micros, cfg.pricing_verified);
  }
  if (geminiCalls > 0) {
    items.push({ label: `Gemini 분석·검수 ${geminiCalls}회`, provider: 'gemini', model_id: m.gemini_text_model, billing_unit: 'call', quantity: geminiCalls, usd_micros: 0, krw_milli: geminiCalls * b.gemini_call_krw * 1000, taxable: true });
    if (!b.gemini_cost_verified) unverified.push('gemini(분석·검수 비용)');
  }
  if (needsFfmpeg) items.push({ label: '영상 편집 연산', provider: 'internal', model_id: 'ffmpeg', billing_unit: 'job', quantity: 1, usd_micros: 0, krw_milli: b.ffmpeg_job_krw * 1000, taxable: false });
  if (items.length) items.push({ label: '저장·전송', provider: 'internal', model_id: 'storage', billing_unit: 'job', quantity: 1, usd_micros: 0, krw_milli: b.storage_job_krw * 1000, taxable: false });

  const subtotal = items.reduce((s, i) => s + i.krw_milli, 0);
  const taxable = items.filter((i) => i.taxable).reduce((s, i) => s + i.krw_milli, 0);
  const fees = ceilDiv(taxable * b.fees_bps, 10000);
  const contingency = ceilDiv((subtotal + fees) * b.contingency_bps, 10000);
  const newTotal = ceilDiv(subtotal + fees + contingency, 1000);
  const total = newTotal + alreadySpentKrw;
  return {
    items: items.map((i) => ({ ...i, krw: Math.ceil(i.krw_milli / 1000) })),
    exchange_rate: rate,
    subtotal_krw: Math.ceil(subtotal / 1000),
    fees_krw: Math.ceil(fees / 1000),
    contingency_krw: Math.ceil(contingency / 1000),
    already_spent_krw: alreadySpentKrw,
    new_total_krw: newTotal,
    total_krw: total,
    cap_krw: capKrw ?? b.video_cap_krw,
    within_cap: total <= (capKrw ?? b.video_cap_krw),
    pricing_unverified: [...new Set(unverified)],
    ai_cost_krw: Math.ceil(items.filter((i) => i.provider === 'fal' || (i.provider === 'gemini' && i.usd_micros > 0)).reduce((s, i) => s + i.krw_milli, 0) / 1000),
  };
}

/** 항목 1건의 최대 예상 비용(원, 세금·예비비 포함) */
function itemMaxKrw(item) {
  const b = settings.getSection('budget');
  const fees = item.taxable ? ceilDiv(item.krw_milli * b.fees_bps, 10000) : 0;
  const cont = ceilDiv((item.krw_milli + fees) * b.contingency_bps, 10000);
  return ceilDiv(item.krw_milli + fees + cont, 1000);
}

function jobTotals(jobId) {
  const r = db.one(`SELECT
      COALESCE(SUM(CASE WHEN transaction_type='settle' THEN actual_krw ELSE 0 END),0) AS spent,
      COALESCE(SUM(CASE WHEN transaction_type='reserve' AND reconciliation_status='open' THEN reserved_krw ELSE 0 END),0) AS reserved,
      COALESCE(SUM(CASE WHEN transaction_type='reserve' AND reconciliation_status='pending' THEN reserved_krw ELSE 0 END),0) AS pending
    FROM budget_ledger WHERE job_id = ?`, jobId);
  return { spent: r.spent, reserved: r.reserved, pending: r.pending, committed: r.spent + r.reserved + r.pending };
}

/**
 * 원자적 예산 예약. 기존 사용+예약+신규 최대 비용이 상한을 넘으면 거부.
 * @returns ledger row id
 */
/** 이미지 1장당 최대 시도 횟수 (처음 1회 + 검수 불합격 시 같은 품질 모델로 재생성) */
function imageAttempts() {
  return Math.max(1, Math.min(3, Math.floor(Number(settings.getSection('budget').image_attempts) || 3)));
}

/** 이미지 1장을 1회 시도하는 최대 비용(원): 생성 + 저장 + 검수 1회 */
function imageAttemptKrw(modelId) {
  const m = settings.getSection('models');
  const id = m.image[modelId] ? modelId : m.default_image_model;
  if (!m.image[id]) return 0;
  return estimate({ aiImages: [{ model_id: id }], geminiCalls: 1 }).items.reduce((s, i) => s + itemMaxKrw(i), 0);
}

const MAX_THREAD_CAP_KRW = 1500;

/**
 * 운영 점검(DEMO_RUN probe*) 안에서 생긴 비용은 어떤 상품(스레드) 한도에도 넣지 않는다.
 * 점검 함수가 상품 기능(분석·장면 설명서 등)을 그대로 불러도 기록은 "운영 점검"으로 남는다.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const probeCtx = new AsyncLocalStorage();
function asProbe(fn) { return probeCtx.run({ probe: true }, fn); }
function inProbe() { return !!probeCtx.getStore()?.probe; }
function probeNote(note) {
  const n = String(note || '');
  return `${n.startsWith('운영 점검') ? n : `운영 점검 · ${n}`}${n.includes('스레드 한도와 별도') ? '' : ' (스레드 한도와 별도)'}`;
}

/**
 * 스레드 1개(상품 1개) 총비용 상한.
 * = 이미지 외 비용(분석·정보·콘셉트·글 몫) + 이미지 장수 × 최대 시도 횟수(3) × 1회 비용
 *   → 이미지마다 같은 품질 모델로 3번까지 시도할 수 있는 금액 (운영자 요청 2026-12).
 * 운영자 설정 thread_cap_krw(최대 MAX_THREAD_CAP_KRW)는 최저값으로만 쓰고, 제작 1건 상한(video_cap_krw)이 더 높으면 그 금액도 보장한다. 사용자가 이 상품에만 올린 금액(cap_extra_krw)은 더한다.
 * @param productId 상품의 마지막 제작 옵션(장수·모델)을 기준으로 계산
 * @param want { count, modelId } 새로 만들 제작의 장수·모델 (상품 옵션보다 크면 이 값 사용)
 */
function threadCap(productId = null, want = {}) {
  const b = settings.getSection('budget');
  const floor = Math.max(1, Math.min(MAX_THREAD_CAP_KRW, Number(b.thread_cap_krw) || 250));
  const videoFloor = Math.min(MAX_THREAD_CAP_KRW, Number(b.video_cap_krw) || 0);
  const row = productId ? db.one('SELECT options, cap_extra_krw FROM products WHERE id = ?', productId) : null;
  const o = db.J(row?.options, {});
  const saved = o.ai_image === false ? 0 : Number(o.image_count) || 0;
  const asked = want.count == null ? null : Math.max(0, Number(want.count) || 0);
  const dflt = Number(settings.getSection('production').default_image_count) || 1;
  const count = Math.max(saved, asked ?? 0) || (asked === 0 || o.ai_image === false ? 0 : dflt);
  const m = settings.getSection('models');
  const per = Math.max(imageAttemptKrw(m.default_image_model), imageAttemptKrw(want.modelId || o.image_model));
  const auto = Math.ceil(((Number(b.thread_base_krw) || 60) + count * imageAttempts() * per) / 10) * 10;
  // 사용자가 이 상품에만 직접 올린 금액 (화면의 "이 스레드 한도 올리기")
  const extra = Math.max(0, Math.floor(Number(row?.cap_extra_krw) || 0));
  return Math.min(MAX_THREAD_CAP_KRW, Math.max(floor, auto, videoFloor) + extra);
}

/** 시연 영상 1개 상한 (0 = 따로 두지 않음) */
function clipCap() {
  return Math.max(0, Math.min(settings.MAX_CLIP_CAP_KRW, Math.floor(Number(settings.getSection('budget').clip_cap_krw) || 0)));
}

/** 영상 전용 한도로 만든 작업인지 (그 비용은 스레드 한도와 따로 계산) */
const CLIP_SCOPE = "(CASE WHEN json_valid(plan) THEN json_extract(plan, '$.budget_scope') END) = 'clip'";
const CLIP_JOBS = `SELECT id FROM generation_jobs WHERE ${CLIP_SCOPE}`;
function isClipJob(jobId) {
  return !!(jobId && db.one(`SELECT 1 AS x FROM generation_jobs WHERE id = ? AND ${CLIP_SCOPE}`, jobId));
}

/** 상품(스레드) 1개에 쓴 총비용: 정산액 + 열려 있거나 정산 대기 중인 예약 (영상 전용 한도로 만든 영상은 제외) */
function productSpent(productId, want = {}) {
  const r = db.one(`SELECT
      COALESCE(SUM(CASE WHEN transaction_type='settle' THEN actual_krw ELSE 0 END),0) AS spent,
      COALESCE(SUM(CASE WHEN transaction_type='reserve' AND reconciliation_status IN ('open','pending') THEN reserved_krw ELSE 0 END),0) AS held
    FROM budget_ledger WHERE product_id = ? AND (job_id IS NULL OR job_id NOT IN (${CLIP_JOBS}))`, productId);
  const cap = threadCap(productId, want);
  return { spent: r.spent, held: r.held, committed: r.spent + r.held, cap, remaining: cap - r.spent - r.held, attempts: imageAttempts() };
}

function reserve({ ownerId, jobId, sceneId = null, item, capKrw }) {
  return db.tx(() => {
    const t = jobTotals(jobId);
    const amount = itemMaxKrw(item);
    if (t.committed + amount > capKrw) {
      throw new AppError('BUDGET_EXCEEDED', { detail: `사용 ${t.spent}원 + 예약 ${t.reserved + t.pending}원 + 신규 ${amount}원 > 상한 ${capKrw}원` });
    }
    const b = settings.getSection('budget');
    const probe = inProbe();
    const productId = !probe && jobId ? db.one('SELECT product_id FROM generation_jobs WHERE id = ?', jobId)?.product_id ?? null : null;
    if (productId && !isClipJob(jobId)) {
      const ps = productSpent(productId);
      if (ps.committed + amount > ps.cap) throw new AppError('BUDGET_EXCEEDED', { message: `스레드 1개 비용 상한(${ps.cap}원)을 넘어요.`, detail: `이미 ${ps.committed}원 + 신규 ${amount}원 > ${ps.cap}원` });
    }
    const r = db.run(`INSERT INTO budget_ledger (owner_id, job_id, scene_id, transaction_type, provider, model_id, pricing_version, billing_unit, quantity, usd_micros, exchange_rate, reserved_krw, reconciliation_status, note, product_id)
                      VALUES (?,?,?,'reserve',?,?,?,?,?,?,?,?,'open',?,?)`,
    ownerId, jobId, sceneId, item.provider, item.model_id, item.pricing_version || null, item.billing_unit, item.quantity, item.usd_micros, effectiveRate(b), amount, probe ? probeNote(item.label) : item.label, productId);
    return Number(r.lastInsertRowid);
  });
}

/** 정산: 실제(또는 과금 단위 기준) 비용 확정 후 예약 종료 */
function settle(reserveId, { actualKrw, status = 'unit_based', note } = {}) {
  return db.tx(() => {
    const r = db.one('SELECT * FROM budget_ledger WHERE id = ?', reserveId);
    if (!r || r.transaction_type !== 'reserve' || r.reconciliation_status === 'closed') return null; // 중복 정산 방지(멱등)
    const actual = actualKrw ?? r.reserved_krw;
    db.run('UPDATE budget_ledger SET reconciliation_status = ? WHERE id = ?', 'closed', reserveId);
    db.run(`INSERT INTO budget_ledger (owner_id, job_id, scene_id, transaction_type, provider, model_id, billing_unit, quantity, usd_micros, exchange_rate, actual_krw, reconciliation_status, note, product_id)
            VALUES (?,?,?,'settle',?,?,?,?,?,?,?,?,?,?)`,
    r.owner_id, r.job_id, r.scene_id, r.provider, r.model_id, r.billing_unit, r.quantity, r.usd_micros, r.exchange_rate, actual, status, note || r.note, r.product_id);
    return actual;
  });
}

/** 과금되지 않았음이 확인된 경우에만 예약 해제 */
function release(reserveId, note) {
  return db.tx(() => {
    const r = db.one('SELECT * FROM budget_ledger WHERE id = ?', reserveId);
    if (!r || r.reconciliation_status === 'closed') return;
    db.run("UPDATE budget_ledger SET reconciliation_status = 'closed' WHERE id = ?", reserveId);
    db.run(`INSERT INTO budget_ledger (owner_id, job_id, scene_id, transaction_type, provider, model_id, reserved_krw, reconciliation_status, note, product_id)
            VALUES (?,?,?,'release',?,?,?, 'released', ?, ?)`, r.owner_id, r.job_id, r.scene_id, r.provider, r.model_id, r.reserved_krw, note || '미과금 확인 후 해제', r.product_id);
  });
}

/** 과금 여부 불명확 → 정산 대기 (예약 유지) */
function markPending(reserveId, note) {
  db.run("UPDATE budget_ledger SET reconciliation_status = 'pending', note = COALESCE(?, note) WHERE id = ? AND reconciliation_status = 'open'", note || null, reserveId);
}

/** 이미 발생한 비용(예: 사전 분석) 직접 기록 */
function recordSpent({ ownerId, jobId = null, productId = null, provider, modelId, krw, note, status = 'estimated' }) {
  const probe = inProbe();
  const pid = probe ? null : productId ?? (jobId ? db.one('SELECT product_id FROM generation_jobs WHERE id = ?', jobId)?.product_id ?? null : null);
  db.run(`INSERT INTO budget_ledger (owner_id, job_id, transaction_type, provider, model_id, billing_unit, quantity, actual_krw, reconciliation_status, note, product_id)
          VALUES (?,?,'settle',?,?,'call',1,?, ?, ?, ?)`, ownerId, jobId, provider, modelId, krw, status, probe ? probeNote(note) : note, pid);
}

module.exports = { asProbe, inProbe, threadCap, imageAttempts, imageAttemptKrw, MAX_THREAD_CAP_KRW, clipCap, isClipJob, productSpent, estimate, videoOptions, pickVideoOption, reserve, settle, release, markPending, recordSpent, jobTotals, itemMaxKrw, effectiveRate };
