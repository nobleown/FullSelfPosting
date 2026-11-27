'use strict';
const config = require('./config');
const db = require('./db');
const production = require('./services/production');
const publisher = require('./services/publisher');
const threads = require('./providers/threads');
const { logError } = require('./services/logs');

/**
 * 백그라운드 워커: 제작 작업 진행, 예약 게시 실행, Threads 토큰 자동 갱신.
 * 웹 요청과 분리되어 브라우저를 닫아도 진행된다.
 */
let timer = null;
let lastTokenCheck = 0;

async function refreshTokens() {
  if (Date.now() - lastTokenCheck < 6 * 3600000) return;
  lastTokenCheck = Date.now();
  const rows = db.all("SELECT id, owner_id, meta, updated_at FROM credentials WHERE provider = 'threads' AND status = 'connected'");
  for (const r of rows) {
    const meta = db.J(r.meta, {});
    const exp = meta.token_expires_at ? new Date(meta.token_expires_at).getTime() : null;
    // 만료 10일 이내면 갱신. 직접 붙여넣은 토큰처럼 만료 정보가 없으면
    // 저장 24시간 뒤(갱신 가능 시점) 한 번 갱신해 만료일을 확보한다.
    const unknownDue = !exp && Date.now() - new Date(meta.refreshed_at || r.updated_at).getTime() > 24 * 3600000;
    if ((exp && exp - Date.now() < 10 * 86400000) || unknownDue) {
      try { await threads.refreshToken(r.owner_id); } catch (e) { logError(r.owner_id, 'connection:threads', e, { step: 'auto_refresh' }); }
    }
  }
}

async function tickAll() {
  try { await production.tick(); } catch (e) { logError(null, 'worker', e, { part: 'production' }); }
  try { await publisher.tick(); } catch (e) { logError(null, 'worker', e, { part: 'publisher' }); }
  try { await refreshTokens(); } catch (e) { logError(null, 'worker', e, { part: 'token' }); }
}

function start() {
  if (timer) return;
  const loop = async () => {
    await tickAll();
    timer = setTimeout(loop, config.workerIntervalMs);
  };
  timer = setTimeout(loop, 1000);
}

function stop() {
  if (timer) clearTimeout(timer);
  timer = null;
}

module.exports = { start, stop, tickAll };
