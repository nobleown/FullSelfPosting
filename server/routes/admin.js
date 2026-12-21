'use strict';
const express = require('express');
const fs = require('node:fs');
const db = require('../db');
const auth = require('../auth');
const sec = require('../security');
const settings = require('../settings');
const templates = require('../services/templates');
const budget = require('../services/budget');
const bgmLib = require('../services/bgm');
const guide = require('../services/guide');
const config = require('../config');
const { AppError } = require('../errors');

const r = express.Router();
r.use(auth.requireAdmin);
const int = (v) => Number.parseInt(v, 10);
const since = (days) => new Date(Date.now() - days * 86400000).toISOString();

// ---- 회원 관리 ----
r.get('/members', (req, res) => {
  const rows = db.all(`SELECT u.*, (SELECT COUNT(*) FROM products p WHERE p.owner_id = u.id) AS product_count,
      (SELECT COALESCE(SUM(actual_krw),0) FROM budget_ledger b WHERE b.owner_id = u.id AND b.transaction_type='settle') AS spent_krw
    FROM users u ORDER BY u.id DESC LIMIT 500`);
  res.json({ items: rows.map((u) => ({ ...auth.publicUser(u), product_count: u.product_count, spent_krw: u.spent_krw })) });
});
r.patch('/members/:id', (req, res) => {
  const id = int(req.params.id);
  const u = db.one('SELECT * FROM users WHERE id = ?', id);
  if (!u) throw new AppError('NOT_FOUND');
  if (id === req.user.id && (req.body.role === 'member' || req.body.status === 'suspended')) throw new AppError('VALIDATION', { message: '본인 계정의 운영자 권한·상태는 변경할 수 없습니다.' });
  if (req.body.role && ['member', 'admin'].includes(req.body.role)) db.run('UPDATE users SET role = ? WHERE id = ?', req.body.role, id);
  if (req.body.status && ['active', 'suspended'].includes(req.body.status)) {
    db.run('UPDATE users SET status = ? WHERE id = ?', req.body.status, id);
    if (req.body.status === 'suspended') db.run('DELETE FROM sessions WHERE user_id = ?', id);
  }
  if (req.body.features && typeof req.body.features === 'object') {
    const f = { ...db.J(u.features, {}) };
    for (const k of ['collect', 'match', 'produce', 'publish']) if (k in req.body.features) f[k] = !!req.body.features[k];
    db.run('UPDATE users SET features = ? WHERE id = ?', db.S(f), id);
  }
  res.json({ member: auth.publicUser(db.one('SELECT * FROM users WHERE id = ?', id)) });
});

// ---- 무료 BGM 보관함 (운영자) ----
r.get('/bgm', (req, res) => {
  res.json({ items: bgmLib.list(), settings: settings.getSection('bgm'), moods: bgmLib.MOODS, max_bytes: bgmLib.MAX_BYTES });
});
/** 파일 하나 올리기 (본문 = 파일 그대로, 파일 이름은 x-file-name) — 여러 개는 화면이 하나씩 차례로 */
r.post('/bgm', express.raw({ type: () => true, limit: bgmLib.MAX_BYTES + 1048576 }), async (req, res, next) => {
  try {
    if (!req.body?.length) throw new AppError('VALIDATION', { message: 'BGM 파일이 비어 있습니다.' });
    let name = String(req.query.filename || '');
    const h = req.get('x-file-name');
    if (!name && h) { try { name = decodeURIComponent(h); } catch { name = String(h); } }
    const { track, made } = await bgmLib.add({ ownerId: 0, buffer: req.body, filename: name, title: req.query.title, mood: req.query.mood });
    res.json({ track, made });
  } catch (e) { next(e); }
});

// ---- 비밀번호 재설정 요청 (메일 서버 미연동 시 운영자 전달) ----
r.get('/password-resets', (req, res) => {
  const rows = db.all(`SELECT pr.id, pr.user_id, pr.expires_at, pr.created_at, pr.delivered_at, u.email FROM password_resets pr JOIN users u ON u.id = pr.user_id
                       WHERE pr.used_at IS NULL AND pr.expires_at > ? ORDER BY pr.id DESC`, db.now());
  res.json({ items: rows });
});
r.post('/password-resets/:id/link', (req, res) => {
  const pr = db.one('SELECT * FROM password_resets WHERE id = ? AND used_at IS NULL AND expires_at > ?', int(req.params.id), db.now());
  if (!pr) throw new AppError('RESET_TOKEN_INVALID');
  const stored = db.one('SELECT value FROM settings WHERE key = ?', `reset_token:${pr.user_id}`);
  if (!stored) throw new AppError('RESET_TOKEN_INVALID');
  const token = sec.decrypt(db.J(stored.value, {}).enc);
  if (sec.sha256(token) !== pr.token_hash) throw new AppError('RESET_TOKEN_INVALID');
  db.run('UPDATE password_resets SET delivered_at = ? WHERE id = ?', db.now(), pr.id);
  const base = config.publicBaseUrl || `${req.protocol}://${req.get('host')}`;
  res.json({ link: `${base}/#/reset?token=${encodeURIComponent(token)}`, expires_at: pr.expires_at });
});

// ---- BGM 미리듣기 (운영자만) ----
r.get('/bgm/:id/file', (req, res, next) => {
  const t = db.one('SELECT * FROM bgm_tracks WHERE id = ?', int(req.params.id));
  if (!t) return next(new AppError('NOT_FOUND'));
  const file = bgmLib.absPath(t);
  if (!fs.existsSync(file)) return next(new AppError('NOT_FOUND'));
  if (t.mime) res.type(t.mime);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  return res.sendFile(file, { acceptRanges: true });
});
r.patch('/bgm/:id', (req, res) => res.json({ track: bgmLib.update(int(req.params.id), req.body || {}) }));
r.delete('/bgm/:id', (req, res) => res.json(bgmLib.remove(int(req.params.id))));

// ---- 비밀번호 재설정 요청 (메일 서버 미연동 시 운영자 전달) ----
r.get('/errors', (req, res) => {
  const area = req.query.area;
  const rows = area ? db.all('SELECT * FROM error_logs WHERE area LIKE ? ORDER BY id DESC LIMIT 300', `${area}%`) : db.all('SELECT * FROM error_logs ORDER BY id DESC LIMIT 300');
  const summary = db.all('SELECT area, code, COUNT(*) AS n, MAX(created_at) AS last FROM error_logs WHERE created_at >= ? GROUP BY area, code ORDER BY n DESC LIMIT 50', since(7));
  res.json({ items: rows, summary });
});

// ---- API 사용량 ----
r.get('/media/usage', (req, res) => {
  const days = Math.min(90, int(req.query.days) || 30);
  const byProvider = db.all(`SELECT provider, COUNT(*) AS calls, SUM(ok) AS ok, SUM(1-ok) AS failed, ROUND(AVG(duration_ms)) AS avg_ms FROM api_usage WHERE created_at >= ? GROUP BY provider`, since(days));
  const byError = db.all(`SELECT provider, error_code, status_code, COUNT(*) AS n FROM api_usage WHERE ok = 0 AND created_at >= ? GROUP BY provider, error_code, status_code ORDER BY n DESC LIMIT 30`, since(days));
  const daily = db.all(`SELECT substr(created_at,1,10) AS day, provider, COUNT(*) AS calls FROM api_usage WHERE created_at >= ? GROUP BY day, provider ORDER BY day`, since(days));
  res.json({ days, by_provider: byProvider, by_error: byError, daily });
});

// ---- 비용 정산 ----
r.get('/media/billing', (req, res) => {
  const days = Math.min(365, int(req.query.days) || 30);
  const byModel = db.all(`SELECT provider, model_id, COUNT(*) AS n, SUM(actual_krw) AS krw FROM budget_ledger WHERE transaction_type='settle' AND created_at >= ? GROUP BY provider, model_id ORDER BY krw DESC`, since(days));
  const pending = db.all(`SELECT b.*, u.email FROM budget_ledger b LEFT JOIN users u ON u.id = b.owner_id WHERE b.transaction_type='reserve' AND b.reconciliation_status='pending' ORDER BY b.id DESC LIMIT 200`);
  const fixed = db.all("SELECT * FROM budget_ledger WHERE transaction_type='fixed' ORDER BY id DESC LIMIT 100");
  const blocked = db.one("SELECT COUNT(*) AS n FROM generation_jobs WHERE job_status = 'budget_blocked' AND created_at >= ?", since(days)).n;
  res.json({ days, by_model: byModel, pending, pending_krw: pending.reduce((s, x) => s + x.reserved_krw, 0), fixed, budget_blocked: blocked });
});
/** 정산 대기 건 확정: 공급자 대시보드 확인 후 실제 과금액 입력 또는 미과금 해제 */
r.post('/media/billing/:id/reconcile', (req, res) => {
  const row = db.one("SELECT * FROM budget_ledger WHERE id = ? AND transaction_type='reserve' AND reconciliation_status='pending'", int(req.params.id));
  if (!row) throw new AppError('NOT_FOUND');
  if (req.body.charged === false) budget.release(row.id, `운영자 확인: 미과금 (${req.user.email})`);
  else budget.settle(row.id, { actualKrw: Math.max(0, Math.ceil(Number(req.body.actual_krw ?? row.reserved_krw))), status: 'reconciled', note: `운영자 정산 (${req.user.email})` });
  const t = budget.jobTotals(row.job_id);
  db.run('UPDATE generation_jobs SET actual_cost = ?, billing_status = ? WHERE id = ?', t.spent, t.pending > 0 ? 'pending' : 'settled', row.job_id);
  db.run("UPDATE generation_jobs SET job_status = 'completed' WHERE id = ? AND job_status = 'settlement_pending' AND billing_status = 'settled'", row.job_id);
  res.json({ ok: true, totals: t });
});
r.post('/media/billing/fixed', (req, res) => {
  const krw = Math.ceil(Number(req.body.krw));
  if (!(krw > 0)) throw new AppError('VALIDATION');
  db.run("INSERT INTO budget_ledger (owner_id, transaction_type, provider, actual_krw, reconciliation_status, note) VALUES (0,'fixed',?,?, 'recorded', ?)", String(req.body.provider || 'infra').slice(0, 40), krw, String(req.body.note || '월간 고정비').slice(0, 200));
  res.json({ ok: true });
});

// ---- 운영 통계 (제23장) ----
r.get('/stats', (req, res) => {
  const s30 = since(30);
  const one = (sql, ...p) => db.one(sql, ...p);
  const jobs = one(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today,
      SUM(CASE WHEN job_status IN ('completed','needs_review','settlement_pending') THEN 1 ELSE 0 END) AS ok,
      SUM(CASE WHEN job_status = 'budget_blocked' THEN 1 ELSE 0 END) AS blocked,
      SUM(actual_cost) AS cost
    FROM generation_jobs WHERE created_at >= ?`, since(1), s30);
  const assetsC = one(`SELECT
      SUM(CASE WHEN kind='ai_image' THEN 1 ELSE 0 END) AS ai_images,
      SUM(CASE WHEN kind='ai_video' THEN 1 ELSE 0 END) AS ai_videos,
      SUM(CASE WHEN kind='final_video' AND ai_generated=0 THEN 1 ELSE 0 END) AS real_finals,
      SUM(CASE WHEN kind='final_video' AND ai_generated=1 THEN 1 ELSE 0 END) AS ai_finals,
      SUM(CASE WHEN kind='final_video' AND validation_status IN ('pass','approved') THEN 1 ELSE 0 END) AS publishable_videos,
      SUM(CASE WHEN kind='final_video' THEN 1 ELSE 0 END) AS final_videos,
      SUM(size_bytes) AS bytes
    FROM media_assets WHERE created_at >= ?`, s30);
  const byModel = db.all(`SELECT a.generation_model AS model, COUNT(*) AS n, ROUND(AVG(a.cost_krw),1) AS avg_cost,
      SUM(CASE WHEN q.review_status='FAIL' THEN 1 ELSE 0 END) AS fails
    FROM media_assets a LEFT JOIN quality_reviews q ON q.asset_id = a.id WHERE a.ai_generated = 1 AND a.kind IN ('ai_image','ai_video') AND a.created_at >= ? GROUP BY a.generation_model`, s30);
  const byTemplate = db.all(`SELECT j.template_id, COUNT(*) AS n, SUM(CASE WHEN j.job_status IN ('completed','needs_review') THEN 1 ELSE 0 END) AS ok FROM generation_jobs j WHERE j.created_at >= ? GROUP BY j.template_id`, s30);
  const totalCost = one("SELECT COALESCE(SUM(actual_krw),0) AS k FROM budget_ledger WHERE transaction_type='settle' AND job_id IS NOT NULL AND created_at >= ?", s30).k;
  const retryCost = one("SELECT COALESCE(SUM(actual_krw),0) AS k FROM budget_ledger WHERE transaction_type='settle' AND note LIKE '%재%' AND created_at >= ?", s30).k;
  const pendingKrw = one("SELECT COALESCE(SUM(reserved_krw),0) AS k FROM budget_ledger WHERE transaction_type='reserve' AND reconciliation_status='pending'").k;
  const duration = one(`SELECT ROUND(AVG((julianday(completed_at) - julianday(created_at)) * 86400)) AS sec FROM generation_jobs WHERE completed_at IS NOT NULL AND created_at >= ?`, s30).sec;
  const pubs = one(`SELECT COUNT(*) AS total, SUM(CASE WHEN publication_status IN ('published','comment_failed') THEN 1 ELSE 0 END) AS ok, SUM(CASE WHEN publication_status='failed' THEN 1 ELSE 0 END) AS failed FROM publication_jobs WHERE created_at >= ?`, s30);
  const collect = one(`SELECT COUNT(*) AS runs, SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed, SUM(accepted_count) AS accepted, SUM(fetched_count) AS fetched FROM collection_runs WHERE started_at >= ?`, s30);
  res.json({
    period_days: 30,
    jobs: { ...jobs, avg_cost_per_attempt: jobs.total ? Math.round((totalCost / jobs.total) * 10) / 10 : null },
    cost_per_publishable_video: assetsC.publishable_videos ? Math.round((totalCost / assetsC.publishable_videos) * 10) / 10 : null,
    publishable_ratio: assetsC.final_videos ? Math.round((assetsC.publishable_videos / assetsC.final_videos) * 100) : null,
    assets: assetsC, by_model: byModel, by_template: byTemplate, total_cost_krw: totalCost, retry_cost_krw: retryCost, pending_krw: pendingKrw,
    avg_job_seconds: duration, publications: pubs, collection: collect,
    members: one('SELECT COUNT(*) AS n FROM users').n,
  });
});

// ---- 운영 설정 ----
r.get('/settings', (req, res) => res.json({ settings: settings.all(), templates: templates.list(false) }));
r.post('/media/settings', (req, res) => {
  const out = {};
  for (const [section, value] of Object.entries(req.body || {})) {
    if (!(section in settings.DEFAULTS)) throw new AppError('VALIDATION', { message: `알 수 없는 설정: ${section}` });
    out[section] = settings.saveSection(section, value, req.user.id);
  }
  res.json({ settings: settings.all(), saved: Object.keys(out) });
});
/** 운영자 모델 선택 목록 (가성비·고품질 표시). Gemini 는 연결된 키로 실제 사용 가능한 모델을 조회 */
const CLAUDE_WRITERS = [
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', tier: 'value', price: '입력 $0.10 · 출력 $0.50 / 100만 토큰' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', tier: 'quality', price: '입력 $2 · 출력 $10 / 100만 토큰' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', tier: null, price: '입력 $4 · 출력 $20 / 100만 토큰' },
];
r.get('/models/fal-status', (req, res) => {
  const im = require('../services/imageModel');
  res.json({ exhausted: im.falExhausted(), fallback: im.fallbackModel(), effective: im.effectiveImageModel() });
});
r.post('/models/fal-reset', (req, res) => { require('../services/imageModel').clearFalExhausted(); res.json({ ok: true }); });
r.get('/models/choices', async (req, res) => {
  const gemini = require('../providers/gemini');
  const m = settings.getSection('models');
  let g = { current: gemini.textModel(), items: [], error: null };
  try {
    const list = await gemini.listModels(req.user.id);
    const value = gemini.pickTextModel(list);
    const quality = gemini.pickQualityModel(list);
    g.items = gemini.textModelChoices(list).map((id) => ({ id, tier: id === value ? 'value' : id === quality ? 'quality' : null }));
  } catch (e) { g.error = e.message; }
  if (!g.items.some((x) => x.id === g.current)) g.items.unshift({ id: g.current, tier: null, unavailable: !!g.items.length });
  res.json({ gemini: g, claude: { current: m.claude_writer_model, items: CLAUDE_WRITERS } });
});
/** 모델 가격 확인 표시 (현재 공식 단가를 확인한 운영자만) */
r.post('/media/pricing', (req, res) => {
  const { kind, model_id, usd_per_unit_micros, verified, pricing_version } = req.body;
  const m = settings.getSection('models');
  if (!['video', 'image'].includes(kind) || !m[kind][model_id]) throw new AppError('NOT_FOUND');
  const patch = { [kind]: { [model_id]: {
    usd_per_unit_micros: Math.max(0, Math.ceil(Number(usd_per_unit_micros ?? m[kind][model_id].usd_per_unit_micros))),
    pricing_verified: !!verified,
    pricing_version: String(pricing_version || `${new Date().toISOString().slice(0, 10)} 운영자 확인 (${req.user.email})`).slice(0, 80),
  } } };
  res.json({ settings: settings.all(), models: settings.saveSection('models', patch, req.user.id) });
});
r.post('/templates', (req, res) => res.json({ template: templates.save(req.body) }));

// ---- 제작 가이드 (운영자 전용 조회·수정) ----
r.get('/guide', (_req, res) => res.json({ guide: guide.get() }));
r.put('/guide', (req, res) => {
  const content = String(req.body?.content ?? '');
  if (!content.trim()) throw new AppError('VALIDATION', { message: '가이드 내용이 비어 있습니다.' });
  if (content.length > 200000) throw new AppError('VALIDATION', { message: '가이드 내용이 너무 깁니다.' });
  res.json({ guide: guide.save(content, req.user.id) });
});

module.exports = r;
