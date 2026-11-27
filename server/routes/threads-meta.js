'use strict';
const express = require('express');
const crypto = require('node:crypto');
const db = require('../db');
const creds = require('../credentials');
const config = require('../config');
const sec = require('../security');

/**
 * Meta(Threads) 앱 제거·데이터 삭제 콜백 (공개, Meta 서버가 POST signed_request 로 호출).
 * signed_request = base64url(서명).base64url(JSON), 서명 = HMAC-SHA256(payload, 앱 시크릿)
 */
const r = express.Router();
r.use(express.urlencoded({ extended: false, limit: '64kb' }));

const b64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function parseSignedRequest(signed) {
  const app = creds.resolve(0, 'threads_app', { required: false });
  if (!app || !signed || !String(signed).includes('.')) return null;
  const [sig, payload] = String(signed).split('.', 2);
  const expected = crypto.createHmac('sha256', app.app_secret).update(payload).digest();
  const got = b64url(sig);
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return null;
  try {
    const data = JSON.parse(b64url(payload).toString('utf8'));
    if (data.algorithm && String(data.algorithm).toUpperCase() !== 'HMAC-SHA256') return null;
    return data;
  } catch { return null; }
}

/** 해당 Threads 사용자의 연결(토큰)을 삭제하고 삭제 건수를 돌려준다 */
function removeThreadsUser(threadsUserId) {
  const rows = db.all("SELECT id, owner_id FROM credentials WHERE provider = 'threads' AND json_extract(meta, '$.threads_user_id') = ?", String(threadsUserId));
  for (const row of rows) db.run('DELETE FROM credentials WHERE id = ?', row.id);
  return rows.length;
}

r.post('/uninstall', (req, res) => {
  const data = parseSignedRequest(req.body?.signed_request);
  if (!data?.user_id) return res.status(400).json({ error: 'invalid signed_request' });
  removeThreadsUser(data.user_id);
  return res.json({ success: true });
});

r.post('/delete', (req, res) => {
  const data = parseSignedRequest(req.body?.signed_request);
  if (!data?.user_id) return res.status(400).json({ error: 'invalid signed_request' });
  const removed = removeThreadsUser(data.user_id);
  const code = sec.randomToken(12);
  db.run('INSERT INTO settings (key, value) VALUES (?, ?)', `threads_deletion:${code}`, db.S({ at: new Date().toISOString(), removed }));
  return res.json({ url: `${config.threadsRedirectBase}/api/connections/threads/meta/status?code=${code}`, confirmation_code: code });
});

r.get('/status', (req, res) => {
  const row = req.query.code ? db.one('SELECT value FROM settings WHERE key = ?', `threads_deletion:${String(req.query.code)}`) : null;
  const st = row ? db.J(row.value, {}) : null;
  const msg = st ? `삭제 완료 (${new Date(st.at).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}) — Threads 연결 정보와 액세스 토큰을 삭제했습니다.` : '해당 확인 코드의 삭제 요청을 찾을 수 없습니다.';
  res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>데이터 삭제 상태</title><body style="font-family:sans-serif;max-width:560px;margin:40px auto;padding:0 16px;line-height:1.6"><h1>Threads 데이터 삭제 상태</h1><p>${msg}</p><p style="color:#666">확인 코드: ${String(req.query.code || '').replace(/[^A-Za-z0-9_-]/g, '')}</p></body>`);
});

module.exports = { router: r, parseSignedRequest, removeThreadsUser };
