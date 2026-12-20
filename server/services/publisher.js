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
const reeltitle = require('./reeltitle');
const channelLinks = require('./channel-links');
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

/** 사용자가 글 작성 때 적은 강조 포인트(허용된 직접 진술 예외 판단용, 2026-12-16) */
const keyPointsOf = (p) => {
  const d = typeof p?.draft === 'string' ? db.J(p.draft, {}) : (p?.draft || {});
  return String(d?.key_points || '');
};

function decorate(p) {
  return p && {
    ...p,
    status_label: p.publication_status === 'publishing' && p.platform_post_id ? '게시 완료·댓글 등록 중' : STATUS_LABEL[p.publication_status] || p.publication_status,
    media_asset_ids: db.J(p.media_asset_ids, []),
    platform_container_ids: db.J(p.platform_container_ids, {}),
    video_title_platforms: require('./videotitle').platformsOf(p), // 플랫폼별 영상 타이틀 ON/OFF (2026-12-18)
    mute: !!p.mute, // 무음 체크 (2026-12-19): 기본 false = 원래 소리 유지
    reupload: require('./reupload').state(p), // 삭제 후 다시 올리기 중이면 요약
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

/**
 * 스레드에 올릴 미디어 (2026-12-16 미디어 통일):
 * 영상이 있으면 [타이틀을 영상 내내 넣은 공통 영상, 첫 사진 1장] → 영상 1 + 사진 1. 없으면 고른 사진들 그대로.
 * 타이틀 사본을 만들지 못하면 원본 영상으로 게시 (게시를 막지 않음).
 */
async function postedMedia(p) {
  const rows = require('./videotitle').idsOf(p.media_asset_ids).map((id) => db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id)).filter(Boolean);
  const video = rows.find((a) => a.asset_type === 'video');
  if (!video) return rows.map((a) => a.id);
  let use = video.id;
  // 플랫폼별 타이틀 ON/OFF (2026-12-18): 스레드에서 껐으면 타이틀 없이 BGM 만 입힌 영상으로 올린다
  // 무음 체크(2026-12-19)면 publishVideo 가 무음 사본을 돌려준다. 실패해도 소리 있는 원본이 나가면 안 되므로 무음 사본으로 대신한다
  try { const v = await require('./videotitle').publishVideo(p, video, { platform: 'threads' }); if (v) use = v.id; } catch (e) {
    logError(p.owner_id, 'publish', e, { publication_id: p.id, step: 'video_title' });
    if (p.mute) use = (await assets.mutedCopy(video.id)).id;
  }
  // 첫 썸네일 시점(thumb_sec)이 있으면 그 장면을 앞에 붙인 사본으로 (Threads 는 thumb_offset 이 없음)
  try { const lead = await require('./thumblead').ensure(p, use, video); if (lead) use = lead; } catch (e) { logError(p.owner_id, 'publish', e, { publication_id: p.id, step: 'thumb_lead' }); }
  const img = rows.find((a) => a.asset_type === 'image');
  return [use, ...(img ? [img.id] : [])];
}

/**
 * 영상 타이틀 정리 (2026-12-16): 세 플랫폼 공통.
 * 보낸 문자열이면 그대로(빈 문자열 = 넣지 않음), 안 보내면 인스타그램 함께 올리기에 보낸 값, 둘 다 없으면 null(자동).
 * 스타일은 고른 것만 (null = 계정에 마지막으로 쓴 스타일 → 기본).
 * 플랫폼별 넣기/빼기 (2026-12-18): video_title_platforms { threads, instagram, facebook } — 안 보내면 null (바꾸지 않음)
 */
function titlePatch({ video_title, video_title_style, targets, video_title_platforms }) {
  const ig = targets?.instagram && targets.instagram.enabled !== false ? targets.instagram : null;
  const raw = video_title !== undefined ? video_title : ig?.video_title;
  const st = video_title_style !== undefined ? video_title_style : ig?.video_title_style;
  return { title: typeof raw === 'string' ? reeltitle.clean(raw) : null, style: st ? reeltitle.style(st) : null, platforms: require('./videotitle').flagsPatch(video_title_platforms) };
}

/**
 * 영상 BGM 선택 정리 (2026-12-17): 'auto'(AI 자동) · 'pick'(직접 고른 곡) · 'none'(이 영상엔 안 넣기).
 * 보내지 않으면 null → 새 예약은 auto, 예약 고치기는 그대로 둔다.
 */
function bgmPatch(ownerId, { bgm_mode, bgm_track_id } = {}) {
  if (bgm_mode === undefined && bgm_track_id === undefined) return null;
  if (bgm_mode === 'none') return { mode: 'none', trackId: null };
  if (bgm_mode === 'pick') {
    const t = require('./bgm').chosen(ownerId, bgm_track_id);
    if (!t) throw new AppError('VALIDATION', { message: '고른 BGM 을 찾을 수 없어요.', hint: 'BGM 목록에서 켜 둔 곡을 다시 골라 주세요.' });
    return { mode: 'pick', trackId: t.id };
  }
  return { mode: 'auto', trackId: null };
}

function schedule(ownerId, productId, { scheduled_at, media_asset_ids, post_text, comment_text, actually_used = false, account_id = null, targets = null, video_title = undefined, video_title_style = undefined, video_title_platforms = undefined, bgm_mode = undefined, bgm_track_id = undefined, mute = undefined }) {
  const p = products.getOwned(productId, ownerId);
  // 게시 계정: 직접 고른 계정 → 이 글을 쓸 때 고른 작성 계정 → 기본 계정
  const accountId = pickAccount(ownerId, account_id, db.J(p.options, {}).account_id || null);
  const when = scheduled_at ? new Date(scheduled_at) : new Date();
  if (Number.isNaN(when.getTime())) throw new AppError('VALIDATION', { message: '예약 시간이 올바르지 않습니다.' });
  const ids = videoFirst(ownerId, (media_asset_ids || []).map(Number));
  const hasAi = checkMedia(ownerId, p, ids);
  const aff = db.J(p.affiliate, {});
  // 스레드 본문·첫 댓글은 스레드 채널 링크(buyerthread)로 (기존 링크로 쓰인 글도 채널별 링크가 있으면 바꿔 저장)
  const postText = channelLinks.swapLink(post_text, aff, 'threads');
  const commentText = channelLinks.swapLink(writer.stripLegacyCommentLines(comment_text) || '', aff, 'threads');
  const threadLink = channelLinks.linkFor(aff, 'threads') || aff.shorten_url;
  const v = writer.validateDraft({ post_text: postText, comment_text: commentText, actually_used, link_url: threadLink, hasAiMedia: hasAi, reviews: require('./reviews').usedFor(p), key_points: keyPointsOf(p) });
  if (!v.ok) {
    const first = v.issues[0];
    throw new AppError(first.code, { message: first.message, detail: v.issues.slice(1).map((i) => i.message).join(' / ') || undefined });
  }
  // 인스타그램·페이스북에 함께 올리기: Threads 예약을 만들기 전에 먼저 검사 (2026-12-15)
  const crosspost = require('./crosspost');
  const plan = crosspost.prepare(ownerId, p, ids, targets || {}, { actually_used, hasAi });
  // 영상 타이틀 (2026-12-16): 스레드·페이스북·인스타그램이 같은 영상·같은 타이틀을 씀 · 플랫폼별 ON/OFF (2026-12-18)
  const title = titlePatch({ video_title, video_title_style, targets, video_title_platforms });
  // 영상 BGM (2026-12-17): AI 자동 · 직접 고른 곡 · 안 넣기 (보내지 않으면 auto)
  const bgm = bgmPatch(ownerId, { bgm_mode, bgm_track_id }) || { mode: 'auto', trackId: null };
  const dedupe = dedupeKey(ownerId, productId, ids, postText, accountId);
  const dup = db.one('SELECT * FROM publication_jobs WHERE dedupe_key = ?', dedupe);
  if (dup) {
    if (dup.publication_status === 'published' || dup.publication_status === 'comment_failed') throw new AppError('ALREADY_PUBLISHED', { detail: dup.permalink || dup.platform_post_id });
    if (dup.publication_status !== 'cancelled') throw new AppError('CONFLICT', { message: '같은 내용의 예약이 이미 있습니다.', detail: `예약 #${dup.id}` });
    db.run('DELETE FROM platform_posts WHERE publication_id = ?', dup.id);
    db.run('DELETE FROM publication_jobs WHERE id = ?', dup.id);
  }
  const r = db.run(`INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key, account_id, actually_used, video_title, video_title_style, video_title_platforms, bgm_mode, bgm_track_id, mute) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    productId, ownerId, db.S(ids), postText, commentText || null, when.toISOString(), dedupe, accountId, actually_used ? 1 : 0,
    title.title, title.style ? db.S(title.style) : null, title.platforms ? db.S(title.platforms) : null, bgm.mode, bgm.trackId, mute ? 1 : 0); // 무음 체크 (기본 해제 = 원래 소리 유지)
  products.patch(ownerId, productId, { stage: 'schedule' });
  const igTarget = plan.find((x) => x.platform === 'instagram');
  if (title.style && igTarget) require('./social').rememberReelStyle(igTarget.account_id, title.style); // 다음 예약의 기본 스타일
  const job = decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', r.lastInsertRowid));
  job.bgm = require('./bgm').summary(job); // 화면이 지금 고른 BGM 을 바로 보여 줄 수 있게
  job.platforms = crosspost.create(ownerId, job, plan);
  return job;
}

const dedupeKey = (ownerId, productId, ids, postText, accountId) => crypto.createHash('sha256').update([ownerId, productId, ids.join(','), postText, accountId || ''].join('|')).digest('hex');

/** 게시할 미디어 확인 (예약·예약 고치기 공통). AI 소재가 있으면 true */
function checkMedia(ownerId, p, ids) {
  if (ids.length > 20) throw new AppError('CAROUSEL_LIMIT');
  if (new Set(ids).size !== ids.length) throw new AppError('VALIDATION', { message: '같은 소재가 중복 포함되었습니다.' });
  let hasAi = false;
  for (const id of ids) {
    const a = assets.getOwned(id, ownerId);
    if (a.product_id !== p.id) throw new AppError('VALIDATION', { message: `소재 #${id}은(는) 이 상품의 소재가 아닙니다.` });
    if (!assets.POSTABLE_RIGHTS.includes(a.rights_status)) throw new AppError('RIGHTS_UNVERIFIED', { detail: `소재 #${id}` });
    if (a.validation_status === 'fail') throw new AppError('QA_FAILED', { detail: `소재 #${id}` });
    if (a.ai_generated) {
      hasAi = true;
      if (!['pass', 'approved'].includes(a.validation_status)) throw new AppError('QA_FAILED', { message: `AI 소재 #${id}은(는) 검수 통과 또는 사용자 승인이 필요합니다.`, hint: '편집 단계에서 결과를 확인하고 “사용 승인”을 누르세요.' });
    }
  }
  if (ids.length && !config.publicBaseUrl.startsWith('https://')) throw new AppError('MEDIA_URL_NOT_PUBLIC');
  return hasAi;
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
  // 기존 상품에 플랫폼별 채널 링크가 없으면 지금 만들어 두고, 본문은 스레드 채널 링크(buyerthread)로 바꿔 올린다
  let aff = db.J(db.one('SELECT affiliate FROM products WHERE id = ?', p.product_id)?.affiliate, {});
  try {
    const next = await require('./matching').ensureChannelLinks(owner, p.product_id, { platforms: ['threads'] });
    if (next && next.channels) aff = next;
  } catch { /* 실패하면 기존 링크로 */ }
  const postText = channelLinks.swapLink(p.post_text, aff, 'threads');
  try {
    // 게시 계정 (다중 계정). account_id 가 없으면 예전 단일 연결 토큰으로 게시
    const acct = p.account_id ? accounts.resolve(owner, p.account_id) : null;
    p.acct = acct;
    if (p.platform_post_id) return await doComment(p);
    setState(p.id, { publication_status: 'publishing', attempts: p.attempts + 1 });
    // 게시할 미디어: 영상이 있으면 타이틀을 영상 내내 넣은 공통 영상 1 + 사진 1 (없으면 사진들 그대로)
    const ids = await postedMedia(p);
    const isCarousel = ids.length > 1;
    // 1) 미디어 컨테이너 (이미 만든 컨테이너 재사용)
    for (const id of ids) {
      if (c.items[id]) continue;
      const a = db.one('SELECT * FROM media_assets WHERE id = ?', id);
      // 소리 정책 (2026-12-19): 기본은 원래 소리 유지. 무음 체크한 예약은 postedMedia 가 무음 사본을 골라 준다
      const params = a.asset_type === 'video'
        ? { media_type: 'VIDEO', video_url: mediaUrl(id) }
        : { media_type: 'IMAGE', image_url: mediaUrl(id) };
      if (isCarousel) params.is_carousel_item = 'true';
      else params.text = postText;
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
      c.text = c.text || await threads.createContainer(owner, { media_type: 'TEXT', text: postText }, acct);
      creation = c.text;
    } else if (isCarousel) {
      if (!c.carousel) c.carousel = await threads.createContainer(owner, { media_type: 'CAROUSEL', children: ids.map((id) => c.items[id]).join(','), text: postText }, acct);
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
    // 다시 올리기: 새 글이 준비된 뒤 게시 직전에 예전 글(첫 댓글 → 본문)을 지움. 못 지우면 올리지 않음 (같은 글 두 개 방지)
    await require('./reupload').removeOld('threads', p, acct);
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
    // 방금 올린 글은 바로 답글 대상으로 준비되지 않을 수 있어 잠시 뒤 댓글 (다음 차례에 이어서)
    if (p.comment_text) {
      const c2 = decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', p.id)).platform_container_ids;
      c2.comment_next = later(COMMENT.waitMs);
      setState(p.id, { platform_container_ids: c2 });
    }
    await doComment({ ...decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', p.id)), acct });
  } catch (e) {
    logError(owner, 'publish', e, { publication_id: p.id });
    setState(p.id, { publication_status: 'failed', last_error_code: e.code || 'PUBLISH_FAILED', last_error_message: `${e.message}${e.detail ? ` (${e.detail})` : ''}` });
  }
}

/**
 * 첫 댓글(파트너스 링크) 타이밍. Threads 는 방금 올린 글·방금 만든 컨테이너가 바로 준비되지 않아
 * 곧바로 게시하면 "The requested resource does not exist" 로 거부한다 (공식 권장: 컨테이너 생성 후 평균 30초 대기).
 * → 본문 게시 후 기다렸다 댓글 컨테이너를 만들고, 처리 완료(FINISHED)를 확인한 뒤 게시. 일시적 실패는 간격을 늘려 자동 재시도.
 */
const COMMENT = { waitMs: 30000, checkMs: 10000, tries: 6, backoffMin: [1, 2, 5, 10, 30] };
const COMMENT_RETRYABLE = ['PROVIDER_BAD_REQUEST', 'PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'PROVIDER_NETWORK', 'PROVIDER_RATE_LIMITED', 'PROVIDER_BAD_RESPONSE', 'PUBLISH_FAILED'];
const notFound = (e) => /does not exist|not exist|cannot be loaded|not found|unknown path/i.test(String(e?.detail || e?.message || ''));
const later = (ms) => new Date(Date.now() + ms).toISOString();

/**
 * 첫 댓글에 붙일 사진 1장 = 본문에 올린 사진 (표지로 정한 사진 → 본문 첫 사진). 본문이 영상뿐이면 그 영상의 첫 장면 캡처.
 * Threads는 글자만 있는 댓글의 첫 링크로 미리보기 카드(쿠팡 상품 사진)를 자동으로 만든다(끄는 설정 없음).
 * 본문 사진을 붙이면 카드가 생기지 않고 댓글이 본문과 어울린다. 사진을 준비하지 못하면 null (글자만 댓글).
 */
const THREADS_IMG = (a) => a && ['image/jpeg', 'image/png'].includes(a.mime) && (!a.width || a.width <= 1440) && (!a.size_bytes || a.size_bytes <= 8 * 1024 * 1024);
async function commentImage(p) {
  const ids = (Array.isArray(p.media_asset_ids) ? p.media_asset_ids : db.J(p.media_asset_ids, [])).map(Number).filter(Boolean);
  const rows = ids.map((id) => db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id)).filter(Boolean);
  // 본문에 이미 올라간 사진은 Threads가 받은 파일이라 그대로 다시 쓴다 (변환하지 않음)
  const img = rows.filter((a) => a.asset_type === 'image').sort((x, y) => (y.is_cover ? 1 : 0) - (x.is_cover ? 1 : 0))[0];
  if (img) return img.id;
  const vid = rows.find((a) => a.asset_type === 'video');
  if (vid) return videoFrame(p, vid);
  return rows.length ? null : coupangImage(p);
}

/** 본문 영상의 첫 장면(검은 화면이면 조금 뒤) → JPEG 소재 (게시 목록에는 넣지 않음, 한 번 만들면 재사용) */
async function videoFrame(p, vid) {
  const ts = Number(vid.thumb_sec);
  const hasSec = Number.isFinite(ts) && ts >= 0 && vid.thumb_sec != null;
  const tag = `영상 #${vid.id} ${hasSec ? `${ts.toFixed(1)}초 장면` : '첫 장면'} · 첫 댓글용`;
  const have = db.one("SELECT * FROM media_assets WHERE product_id = ? AND asset_type = 'image' AND deleted_at IS NULL AND rights_note LIKE ? ORDER BY id DESC LIMIT 1", p.product_id, `%${tag}%`);
  if (THREADS_IMG(have)) return have.id;
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-frame-'));
  try {
    const out = path.join(dir, 'frame.jpg');
    await require('./linkimport').firstFrame(assets.absPath(vid.storage_key), Number(vid.duration) || 0, out, hasSec ? ts : null);
    // AI 영상이면 캡처도 AI 생성물로 표시를 유지
    const a = await assets.saveBuffer({ ownerId: p.owner_id, productId: p.product_id, buffer: fs.readFileSync(out), kind: 'original_image',
      sourceType: vid.source_type, sourceUrl: vid.source_url, rights: vid.rights_status, rightsNote: `${tag}${vid.rights_note ? ` (원본: ${vid.rights_note})` : ''}`,
      aiGenerated: !!vid.ai_generated, model: vid.generation_model || null, allowDuplicate: true });
    db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ? AND is_cover = 0', a.id);
    return THREADS_IMG(a) ? a.id : null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** 본문에 사진·영상이 하나도 없을 때만: 고른 쿠팡 상품 사진 (예전 방식) */
async function coupangImage(p) {
  const prod = db.one('SELECT id, matched_candidate_id FROM products WHERE id = ?', p.product_id);
  const cand = prod?.matched_candidate_id ? db.one('SELECT coupang_product_id, image FROM coupang_candidates WHERE id = ?', prod.matched_candidate_id) : null;
  if (!cand) return null;
  const tag = `상품 ID ${cand.coupang_product_id}`;
  const have = db.all("SELECT * FROM media_assets WHERE product_id = ? AND source_type = 'coupang' AND asset_type = 'image' AND deleted_at IS NULL ORDER BY id DESC", p.product_id)
    .filter((a) => String(a.rights_note || '').includes(tag));
  const ready = have.find(THREADS_IMG);
  if (ready) return ready.id;
  let a = have[0] || null;
  if (!a && cand.image) {
    const big = cand.image.replace(/\/\d+x\d+ex\//, '/492x492ex/');
    for (const url of [...new Set([big, cand.image])]) {
      try {
        a = await assets.importFromUrl({ ownerId: p.owner_id, productId: p.product_id, url, kind: 'original_image', sourceType: 'coupang', rights: 'supplier', rightsNote: `쿠팡파트너스 상품 이미지 (${tag}) · 첫 댓글용` });
      } catch (e) {
        const dupId = e.code === 'ASSET_DUPLICATE' ? Number(String(e.detail || '').match(/#(\d+)/)?.[1]) : null;
        a = dupId ? db.one('SELECT * FROM media_assets WHERE id = ?', dupId) : null;
      }
      if (a) { if (!have.length) db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ? AND is_cover = 0', a.id); break; }
    }
  }
  if (!a) return null;
  if (THREADS_IMG(a)) return a.id;
  // WebP·큰 사진 → Threads 규격 JPEG (폭 1440 이하)
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cmt-img-'));
  try {
    const out = await require('./linkimport').threadsImage(assets.readFile(a), dir, 0);
    const j = await assets.saveBuffer({ ownerId: p.owner_id, productId: p.product_id, buffer: out.buf, kind: 'original_image', sourceType: 'coupang', rights: 'supplier', rightsNote: `쿠팡파트너스 상품 이미지 (${tag}) · 첫 댓글용 JPEG`, allowDuplicate: true });
    db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ? AND is_cover = 0', j.id);
    return THREADS_IMG(j) ? j.id : null;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function doComment(p) {
  if (!p.comment_text || p.comment_id) { setState(p.id, { publication_status: 'published' }); return; }
  const c = p.platform_container_ids;
  // 다음 단계 시각 전이면 아무것도 하지 않음 (본문 게시 직후 대기 · 컨테이너 처리 대기 · 재시도 간격)
  if (c.comment_next && Date.now() < Date.parse(c.comment_next)) return;
  try {
    const acct = p.acct !== undefined ? p.acct : (p.account_id ? accounts.resolve(p.owner_id, p.account_id) : null);
    if (c.comment) {
      // 이미 만든 댓글 컨테이너: 처리 상태 확인 (오류·만료·사라졌으면 새로 만들고, 이미 게시됐으면 중복 게시하지 않음)
      let st = null;
      try { st = await threads.containerStatus(p.owner_id, c.comment, acct); } catch (e) { if (!notFound(e)) throw e; }
      if (st?.status === 'PUBLISHED') {
        setState(p.id, { comment_id: c.comment, publication_status: 'published', last_error_code: null, last_error_message: null });
        return;
      }
      if (!st || st.status === 'ERROR' || st.status === 'EXPIRED') {
        // 사진 댓글을 Threads가 처리하지 못했으면 다음엔 글자만 (같은 오류 반복 방지)
        if (st?.status === 'ERROR' && c.comment_image) { c.comment_image_failed = `${st.error_message || 'ERROR'}`.slice(0, 200); delete c.comment_image; }
        delete c.comment;
      } else if (st.status !== 'FINISHED') {
        c.comment_next = later(COMMENT.checkMs);
        setState(p.id, { platform_container_ids: c, publication_status: 'publishing' });
        return;
      }
    }
    if (!c.comment) {
      // 본문 사진을 붙여 링크 미리보기 카드가 생기지 않게 (사진을 못 구하면 글자만)
      if (c.comment_image === undefined && !c.comment_image_failed) {
        try { c.comment_image = await commentImage(p); } catch (e) { logError(p.owner_id, 'publish', e, { publication_id: p.id, step: 'comment_image' }); c.comment_image = null; }
      }
      // 예전 양식의 안내 줄("👇👇 영상 속 제품과 비슷한 상품 👇👇" 등)이 남아 있으면 빼고 올림
      // 스레드 첫 댓글은 스레드 채널 링크(buyerthread)로 (기존 상품은 발행 전에 채널 링크를 만들어 바꾼다)
      const aff = db.J(db.one('SELECT affiliate FROM products WHERE id = ?', p.product_id)?.affiliate, {});
      const text = channelLinks.swapLink(writer.stripLegacyCommentLines(p.comment_text), aff, 'threads');
      const params = c.comment_image
        ? { media_type: 'IMAGE', image_url: mediaUrl(c.comment_image), text, reply_to_id: p.platform_post_id }
        : { media_type: 'TEXT', text, reply_to_id: p.platform_post_id };
      c.comment = await threads.createContainer(p.owner_id, params, acct);
      c.comment_next = later(COMMENT.checkMs); // 처리될 시간을 두고 다음 차례에 상태 확인 후 게시
      setState(p.id, { platform_container_ids: c, publication_status: 'publishing' });
      return;
    }
    const commentId = await threads.publish(p.owner_id, c.comment, acct);
    setState(p.id, { comment_id: commentId, publication_status: 'published', last_error_code: null, last_error_message: null });
  } catch (e) {
    logError(p.owner_id, 'publish', e, { publication_id: p.id, step: 'comment', tries: (c.comment_tries || 0) + 1 });
    c.comment_tries = (c.comment_tries || 0) + 1;
    const detail = `${e.message}${e.detail ? ` (${e.detail})` : ''}`;
    if (COMMENT_RETRYABLE.includes(e.code) && c.comment_tries < COMMENT.tries) {
      if (notFound(e)) delete c.comment; // 컨테이너가 준비되지 않았거나 사라짐 → 다음에 새로 만듦
      const min = COMMENT.backoffMin[Math.min(c.comment_tries - 1, COMMENT.backoffMin.length - 1)];
      c.comment_next = later(min * 60000);
      setState(p.id, { platform_container_ids: c, publication_status: 'publishing', last_error_code: e.code, last_error_message: `댓글 등록 대기 중: ${min}분 뒤 자동으로 다시 시도해요 (${c.comment_tries}/${COMMENT.tries - 1}회). 마지막 응답: ${detail}` });
      return;
    }
    setState(p.id, { platform_container_ids: c, publication_status: 'comment_failed', last_error_code: e.code, last_error_message: `댓글 등록 실패: ${detail}` });
  }
}

function retry(ownerId, id) {
  const p = getOwned(ownerId, id);
  if (p.publication_status === 'failed') setState(id, { publication_status: 'scheduled', scheduled_at: db.now() });
  else if (p.publication_status === 'comment_failed') {
    const c = p.platform_container_ids;
    delete c.comment_tries; delete c.comment_next;
    setState(id, { publication_status: 'publishing', platform_container_ids: c });
  }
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
  const re = require('./reupload');
  if (p.publication_status !== 'scheduled' && p.publication_status !== 'failed') throw new AppError('CONFLICT', { message: '게시가 시작된 예약은 취소할 수 없습니다.' });
  // 삭제 후 다시 올리기를 기다리는 중(예전 게시물을 아직 안 지움): 취소 = 원래대로 되돌리기 (함께 다시 올리던 인스타그램·페이스북도)
  const back = re.restore(ownerId, id);
  if (back.includes('threads')) return decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', id));
  setState(id, { publication_status: 'cancelled' });
  require('./crosspost').cancelFor(id); // 함께 올릴 인스타그램·페이스북도 취소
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

// ── 예약한 글 고치기 (예약 관리 화면): 미디어·본문·댓글·쿠팡 링크 ──
const EDITABLE = ['scheduled', 'failed']; // 게시 전 (게시 실패는 고친 뒤 재시도)
const COUPANG_LINK = /https?:\/\/(?:link\.coupang\.com|coupa\.ng)\/[^\s"'<>)\]]+/g;
/** 이 예약 글에 들어 있는 쿠팡파트너스 링크 (댓글 → 본문 → 상품 링크 순) */
function jobLink(job, p) {
  return String(job.comment_text || '').match(COUPANG_LINK)?.[0] || String(job.post_text || '').match(COUPANG_LINK)?.[0] || db.J(p?.affiliate, {}).shorten_url || null;
}
/** 고칠 수 있는 항목: 예약됨·게시 실패 → 전부, 게시 완료·댓글 실패 → 댓글·쿠팡 링크만 */
function editableParts(job) {
  if (job.platform_post_id) return job.publication_status === 'comment_failed' ? ['comment', 'link'] : [];
  return EDITABLE.includes(job.publication_status) ? ['media', 'post', 'comment', 'link', 'time', 'account', 'bgm'] : [];
}

/** 이 예약 글을 쓴 사람이 상품을 실제로 써 봤는지 (예약 때 값, 예전 예약은 상품 초안 값) */
const usedOf = (job, p) => (job.actually_used != null ? !!job.actually_used : !!db.J(p.draft, {}).actually_used);

/** 예약 고치기 화면용: 지금 내용 + 고를 수 있는 이 상품의 미디어 */
function editInfo(ownerId, id) {
  const job = getOwned(ownerId, id);
  const p = products.getOwned(job.product_id, ownerId);
  const media = assets.listForProduct(p.id, ownerId)
    .filter((a) => a.kind !== 'scene_ref' && assets.POSTABLE_RIGHTS.includes(a.rights_status) && a.validation_status !== 'fail' && (!a.ai_generated || ['pass', 'approved'].includes(a.validation_status)))
    .map((a) => ({ id: a.id, asset_type: a.asset_type, kind: a.kind, thumb_url: a.thumb_url, duration: a.duration, ai_generated: !!a.ai_generated, width: a.width, height: a.height, frame_of: a.frame_of || null }));
  job.platforms = require('./crosspost').childrenOf([job.id]).get(job.id) || []; // 함께 올리는 인스타그램·페이스북
  return {
    publication: job, parts: editableParts(job), product: { id: p.id, title: p.title }, media, link: jobLink(job, p), actually_used: usedOf(job, p),
    link_mode: require('./linkimport').canImport(p), max_post: writer.MAX_POST,
  };
}

/**
 * 예약한 글 고치기. 바꾼 항목만 보내면 된다 { media_asset_ids, post_text, comment_text, link_url }.
 * 예약할 때와 같은 검사(미디어 권리·검수, 광고 표시·링크, 써 보지 않은 경험)를 다시 하고,
 * 미디어·본문을 바꾸면 만들어 둔 Threads 컨테이너를 버리고 게시할 때 새로 만든다.
 */
async function edit(ownerId, id, patch = {}) {
  const job = getOwned(ownerId, id);
  const parts = editableParts(job);
  const want = [['media', patch.media_asset_ids ?? (patch.video_title !== undefined ? patch.video_title : patch.video_title_style ?? patch.video_title_platforms)], ['post', patch.post_text ?? patch.actually_used], ['comment', patch.comment_text], ['link', patch.link_url],
    ['time', patch.scheduled_at], ['account', patch.account_id ?? undefined], ['bgm', patch.bgm_mode ?? patch.bgm_track_id ?? patch.mute]].filter(([, v]) => v !== undefined).map(([k]) => k);
  if (!want.length) throw new AppError('VALIDATION', { message: '바꿀 내용이 없어요.' });
  if (!parts.length) throw new AppError('CONFLICT', { message: '이미 게시가 시작된 글은 고칠 수 없어요.' });
  const blocked = want.filter((k) => !parts.includes(k));
  if (blocked.length) throw new AppError('CONFLICT', { message: '이미 Threads에 올라간 글이라 댓글·쿠팡 링크만 고칠 수 있어요.' });
  if (job.lock_until && job.lock_until > db.now()) throw new AppError('CONFLICT', { message: '지금 게시를 처리하는 중이에요. 잠시 후 다시 시도해 주세요.' });
  const p = products.getOwned(job.product_id, ownerId);
  const warnings = [];
  let ids = job.media_asset_ids;
  let post = job.post_text;
  let comment = job.comment_text || '';
  let link = jobLink(job, p);
  let when = null;
  if (patch.scheduled_at !== undefined) {
    const t = new Date(patch.scheduled_at);
    if (!patch.scheduled_at || Number.isNaN(t.getTime())) throw new AppError('VALIDATION', { message: '예약 시간이 올바르지 않아요.' });
    when = t.toISOString();
  }
  let accountId = job.account_id;
  if (patch.account_id != null && Number(patch.account_id) !== job.account_id) accountId = accounts.getOwned(ownerId, Number(patch.account_id)).id;
  if (patch.media_asset_ids !== undefined) {
    if (!Array.isArray(patch.media_asset_ids)) throw new AppError('VALIDATION', { message: '미디어 목록이 올바르지 않아요.' });
    ids = videoFirst(ownerId, patch.media_asset_ids.map(Number));
  }
  let hasAi = false;
  if (!job.platform_post_id) { // 이미 올라간 글(댓글만 고침)은 미디어를 다시 보지 않음
    const gone = ids.filter((x) => !db.one('SELECT id FROM media_assets WHERE id = ? AND deleted_at IS NULL', x));
    if (gone.length) throw new AppError('VALIDATION', { message: `예약에 넣은 미디어(#${gone.join(', #')})가 지워졌어요.`, hint: '"미디어 변경"에서 다시 골라 주세요.' });
    hasAi = checkMedia(ownerId, p, ids);
  }
  if (patch.post_text !== undefined) {
    post = String(patch.post_text || '').replace(/\r\n?/g, '\n').trim();
    if (!post) throw new AppError('VALIDATION', { message: '본문이 비어 있어요.' });
  }
  if (patch.comment_text !== undefined) comment = writer.stripLegacyCommentLines(String(patch.comment_text || '').replace(/\r\n?/g, '\n').trim());
  if (patch.link_url !== undefined) {
    const coupang = require('../providers/coupang');
    let r;
    try { r = await coupang.readLink(patch.link_url); } catch (e) {
      throw new AppError('PROVIDER_NETWORK', { provider: 'coupang', message: '쿠팡 링크를 열어 보지 못했어요.', hint: '잠시 후 다시 시도해 주세요.', detail: e.message });
    }
    if (!r || !r.partner) throw new AppError('VALIDATION', { message: '쿠팡파트너스에서 만든 링크를 넣어 주세요.', hint: '예: https://link.coupang.com/a/abc123 (쿠팡 상품 주소는 수익이 잡히지 않아요)' });
    if (!r.productId) throw new AppError('VALIDATION', { message: '이 링크에서 쿠팡 상품 번호를 찾지 못했어요.', hint: '상품 페이지로 가는 링크인지 확인해 주세요. 검색 결과·기획전 링크는 쓸 수 없어요.' });
    if (!r.lptag) throw new AppError('VALIDATION', { message: '파트너스 태그가 없는 링크예요. 이 링크로는 수익이 잡히지 않아요.', hint: '쿠팡파트너스 사이트에서 만든 상품 링크를 넣어 주세요.' });
    const old = link;
    const has = (t) => old && String(t || '').includes(old);
    if (!has(comment) && !has(post)) throw new AppError('VALIDATION', { message: '글에서 바꿀 쿠팡 링크를 찾지 못했어요.', hint: '"댓글 변경"에서 링크를 직접 넣어 주세요.' });
    const swap = (t) => String(t || '').split(old).join(r.url);
    comment = swap(comment);
    post = swap(post);
    link = r.url;
    const li = require('./linkimport');
    const mine = li.myLptag(ownerId);
    const theirs = String(r.lptag || '').match(/^AF\d+/i)?.[0]?.toUpperCase() || null;
    if (mine && theirs && mine !== theirs) warnings.push(`이 링크의 파트너스 태그(${theirs})가 연결된 쿠팡파트너스 API 계정의 태그와 달라요. 다른 계정에서 만든 링크면 수익이 이 계정으로 잡히지 않아요.`);
    const cpid = String(db.J(p.affiliate, {}).coupang_product_id || db.J(p.affiliate, {}).original_url?.match?.(/\/vp\/products\/(\d+)/)?.[1] || '');
    if (cpid && cpid !== String(r.productId)) warnings.push(`이 상품에 연결된 쿠팡 상품(${cpid})과 다른 상품(${r.productId})의 링크예요. 성과 메뉴의 쿠팡 클릭은 상품에 연결된 쿠팡 상품 기준으로 모여요.`);
  }
  const used = patch.actually_used !== undefined ? !!patch.actually_used : usedOf(job, p);
  // 영상 BGM 선택 (2026-12-17)
  const bgm = bgmPatch(ownerId, patch);
  const bgmChanged = !!bgm && (bgm.mode !== (job.bgm_mode || 'auto') || (bgm.trackId || null) !== (job.bgm_track_id || null));
  // 무음 체크 (2026-12-19): 보내지 않으면 그대로, 바꾸면 컨테이너를 버리고 무음/원래 소리 사본으로 새로 만듦
  const muteChanged = patch.mute !== undefined && !!patch.mute !== !!job.mute;
  const v = writer.validateDraft({ post_text: post, comment_text: comment, actually_used: used, link_url: link, hasAiMedia: hasAi, reviews: require('./reviews').usedFor(p), key_points: keyPointsOf(p) });
  if (!v.ok) {
    const first = v.issues[0];
    throw new AppError(first.code, { message: first.message, detail: v.issues.slice(1).map((i) => i.message).join(' / ') || undefined });
  }
  const changes = {};
  const c = job.platform_container_ids || {};
  const mediaChanged = ids.join(',') !== job.media_asset_ids.join(',');
  // 영상 타이틀 (2026-12-16): 세 플랫폼 같은 문구·스타일 · 플랫폼별 ON/OFF (2026-12-18)
  // 바뀌면 만들어 둔 영상 사본·컨테이너를 버리고 새로 만든다
  const anyTitlePatch = patch.video_title !== undefined || patch.video_title_style !== undefined || patch.video_title_platforms !== undefined;
  const title = anyTitlePatch ? titlePatch({ video_title: patch.video_title, video_title_style: patch.video_title_style, video_title_platforms: patch.video_title_platforms }) : null;
  const vt = require('./videotitle');
  const titleTextChanged = !!title && patch.video_title !== undefined && title.title !== (job.video_title ?? null);
  const titleStyleChanged = !!title && patch.video_title_style !== undefined && (title.style ? db.S(title.style) : null) !== (job.video_title_style ?? null);
  const curFlags = vt.platformsOf(job);
  const titleFlagsChanged = !!title?.platforms && vt.PLATFORMS.some((k) => title.platforms[k] !== curFlags[k]);
  const titleChanged = titleTextChanged || titleStyleChanged || titleFlagsChanged;
  if (titleChanged) {
    const t = { platform_container_ids: {} };
    if (titleTextChanged) t.video_title = title.title;
    if (titleStyleChanged) t.video_title_style = title.style ? db.S(title.style) : null;
    if (titleFlagsChanged) t.video_title_platforms = db.S(title.platforms);
    Object.assign(changes, t);
  }
  if (bgmChanged) Object.assign(changes, { bgm_mode: bgm.mode, bgm_track_id: bgm.trackId, platform_container_ids: {} });
  if (muteChanged) Object.assign(changes, { mute: patch.mute ? 1 : 0, platform_container_ids: {} });
  // 미디어·본문 글자(본문에 링크가 있어 링크만 바꾼 경우 포함)·게시 계정이 바뀌면 컨테이너도 새로
  if (mediaChanged || post !== job.post_text || accountId !== job.account_id) {
    const dedupe = dedupeKey(ownerId, p.id, ids, post, accountId);
    const dup = db.one('SELECT * FROM publication_jobs WHERE dedupe_key = ? AND id != ?', dedupe, id);
    if (dup) {
      if (dup.publication_status !== 'cancelled') throw new AppError('CONFLICT', { message: '같은 내용의 예약이 이미 있어요.', detail: `예약 #${dup.id}` });
      db.run('DELETE FROM platform_posts WHERE publication_id = ?', dup.id);
      db.run('DELETE FROM publication_jobs WHERE id = ?', dup.id);
    }
    Object.assign(changes, { media_asset_ids: db.S(ids), post_text: post, dedupe_key: dedupe, platform_container_ids: {} });
    if (accountId !== job.account_id) changes.account_id = accountId;
  }
  if (when && when !== job.scheduled_at) changes.scheduled_at = when;
  // 게시 실패한 글을 시간까지 정해 고치면 다시 예약 상태로
  if (when && job.publication_status === 'failed') Object.assign(changes, { scheduled_at: when, publication_status: 'scheduled', last_error_code: null, last_error_message: null });
  if (comment !== (job.comment_text || '')) {
    changes.comment_text = comment || null;
    if (!changes.platform_container_ids) { // 댓글만 바꿈: 만들어 둔 댓글 컨테이너만 버림 (본문 사진은 그대로)
      delete c.comment; delete c.comment_next; delete c.comment_tries;
      changes.platform_container_ids = c;
    }
  }
  if (patch.actually_used !== undefined && (job.actually_used == null || !!job.actually_used !== used)) changes.actually_used = used ? 1 : 0;
  // 전체 수정을 저장하면 상품 작업 화면의 "예약 글 수정 중" 표시를 끈다
  if (patch.finish_full_edit && Number(db.J(p.draft, {}).editing_publication_id) === job.id) products.patch(ownerId, p.id, { draft: { editing_publication_id: null } });
  if (!Object.keys(changes).length) return { publication: job, warnings, changed: [] };
  setState(id, changes);
  if (titleChanged && title.style) {
    const igRow = db.one("SELECT account_id FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", id);
    if (igRow?.account_id) require('./social').rememberReelStyle(igRow.account_id, title.style);
  }
  if (mediaChanged || titleChanged || bgmChanged || muteChanged) require('./crosspost').resetFor(id); // 인스타그램·페이스북도 바뀐 미디어·타이틀·BGM·무음으로 새로 만듦
  console.log(`[publish] 예약 고침 #${id} (상품 #${p.id}): ${want.join(', ')}`);
  return { publication: decorate(db.one('SELECT * FROM publication_jobs WHERE id = ?', id)), warnings, changed: want };
}

/**
 * 전체 수정: 이 예약 글(본문·댓글·미디어·계정·실사용 여부)을 상품 작업 화면으로 불러온다.
 * 작업 화면에서 고친 뒤 발행 단계의 "수정 저장"은 새 예약을 만들지 않고 이 예약을 바꾼다(edit).
 */
function loadIntoProduct(ownerId, id) {
  const job = getOwned(ownerId, id);
  if (!editableParts(job).includes('post')) throw new AppError('CONFLICT', { message: '이미 게시가 시작된 글은 전체 수정할 수 없어요.' });
  const p = products.getOwned(job.product_id, ownerId);
  const ids = job.media_asset_ids.filter((x) => db.one('SELECT id FROM media_assets WHERE id = ? AND product_id = ? AND deleted_at IS NULL', x, p.id));
  // 작업 화면의 미디어 선택·순서를 이 예약 글과 같게
  db.run('UPDATE media_assets SET include_in_post = 0 WHERE product_id = ? AND deleted_at IS NULL', p.id);
  ids.forEach((x, i) => db.run('UPDATE media_assets SET include_in_post = 1, sort_order = ? WHERE id = ?', -1000 + i, x));
  const used = usedOf(job, p);
  const hasAi = ids.some((x) => db.one('SELECT ai_generated FROM media_assets WHERE id = ?', x)?.ai_generated);
  const v = writer.validateDraft({ post_text: job.post_text, comment_text: job.comment_text || '', actually_used: used, link_url: jobLink(job, p), hasAiMedia: hasAi, reviews: require('./reviews').usedFor(p), key_points: keyPointsOf(p) });
  products.patch(ownerId, p.id, {
    draft: { post_text: job.post_text, comment_text: job.comment_text || '', actually_used: used, validation: v, editing_publication_id: job.id },
    ...(job.account_id ? { options: { account_id: job.account_id } } : {}),
  });
  console.log(`[publish] 예약 #${job.id} 전체 수정 시작 (상품 #${p.id})`);
  return { product_id: p.id, publication: job, missing_media: job.media_asset_ids.length - ids.length };
}

/** 미리보기: Threads에 올라갔을 때 모습 (본문·미디어 순서·첫 댓글·댓글에 붙는 사진) */
function previewInfo(ownerId, id) {
  const job = getOwned(ownerId, id);
  const p = products.getOwned(job.product_id, ownerId);
  const vt = require('./videotitle');
  const vmedia = vt.mediaPlan(job); // 플랫폼별 미디어 구성 (영상 1 + 사진 1 / 인스타그램 영상만)
  // 플랫폼별 영상 타이틀 (2026-12-18): 끈 플랫폼은 빈 문구 → 미리보기에도 그 플랫폼만 타이틀이 빠진다
  const flags = vt.platformsOf(job);
  const igKid = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", job.id);
  const platformTitles = {};
  for (const platform of vt.PLATFORMS) {
    const t = vt.plan(job, { platform, ig: platform === 'instagram' ? igKid : null });
    platformTitles[platform] = { title: t.title || '', style: t.style || null, source: t.source, on: flags[platform] };
  }
  // 게시할 계정: 예약에 정한 계정, 없으면 게시할 때 쓰는 기본 계정
  let acct = job.account_id ? db.one('SELECT username, label FROM threads_accounts WHERE id = ?', job.account_id) : null;
  const byDefault = !acct;
  if (!acct) acct = db.one('SELECT username, label FROM threads_accounts WHERE owner_id = ? ORDER BY is_default DESC, id LIMIT 1', ownerId) || null; // accounts.resolve 와 같은 순서
  const rows = job.media_asset_ids.map((x) => db.one('SELECT * FROM media_assets WHERE id = ? AND owner_id = ?', x, ownerId)).filter(Boolean);
  const one = (a) => ({ id: a.id, asset_type: a.asset_type, thumb_url: assets.decorate(a).thumb_url, url: `/api/assets/${a.id}/file`, width: a.width, height: a.height, duration: a.duration, ai_generated: !!a.ai_generated, deleted: !!a.deleted_at });
  const mediaOf = (ids) => ids.map((x) => db.one('SELECT * FROM media_assets WHERE id = ? AND owner_id = ?', x, ownerId)).filter(Boolean).map(one);
  const media = rows.map(one);
  // 첫 댓글에 붙는 사진 (게시할 때 commentImage 와 같은 순서, 미리보기라 새로 만들지는 않음)
  let commentImg = null;
  const made = job.platform_container_ids?.comment_image;
  const live = rows.filter((a) => !a.deleted_at);
  const img = live.filter((a) => a.asset_type === 'image').sort((x, y) => (y.is_cover ? 1 : 0) - (x.is_cover ? 1 : 0))[0];
  const vid = live.find((a) => a.asset_type === 'video');
  if (made) commentImg = { url: `/api/assets/${made}/file`, note: '첫 댓글 아래에 함께 올라가는 사진' };
  else if (img) commentImg = { url: assets.decorate(img).thumb_url, note: '본문 사진이 첫 댓글 아래에 함께 올라가요 (링크 미리보기 카드 없이)' };
  else if (vid) commentImg = { url: assets.decorate(vid).thumb_url, note: '본문 영상의 첫 장면이 첫 댓글 아래에 함께 올라가요 (링크 미리보기 카드 없이)' };
  else if (!rows.length) {
    const cand = p.matched_candidate_id ? db.one('SELECT image FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
    if (cand?.image) commentImg = { url: cand.image, note: '쿠팡 상품 사진이 첫 댓글 아래에 함께 올라가요' };
  }
  return {
    id: job.id, product_title: p.title, username: acct?.username || null, account_label: acct?.label || null, account_default: byDefault && !!acct,
    post_text: job.post_text, comment_text: writer.stripLegacyCommentLines(job.comment_text || ''), media, comment_image: commentImg,
    scheduled_at: job.scheduled_at, status: job.publication_status, status_label: job.status_label, link: jobLink(job, p), permalink: job.permalink || null,
    // 공통 영상 타이틀 (영상 내내) · 플랫폼별 게시 미디어 (영상 1 + 사진 1, 인스타그램은 영상만)
    video_title: platformTitles.threads.title, video_title_style: platformTitles.threads.style, video_title_source: platformTitles.threads.source,
    video_title_platforms: flags, platform_titles: platformTitles, // 플랫폼별 타이틀 적용 상태 (2026-12-18)
    bgm: require('./bgm').summary(job), mute: !!job.mute,
    platform_media: { threads: mediaOf(vmedia.threads), instagram: mediaOf(vmedia.instagram), facebook: mediaOf(vmedia.facebook) },
    // 인스타그램·페이스북만 다시 올리며 미디어·본문을 바꿨으면 그 플랫폼 미리보기는 그것으로
    platforms: (require('./crosspost').childrenOf([job.id]).get(job.id) || []).map((k) => (k.media_asset_ids ? { ...k, media: mediaOf(db.J(k.media_asset_ids, [])) } : k)),
  };
}

function getOwned(ownerId, id) {
  const p = db.one('SELECT * FROM publication_jobs WHERE id = ?', id);
  if (!p || p.owner_id !== ownerId) throw new AppError('NOT_FOUND');
  return decorate(p);
}

function list(ownerId) {
  const rows = db.all(`SELECT pj.*, p.title AS product_title, ta.username AS account_username, ta.label AS account_label FROM publication_jobs pj JOIN products p ON p.id = pj.product_id
      LEFT JOIN threads_accounts ta ON ta.id = pj.account_id WHERE pj.owner_id = ? ORDER BY pj.scheduled_at DESC LIMIT 200`, ownerId).map(decorate);
  // 함께 올리는 인스타그램·페이스북 상태
  const kids = require('./crosspost').childrenOf(rows.map((x) => x.id));
  const bgm = require('./bgm');
  for (const x of rows) { x.platforms = kids.get(x.id) || []; x.bgm = bgm.summary(x); delete x.replaced; }
  return rows;
}

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const due = db.all(`SELECT id FROM publication_jobs WHERE publication_status IN ('scheduled','publishing','waiting_media') AND scheduled_at <= ? AND (lock_until IS NULL OR lock_until < ?) ORDER BY scheduled_at LIMIT 5`, db.now(), db.now());
    // 예약 여러 건을 동시에 진행 (한 건의 인코딩·업로드·대기가 다른 건을 막지 않게)
    await Promise.allSettled(due.map(async ({ id }) => {
      db.run('UPDATE publication_jobs SET lock_until = ? WHERE id = ?', new Date(Date.now() + 3 * 60000).toISOString(), id);
      try { await process(id); } finally { db.run('UPDATE publication_jobs SET lock_until = NULL WHERE id = ?', id); }
    }));
  } finally {
    ticking = false;
  }
}

module.exports = { commentImage, COMMENT, videoFirst, checkMedia, dedupeKey, usedOf, schedule, edit, editInfo, editableParts, jobLink, loadIntoProduct, previewInfo, process, retry, resolveVerify, cancel, reschedule, list, getOwned, tick, STATUS_LABEL, decorate };
