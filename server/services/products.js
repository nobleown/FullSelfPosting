'use strict';
const db = require('../db');
const { AppError } = require('../errors');

const STAGES = ['match', 'assets', 'produce', 'edit', 'write', 'schedule', 'done'];

function decorate(p) {
  if (!p) return p;
  const cand = p.matched_candidate_id ? db.one('SELECT * FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const post = p.source_post_id ? db.one('SELECT id, url, username, text, like_count, reply_count, repost_count, posted_at, media, platform FROM threads_posts WHERE id = ?', p.source_post_id) : null;
  const counts = db.one(`SELECT
      SUM(CASE WHEN asset_type='image' AND kind='original_image' THEN 1 ELSE 0 END) AS images,
      SUM(CASE WHEN kind='original_video' THEN 1 ELSE 0 END) AS videos,
      SUM(CASE WHEN ai_generated=1 THEN 1 ELSE 0 END) AS ai,
      SUM(CASE WHEN kind='final_video' THEN 1 ELSE 0 END) AS finals
    FROM media_assets WHERE product_id = ? AND deleted_at IS NULL`, p.id);
  const lastJob = db.one('SELECT id, job_status, actual_cost, estimated_cost, cancel_requested FROM generation_jobs WHERE product_id = ? ORDER BY id DESC LIMIT 1', p.id);
  // 진행 중인 제작은 진행률을 함께 (작업 목록에서 백그라운드 진행 상황 표시)
  if (lastJob) {
    const prod = require('./production');
    lastJob.terminal = prod.TERMINAL.includes(lastJob.job_status);
    lastJob.status_label = prod.STATUS_LABEL[lastJob.job_status] || lastJob.job_status;
    if (!lastJob.terminal) { try { lastJob.percent = prod.getJob(lastJob.id).progress?.percent ?? null; } catch { lastJob.percent = null; } }
  }
  const pub = db.one('SELECT id, publication_status, scheduled_at, permalink FROM publication_jobs WHERE product_id = ? ORDER BY id DESC LIMIT 1', p.id);
  return {
    ...p,
    attributes: db.J(p.attributes, {}),
    affiliate: db.J(p.affiliate, {}),
    options: db.J(p.options, {}),
    draft: db.J(p.draft, {}),
    matched: cand ? { ...cand, evidence: db.J(cand.evidence, []) } : null,
    source_post: post ? { ...post, media: db.J(post.media, []) } : null,
    counts: { images: counts.images || 0, videos: counts.videos || 0, ai: counts.ai || 0, finals: counts.finals || 0 },
    last_job: lastJob || null,
    last_publication: pub || null,
  };
}

function getOwned(id, ownerId) {
  const p = db.one('SELECT * FROM products WHERE id = ? AND archived = 0', id);
  if (!p || p.owner_id !== ownerId) throw new AppError('NOT_FOUND');
  return p;
}

function createFromPost(ownerId, postId, title) {
  const post = db.one('SELECT * FROM threads_posts WHERE id = ? AND owner_id = ?', postId, ownerId);
  if (!post) throw new AppError('NOT_FOUND');
  const exists = db.one('SELECT id FROM products WHERE owner_id = ? AND source_post_id = ? AND archived = 0', ownerId, postId);
  if (exists) return decorate(db.one('SELECT * FROM products WHERE id = ?', exists.id));
  const t = (title || post.text || '이름 없는 상품').split('\n')[0].slice(0, 80);
  const r = db.run('INSERT INTO products (owner_id, source_post_id, title) VALUES (?,?,?)', ownerId, postId, t);
  return decorate(db.one('SELECT * FROM products WHERE id = ?', r.lastInsertRowid));
}

function createManual(ownerId, title) {
  if (!title || !String(title).trim()) throw new AppError('VALIDATION', { message: '상품명을 입력하세요.', fields: ['title'] });
  const r = db.run('INSERT INTO products (owner_id, title) VALUES (?,?)', ownerId, String(title).trim().slice(0, 120));
  return decorate(db.one('SELECT * FROM products WHERE id = ?', r.lastInsertRowid));
}

/** 자동저장: 단계/옵션/초안 일부 갱신 */
function patch(ownerId, id, body) {
  const p = getOwned(id, ownerId);
  const sets = [];
  const vals = [];
  if (body.title !== undefined) { sets.push('title = ?'); vals.push(String(body.title).slice(0, 120)); }
  if (body.stage !== undefined) {
    if (!STAGES.includes(body.stage)) throw new AppError('VALIDATION', { message: '알 수 없는 단계' });
    sets.push('stage = ?'); vals.push(body.stage);
  }
  for (const k of ['attributes', 'options', 'draft']) {
    if (body[k] !== undefined && typeof body[k] === 'object') {
      sets.push(`${k} = ?`); vals.push(db.S({ ...db.J(p[k], {}), ...body[k] }));
    }
  }
  if (!sets.length) return decorate(p);
  sets.push('updated_at = ?'); vals.push(db.now());
  db.run(`UPDATE products SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
  return decorate(db.one('SELECT * FROM products WHERE id = ?', id));
}

function list(ownerId, { stage } = {}) {
  const rows = stage
    ? db.all('SELECT * FROM products WHERE owner_id = ? AND archived = 0 AND stage = ? ORDER BY updated_at DESC', ownerId, stage)
    : db.all('SELECT * FROM products WHERE owner_id = ? AND archived = 0 ORDER BY updated_at DESC', ownerId);
  return rows.map(decorate);
}

function archive(ownerId, id) {
  getOwned(id, ownerId);
  db.run('UPDATE products SET archived = 1, updated_at = ? WHERE id = ?', db.now(), id);
  // 삭제한 작업의 AI 제작이 남아 비용을 쓰지 않도록 취소 요청 (다음 처리 순서에 멈춤)
  const T = require('./production').TERMINAL;
  db.run(`UPDATE generation_jobs SET cancel_requested = 1 WHERE product_id = ? AND job_status NOT IN (${T.map(() => '?').join(',')})`, id, ...T);
}

module.exports = { STAGES, decorate, getOwned, createFromPost, createManual, patch, list, archive };
