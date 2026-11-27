'use strict';
const db = require('./db');
const sec = require('./security');
const config = require('./config');
const settings = require('./settings');
const { AppError } = require('./errors');

const COOKIE = 'ta_sid';
const SESSION_DAYS = 14;

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setCookie(res, token, maxAgeSec) {
  const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (config.secureCookies) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function createSession(res, userId, req) {
  const token = sec.randomToken(32);
  const exp = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  db.run('INSERT INTO sessions (id, user_id, expires_at, ip, ua) VALUES (?,?,?,?,?)', sec.sha256(token), userId, exp, req.ip, String(req.headers['user-agent'] || '').slice(0, 200));
  db.run('UPDATE users SET last_login_at = ? WHERE id = ?', db.now(), userId);
  setCookie(res, token, SESSION_DAYS * 86400);
}

function destroySession(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) db.run('DELETE FROM sessions WHERE id = ?', sec.sha256(token));
  setCookie(res, '', 0);
}

function publicUser(u) {
  if (!u) return null;
  const defaults = settings.getSection('member_defaults').features;
  return {
    id: u.id, email: u.email, name: u.name, role: u.role, status: u.status,
    features: { ...defaults, ...db.J(u.features, {}) }, created_at: u.created_at, last_login_at: u.last_login_at,
  };
}

/** 세션 로드 (모든 요청) */
function loadUser(req, _res, next) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  req.user = null;
  if (token) {
    const s = db.one('SELECT * FROM sessions WHERE id = ?', sec.sha256(token));
    if (s && s.expires_at > db.now()) {
      const u = db.one('SELECT * FROM users WHERE id = ?', s.user_id);
      if (u && u.status === 'active') { req.user = publicUser(u); req.sessionId = s.id; }
    }
  }
  next();
}

const requireUser = (req, _res, next) => next(req.user ? undefined : new AppError('UNAUTHENTICATED'));
const requireAdmin = (req, _res, next) => next(!req.user ? new AppError('UNAUTHENTICATED') : req.user.role !== 'admin' ? new AppError('FORBIDDEN') : undefined);
const requireFeature = (f) => (req, _res, next) => next(req.user?.role === 'admin' || req.user?.features?.[f] !== false ? undefined : new AppError('FEATURE_DISABLED'));

/** CSRF 방어: 상태 변경 요청은 커스텀 헤더 필수 (SameSite=Lax 쿠키와 병행) */
function csrf(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.headers['x-requested-with'] !== 'thread-autopilot') return next(new AppError('FORBIDDEN', { message: '잘못된 요청 출처입니다.' }));
  return next();
}

// 간단한 로그인 시도 제한 (IP+이메일, 15분 10회)
const attempts = new Map();
function rateLimit(key, max = 10, windowMs = 15 * 60000) {
  const now = Date.now();
  const a = (attempts.get(key) || []).filter((t) => now - t < windowMs);
  if (a.length >= max) throw new AppError('RATE_LIMITED_LOCAL');
  a.push(now);
  attempts.set(key, a);
}
const clearRate = (key) => attempts.delete(key);

function ensureAdminFromEnv() {
  if (!config.adminEmail || !config.adminPassword) return null;
  const email = config.adminEmail.toLowerCase();
  const u = db.one('SELECT * FROM users WHERE email = ?', email);
  if (u) {
    if (u.role !== 'admin') db.run("UPDATE users SET role = 'admin' WHERE id = ?", u.id);
    return u.id;
  }
  if (!sec.checkPasswordPolicy(config.adminPassword)) {
    console.warn('[auth] ADMIN_PASSWORD 가 정책(12자 이상, 대·소문자·숫자·특수문자)을 충족하지 않아 운영자 계정을 만들지 않았습니다.');
    return null;
  }
  const r = db.run("INSERT INTO users (email, name, password_hash, role) VALUES (?, '운영자', ?, 'admin')", email, sec.hashPassword(config.adminPassword));
  console.log(`[auth] 운영자 계정 생성: ${email}`);
  return Number(r.lastInsertRowid);
}

module.exports = { COOKIE, createSession, destroySession, loadUser, requireUser, requireAdmin, requireFeature, csrf, rateLimit, clearRate, publicUser, ensureAdminFromEnv, parseCookies };
