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
  // 인스타그램 장기 토큰(60일) 자동 갱신
  await require('./services/social').refreshDue(logError);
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
  const owners2 = db.all(`SELECT DISTINCT owner_id FROM threads_posts WHERE is_shopping = 1 AND platform IN ('threads', 'instagram') AND (item_type IS NULL OR item_type = 'service_hint'
      OR (item_type = 'product' AND (product_view IS NULL OR keywords IS NULL) AND posted_at >= ?))`, new Date(Date.now() - 90 * 86400000).toISOString());
  for (const { owner_id: o } of owners2) collector.classifyPending(o).then(() => collector.checkVisuals(o)).catch(() => {});
}

/**
 * 두 루프로 나눈다.
 *  - 발행 루프(3초): 예약 쇼핑글·일상글 발행만. 시간이 오래 걸리는 작업과 섞지 않아 예약 시각을 지킨다.
 *  - 작업 루프(5초): AI 제작, 일상글 생성, 자동 수집, 토큰 갱신, 성과 수집, 링크 상품 준비.
 */
async function publishTick() {
  require('./services/lag').mark('worker:publish');
  // 세 플랫폼(Threads·인스타그램·페이스북)과 일상글이 서로를 기다리지 않게 병렬로 실행하고, 실패는 구간별로 기록
  const parts = [
    ['publisher', () => publisher.tick()],
    ['crosspost', () => require('./services/crosspost').tick()],
    ['daily_publish', () => require('./services/daily').publishDue()],
  ];
  const results = await Promise.allSettled(parts.map(([, run]) => Promise.resolve().then(run)));
  results.forEach((r, i) => { if (r.status === 'rejected') logError(null, 'worker', r.reason, { part: parts[i][0] }); });
}

/** 오래 걸린 구간은 서버 로그에 남긴다 (제작 지연 원인 추적) */
async function timed(part, fn) {
  require('./services/lag').mark(`worker:${part}`);
  const t = Date.now();
  try { return await fn(); } finally { const ms = Date.now() - t; if (ms > 15000) console.log(`[worker] ${part} ${Math.round(ms / 1000)}s`); }
}
async function workTick() {
  try { await timed('production', () => production.tick()); } catch (e) { logError(null, 'worker', e, { part: 'production' }); }
  try { await timed('daily', () => require('./services/daily').generateDue()); } catch (e) { logError(null, 'worker', e, { part: 'daily_generate' }); }
  try { await timed('token', () => refreshTokens()); } catch (e) { logError(null, 'worker', e, { part: 'token' }); }
  try { require('./services/lag').mark('worker:collect'); scheduledCollect(); } catch (e) { logError(null, 'worker', e, { part: 'collect' }); }
  for (const extra of workTick.extras) { try { await timed(extra.name || 'extra', () => extra()); } catch (e) { logError(null, 'worker', e, { part: extra.name || 'extra' }); } }
}
workTick.extras = [];
// 성과 수집 (Threads 인사이트·쿠팡 리포트)
if (process.env.NODE_ENV !== 'test') workTick.extras.push(function metricsTick() { return require('./services/metrics').tick(); });
// 링크로 만든 상품 준비: 원본 소재 → 상품 식별 → 쿠팡 후보 비교 (상품마다 한 단계씩)
if (process.env.NODE_ENV !== 'test') workTick.extras.push(function linkPrepTick() { return require('./services/linkprep').tick(); });
// 예전에 저장한 영상을 무음 영상으로 조금씩 바꿈 (1분에 최대 3개)
if (process.env.NODE_ENV !== 'test') workTick.extras.push(function silentVideoTick() { return require('./services/assets').backfillSilent(); });
// 인포크 등록할 것: 제품 특징을 담은 목록 제목 짓기 (예약한 인스타그램 게시마다 한 번)
if (process.env.NODE_ENV !== 'test') workTick.extras.push(function inpockTitleTick() { return require('./services/crosspost').fillTitles(); });
// 공통 영상 타이틀: 게시 몇 시간 전에 타이틀을 영상 내내 넣은 사본을 미리 만들어 둠 (한 번에 하나 · 세 플랫폼이 같이 씀)
if (process.env.NODE_ENV !== 'test') workTick.extras.push(function videoTitleTick() { return require('./services/crosspost').prepareTitles(); });
// 상품 발굴: 주기마다 백그라운드로 한 바퀴 (기다리지 않음)
if (process.env.NODE_ENV !== 'test') workTick.extras.push(function discoveryTick() { return require('./services/discovery').tick(); });

async function tickAll() {
  await workTick();
  await publishTick();
}

let pubTimer = null;
function start() {
  if (timer) return;
  // 서버가 다시 시작되면 이전 프로세스가 잡아 둔 작업 잠금은 의미가 없다 (인스턴스 1개) → 바로 이어서 진행
  try { db.run('UPDATE generation_jobs SET lock_until = NULL WHERE lock_until IS NOT NULL'); } catch { /* 무시 */ }
  // 인스타그램 예전 고정 문구(📌·‼️)로 만든 예약·초안을 지금 문구로 (한 번 바꾸면 다음부터는 바꿀 게 없음)
  try { const n = require('./services/igcaption').upgradeStoredBlocks(); if (n) console.log(`[instagram] 예전 고정 문구를 새 문구로 바꿈: ${n}건`); } catch (e) { logError(null, 'worker', e, { part: 'ig_blocks' }); }
  const loop = async () => { await workTick(); timer = setTimeout(loop, config.workerIntervalMs); };
  const pubLoop = async () => { await publishTick(); pubTimer = setTimeout(pubLoop, Math.min(3000, config.workerIntervalMs)); };
  timer = setTimeout(loop, 1000);
  pubTimer = setTimeout(pubLoop, 1500);
}

function stop() {
  if (timer) clearTimeout(timer);
  if (pubTimer) clearTimeout(pubTimer);
  timer = null;
  pubTimer = null;
}

module.exports = { start, stop, tickAll, workTick, publishTick };
