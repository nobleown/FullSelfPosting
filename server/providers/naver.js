'use strict';
const { request } = require('./http');
const settings = require('../settings');
const creds = require('../credentials');

/**
 * 네이버 쇼핑 검색 API (developers.naver.com 「검색」 API, 무료·하루 25,000회).
 * 한 번에 최대 100개, start 로 1,000위까지 넘겨 볼 수 있다. 쿠팡파트너스 검색(한 번 10개·시간당 10번)으로는
 * 닿지 않는 순위의 같은 상품을, 다른 판매처의 정확한 상품명·브랜드로 찾아내는 데 쓴다.
 */
const SHOP_PATH = '/v1/search/shop.json';
const strip = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();

/** @returns {Promise<{total:number, items:Array<{naver_id,title,link,image,price,mall,type,brand,maker,category}>}>} */
async function shopSearch(ownerId, query, { display = 100, start = 1, sort = 'sim' } = {}) {
  const c = creds.resolve(ownerId, 'naver');
  const q = new URLSearchParams({ query, display: String(Math.max(1, Math.min(100, display))), start: String(Math.max(1, Math.min(1000, start))), sort, exclude: 'used:rental' }).toString();
  const base = settings.getSection('endpoints').naver_base || 'https://openapi.naver.com';
  const r = await request('naver', `${base}${SHOP_PATH}?${q}`, {
    ownerId, timeoutMs: 20000, endpointLabel: 'openapi.naver.com/v1/search/shop',
    headers: { 'X-Naver-Client-Id': c.client_id, 'X-Naver-Client-Secret': c.client_secret },
  });
  const b = r.body || {};
  return {
    total: Number(b.total) || 0,
    items: (Array.isArray(b.items) ? b.items : []).map((it) => ({
      naver_id: String(it.productId || ''),
      title: strip(it.title),
      link: it.link || null,
      image: it.image || null,
      price: it.lprice ? Number(it.lprice) || null : null,
      mall: strip(it.mallName) || null,
      type: it.productType ? Number(it.productType) : null,
      brand: strip(it.brand) || null,
      maker: strip(it.maker) || null,
      category: [it.category1, it.category2, it.category3, it.category4].filter(Boolean).join(' > ') || null,
    })),
  };
}

async function test(ownerId) {
  const r = await shopSearch(ownerId, '수납선반', { display: 1 });
  return { ok: true, detail: `쇼핑 검색 응답 정상 (전체 ${r.total.toLocaleString()}건). 하루 25,000회까지 무료예요.` };
}

module.exports = { shopSearch, test, strip };
