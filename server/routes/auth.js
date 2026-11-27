'use strict';
const express = require('express');
const db = require('../db');
const sec = require('../security');
const auth = require('../auth');
const config = require('../config');
const { AppError } = require('../errors');

const r = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normEmail = (e) => String(e || '').trim().toLowerCase();

function maskEmail(e) {
  const [u, d] = e.split('@');
  return `${u.slice(0, 2)}${'*'.repeat(Math.max(1, u.length - 2))}@${d}`;
}

r.post('/signup', (req, res) => {
  const email = normEmail(req.body.email);
  const name = String(req.body.name || '').trim().slice(0, 40);
  const pw = req.body.password;
  if (!EMAIL_RE.test(email)) throw new AppError('VALIDATION', { message: '이메일 형식을 확인하세요.', fields: ['email'] });
  if (!name) throw new AppError('VALIDATION', { message: '이름을 입력하세요.', fields: ['name'] });
  if (!sec.checkPasswordPolicy(pw)) throw new AppError('WEAK_PASSWORD', { fields: ['password'] });
  auth.rateLimit(`signup:${req.ip}`, 10, 60 * 60000);
  if (db.one('SELECT id FROM users WHERE email = ?', email)) throw new AppError('EMAIL_TAKEN', { fields: ['email'] });
  // ADMIN_EMAIL 이 설정되어 있으면 그 이메일만 운영자로 가입, 없으면 첫 가입자가 운영자
  const adminEmail = config.adminEmail.toLowerCase();
  const isAdmin = adminEmail ? email === adminEmail : !db.one('SELECT id FROM users LIMIT 1');
  const id = Number(db.run('INSERT INTO users (email, name, password_hash, role) VALUES (?,?,?,?)', email, name, sec.hashPassword(pw), isAdmin ? 'admin' : 'member').lastInsertRowid);
  auth.createSession(res, id, req);
  res.json({ user: auth.publicUser(db.one('SELECT * FROM users WHERE id = ?', id)), first_admin: isAdmin });
});

r.post('/login', (req, res) => {
  const email = normEmail(req.body.email);
  const key = `login:${req.ip}:${email}`;
  auth.rateLimit(key);
  const u = db.one('SELECT * FROM users WHERE email = ?', email);
  if (!u || !sec.verifyPassword(String(req.body.password || ''), u.password_hash)) throw new AppError('INVALID_LOGIN');
  if (u.status !== 'active') throw new AppError('ACCOUNT_SUSPENDED');
  if (req.body.admin && u.role !== 'admin') throw new AppError('FORBIDDEN', { message: '운영자 계정이 아닙니다.' });
  auth.clearRate(key);
  auth.createSession(res, u.id, req);
  res.json({ user: auth.publicUser(u) });
});

r.post('/logout', (req, res) => {
  auth.destroySession(req, res);
  res.json({ ok: true });
});

r.get('/me', (req, res) => res.json({ user: req.user }));

/** 아이디(이메일) 찾기: 이름으로 마스킹된 이메일만 안내 */
r.post('/find-id', (req, res) => {
  auth.rateLimit(`findid:${req.ip}`, 10, 60 * 60000);
  const name = String(req.body.name || '').trim();
  if (!name) throw new AppError('VALIDATION', { message: '가입 시 입력한 이름을 입력하세요.' });
  const rows = db.all('SELECT email FROM users WHERE name = ? ORDER BY id LIMIT 5', name);
  res.json({ emails: rows.map((x) => maskEmail(x.email)) });
});

/**
 * 비밀번호 재설정 요청: 계정 존재 여부와 무관하게 동일 응답.
 * 메일 서버 미연동 환경에서는 운영자가 [운영자 관리 > 재설정 요청]에서 일회용 링크를 확인해 전달한다.
 */
r.post('/password-reset/request', (req, res) => {
  auth.rateLimit(`reset:${req.ip}`, 5, 60 * 60000);
  const email = normEmail(req.body.email);
  const u = db.one('SELECT id FROM users WHERE email = ?', email);
  if (u) {
    db.run('UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL', db.now(), u.id);
    const token = sec.randomToken(32);
    db.run('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?,?,?)', u.id, sec.sha256(token), new Date(Date.now() + 30 * 60000).toISOString());
    // 원문 토큰은 운영자 전달용으로 암호화 보관 (30분 만료·일회용)
    db.run('UPDATE password_resets SET delivered_at = NULL WHERE token_hash = ?', sec.sha256(token));
    db.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", `reset_token:${u.id}`, db.S({ enc: sec.encrypt(token), created_at: db.now() }));
  }
  res.json({ ok: true, message: '입력한 이메일로 가입된 계정이 있으면 재설정 안내가 진행됩니다. 메일을 받지 못했다면 운영자에게 재설정 링크를 요청하세요.' });
});

r.post('/password-reset/confirm', (req, res) => {
  const token = String(req.body.token || '');
  const pw = req.body.password;
  if (!sec.checkPasswordPolicy(pw)) throw new AppError('WEAK_PASSWORD');
  const row = db.one('SELECT * FROM password_resets WHERE token_hash = ?', sec.sha256(token));
  if (!row || row.used_at || row.expires_at < db.now()) throw new AppError('RESET_TOKEN_INVALID');
  db.tx(() => {
    db.run('UPDATE password_resets SET used_at = ? WHERE id = ?', db.now(), row.id);
    db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', sec.hashPassword(pw), db.now(), row.user_id);
    db.run('DELETE FROM sessions WHERE user_id = ?', row.user_id);
    db.run('DELETE FROM settings WHERE key = ?', `reset_token:${row.user_id}`);
  });
  res.json({ ok: true });
});

// ---- 내 정보 ----
r.post('/me/email', auth.requireUser, (req, res) => {
  const u = db.one('SELECT * FROM users WHERE id = ?', req.user.id);
  if (!sec.verifyPassword(String(req.body.current_password || ''), u.password_hash)) throw new AppError('INVALID_LOGIN', { message: '현재 비밀번호가 올바르지 않습니다.' });
  const email = normEmail(req.body.email);
  if (!EMAIL_RE.test(email)) throw new AppError('VALIDATION', { message: '이메일 형식을 확인하세요.' });
  if (db.one('SELECT id FROM users WHERE email = ? AND id != ?', email, u.id)) throw new AppError('EMAIL_TAKEN');
  db.run('UPDATE users SET email = ?, updated_at = ? WHERE id = ?', email, db.now(), u.id);
  res.json({ user: auth.publicUser(db.one('SELECT * FROM users WHERE id = ?', u.id)) });
});

r.post('/me/password', auth.requireUser, (req, res) => {
  const u = db.one('SELECT * FROM users WHERE id = ?', req.user.id);
  if (!sec.verifyPassword(String(req.body.current_password || ''), u.password_hash)) throw new AppError('INVALID_LOGIN', { message: '현재 비밀번호가 올바르지 않습니다.' });
  if (!sec.checkPasswordPolicy(req.body.new_password)) throw new AppError('WEAK_PASSWORD');
  db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', sec.hashPassword(req.body.new_password), db.now(), u.id);
  db.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', u.id, req.sessionId);
  res.json({ ok: true });
});

r.post('/me/name', auth.requireUser, (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 40);
  if (!name) throw new AppError('VALIDATION');
  db.run('UPDATE users SET name = ?, updated_at = ? WHERE id = ?', name, db.now(), req.user.id);
  res.json({ user: auth.publicUser(db.one('SELECT * FROM users WHERE id = ?', req.user.id)) });
});

module.exports = r;
