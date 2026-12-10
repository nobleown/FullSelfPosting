'use strict';
const { request } = require('./http');
const settings = require('../settings');
const creds = require('../credentials');

/**
 * TikHub API 어댑터.
 * 엔드포인트 경로는 운영자 설정(endpoints.*)으로 관리하며, 응답 구조 변화에 대비해
 * 게시물 객체를 재귀 탐색 후 정규화한다. 지표가 없으면 0이 아니라 null 로 남긴다.
 */
async function get(ownerId, path, params) {
  const c = creds.resolve(ownerId, 'tikhub');
  const ep = settings.getSection('endpoints');
  const url = `${ep.tikhub_base}${path}?${new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== '')).toString()}`;
  const r = await request('tikhub', url, { headers: { Authorization: `Bearer ${c.api_key}` }, ownerId, timeoutMs: 45000 });
  return r.body;
}

async function test(ownerId) {
  const ep = settings.getSection('endpoints');
  const body = await get(ownerId, ep.tikhub_user_check, {});
  const d = body?.data || {};
  const balance = d.user_data?.balance ?? d.balance ?? d.user?.balance;
  return { ok: true, detail: `인증 확인${balance != null ? ` · 잔액 ${balance}` : ''}`, raw_keys: Object.keys(d).slice(0, 10) };
}

async function searchThreads(ownerId, keyword, cursor, { fallback = false } = {}) {
  const ep = settings.getSection('endpoints');
  const path = fallback && ep.tikhub_threads_search_fallback ? ep.tikhub_threads_search_fallback : ep.tikhub_threads_search;
  const body = await get(ownerId, path, { [ep.tikhub_threads_search_param]: keyword, cursor, end_cursor: cursor });
  return { posts: findThreadsPosts(body), next: findCursor(body) };
}

/**
 * 인스타그램 인기 쇼핑 게시물: 키워드를 해시태그로 바꿔(공백 제거) 해시태그 인기 게시물을 가져온다.
 * 주 경로 v1(fetch_hashtag_posts, end_cursor) → 대체 v2(fetch_hashtag_posts, feed_type=top, pagination_token)
 */
async function searchInstagram(ownerId, keyword, cursor, { fallback = false } = {}) {
  const ep = settings.getSection('endpoints');
  const tag = String(keyword || '').replace(/^#/, '').replace(/\s+/g, '');
  const body = fallback
    ? await get(ownerId, ep.tikhub_ig_hashtag_fallback, { keyword: tag, feed_type: 'top', pagination_token: cursor })
    : await get(ownerId, ep.tikhub_ig_hashtag, { hashtag: tag, end_cursor: cursor });
  return { posts: findInstagramPosts(body), next: findIgCursor(body) };
}

function looksLikeIgPost(o) {
  return !Array.isArray(o) && !!(o.code || o.shortcode) && (o.taken_at != null || o.taken_at_timestamp != null)
    && (o.caption !== undefined || o.edge_media_to_caption || o.like_count != null || o.edge_liked_by) && !o.text_post_app_info;
}
const igImg = (x) => x?.image_versions2?.candidates?.[0]?.url || x?.display_url || x?.thumbnail_src || x?.display_uri || x?.thumbnail_url || x?.image_versions?.items?.[0]?.url || null;
function igMedia(o) {
  const one = (x) => {
    const img = igImg(x);
    const vid = x?.video_versions?.[0]?.url || x?.video_url || null;
    if (vid || x?.is_video || x?.media_type === 2) return vid || img ? { type: 'video', url: vid || img, thumb: img } : null;
    return img ? { type: 'image', url: img } : null;
  };
  const kids = o.carousel_media || o.edge_sidecar_to_children?.edges?.map((e) => e.node);
  const list = Array.isArray(kids) && kids.length ? kids.map(one) : [one(o)];
  return list.filter(Boolean).slice(0, 10);
}
function normalizeInstagramPost(o) {
  const code = o.code || o.shortcode;
  const id = String(o.pk ?? (o.id ? String(o.id).split('_')[0] : code));
  const caption = typeof o.caption === 'string' ? o.caption : o.caption?.text ?? o.edge_media_to_caption?.edges?.[0]?.node?.text ?? '';
  return {
    platform: 'instagram',
    remote_id: `ig_${id}`,
    shortcode: code,
    url: code ? `https://www.instagram.com/p/${code}/` : null,
    username: o.user?.username || o.owner?.username || null,
    text: String(caption || ''),
    posted_at: toIso(o.taken_at ?? o.taken_at_timestamp),
    like_count: num(o.like_count, o.edge_liked_by?.count, o.edge_media_preview_like?.count),
    reply_count: num(o.comment_count, o.edge_media_to_comment?.count),
    repost_count: num(o.reshare_count, o.media_repost_count),
    quote_count: null,
    view_count: num(o.play_count, o.video_view_count, o.ig_play_count),
    media: igMedia(o),
  };
}
/** 게시물 객체를 찾으면 그 안(캐러셀 자식)은 다시 보지 않는다 */
function findInstagramPosts(body) {
  const map = new Map();
  const seen = new Set();
  const visit = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 14 || seen.has(node)) return;
    seen.add(node);
    if (looksLikeIgPost(node)) {
      const p = normalizeInstagramPost(node);
      if (p.remote_id && !map.has(p.remote_id)) map.set(p.remote_id, p);
      return;
    }
    for (const v of Array.isArray(node) ? node : Object.values(node)) visit(v, depth + 1);
  };
  visit(body);
  return [...map.values()];
}
function findIgCursor(body) {
  let cur = null;
  walk(body, (o) => {
    if (cur) return;
    const c = o.pagination_token || o.end_cursor || o.next_max_id;
    if (typeof c === 'string' && c && o.has_next_page !== false && o.more_available !== false) cur = c;
  });
  return cur;
}

async function threadsPostDetail(ownerId, { postId, url }) {
  const ep = settings.getSection('endpoints');
  const params = postId ? { [ep.tikhub_threads_post_param]: postId } : { [ep.tikhub_threads_post_url_param]: url };
  const body = await get(ownerId, ep.tikhub_threads_post_detail, params);
  return findThreadsPosts(body);
}

async function searchXhs(ownerId, keyword) {
  const ep = settings.getSection('endpoints');
  const body = await get(ownerId, ep.tikhub_xhs_search, { [ep.tikhub_xhs_search_param]: keyword, page: 1 });
  return findXhsNotes(body);
}

async function searchDouyin(ownerId, keyword) {
  const ep = settings.getSection('endpoints');
  const body = await get(ownerId, ep.tikhub_douyin_search, { [ep.tikhub_douyin_search_param]: keyword, offset: 0, count: 20 });
  return findDouyinVideos(body);
}

// ---------- 정규화 ----------
function walk(node, visit, depth = 0, seen = new Set()) {
  if (!node || typeof node !== 'object' || depth > 14 || seen.has(node)) return;
  seen.add(node);
  visit(node);
  for (const v of Array.isArray(node) ? node : Object.values(node)) walk(v, visit, depth + 1, seen);
}

const num = (...vals) => {
  for (const v of vals) {
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return null; // 누락 수치는 0으로 위장하지 않는다
};

function toIso(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' || /^\d+$/.test(String(v))) {
    const n = Number(v);
    return new Date(n > 1e12 ? n : n * 1000).toISOString();
  }
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function looksLikeThreadsPost(o) {
  if (Array.isArray(o)) return false;
  const hasId = o.pk != null || o.code || o.shortcode || o.post_id || (o.id && (o.caption || o.text_post_app_info));
  const hasText = o.caption !== undefined || typeof o.text === 'string' || o.text_post_app_info;
  const hasTime = o.taken_at != null || o.timestamp != null || o.created_at != null;
  return !!(hasId && hasText && hasTime && !o.full_name);
}

function mediaOf(o) {
  const out = [];
  const pushImg = (x) => {
    const url = x?.image_versions2?.candidates?.[0]?.url || x?.display_url || x?.image_url || x?.media_url;
    const vid = x?.video_versions?.[0]?.url || x?.video_url;
    if (vid) out.push({ type: 'video', url: vid, thumb: url || null });
    else if (url) out.push({ type: 'image', url });
  };
  if (Array.isArray(o.carousel_media) && o.carousel_media.length) o.carousel_media.forEach(pushImg);
  else pushImg(o);
  return out;
}

function normalizeThreadsPost(o) {
  const info = o.text_post_app_info || {};
  const code = o.code || o.shortcode || null;
  const username = o.user?.username || o.owner?.username || o.username || null;
  const remoteId = String(o.pk ?? o.post_id ?? (o.id ? String(o.id).split('_')[0] : code));
  const text = typeof o.caption === 'string' ? o.caption : (o.caption?.text ?? o.text ?? '');
  return {
    remote_id: remoteId,
    shortcode: code,
    url: o.permalink || (code && username ? `https://www.threads.com/@${username}/post/${code}` : null),
    username,
    text: String(text || ''),
    posted_at: toIso(o.taken_at ?? o.timestamp ?? o.created_at),
    like_count: num(o.like_count, o.likes, o.like_and_view_counts?.like_count),
    reply_count: num(info.direct_reply_count, o.reply_count, o.replies_count, o.text_post_app_info?.reply_count),
    repost_count: num(info.repost_count, o.repost_count, o.reshare_count, info.reshare_count),
    quote_count: num(info.quote_count, o.quote_count),
    media: mediaOf(o),
  };
}

function findThreadsPosts(body) {
  const map = new Map();
  walk(body, (o) => {
    if (looksLikeThreadsPost(o)) {
      const p = normalizeThreadsPost(o);
      if (p.remote_id && !map.has(p.remote_id)) map.set(p.remote_id, p);
    }
  });
  return [...map.values()];
}

function findCursor(body) {
  let cur = null;
  walk(body, (o) => {
    if (cur) return;
    const c = o.end_cursor || o.next_cursor || o.next_max_id || o.cursor;
    if (typeof c === 'string' && c && (o.has_next_page !== false && o.has_more !== false)) cur = c;
  });
  return cur;
}

function findXhsNotes(body) {
  const out = new Map();
  walk(body, (o) => {
    const n = o.note_card || o.note || (o.note_id || (o.id && (o.image_list || o.images_list)) ? o : null);
    if (!n || Array.isArray(n)) return;
    const imgs = n.image_list || n.images_list || [];
    if (!Array.isArray(imgs) || !imgs.length) return;
    const id = String(n.note_id || n.id || o.id || '');
    if (!id || out.has(id)) return;
    out.set(id, {
      id,
      title: n.display_title || n.title || n.desc || '',
      url: `https://www.xiaohongshu.com/explore/${id}`,
      author: n.user?.nickname || n.user?.nick_name || null,
      images: imgs.map((i) => i.url_default || i.url || i.info_list?.[0]?.url || i.original).filter(Boolean),
      video: n.video?.media?.stream?.h264?.[0]?.master_url || n.video?.url || null,
    });
  });
  return [...out.values()];
}

function findDouyinVideos(body) {
  const out = new Map();
  walk(body, (o) => {
    const a = o.aweme_info || (o.aweme_id && o.video ? o : null);
    if (!a || out.has(a.aweme_id)) return;
    out.set(a.aweme_id, {
      id: String(a.aweme_id),
      title: a.desc || '',
      url: `https://www.douyin.com/video/${a.aweme_id}`,
      author: a.author?.nickname || null,
      video: a.video?.play_addr?.url_list?.[0] || null,
      cover: a.video?.cover?.url_list?.[0] || null,
      duration: a.video?.duration ? a.video.duration / 1000 : null,
    });
  });
  return [...out.values()];
}


// ================= 상품 발굴용 (계정 추적·댓글·해외 선행 신호) =================
async function post(ownerId, path, body) {
  const c = creds.resolve(ownerId, 'tikhub');
  const ep = settings.getSection('endpoints');
  const r = await request('tikhub', `${ep.tikhub_base}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${c.api_key}`, 'content-type': 'application/json' }, body, ownerId, timeoutMs: 60000 });
  return r.body;
}
/** 객체 안에서 첫 번째로 나오는 키 값 (문자열·숫자) */
function findVal(o, keys) {
  let v = null;
  walk(o, (n) => { if (v != null) return; for (const k of keys) if (n[k] != null && (typeof n[k] === 'string' || typeof n[k] === 'number') && n[k] !== '') { v = n[k]; return; } });
  return v;
}
/** "1.2万", "3.4w", "10万+", "1,234" → 숫자 */
function cnNum(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null;
  const s = String(v).replace(/[,+\s]/g, '');
  const m = s.match(/^([0-9.]+)(万|w|W|亿|k|K|천|만)?$/);
  if (!m) return null;
  const mul = { 万: 1e4, w: 1e4, W: 1e4, 만: 1e4, 亿: 1e8, k: 1e3, K: 1e3, 천: 1e3 }[m[2]] || 1;
  const n = Number(m[1]) * mul;
  return Number.isFinite(n) ? Math.round(n) : null;
}

/** Threads 계정 정보: 사용자 ID·팔로워 수 */
async function threadsUserInfo(ownerId, username) {
  const body = await get(ownerId, '/api/v1/threads/web/fetch_user_info', { username });
  const u = body?.data?.user || body?.data || {};
  return { user_id: String(u.pk ?? u.id ?? findVal(body?.data, ['pk', 'user_id', 'id']) ?? '') || null, follower_count: num(u.follower_count, findVal(body?.data, ['follower_count'])) };
}
/** Threads 계정의 최근 글 (최대 20여 개) */
async function threadsUserPosts(ownerId, userId) {
  const body = await get(ownerId, '/api/v1/threads/web/fetch_user_posts', { user_id: userId });
  return findThreadsPosts(body).map((p) => ({ ...p, platform: 'threads' }));
}
/** Threads 글의 댓글 본문 */
async function threadsComments(ownerId, postId) {
  return (await threadsCommentsDetailed(ownerId, postId)).map((c) => c.text);
}
/** Threads 글의 댓글 (쓴 사람 포함: 글쓴이가 직접 단 첫 댓글을 고르려고) */
async function threadsCommentsDetailed(ownerId, postId) {
  const body = await get(ownerId, '/api/v1/threads/web/fetch_post_comments', { post_id: postId });
  return findThreadsPosts(body).filter((p) => p.remote_id !== String(postId) && p.text).map((p) => ({ text: p.text, username: p.username || null, posted_at: p.posted_at || null }));
}
/** Instagram 계정 정보: 팔로워 수 */
async function igUserInfo(ownerId, username) {
  const body = await get(ownerId, '/api/v1/instagram/v1/fetch_user_info_by_username', { username });
  const d = body?.data || {};
  return { user_id: String(findVal(d, ['pk', 'id']) || '') || null, follower_count: num(findVal(d, ['follower_count']), d?.data?.edge_followed_by?.count, findVal(d, ['count'])) };
}
/** Instagram 계정의 최근 글 */
async function igUserPosts(ownerId, username) {
  const body = await get(ownerId, '/api/v1/instagram/v2/fetch_user_posts', { username });
  return findInstagramPosts(body);
}
/** Instagram 글의 댓글 본문 */
async function igComments(ownerId, code) {
  const body = await get(ownerId, '/api/v1/instagram/v2/fetch_post_comments', { code_or_url: code });
  const out = [];
  walk(body?.data, (o) => { if (typeof o.text === 'string' && (o.created_at != null || o.created_at_utc != null || o.comment_like_count != null)) out.push(o.text); });
  return out;
}

/** 도우인 영상·이미지 글 → 공통 게시물 형식 */
function normalizeAweme(a) {
  const st = a.statistics || {};
  const au = a.author || {};
  const cover = a.video?.origin_cover?.url_list?.[0] || a.video?.cover?.url_list?.[0] || a.images?.[0]?.url_list?.[0] || null;
  const play = num(st.play_count);
  return {
    platform: 'douyin', remote_id: `dy_${a.aweme_id}`, shortcode: String(a.aweme_id), url: `https://www.douyin.com/video/${a.aweme_id}`,
    username: au.unique_id || au.short_id || au.nickname || null, text: String(a.desc || ''), posted_at: toIso(a.create_time),
    like_count: num(st.digg_count), reply_count: num(st.comment_count), repost_count: null, quote_count: null,
    share_count: num(st.share_count), save_count: num(st.collect_count), view_count: play || null,
    follower_count: num(au.follower_count) || null,
    media: cover ? [{ type: 'image', url: cover }] : [],
  };
}
function findAwemes(body) {
  const map = new Map();
  walk(body, (o) => {
    const a = o.aweme_info || (o.aweme_id && (o.statistics || o.desc !== undefined) ? o : null);
    if (!a || !a.aweme_id || map.has(String(a.aweme_id))) return;
    map.set(String(a.aweme_id), normalizeAweme(a));
  });
  return [...map.values()];
}
/** 도우인 검색: 좋아요 많은 순(sort_type 1), 최근 7일(publish_time 7) */
async function douyinSearch(ownerId, keyword, { days = 7 } = {}) {
  const body = await post(ownerId, '/api/v1/douyin/search/fetch_general_search_v1', { keyword, cursor: 0, sort_type: '1', publish_time: String(days), filter_duration: '0', content_type: '0', search_id: '', backtrace: '' });
  return findAwemes(body);
}
/** 도우인 저팔로워 폭발 순위: 팔로워가 적은데 크게 터진 글 (상품의 힘으로 뜬 글을 찾기 좋음) */
async function douyinLowFan(ownerId, keyword) {
  const body = await post(ownerId, '/api/v1/douyin/billboard/fetch_hot_total_low_fan_list', { page: 1, page_size: 20, date_window: 24, keyword, tags: [] });
  const out = [];
  walk(body, (o) => {
    if (!o.item_id || o.item_title === undefined) return;
    const id = String(o.item_id);
    out.push({
      platform: 'douyin', remote_id: `dy_${id}`, shortcode: id, url: o.item_url || `https://www.douyin.com/video/${id}`,
      username: o.nick_name || null, text: String(o.item_title || ''), posted_at: toIso(o.publish_time),
      like_count: cnNum(o.like_cnt), reply_count: null, repost_count: null, quote_count: null, share_count: null, save_count: null,
      view_count: cnNum(o.play_cnt), follower_count: cnNum(o.fans_cnt),
      media: o.item_cover_url ? [{ type: 'image', url: o.item_cover_url }] : [],
    });
  });
  return out;
}
async function douyinComments(ownerId, awemeId) {
  const body = await get(ownerId, '/api/v1/douyin/web/fetch_video_comments', { aweme_id: awemeId, cursor: 0, count: 20 });
  return (body?.data?.comments || []).map((c) => c.text).filter(Boolean);
}
/** 샤오홍슈 노트 → 공통 게시물 형식 (응답 구조가 자주 바뀌어 여러 이름을 확인) */
function findXhsPosts(body) {
  const map = new Map();
  walk(body, (o) => {
    const n = o.note || o.note_card || o.note_info || (o.note_id || (o.id && (o.title !== undefined || o.display_title !== undefined || o.desc !== undefined)) ? o : null);
    if (!n || Array.isArray(n) || typeof n !== 'object') return;
    const id = String(n.note_id || n.id || o.id || '');
    if (!id || id.length < 8 || map.has(id)) return;
    const imgs = (n.images_list || n.image_list || n.images || []).map((i) => i?.url || i?.url_default || i?.url_size_large || i?.original || i?.info_list?.[0]?.url).filter(Boolean);
    const cover = n.cover?.url || n.cover?.url_default || imgs[0] || null;
    if (!cover) return;
    const ii = n.interact_info || n.interactInfo || {};
    const user = n.user || n.user_info || {};
    map.set(id, {
      platform: 'xiaohongshu', remote_id: `xhs_${id}`, shortcode: id, url: `https://www.xiaohongshu.com/explore/${id}`,
      username: user.nickname || user.nick_name || user.red_id || null, text: String([n.title || n.display_title || '', n.desc || ''].filter(Boolean).join('\n')),
      posted_at: toIso(n.timestamp ?? n.time ?? n.create_time ?? n.last_update_time),
      like_count: cnNum(n.liked_count ?? n.likes ?? ii.liked_count), reply_count: cnNum(n.comments_count ?? ii.comment_count), repost_count: null, quote_count: null,
      share_count: cnNum(n.shared_count ?? ii.share_count), save_count: cnNum(n.collected_count ?? ii.collected_count), view_count: null, follower_count: null,
      media: [{ type: 'image', url: cover }],
    });
  });
  return [...map.values()];
}
async function xhsSearchNotes(ownerId, keyword) {
  const body = await get(ownerId, '/api/v1/xiaohongshu/app_v2/search_notes', { keyword, page: 1, sort_type: 'popularity_descending' });
  return findXhsPosts(body);
}
async function xhsComments(ownerId, noteId) {
  const body = await get(ownerId, '/api/v1/xiaohongshu/app_v2/get_note_comments', { note_id: noteId });
  const out = [];
  walk(body?.data, (o) => { if (typeof o.content === 'string' && (o.id || o.create_time)) out.push(o.content); });
  return out;
}

module.exports = { cnNum, findAwemes, normalizeAweme, findXhsPosts, threadsUserInfo, threadsUserPosts, threadsComments, threadsCommentsDetailed, igUserInfo, igUserPosts, igComments, douyinSearch, douyinLowFan, douyinComments, xhsSearchNotes, xhsComments, searchInstagram, findInstagramPosts, normalizeInstagramPost, test, searchThreads, threadsPostDetail, searchXhs, searchDouyin, findThreadsPosts, normalizeThreadsPost, findXhsNotes, findDouyinVideos, findCursor, toIso };
