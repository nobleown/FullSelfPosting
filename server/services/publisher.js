'use strict';
const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');
const sec = require('../security');
const threads = require('../providers/threads');
const products = require('./products');
const assets = require('./assets');
const writer = require('./writer');
const accounts = require('./accounts');
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * Threads 예약·게시 (작업지시서 제18장)
 * 이미지/영상 컨테이너 → 상태 확인 → 캐러셀 → 게시 → 게시 ID 저장 → 자동 댓글.
 * 실패 시 파일을 지우지 않고, 이미 만든 컨테이너를 재사용하여 중복 게시를 방지한다.
 */
const STATUS_LABEL = {
  scheduled: '예약됨', publishing: '게시 중', waiting_media: '미디어 처리 대기', published: '게시 완료', comment_failed: '게시 완료·댓글 실패',
  failed: '게시 실패', verify_needed: '게시 여부 확인 필요', cancelled: '예약 취소',
};
const ACTIVE = ['scheduled', 'publishing', 'waiting_media'];

function mediaUrl(assetId) {
  return `${config.publicBaseUrl}/m/${sec.signMediaToken(assetId, 24 * 3600)}`;
}

function decorate(p) {
  return p && {
    ...p,
    status_label: STATUS_LABEL[p.publication_status] || p.publication_status,
    media_asset_ids: db.J(p.media_asset_ids, []),
    platform_container_ids: db.J(p.platform_container_ids, {}),
  };
}

/** 게시 계정: 지정한 계정(본인 소유) → 기본 계정 → (예전 단일 연결만 있으면) null */
function pickAccount(ownerId, accountId, fallbackId = null) {
  if (accountId) return accounts.getOwned(ownerId, Number(accountId)).id;
  if (fallbackId) { try { return accounts.getOwned(ownerId, Number(fallbackId)).id; } catch { /* 지워진 계정 → 기본 계정 */ } }
  return accounts.resolve(ownerId, null, { required: false })?.id || null;
}

/** 영상과 이미지를 함께 올리면 영상이 캐러셀 맨 앞 (같은 종류끼리는 고른 순서 그대로) */
function videoFirst(ownerId, ids) {
  const isVideo = (id) => db.one('SELECT asset_type FROM media_assets WHERE id = ? AND owner_id = ?', id, ownerId)?.asset_type === 'video';
  const v = ids.map((id) => [id, isVideo(id)]);
  return [...v.filter((x) => x[1]), ...v.filter((x) => !x[1])].map((x) => x[0]);
}

function schedule(ownerId, productId, { scheduled_at, media_asset_ids, post_text, comment_text, actually_used = false, account_id = null }) {
  const p = products.getOwned(productId, ownerId);
  // 게시 계정: 직접 고른 계정 → 이 글을 쓸 때 고른 작성 계정 → 기본 계정
  const accountId = pickAccount(ownerId, account_id, db.J(p.options, {}).account_id || null);
  const when = scheduled_at ? new Date(scheduled_at) : new Date();
  if (Number.isNaN(when.getTime())) throw new AppError('VALIDATION', { message: '예약 시간이 올바르지 않습니다.' });
  const ids = videoFirst(ownerId, (media_asset_ids || []).map(Number));
  if (ids.length > 20) throw new AppError('CAROUSEL_LIMIT');
  if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION', { message: '같은 소재가 중복 포함되었습니다.' });
  let hasAi = false;
  for (const id of ids) {
    const a = assets.getOwned(id, ownerId);
    if (a.product_id !== p.id) throw new AppError('VALIDATION', { message: `소재 #${id}은(는) 이 상품의 소재가 아닙니다.` });
    if (!assets.USABLE_RIGHTS.includes(a.rights_status)) throw new AppError('RIGHTS_UNVERIFIED', { detail: `소재 #${id}` });
    if (a.validation_status === 'fail') throw new AppError('QA_FAILED', { detail: `소재 #${id}` });
    if (a.ai_generated) {
      hasAi = true;
      if (!['pass', 'approved'].includes(a.validation_status)) throw new AppError('QA_FAILED', { message: `AI 소재 #${id}은(는) 검수 통과 또는 사용자 승인이 필요합니다.`, hint: '편집 단계에서 결과를 확인하고 “사용 승인”을 누르세요.' });
    }
  }
  if (ids.length && !config.publicBaseUrl.startsWith('https://')) throw new AppError('MEDIA_URL_NOT_PUBLIC');
  const aff = db.J(p.affiliate, {});
  const v = writer.validateDraft({ post_text, comment_text, actually_used, link_url: aff.shorten_url, hasAiMedia: hasAi });
  if (!v.ok) {
    const first = v.issues[0];
    throw new AppError(first.code, { message: first.message, detail: v.issues.slice(1).map((i) => i.message).join(' / ') || undefined });
  }
  const dedupe = crypto.createHash('sha256').update([ownerId, productId, ids.join(','), post_text, accountId || ''].join('|')).digest('hex');
  const dup = db.one('SELECT * FROM publication_jobs WHERE dedupe_key = ?', dedupe);
  if (dup) {
    if (dup.publication_status === 'published' || dup.publication_status === 'comment_failed') throw new AppError('ALREADY_PUBLISHED', { detail: dup.permalink || dup.platform_post_id });
    if (dup.publication_status !== 'cancelled') throw new AppError('CONFLICT', { message: '같은 내용의 예약이 이미 있습니다.', detail: `예약 #${dup.id}` });
    db.run('DELETE FROM publication_jobs WHERE id = ?', dup.id);
  }
  const r = db.run(`INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key, account_id) VALUES (?,?,?,?,?,?,?,?)`,
    productId, ownerId, db.S(ids), post_text, comment_text || null, when.toISOString(), dedupe, accountId);
  products.patch(ownerId, productId, { stage: 'schedule' });
  return decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', r.lastInsertRowid));
}

function setState(id, patch) {
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(patch)) { sets.push(`${k} = ?`); vals.push(k === 'platform_container_ids' ? db.S(v) : v); }
  db.run(`UPDATE publication_jobs SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
}

async function process(pubId) {
  const p = decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', pubId));
  if (!p || !ACTIVE.includes(p.publication_status)) return;
  const owner = p.owner_id;
  const c = p.platform_container_ids;
  c.items = c.items || {};
  try {
    // 게시 계정 (다중 계정). account_id 가 없으면 예전 단일 연결 토큰으로 게시
    const acct = p.account_id ? accounts.resolve(owner, p.account_id) : null;
    p.acct = acct;
    if (p.platform_post_id) return await doComment(p);
    setState(p.id, { publication_status: 'publishing', attempts: p.attempts + 1 });
    const ids = p.media_asset_ids;
    const isCarousel = ids.length > 1;
    // 1) 미디어 컨테이너 (이미 만든 컨테이너 재사용)
    for (const id of ids) {
      if (c.items[id]) continue;
      const a = db.one('SELECT * FROM media_assets WHERE id = ?', id);
      const params = a.asset_type === 'video'
        ? { media_type: 'VIDEO', video_url: mediaUrl(id) }
        : { media_type: 'IMAGE', image_url: mediaUrl(id) };
      if (isCarousel) params.is_carousel_item = 'true';
      else params.text = p.post_text;
      c.items[id] = await threads.createContainer(owner, params, acct);
      setState(p.id, { platform_container_ids: c });
    }
    // 2) 처리 상태 확인
    for (const id of ids) {
      const st = await threads.containerStatus(owner, c.items[id], acct);
      if (st.status === 'FINISHED' || st.status === 'PUBLISHED') continue;
      if (st.status === 'ERROR' || st.status === 'EXPIRED') {
        delete c.items[id]; // 다음 재시도 때 재생성
        setState(p.id, { platform_container_ids: c });
        throw new AppError('PUBLISH_FAILED', { detail: `소재 #${id} 컨테이너 ${st.status}: ${st.error_message || ''}` });
      }
      setState(p.id, { publication_status: 'waiting_media' });
      return; // IN_PROGRESS → 다음 틱
    }
    // 3) 캐러셀/텍스트 컨테이너
    let creation;
    if (!ids.length) {
      c.text = c.text || await threads.createContainer(owner, { media_type: 'TEXT', text: p.post_text }, acct);
      creation = c.text;
    } else if (isCarousel) {
      if (!c.carousel) c.carousel = await threads.createContainer(owner, { media_type: 'CAROUSEL', children: ids.map((id) => c.items[id]).join(','), text: p.post_text }, acct);
      setState(p.id, { platform_container_ids: c });
      const st = await threads.containerStatus(owner, c.carousel, acct);
      if (st.status === 'ERROR' || st.status === 'EXPIRED') { delete c.carousel; setState(p.id, { platform_container_ids: c }); throw new AppError('PUBLISH_FAILED', { detail: `캐러셀 ${st.status}: ${st.error_message || ''}` }); }
      if (st.status !== 'FINISHED') { setState(p.id, { publication_status: 'waiting_media' }); return; }
      creation = c.carousel;
    } else {
      creation = c.items[ids[0]];
    }
    setState(p.id, { platform_container_ids: c });
    // 4) 게시 — 응답 유실 시 재게시하지 않고 확인 필요 상태로 전환
    c.publish_attempted_at = db.now();
    setState(p.id, { platform_container_ids: c });
    let postId;
    try {
      postId = await threads.publish(owner, creation, acct);
    } catch (e) {
      if (['PROVIDER_NETWORK', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(e.code)) {
        setState(p.id, { publication_status: 'verify_needed', last_error_code: e.code, last_error_message: '게시 응답을 받지 못했습니다. 중복 게시 방지를 위해 자동 재시도하지 않습니다. Threads 프로필에서 게시 여부를 확인하세요.' });
        return;
      }
      throw e;
    }
    let permalink = null;
    try { permalink = (await threads.getPost(owner, postId, acct)).permalink || null; } catch { permalink = null; }
    setState(p.id, { platform_post_id: postId, permalink, published_at: db.now(), last_error_code: null, last_error_message: null });
    products.patch(owner, p.product_id, { stage: 'done' });
    await doComment({ ...decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', p.id)), acct });
  } catch (e) {
    logError(owner, 'publish', e, { publication_id: p.id });
    setState(p.id, { publication_status: 'failed', last_error_code: e.code || 'PUBLISH_FAILED', last_error_message: `${e.message}${e.detail ? ` (${e.detail})` : ''}` });
  }
}

async function doComment(p) {
  if (!p.comment_text || p.comment_id) { setState(p.id, { publication_status: 'published' }); return; }
  const c = p.platform_container_ids;
  try {
    const acct = p.acct !== undefined ? p.acct : (p.account_id ? accounts.resolve(p.owner_id, p.account_id) : null);
    if (!c.comment) {
      c.comment = await threads.createContainer(p.owner_id, { media_type: 'TEXT', text: p.comment_text, reply_to_id: p.platform_post_id }, acct);
      setState(p.id, { platform_container_ids: c });
    }
    const commentId = await threads.publish(p.owner_id, c.comment, acct);
    setState(p.id, { comment_id: commentId, publication_status: 'published', last_error_code: null, last_error_message: null });
  } catch (e) {
    logError(p.owner_id, 'publish', e, { publication_id: p.id, step: 'comment' });
    setState(p.id, { publication_status: 'comment_failed', last_error_code: e.code, last_error_message: `댓글 등록 실패: ${e.message}${e.detail ? ` (${e.detail})` : ''}` });
  }
}

function retry(ownerId, id) {
  const p = getOwned(ownerId, id);
  if (p.publication_status === 'failed') setState(id, { publication_status: 'scheduled', scheduled_at: db.now() });
  else if (p.publication_status === 'comment_failed') setState(id, { publication_status: 'publishing', scheduled_at: db.now() });
  else throw new AppError('CONFLICT', { message: '재시도할 수 없는 상태입니다.' });
  return decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', id));
}

/** 응답 유실 건: 사용자가 Threads에서 직접 확인 후 결과 확정 */
function resolveVerify(ownerId, id, { published, post_url }) {
  const p = getOwned(ownerId, id);
  if (p.publication_status !== 'verify_needed') throw new AppError('CONFLICT');
  if (published) setState(id, { publication_status: 'published', permalink: post_url || null, published_at: db.now(), last_error_message: '사용자가 게시 확인' });
  else setState(id, { publication_status: 'scheduled', scheduled_at: db.now() });
  return decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', id));
}

function cancel(ownerId, id) {
  const p = getOwned(ownerId, id);
  if (p.publication_status !== 'scheduled' && p.publication_status !== 'failed') throw new AppError('CONFLICT', { message: '게시가 시작된 예약은 취소할 수 없습니다.' });
  setState(id, { publication_status: 'cancelled' });
  return decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', id));
}

function reschedule(ownerId, id, when) {
  const p = getOwned(ownerId, id);
  if (p.publication_status !== 'scheduled') throw new AppError('CONFLICT');
  const d = new Date(when);
  if (Number.isNaN(d.getTime())) throw new AppError('VALIDATION');
  setState(id, { scheduled_at: d.toISOString() });
  return decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', id));
}

function getOwned(ownerId, id) {
  const p = db.one('SELECT * FROM publication_jobs WHERE id = ?', id);
  if (!p || p.owner_id !== ownerId) throw new AppError('NOT_FOUND');
  return decorate(p);
}

function list(ownerId) {
  return db.all(`SELECT pj.*, p.title AS product_title, ta.username AS account_username, ta.label AS account_label FROM publication_jobs pj JOIN products p ON p.id = pj.product_id
      LEFT JOIN threads_accounts ta ON ta.id = pj.account_id WHERE pj.owner_id = ? ORDER BY pj.scheduled_at DESC LIMIT 200`, ownerId).map(decorate);
}

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const due = db.all(`SELECT id FROM publication_jobs WHERE publication_status IN ('scheduled','publishing','waiting_media') AND scheduled_at <= ? AND (lock_until IS NULL OR lock_until < ?) ORDER BY scheduled_at LIMIT 5`, db.now(), db.now());
    for (const { id } of due) {
      db.run('UPDATE publication_jobs SET lock_until = ? WHERE id = ?', new Date(Date.now() + 3 * 60000).toISOString(), id);
      try { await process(id); } finally { db.run('UPDATE publication_jobs SET lock_until = NULL WHERE id = ?', id); }
    }
  } finally {
    ticking = false;
  }
}

module.exports = { videoFirst, schedule, process, retry, resolveVerify, cancel, reschedule, list, getOwned, tick, STATUS_LABEL, decorate };
