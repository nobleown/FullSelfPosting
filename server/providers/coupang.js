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

async function search(ownerId, keyword, limit = 10) {
  const query = new URLSearchParams({ keyword, limit: String(Math.min(limit, 10)) }).toString();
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

/** 파트너스 링크. subId 를 넣으면 쿠팡 리포트에서 그 링크의 클릭·주문을 따로 볼 수 있다 (글·상품별 성과 측정) */
async function deeplink(ownerId, urls, { subId } = {}) {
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

module.exports = { authorization, search, deeplink, report, bestCategory, test };
