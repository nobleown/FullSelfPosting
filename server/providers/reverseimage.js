'use strict';
const { request } = require('./http');
const creds = require('../credentials');
const { AppError } = require('../errors');

/**
 * 이미지 역검색 어댑터 (지시서 STEP 4-A). 공급자를 바꿔 끼울 수 있게 결과를 같은 모양으로 맞춘다.
 *   - google_vision: Google Cloud Vision 웹 감지 (사진을 그대로 보냄, 공개 주소 불필요)
 *   - serpapi: SerpApi Google Lens (공개 사진 주소 필요 → 서버가 잠깐 쓰는 서명 주소를 만든다)
 * Google Lens 소비자 화면을 자동으로 쓰는 공식 API는 없다고 보고, 키가 연결된 공급자만 쓴다.
 * 결과: { provider, status, coupang:[{productId,itemId,vendorItemId,url,title,thumb,evidence}], others:[{title,url,source,evidence}], entities:[], guess }
 *   evidence: exact(같은 사진) / partial(사진 일부 일치) / visual(비슷한 사진)
 */
const PROVIDERS = ['google_vision', 'serpapi'];

/** 오류 → 공급자 상태 (지시서 §6.2) */
function statusOf(e) {
  const c = e?.code || '';
  if (c === 'PROVIDER_NOT_CONFIGURED') return 'NOT_CONFIGURED';
  if (c === 'PROVIDER_AUTH_FAILED') return 'AUTH_ERROR';
  if (c === 'PROVIDER_FORBIDDEN' || c === 'PROVIDER_PAYMENT_REQUIRED') return 'ACCESS_RESTRICTED';
  if (c === 'PROVIDER_RATE_LIMITED') return 'RATE_LIMITED';
  if (c === 'PROVIDER_TIMEOUT') return 'TIMEOUT';
  return 'ERROR';
}

const stripTags = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
/** 쿠팡 페이지 제목에서 사이트 이름 빼기 */
const coupangTitle = (t) => stripTags(t).replace(/\s*[-|]\s*쿠팡!?\s*$/, '').replace(/^쿠팡!?\s*[-|]\s*/, '').trim();

/**
 * 쿠팡 상품 상세 주소만 후보로 (검색·카테고리·광고 중간 페이지 제외). 옵션 식별용 itemId·vendorItemId 는 보존.
 * @returns {{productId, itemId, vendorItemId, url} | null}
 */
function coupangProduct(url) {
  let u;
  try { u = new URL(String(url)); } catch { return null; }
  if (!/(^|\.)coupang\.com$/.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/(?:vp|vm)\/products\/(\d{5,})\/?$/);
  if (!m) return null;
  const itemId = u.searchParams.get('itemId') || null;
  const vendorItemId = u.searchParams.get('vendorItemId') || null;
  const q = new URLSearchParams({ ...(itemId ? { itemId } : {}), ...(vendorItemId ? { vendorItemId } : {}) }).toString();
  return { productId: m[1], itemId, vendorItemId, url: `https://www.coupang.com/vp/products/${m[1]}${q ? `?${q}` : ''}` };
}

/** 같은 상품 번호는 더 강한 증거 하나로 */
const RANK = { exact: 3, partial: 2, visual: 1 };
function mergeCoupang(list) {
  const by = new Map();
  for (const x of list) {
    const k = `${x.productId}:${x.itemId || ''}`;
    const prev = by.get(k);
    if (!prev || RANK[x.evidence] > RANK[prev.evidence]) by.set(k, { ...prev, ...x, title: x.title || prev?.title || null, thumb: x.thumb || prev?.thumb || null });
  }
  return [...by.values()].sort((a, b) => RANK[b.evidence] - RANK[a.evidence]);
}

/** Google Cloud Vision 웹 감지 응답 → 공통 모양 */
function parseVision(body) {
  const w = body?.responses?.[0]?.webDetection || {};
  const err = body?.responses?.[0]?.error;
  if (err) throw new AppError(err.code === 7 ? 'PROVIDER_FORBIDDEN' : err.code === 8 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_BAD_RESPONSE', { provider: 'google_vision', detail: String(err.message || '').slice(0, 200) });
  const coupang = [];
  const others = [];
  for (const pg of w.pagesWithMatchingImages || []) {
    const evidence = (pg.fullMatchingImages || []).length ? 'exact' : (pg.partialMatchingImages || []).length ? 'partial' : 'visual';
    const cp = coupangProduct(pg.url);
    const thumb = (pg.fullMatchingImages || pg.partialMatchingImages || [])[0]?.url || null;
    if (cp) coupang.push({ ...cp, title: coupangTitle(pg.pageTitle) || null, thumb, evidence });
    else if (pg.url) others.push({ title: stripTags(pg.pageTitle).slice(0, 140), url: pg.url, source: (() => { try { return new URL(pg.url).hostname; } catch { return ''; } })(), evidence });
  }
  return {
    coupang: mergeCoupang(coupang), others: others.slice(0, 15),
    entities: (w.webEntities || []).filter((e) => e.description).slice(0, 8).map((e) => String(e.description).slice(0, 60)),
    guess: (w.bestGuessLabels || []).map((g) => g.label).filter(Boolean).join(', ').slice(0, 80),
    similar_images: (w.visuallySimilarImages || []).length,
  };
}

/** SerpApi Google Lens 응답 → 공통 모양 */
function parseLens(body) {
  if (body?.error && !/hasn't returned any results/i.test(body.error)) throw new AppError(/invalid api key/i.test(body.error) ? 'PROVIDER_AUTH_FAILED' : /run out of searches|plan/i.test(body.error) ? 'PROVIDER_PAYMENT_REQUIRED' : 'PROVIDER_BAD_RESPONSE', { provider: 'serpapi', detail: String(body.error).slice(0, 200) });
  const coupang = [];
  const others = [];
  const take = (list, evidence) => {
    for (const v of list || []) {
      const cp = coupangProduct(v.link);
      if (cp) coupang.push({ ...cp, title: coupangTitle(v.title) || null, thumb: v.thumbnail || v.image || null, evidence, price: v.price?.extracted_value ?? null });
      else if (v.link) others.push({ title: stripTags(v.title).slice(0, 140), url: v.link, source: v.source || '', evidence });
    }
  };
  take(body?.exact_matches, 'exact');
  take(body?.visual_matches, 'visual');
  return { coupang: mergeCoupang(coupang), others: others.slice(0, 15), entities: [], guess: '', similar_images: (body?.visual_matches || []).length };
}

/**
 * 사진 한 장 역검색.
 * @param {object} o { provider, image: Buffer (google_vision), imageUrl: 공개 주소 (serpapi) }
 */
async function search(ownerId, { provider, image, imageUrl }) {
  if (provider === 'google_vision') {
    const c = creds.resolve(ownerId, 'google_vision');
    const r = await request('google_vision', `https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(c.api_key)}`, {
      method: 'POST', ownerId, timeoutMs: 30000, endpointLabel: 'vision.googleapis.com/v1/images:annotate',
      headers: { 'content-type': 'application/json' },
      body: { requests: [{ image: { content: image.toString('base64') }, features: [{ type: 'WEB_DETECTION', maxResults: 30 }], imageContext: { webDetectionParams: { includeGeoResults: true } } }] },
    });
    return parseVision(r.body);
  }
  if (provider === 'serpapi') {
    const c = creds.resolve(ownerId, 'serpapi');
    if (!imageUrl) throw new AppError('PROVIDER_BAD_REQUEST', { provider: 'serpapi', message: '공개 사진 주소가 없어 SerpApi 역검색을 할 수 없어요 (PUBLIC_BASE_URL 필요).' });
    const q = new URLSearchParams({ engine: 'google_lens', url: imageUrl, hl: 'ko', country: 'kr', api_key: c.api_key }).toString();
    const r = await request('serpapi', `https://serpapi.com/search.json?${q}`, { ownerId, timeoutMs: 60000, endpointLabel: 'serpapi.com/search google_lens' });
    return parseLens(r.body);
  }
  throw new AppError('VALIDATION', { message: `알 수 없는 역검색 공급자: ${provider}` });
}

/** 연결된 역검색 공급자 (우선순위 순) */
function configured(ownerId) {
  return PROVIDERS.filter((p) => creds.resolve(ownerId, p, { required: false }));
}

/** 연결 테스트 (과금 없음): Vision 은 빈 요청, SerpApi 는 계정 정보 조회 */
const tests = {
  google_vision: async (ownerId) => {
    const c = creds.resolve(ownerId, 'google_vision');
    await request('google_vision', `https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(c.api_key)}`, { method: 'POST', ownerId, headers: { 'content-type': 'application/json' }, body: { requests: [] }, endpointLabel: 'vision.googleapis.com/v1/images:annotate (test)' });
    return { ok: true, detail: 'Cloud Vision API 키 확인 (Cloud Vision API 사용 설정·결제 계정이 필요해요. 월 1,000회 무료).' };
  },
  serpapi: async (ownerId) => {
    const c = creds.resolve(ownerId, 'serpapi');
    const r = await request('serpapi', `https://serpapi.com/account.json?api_key=${encodeURIComponent(c.api_key)}`, { ownerId, endpointLabel: 'serpapi.com/account.json' });
    const left = r.body?.total_searches_left ?? r.body?.plan_searches_left;
    return { ok: true, detail: `SerpApi 계정 확인${r.body?.plan_name ? ` (${r.body.plan_name})` : ''}${left != null ? ` · 남은 검색 ${left}회` : ''}` };
  },
};

module.exports = { PROVIDERS, search, configured, statusOf, parseVision, parseLens, coupangProduct, coupangTitle, mergeCoupang, tests };
