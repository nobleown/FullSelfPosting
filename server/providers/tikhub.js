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

module.exports = { test, searchThreads, threadsPostDetail, searchXhs, searchDouyin, findThreadsPosts, normalizeThreadsPost, findXhsNotes, findDouyinVideos, findCursor, toIso };
