'use strict';
const crypto = require('node:crypto');
const { request } = require('./http');
const settings = require('../settings');
const creds = require('../credentials');
const { AppError } = require('../errors');

const SEARCH_PATH = '/v2/providers/affiliate_open_api/apis/openapi/products/search';
const DEEPLINK_PATH = '/v2/providers/affiliate_open_api/apis/openapi/v1/deeplink';

/** 쿠팡 Open API HMAC 서명 (CEA algorithm=HmacSHA256) */
function authorization(method, path, query, accessKey, secretKey, date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const signedDate = `${String(date.getUTCFullYear()).slice(2)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}T${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  const message = signedDate + method + path + (query || '');
  const signature = crypto.createHmac('sha256', secretKey).update(message).digest('hex');
  return `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${signedDate}, signature=${signature}`;
}

async function call(ownerId, method, path, query, body) {
  const c = creds.resolve(ownerId, 'coupang');
  const url = `${settings.getSection('endpoints').coupang_base}${path}${query ? `?${query}` : ''}`;
  const r = await request('coupang', url, {
    method, ownerId, body,
    headers: { Authorization: authorization(method, path, query, c.access_key, c.secret_key), 'content-type': 'application/json;charset=UTF-8' },
  });
  const b = r.body || {};
  if (b.rCode && String(b.rCode) !== '0') {
    throw new AppError('PROVIDER_BAD_REQUEST', { provider: 'coupang', detail: `rCode ${b.rCode}: ${b.rMessage || ''}` });
  }
  return b;
}

/**
 * 쿠팡파트너스 사이트(채널 아이디 관리)에 등록한 채널 아이디 (쿠팡 API 의 subId). 없으면 null.
 * 등록하지 않은 채널 아이디를 보내면 수익이 정산되지 않을 수 있어, 사용자가 연결 화면에 넣은 값만 쓴다.
 * 기존 단일 채널 아이디(운영값 headbuyer)는 레거시 값으로 보존한다.
 */
function channelId(ownerId) {
  const c = creds.resolve(ownerId, 'coupang', { required: false });
  return String(c?.channel_id || '').trim() || null;
}

/** 플랫폼별 채널 아이디 기본값 (2026-12-19 사용자가 쿠팡파트너스 채널 아이디 관리에서 새로 만든 값) */
const DEFAULT_CHANNEL_IDS = { threads: 'buyerthread', instagram: 'buyerinsta', facebook: 'buyerfacebook' };
const CHANNEL_FIELDS = { threads: 'channel_id_threads', instagram: 'channel_id_instagram', facebook: 'channel_id_facebook' };
const PLATFORMS = ['threads', 'instagram', 'facebook'];

/**
 * 기본 채널 매핑을 적용할 계정인지: 기존 단일 채널 아이디가 운영 레거시 값 headbuyer 이고 운영자(또는 공용 연결)인 경우.
 * 다른 회원의 채널 아이디나 빈 값에는 운영 채널 기본값을 넣지 않는다.
 */
function defaultChannelApplies(ownerId) {
  const c = creds.resolve(ownerId, 'coupang', { required: false });
  if (!c) return false;
  if (String(c.channel_id || '').trim() !== 'headbuyer') return false;
  if (c._scope === 'shared') return true;
  try {
    return require('../db').one('SELECT role FROM users WHERE id = ?', ownerId)?.role === 'admin';
  } catch { return false; }
}

/**
 * 플랫폼별 채널 아이디(subId): 연결 화면에 저장한 채널별 값 → (운영 기본 매핑) buyerthread/buyerinsta/buyerfacebook
 * → 레거시 단일 channel_id → null. 플랫폼 인자 없이 부르면 기존 channelId 와 같다.
 */
function channelIdFor(ownerId, platform) {
  if (!platform) return channelId(ownerId);
  const c = creds.resolve(ownerId, 'coupang', { required: false });
  if (!c) return null;
  const saved = String(c[CHANNEL_FIELDS[platform]] || '').trim();
  if (saved) return saved;
  if (defaultChannelApplies(ownerId) && DEFAULT_CHANNEL_IDS[platform]) return DEFAULT_CHANNEL_IDS[platform];
  return String(c.channel_id || '').trim() || null;
}

/** 연결 화면에 미리 보여 줄 수 있는 기본 채널 매핑 (운영 계정이고 아직 저장 전일 때) */
function channelDefaults(ownerId) {
  if (!defaultChannelApplies(ownerId)) return null;
  const c = creds.resolve(ownerId, 'coupang', { required: false }) || {};
  const out = {};
  for (const p of PLATFORMS) out[p] = String(c[CHANNEL_FIELDS[p]] || '').trim() || DEFAULT_CHANNEL_IDS[p];
  return out;
}

/** 플랫폼별 채널 아이디 저장값만 (기본값·레거시 제외) */
function savedChannelIds(ownerId) {
  const c = creds.resolve(ownerId, 'coupang', { required: false });
  if (!c) return null;
  const out = {};
  for (const p of PLATFORMS) {
    const v = String(c[CHANNEL_FIELDS[p]] || '').trim();
    if (v) out[p] = v;
  }
  return Object.keys(out).length ? out : null;
}

async function search(ownerId, keyword, limit = 10) {
  const sub = channelId(ownerId);
  const query = new URLSearchParams({ keyword, limit: String(Math.min(limit, 10)), ...(sub ? { subId: sub } : {}) }).toString();
  const b = await call(ownerId, 'GET', SEARCH_PATH, query);
  return (b.data?.productData || []).map((p) => ({
    coupang_product_id: String(p.productId),
    name: p.productName,
    price: p.productPrice != null ? Math.round(Number(p.productPrice)) : null,
    image: p.productImage,
    url: p.productUrl,
    is_rocket: p.isRocket ? 1 : 0,
    category: p.categoryName,
  }));
}

/**
 * 쿠팡 상품 페이지에서 상품명·대표 사진 읽기 (검색 API 에 없는 상품을 주소로 넣었을 때). 막히면 null.
 */
async function productPage(productId, { itemId, vendorItemId } = {}) {
  const q = new URLSearchParams({ ...(itemId ? { itemId } : {}), ...(vendorItemId ? { vendorItemId } : {}) }).toString();
  const url = `https://www.coupang.com/vp/products/${productId}${q ? `?${q}` : ''}`;
  let r;
  try {
    r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(12000), headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      accept: 'text/html,application/xhtml+xml', 'accept-language': 'ko-KR,ko;q=0.9' } });
  } catch (e) { console.warn(`[coupang] 상품 페이지 ${productId} 연결 실패 ${e.message}`); return null; }
  const html = r.ok ? await r.text().catch(() => '') : '';
  const meta = (p) => html.match(new RegExp(`<meta[^>]+property=["']${p}["'][^>]+content=["']([^"']+)["']`, 'i'))?.[1]
    || html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+property=["']${p}["']`, 'i'))?.[1] || null;
  const dec = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
  const name = dec(meta('og:title')).replace(/\s*[-|]\s*쿠팡!?$/, '').replace(/^쿠팡!?\s*[-|]\s*/, '');
  const image = dec(meta('og:image'));
  if (!r.ok || !name) { console.warn(`[coupang] 상품 페이지 ${productId} 읽기 실패 HTTP ${r.status} ${html ? 'og 없음' : ''}`.trim()); return null; }
  const price = Number(String(html.match(/"salePrice"\s*:\s*"?([\d,]+)/)?.[1] || html.match(/class="total-price"[^>]*>\s*<strong>([\d,]+)/)?.[1] || '').replace(/,/g, '')) || null;
  return { coupang_product_id: String(productId), name, image: image ? (image.startsWith('//') ? `https:${image}` : image) : null, price, url, is_rocket: /rocket/i.test(html.slice(0, 200000).match(/badge[^>]*rocket[^>]*/i)?.[0] || '') ? 1 : 0 };
}

/** 쿠팡 주소에서 상품 ID·옵션 ID 읽기 (www.coupang.com/vp/products/숫자, m.coupang.com, link.coupang.com 단축 주소는 서버에서 따라가 확인) */
async function parseProductUrl(input) {
  let u = String(input || '').match(/https?:\/\/[^\s"'<>]+/)?.[0] || '';
  if (!u) return null;
  if (/^https?:\/\/link\.coupang\.com\//.test(u)) {
    try {
      const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { 'user-agent': 'Mozilla/5.0' } });
      const loc = r.headers.get('location');
      if (loc) u = new URL(loc, u).toString();
      const pk = u.match(/pageKey=(\d+)/)?.[1];
      if (pk) return { productId: pk, itemId: u.match(/itemId=(\d+)/)?.[1] || null, vendorItemId: u.match(/vendorItemId=(\d+)/)?.[1] || null, keyword: null };
    } catch { return null; }
  }
  const id = u.match(/coupang\.com\/(?:vp|vm)\/products\/(\d+)/)?.[1];
  if (!id) return null;
  let keyword = null;
  try { keyword = new URL(u).searchParams.get('q'); } catch { /* 주소 일부 */ }
  return { productId: id, itemId: u.match(/[?&]itemId=(\d+)/)?.[1] || null, vendorItemId: u.match(/[?&]vendorItemId=(\d+)/)?.[1] || null, keyword };
}

/**
 * 붙여 넣은 쿠팡 주소 읽기. 파트너스 링크(link.coupang.com · coupa.ng)는 서버에서 이동 주소를 따라가(최대 3번)
 * 상품 번호·옵션 번호·내 파트너스 태그(lptag)·채널 아이디(subid)를 읽는다. 쿠팡 주소가 아니면 null.
 */
async function readLink(input) {
  const raw = String(input || '').match(/https?:\/\/[^\s"'<>]+/)?.[0] || '';
  let u;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const partner = host === 'link.coupang.com' || host === 'coupa.ng';
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (!partner && !/(^|\.)coupang\.com$/.test(host)) return null;
  const idOf = (x) => x.searchParams.get('pageKey') || x.pathname.match(/\/(?:vp|vm)\/products\/(\d+)/)?.[1] || null;
  let to = u;
  for (let hop = 0; hop < 3 && !idOf(to) && /^(link\.coupang\.com|coupa\.ng)$/i.test(to.hostname); hop++) {
    const r = await fetch(to.toString(), { redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { 'user-agent': 'Mozilla/5.0' } });
    const loc = r.headers.get('location');
    if (!loc) break;
    to = new URL(loc, to);
  }
  const q = (k) => to.searchParams.get(k) || null;
  const productId = idOf(to);
  return {
    partner, url: u.toString(), landing: to.toString(), productId: productId && /^\d+$/.test(productId) ? productId : null,
    itemId: q('itemId'), vendorItemId: q('vendorItemId'), lptag: q('lptag') || u.searchParams.get('lptag'), subId: q('subid') || q('subId') || u.searchParams.get('subid'), keyword: q('q'),
  };
}

/** 파트너스 링크. subId(채널 아이디)를 넣으면 쿠팡 리포트에서 그 채널의 클릭·주문을 따로 볼 수 있다 */
async function deeplink(ownerId, urls, { subId = channelId(ownerId) } = {}) {
  const b = await call(ownerId, 'POST', DEEPLINK_PATH, '', { coupangUrls: urls, ...(subId ? { subId } : {}) });
  return b.data || [];
}

const REPORT_PATH = '/v2/providers/affiliate_open_api/apis/openapi/v1/reports';
/** 쿠팡파트너스 리포트 (clicks | orders | commission), 날짜 yyyyMMdd */
async function report(ownerId, kind, startDate, endDate, page = 0) {
  const query = new URLSearchParams({ startDate, endDate, page: String(page) }).toString();
  const b = await call(ownerId, 'GET', `${REPORT_PATH}/${kind}`, query);
  return Array.isArray(b.data) ? b.data : Array.isArray(b.data?.content) ? b.data.content : [];
}

/** 카테고리별 베스트 상품 (쿠팡이 정한 인기 순위). 발굴에서는 "흔한 상품" 감점용으로만 쓴다 */
const BEST_PATH = '/v2/providers/affiliate_open_api/apis/openapi/products/bestcategories';
async function bestCategory(ownerId, categoryId, limit = 100) {
  const query = new URLSearchParams({ limit: String(Math.min(100, limit)) }).toString();
  const b = await call(ownerId, 'GET', `${BEST_PATH}/${categoryId}`, query);
  return (Array.isArray(b.data) ? b.data : []).map((p) => ({ coupang_product_id: String(p.productId), productName: p.productName, rank: p.rank ?? null }));
}

async function test(ownerId) {
  const items = await search(ownerId, '수납선반', 1);
  return { ok: true, detail: `상품 검색 응답 정상 (${items.length}건). 검색 API는 시간당 호출 제한이 있습니다.` };
}

module.exports = { authorization, channelId, channelIdFor, channelDefaults, savedChannelIds, DEFAULT_CHANNEL_IDS, CHANNEL_FIELDS, PLATFORMS, readLink, search, deeplink, report, bestCategory, test, productPage, parseProductUrl };
