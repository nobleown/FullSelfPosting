'use strict';
/**
 * 삭제 후 다시 올리기 (2026-12-15 사용자 요청)
 * 이미 올라간 글의 본문·사진·영상을 고쳐야 할 때 플랫폼별로 예전 게시물을 지우고 고친 내용으로 다시 올린다.
 * - 같은 예약 줄(Threads 예약 · 인스타그램/페이스북 게시 줄)을 그대로 쓰고, 예전 게시물(ID·주소·고치기 전 내용)은 replaced 에 남긴다.
 * - 예전 게시물은 새 글이 준비된 뒤 게시 직전에 지운다. 지우지 못하면 새 글을 올리지 않는다 (같은 글이 두 개 남지 않게).
 * - 인스타그램 로그인 방식 API는 삭제가 되는지 확인되지 않아, 거부되면 앱에서 직접 지운 뒤 "앱에서 지웠어요 · 올리기"로 이어 간다.
 * - 예전 게시물을 지우기 전에 취소하면 원래대로(게시 완료) 되돌린다.
 * - 인스타그램 프로필링크 번호는 그대로 (인포크에 등록한 번호가 계속 맞게).
 */
const db = require('../db');
const threads = require('../providers/threads');
const ig = require('../providers/instagram');
const fb = require('../providers/facebook');
const products = require('./products');
const writer = require('./writer');
const igcaption = require('./igcaption');
const reeltitle = require('./reeltitle');
const { AppError } = require('../errors');

const PLATFORMS = ['threads', 'instagram', 'facebook'];
const LABEL = { threads: 'Threads', instagram: '인스타그램', facebook: '페이스북' };
const DONE = ['published', 'comment_failed']; // 올라간 글
const OPEN = ['scheduled', 'failed']; // 게시를 시작하기 전 (되돌리기·"앱에서 지웠어요" 가능)
const TABLE = (w) => (w === 'threads' ? 'publication_jobs' : 'platform_posts');
const statusOf = (w, r) => (w === 'threads' ? r.publication_status : r.status);

const hist = (r) => db.J(r?.replaced, []);
/** 새 글을 올리기 전에 지울 예전 게시물 (없으면 null) */
function pending(r) { const h = hist(r); const x = h[h.length - 1]; return x && !x.deleted_at ? x : null; }
/** 화면용 요약 */
function state(r) {
  const h = hist(r);
  const x = h[h.length - 1];
  if (!x) return null;
  return { waiting_delete: !x.deleted_at, old_permalink: x.permalink || null, at: x.at, deleted_at: x.deleted_at || null, deleted_by: x.deleted_by || null, times: h.length };
}
const save = (w, id, h) => db.run(`UPDATE ${TABLE(w)} SET replaced = ? WHERE id = ?`, db.S(h), id);

// "없는 게시물" 응답 (지운 뒤 · 이미 지워진 게시물 확인용)
const missing = (e) => e?.code === 'PROVIDER_ENDPOINT_NOT_FOUND' || /does not exist|not exist|cannot be loaded|not found|nonexist|no longer available|has been deleted/i.test(String(e?.detail || e?.message || ''));

function failure(w, err) {
  const net = ['PROVIDER_NETWORK', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'PROVIDER_RATE_LIMITED'].includes(err.code);
  const msg = net ? `${LABEL[w]} 예전 게시물을 지우는 중 응답을 받지 못했어요. "재시도"를 누르면 다시 지워 봐요.`
    : w === 'threads' ? 'Threads가 예전 글 삭제를 거부했어요. 토큰에 삭제 권한(threads_delete)이 없으면 이렇게 돼요. 계정 연결에서 threads_delete 권한을 넣은 토큰으로 바꾸거나, Threads 앱에서 예전 글(첫 댓글 포함)을 직접 지운 뒤 "앱에서 지웠어요 · 올리기"를 눌러 주세요.'
      : w === 'instagram' ? '인스타그램이 API로 게시물 삭제를 받아 주지 않았어요. 인스타그램 앱에서 예전 게시물을 직접 지운 뒤 "앱에서 지웠어요 · 올리기"를 눌러 주세요.'
        : '페이스북이 예전 게시물 삭제를 거부했어요(페이지 토큰의 pages_manage_posts 권한 확인). 페이스북 페이지에서 직접 지운 뒤 "앱에서 지웠어요 · 올리기"를 눌러 주세요.';
  return new AppError('DELETE_FAILED', { provider: w, message: `${msg} 새 글은 같은 글이 두 개 남지 않게 아직 올리지 않았어요.`, detail: `${err.code || 'ERROR'}: ${err.detail || err.message || ''}`.slice(0, 300) });
}

/**
 * 게시 직전: 지울 예전 게시물이 있으면 지운다 (Threads는 첫 댓글 → 본문 순서).
 * 지우기가 거부되면 게시물이 아직 있는지 확인해, 이미 없으면 지운 것으로 보고 이어 간다.
 * 아직 있으면 DELETE_FAILED 를 던져 새 글을 올리지 않는다.
 */
async function removeOld(w, row, acct) {
  if (!pending(row)) return false;
  const owner = row.owner_id;
  const del = (id) => (w === 'threads' ? threads.deletePost(owner, id, acct) : w === 'instagram' ? ig.deleteMedia(owner, acct, id) : fb.deletePost(owner, acct, id));
  const get = (id) => (w === 'threads' ? threads.getPost(owner, id, acct, 'id') : w === 'instagram' ? ig.getMedia(owner, acct, id) : fb.getPost(owner, acct, id));
  const h = hist(row);
  const e = h[h.length - 1];
  e.removed = e.removed || [];
  let gone = false;
  for (const id of [w === 'threads' ? e.comment_id : null, e.post_id].filter(Boolean)) {
    if (e.removed.includes(id)) continue;
    try { await del(id); } catch (err) {
      if (err.code === 'PROVIDER_AUTH_FAILED') throw err; // 토큰 문제는 그대로 (계정 연결 상태에 표시)
      let still = true;
      try { await get(id); } catch (g) { if (missing(g)) still = false; }
      if (still) {
        e.last_error = `${err.code || ''} ${err.detail || err.message || ''}`.trim().slice(0, 300);
        save(w, row.id, h);
        throw failure(w, err);
      }
      gone = true; // 이미 지워진 게시물
    }
    e.removed.push(id);
    save(w, row.id, h);
  }
  e.deleted_at = db.now();
  e.deleted_by = gone ? 'gone' : 'api';
  delete e.last_error;
  save(w, row.id, h);
  row.replaced = db.S(h);
  if (w === 'threads') db.run("DELETE FROM post_metrics WHERE kind = 'shop' AND ref_id = ?", row.id); // 새 글 성과는 새로
  console.log(`[publish] 다시 올리기: ${LABEL[w]} 예전 게시물 지움 (${w === 'threads' ? '예약' : '게시 줄'} #${row.id}${gone ? ', 이미 없음' : ''})`);
  return true;
}

function rowsOf(ownerId, pubId) {
  const job = require('./publisher').getOwned(ownerId, pubId);
  const kids = db.all("SELECT * FROM platform_posts WHERE publication_id = ? AND owner_id = ? AND status != 'cancelled'", pubId, ownerId);
  return { job, kids: Object.fromEntries(kids.map((k) => [k.platform, k])) };
}
const canStart = (w, r) => !!r && !!r.platform_post_id && DONE.includes(statusOf(w, r)) && !pending(r);

/** 다시 올리기 화면용: 플랫폼별 지금 내용 + 고를 수 있는 미디어 */
/** 상품 초안에 저장된 후킹 타이틀 후보 (다시 올리기 화면에서 고르게) */
function hookTitlesOf(k) {
  const p = k.product_id ? db.one('SELECT draft FROM products WHERE id = ?', k.product_id) : null;
  const t = db.J(p?.draft, {}).ig?.reel_titles;
  return Array.isArray(t) ? t.slice(0, 5) : [];
}
function info(ownerId, pubId) {
  const publisher = require('./publisher');
  const crosspost = require('./crosspost');
  const videotitle = require('./videotitle');
  const base = publisher.editInfo(ownerId, pubId);
  const { job, kids } = rowsOf(ownerId, pubId);
  // 플랫폼별 영상 타이틀 (2026-12-18): 이 화면에서도 플랫폼마다 넣기/빠기를 보고 고칠 수 있게
  const jobRow = db.one('SELECT * FROM publication_jobs WHERE id = ?', pubId);
  const titleOf = (w) => videotitle.plan(jobRow, { platform: w, ig: w === 'instagram' ? kids.instagram : null });
  const ta = job.account_id ? db.one('SELECT username, label FROM threads_accounts WHERE id = ?', job.account_id) : null;
  const sa = (k) => db.one('SELECT username, name, label FROM social_accounts WHERE id = ?', k.account_id) || {};
  const jobIds = job.media_asset_ids.map(Number);
  const platforms = {
    threads: { eligible: canStart('threads', job), status: job.publication_status, status_label: job.status_label, reupload: state(job), permalink: job.permalink || null,
      account: ta ? ta.label || `@${ta.username}` : null, username: ta?.username || null, post_text: job.post_text, comment_text: writer.stripLegacyCommentLines(job.comment_text || ''), media_asset_ids: jobIds,
      reel_title: titleOf('threads').title || '', reel_title_style: titleOf('threads').style },
  };
  for (const [w, k] of Object.entries(kids)) {
    const a = sa(k);
    const d = crosspost.decorate(k);
    platforms[w] = {
      id: k.id, eligible: canStart(w, k), status: k.status, status_label: d.status_label, reupload: state(k), permalink: k.permalink || null,
      account: a.label || (a.username ? `@${a.username}` : a.name || null), username: a.username || a.name || null,
      media_asset_ids: db.J(k.media_asset_ids, null)?.map(Number) || jobIds,
      ...(w === 'instagram' ? { caption: k.caption || '', comment_text: k.comment_text || '', link_no: k.link_no, video_title: k.video_title, reel_title: d.reel_title || '', reel_title_style: d.reel_title_style, reel_titles: hookTitlesOf(k) }
        : { post_text: k.post_text || job.post_text, reel_title: titleOf(w).title || '', reel_title_style: titleOf(w).style }),
    };
  }
  return { ...base, publication: { ...base.publication, replaced: undefined }, platforms };
}

function snap(w, r) {
  const keys = w === 'threads'
    ? ['post_text', 'comment_text', 'media_asset_ids', 'dedupe_key', 'platform_container_ids', 'publication_status', 'scheduled_at', 'actually_used', 'attempts', 'last_error_code', 'last_error_message', 'video_title_platforms']
    : ['caption', 'comment_text', 'video_title', 'video_title_style', 'media_asset_ids', 'post_text', 'scheduled_at', 'status', 'containers', 'attempts', 'last_error_code', 'last_error_message'];
  const prev = {};
  for (const k of keys) prev[k] = r[k] ?? null;
  if (w === 'threads') { prev.media_asset_ids = db.S(r.media_asset_ids || []); prev.platform_container_ids = db.S(r.platform_container_ids || {}); }
  // 화면용으로 모양을 바꾼 값(플랫폼별 타이틀 체크 = 객체)은 DB 에 넣을 JSON 문자열로 돌려 둔다
  if (prev.video_title_platforms && typeof prev.video_title_platforms === 'object') prev.video_title_platforms = db.S(prev.video_title_platforms);
  return { at: db.now(), post_id: r.platform_post_id, comment_id: r.comment_id || null, permalink: r.permalink || null, published_at: r.published_at || null, deleted_at: null, prev };
}

/**
 * 다시 올리기 예약.
 * body: { platforms: ['threads','instagram','facebook'], media_asset_ids?, scheduled_at?(비우면 지금), actually_used?,
 *         threads: { post_text?, comment_text? }, instagram: { caption?, video_title?, video_title_style?, deleted_manually? }, facebook: { post_text? } }
 * 보내지 않은 항목은 지금 내용 그대로. 예약할 때와 같은 검사(미디어 권리·검수, 광고 표시·링크, 써 보지 않은 경험)를 다시 한다.
 */
function start(ownerId, pubId, body = {}) {
  const publisher = require('./publisher');
  const { job, kids } = rowsOf(ownerId, pubId);
  // 플랫폼별 영상 타이틀 ON/OFF (2026-12-18): 예약에 남기고, 다시 올리는 글도 그대로 따른다
  const flags = require('./videotitle').flagsPatch(body.video_title_platforms);
  const now = db.now();
  const want = PLATFORMS.filter((w) => (Array.isArray(body.platforms) ? body.platforms : []).map(String).includes(w));
  if (!want.length) throw new AppError('VALIDATION', { message: '다시 올릴 플랫폼을 하나 이상 골라 주세요.' });
  const rowFor = (w) => (w === 'threads' ? job : kids[w]);
  for (const w of want) {
    const r = rowFor(w);
    if (!r) throw new AppError('VALIDATION', { message: `${LABEL[w]}에는 이 글을 올리지 않았어요.` });
    if (pending(r)) throw new AppError('CONFLICT', { message: `${LABEL[w]}은(는) 이미 다시 올리기를 기다리고 있어요.` });
    if (!canStart(w, r)) throw new AppError('CONFLICT', { message: `${LABEL[w]}에 올라간 글만 다시 올릴 수 있어요.` });
    if (r.lock_until && r.lock_until > now) throw new AppError('CONFLICT', { message: '지금 게시를 처리하는 중이에요. 잠시 후 다시 시도해 주세요.' });
  }
  const p = products.getOwned(job.product_id, ownerId);
  let when = now;
  if (body.scheduled_at) {
    const t = new Date(body.scheduled_at);
    if (Number.isNaN(t.getTime())) throw new AppError('VALIDATION', { message: '예약 시간이 올바르지 않아요.' });
    if (t.toISOString() > now) when = t.toISOString();
  }
  const used = body.actually_used !== undefined ? !!body.actually_used : publisher.usedOf(job, p);
  const jobIdsNow = job.media_asset_ids.map(Number);
  const curMedia = (w) => (w === 'threads' ? jobIdsNow : db.J(kids[w].media_asset_ids, null)?.map(Number) || jobIdsNow);
  let picked = null;
  if (body.media_asset_ids !== undefined && body.media_asset_ids !== null) {
    if (!Array.isArray(body.media_asset_ids)) throw new AppError('VALIDATION', { message: '미디어 목록이 올바르지 않아요.' });
    picked = publisher.videoFirst(ownerId, body.media_asset_ids.map(Number));
  }
  const mediaFor = (w) => picked || curMedia(w);
  const aiOf = {};
  for (const w of want) {
    const ids = mediaFor(w);
    const gone = ids.filter((x) => !db.one('SELECT id FROM media_assets WHERE id = ? AND deleted_at IS NULL', x));
    if (gone.length) throw new AppError('VALIDATION', { message: `${LABEL[w]}에 올릴 미디어(#${gone.join(', #')})가 지워졌어요.`, hint: '미디어를 다시 골라 주세요.' });
    if (w === 'instagram' && !ids.length) throw new AppError('VALIDATION', { message: '인스타그램은 사진이나 영상이 있어야 올릴 수 있어요.' });
    aiOf[w] = publisher.checkMedia(ownerId, p, ids);
  }
  const fail = (v) => { const f = v.issues[0]; throw new AppError(f.code, { message: f.message, detail: v.issues.slice(1).map((i) => i.message).join(' / ') || undefined }); };
  const norm = (t) => String(t ?? '').replace(/\r\n?/g, '\n').trim();
  const link = publisher.jobLink(job, p);
  const reviews = require('./reviews').usedFor(p);
  const plan = {};
  if (want.includes('threads')) {
    const post = body.threads?.post_text !== undefined ? norm(body.threads.post_text) : job.post_text;
    if (!post) throw new AppError('VALIDATION', { message: 'Threads 본문이 비어 있어요.' });
    const comment = body.threads?.comment_text !== undefined ? writer.stripLegacyCommentLines(norm(body.threads.comment_text)) : (job.comment_text || '');
    const ids = mediaFor('threads');
    const v = writer.validateDraft({ post_text: post, comment_text: comment, actually_used: used, link_url: link, hasAiMedia: aiOf.threads, reviews, key_points: String(db.J(p.draft, {}).key_points || '') });
    if (!v.ok) fail(v);
    const dedupe = publisher.dedupeKey(ownerId, p.id, ids, post, job.account_id);
    const dup = db.one('SELECT * FROM publication_jobs WHERE dedupe_key = ? AND id != ?', dedupe, job.id);
    if (dup && dup.publication_status !== 'cancelled') throw new AppError('CONFLICT', { message: '같은 내용의 다른 예약이 이미 있어요.', detail: `예약 #${dup.id}` });
    plan.threads = { post, comment, ids, dedupe, dup };
  }
  const jobPost = plan.threads?.post ?? job.post_text;
  const jobComment = plan.threads ? plan.threads.comment : (job.comment_text || '');
  const jobIds = plan.threads?.ids ?? jobIdsNow;
  if (want.includes('instagram')) {
    const k = kids.instagram;
    const raw = body.instagram?.caption !== undefined ? norm(body.instagram.caption) : (k.caption || '');
    const caption = k.link_no ? igcaption.setLinkNo(raw, k.link_no) : raw;
    const v = igcaption.validate(caption, { actuallyUsed: used, hasAi: aiOf.instagram });
    if (!v.ok) fail(v);
    const vt = body.instagram?.video_title;
    const vs = body.instagram?.video_title_style;
    plan.instagram = { caption, video_title: typeof vt === 'string' ? reeltitle.clean(vt) : vt === null ? null : k.video_title,
      video_title_style: vs ? db.S(reeltitle.style(vs, require('./crosspost').decorate(k).reel_title_style)) : k.video_title_style ?? null, ids: mediaFor('instagram'), manual: !!body.instagram?.deleted_manually };
  }
  if (want.includes('facebook')) {
    const k = kids.facebook;
    const text = body.facebook?.post_text !== undefined ? norm(body.facebook.post_text) : (k.post_text || jobPost);
    if (!text) throw new AppError('VALIDATION', { message: '페이스북 본문이 비어 있어요.' });
    const v = writer.validateDraft({ post_text: text, comment_text: jobComment, actually_used: used, link_url: link, hasAiMedia: aiOf.facebook, reviews, key_points: String(db.J(p.draft, {}).key_points || '') });
    if (!v.ok) fail(v);
    plan.facebook = { text, ids: mediaFor('facebook') };
  }
  db.tx(() => {
    if (flags) db.run('UPDATE publication_jobs SET video_title_platforms = ? WHERE id = ?', db.S(flags), job.id);
    if (plan.threads) {
      const t = plan.threads;
      if (t.dup) { db.run('DELETE FROM platform_posts WHERE publication_id = ?', t.dup.id); db.run('DELETE FROM publication_jobs WHERE id = ?', t.dup.id); }
      db.run(`UPDATE publication_jobs SET post_text = ?, comment_text = ?, media_asset_ids = ?, dedupe_key = ?, platform_container_ids = '{}', publication_status = 'scheduled',
              platform_post_id = NULL, comment_id = NULL, permalink = NULL, published_at = NULL, scheduled_at = ?, attempts = 0, last_error_code = NULL, last_error_message = NULL,
              actually_used = ?, replaced = ? WHERE id = ?`,
      t.post, t.comment || null, db.S(t.ids), t.dedupe, when, used ? 1 : 0, db.S([...hist(job), snap('threads', job)]), job.id);
    } else if (body.actually_used !== undefined) db.run('UPDATE publication_jobs SET actually_used = ? WHERE id = ?', used ? 1 : 0, job.id);
    for (const w of ['instagram', 'facebook']) {
      const x = plan[w];
      if (!x) continue;
      const k = kids[w];
      const entry = snap(w, k);
      if (x.manual) Object.assign(entry, { deleted_at: now, deleted_by: 'manual' });
      db.run(`UPDATE platform_posts SET caption = ?, video_title = ?, video_title_style = ?, media_asset_ids = ?, post_text = ?, scheduled_at = ?, status = 'scheduled', containers = '{}',
              platform_post_id = NULL, comment_id = NULL, permalink = NULL, published_at = NULL, attempts = 0, last_error_code = NULL, last_error_message = NULL, replaced = ?, updated_at = ? WHERE id = ?`,
      w === 'instagram' ? x.caption : k.caption, w === 'instagram' ? x.video_title : k.video_title, w === 'instagram' ? x.video_title_style : k.video_title_style ?? null,
      x.ids.join(',') === jobIds.join(',') ? null : db.S(x.ids), // 이 플랫폼만 다른 미디어
      w === 'facebook' && x.text !== jobPost ? x.text : null, // 페이스북만 다른 본문
      plan.threads ? null : when, // Threads도 다시 올리면 Threads 예약 시간을 따름
      db.S([...hist(k), entry]), now, k.id);
    }
  });
  if (plan.instagram && body.instagram?.video_title_style) require('./social').rememberReelStyle(kids.instagram.account_id, db.J(plan.instagram.video_title_style, null));
  console.log(`[publish] 다시 올리기 예약 #${job.id} (상품 #${p.id}): ${want.map((w) => LABEL[w]).join(', ')} · ${when === now ? '지금' : when}`);
  const pub = publisher.getOwned(ownerId, pubId);
  delete pub.replaced;
  return { publication: pub, platforms: want, scheduled_at: when };
}

/**
 * 되돌리기: 예전 게시물을 아직 지우지 않았으면 다시 올리기를 취소하고 원래대로(게시 완료) 돌린다.
 * only 가 없으면 이 예약의 모든 플랫폼. 되돌린 플랫폼 목록을 돌려준다.
 */
function restore(ownerId, pubId, only = null) {
  const { job, kids } = rowsOf(ownerId, pubId);
  const rows = [['threads', job], ...Object.entries(kids)].filter(([w, r]) => (!only || only === w) && pending(r));
  const now = db.now();
  for (const [w, r] of rows) {
    if (!OPEN.includes(statusOf(w, r)) || (r.lock_until && r.lock_until > now)) throw new AppError('CONFLICT', { message: `${LABEL[w]} 게시를 처리하는 중이라 되돌릴 수 없어요. 잠시 후 다시 시도해 주세요.` });
  }
  const out = [];
  db.tx(() => {
    for (const [w, r] of rows) {
      const h = hist(r);
      const e = h.pop();
      const v = e.prev || {};
      if (w === 'threads') {
        const clash = v.dedupe_key && db.one('SELECT id FROM publication_jobs WHERE dedupe_key = ? AND id != ?', v.dedupe_key, r.id);
        db.run(`UPDATE publication_jobs SET post_text = ?, comment_text = ?, media_asset_ids = ?, dedupe_key = ?, platform_container_ids = ?, publication_status = ?, scheduled_at = ?,
                actually_used = ?, attempts = ?, last_error_code = ?, last_error_message = ?, platform_post_id = ?, comment_id = ?, permalink = ?, published_at = ?, video_title_platforms = ?, replaced = ? WHERE id = ?`,
        v.post_text, v.comment_text, v.media_asset_ids, clash ? r.dedupe_key : v.dedupe_key, v.platform_container_ids || '{}', v.publication_status || 'published', v.scheduled_at,
        v.actually_used, v.attempts || 0, v.last_error_code, v.last_error_message, e.post_id, e.comment_id, e.permalink, e.published_at, v.video_title_platforms ?? null, h.length ? db.S(h) : null, r.id);
      } else {
        db.run(`UPDATE platform_posts SET caption = ?, comment_text = ?, video_title = ?, video_title_style = ?, media_asset_ids = ?, post_text = ?, scheduled_at = ?, status = ?, containers = ?, attempts = ?,
                last_error_code = ?, last_error_message = ?, platform_post_id = ?, comment_id = ?, permalink = ?, published_at = ?, replaced = ?, updated_at = ? WHERE id = ?`,
        v.caption, v.comment_text, v.video_title, v.video_title_style ?? null, v.media_asset_ids, v.post_text, v.scheduled_at, v.status || 'published', v.containers || '{}', v.attempts || 0,
        v.last_error_code, v.last_error_message, e.post_id, e.comment_id, e.permalink, e.published_at, h.length ? db.S(h) : null, now, r.id);
      }
      out.push(w);
    }
  });
  if (out.length) console.log(`[publish] 다시 올리기 취소(원래대로) #${pubId}: ${out.map((w) => LABEL[w]).join(', ')}`);
  return out;
}

/** 예전 게시물을 사용자가 앱에서 직접 지움 → 지운 것으로 표시하고 새 글 올리기를 이어 간다 */
function markDeleted(ownerId, pubId, w) {
  if (!PLATFORMS.includes(w)) throw new AppError('VALIDATION', { message: '플랫폼을 골라 주세요.' });
  const { job, kids } = rowsOf(ownerId, pubId);
  const r = w === 'threads' ? job : kids[w];
  if (!r || !pending(r)) throw new AppError('CONFLICT', { message: '지울 예전 게시물이 없어요.' });
  const st = statusOf(w, r);
  if (!OPEN.includes(st) || (r.lock_until && r.lock_until > db.now())) throw new AppError('CONFLICT', { message: '지금 게시를 처리하는 중이에요. 잠시 후 다시 시도해 주세요.' });
  const h = hist(r);
  Object.assign(h[h.length - 1], { deleted_at: db.now(), deleted_by: 'manual' });
  delete h[h.length - 1].last_error;
  if (w === 'threads') {
    db.run(`UPDATE publication_jobs SET replaced = ?${st === 'failed' ? ", publication_status = 'scheduled', scheduled_at = ?, last_error_code = NULL, last_error_message = NULL" : ''} WHERE id = ?`,
      ...[db.S(h), ...(st === 'failed' ? [db.now()] : []), r.id]);
    db.run("DELETE FROM post_metrics WHERE kind = 'shop' AND ref_id = ?", r.id);
  } else {
    db.run(`UPDATE platform_posts SET replaced = ?${st === 'failed' ? ", status = 'scheduled', last_error_code = NULL, last_error_message = NULL" : ''}, updated_at = ? WHERE id = ?`, db.S(h), db.now(), r.id);
  }
  console.log(`[publish] 다시 올리기: ${LABEL[w]} 예전 게시물을 앱에서 지웠다고 표시 (예약 #${pubId})`);
  return { platform: w, status: st === 'failed' ? 'scheduled' : st };
}

module.exports = { PLATFORMS, pending, state, removeOld, info, start, restore, markDeleted };
