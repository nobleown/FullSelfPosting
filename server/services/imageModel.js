'use strict';
const db = require('../db');
const settings = require('../settings');

/**
 * 이미지 생성 모델 선택: 충전한 fal.ai 를 먼저 쓰고, 잔액이 소진되면 Gemini 이미지로 자동 전환.
 * - fal.ai 가 "잔액 소진"으로 거절하면 표시를 남기고(24시간) 그동안은 처음부터 Gemini 로 만든다.
 * - 24시간 뒤 또는 운영자가 "fal.ai 다시 사용"을 누르면 fal.ai 를 다시 먼저 시도한다.
 */
const KEY = 'fal_balance_exhausted';
const HOLD_MS = 24 * 3600000;

function falExhausted() {
  const row = db.one('SELECT value FROM settings WHERE key = ?', KEY);
  const v = row ? db.J(row.value, null) : null;
  if (!v?.at) return null;
  if (Date.now() - new Date(v.at).getTime() > HOLD_MS) return null;
  return v;
}

function markFalExhausted(detail) {
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, KEY, db.S({ at: new Date().toISOString(), detail: String(detail || '').slice(0, 200) }), db.now());
}

function clearFalExhausted() {
  db.run('DELETE FROM settings WHERE key = ?', KEY);
}

/** 전환 대상(Gemini) 이미지 모델 ID — 활성화되어 있을 때만 */
function fallbackModel() {
  const m = settings.getSection('models');
  const id = m.image_fallback_model;
  return id && m.image[id]?.enabled ? id : null;
}

/**
 * 모델 상태: 같은 모델이 공급자 서버 오류(5xx, 예: downstream_service_error)를 연속으로 내면 잠시 쉬게 한다.
 * - 연속 2번 실패 → 6시간 동안 계획·재시도·다시 만들기에서 제외 (그동안 다른 모델로 만들거나 장수를 줄임)
 * - 6시간 뒤 한 번 다시 시도해 보고, 성공하면 바로 정상으로
 */
const HEALTH_KEY = 'image_model_health';
const DOWN_AFTER = 2;
const DOWN_MS = 6 * 3600000;
function healthAll() {
  const row = db.one('SELECT value FROM settings WHERE key = ?', HEALTH_KEY);
  return row ? db.J(row.value, {}) || {} : {};
}
function saveHealth(h) {
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, HEALTH_KEY, db.S(h), db.now());
}
function recordFailure(modelId, detail) {
  if (!modelId) return;
  const h = healthAll();
  const cur = h[modelId] || {};
  const fails = (cur.fails || 0) + 1;
  h[modelId] = { ...cur, fails, last_fail_at: new Date().toISOString(), detail: String(detail || '').slice(0, 160),
    down_until: fails >= DOWN_AFTER ? new Date(Date.now() + DOWN_MS).toISOString() : cur.down_until || null };
  saveHealth(h);
}
function recordSuccess(modelId) {
  const h = healthAll();
  if (!h[modelId] || (!h[modelId].fails && !h[modelId].down_until)) return;
  h[modelId] = { fails: 0, last_ok_at: new Date().toISOString(), down_until: null };
  saveHealth(h);
}
/** 지금 쉬는 중인 모델이면 { until, detail } */
function isDown(modelId) {
  const v = healthAll()[modelId];
  return v?.down_until && new Date(v.down_until).getTime() > Date.now() ? { until: v.down_until, detail: v.detail || '' } : null;
}
/** 켜져 있고 단가 확인됐고 지금 쉬는 중이 아닌 모델 */
function usableModel(modelId) {
  const c = settings.getSection('models').image[modelId];
  return !!(c?.enabled && c.pricing_verified && !isDown(modelId) && !(c.provider === 'fal' && falExhausted()));
}

/** 지금 쓸 기본 이미지 모델: fal.ai 잔액 소진 중이면 Gemini 대체 모델, 기본 모델이 쉬는 중이면 다른 고품질 모델 */
function effectiveImageModel() {
  const m = settings.getSection('models');
  const def = m.default_image_model;
  const fb = fallbackModel();
  if (fb && m.image[def]?.provider === 'fal' && falExhausted()) return fb;
  if (isDown(def)) {
    const alt = ['fal-ai/flux-pro/kontext', 'fal-ai/flux-2-pro/edit', 'fal-ai/flux-pro/kontext/max'].find((id) => id !== def && usableModel(id));
    if (alt) return alt;
    if (fb && !isDown(fb)) return fb;
  }
  return def;
}

module.exports = { falExhausted, markFalExhausted, clearFalExhausted, fallbackModel, effectiveImageModel, recordFailure, recordSuccess, isDown, usableModel };
