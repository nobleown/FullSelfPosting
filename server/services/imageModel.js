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

/** 지금 쓸 기본 이미지 모델: fal.ai 잔액 소진 중이면 Gemini 대체 모델 */
function effectiveImageModel() {
  const m = settings.getSection('models');
  const def = m.default_image_model;
  const fb = fallbackModel();
  if (fb && m.image[def]?.provider === 'fal' && falExhausted()) return fb;
  return def;
}

module.exports = { falExhausted, markFalExhausted, clearFalExhausted, fallbackModel, effectiveImageModel };
