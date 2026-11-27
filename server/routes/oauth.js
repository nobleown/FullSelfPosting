'use strict';
const express = require('express');
const db = require('../db');
const creds = require('../credentials');
const threads = require('../providers/threads');
const { logError } = require('../services/logs');

/**
 * Threads 로그인 콜백 (공개 라우트).
 * Meta 앱에는 콜백 주소를 1개만 등록할 수 있으므로, 사용자가 어느 도메인에서 시작했든
 * 고정 주소로 돌아온다. 이 주소에는 로그인 쿠키가 없을 수 있으므로 세션 대신
 * 1회용·10분 만료 state(서버 저장)로 요청자를 확인하고, 끝나면 시작한 도메인으로 되돌려 보낸다.
 */
const r = express.Router();
r.get('/connections/threads/oauth/callback', async (req, res) => {
  const row = req.query.state ? db.one('SELECT value FROM settings WHERE key = ?', `oauth_state:${req.query.state}`) : null;
  if (row) db.run('DELETE FROM settings WHERE key = ?', `oauth_state:${req.query.state}`);
  const st = row ? db.J(row.value, {}) : null;
  const back = (q) => res.redirect(`${st?.return_to || ''}/#/connections?${new URLSearchParams(q).toString()}`);
  if (!st || !st.uid || st.exp < Date.now()) return back({ threads: 'error', msg: '연결 요청이 만료되었거나 올바르지 않습니다. 다시 시도하세요.' });
  if (req.query.error) return back({ threads: 'error', msg: `Threads에서 연결을 거부했습니다: ${req.query.error_description || req.query.error}` });
  if (!req.query.code) return back({ threads: 'error', msg: '인증 코드가 없습니다. 다시 시도하세요.' });
  try {
    await threads.completeOAuth(st.uid, { code: req.query.code, redirectUri: st.redirect_uri });
    const c = creds.resolve(st.uid, 'threads');
    try { await threads.test(st.uid); creds.setStatus(c._row.id, 'connected'); } catch (e) { creds.setStatus(c._row.id, 'error', e); }
    return back({ threads: 'ok' });
  } catch (e) {
    logError(st.uid, 'connection:threads', e, { step: 'oauth' });
    return back({ threads: 'error', msg: `${e.message}${e.detail ? ` (${e.detail})` : ''}` });
  }
});
module.exports = r;
