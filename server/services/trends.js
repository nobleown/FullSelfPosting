'use strict';
const db = require('../db');

/**
 * 최신 쇼핑 스레드 모음 (본문 작성용, 사용자 설계안 2026-12-08)
 *  - 수집기(발굴·감시 계정)가 모아 둔 Threads 한국어 쇼핑 글에서 최근 24시간 → 72시간 → 7일 순으로 넓혀 가며
 *    분석할 만큼(30개 이상) 모이는 가장 짧은 기간을 쓴다. 이 기능 자체는 새로 검색(유료 호출)하지 않는다.
 *  - 반응 점수(초기 설계값, 운영하며 조정): 댓글 30% · 리포스트·인용 25% · 좋아요 20% · 최신성 15% · 상품 관련성 10%.
 *    조회수가 있으면 조회수 대비 비율로, 없으면 있는 지표만으로 (없는 수치는 만들지 않음). 각 지표는 모은 글 안에서의 백분위.
 *  - 빼는 글: 같은 글 반복(첫 40자 같음), 한 계정 글은 2개까지(반응 큰 글을 남김), 링크만 있는 상품명 나열.
 */
const WINDOWS = [{ key: '24h', label: '최근 24시간', hours: 24 }, { key: '72h', label: '최근 72시간', hours: 72 }, { key: '7d', label: '최근 7일', hours: 168 }];
const MIN_POOL = 30;
const WEIGHTS = { replies: 0.30, shares: 0.25, likes: 0.20, recency: 0.15, relevance: 0.10 };

function rows(ownerId, hours) {
  const since = new Date(Date.now() - hours * 3600000).toISOString();
  return db.all(`SELECT id, username, url, text, like_count, reply_count, repost_count, quote_count, share_count, view_count, posted_at
      FROM threads_posts WHERE owner_id = ? AND hidden = 0 AND is_shopping = 1 AND (item_type IS NULL OR item_type = 'product')
        AND COALESCE(platform, 'threads') = 'threads' AND COALESCE(reject_reasons, '') NOT LIKE '%EXCLUDED_TERM%'
        AND length(text) BETWEEN 20 AND 800 AND posted_at >= ?
      ORDER BY posted_at DESC LIMIT 400`, ownerId, since);
}

const bare = (t) => String(t || '').replace(/https?:\/\/\S+/g, '').trim();
/** 단순 상품명·링크 나열(본문이 거의 없음) */
function isListing(t) {
  const links = (String(t || '').match(/https?:\/\//g) || []).length;
  const words = bare(t).replace(/[\d,.원₩%↓→✔️✅🔥\s]/g, '');
  return (links >= 2 && words.length < 40) || words.length < 12;
}

/** 상품에서 관련성 판단용 단어 (상품명·분류·검색어·생김새) */
function productWords(p) {
  if (!p) return [];
  const a = db.J(p.attributes, {});
  const src = [p.title, a.product_name, a.category, a.look, ...(a.search_queries || []), ...(a.korean_names || [])].filter(Boolean).join(' ');
  return [...new Set(src.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => [...w].length >= 2 && !/^\d+$/.test(w)))].slice(0, 30);
}

/** 백분위(0~1): 값이 같으면 같은 순위 */
function percentiles(values) {
  const sorted = [...values].sort((x, y) => x - y);
  const n = sorted.length;
  return values.map((v) => {
    if (n <= 1) return v > 0 ? 1 : 0;
    let lo = 0; while (lo < n && sorted[lo] < v) lo += 1;
    let hi = lo; while (hi < n && sorted[hi] === v) hi += 1;
    return ((lo + hi - 1) / 2) / (n - 1);
  });
}

/**
 * @param product 있으면 상품 관련성(10%)을 반영
 * @returns {{ window, label, hours, collected, posts: object[] }} posts 는 점수 높은 순 (중복·나열 제외)
 */
function pool(ownerId, { product = null, now = Date.now() } = {}) {
  let w = WINDOWS[WINDOWS.length - 1];
  let list = [];
  for (const x of WINDOWS) {
    list = rows(ownerId, x.hours);
    w = x;
    if (list.length >= MIN_POOL) break;
  }
  const collected = list.length;
  // 같은 글·같은 계정 중에서는 반응이 큰 쪽을 남김
  const eng = (r) => 3 * (r.reply_count || 0) + 4 * ((r.repost_count || 0) + (r.quote_count || 0) + (r.share_count || 0)) + (r.like_count || 0);
  list = [...list].sort((x, y) => eng(y) - eng(x) || y.id - x.id);
  const seen = new Set();
  const perUser = new Map();
  list = list.filter((r) => {
    if (isListing(r.text)) return false;
    const key = bare(r.text).replace(/\s+/g, '').slice(0, 40);
    if (seen.has(key)) return false;
    seen.add(key);
    const u = r.username || `#${r.id}`;
    if ((perUser.get(u) || 0) >= 2) return false;
    perUser.set(u, (perUser.get(u) || 0) + 1);
    return true;
  });
  const words = productWords(product);
  const rate = (r, v) => (r.view_count > 0 ? (v / r.view_count) * 1000 : v);
  const rep = percentiles(list.map((r) => rate(r, r.reply_count || 0)));
  const shr = percentiles(list.map((r) => rate(r, (r.repost_count || 0) + (r.quote_count || 0) + (r.share_count || 0))));
  const lik = percentiles(list.map((r) => rate(r, r.like_count || 0)));
  const posts = list.map((r, i) => {
    const age = Math.max(0, (now - new Date(r.posted_at).getTime()) / 3600000);
    const recency = Math.max(0, 1 - age / w.hours);
    const hits = words.filter((x) => r.text.includes(x)).length;
    const relevance = words.length ? Math.min(1, hits / 2) : 0;
    const score = WEIGHTS.replies * rep[i] + WEIGHTS.shares * shr[i] + WEIGHTS.likes * lik[i] + WEIGHTS.recency * recency + WEIGHTS.relevance * relevance;
    return { ...r, text: bare(r.text), relevance, score: Math.round(score * 1000) / 1000 };
  }).sort((a, b) => b.score - a.score || b.id - a.id);
  return { window: w.key, label: w.label, hours: w.hours, collected, posts };
}

/** 글자 수·줄 수 같은 모양은 모델이 아니라 서버가 센다 */
function shapeStats(posts) {
  if (!posts.length) return null;
  const lines = posts.map((p) => p.text.split('\n').map((l) => l.trim()).filter(Boolean));
  const avg = (a) => Math.round(a.reduce((x, y) => x + y, 0) / a.length);
  return {
    first_line_chars: avg(lines.map((l) => [...(l[0] || '')].length)),
    total_chars: avg(lines.map((l) => [...l.join('')].length)),
    lines: Math.round((lines.reduce((x, l) => x + l.length, 0) / lines.length) * 10) / 10,
    blank_after_first: Math.round((posts.filter((p) => /^[^\n]+\n[ \t]*\n/.test(p.text.trim())).length / posts.length) * 100),
  };
}

module.exports = { pool, shapeStats, productWords, percentiles, isListing, WINDOWS, WEIGHTS, MIN_POOL };
