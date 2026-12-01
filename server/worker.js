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
  // 다중 Threads 계정 토큰 자동 갱신
  await require('./services/accounts').refreshDue(logError);
  // 예전 단일 연결: 계정 관리로 옮겨진 회원은 건너뜀 (같은 토큰을 두 번 갱신하지 않도록)
  const rows = db.all("SELECT id, owner_id, meta, updated_at FROM credentials c WHERE provider = 'threads' AND status = 'connected' AND NOT EXISTS (SELECT 1 FROM threads_accounts t WHERE t.owner_id = c.owner_id)");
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

let lastCollectCheck = 0;
/** TikHub를 연결한 회원의 인기 게시물을 주기적으로 자동 수집 (10분마다 확인) */
function scheduledCollect() {
  if (lastCollectCheck && Date.now() - lastCollectCheck < 10 * 60000) return;
  lastCollectCheck = Date.now();
  const collector = require('./services/collector');
  const owners = db.all("SELECT DISTINCT owner_id FROM credentials WHERE provider = 'tikhub' AND owner_id > 0").map((r) => r.owner_id);
  if (db.one("SELECT id FROM credentials WHERE provider = 'tikhub' AND owner_id = 0")) {
    for (const u of db.all("SELECT id FROM users WHERE role = 'admin'")) if (!owners.includes(u.id)) owners.push(u.id);
  }
  for (const o of owners) collector.maybeScheduledCollect(o);
  // 아직 상품 분류가 안 된 수집 글을 백그라운드로 분류 (Gemini 연결 시)
  // 이어서 상품 글 사진에 실물이 보이는지 확인 (상자만 보이는 글은 추천 제외)
  const owners2 = db.all(`SELECT DISTINCT owner_id FROM threads_posts WHERE is_shopping = 1 AND (item_type IS NULL OR item_type = 'service_hint'
      OR (item_type = 'product' AND (product_view IS NULL OR keywords IS NULL) AND posted_at >= ?))`, new Date(Date.now() - 90 * 86400000).toISOString());
  for (const { owner_id: o } of owners2) collector.classifyPending(o).then(() => collector.checkVisuals(o)).catch(() => {});
}

async function tickAll() {
  try { await production.tick(); } catch (e) { logError(null, 'worker', e, { part: 'production' }); }
  try { await publisher.tick(); } catch (e) { logError(null, 'worker', e, { part: 'publisher' }); }
  try { await require('./services/daily').tick(); } catch (e) { logError(null, 'worker', e, { part: 'daily' }); }
  try { await refreshTokens(); } catch (e) { logError(null, 'worker', e, { part: 'token' }); }
  try { scheduledCollect(); } catch (e) { logError(null, 'worker', e, { part: 'collect' }); }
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
