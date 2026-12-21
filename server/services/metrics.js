'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const accounts = require('./accounts');
const { request } = require('../providers/http');
const { logError } = require('./logs');
const channelLinks = require('./channel-links');

/**
 * 성과 측정 + 학습
 * - Threads 인사이트: 내가 올린 쇼핑글·일상글의 조회·좋아요·댓글·리포스트·인용·공유 (threads_manage_insights 권한 필요)
 * - 쿠팡 리포트: 날짜·채널 아이디·상품별 클릭·주문·수수료 → 글이 올라간 날부터 그 상품의 다음 글 전까지 그 글에 센다
 * - 요약: 글·콘셉트·계정·시간대별 성과 → 콘셉트 고르기와 예약 시간 추천에 반영
 * 게시 후 3일은 3시간마다, 30일까지는 하루 1번 갱신.
 * 권한은 계정 단위(/me/threads_insights)로 확인한다. 글 하나의 오류(지운 글 등 "…missing permissions…" 문구가 섞인 #100)는
 * 그 글에만 기록하고 계정을 "권한 없음"으로 만들지 않는다. 토큰을 바꾸면 바로, 아니면 하루 1번 다시 확인.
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

const TRANSIENT = ['PROVIDER_TIMEOUT', 'PROVIDER_NETWORK', 'PROVIDER_UNAVAILABLE', 'PROVIDER_RATE_LIMITED'];
const ACCESS_LABEL = { granted: '있음', missing_permission: '없음(threads_manage_insights 권한 없음)', token_error: '토큰 오류(만료·잘못된 토큰)', check_failed: '확인 실패' };
const DAY = 24 * 3600000;

/** 계정 권한을 다시 확인할 때인지: 계정 단위로 확인한 적 없음 · 확인 뒤 토큰을 바꿈 · 하루 지남 */
function needsCheck(m, now = Date.now()) {
  if (m.insights_via !== 'account' || !m.insights_checked_at) return true;
  const checked = new Date(m.insights_checked_at).getTime();
  if (m.token_set_at && new Date(m.token_set_at).getTime() > checked) return true;
  return now - checked >= DAY;
}

/**
 * 계정 단위 인사이트 권한 확인 (threads_manage_insights 가 있어야 /me/threads_insights 가 됨).
 * 일시 오류는 상태를 바꾸지 않음. 권한이 새로 생기면 실패했던 글을 바로 다시 가져오게 함.
 */
async function checkAccess(ownerId, accountId, now = Date.now()) {
  const row = db.one('SELECT username, meta FROM threads_accounts WHERE id = ?', accountId);
  if (!row) return 'unknown';
  const m = db.J(row.meta, {});
  let insights; let error = null;
  try {
    const acct = accounts.resolve(ownerId, accountId);
    await request('threads', `${graph()}/me/threads_insights?metric=views&access_token=${encodeURIComponent(acct.access_token)}`, { ownerId, endpointLabel: 'threads GET /me/threads_insights' });
    insights = 'granted';
  } catch (e) {
    if (TRANSIENT.includes(e.code)) return m.insights || 'unknown';
    error = String(e.detail || e.message || e.code || '').slice(0, 300);
    insights = e.code === 'PROVIDER_AUTH_FAILED' ? 'token_error' : e.code === 'PROVIDER_FORBIDDEN' ? 'missing_permission' : 'check_failed';
  }
  db.run('UPDATE threads_accounts SET meta = ? WHERE id = ?', db.S({ ...m, insights, insights_error: error, insights_checked_at: iso(now), insights_via: 'account' }), accountId);
  if (insights !== m.insights || error !== (m.insights_error || null)) {
    console.log(`[metrics] @${row.username || accountId} 조회수·반응 권한: ${ACCESS_LABEL[insights]}${error ? ` · Meta 응답: ${error}` : ''}${m.insights && m.insights !== insights ? ` (이전: ${m.insights})` : ''}`);
  }
  if (insights === 'granted' && m.insights !== 'granted') db.run('UPDATE post_metrics SET fetched_at = ? WHERE account_id = ? AND error IS NOT NULL', iso(0), accountId);
  return insights;
}

/** 연결된 계정 중 확인할 때가 된 것만 확인 (force: 지금 새로 가져오기 → 그 회원 계정은 모두) */
async function refreshAccess({ ownerId = null, force = false, now = Date.now() } = {}) {
  const rows = db.all(`SELECT id, owner_id, meta FROM threads_accounts WHERE status = 'connected'${ownerId ? ' AND owner_id = ?' : ''}`, ...(ownerId ? [ownerId] : []));
  const out = {};
  for (const r of rows) {
    if (!force && !needsCheck(db.J(r.meta, {}), now)) continue;
    out[r.id] = await checkAccess(r.owner_id, r.id, now);
  }
  return out;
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
  const state = new Map(); // 이번 회차의 계정별 권한
  const rechecked = new Set();
  for (const r of dueRows(now)) {
    if (!r.account_id) continue;
    if (!state.has(r.account_id)) {
      const m = db.J(db.one('SELECT meta FROM threads_accounts WHERE id = ?', r.account_id)?.meta, {});
      state.set(r.account_id, needsCheck(m, now) ? await checkAccess(r.owner_id, r.account_id, now) : m.insights);
    }
    if (['missing_permission', 'token_error'].includes(state.get(r.account_id))) continue;
    let vals = {}; let err = null;
    try { vals = await fetchInsights(r.owner_id, r.account_id, r.platform_post_id); } catch (e) {
      err = `${e.code || 'ERROR'}: ${e.message}${e.detail ? ` (${String(e.detail).slice(0, 200)})` : ''}`;
      // 진짜 권한·토큰 오류(#10·#200~·190)일 때만 계정을 다시 확인 (지운 글의 #100 은 그 글만 오류)
      if (['PROVIDER_FORBIDDEN', 'PROVIDER_AUTH_FAILED'].includes(e.code) && !rechecked.has(r.account_id)) {
        rechecked.add(r.account_id);
        state.set(r.account_id, await checkAccess(r.owner_id, r.account_id, now));
      }
    }
    if (!err && state.get(r.account_id) !== 'granted') {
      const m = db.J(db.one('SELECT meta FROM threads_accounts WHERE id = ?', r.account_id)?.meta, {});
      db.run('UPDATE threads_accounts SET meta = ? WHERE id = ?', db.S({ ...m, insights: 'granted', insights_error: null }), r.account_id);
      state.set(r.account_id, 'granted');
    }
    db.run(`INSERT INTO post_metrics (owner_id, kind, ref_id, account_id, platform_post_id, views, likes, replies, reposts, quotes, shares, error, fetched_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(kind, ref_id) DO UPDATE SET views = COALESCE(excluded.views, views), likes = COALESCE(excluded.likes, likes), replies = COALESCE(excluded.replies, replies),
              reposts = COALESCE(excluded.reposts, reposts), quotes = COALESCE(excluded.quotes, quotes), shares = COALESCE(excluded.shares, shares), error = excluded.error, fetched_at = excluded.fetched_at`,
    r.owner_id, r.kind, r.ref_id, r.account_id, r.platform_post_id, vals.views ?? null, vals.likes ?? null, vals.replies ?? null, vals.reposts ?? null, vals.quotes ?? null, vals.shares ?? null, err, iso(now));
    n++;
  }
  return n;
}

/** 쿠팡 리포트 → subId 별 클릭·구매·합산금액·수익 합계 (최근 90일) + 날짜·subId·상품별 행(글별 클릭용).
 * 클릭 리포트에는 상품 번호가 ctag 로, 주문 리포트에는 productId 로 들어 있다 (글 단위 정보는 없다) */
const num = (...v) => { for (const x of v) { const n = Number(x); if (x != null && Number.isFinite(n)) return n; } return 0; };
const kstYmd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
const subOf = (x) => String(x.subId ?? x.subid ?? '').trim();
const keyOf = (v) => String(v ?? '').trim();
const MAX_PAGES = 20;
async function syncCoupang(ownerId, now = Date.now()) {
  const start = kstYmd(now - 89 * 86400000); const end = kstYmd(now); // 성과 90일 보기까지 쿠팡 사이트 값과 맞도록 90일치 받는다
  const coupang = require('../providers/coupang');
  const agg = new Map();
  const add = (sub, k, v) => { if (!sub) return; const a = agg.get(sub) || { clicks: 0, orders: 0, gmv: 0, commission: 0 }; a[k] += v; agg.set(sub, a); };
  const day = new Map();
  const addDay = (x, key, vals) => {
    const date = String(x.date ?? x.orderDate ?? '').replace(/\D/g, '').slice(0, 8);
    if (date.length !== 8) return;
    const sub = subOf(x); const k = keyOf(key); const id = `${sub}\t${k}\t${date}`;
    const a = day.get(id) || { sub, key: k, date, clicks: 0, orders: 0, purchases: 0, gmv: 0, commission: 0 };
    for (const [f, v] of Object.entries(vals)) a[f] += v;
    day.set(id, a);
  };
  let clickRows = 0; let complete = true;
  // 주문 단위 구분: 리포트 행에 주문번호류 필드가 있으면 같은 주문의 복수 상품 행을 1건으로 센다.
  // 그런 필드가 없으면 행 1개 = 구매 1건으로 추정한다(수량 orders 와 별개). 같은 날 같은 채널의
  // 별도 구매 행은 각각 세므로 날짜+채널로 묶지 않는다.
  const orderKeyOf = (x) => { const v = x.orderId ?? x.orderNo ?? x.orderNumber ?? x.order_id ?? x.purchaseId ?? x.transactionId; return v == null || v === '' ? null : String(v); };
  const seenOrder = new Set(); const seenCancel = new Set();
  const purchaseDelta = (x, seen, delta) => {
    const k = orderKeyOf(x); if (!k) return delta;
    const id = `${subOf(x)}\t${k}`; if (seen.has(id)) return 0; seen.add(id); return delta;
  };
  for (const [kind, apply] of [
    ['clicks', (x) => { clickRows++; const c = num(x.click, x.clicks, x.clickCount); add(subOf(x), 'clicks', c); addDay(x, x.ctag, { clicks: c }); }],
    ['orders', (x) => {
      const o = num(x.orderCount, x.quantity, x.orders, 1); const g = num(x.gmv, x.orderPrice, x.saleAmount);
      add(subOf(x), 'orders', o); add(subOf(x), 'gmv', g);
      addDay(x, x.productId ?? x.ctag, { orders: o, purchases: purchaseDelta(x, seenOrder, 1), gmv: g, commission: num(x.commission, x.commissionAmount) });
    }],
    // 취소·반품은 orders/commission 리포트에 그대로 포함돼 있어 cancels 리포트로 빼야 쿠팡 사이트 수치와 맞는다
    ['cancels', (x) => {
      // cancels 행 수치는 이미 음수로 온다. 부호와 무관하게 빼기 위해 절대값으로 맞춘다
      const o = Math.abs(num(x.orderCount, x.quantity, x.orders, 1)); const g = Math.abs(num(x.gmv, x.orderPrice, x.saleAmount));
      const c = Math.abs(num(x.commission, x.commissionAmount));
      add(subOf(x), 'orders', -o); add(subOf(x), 'gmv', -g); add(subOf(x), 'commission', -c);
      addDay(x, x.productId ?? x.ctag, { orders: -o, purchases: purchaseDelta(x, seenCancel, -1), gmv: -g, commission: -c });
    }],
    ['commission', (x) => add(subOf(x), 'commission', num(x.commission, x.commissionAmount))],
  ]) {
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await coupang.report(ownerId, kind, start, end, page);
      rows.forEach(apply);
      if (rows.length < 100) break;
      if (page === MAX_PAGES - 1 && kind !== 'commission') complete = false;
    }
  }
  const at = iso(now);
  for (const [sub, a] of agg) {
    const pid = /^ta(\d+)$/.exec(sub)?.[1];
    db.run(`INSERT INTO coupang_metrics (owner_id, sub_id, product_id, clicks, orders, gmv, commission, period, fetched_at) VALUES (?,?,?,?,?,?,?,?,?)
            ON CONFLICT(owner_id, sub_id) DO UPDATE SET clicks = excluded.clicks, orders = excluded.orders, gmv = excluded.gmv, commission = excluded.commission, period = excluded.period, fetched_at = excluded.fetched_at`,
    ownerId, sub, pid ? Number(pid) : null, Math.round(a.clicks), Math.round(a.orders), Math.round(a.gmv), Math.round(a.commission), `${start}-${end}`, at);
  }
  // 날짜별 행: 다 받았으면 이 기간을 통째로 바꾸고(쿠팡이 무효 클릭을 빼는 경우), 덜 받았으면 받은 것만 덮어쓴다. 기간 밖 예전 행은 남겨 둔다
  if (complete) db.run('DELETE FROM coupang_daily WHERE owner_id = ? AND date >= ? AND date <= ?', ownerId, start, end);
  for (const a of day.values()) {
    db.run(`INSERT INTO coupang_daily (owner_id, sub_id, product_key, date, clicks, orders, purchases, gmv, commission, fetched_at) VALUES (?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(owner_id, sub_id, product_key, date) DO UPDATE SET clicks = excluded.clicks, orders = excluded.orders, purchases = excluded.purchases, gmv = excluded.gmv, commission = excluded.commission, fetched_at = excluded.fetched_at`,
    ownerId, a.sub, a.key, a.date, Math.round(a.clicks), Math.round(a.orders), Math.round(a.purchases), Math.round(a.gmv), Math.round(a.commission), at);
  }
  const keys = new Set([...day.values()].filter((a) => /^\d+$/.test(a.key)).map((a) => a.key));
  db.run(`INSERT INTO coupang_sync (owner_id, period, click_rows, product_keys, fetched_at) VALUES (?,?,?,?,?)
          ON CONFLICT(owner_id) DO UPDATE SET period = excluded.period, click_rows = excluded.click_rows, product_keys = excluded.product_keys, fetched_at = excluded.fetched_at`,
  ownerId, `${start}-${end}`, clickRows, keys.size, at);
  const mine = new Set(postLinks(ownerId).map((p) => p.cpid).filter(Boolean));
  console.log(`[metrics] 쿠팡 리포트 #${ownerId} ${start}~${end}: 클릭 ${clickRows}행 · 상품별 ${keys.size}종 · 내 글 상품과 맞음 ${[...keys].filter((k) => mine.has(k)).length}종${complete ? '' : ' · 일부만 받음'}`);
  return agg.size;
}

/** 게시한 쇼핑글마다 붙은 쿠팡 링크의 상품 번호·채널 아이디 (최근 1000개) */
function postLinks(ownerId) {
  return db.all(`SELECT pj.id, pj.product_id, pj.published_at, json_extract(p.affiliate, '$.coupang_product_id') AS cpid, json_extract(p.affiliate, '$.sub_id') AS sub,
        json_extract(p.affiliate, '$.original_url') AS url, (SELECT c.coupang_product_id FROM coupang_candidates c WHERE c.id = p.matched_candidate_id) AS cand
      FROM publication_jobs pj JOIN products p ON p.id = pj.product_id
      WHERE pj.owner_id = ? AND pj.platform_post_id IS NOT NULL AND pj.published_at IS NOT NULL ORDER BY pj.published_at DESC LIMIT 1000`, ownerId)
    .map((r) => ({ id: r.id, product_id: r.product_id, published_at: r.published_at, sub: String(r.sub || '').trim(),
      cpid: keyOf(r.cpid) || /\/vp\/products\/(\d+)/.exec(String(r.url || ''))?.[1] || keyOf(r.cand) || null }));
}

/**
 * 글별 쿠팡 클릭·주문. 쿠팡 리포트는 글이 아니라 "날짜 × 채널 아이디 × 상품"으로만 알려주므로,
 * 같은 상품·같은 채널 아이디 링크의 클릭을 글이 올라간 날(KST)부터 그 상품의 다음 글이 올라가기 전날까지 그 글에 센다.
 * 같은 날 같은 상품 글이 여러 개면 나눌 수 없어 합계를 함께 보여준다(shared = 글 수). 리포트를 받은 적 없으면 모름(null).
 */
function coupangByPost(ownerId) {
  const out = new Map();
  if (!db.one('SELECT 1 FROM coupang_sync WHERE owner_id = ?', ownerId)) return out;
  const links = postLinks(ownerId);
  const groups = new Map();
  for (const p of links) {
    if (!p.cpid) continue;
    const k = `${p.sub}\t${p.cpid}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ ...p, day: kstYmd(new Date(p.published_at).getTime()) });
  }
  for (const [k, list] of groups) {
    const [sub, key] = k.split('\t');
    const rows = db.all('SELECT date, clicks, orders, gmv, commission FROM coupang_daily WHERE owner_id = ? AND sub_id = ? AND product_key = ?', ownerId, sub, key);
    const dates = [...new Set(list.map((p) => p.day))].sort();
    dates.forEach((d, i) => {
      const next = dates[i + 1] || '99999999';
      const s = { clicks: 0, orders: 0, gmv: 0, commission: 0 };
      for (const r of rows) if (r.date >= d && r.date < next) for (const f of Object.keys(s)) s[f] += r[f] || 0;
      const same = list.filter((p) => p.day === d);
      for (const p of same) out.set(p.id, { ...s, shared: same.length, window: `${k}\t${d}`, channels: [] });
    });
  }
  // 글별 채널 breakdown: 같은 상품·같은 기간의 쿠팡 리포트를 채널 아이디(sub_id)별로 나누어 붙인다 (스레드·인스타·페북·기존)
  const byProduct = new Map();
  for (const p of links) {
    if (!p.cpid) continue;
    if (!byProduct.has(p.cpid)) byProduct.set(p.cpid, []);
    byProduct.get(p.cpid).push({ ...p, day: kstYmd(new Date(p.published_at).getTime()) });
  }
  for (const [cpid, list] of byProduct) {
    const rows = db.all('SELECT date, sub_id, clicks, orders, gmv, commission FROM coupang_daily WHERE owner_id = ? AND product_key = ?', ownerId, cpid);
    const dates = [...new Set(list.map((p) => p.day))].sort();
    dates.forEach((d, i) => {
      const next = dates[i + 1] || '99999999';
      const acc = new Map();
      for (const r of rows) {
        if (r.date < d || r.date >= next) continue;
        const sub = String(r.sub_id || '').trim();
        const a = acc.get(sub) || { clicks: 0, orders: 0, gmv: 0, commission: 0 };
        for (const f of ['clicks', 'orders', 'gmv', 'commission']) a[f] += r[f] || 0;
        acc.set(sub, a);
      }
      const chans = [...acc.entries()].filter(([, a]) => a.clicks || a.orders || a.gmv || a.commission).map(([sub, a]) => {
        const info = channelLinks.subInfo(sub);
        return { sub_id: sub, platform: info.platform, label: info.label, ...a };
      }).sort((a, b) => b.clicks - a.clicks);
      for (const p of list) if (p.day === d && out.has(p.id)) out.set(p.id, { ...out.get(p.id), channels: chans });
    });
  }
  return out;
}

// ── 채널별 성과 집계 (2026-12-19) ──
/** 플랫폼별 채널 아이디(보이어스레드·인스타·페북)와 기존 headbuyer 를 항상 같은 순서로 돌려준다 */
const CHANNEL_DEFS = [
  { key: 'threads', platform: 'threads', label: '스레드', sub_id: channelLinks.DEFAULT_SUB_IDS.threads },
  { key: 'instagram', platform: 'instagram', label: '인스타그램', sub_id: channelLinks.DEFAULT_SUB_IDS.instagram },
  { key: 'facebook', platform: 'facebook', label: '페이스북', sub_id: channelLinks.DEFAULT_SUB_IDS.facebook },
  { key: 'legacy', platform: 'legacy', label: '기존 (headbuyer)', sub_id: 'headbuyer' },
];
const fmtYmd = (ymd) => `${String(ymd).slice(0, 4)}-${String(ymd).slice(4, 6)}-${String(ymd).slice(6, 8)}`;
const zero = () => ({ clicks: 0, orders: 0, purchases: 0, gmv: 0, commission: 0 });
function channelRow(def, r) {
  return { ...def, clicks: Number(r?.clicks || 0), orders: Number(r?.orders || 0), purchases: Number(r?.purchases || 0), gmv: Number(r?.gmv || 0), commission: Number(r?.commission || 0) };
}
/** rows: [{ sub_id, clicks, orders, gmv, commission }] → 정해진 순서(스레드·인스타·페북·기존) + 모르는 sub_id(기타) */
function channelTable(rows) {
  const bySub = new Map((rows || []).map((r) => [String(r.sub_id || '').trim(), r]));
  const out = CHANNEL_DEFS.map((d) => channelRow(d, bySub.get(d.sub_id)));
  for (const [sub, r] of bySub) {
    if (CHANNEL_DEFS.some((d) => d.sub_id === sub)) continue;
    const info = channelLinks.subInfo(sub);
    out.push(channelRow({ key: info.platform === 'other' ? `other:${sub}` : info.platform, platform: info.platform, label: info.label, sub_id: sub }, r));
  }
  return out;
}
const totalChannels = (list) => list.reduce((a, x) => { a.clicks += x.clicks; a.orders += x.orders; a.purchases += x.purchases || 0; a.gmv += x.gmv; a.commission += x.commission; return a; }, zero());
/** 기간(날짜 yyyymmdd) 채널별 합계 */
function channelSummary(ownerId, startYmd, endYmd) {
  // 구매건수: 동기화 때 저장한 행 단위 purchases 합계(주문번호가 있으면 주문 단위, 없으면 행 단위 추정).
  // 날짜+채널로 묶으면 같은 날 같은 채널의 별도 구매 2건이 1건이 되므로 묶지 않는다.
  // purchases 가 없는 옛 행(마이그레이션 전)은 주문 있는 상품·날짜 행을 1건으로 추정한다.
  const rows = db.all(`SELECT sub_id, COALESCE(SUM(clicks),0) AS clicks, COALESCE(SUM(orders),0) AS orders,
      COALESCE(SUM(CASE WHEN purchases > 0 THEN purchases WHEN orders > 0 THEN 1 ELSE 0 END),0) AS purchases,
      COALESCE(SUM(gmv),0) AS gmv, COALESCE(SUM(commission),0) AS commission
    FROM coupang_daily WHERE owner_id = ? AND date >= ? AND date <= ?
    GROUP BY sub_id`, ownerId, startYmd, endYmd);
  return channelTable(rows);
}
/** 최근 며칠 날짜별 채널 클릭·주문 추이 (오래된 날 → 오늘) */
function channelDaily(ownerId, nowMs, days = 7) {
  const start = kstYmd(nowMs - (days - 1) * 86400000); const end = kstYmd(nowMs);
  const rows = db.all(`SELECT date, sub_id, COALESCE(SUM(clicks),0) AS clicks, COALESCE(SUM(orders),0) AS orders,
      COALESCE(SUM(CASE WHEN purchases > 0 THEN purchases WHEN orders > 0 THEN 1 ELSE 0 END),0) AS purchases,
      COALESCE(SUM(gmv),0) AS gmv, COALESCE(SUM(commission),0) AS commission
    FROM coupang_daily WHERE owner_id = ? AND date >= ? AND date <= ? GROUP BY date, sub_id`, ownerId, start, end);
  const byDate = new Map();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  }
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const ymd = kstYmd(nowMs - i * 86400000);
    const by_channel = channelTable(byDate.get(ymd) || []);
    out.push({ ymd, date: fmtYmd(ymd), by_channel, totals: totalChannels(by_channel) });
  }
  return out;
}

/** 쿠팡 리포트 상태: 마지막으로 받은 때 + 이 기간 내 글 링크(같은 채널 아이디) 전체 클릭 */
function coupangStatus(ownerId, since) {
  const s = db.one('SELECT period, click_rows, product_keys, fetched_at FROM coupang_sync WHERE owner_id = ?', ownerId);
  if (!s) return { synced: false, has_key: !!creds.resolve(ownerId, 'coupang', { required: false }) };
  const subs = [...new Set(postLinks(ownerId).map((p) => p.sub))];
  const ph = subs.map(() => '?').join(',');
  const channel = subs.length ? db.one(`SELECT COALESCE(SUM(clicks), 0) AS c FROM coupang_daily WHERE owner_id = ? AND date >= ? AND sub_id IN (${ph})`, ownerId, kstYmd(new Date(since).getTime()), ...subs).c : 0;
  return { synced: true, fetched_at: s.fetched_at, period: s.period, channel_clicks: channel };
}

let lastCoupang = new Map();
let running = false;
/** 작업 루프에서 호출: Threads 인사이트(필요한 것만) + 쿠팡 리포트(회원별 6시간마다) */
async function tick(now = Date.now()) {
  if (running) return;
  running = true;
  try {
    await refreshAccess({ now }); // 토큰을 바꿨거나 하루 지난 계정 (올릴 글이 없어도)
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
  const cp = coupangByPost(ownerId);
  return db.all(`SELECT pj.id, pj.product_id, pj.account_id, pj.published_at, pj.permalink, pj.post_text, p.title, p.attributes, p.affiliate,
        ta.username AS account_username, ta.label AS account_label,
        pm.views, pm.likes, pm.replies, pm.reposts, pm.quotes, pm.shares, pm.error AS metrics_error, pm.fetched_at,
        (SELECT COUNT(*) FROM media_assets ma WHERE ma.product_id = pj.product_id AND ma.ai_generated = 1 AND ma.include_in_post = 1 AND ma.deleted_at IS NULL) AS ai_images
      FROM publication_jobs pj JOIN products p ON p.id = pj.product_id
      LEFT JOIN threads_accounts ta ON ta.id = pj.account_id
      LEFT JOIN post_metrics pm ON pm.kind = 'shop' AND pm.ref_id = pj.id
      WHERE pj.owner_id = ? AND pj.platform_post_id IS NOT NULL AND pj.published_at >= ? ORDER BY pj.published_at DESC LIMIT 200`, ownerId, since)
    .map((r) => {
      const cr = db.J(r.attributes, {}).creative || {};
      const c = cp.get(r.id);
      const x = { ...r, clicks: c ? c.clicks : null, orders: c ? c.orders : null, gmv: c ? c.gmv : null, commission: c ? c.commission : null, coupang_shared: c && c.shared > 1 ? c.shared : null, channel_stats: c && c.channels ? c.channels : null };
      return { ...x, attributes: undefined, affiliate: undefined, post_text: String(r.post_text || '').split('\n')[0].slice(0, 60), angle_id: cr.angle_id || null, angle_label: cr.label || null,
        hour_kst: r.published_at ? (new Date(r.published_at).getUTCHours() + 9) % 24 : null, score: score(x), coupang_window: c ? c.window : null };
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

/** 발행 화면의 예약 추천 시각 (2026-12-13 사용자 지정, KST). 반응이 좋은 시간(아래 bestHours)과 별개로 항상 이 시각을 보여 준다 */
const RECOMMENDED_TIMES = ['07:30', '10:00', '12:30', '18:30', '21:30'];

/**
 * 반응이 좋은 시간(성과 화면·예약 화면): 내 글 데이터가 5개 이상이면 그 기준, 아니면 수집한 인기 글의 시간대별 반응.
 * 부를 때마다 그때까지 쌓인 지표(metrics.tick 이 계속 가져옴)로 새로 계산해서 데이터가 늘면 순위도 바로 바뀐다. sample = 계산에 쓴 글 수.
 */
function bestHours(ownerId, rows = null) {
  const mine = (rows || shopRows(ownerId, iso(Date.now() - 60 * 86400000))).filter((r) => r.views != null && r.hour_kst != null);
  if (mine.length >= 5) {
    return { source: 'mine', sample: mine.length, hours: groupBy(mine, 'hour_kst', (r) => `${r.hour_kst}시`).slice(0, 3).map((x) => x.key) };
  }
  try {
    const st = require('./collector').mediaStats(ownerId).by_hour_kst || {};
    const hours = Object.entries(st).filter(([, v]) => v.n >= 2).sort((a, b) => b[1].med_eng - a[1].med_eng).slice(0, 3).map(([h]) => Number(h));
    return { source: 'collected', sample: Object.values(st).reduce((a, v) => a + (v.n || 0), 0), hours };
  } catch { return { source: 'none', sample: 0, hours: [] }; }
}

/** 쿠팡파트너스 사이트에서 확인한 정확한 구매건수 보정값 (기간별). 리포트 API에 주문번호가 없어 행 기준 추정이 사이트 값과 다를 수 있다. */
function purchaseOverride(ownerId, days) {
  try {
    const r = db.one('SELECT days, purchases, period_start, period_end, source, updated_at FROM coupang_purchase_overrides WHERE owner_id = ? AND days = ?', ownerId, days);
    return r ? { days: r.days, purchases: Number(r.purchases), period_start: r.period_start, period_end: r.period_end, source: r.source, updated_at: r.updated_at } : null;
  } catch { return null; }
}
function setPurchaseOverride(ownerId, { days, purchases, period_start = null, period_end = null, source = '쿠팡파트너스 사이트' } = {}) {
  const d = [7, 30, 90].includes(Number(days)) ? Number(days) : null;
  const n = Number(purchases);
  if (!d || !Number.isInteger(n) || n < 0 || n > 1000000) throw new (require('../errors').AppError)('VALIDATION', { message: '기간(7/30/90일)과 구매건수(0 이상 정수)를 확인해 주세요.' });
  const ymd = (v) => { const s = String(v || '').replace(/\D/g, '').slice(0, 8); return s.length === 8 ? fmtYmd(s) : null; };
  db.run(`INSERT INTO coupang_purchase_overrides (owner_id, days, purchases, period_start, period_end, source, updated_at) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(owner_id, days) DO UPDATE SET purchases = excluded.purchases, period_start = excluded.period_start, period_end = excluded.period_end, source = excluded.source, updated_at = excluded.updated_at`,
    ownerId, d, n, ymd(period_start), ymd(period_end), String(source || '쿠팡파트너스 사이트').slice(0, 60), iso(Date.now()));
  return purchaseOverride(ownerId, d);
}
function clearPurchaseOverride(ownerId, days) {
  db.run('DELETE FROM coupang_purchase_overrides WHERE owner_id = ? AND days = ?', ownerId, Number(days));
  return null;
}
/** 보정값이 있으면 구매건수를 사이트 값으로 교체하고 출처를 남긴다 */
function applyPurchaseOverride(ownerId, days, totals) {
  const ov = purchaseOverride(ownerId, days);
  return { ...totals, purchases_estimated: totals.purchases, purchases: ov ? ov.purchases : totals.purchases,
    purchases_source: ov ? 'site' : 'estimate', purchases_override: ov };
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
  // 같은 날 같은 상품 글(합계를 함께 보여주는 글)은 쿠팡 수치를 한 번만 더한다
  const seen = new Set();
  const once = rows.filter((r) => r.coupang_window && !seen.has(r.coupang_window) && seen.add(r.coupang_window));
  const accs = accounts.list(ownerId);
  // 채널별 요약 (기간 내 coupang_daily 전체 — 글이 연결되지 않은 클릭도 포함) + 어제(KST) + 최근 7일 추이
  const nowMs = Date.now();
  const startYmd = kstYmd(nowMs - days * 86400000); const endYmd = kstYmd(nowMs);
  const by_channel = channelSummary(ownerId, startYmd, endYmd);
  const yestYmd = kstYmd(nowMs - 86400000);
  const yestChannels = channelSummary(ownerId, yestYmd, yestYmd);
  const yesterday = { ymd: yestYmd, date: fmtYmd(yestYmd), by_channel: yestChannels, totals: totalChannels(yestChannels) };
  // 상단 합계는 글 연결분이 아니라 기간 내 쿠팡 리포트 전체(스레드·인스타·페북 채널 + 기존 headbuyer 통합) 기준.
  // 주문 상품이 글 상품과 다르면(링크 타고 다른 상품 구매) 글별 집계에선 빠지지만 사이트 수치에는 들어가기 때문이다.
  const ct = totalChannels(by_channel);
  const views = sum('views');
  return {
    days,
    totals: applyPurchaseOverride(ownerId, days, { posts: rows.length, views, likes: sum('likes'), replies: sum('replies'), reposts: sum('reposts'),
      clicks: ct.clicks, purchases: ct.purchases, orders: ct.orders, gmv: ct.gmv, commission: ct.commission,
      ctr: views ? Math.round((ct.clicks / views) * 1000) / 10 : null,
      post_clicks: sum('clicks', once), post_orders: sum('orders', once),
      daily_posts: daily.length, daily_views: sum('views', daily), daily_likes: sum('likes', daily) }),
    daily,
    by_angle: groupBy(rows, 'angle_id', (r) => r.angle_label || r.angle_id),
    by_account: groupBy(rows, 'account_id', (r) => r.account_label || (r.account_username ? `@${r.account_username}` : `계정 #${r.account_id}`)),
    by_channel,
    yesterday,
    channel_daily: channelDaily(ownerId, nowMs, 7),
    detail_daily: channelDaily(ownerId, nowMs, Math.min(days, 30)), // 세부분석 날짜별 추이 (최대 30일)
    best_hours: bestHours(ownerId, rows),
    permissions: accs.map((a) => {
      const m = db.J(db.one('SELECT meta FROM threads_accounts WHERE id = ?', a.id)?.meta, {});
      return { id: a.id, display: a.display, insights: m.insights || 'unknown', error: m.insights_error || null, checked_at: m.insights_checked_at || null };
    }),
    coupang: coupangStatus(ownerId, since),
    posts: rows.map(({ coupang_window, ...r }) => r),
  };
}

/** 콘셉트 고르기에 넣을 학습 힌트 (글 3개 이상 쌓인 콘셉트만) */
function angleHints(ownerId) {
  const g = groupBy(shopRows(ownerId, iso(Date.now() - 60 * 86400000)).filter((r) => r.views != null), 'angle_id', (r) => r.angle_label || r.angle_id).filter((x) => x.posts >= 2);
  if (g.length < 2) return null;
  return { best: g.slice(0, 2), worst: g.slice(-1) };
}

/** 홈 화면 지표: 최근 30일 쿠팡 통합(세 채널 + 기존 headbuyer) 클릭·구매건수·합산금액·수익 + 조회 대비 클릭율 */
function homeStats(ownerId, nowMs = Date.now()) {
  const days = 30;
  const ct = totalChannels(channelSummary(ownerId, kstYmd(nowMs - days * 86400000), kstYmd(nowMs)));
  const since = iso(nowMs - days * 86400000);
  const views = db.one(`SELECT COALESCE(SUM(pm.views),0) AS v FROM post_metrics pm JOIN publication_jobs pj ON pj.id = pm.ref_id
    WHERE pm.kind = 'shop' AND pj.owner_id = ? AND pj.published_at >= ?`, ownerId, since).v;
  const by_channel = channelSummary(ownerId, kstYmd(nowMs - days * 86400000), kstYmd(nowMs));
  return applyPurchaseOverride(ownerId, days, { days, clicks: ct.clicks, purchases: ct.purchases, orders: ct.orders, gmv: ct.gmv, commission: ct.commission,
    views, ctr: views ? Math.round((ct.clicks / views) * 1000) / 10 : null,
    by_channel, detail_daily: channelDaily(ownerId, nowMs, 14) }); // 세부분석용 플랫폼별·날짜별
}

module.exports = { homeStats, purchaseOverride, setPurchaseOverride, clearPurchaseOverride, parseInsights, checkAccess, refreshAccess, needsCheck, syncThreads, syncCoupang, coupangByPost, coupangStatus, postLinks, tick, summary, bestHours, RECOMMENDED_TIMES, angleHints, score, METRICS };
