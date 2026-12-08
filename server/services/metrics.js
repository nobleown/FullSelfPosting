'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const accounts = require('./accounts');
const { request } = require('../providers/http');
const { logError } = require('./logs');

/**
 * 성과 측정 + 학습
 * - Threads 인사이트: 내가 올린 쇼핑글·일상글의 조회·좋아요·댓글·리포스트·인용·공유 (threads_manage_insights 권한 필요)
 * - 쿠팡 리포트: 글(상품)마다 다른 subId 로 만든 파트너스 링크의 클릭·주문·수수료
 * - 요약: 글·콘셉트·계정·시간대별 성과 → 콘셉트 고르기와 예약 시간 추천에 반영
 * 게시 후 3일은 3시간마다, 30일까지는 하루 1번 갱신. 권한이 없으면 계정에 표시하고 다시 시도하지 않음(24시간).
 */
const METRICS = ['views', 'likes', 'replies', 'reposts', 'quotes', 'shares'];
const graph = () => settings.getSection('endpoints').threads_graph_base;
const iso = (ms) => new Date(ms).toISOString();

/** Threads 인사이트 응답(values 또는 total_value) → {views, likes, ...} */
function parseInsights(body) {
  const out = {};
  for (const m of body?.data || []) {
    const v = m.total_value?.value ?? m.values?.[0]?.value;
    if (METRICS.includes(m.name) && v != null) out[m.name] = Number(v) || 0;
  }
  return out;
}

async function fetchInsights(ownerId, accountId, postId) {
  const acct = accounts.resolve(ownerId, accountId);
  const url = `${graph()}/${postId}/insights?metric=${METRICS.join(',')}&access_token=${encodeURIComponent(acct.access_token)}`;
  const r = await request('threads', url, { ownerId, endpointLabel: 'threads GET /:id/insights' });
  return parseInsights(r.body);
}

function permissionMissing(e) {
  return ['PROVIDER_FORBIDDEN', 'PROVIDER_AUTH_FAILED'].includes(e.code) || /permission|\(#10\)|\(#200\)|insights/i.test(String(e.detail || e.message));
}

/** 게시된 글 중 갱신할 때가 된 것 (최근 30일, 한 번에 최대 20개) */
function dueRows(now = Date.now()) {
  const since = iso(now - 30 * 86400000);
  const rows = [
    ...db.all(`SELECT 'shop' AS kind, pj.id AS ref_id, pj.owner_id, pj.account_id, pj.platform_post_id, pj.published_at FROM publication_jobs pj
        WHERE pj.platform_post_id IS NOT NULL AND pj.published_at >= ?`, since),
    ...db.all(`SELECT 'daily' AS kind, dp.id AS ref_id, dp.owner_id, dp.account_id, dp.platform_post_id, dp.published_at FROM daily_posts dp
        WHERE dp.platform_post_id IS NOT NULL AND dp.published_at >= ?`, since),
  ];
  return rows.filter((r) => {
    const m = db.one('SELECT fetched_at, error FROM post_metrics WHERE kind = ? AND ref_id = ?', r.kind, r.ref_id);
    if (!m) return true;
    const age = now - new Date(r.published_at).getTime();
    const every = age < 3 * 86400000 ? 3 * 3600000 : 24 * 3600000;
    return now - new Date(m.fetched_at).getTime() >= (m.error ? 24 * 3600000 : every);
  }).slice(0, 20);
}

async function syncThreads(now = Date.now()) {
  let n = 0;
  for (const r of dueRows(now)) {
    if (!r.account_id) continue;
    const meta = db.one('SELECT meta FROM threads_accounts WHERE id = ?', r.account_id);
    const m = db.J(meta?.meta, {});
    if (m.insights === 'missing_permission' && m.insights_checked_at && now - new Date(m.insights_checked_at).getTime() < 24 * 3600000) continue;
    let vals = {}; let err = null;
    try { vals = await fetchInsights(r.owner_id, r.account_id, r.platform_post_id); } catch (e) {
      err = `${e.code || 'ERROR'}: ${e.message}`;
      if (permissionMissing(e)) {
        db.run('UPDATE threads_accounts SET meta = ? WHERE id = ?', db.S({ ...m, insights: 'missing_permission', insights_checked_at: iso(now) }), r.account_id);
      }
    }
    if (!err && m.insights !== 'granted') db.run('UPDATE threads_accounts SET meta = ? WHERE id = ?', db.S({ ...m, insights: 'granted', insights_checked_at: iso(now) }), r.account_id);
    db.run(`INSERT INTO post_metrics (owner_id, kind, ref_id, account_id, platform_post_id, views, likes, replies, reposts, quotes, shares, error, fetched_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(kind, ref_id) DO UPDATE SET views = COALESCE(excluded.views, views), likes = COALESCE(excluded.likes, likes), replies = COALESCE(excluded.replies, replies),
              reposts = COALESCE(excluded.reposts, reposts), quotes = COALESCE(excluded.quotes, quotes), shares = COALESCE(excluded.shares, shares), error = excluded.error, fetched_at = excluded.fetched_at`,
    r.owner_id, r.kind, r.ref_id, r.account_id, r.platform_post_id, vals.views ?? null, vals.likes ?? null, vals.replies ?? null, vals.reposts ?? null, vals.quotes ?? null, vals.shares ?? null, err, iso(now));
    n++;
  }
  return n;
}

/** 쿠팡 리포트 → subId 별 클릭·주문·수수료 합계 (최근 30일). 채널 아이디(연결 화면) 별, 예전 링크는 ta{상품ID} 별 */
const num = (...v) => { for (const x of v) { const n = Number(x); if (x != null && Number.isFinite(n)) return n; } return 0; };
async function syncCoupang(ownerId, now = Date.now()) {
  const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
  const start = ymd(now - 29 * 86400000); const end = ymd(now);
  const coupang = require('../providers/coupang');
  const agg = new Map();
  const add = (sub, k, v) => { if (!sub) return; const a = agg.get(sub) || { clicks: 0, orders: 0, gmv: 0, commission: 0 }; a[k] += v; agg.set(sub, a); };
  for (const [kind, apply] of [
    ['clicks', (x) => add(x.subId || x.subid, 'clicks', num(x.click, x.clicks, x.clickCount))],
    ['orders', (x) => { add(x.subId || x.subid, 'orders', num(x.orderCount, x.quantity, x.orders, 1)); add(x.subId || x.subid, 'gmv', num(x.gmv, x.orderPrice, x.saleAmount)); }],
    ['commission', (x) => add(x.subId || x.subid, 'commission', num(x.commission, x.commissionAmount))],
  ]) {
    for (let page = 0; page < 5; page++) {
      const rows = await coupang.report(ownerId, kind, start, end, page);
      rows.forEach(apply);
      if (rows.length < 100) break;
    }
  }
  for (const [sub, a] of agg) {
    const pid = /^ta(\d+)$/.exec(sub)?.[1];
    db.run(`INSERT INTO coupang_metrics (owner_id, sub_id, product_id, clicks, orders, gmv, commission, period, fetched_at) VALUES (?,?,?,?,?,?,?,?,?)
            ON CONFLICT(owner_id, sub_id) DO UPDATE SET clicks = excluded.clicks, orders = excluded.orders, gmv = excluded.gmv, commission = excluded.commission, period = excluded.period, fetched_at = excluded.fetched_at`,
    ownerId, sub, pid ? Number(pid) : null, Math.round(a.clicks), Math.round(a.orders), Math.round(a.gmv), Math.round(a.commission), `${start}-${end}`, iso(now));
  }
  return agg.size;
}

let lastCoupang = new Map();
let running = false;
/** 작업 루프에서 호출: Threads 인사이트(필요한 것만) + 쿠팡 리포트(회원별 6시간마다) */
async function tick(now = Date.now()) {
  if (running) return;
  running = true;
  try {
    await syncThreads(now);
    const owners = db.all("SELECT DISTINCT owner_id FROM products WHERE json_extract(affiliate, '$.sub_id') IS NOT NULL OR json_extract(affiliate, '$.shorten_url') IS NOT NULL").map((r) => r.owner_id);
    for (const o of owners) {
      if (now - (lastCoupang.get(o) || 0) < 6 * 3600000) continue;
      lastCoupang.set(o, now);
      if (!creds.resolve(o, 'coupang', { required: false })) continue;
      try { await syncCoupang(o, now); } catch (e) { logError(o, 'metrics', e, { step: 'coupang_report' }); }
    }
  } finally { running = false; }
}

// ---------------- 요약 (대시보드·학습) ----------------
const score = (m) => (m.views || 0) + (m.likes || 0) * 10 + (m.replies || 0) * 20 + (m.reposts || 0) * 25 + (m.quotes || 0) * 20 + (m.shares || 0) * 25;

function shopRows(ownerId, since) {
  return db.all(`SELECT pj.id, pj.product_id, pj.account_id, pj.published_at, pj.permalink, pj.post_text, p.title, p.attributes, p.affiliate,
        ta.username AS account_username, ta.label AS account_label,
        pm.views, pm.likes, pm.replies, pm.reposts, pm.quotes, pm.shares, pm.error AS metrics_error, pm.fetched_at,
        cm.clicks, cm.orders, cm.gmv, cm.commission,
        (SELECT COUNT(*) FROM media_assets ma WHERE ma.product_id = pj.product_id AND ma.ai_generated = 1 AND ma.include_in_post = 1 AND ma.deleted_at IS NULL) AS ai_images
      FROM publication_jobs pj JOIN products p ON p.id = pj.product_id
      LEFT JOIN threads_accounts ta ON ta.id = pj.account_id
      LEFT JOIN post_metrics pm ON pm.kind = 'shop' AND pm.ref_id = pj.id
      LEFT JOIN coupang_metrics cm ON cm.owner_id = pj.owner_id AND cm.product_id = pj.product_id
      WHERE pj.owner_id = ? AND pj.platform_post_id IS NOT NULL AND pj.published_at >= ? ORDER BY pj.published_at DESC LIMIT 200`, ownerId, since)
    .map((r) => {
      const cr = db.J(r.attributes, {}).creative || {};
      return { ...r, attributes: undefined, affiliate: undefined, post_text: String(r.post_text || '').split('\n')[0].slice(0, 60), angle_id: cr.angle_id || null, angle_label: cr.label || null,
        hour_kst: r.published_at ? (new Date(r.published_at).getUTCHours() + 9) % 24 : null, score: score(r) };
    });
}

function groupBy(rows, key, label) {
  const g = new Map();
  for (const r of rows) {
    const k = r[key];
    if (k == null) continue;
    const x = g.get(k) || { key: k, label: label(r), posts: 0, views: 0, likes: 0, replies: 0, clicks: 0, orders: 0, score: 0 };
    x.posts++; x.views += r.views || 0; x.likes += r.likes || 0; x.replies += r.replies || 0; x.clicks += r.clicks || 0; x.orders += r.orders || 0; x.score += r.score;
    g.set(k, x);
  }
  return [...g.values()].map((x) => ({ ...x, avg_views: Math.round(x.views / x.posts), avg_score: Math.round(x.score / x.posts), ctr: x.views ? Math.round((x.clicks / x.views) * 1000) / 10 : null }))
    .sort((a, b) => b.avg_score - a.avg_score);
}

/** 예약 추천 시간: 내 글 데이터가 5개 이상이면 그 기준, 아니면 수집한 인기 글의 시간대별 반응 */
function bestHours(ownerId, rows = null) {
  const mine = (rows || shopRows(ownerId, iso(Date.now() - 60 * 86400000))).filter((r) => r.views != null && r.hour_kst != null);
  if (mine.length >= 5) {
    return { source: 'mine', hours: groupBy(mine, 'hour_kst', (r) => `${r.hour_kst}시`).slice(0, 3).map((x) => x.key) };
  }
  try {
    const st = require('./collector').mediaStats(ownerId).by_hour_kst || {};
    const hours = Object.entries(st).filter(([, v]) => v.n >= 2).sort((a, b) => b[1].med_eng - a[1].med_eng).slice(0, 3).map(([h]) => Number(h));
    return { source: 'collected', hours };
  } catch { return { source: 'none', hours: [] }; }
}

function summary(ownerId, { days = 30 } = {}) {
  const since = iso(Date.now() - days * 86400000);
  const rows = shopRows(ownerId, since);
  const daily = db.all(`SELECT dp.id, dp.account_id, dp.published_at, dp.permalink, dp.topic, dp.post_text, ta.username AS account_username, ta.label AS account_label,
        pm.views, pm.likes, pm.replies, pm.reposts FROM daily_posts dp LEFT JOIN threads_accounts ta ON ta.id = dp.account_id
        LEFT JOIN post_metrics pm ON pm.kind = 'daily' AND pm.ref_id = dp.id
        WHERE dp.owner_id = ? AND dp.status = 'published' AND dp.published_at >= ? ORDER BY dp.published_at DESC LIMIT 100`, ownerId, since)
    .map((r) => ({ ...r, post_text: String(r.post_text || '').split('\n')[0].slice(0, 60) }));
  const sum = (k, list = rows) => list.reduce((a, r) => a + (r[k] || 0), 0);
  const accs = accounts.list(ownerId);
  return {
    days,
    totals: { posts: rows.length, views: sum('views'), likes: sum('likes'), replies: sum('replies'), reposts: sum('reposts'), clicks: sum('clicks'), orders: sum('orders'), commission: sum('commission'),
      daily_posts: daily.length, daily_views: sum('views', daily), daily_likes: sum('likes', daily) },
    posts: rows, daily,
    by_angle: groupBy(rows, 'angle_id', (r) => r.angle_label || r.angle_id),
    by_account: groupBy(rows, 'account_id', (r) => r.account_label || (r.account_username ? `@${r.account_username}` : `계정 #${r.account_id}`)),
    best_hours: bestHours(ownerId, rows),
    permissions: accs.map((a) => ({ id: a.id, display: a.display, insights: db.J(db.one('SELECT meta FROM threads_accounts WHERE id = ?', a.id)?.meta, {}).insights || 'unknown' })),
    coupang_tracked: !!db.one("SELECT 1 FROM products WHERE owner_id = ? AND json_extract(affiliate, '$.sub_id') IS NOT NULL LIMIT 1", ownerId),
  };
}

/** 콘셉트 고르기에 넣을 학습 힌트 (글 3개 이상 쌓인 콘셉트만) */
function angleHints(ownerId) {
  const g = groupBy(shopRows(ownerId, iso(Date.now() - 60 * 86400000)).filter((r) => r.views != null), 'angle_id', (r) => r.angle_label || r.angle_id).filter((x) => x.posts >= 2);
  if (g.length < 2) return null;
  return { best: g.slice(0, 2), worst: g.slice(-1) };
}

module.exports = { parseInsights, syncThreads, syncCoupang, tick, summary, bestHours, angleHints, score, METRICS };
