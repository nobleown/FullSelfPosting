'use strict';
const db = require('../db');

/**
 * 글 작성 학습 (사용자 설계안 2026-12-08 · 8단계)
 *  - 사용자 선택: 후보 중 직접 고른 글(pick), 화면에서 고친 글(edit), 다시 만들기로 바꾼 글(regen), 첫 댓글 첫 줄을 바꾼 것(comment_pick)
 *  - 내 계정 성과: 게시한 글의 조회·좋아요·댓글·리포스트·인용·공유 + 쿠팡 클릭·주문(상품별 채널 ID로 집계될 때만)
 * 지표는 metrics.tick 이 매일 쌓고, 글을 쓸 때마다 여기서 읽는다. 없는 수치는 만들지 않는다.
 */
const KINDS = ['pick', 'edit', 'regen', 'comment_pick'];
const norm = (t) => String(t || '').replace(/\s+/g, ' ').trim();
const firstLine = (t) => norm(String(t || '').split('\n').find((l) => l.trim()) || '').slice(0, 60);

function record(ownerId, productId, kind, { before = null, after = null, score = null } = {}) {
  if (!KINDS.includes(kind)) return false;
  const b = before == null ? null : String(before).slice(0, 600);
  const a = after == null ? null : String(after).slice(0, 600);
  if ((kind === 'edit' || kind === 'pick' || kind === 'comment_pick') && norm(b) === norm(a)) return false;
  // 한 글감에서 고친 글은 마지막 것만 남김 (입력할 때마다 저장되므로)
  if (kind === 'edit' && productId) db.run("DELETE FROM writer_feedback WHERE owner_id = ? AND product_id = ? AND kind = 'edit'", ownerId, productId);
  db.run('INSERT INTO writer_feedback (owner_id, product_id, kind, before_text, after_text, score, created_at) VALUES (?,?,?,?,?,?,?)',
    ownerId, productId || null, kind, b, a, Number.isFinite(score) ? Math.round(score) : null, db.now());
  return true;
}

/** 사용자 취향: 최근 60일 고친 글·고른 후보·바꾼 첫 줄 (프롬프트에 넣을 만큼만) */
function prefs(ownerId, { days = 60 } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const rows = db.all('SELECT kind, before_text, after_text FROM writer_feedback WHERE owner_id = ? AND created_at >= ? ORDER BY id DESC LIMIT 60', ownerId, since);
  const edits = rows.filter((r) => r.kind === 'edit').slice(0, 3).map((r) => ({ before: norm(r.before_text).slice(0, 120), after: norm(r.after_text).slice(0, 120) }));
  const picks = rows.filter((r) => r.kind === 'pick').slice(0, 4).map((r) => ({ ai: firstLine(r.before_text), chosen: firstLine(r.after_text) }));
  const dropped = [...new Set(rows.filter((r) => r.kind === 'regen').map((r) => firstLine(r.before_text)).filter(Boolean))].slice(0, 4);
  const comments = rows.filter((r) => r.kind === 'comment_pick').slice(0, 3).map((r) => ({ ai: norm(r.before_text).slice(0, 40), chosen: norm(r.after_text).slice(0, 40) }));
  return edits.length || picks.length || dropped.length || comments.length ? { edits, picks, dropped, comments } : null;
}

/** 반응 점수: 대시보드와 같은 기준 + 쿠팡 클릭·주문(있을 때만, 초기 설계값) */
function perfScore(r) {
  return require('./metrics').score(r) + (r.clicks || 0) * 30 + (r.orders || 0) * 300;
}

/**
 * 내 계정 성과: 게시한 지 하루 이상 지나 지표가 쌓인 글 5개 이상일 때, 잘된 글 3개·덜 된 글 2개의 첫 줄과 실제 수치
 */
function performance(ownerId, { days = 60 } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const until = new Date(Date.now() - 86400000).toISOString();
  const cp = require('./metrics').coupangByPost(ownerId);
  const rows = db.all(`SELECT pj.id, pj.post_text, pm.views, pm.likes, pm.replies, pm.reposts, pm.quotes, pm.shares
      FROM publication_jobs pj JOIN post_metrics pm ON pm.kind = 'shop' AND pm.ref_id = pj.id
      WHERE pj.owner_id = ? AND pj.platform_post_id IS NOT NULL AND pj.published_at >= ? AND pj.published_at <= ? AND pm.views IS NOT NULL
      ORDER BY pj.published_at DESC LIMIT 100`, ownerId, since, until)
    .map((r) => ({ ...r, clicks: cp.get(r.id)?.clicks ?? null, orders: cp.get(r.id)?.orders ?? null }));
  if (rows.length < 5) return null;
  const list = rows.map((r) => ({ first: firstLine(r.post_text), views: r.views, likes: r.likes || 0, replies: r.replies || 0, reposts: (r.reposts || 0) + (r.quotes || 0) + (r.shares || 0),
    clicks: r.clicks ?? null, orders: r.orders ?? null, score: perfScore(r) })).filter((x) => x.first).sort((a, b) => b.score - a.score);
  if (list.length < 5) return null;
  // 첫 줄 유형별 반응 (사용자가 고른 유형·자주 쓰는 틀): 평균 점수 좋은 순
  const humanize = require('./humanize');
  const byType = new Map();
  for (const x of list) {
    const f = humanize.hookFrame(x.first);
    x.type = f?.id || null;
    if (!f) continue;
    const t = byType.get(f.id) || { id: f.id, label: require('./hooks').typeLabel(f.id) || f.label, n: 0, sum: 0 };
    t.n += 1; t.sum += x.score;
    byType.set(f.id, t);
  }
  const mean = list.reduce((s, x) => s + x.score, 0) / list.length;
  const types = [...byType.values()].map((t) => ({ id: t.id, label: t.label, n: t.n, avg: Math.round((t.sum / t.n) * 10) / 10, good: t.sum / t.n > mean })).sort((a, b) => b.avg - a.avg);
  return { posts: list.length, clicks_tracked: list.some((x) => x.clicks != null), best: list.slice(0, 3), worst: list.slice(-2), types };
}

module.exports = { KINDS, record, prefs, performance, perfScore, firstLine };
