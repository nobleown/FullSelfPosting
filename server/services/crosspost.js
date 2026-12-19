'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../db');
const config = require('../config');
const sec = require('../security');
const settings = require('../settings');
const ig = require('../providers/instagram');
const fb = require('../providers/facebook');
const assets = require('./assets');
const social = require('./social');
const igcaption = require('./igcaption');
const reeltitle = require('./reeltitle');
const reelhook = require('./reelhook');
const videotitle = require('./videotitle');
const channelLinks = require('./channel-links');
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * 인스타그램·페이스북 동시 게시 (사용자 요청 2026-12-15, 미디어 통일 2026-12-16)
 * Threads 예약(publication_jobs) 하나에 플랫폼마다 platform_posts 한 줄이 붙는다.
 * 미디어·예약 시간·쿠팡 링크는 게시할 때 Threads 예약에서 그대로 읽어 온다 (예약 고치기·시간 변경이 자동으로 따라옴).
 *  - 공통 영상: 세 플랫폼이 videotitle.js 가 만든 "타이틀을 영상 내내 넣은 사본" 하나를 같이 쓴다 (2026-12-16).
 *  - 미디어 구성: 인스타그램은 영상만(릴스) · 스레드·페이스북은 영상 1 + 사진 1.
 *    페이스북 페이지 API 는 한 게시물에 영상과 사진을 함께 올릴 수 없어서(Meta 제약), 영상은 게시물로 올리고
 *    사진 1장은 첫 댓글에 사진으로 붙인다 (/comments attachment_url) — 링크는 그 댓글 본문에 그대로.
 *  - 페이스북 페이지: Threads 와 같은 본문 + 첫 댓글(쿠팡파트너스 링크·광고 표시)
 *  - 인스타그램: 인스타그램용 본문(고정 문구 + 프로필링크 번호) + 고정 댓글. 링크는 인포크(DM·프로필링크)로
 *    영상이 있으면 릴스, 없으면 사진(여러 장이면 캐러셀 최대 10장, JPEG·인스타그램 비율로 맞춤)
 * Threads 게시가 실패해도 다른 플랫폼은 따로 진행한다. Threads 예약을 취소하면 함께 취소된다.
 */
const PLATFORMS = ['instagram', 'facebook'];
const LABEL = social.LABEL;
const ACTIVE = ['scheduled', 'publishing', 'waiting_media'];
const STATUS_LABEL = {
  scheduled: '예약됨', publishing: '게시 중', waiting_media: '미디어 처리 대기', published: '게시 완료', comment_failed: '게시 완료·댓글 실패',
  failed: '게시 실패', verify_needed: '게시 여부 확인 필요', cancelled: '예약 취소',
};
const COMMENT = { waitMs: 30000, checkMs: 15000, tries: 6, backoffMin: [1, 2, 5, 10, 30] };
const RETRYABLE = ['PROVIDER_BAD_REQUEST', 'PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'PROVIDER_NETWORK', 'PROVIDER_RATE_LIMITED', 'PROVIDER_BAD_RESPONSE'];
const IG_CAROUSEL_MAX = 10;
const FB_PHOTOS_MAX = 10;
const later = (ms) => new Date(Date.now() + ms).toISOString();
const mediaUrl = (assetId) => `${config.publicBaseUrl}/m/${sec.signMediaToken(assetId, 24 * 3600)}`;

function decorate(r) {
  if (!r) return r;
  return { ...r, containers: db.J(r.containers, {}), platform_label: LABEL[r.platform], ...(r.platform === 'instagram' ? { reel_title: reelTitleFor(r), reel_title_style: reelStyleFor(r) } : {}), reupload: require('./reupload').state(r), status_label: r.status === 'publishing' && r.platform_post_id ? '게시 완료·댓글 등록 중' : STATUS_LABEL[r.status] || r.status };
}
function setState(id, patch) {
  const sets = []; const vals = [];
  for (const [k, v] of Object.entries(patch)) { sets.push(`${k} = ?`); vals.push(k === 'containers' ? db.S(v) : v); }
  sets.push('updated_at = ?'); vals.push(db.now());
  db.run(`UPDATE platform_posts SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
}
const rowOf = (id) => decorate(db.one('SELECT * FROM platform_posts WHERE id = ?', id));
function getOwned(ownerId, id) {
  const r = db.one('SELECT * FROM platform_posts WHERE id = ?', id);
  if (!r || r.owner_id !== ownerId) throw new AppError('NOT_FOUND');
  return decorate(r);
}

// ── 예약 ──
/**
 * 예약 전에 검사만 (Threads 예약을 만들기 전에 실패해야 반쪽 예약이 생기지 않음).
 * targets: { instagram: { account_id, caption }, facebook: { account_id } } — 빠진 플랫폼은 올리지 않음
 */
function prepare(ownerId, p, ids, targets = {}, { actually_used = false, hasAi = false } = {}) {
  const plan = [];
  for (const platform of PLATFORMS) {
    const t = targets?.[platform];
    if (!t || t.enabled === false) continue;
    if (!t.account_id) throw new AppError('VALIDATION', { message: `${LABEL[platform]} 계정을 골라 주세요.` });
    const acct = social.getOwned(ownerId, Number(t.account_id));
    if (acct.platform !== platform) throw new AppError('VALIDATION', { message: `${LABEL[platform]} 계정이 아니에요.` });
    if (platform === 'instagram') {
      if (!ids.length) throw new AppError('VALIDATION', { message: '인스타그램은 사진이나 영상이 있어야 올릴 수 있어요.', hint: '미디어를 고르거나 인스타그램 체크를 꺼 주세요.' });
      const caption = String(t.caption || '').replace(/\r\n?/g, '\n').trim();
      const v = igcaption.validate(caption, { actuallyUsed: !!actually_used, hasAi });
      if (!v.ok) throw new AppError(v.issues[0].code, { message: v.issues[0].message, detail: v.issues.slice(1).map((i) => i.message).join(' / ') || undefined });
      // 영상 타이틀(세 플랫폼 공통): 문자열이면 그대로(빈 문자열 = 넣지 않음), 보내지 않으면 자동
      const videoTitle = typeof t.video_title === 'string' ? reeltitle.clean(t.video_title) : null;
      // 스타일(위치·색·글꼴): 보내지 않으면 이 계정에 마지막으로 쓴 스타일
      const titleStyle = t.video_title_style ? reeltitle.style(t.video_title_style, acct.settings?.reel_title_style) : null;
      plan.push({ platform, account_id: acct.id, caption, comment_text: igcaption.commentText(acct.settings), video_title: videoTitle, video_title_style: titleStyle });
    } else {
      plan.push({ platform, account_id: acct.id });
    }
  }
  return plan;
}

/** Threads 예약을 만든 뒤: 플랫폼 게시 줄 만들기 (인스타그램은 이때 프로필링크 번호를 받아 본문에 넣는다) */
function create(ownerId, job, plan) {
  const out = [];
  for (const x of plan) {
    db.run('DELETE FROM platform_posts WHERE publication_id = ? AND platform = ?', job.id, x.platform);
    let caption = x.caption || null;
    let linkNo = null;
    let comment = x.comment_text || null;
    if (x.platform === 'instagram') {
      linkNo = social.takeLinkNo(x.account_id);
      caption = igcaption.setLinkNo(caption, linkNo);
      if (comment) comment = igcaption.setLinkNo(comment, linkNo); // 고정 댓글의 프로필링크 번호도
    }
    const ig = x.platform === 'instagram';
    if (ig && x.video_title_style) social.rememberReelStyle(x.account_id, x.video_title_style);
    const r = db.run(`INSERT INTO platform_posts (owner_id, publication_id, product_id, platform, account_id, caption, comment_text, link_no, inpock_status, video_title, video_title_style)
                      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, ownerId, job.id, job.product_id, x.platform, x.account_id, caption, comment, linkNo, ig ? 'todo' : null, ig ? x.video_title ?? null : null,
                      ig && x.video_title_style ? db.S(x.video_title_style) : null);
    out.push(rowOf(r.lastInsertRowid));
  }
  if (out.length) console.log(`[publish] 예약 #${job.id} 함께 올리기: ${out.map((x) => `${LABEL[x.platform]}${x.link_no ? `(프로필링크 ${x.link_no})` : ''}`).join(', ')}`);
  return out;
}

/** Threads 예약들에 붙은 플랫폼 게시 (예약 목록용) */
function childrenOf(pubIds) {
  if (!pubIds.length) return new Map();
  const rows = db.all(`SELECT pp.*, sa.username AS account_username, sa.name AS account_name, sa.label AS account_label FROM platform_posts pp
      LEFT JOIN social_accounts sa ON sa.id = pp.account_id WHERE pp.publication_id IN (${pubIds.map(() => '?').join(',')}) ORDER BY pp.platform`, ...pubIds);
  const m = new Map();
  for (const r of rows) {
    const d = decorate(r);
    delete d.containers;
    delete d.replaced;
    if (!m.has(r.publication_id)) m.set(r.publication_id, []);
    m.get(r.publication_id).push(d);
  }
  return m;
}

/** Threads 예약을 취소하면 함께 취소 (이미 올라간 건 그대로) */
function cancelFor(pubId) {
  db.run(`UPDATE platform_posts SET status = 'cancelled', inpock_status = CASE WHEN inpock_status = 'todo' THEN 'cancelled' ELSE inpock_status END, updated_at = ?
          WHERE publication_id = ? AND status IN ('scheduled','failed')`, db.now(), pubId);
}
/** Threads 예약의 미디어를 바꾸면 만들어 둔 컨테이너를 버림 (게시 전만) */
function resetFor(pubId) {
  db.run("UPDATE platform_posts SET containers = '{}', updated_at = ? WHERE publication_id = ? AND platform_post_id IS NULL AND status IN ('scheduled','failed')", db.now(), pubId);
}

function cancel(ownerId, id) {
  const r = getOwned(ownerId, id);
  if (!['scheduled', 'failed'].includes(r.status)) throw new AppError('CONFLICT', { message: '게시가 시작된 건 취소할 수 없어요.' });
  // 삭제 후 다시 올리기를 기다리는 중(예전 게시물을 아직 안 지움): 취소 = 원래대로 되돌리기
  if (require('./reupload').restore(ownerId, r.publication_id, r.platform).length) return rowOf(id);
  setState(id, { status: 'cancelled', ...(r.inpock_status === 'todo' ? { inpock_status: 'cancelled' } : {}) });
  return rowOf(id);
}
function retry(ownerId, id) {
  const r = getOwned(ownerId, id);
  const c = r.containers;
  if (r.status === 'failed') {
    const job = db.one('SELECT publication_status FROM publication_jobs WHERE id = ?', r.publication_id);
    if (job?.publication_status === 'cancelled') throw new AppError('CONFLICT', { message: 'Threads 예약이 취소된 글이에요.' });
    setState(id, { status: 'scheduled', last_error_code: null, last_error_message: null, ...(r.inpock_status === 'cancelled' ? { inpock_status: 'todo' } : {}) });
  } else if (r.status === 'comment_failed') {
    delete c.comment_tries; delete c.comment_next;
    setState(id, { status: 'publishing', containers: c });
  } else throw new AppError('CONFLICT', { message: '재시도할 수 없는 상태예요.' });
  return rowOf(id);
}
/** 응답을 못 받은 게시: 사용자가 직접 확인한 결과로 확정 */
function resolveVerify(ownerId, id, { published, post_url } = {}) {
  const r = getOwned(ownerId, id);
  if (r.status !== 'verify_needed') throw new AppError('CONFLICT');
  if (published) setState(id, { status: 'published', permalink: post_url || null, published_at: db.now(), last_error_message: '사용자가 게시 확인' });
  else setState(id, { status: 'scheduled', containers: {}, last_error_code: null, last_error_message: null });
  return rowOf(id);
}

/**
 * 예약 고치기에서 함께 올리기 바꾸기 (전체 수정의 "수정 저장"): 새로 켠 플랫폼은 추가, 끈 플랫폼은 취소,
 * 아직 안 올라간 플랫폼은 계정·인스타그램 본문을 바꾼다 (이미 올라간 건 그대로).
 */
function updateFor(ownerId, pubId, targets = {}, { actually_used = false } = {}) {
  const job = db.one('SELECT * FROM publication_jobs WHERE id = ? AND owner_id = ?', pubId, ownerId);
  if (!job) throw new AppError('NOT_FOUND');
  const p = db.one('SELECT * FROM products WHERE id = ?', job.product_id);
  const ids = db.J(job.media_asset_ids, []).map(Number);
  const hasAi = ids.some((x) => db.one('SELECT ai_generated FROM media_assets WHERE id = ?', x)?.ai_generated);
  for (const platform of PLATFORMS) {
    const t = targets?.[platform];
    if (t === undefined) continue;
    const cur = db.one('SELECT * FROM platform_posts WHERE publication_id = ? AND platform = ?', pubId, platform);
    if (cur && require('./reupload').pending(cur)) continue; // 삭제 후 다시 올리기 중인 건 그 화면에서만 고침 (예전 게시물 기록을 지키려고)
    const open = cur && ['scheduled', 'failed', 'cancelled'].includes(cur.status) && !cur.platform_post_id;
    if (cur && !open) continue; // 이미 시작·게시된 건 그대로
    if (!t || t.enabled === false) {
      if (cur && cur.status !== 'cancelled') setState(cur.id, { status: 'cancelled', ...(cur.inpock_status === 'todo' ? { inpock_status: 'cancelled' } : {}) });
      continue;
    }
    const [x] = prepare(ownerId, p, ids, { [platform]: t }, { actually_used, hasAi });
    if (cur && cur.account_id === x.account_id && cur.link_no && platform === 'instagram') {
      // 같은 계정: 받은 번호 그대로 본문만 바꿈
      setState(cur.id, { caption: igcaption.setLinkNo(x.caption, cur.link_no), comment_text: x.comment_text ? igcaption.setLinkNo(x.comment_text, cur.link_no) : x.comment_text, video_title: x.video_title ?? null, ...(x.video_title_style ? { video_title_style: db.S(x.video_title_style) } : {}), status: 'scheduled', containers: {}, last_error_code: null, last_error_message: null, inpock_status: cur.inpock_status === 'done' ? 'done' : 'todo' });
    } else if (cur && platform === 'facebook') {
      setState(cur.id, { account_id: x.account_id, status: 'scheduled', containers: {}, last_error_code: null, last_error_message: null });
    } else {
      create(ownerId, job, [x]);
    }
  }
  return childrenOf([pubId]).get(pubId) || [];
}

/** 인스타그램 본문만 고치기 (게시 전) — 프로필링크 번호는 받은 번호 그대로 */
function editCaption(ownerId, id, caption, { actually_used } = {}) {
  const r = getOwned(ownerId, id);
  if (r.platform !== 'instagram') throw new AppError('VALIDATION', { message: '페이스북은 Threads 본문을 그대로 올려요. Threads 본문을 고치세요.' });
  if (!['scheduled', 'failed'].includes(r.status) || r.platform_post_id) throw new AppError('CONFLICT', { message: '이미 게시가 시작된 글은 고칠 수 없어요.' });
  const job = db.one('SELECT * FROM publication_jobs WHERE id = ?', r.publication_id);
  const ids = db.J(job.media_asset_ids, []).map(Number);
  const hasAi = ids.some((x) => db.one('SELECT ai_generated FROM media_assets WHERE id = ?', x)?.ai_generated);
  const text = igcaption.setLinkNo(String(caption || '').replace(/\r\n?/g, '\n').trim(), r.link_no);
  const used = actually_used !== undefined ? !!actually_used : !!job.actually_used;
  const v = igcaption.validate(text, { actuallyUsed: used, hasAi });
  if (!v.ok) throw new AppError(v.issues[0].code, { message: v.issues[0].message, detail: v.issues.slice(1).map((i) => i.message).join(' / ') || undefined });
  setState(id, { caption: text, containers: {} });
  return rowOf(id);
}

// ── 인스타그램용 사진: JPEG, 비율 4:5 ~ 1.91:1 (캐러셀은 모두 4:5 1080×1350 으로 맞춤) ──
const IG_RATIO = { min: 0.8, max: 1.91 };
function igReady(a, carousel) {
  if (!a || a.mime !== 'image/jpeg' || !a.width || !a.height) return false;
  if (a.width > 1440 || (a.size_bytes && a.size_bytes > 8 * 1024 * 1024)) return false;
  const r = a.width / a.height;
  return carousel ? Math.abs(r - 0.8) < 0.01 : r >= IG_RATIO.min && r <= IG_RATIO.max;
}
async function igImage(post, a, carousel) {
  if (igReady(a, carousel)) return a.id;
  const r = a.width && a.height ? a.width / a.height : 0.8;
  const [W, H] = carousel || r < IG_RATIO.min ? [1080, 1350] : r > IG_RATIO.max ? [1080, 566] : [Math.min(1080, a.width || 1080), Math.round(Math.min(1080, a.width || 1080) / r)];
  const tag = `소재 #${a.id} 인스타그램용 ${W}x${H}`;
  const have = db.one("SELECT * FROM media_assets WHERE product_id = ? AND asset_type = 'image' AND deleted_at IS NULL AND rights_note LIKE ? ORDER BY id DESC LIMIT 1", a.product_id, `${tag}%`);
  if (have && have.mime === 'image/jpeg') return have.id;
  const ffmpeg = require('./ffmpeg');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-img-'));
  try {
    // 먼저 읽을 수 있는 JPEG 로 (HEIC·AVIF·WebP 포함), 그다음 비율 맞추기: 남는 곳은 같은 사진을 흐리게 깔아 채움
    const first = await require('./linkimport').threadsImage(assets.readFile(a), dir, 0);
    const src = path.join(dir, 'src.jpg');
    fs.writeFileSync(src, first.buf);
    const out = path.join(dir, 'ig.jpg');
    const fit = Math.abs(r - W / H) < 0.01;
    const vf = fit ? ['-vf', `scale=${W}:${H}`] : ['-filter_complex',
      `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=20:2[bg];[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`];
    await ffmpeg.ff(['-i', src, '-frames:v', '1', ...vf, '-q:v', '2', out], { timeoutMs: 60000 });
    const j = await assets.saveBuffer({ ownerId: post.owner_id, productId: a.product_id, buffer: fs.readFileSync(out), kind: 'original_image', sourceType: a.source_type, sourceUrl: a.source_url,
      rights: a.rights_status, rightsNote: `${tag}${a.rights_note ? ` (원본: ${String(a.rights_note).slice(0, 120)})` : ''}`, aiGenerated: !!a.ai_generated, model: a.generation_model || null, allowDuplicate: true });
    db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ? AND is_cover = 0', j.id);
    return j.id;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
/** 페이스북 사진: JPEG·PNG 는 그대로, 그 밖(WebP·HEIC 등)은 JPEG 로 */
async function fbImage(post, a) {
  if (['image/jpeg', 'image/png'].includes(a.mime) && (!a.size_bytes || a.size_bytes <= 8 * 1024 * 1024)) return a.id;
  return igImage(post, a, false);
}

// ── 공통 영상 타이틀 (스레드·페이스북·인스타그램 같은 영상, 영상 내내) ──
const jobOf = (r) => db.one('SELECT * FROM publication_jobs WHERE id = ?', r?.publication_id) || r;
/**
 * 넣을 타이틀 { title, source } — videotitle.info 와 같다.
 * 직접 쓴 것('' = 넣지 않음) → AI가 지은 후킹 타이틀 → 인스타그램 본문 첫 줄(짧을 때) → 상품명
 */
function reelTitleInfo(r) { return videotitle.info(jobOf(r), { ig: r?.platform === 'instagram' ? r : null, platform: r?.platform || 'instagram' }); }
const reelTitleFor = (r) => reelTitleInfo(r).title;
/** 상품명 타이틀이 될 참이면 후킹 타이틀을 한 번 추천받아 둔다 (실패해도 게시는 그대로). 반환: 새로 받았는지 */
async function ensureHookTitle(post) {
  const job = jobOf(post);
  if (typeof post?.video_title === 'string' || typeof job?.video_title === 'string') return false; // 직접 쓴 타이틀은 그대로
  if (reelTitleInfo(post).source !== 'name') return false;
  try { return await reelhook.ensureFor(job); } catch (e) { logError(job?.owner_id, 'publish', e, { publication_id: job?.id, step: 'video_title_hook' }); return false; }
}
/** 타이틀 스타일: 인스타그램 계정에 마지막으로 쓴 것 → 예약에 고른 것 → 인스타그램 예약에 고른 것 → 기본 */
function reelStyleFor(r) { return videotitle.styleFor(jobOf(r), { ig: r?.platform === 'instagram' ? r : null }); }
/**
 * 영상에 넣을 공통 사본 (타이틀 + BGM). 같은 영상·같은 타이틀·같은 곡이면 만들어 둔 사본. 반환 { id, title, style, bgm }
 * 2026-12-16: 인스타그램만이 아니라 세 플랫폼이 이 사본을 같이 쓴다 (영상 내내 타이틀 + 등록된 BGM).
 */
async function titledVideo(post, video) {
  const job = jobOf(post);
  // 플랫폼별 타이틀 ON/OFF (2026-12-18): 이 플랫폼에서 껐으면 타이틀 없이 BGM 만 입힌 사본으로
  const v = await videotitle.publishVideo(job, video, { ig: post?.platform === 'instagram' ? post : null, platform: post?.platform || 'instagram' });
  if (!v) return { id: video.id, title: '' };
  return { id: v.id, title: v.title, style: v.style, bgm: v.bgm };
}
/** 인스타그램 릴스에 쓸 영상 (옛 이름) — titledVideo 와 같다 */
const igVideo = (post, video) => titledVideo({ ...post, platform: 'instagram' }, video);
/** 게시 몇 시간 전에 미리 만들어 둠 (작업 루프, 한 번에 하나) — 게시 순간에 인코딩을 기다리지 않게 */
const prepareTitles = (o) => videotitle.prepare(o);
const prepareReels = (o) => prepareTitles(o); // 옛 이름


/** 게시할 미디어 (Threads 예약에서, 이 플랫폼만 다시 올릴 때 고른 미디어가 있으면 그것): 첫 영상 하나 + 사진들 */
function mediaPlan(job, post = null) {
  const ids = videotitle.idsOf(post?.media_asset_ids || job.media_asset_ids);
  const rows = ids.map((id) => db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id)).filter(Boolean);
  const video = rows.find((a) => a.asset_type === 'video');
  return { video: video || null, images: rows.filter((a) => a.asset_type === 'image'), ids: rows.map((a) => a.id), total: ids.length };
}

// ── 게시 ──
async function igPublish(post, job, acct) {
  const owner = post.owner_id;
  const c = post.containers;
  c.items = c.items || {};
  post.caption = igcaption.upgradeOldBlocks(post.caption); // 예전 고정 문구로 만든 예약도 지금 문구로
  if (post.link_no) post.caption = igcaption.setLinkNo(post.caption, post.link_no);
  const igAff = db.J(db.one('SELECT affiliate FROM products WHERE id = ?', job.product_id)?.affiliate, {});
  post.caption = channelLinks.swapLink(post.caption, igAff, 'instagram');
  const m = mediaPlan(job, post);
  if (!m.video && !m.images.length) throw new AppError('VALIDATION', { message: '올릴 사진·영상이 없어요 (예약의 미디어가 지워졌어요).' });
  if (c.next_check && Date.now() < Date.parse(c.next_check)) return;
  let creation;
  if (m.video) {
    if (!c.reel) {
      try { await assets.ensureSilent(m.video.id); } catch (e) { throw new AppError('FILE_CORRUPT', { message: `영상 #${m.video.id}을 무음 영상으로 바꾸지 못했어요.`, detail: e.detail || e.message }); }
      // 공통 영상: 타이틀을 영상 내내 넣은 사본으로 (스레드·페이스북과 같은 영상). 만들지 못하면 원본으로 올리고 이유를 남김
      let use = m.video.id;
      await ensureHookTitle(post);
      try { const v = await titledVideo(post, m.video); use = v.id; c.reel_title = v.title || ''; if (v.style) c.reel_title_style = v.style; if (v.bgm) c.reel_bgm = v.bgm; delete c.title_error; } catch (e) { c.title_error = e.message || '타이틀을 넣지 못했어요'; logError(owner, 'instagram', e, { platform_post_id: post.id, step: 'video_title' }); }
      c.reel_asset = use; // 영상 1개만 (인스타그램은 사진을 섞지 않음)
      // 첫 썸네일 시점(thumb_sec)이 있으면 Meta 공식 파라미터 thumb_offset(밀리초)으로 넘김 (영상 맨 앞에 프레임을 붙이지 않음)
      const thumbMs = Math.round(Number(m.video.thumb_sec) * 1000);
      const reelParams = { media_type: 'REELS', video_url: mediaUrl(use), caption: post.caption, share_to_feed: 'true' };
      if (m.video.thumb_sec != null && Number.isFinite(thumbMs) && thumbMs >= 0) reelParams.thumb_offset = thumbMs;
      c.reel = await ig.createContainer(owner, acct, reelParams);
      c.next_check = later(COMMENT.checkMs);
      setState(post.id, { containers: c, status: 'waiting_media' });
      return;
    }
    creation = c.reel;
  } else {
    const imgs = m.images.slice(0, IG_CAROUSEL_MAX);
    const carousel = imgs.length > 1;
    for (const a of imgs) {
      if (c.items[a.id]) continue;
      const use = await igImage(post, a, carousel);
      c.items[a.id] = await ig.createContainer(owner, acct, carousel ? { image_url: mediaUrl(use), is_carousel_item: 'true' } : { image_url: mediaUrl(use), caption: post.caption });
      setState(post.id, { containers: c });
    }
    if (carousel) {
      for (const a of imgs) {
        const st = await ig.containerStatus(owner, acct, c.items[a.id]);
        if (st.status === 'ERROR' || st.status === 'EXPIRED') { delete c.items[a.id]; setState(post.id, { containers: c }); throw new AppError('PUBLISH_FAILED', { detail: `사진 #${a.id} 컨테이너 ${st.status}: ${st.error_message || ''}` }); }
        if (st.status !== 'FINISHED') { c.next_check = later(COMMENT.checkMs); setState(post.id, { containers: c, status: 'waiting_media' }); return; }
      }
      if (!c.carousel) {
        c.carousel = await ig.createContainer(owner, acct, { media_type: 'CAROUSEL', children: imgs.map((a) => c.items[a.id]).join(','), caption: post.caption });
        setState(post.id, { containers: c });
      }
      creation = c.carousel;
    } else creation = c.items[imgs[0].id];
  }
  const st = await ig.containerStatus(owner, acct, creation);
  if (st.status === 'ERROR' || st.status === 'EXPIRED') {
    if (creation === c.reel) delete c.reel; else if (creation === c.carousel) delete c.carousel; else c.items = {};
    setState(post.id, { containers: c });
    throw new AppError('PUBLISH_FAILED', { detail: `인스타그램 미디어 처리 ${st.status}: ${st.error_message || ''}` });
  }
  if (st.status !== 'FINISHED') { c.next_check = later(COMMENT.checkMs); setState(post.id, { containers: c, status: 'waiting_media' }); return; }
  await require('./reupload').removeOld('instagram', post, acct); // 다시 올리기: 새 글이 준비된 뒤 게시 직전에 예전 게시물 삭제 (못 지우면 올리지 않음)
  c.publish_attempted_at = db.now();
  setState(post.id, { containers: c, status: 'publishing' });
  let id;
  try { id = await ig.publish(owner, acct, creation); } catch (e) {
    if (['PROVIDER_NETWORK', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(e.code)) {
      setState(post.id, { status: 'verify_needed', last_error_code: e.code, last_error_message: '게시 응답을 받지 못했어요. 중복 게시를 막으려고 자동으로 다시 올리지 않아요. 인스타그램 프로필에서 올라갔는지 확인해 주세요.' });
      return;
    }
    throw e;
  }
  let permalink = null;
  try { permalink = (await ig.getMedia(owner, acct, id))?.permalink || null; } catch { permalink = null; }
  return { id, permalink };
}

async function fbPublish(post, job, acct) {
  const owner = post.owner_id;
  const c = post.containers;
  const m = mediaPlan(job, post);
  // 페이스북만 다시 올리며 고친 본문이 있으면 그것 — 쿠팡 링크는 페이스북 채널 링크(buyerfacebook)로
  const aff = db.J(db.one('SELECT affiliate FROM products WHERE id = ?', job.product_id)?.affiliate, {});
  const text = channelLinks.swapLink(post.post_text || job.post_text, aff, 'facebook');
  if (!m.video) delete c.fb_comment_image; // 영상이 아니면 사진이 게시물 본문에 그대로 들어간다
  const clear = () => require('./reupload').removeOld('facebook', post, acct); // 다시 올리기: 게시 직전에 예전 게시물 삭제
  let step = 'prepare'; // prepare → upload(올리지 않은 사진 올리기) → post(게시 요청)
  let id;
  try {
    if (m.video) {
      try { await assets.ensureSilent(m.video.id); } catch (e) { throw new AppError('FILE_CORRUPT', { message: `영상 #${m.video.id}을 무음 영상으로 바꾸지 못했어요.`, detail: e.detail || e.message }); }
      // 공통 영상: 타이틀을 영상 내내 넣은 사본 (스레드·인스타그램과 같은 영상)
      let use = m.video.id;
      try { const v = await titledVideo(post, m.video); use = v.id; } catch (e) { c.title_error = e.message || '타이틀을 넣지 못했어요'; logError(owner, 'facebook', e, { platform_post_id: post.id, step: 'video_title' }); }
      // 페이스북은 thumb_offset 이 없어서 첫 썸네일 시점(thumb_sec) 장면을 앞에 붙인 사본으로 올림
      try { const lead = await require('./thumblead').ensure(job, use, m.video); if (lead) use = lead; } catch (e) { logError(owner, 'facebook', e, { platform_post_id: post.id, step: 'thumb_lead' }); }
      // 페이스북 페이지 API 는 한 게시물에 영상과 사진을 함께 올릴 수 없어요 (Meta 제약: 한 게시물은 영상 1개 또는 사진들).
      // → 영상은 게시물로 올리고, 고른 첫 사진 1장은 첫 댓글에 사진으로 붙인다 (/comments attachment_url — 링크는 댓글 본문 그대로).
      const img = m.images[0];
      if (img) {
        try { c.fb_comment_image = await fbImage(post, img); } catch (e) { delete c.fb_comment_image; logError(owner, 'facebook', e, { platform_post_id: post.id, step: 'fb_comment_image' }); }
      }
      setState(post.id, { containers: c });
      await clear();
      step = 'post';
      id = await fb.postVideo(owner, acct, mediaUrl(use), text);
    } else if (m.images.length === 1) {
      const use = await fbImage(post, m.images[0]);
      await clear();
      step = 'post';
      id = await fb.postPhoto(owner, acct, mediaUrl(use), text);
    } else if (m.images.length > 1) {
      c.photos = c.photos || {};
      const imgs = m.images.slice(0, FB_PHOTOS_MAX);
      step = 'upload';
      for (const a of imgs) {
        if (c.photos[a.id]) continue;
        const use = await fbImage(post, a);
        c.photos[a.id] = await fb.uploadPhoto(owner, acct, mediaUrl(use));
        setState(post.id, { containers: c });
      }
      await clear();
      step = 'post';
      id = await fb.postFeed(owner, acct, text, imgs.map((a) => c.photos[a.id]));
    } else {
      await clear();
      step = 'post';
      id = await fb.postFeed(owner, acct, text, []);
    }
  } catch (e) {
    // 게시 요청의 응답을 못 받음 → 올라갔을 수 있어 다시 올리지 않음 (게시 전 사진 올리기 실패는 그냥 실패 → 재시도 가능)
    if (step === 'post' && ['PROVIDER_NETWORK', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(e.code)) {
      setState(post.id, { containers: c, status: 'verify_needed', last_error_code: e.code, last_error_message: '게시 응답을 받지 못했어요. 중복 게시를 막으려고 자동으로 다시 올리지 않아요. 페이스북 페이지에서 올라갔는지 확인해 주세요.' });
      return null;
    }
    throw e;
  }
  let permalink = null;
  try { permalink = await fb.permalink(owner, acct, id); } catch { permalink = null; }
  return { id, permalink };
}

async function doComment(post, acct) {
  const job = db.one('SELECT comment_text FROM publication_jobs WHERE id = ?', post.publication_id);
  // 페이스북: Threads 첫 댓글 그대로(쿠팡파트너스 링크·광고 표시) · 인스타그램: 고정 댓글
  const igText = () => { const t = igcaption.upgradeOldBlocks(post.comment_text); return post.link_no && t ? igcaption.setLinkNo(t, post.link_no) : t; };
  const aff = db.J(db.one('SELECT affiliate FROM products WHERE id = ?', post.product_id)?.affiliate, {});
  const text = channelLinks.swapLink(post.platform === 'facebook' ? require('./writer').stripLegacyCommentLines(job?.comment_text || '') : igText(), aff, post.platform);
  if (!text || post.comment_id) { setState(post.id, { status: 'published' }); return; }
  const c = post.containers;
  if (c.comment_next && Date.now() < Date.parse(c.comment_next)) return;
  try {
    // 페이스북 영상 게시물은 고른 사진 1장을 첫 댓글에 사진으로 붙인다 (본문 글 게시물은 사진이 본문에 그대로)
    const attach = post.platform === 'facebook' && post.containers?.fb_comment_image ? { attachmentUrl: mediaUrl(post.containers.fb_comment_image) } : {};
    const id = post.platform === 'instagram' ? await ig.comment(post.owner_id, acct, post.platform_post_id, text) : await fb.comment(post.owner_id, acct, post.platform_post_id, text, attach);
    setState(post.id, { comment_id: id, status: 'published', last_error_code: null, last_error_message: null });
  } catch (e) {
    logError(post.owner_id, 'publish', e, { platform_post_id: post.id, platform: post.platform, step: 'comment', tries: (c.comment_tries || 0) + 1 });
    c.comment_tries = (c.comment_tries || 0) + 1;
    const detail = `${e.message}${e.detail ? ` (${e.detail})` : ''}`;
    if (RETRYABLE.includes(e.code) && c.comment_tries < COMMENT.tries) {
      const min = COMMENT.backoffMin[Math.min(c.comment_tries - 1, COMMENT.backoffMin.length - 1)];
      c.comment_next = later(min * 60000);
      setState(post.id, { containers: c, status: 'publishing', last_error_code: e.code, last_error_message: `댓글 등록 대기 중: ${min}분 뒤 자동으로 다시 시도해요 (${c.comment_tries}/${COMMENT.tries - 1}회). 마지막 응답: ${detail}` });
      return;
    }
    setState(post.id, { containers: c, status: 'comment_failed', last_error_code: e.code, last_error_message: `댓글 등록 실패: ${detail}` });
  }
}

async function process(id) {
  const post = rowOf(id);
  if (!post || !ACTIVE.includes(post.status)) return;
  const job = db.one('SELECT * FROM publication_jobs WHERE id = ?', post.publication_id);
  if (!job || job.publication_status === 'cancelled') { setState(id, { status: 'cancelled' }); return; }
  let acct;
  try {
    acct = social.resolve(post.owner_id, post.account_id);
    // 기존 상품에 채널별 링크가 없으면 지금 만든다 (실패해도 기존 링크로 안전하게 폴백)
    try { await require('./matching').ensureChannelLinks(post.owner_id, post.product_id); } catch { /* 기존 링크로 */ }
    if (post.platform_post_id) return await doComment(post, acct);
    if (post.status === 'scheduled') setState(id, { status: 'publishing', attempts: post.attempts + 1 });
    const done = post.platform === 'instagram' ? await igPublish(post, job, acct) : await fbPublish(post, job, acct);
    if (!done) return; // 미디어 처리 대기 · 확인 필요
    const c = rowOf(id).containers;
    c.comment_next = later(COMMENT.waitMs); // 방금 올린 글은 잠시 뒤 댓글
    setState(id, { platform_post_id: done.id, permalink: done.permalink, published_at: db.now(), containers: c, last_error_code: null, last_error_message: null });
    console.log(`[publish] ${LABEL[post.platform]} 게시 완료 #${id} (예약 #${post.publication_id})`);
  } catch (e) {
    logError(post.owner_id, 'publish', e, { platform_post_id: id, platform: post.platform });
    if (e.code === 'PROVIDER_AUTH_FAILED' && acct) db.run("UPDATE social_accounts SET status = 'error', last_error_code = ?, last_error_message = ?, updated_at = ? WHERE id = ?", e.code, '토큰이 만료됐거나 권한이 없어요. 계정 연결에서 토큰을 바꿔 주세요.', db.now(), acct.id);
    setState(id, { status: 'failed', last_error_code: e.code || 'PUBLISH_FAILED', last_error_message: `${e.message}${e.detail ? ` (${e.detail})` : ''}`.slice(0, 600) });
  }
}

let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const now = db.now();
    const due = db.all(`SELECT pp.id FROM platform_posts pp JOIN publication_jobs pj ON pj.id = pp.publication_id
        WHERE pp.status IN ('scheduled','publishing','waiting_media') AND COALESCE(pp.scheduled_at, pj.scheduled_at) <= ? AND (pp.lock_until IS NULL OR pp.lock_until < ?)
        ORDER BY COALESCE(pp.scheduled_at, pj.scheduled_at) LIMIT 5`, now, now);
    // 인스타그램·페이스북·여러 예약을 동시에 진행 (한 플랫폼의 업로드·대기가 다른 플랫폼을 막지 않게)
    await Promise.allSettled(due.map(async ({ id }) => {
      db.run('UPDATE platform_posts SET lock_until = ? WHERE id = ?', new Date(Date.now() + 3 * 60000).toISOString(), id);
      try { await process(id); } finally { db.run('UPDATE platform_posts SET lock_until = NULL WHERE id = ?', id); }
    }));
  } finally { ticking = false; }
}

// ── 인포크(프로필링크) 등록할 것 ──
/**
 * 인포크는 공개 API가 없어 자동 등록 대신 "등록할 것" 목록을 만든다:
 * 번호·제목·쿠팡파트너스 링크·DM 문구(광고 표시 포함)·키워드·인스타그램 게시물 주소. 등록하면 "등록 완료".
 */
function inpockItem(r) {
  const pub = settings.getSection('publishing');
  const job = db.one('SELECT * FROM publication_jobs WHERE id = ?', r.publication_id);
  const p = db.one('SELECT * FROM products WHERE id = ?', r.product_id);
  const cand = p?.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const acct = db.one('SELECT * FROM social_accounts WHERE id = ?', r.account_id);
  const s = social.igSettings(acct);
  // 인포크에 등록·복사하는 쿠팡 링크는 인스타그램 채널 링크(buyerinsta) — 아직 없으면 기존 링크로 폴백
  const aff = db.J(p?.affiliate, {});
  const link = channelLinks.channelsOf(aff).instagram?.shorten_url || (job ? require('./publisher').jobLink(job, p) : null) || channelLinks.linkFor(aff, 'instagram');
  const name = String(cand?.name || p?.title || '').replace(/\s+/g, ' ').trim();
  // 제목: 제품 특징을 담아 지은 제목 (아직이면 상품명으로 대신) — 인포크 형식 "025. 제목"
  const short = r.link_title || igcaption.titleFromName(name);
  const no = igcaption.linkNoText(r.link_no);
  return {
    id: r.id, link_no: r.link_no, link_no_text: no, title: `${no}. ${short}`, title_text: short, title_source: r.link_title ? r.link_title_source || 'ai' : 'pending', product_title: name, link,
    image: job ? inpockImage(r.media_asset_ids ? { ...job, media_asset_ids: r.media_asset_ids } : job, no, p, r.id) : null,
    dm: /\{키워드\}/.test(`${s.body_block}\n${s.comment_block}`), // 고정 문구에 댓글 DM 안내가 있을 때만 인포크 자동 DM 연결
    keyword: s.dm_keyword, dm_text: `요청하신 제품 정보 보내드려요 😊\n\n${no}. ${short}\n👉 ${link || '(쿠팡파트너스 링크)'}\n\n${pub.disclosure_text}`,
    account: acct?.username ? `@${acct.username}` : acct?.name || null, scheduled_at: r.scheduled_at || job?.scheduled_at || null,
    ig_status: r.status, ig_status_label: STATUS_LABEL[r.status] || r.status, permalink: r.permalink || null,
    inpock_status: r.inpock_status, done_at: r.inpock_done_at || null,
  };
}
/** 쿠팡 상품 대표 사진 주소인지 (쿠팡 도메인만 — 저장된 주소로 엉뚱한 내부 주소를 대신 부르지 않게) */
function isCoupangImageUrl(u) {
  try {
    const x = new URL(String(u || ''));
    return x.protocol === 'https:' && /(^|\.)(coupangcdn\.com|coupang\.com)$/i.test(x.hostname);
  } catch { return false; }
}
function imageExt(u) {
  try {
    const m = new URL(String(u || '')).pathname.match(/\.(jpe?g|png|webp|gif)$/i);
    return m ? m[1].toLowerCase().replace(/^jpeg$/, 'jpg') : 'jpg';
  } catch { return 'jpg'; }
}
/**
 * 인포크에 넣을 쿠팡 상품 대표 사진. 연결한 쿠팡 후보의 사진 → 저장해 둔 쿠팡 검색 결과의 사진
 * → 상품 발굴에서 확인한 쿠팡 사진 → 매칭 때 내려받아 둔 쿠팡 사진 자산 순서로 찾는다. 없으면 null.
 */
function coupangProductImage(p) {
  if (!p) return null;
  const fromUrl = (u) => (isCoupangImageUrl(u) ? { type: 'url', url: String(u) } : null);
  if (p.matched_candidate_id) {
    const c = db.one('SELECT coupang_product_id, image FROM coupang_candidates WHERE id = ?', p.matched_candidate_id);
    const hit = fromUrl(c?.image);
    if (hit) return hit;
    if (c?.coupang_product_id) {
      // 쿠팡 검색 결과 캐시에 같은 상품 번호의 대표 사진이 남아 있으면 (쿠팡 API 를 새로 부르지 않음)
      for (const row of db.all('SELECT result FROM coupang_search_cache WHERE result LIKE ? ORDER BY created_at DESC LIMIT 5', `%"coupang_product_id":"${c.coupang_product_id}"%`)) {
        const it = (db.J(row.result, []) || []).find((x) => String(x.coupang_product_id) === String(c.coupang_product_id));
        const cacheHit = fromUrl(it?.image);
        if (cacheHit) return cacheHit;
      }
    }
  }
  const d = db.one("SELECT json_extract(coupang, '$.image') AS image FROM discovery_products WHERE owner_id = ? AND product_id = ? AND coupang IS NOT NULL ORDER BY id DESC LIMIT 1", p.owner_id, p.id);
  const dHit = fromUrl(d?.image);
  if (dHit) return dHit;
  const a = db.one("SELECT * FROM media_assets WHERE owner_id = ? AND product_id = ? AND source_type = 'coupang' AND asset_type = 'image' AND deleted_at IS NULL ORDER BY id DESC LIMIT 1", p.owner_id, p.id);
  if (a) return { type: 'asset', asset: a };
  return null;
}
/** 게시물에 들어가는 사진 (표지 → 첫 사진, 영상뿐이면 영상 첫 장면) — 쿠팡 상품 사진이 없을 때만 */
function postMediaImage(job, no) {
  const ids = db.J(job.media_asset_ids, []).map(Number);
  const rows = ids.map((id) => db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id)).filter(Boolean);
  const imgs = rows.filter((a) => a.asset_type === 'image');
  const img = imgs.find((a) => a.is_cover) || imgs[0];
  if (img) {
    const ext = String(img.storage_key || '').split('.').pop() || 'jpg';
    return { source: 'post', asset_id: img.id, url: assets.decorate(img).thumb_url, file_url: `/api/assets/${img.id}/file`, file_name: `${no}.${ext}` };
  }
  const vid = rows.find((a) => a.asset_type === 'video');
  if (vid && vid.thumb_key) return { source: 'post', asset_id: vid.id, url: `/api/assets/${vid.id}/thumb`, file_url: `/api/assets/${vid.id}/thumb`, file_name: `${no}.jpg`, from_video: true };
  return null;
}
/** 인포크 썸네일: 쿠팡 상품 대표 사진 우선, 없으면 게시물 사진 (미리보기·저장 모두 `/api/inpock/:id/image` 로 받는다) */
function inpockImage(job, no, p, postId) {
  const cp = coupangProductImage(p);
  if (cp?.type === 'url') {
    return {
      source: 'coupang', url: postId ? `/api/inpock/${postId}/image?preview=1` : cp.url,
      file_url: postId ? `/api/inpock/${postId}/image` : cp.url, file_name: `${no}.${imageExt(cp.url)}`,
    };
  }
  if (cp?.type === 'asset') {
    const a = cp.asset;
    const ext = String(a.storage_key || '').split('.').pop() || 'jpg';
    return { source: 'coupang', asset_id: a.id, url: assets.decorate(a).thumb_url, file_url: `/api/assets/${a.id}/file`, file_name: `${no}.${ext}` };
  }
  return postMediaImage(job, no);
}
/**
 * 인포크 사진 저장·미리보기 라우트가 쓸 원본: 쿠팡 상품 사진 → 게시물 미디어.
 * { kind:'url', url, file_name } 또는 { kind:'file', file, mime, file_name }, 없으면 null.
 */
function inpockImageSource(ownerId, id) {
  const r = db.one('SELECT * FROM platform_posts WHERE id = ?', id);
  if (!r || r.owner_id !== ownerId) throw new AppError('NOT_FOUND');
  const p = db.one('SELECT * FROM products WHERE id = ?', r.product_id);
  const job = db.one('SELECT * FROM publication_jobs WHERE id = ?', r.publication_id);
  const no = igcaption.linkNoText(r.link_no) || String(r.id);
  const cp = coupangProductImage(p);
  if (cp?.type === 'url') return { kind: 'url', url: cp.url, file_name: `${no}.${imageExt(cp.url)}` };
  if (cp?.type === 'asset') {
    const a = cp.asset;
    return { kind: 'file', file: assets.absPath(a.storage_key), mime: a.mime, file_name: `${no}.${String(a.storage_key || '').split('.').pop() || 'jpg'}` };
  }
  const media = job ? postMediaImage(r.media_asset_ids ? { ...job, media_asset_ids: r.media_asset_ids } : job, no) : null;
  if (!media) return null;
  const a = media.asset_id ? db.one('SELECT * FROM media_assets WHERE id = ?', media.asset_id) : null;
  if (!a) return null;
  return media.from_video
    ? { kind: 'file', file: assets.absPath(a.thumb_key || a.storage_key), mime: 'image/jpeg', file_name: media.file_name }
    : { kind: 'file', file: assets.absPath(a.storage_key), mime: a.mime, file_name: media.file_name };
}
/** 제목이 아직 없는 인포크 등록할 것에 제목 짓기 (작업 루프에서 한 번에 2개까지) */
async function fillTitles({ limit = 2 } = {}) {
  const rows = db.all(`SELECT * FROM platform_posts WHERE platform = 'instagram' AND inpock_status = 'todo' AND link_title IS NULL AND status != 'cancelled' ORDER BY id LIMIT ?`, limit);
  for (const r of rows) {
    const t = await igcaption.linkTitle(r.owner_id, r.product_id, { caption: r.caption || '' });
    db.run('UPDATE platform_posts SET link_title = ?, link_title_source = ?, updated_at = ? WHERE id = ? AND link_title IS NULL', t.title, t.source, db.now(), r.id);
  }
  return rows.length;
}
/** 제목 직접 고치기 · 다시 짓기 */
function setTitle(ownerId, id, title) {
  const r = getOwned(ownerId, id);
  if (r.platform !== 'instagram') throw new AppError('VALIDATION', { message: '인스타그램 게시만 인포크 제목이 있어요.' });
  const t = igcaption.cleanLinkTitle(title);
  if ([...t].length < 2) throw new AppError('VALIDATION', { message: '제목을 2자 이상 넣어 주세요.', fields: ['title'] });
  db.run('UPDATE platform_posts SET link_title = ?, link_title_source = ?, updated_at = ? WHERE id = ?', t, 'user', db.now(), id);
  return inpockItem(db.one('SELECT * FROM platform_posts WHERE id = ?', id));
}
async function regenTitle(ownerId, id) {
  const r = getOwned(ownerId, id);
  if (r.platform !== 'instagram') throw new AppError('VALIDATION', { message: '인스타그램 게시만 인포크 제목이 있어요.' });
  const t = await igcaption.linkTitle(ownerId, r.product_id, { caption: r.caption || '' });
  db.run('UPDATE platform_posts SET link_title = ?, link_title_source = ?, updated_at = ? WHERE id = ?', t.title, t.source, db.now(), id);
  return inpockItem(db.one('SELECT * FROM platform_posts WHERE id = ?', id));
}
/** 인포크 목록을 보여 주기 전에, 인스타그램 채널 링크(buyerinsta)가 없는 기존 상품의 링크를 만들어 둔다 */
async function ensureInpockLinks(ownerId) {
  const rows = db.all(`SELECT DISTINCT pp.product_id FROM platform_posts pp WHERE pp.owner_id = ? AND pp.platform = 'instagram' AND pp.inpock_status IN ('todo','done')`, ownerId);
  for (const r of rows) {
    try { await require('./matching').ensureChannelLinks(ownerId, r.product_id, { platforms: ['instagram'] }); } catch { /* 기존 링크로 폴백 */ }
  }
}
function inpockList(ownerId, { all = false } = {}) {
  const rows = db.all(`SELECT pp.* FROM platform_posts pp JOIN publication_jobs pj ON pj.id = pp.publication_id WHERE pp.owner_id = ? AND pp.platform = 'instagram'
      AND pp.inpock_status ${all ? "IN ('todo','done')" : "= 'todo'"} ORDER BY pj.scheduled_at ${all ? 'DESC' : 'ASC'} LIMIT 100`, ownerId);
  return rows.map(inpockItem);
}
function inpockDone(ownerId, id, done = true) {
  const r = getOwned(ownerId, id);
  if (r.platform !== 'instagram' || !['todo', 'done'].includes(r.inpock_status)) throw new AppError('CONFLICT');
  setState(id, { inpock_status: done ? 'done' : 'todo', inpock_done_at: done ? db.now() : null });
  return inpockItem(db.one('SELECT * FROM platform_posts WHERE id = ?', id));
}

module.exports = { PLATFORMS, STATUS_LABEL, COMMENT, reelTitleFor, titledVideo, igVideo, prepareTitles, prepareReels, prepare, create, updateFor, editCaption, childrenOf, cancelFor, resetFor, cancel, retry, resolveVerify, process, tick, igImage, mediaPlan, inpockList, inpockItem, ensureInpockLinks, inpockDone, inpockImage, inpockImageSource, coupangProductImage, fillTitles, setTitle, regenTitle, getOwned, decorate };
