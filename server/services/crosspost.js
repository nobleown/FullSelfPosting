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
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * 인스타그램·페이스북 동시 게시 (사용자 요청 2026-12-15)
 * Threads 예약(publication_jobs) 하나에 플랫폼마다 platform_posts 한 줄이 붙는다.
 * 미디어·예약 시간·쿠팡 링크는 게시할 때 Threads 예약에서 그대로 읽어 온다 (예약 고치기·시간 변경이 자동으로 따라옴).
 *  - 페이스북 페이지: Threads 와 같은 본문 + 첫 댓글(쿠팡파트너스 링크·광고 표시)
 *  - 인스타그램: 인스타그램용 본문(고정 문구 + 프로필링크 번호) + 고정 댓글(키워드 DM 안내). 링크는 인포크(DM·프로필링크)로
 * 미디어는 세 플랫폼(Threads 포함) 모두 인스타그램 방식으로 같게 (사용자 요청 2026-12-15):
 *    영상이 있으면 첫 영상 하나(영상 내내 타이틀 + 끝 이모지 + 배경음악), 없으면 사진 최대 10장(여러 장이면 모두 4:5 JPEG)
 *    배경음악: Threads·페이스북은 무료 BGM(CC0·퍼블릭 도메인)을 영상에 넣고, 인스타그램은 인스타그램 음악(오디오 API)을 붙인다
 *    (페이스북 페이지에 연결된 인스타그램 계정일 때 — 안 되면 같은 무료 BGM 영상으로)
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
      // 릴스 첫 1초 타이틀: 문자열이면 그대로(빈 문자열 = 넣지 않음), 보내지 않으면 자동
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
    const au = d.containers?.ig_audio;
    if (au) d.ig_audio = { title: au.title || '', artist: au.artist || '' }; // 붙인(붙일) 인스타그램 음악
    if (d.containers?.audio_note) d.audio_note = d.containers.audio_note;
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

// ── 영상 꾸미기: 타이틀 + 끝 이모지 + 배경음악 (예약 단위 — Threads·인스타그램·페이스북에 같은 영상) ──
const jobOf = (r) => (r?.publication_id ? db.one('SELECT * FROM publication_jobs WHERE id = ?', r.publication_id) : null);
const igChildOf = (jobId) => (jobId ? db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram' ORDER BY id DESC LIMIT 1", jobId) : null);
/** 예약의 영상 꾸미기 설정 (없으면 null = 예전 예약) */
function optsOf(job) {
  const o = db.J(job?.video_opts, null);
  return o && typeof o === 'object' ? o : null;
}
/**
 * 예약·수정에서 받은 영상 꾸미기 → 저장할 모양. v: { title: string|null, style, bgm: { on, track_id, mood } }
 * title: 문자열이면 그대로('' = 넣지 않음), null = 자동 · 보내지 않은 항목은 base(지금 값) 그대로
 */
function videoOpts(v, base = null) {
  const b = base && typeof base === 'object' ? base : {};
  if (!v || typeof v !== 'object') return Object.keys(b).length ? b : null;
  const bgm = require('./bgm');
  const out = { ...b };
  if (Object.hasOwn(v, 'title')) out.title = typeof v.title === 'string' ? reeltitle.clean(v.title) : null;
  if (v.style) out.style = reeltitle.style(v.style, b.style);
  if (v.bgm && typeof v.bgm === 'object') {
    const cur = b.bgm || {};
    const tid = Object.hasOwn(v.bgm, 'track_id') ? Number(v.bgm.track_id) || null : cur.track_id || null;
    out.bgm = { on: v.bgm.on !== undefined ? v.bgm.on !== false : cur.on !== false, track_id: tid && bgm.get(tid) ? tid : null, mood: bgm.MOOD_IDS.includes(v.bgm.mood) ? v.bgm.mood : cur.mood || null };
  }
  return out;
}
/**
 * 넣을 타이틀 { title, source }: 이 플랫폼만 다시 올리며 쓴 것 → 예약에 쓴 것('' = 넣지 않음) → (예전 예약) 인스타그램 줄에 쓴 것
 * → 자동(AI가 지은 후킹 타이틀 → 본문 첫 줄이 짧으면 그 줄 → 상품명). 끝 이모지는 그릴 때 정함 (reeltitle.resolve).
 * AI 타이틀이 상품명 나열이면(예전 규칙으로 지은 것) 건너뛴다. 상품명까지 내려오면 게시 전에 후킹 타이틀을 한 번 추천받는다 (ensureHookTitle).
 */
function titleInfo(job, post = null) {
  const o = optsOf(job);
  const ig = post?.platform === 'instagram' ? post : igChildOf(job?.id);
  const manual = (t) => ({ title: reeltitle.clean(t), source: 'manual' });
  if (post && typeof post.video_title === 'string') return manual(post.video_title);
  if (o && typeof o.title === 'string') return manual(o.title);
  if ((!o || o.title === undefined) && ig && typeof ig.video_title === 'string') return manual(ig.video_title);
  const pid = job?.product_id || post?.product_id;
  const p = pid ? db.one('SELECT title, draft FROM products WHERE id = ?', pid) : null;
  const d = db.J(p?.draft, {});
  const ai = reeltitle.clean(d.ig?.reel_title || d.ig?.parts?.reel_title || '');
  if (ai && !reelhook.nameLike(ai, p?.title || '')) return { title: ai, source: 'ai' };
  const pub = settings.getSection('publishing');
  const cap = reeltitle.fromCaption(ig?.caption || job?.post_text || '', [pub.disclosure_text, pub.ai_label_text]);
  if (cap) return { title: cap, source: 'caption' };
  return { title: reeltitle.fromName(p?.title || ''), source: 'name' };
}
const reelTitleInfo = (r) => titleInfo(jobOf(r) || { product_id: r.product_id }, r);
const reelTitleFor = (r) => reelTitleInfo(r).title;
/** 상품명 타이틀이 될 참이면 후킹 타이틀을 한 번 추천받아 둔다 (실패해도 게시는 그대로). 반환: 새로 받았는지 */
async function ensureHookTitle(postOrJob, post = null) {
  const job = postOrJob?.publication_id ? jobOf(postOrJob) || { product_id: postOrJob.product_id } : postOrJob;
  const p = postOrJob?.publication_id ? postOrJob : post;
  if (!job?.product_id || titleInfo(job, p).source !== 'name') return false;
  try { return await reelhook.ensureFor({ product_id: job.product_id }); } catch (e) { logError(job.owner_id || p?.owner_id, 'publish', e, { publication_id: job.id, platform_post_id: p?.id, step: 'reel_title_hook' }); return false; }
}
/** 타이틀 스타일: 이 플랫폼만 다시 올리며 고른 것 → 예약에 고른 것 → (예전 예약) 인스타그램 줄 → 인스타그램 계정에 마지막으로 쓴 것 → 기본 */
function styleFor(job, post = null) {
  const o = optsOf(job);
  const ig = post?.platform === 'instagram' ? post : igChildOf(job?.id);
  const acct = ig?.account_id ? db.one('SELECT settings FROM social_accounts WHERE id = ?', ig.account_id) : null;
  const base = reeltitle.style(db.J(acct?.settings, {}).reel_title_style);
  const pick = (post?.video_title_style) || o?.style || ig?.video_title_style;
  return pick ? reeltitle.style(pick, base) : base;
}
const reelStyleFor = (r) => styleFor(jobOf(r), r);
/** 배경음악 설정 { on, track_id, mood } — 예전 예약도 켬 (사용자 요청: 상품·영상과 어울리는 무료 BGM 자동) */
function bgmFor(job) {
  const b = optsOf(job)?.bgm || {};
  return { on: b.on !== false, track_id: Number(b.track_id) || null, mood: b.mood || null };
}
/** 고른 곡을 예약에 적어 둠 (세 플랫폼이 같은 곡을 쓰게) */
function rememberTrack(job, track) {
  const cur = db.one('SELECT video_opts FROM publication_jobs WHERE id = ?', job.id);
  const o = db.J(cur?.video_opts, {}) || {};
  const b = o.bgm || {};
  if (Number(b.track_id) === track.id) return;
  db.run('UPDATE publication_jobs SET video_opts = ? WHERE id = ?', db.S({ ...o, bgm: { on: b.on !== false, track_id: track.id, mood: track.mood || b.mood || null } }), job.id);
  job.video_opts = db.S({ ...o, bgm: { on: b.on !== false, track_id: track.id, mood: track.mood || b.mood || null } });
}
/** 화면용 요약 (예약 목록·고치기) */
function videoSpec(job, post = null) {
  const t = titleInfo(job, post);
  const st = styleFor(job, post);
  const p = job?.product_id ? db.one('SELECT title FROM products WHERE id = ?', job.product_id) : null;
  const r = reeltitle.resolve(t.title, st, p?.title || '');
  const b = bgmFor(job);
  const bgm = require('./bgm');
  return { title: r.text, title_source: t.source, typed: (optsOf(job)?.title ?? null), style: st, emoji: r.emoji, bgm: { ...b, track: bgm.view(bgm.get(b.track_id)) } };
}

/**
 * 올릴 영상 (세 플랫폼 공통): 첫 영상에 타이틀(+끝 이모지)과 배경음악을 넣은 사본.
 * audio: 'bgm' = 무료 배경음악을 넣음 (Threads·페이스북, 인스타그램 음악을 못 쓸 때 인스타그램) · 'none' = 소리 없이 (인스타그램 음악을 붙일 때)
 * 같은 영상·타이틀·스타일·곡이면 만들어 둔 사본을 다시 쓴다. 넣을 게 없으면 원본(무음). 반환 { id, title, style, emoji, track, made }
 * 원본·AI 표시(ai_generated·모델) 정보는 사본에 그대로 이어진다.
 */
async function finalVideo(job, video, { post = null, audio = 'bgm' } = {}) {
  const owner = job.owner_id || post?.owner_id;
  await ensureHookTitle(job, post);
  const t = titleInfo(job, post);
  const st = styleFor(job, post);
  const p = db.one('SELECT * FROM products WHERE id = ?', job.product_id || video.product_id);
  const r = reeltitle.resolve(t.title, st, p?.title || '');
  let track = null; let file = null;
  const b = bgmFor(job);
  if (audio === 'bgm' && b.on) {
    try {
      const got = await require('./bgm').pickFor(owner, p, { mood: b.mood, trackId: b.track_id });
      if (got) { track = got.track; file = got.file; if (job.id) rememberTrack(job, track); }
    } catch (e) { logError(owner, 'publish', e, { publication_id: job.id, step: 'bgm' }); }
  }
  if (!r.lines.length && !file) return { id: video.id, title: '', style: st, emoji: '', track: null, made: false };
  await assets.ensureSilent(video.id); // 무음 영상에서 만들어야 사본에도 원래 소리가 없음
  const src = db.one('SELECT * FROM media_assets WHERE id = ?', video.id);
  const h = require('node:crypto').createHash('sha256').update(`${r.text}\u0000${reeltitle.styleKey(st)}\u0000${track ? `bgm${track.id}` : 'nobgm'}`).digest('hex').slice(0, 10);
  const tag = `소재 #${src.id}(${String(src.file_hash || '').slice(0, 8)}) 영상 꾸미기 ${h}`;
  const have = db.one("SELECT id FROM media_assets WHERE product_id = ? AND asset_type = 'video' AND deleted_at IS NULL AND rights_note LIKE ? ORDER BY id DESC LIMIT 1", src.product_id, `${tag}%`);
  if (have) return { id: have.id, title: r.text, style: st, emoji: r.emoji, track, made: false };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-video-'));
  try {
    const out = path.join(dir, 'final.mp4');
    const made = await reeltitle.apply(assets.absPath(src.storage_key), out, t.title, st, { hint: p?.title || '', bgm: file ? { file } : null });
    const credit = track ? ` ${require('./bgm').creditOf(track)}` : '';
    const j = await assets.saveBuffer({ ownerId: owner, productId: src.product_id, filePath: out, kind: src.kind || 'original_video', sourceType: src.source_type, sourceUrl: src.source_url,
      rights: src.rights_status, rightsNote: `${tag} "${r.text.replace(/\n/g, ' ')}" [${reeltitle.styleKey(st)}${made?.font === 'fallback' ? ' 나눔글꼴' : ''}]${credit}${src.rights_note ? ` (원본: ${String(src.rights_note).slice(0, 120)})` : ''}`.slice(0, 1000),
      aiGenerated: !!src.ai_generated, model: src.generation_model || null, allowDuplicate: true, keepAudio: file ? 'bgm' : false });
    db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ? AND is_cover = 0', j.id);
    if (track) require('./bgm').markUsed(track.id);
    console.log(`[publish] 영상 꾸미기 사본 #${j.id} (소재 #${src.id}, ${reeltitle.styleKey(st)}${made?.font === 'fallback' ? ', 나눔 글꼴' : ''}${track ? `, BGM #${track.id}` : ', BGM 없음'}): ${r.text.replace(/\n/g, ' / ') || '(타이틀 없음)'}`);
    return { id: j.id, title: r.text, style: st, emoji: r.emoji, track, made: true };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
/** 예전 이름 (인스타그램 줄 기준) */
const igVideo = (post, video, audio = 'bgm') => finalVideo(jobOf(post) || { product_id: post.product_id, owner_id: post.owner_id }, video, { post, audio });

/** 올릴 사진 (세 플랫폼 공통 — 인스타그램 방식): 최대 10장, 여러 장이면 모두 4:5 JPEG, 한 장이면 비율 안에서 JPEG */
async function finalImages(owner, images) {
  const imgs = images.slice(0, IG_CAROUSEL_MAX);
  const carousel = imgs.length > 1;
  const out = [];
  for (const a of imgs) out.push({ src: a.id, id: await igImage({ owner_id: owner }, a, carousel) });
  return out;
}

/** 인스타그램 음악을 붙일 수 있는 인스타그램 줄인지 (페이스북 페이지에 연결된 계정) → { fbAcct, igUserId } 또는 null */
async function igAudioRoute(post) {
  if (!bgmFor(jobOf(post)).on) return null;
  let link;
  try { link = await social.igAudioLink(post.owner_id, post.account_id); } catch { return null; }
  if (!link?.ok || !link.fb_account_id) return null;
  try { return { fbAcct: social.resolve(post.owner_id, link.fb_account_id), igUserId: link.ig_user_id }; } catch { return null; }
}

/** 인스타그램 음악 고르기: 상품 분위기 검색어로 찾고(없으면 인기 곡), 위쪽 몇 곡 중 하나 — { audio_id, title, artist, query, mood } 또는 null */
async function pickIgAudio(post, job, route) {
  const bgm = require('./bgm');
  const p = db.one('SELECT * FROM products WHERE id = ?', job.product_id);
  const mood = bgm.moodFor(p, bgmFor(job).mood);
  for (const q of [...bgm.MOODS[mood].ig, '']) {
    const list = (await fb.igAudioSearch(post.owner_id, route.fbAcct, route.igUserId, q)).filter((a) => !a.duration_ms || a.duration_ms >= 5000);
    if (!list.length) continue;
    const top = list.slice(0, 5);
    const pick = top[Math.floor(Math.random() * top.length)];
    return { audio_id: pick.audio_id, title: pick.title, artist: pick.artist, query: q || '(인기 곡)', mood };
  }
  return null;
}

/**
 * 게시 몇 시간 전에 올릴 영상을 미리 만들어 둠 (작업 루프, 한 번에 하나) — 게시 순간에 인코딩을 기다리지 않게.
 * Threads·페이스북·인스타그램(무료 BGM) 공통 사본 1개 + 인스타그램 음악을 붙일 수 있으면 소리 없는 사본 1개.
 */
async function prepareReels({ hours = 6, limit = 1 } = {}) {
  const until = new Date(Date.now() + hours * 3600000).toISOString();
  const jobs = db.all(`SELECT DISTINCT pj.* FROM publication_jobs pj LEFT JOIN platform_posts pp ON pp.publication_id = pj.id AND pp.status = 'scheduled' AND pp.platform_post_id IS NULL
      WHERE (pj.publication_status = 'scheduled' AND pj.scheduled_at <= ?) OR (pp.id IS NOT NULL AND COALESCE(pp.scheduled_at, pj.scheduled_at) <= ?)
      ORDER BY pj.scheduled_at LIMIT 20`, until, until);
  let made = 0;
  for (const job of jobs) {
    if (made >= limit) break;
    const m = mediaPlan(job);
    if (!m.video) continue;
    try {
      const v = await finalVideo(job, m.video, { audio: 'bgm' });
      if (v.made) made++;
      const ig = db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram' AND status = 'scheduled' AND platform_post_id IS NULL", job.id);
      if (ig && !ig.media_asset_ids && made < limit && await igAudioRoute(decorate(ig))) {
        const v2 = await finalVideo(job, m.video, { post: decorate(ig), audio: 'none' });
        if (v2.made) made++;
      }
    } catch (e) { logError(job.owner_id, 'publish', e, { publication_id: job.id, step: 'final_video' }); }
  }
  return made;
}

/** 게시할 미디어 (Threads 예약에서, 이 플랫폼만 다시 올릴 때 고른 미디어가 있으면 그것): 영상이 있으면 첫 영상 하나, 아니면 사진들 */
function mediaPlan(job, post = null) {
  const raw = post?.media_asset_ids || job.media_asset_ids;
  const ids = (Array.isArray(raw) ? raw : db.J(raw, []) || []).map(Number);
  const rows = ids.map((id) => db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id)).filter(Boolean);
  const video = rows.find((a) => a.asset_type === 'video');
  return { video: video || null, images: rows.filter((a) => a.asset_type === 'image'), total: ids.length };
}

/** Threads 에 올릴 미디어 (인스타그램과 같게): { ids, kind: video|images|text, title, track, error } */
async function threadsMedia(job) {
  const m = mediaPlan(job);
  if (m.video) {
    try { const v = await finalVideo(job, m.video, { audio: 'bgm' }); return { ids: [v.id], kind: 'video', title: v.title || '', track: v.track?.id || null }; } catch (e) {
      logError(job.owner_id, 'publish', e, { publication_id: job.id, step: 'final_video' });
      return { ids: [m.video.id], kind: 'video', title: '', track: null, error: (e.message || '영상 꾸미기를 하지 못했어요').slice(0, 200) };
    }
  }
  if (m.images.length) return { ids: (await finalImages(job.owner_id, m.images)).map((f) => f.id), kind: 'images' };
  return { ids: [], kind: 'text' };
}

// ── 게시 ──
async function igPublish(post, job, acct) {
  const owner = post.owner_id;
  const c = post.containers;
  c.items = c.items || {};
  post.caption = igcaption.upgradeOldBlocks(post.caption); // 예전 고정 문구로 만든 예약도 지금 문구로
  if (post.link_no) post.caption = igcaption.setLinkNo(post.caption, post.link_no);
  const m = mediaPlan(job, post);
  if (!m.video && !m.images.length) throw new AppError('VALIDATION', { message: '올릴 사진·영상이 없어요 (예약의 미디어가 지워졌어요).' });
  if (c.next_check && Date.now() < Date.parse(c.next_check)) return;
  let creation;
  if (m.video) {
    if (!c.reel) {
      try { await assets.ensureSilent(m.video.id); } catch (e) { throw new AppError('FILE_CORRUPT', { message: `영상 #${m.video.id}을 무음 영상으로 바꾸지 못했어요.`, detail: e.detail || e.message }); }
      // 인스타그램 음악: 페이스북 페이지에 연결된 인스타그램이면 소리 없는 사본 + 인스타그램 음악(오디오 API), 아니면 무료 배경음악을 넣은 사본
      const route = c.audio_failed ? null : await igAudioRoute(post);
      let audio = null;
      if (route) {
        try { audio = await pickIgAudio(post, job, route); if (!audio) c.audio_note = '어울리는 인스타그램 음악을 찾지 못해 무료 배경음악으로 올려요.'; } catch (e) {
          c.audio_note = `인스타그램 음악을 찾지 못해 무료 배경음악으로 올려요: ${e.message}`.slice(0, 300);
          social.noteIgAudio(post.account_id, e);
          logError(owner, 'instagram', e, { platform_post_id: post.id, step: 'ig_audio' });
        }
      }
      // 타이틀(+끝 이모지)·배경음악을 넣은 사본으로 (만들지 못하면 원본으로 올리고 이유를 남김)
      let use = m.video.id;
      const make = async (kind) => {
        try { const v = await finalVideo(job, m.video, { post, audio: kind }); use = v.id; c.reel_title = v.title || ''; if (v.style) c.reel_title_style = v.style; c.bgm_track = v.track?.id || null; delete c.title_error; } catch (e) { c.title_error = e.message || '영상 꾸미기를 하지 못했어요'; logError(owner, 'instagram', e, { platform_post_id: post.id, step: 'reel_title' }); }
      };
      await make(audio ? 'none' : 'bgm');
      if (audio) {
        try {
          c.reel = await fb.igCreateContainer(owner, route.fbAcct, route.igUserId, { media_type: 'REELS', video_url: mediaUrl(use), caption: post.caption, share_to_feed: 'true',
            audio_configuration: JSON.stringify({ audio_id: audio.audio_id, audio_volume: 100, video_volume: 0 }) });
          Object.assign(c, { via: 'facebook', via_account: route.fbAcct.id, ig_user_id: route.igUserId, ig_audio: audio, bgm_track: null });
          delete c.audio_note;
        } catch (e) {
          // 인스타그램 음악으로 올리지 못함 → 무료 배경음악을 넣은 사본으로 (이 게시는 다음부터 바로)
          c.audio_failed = true;
          c.audio_note = `인스타그램 음악을 붙이지 못해 무료 배경음악으로 올려요: ${e.message}`.slice(0, 300);
          social.noteIgAudio(post.account_id, e);
          logError(owner, 'instagram', e, { platform_post_id: post.id, step: 'ig_audio_container' });
          audio = null;
          await make('bgm');
        }
      }
      c.reel_asset = use;
      if (!audio) {
        c.via = 'instagram';
        c.reel = await ig.createContainer(owner, acct, { media_type: 'REELS', video_url: mediaUrl(use), caption: post.caption, share_to_feed: 'true' });
      }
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
  // 인스타그램 음악을 붙인 릴스는 페이스북 로그인 경로(페이지 토큰)로 확인·게시
  const viaFb = creation === c.reel && c.via === 'facebook';
  const fbA = viaFb ? social.resolve(owner, c.via_account) : null;
  const st = viaFb ? await fb.igContainerStatus(owner, fbA, creation) : await ig.containerStatus(owner, acct, creation);
  if (st.status === 'ERROR' || st.status === 'EXPIRED') {
    if (viaFb) {
      // 음악을 붙인 컨테이너가 실패 → 무료 배경음악 사본으로 다시 (실패로 멈추지 않음)
      Object.assign(c, { audio_failed: true, audio_note: `인스타그램 음악을 붙인 릴스 처리 ${st.status}${st.error_message ? `: ${st.error_message}` : ''} → 무료 배경음악으로 다시 올려요.`.slice(0, 300) });
      delete c.reel; delete c.via; delete c.via_account; delete c.ig_audio;
      setState(post.id, { containers: c });
      return;
    }
    if (creation === c.reel) delete c.reel; else if (creation === c.carousel) delete c.carousel; else c.items = {};
    setState(post.id, { containers: c });
    throw new AppError('PUBLISH_FAILED', { detail: `인스타그램 미디어 처리 ${st.status}: ${st.error_message || ''}` });
  }
  if (st.status !== 'FINISHED') { c.next_check = later(COMMENT.checkMs); setState(post.id, { containers: c, status: 'waiting_media' }); return; }
  await require('./reupload').removeOld('instagram', post, acct); // 다시 올리기: 새 글이 준비된 뒤 게시 직전에 예전 게시물 삭제 (못 지우면 올리지 않음)
  c.publish_attempted_at = db.now();
  setState(post.id, { containers: c, status: 'publishing' });
  let id;
  try { id = viaFb ? await fb.igPublish(owner, fbA, c.ig_user_id, creation) : await ig.publish(owner, acct, creation); } catch (e) {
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
  const text = post.post_text || job.post_text; // 페이스북만 다시 올리며 고친 본문이 있으면 그것
  const clear = () => require('./reupload').removeOld('facebook', post, acct); // 다시 올리기: 게시 직전에 예전 게시물 삭제
  let step = 'prepare'; // prepare → upload(올리지 않은 사진 올리기) → post(게시 요청)
  let id;
  try {
    if (m.video) {
      try { await assets.ensureSilent(m.video.id); } catch (e) { throw new AppError('FILE_CORRUPT', { message: `영상 #${m.video.id}을 무음 영상으로 바꾸지 못했어요.`, detail: e.detail || e.message }); }
      // 세 플랫폼 같은 영상: 타이틀(+끝 이모지) + 무료 배경음악 (만들지 못하면 원본으로 올리고 이유를 남김)
      let use = m.video.id;
      try { const v = await finalVideo(job, m.video, { post, audio: 'bgm' }); use = v.id; c.final_asset = use; c.bgm_track = v.track?.id || null; delete c.title_error; } catch (e) { c.title_error = e.message || '영상 꾸미기를 하지 못했어요'; logError(owner, 'facebook', e, { platform_post_id: post.id, step: 'final_video' }); }
      setState(post.id, { containers: c });
      await clear();
      step = 'post';
      id = await fb.postVideo(owner, acct, mediaUrl(use), text);
    } else if (m.images.length === 1) {
      const [f] = await finalImages(owner, m.images);
      await clear();
      step = 'post';
      id = await fb.postPhoto(owner, acct, mediaUrl(f.id), text);
    } else if (m.images.length > 1) {
      c.photos = c.photos || {};
      step = 'upload';
      const imgs = await finalImages(owner, m.images); // 인스타그램과 같은 사진 (최대 10장, 4:5)
      for (const f of imgs) {
        if (c.photos[f.src]) continue;
        c.photos[f.src] = await fb.uploadPhoto(owner, acct, mediaUrl(f.id));
        setState(post.id, { containers: c });
      }
      await clear();
      step = 'post';
      id = await fb.postFeed(owner, acct, text, imgs.map((f) => c.photos[f.src]));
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
  const text = post.platform === 'facebook' ? require('./writer').stripLegacyCommentLines(job?.comment_text || '') : igText();
  if (!text || post.comment_id) { setState(post.id, { status: 'published' }); return; }
  const c = post.containers;
  if (c.comment_next && Date.now() < Date.parse(c.comment_next)) return;
  try {
    const id = post.platform === 'instagram' ? await ig.comment(post.owner_id, acct, post.platform_post_id, text) : await fb.comment(post.owner_id, acct, post.platform_post_id, text);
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
    for (const { id } of due) {
      db.run('UPDATE platform_posts SET lock_until = ? WHERE id = ?', new Date(Date.now() + 3 * 60000).toISOString(), id);
      try { await process(id); } finally { db.run('UPDATE platform_posts SET lock_until = NULL WHERE id = ?', id); }
    }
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
  const link = job ? require('./publisher').jobLink(job, p) : null;
  const name = String(cand?.name || p?.title || '').replace(/\s+/g, ' ').trim();
  // 제목: 제품 특징을 담아 지은 제목 (아직이면 상품명으로 대신) — 인포크 형식 "025. 제목"
  const short = r.link_title || igcaption.titleFromName(name);
  const no = igcaption.linkNoText(r.link_no);
  return {
    id: r.id, link_no: r.link_no, link_no_text: no, title: `${no}. ${short}`, title_text: short, title_source: r.link_title ? r.link_title_source || 'ai' : 'pending', product_title: name, link,
    image: job ? inpockImage(r.media_asset_ids ? { ...job, media_asset_ids: r.media_asset_ids } : job, no) : null,
    dm: /\{키워드\}/.test(`${s.body_block}\n${s.comment_block}`), // 고정 문구에 댓글 DM 안내가 있을 때만 인포크 자동 DM 연결
    keyword: s.dm_keyword, dm_text: `요청하신 제품 정보 보내드려요 😊\n\n${no}. ${short}\n👉 ${link || '(쿠팡파트너스 링크)'}\n\n${pub.disclosure_text}`,
    account: acct?.username ? `@${acct.username}` : acct?.name || null, scheduled_at: r.scheduled_at || job?.scheduled_at || null,
    ig_status: r.status, ig_status_label: STATUS_LABEL[r.status] || r.status, permalink: r.permalink || null,
    inpock_status: r.inpock_status, done_at: r.inpock_done_at || null,
  };
}
/** 인포크 썸네일: 게시물에 들어가는 사진 (표지 → 첫 사진, 영상뿐이면 영상 첫 장면) */
function inpockImage(job, no) {
  const raw = job.media_asset_ids;
  const ids = (Array.isArray(raw) ? raw : db.J(raw, []) || []).map(Number);
  const rows = ids.map((id) => db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id)).filter(Boolean);
  const imgs = rows.filter((a) => a.asset_type === 'image');
  const img = imgs.find((a) => a.is_cover) || imgs[0];
  if (img) {
    const ext = String(img.storage_key || '').split('.').pop() || 'jpg';
    return { asset_id: img.id, url: assets.decorate(img).thumb_url, file_url: `/api/assets/${img.id}/file`, file_name: `${no}.${ext}` };
  }
  const vid = rows.find((a) => a.asset_type === 'video');
  if (vid && vid.thumb_key) return { asset_id: vid.id, url: `/api/assets/${vid.id}/thumb`, file_url: `/api/assets/${vid.id}/thumb`, file_name: `${no}.jpg`, from_video: true };
  return null;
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

module.exports = { PLATFORMS, STATUS_LABEL, COMMENT, reelTitleFor, igVideo, finalVideo, finalImages, threadsMedia, videoSpec, videoOpts, titleInfo, styleFor, bgmFor, optsOf, prepareReels, prepare, create, updateFor, editCaption, childrenOf, cancelFor, resetFor, cancel, retry, resolveVerify, process, tick, igImage, mediaPlan, inpockList, inpockItem, inpockDone, inpockImage, fillTitles, setTitle, regenTitle, getOwned, decorate };
