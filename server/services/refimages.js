'use strict';
const db = require('../db');
const creds = require('../credentials');
const products = require('./products');
const assets = require('./assets');
const { logError } = require('./logs');

/**
 * 상품 단독 참고 이미지 확보 (AI 이미지가 원래 상품과 똑같이 나오도록)
 * - 상품 정보 수집(구글 검색 그라운딩)에서 찾은 제조사·판매처 페이지의 대표 이미지(og:image 등)를 모은다.
 * - Gemini 가 쿠팡 대표 사진과 비교해 "같은 모델·같은 모양·같은 색"이고 "상품만 나온 사진"인 것만 남긴다 (최대 3장).
 * - 이 이미지는 AI 생성 기준으로만 쓰고 게시하지 않는다 (rights: reference_only, include_in_post 0).
 * - 쿠팡 상품 페이지는 직접 크롤링하지 않는다.
 */
const MAX_REFS = 3;

function imageUrlsFromHtml(html, baseUrl) {
  const out = [];
  const add = (u) => { try { const x = new URL(u.replace(/&amp;/g, '&'), baseUrl).toString(); if (/^https?:/.test(x) && !out.includes(x)) out.push(x); } catch { /* 무시 */ } };
  for (const re of [/<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image)["'][^>]*content=["']([^"']+)["']/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:og:image|twitter:image)["']/gi,
    /<link[^>]+rel=["']image_src["'][^>]*href=["']([^"']+)["']/gi]) {
    let m;
    while ((m = re.exec(html))) add(m[1]);
  }
  // JSON-LD Product.image
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (n) => { if (!n || typeof n !== 'object') return; if (/Product/i.test(String(n['@type'] || ''))) { const im = n.image; (Array.isArray(im) ? im : [im]).forEach((x) => typeof x === 'string' ? add(x) : x?.url && add(x.url)); } Object.values(n).forEach(walk); };
      walk(JSON.parse(m[1]));
    } catch { /* 잘못된 JSON */ }
  }
  return out.filter((u) => !/logo|icon|sprite|favicon|banner_default|placeholder/i.test(u)).slice(0, 3);
}

async function download(ownerId, url, max = 6 * 1024 * 1024) {
  const { request } = require('../providers/http');
  const r = await request('download', url, { raw: true, ownerId, timeoutMs: 15000, endpointLabel: 'reference page' });
  return r.body && r.body.length <= max ? r.body : null;
}

async function collectWebRefs(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  if (attrs.web_refs_checked_at) return { added: 0, skipped: 'done' };
  const mark = (extra = {}) => products.patch(ownerId, productId, { attributes: { web_refs_checked_at: db.now(), ...extra } });
  const base = db.one("SELECT * FROM media_assets WHERE product_id = ? AND kind = 'original_image' AND source_type = 'coupang' AND deleted_at IS NULL ORDER BY is_cover DESC, id LIMIT 1", productId);
  const sources = (attrs.product_info?.sources || []).map((s) => s.uri).filter((u) => typeof u === 'string' && /^https?:\/\//.test(u)).slice(0, 6);
  if (!base || !sources.length || !creds.resolve(ownerId, 'gemini', { required: false })) { mark(); return { added: 0, skipped: !base ? 'no_coupang_image' : !sources.length ? 'no_sources' : 'no_gemini' }; }
  // 1) 출처 페이지의 대표 이미지 후보
  const cands = [];
  for (const uri of sources) {
    if (cands.length >= 8) break;
    try {
      const html = (await download(ownerId, uri, 3 * 1024 * 1024))?.toString('utf8') || '';
      for (const u of imageUrlsFromHtml(html, uri)) if (cands.length < 8 && !cands.some((c) => c.url === u)) cands.push({ url: u, page: uri });
    } catch { /* 페이지 못 읽음 */ }
  }
  const imgs = [];
  for (const c of cands) {
    try {
      const buf = await download(ownerId, c.url);
      const t = buf && assets.sniff(buf);
      if (t?.type === 'image') imgs.push({ ...c, buf, mime: t.mime });
    } catch { /* 이미지 못 받음 */ }
  }
  if (!imgs.length) { mark({ web_refs: [] }); return { added: 0, skipped: 'no_images' }; }
  // 2) Gemini: 같은 상품 + 상품만 나온 사진인지
  const gemini = require('../providers/gemini');
  const parts = [{ text: [
    '첫 번째 이미지는 판매 중인 상품의 쿠팡 대표 사진입니다. 그 뒤의 후보 이미지마다 판정하세요.',
    'same_product: 브랜드·모델·형태·구조·색상·비율이 첫 이미지의 상품과 완전히 같은 상품이면 true (비슷한 다른 모델·다른 색상이면 false).',
    'product_only: 상품만 또렷하게 나온 사진이면 true (사람·생활 장면 위주, 포장 상자만, 글자 가득한 배너, 여러 상품 모음이면 false).',
  ].join('\n') }, gemini.imagePart(assets.readFile(base), base.mime)];
  imgs.forEach((im, i) => { parts.push({ text: `[후보 ${i + 1}]` }); parts.push(gemini.imagePart(im.buf, im.mime)); });
  let verdict = [];
  try {
    const r = await gemini.generateJSON({ ownerId, temperature: 0, parts, system: '당신은 이커머스 상품 동일성 검수자입니다. 확실하지 않으면 false 로 판정합니다.',
      schema: { type: 'OBJECT', required: ['items'], properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', required: ['index', 'same_product', 'product_only'], properties: { index: { type: 'INTEGER' }, same_product: { type: 'BOOLEAN' }, product_only: { type: 'BOOLEAN' } } } } } } });
    verdict = r.json?.items || [];
    const cost = require('../settings').getSection('budget').gemini_call_krw || 0;
    if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `상품 참고 이미지 확인 · 상품 #${productId}` });
  } catch (e) { logError(ownerId, 'refimages', e, { product_id: productId }); mark(); return { added: 0, error: e.code }; }
  // 3) 통과한 것만 생성 참고용으로 저장 (게시 안 함)
  const saved = [];
  for (const v of verdict) {
    const im = imgs[Number(v.index) - 1];
    if (!im || !v.same_product || !v.product_only || saved.length >= MAX_REFS) continue;
    try {
      const a = await assets.saveBuffer({ ownerId, productId, buffer: im.buf, kind: 'original_image', sourceType: 'web', sourceUrl: im.url, rights: 'reference_only', rightsNote: `상품 참고 이미지 (출처 ${im.page}) · AI 생성 기준 전용, 게시 안 함` });
      db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', a.id);
      saved.push(a.id);
    } catch (e) { if (e.code !== 'ASSET_DUPLICATE') logError(ownerId, 'refimages', e, { product_id: productId }); }
  }
  mark({ web_refs: saved });
  return { added: saved.length, checked: imgs.length };
}

/** 본문 이미지까지 (후기·블로그는 사용 사진이 본문에 있음) */
function allImageUrls(html, baseUrl, max = 8) {
  const out = imageUrlsFromHtml(html, baseUrl);
  const add = (u) => { try { const x = new URL(String(u).replace(/&amp;/g, '&').trim().split(/\s+/)[0], baseUrl).toString(); if (/^https?:/.test(x) && !out.includes(x)) out.push(x); } catch { /* 무시 */ } };
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const src = (tag.match(/\b(?:data-lazy-src|data-src|data-original|src)=["']([^"']+)["']/i) || [])[1];
    if (src) add(src);
  }
  return out.filter((u) => !/logo|icon|sprite|favicon|emoji|avatar|profile|blank|spacer|pixel|\.svg|\.gif(\?|$)|ad[sv]?[_-]|banner/i.test(u)).slice(0, max);
}
/** 네이버 블로그는 본문이 iframe 이라 모바일 주소로 */
function fetchableUrl(u) {
  try {
    const x = new URL(u);
    if (x.hostname === 'blog.naver.com') {
      const id = x.searchParams.get('blogId'); const no = x.searchParams.get('logNo');
      if (id && no) return `https://m.blog.naver.com/${id}/${no}`;
      return u.replace('://blog.naver.com', '://m.blog.naver.com');
    }
  } catch { /* 그대로 */ }
  return u;
}

/**
 * 실제 사용 사진 자동 확보: 같은 모델명으로 구글 검색(Gemini 검색 그라운딩) → 후기·블로그·상세페이지의 이미지 수집 →
 * Gemini 가 쿠팡 대표 사진과 비교해 "같은 상품을 실제로 쓰는 장면(손 위치·나오는 곳이 보이는)"만 골라 최대 2장 저장.
 * 작동 방식 분석·이미지 생성·검수의 근거로만 쓰고 게시하지 않는다 (source_type usage_ref, reference_only).
 */
async function collectUsageRefs(ownerId, productId, { force = false } = {}) {
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  if (attrs.usage_refs_checked_at && !force) return { added: 0, skipped: 'done' };
  const mark = (extra = {}) => products.patch(ownerId, productId, { attributes: { usage_refs_checked_at: db.now(), ...extra } });
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return { added: 0, skipped: 'no_gemini' };
  const base = db.one("SELECT * FROM media_assets WHERE product_id = ? AND kind = 'original_image' AND COALESCE(source_type, '') != 'usage_ref' AND deleted_at IS NULL ORDER BY is_cover DESC, id LIMIT 1", productId);
  if (!base) { mark(); return { added: 0, skipped: 'no_product_image' }; }
  const cand = p.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const name = [attrs.brand, attrs.model, attrs.category].filter(Boolean).join(' ') || attrs.product_name || cand?.name || p.title;
  const gemini = require('../providers/gemini');
  const visual = require('./visual');
  const settings = require('../settings');
  // 1) 구글 검색: 같은 모델을 실제로 쓰는 모습이 담긴 페이지
  let pages = [];
  try {
    const r = await gemini.groundedSearch({ ownerId, prompt: [
      `다음 상품을 실제로 사용하는 모습(손으로 쥐고 쓰는 장면, 작동하는 장면) 사진이 있는 한국어 후기·블로그·리뷰·상품 상세페이지를 구글에서 찾아 주세요.`,
      `상품: ${name}`, cand?.name && cand.name !== name ? `판매명: ${cand.name}` : '',
      '같은 브랜드·같은 모델만. 비슷한 다른 제품은 제외. 찾은 페이지의 제목과 주소를 목록으로 알려 주세요.',
    ].filter(Boolean).join('\n') });
    pages = r.sources.map((s) => s.uri);
    const k = settings.getSection('budget').gemini_search_krw || 0;
    if (k) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: k, note: `실제 사용 사진 검색 · 상품 #${productId}` });
  } catch (e) { logError(ownerId, 'refimages', e, { product_id: productId, step: 'usage_search' }); }
  pages = [...new Set([...pages, ...(attrs.product_info?.sources || []).map((s) => s.uri)].filter((u) => typeof u === 'string' && /^https?:\/\//.test(u)))].slice(0, 8);
  if (!pages.length) { mark({ usage_refs: [] }); return { added: 0, skipped: 'no_pages' }; }
  // 2) 페이지 이미지 수집 (작은 아이콘 제외)
  const urls = [];
  for (const pg of pages) {
    if (urls.length >= 24) break;
    try {
      const html = (await download(ownerId, fetchableUrl(pg), 3 * 1024 * 1024))?.toString('utf8') || '';
      for (const u of allImageUrls(html, fetchableUrl(pg))) if (urls.length < 24 && !urls.some((x) => x.url === u)) urls.push({ url: u, page: pg });
    } catch { /* 페이지 못 읽음 */ }
  }
  const imgs = [];
  for (const c of urls) {
    if (imgs.length >= 16) break;
    try {
      const buf = await download(ownerId, c.url);
      if (!buf || buf.length < 15 * 1024) continue; // 아이콘·썸네일 제외
      const t = assets.sniff(buf);
      if (t?.type !== 'image') continue;
      const small = await visual.shrink(buf);
      if (small) imgs.push({ ...c, buf, mime: t.mime, small });
    } catch { /* 이미지 못 받음 */ }
  }
  if (!imgs.length) { mark({ usage_refs: [] }); return { added: 0, skipped: 'no_images', pages: pages.length }; }
  // 3) Gemini: 같은 상품 + 실제 사용 장면만 (8장씩)
  const picks = [];
  const baseSmall = await visual.shrink(assets.readFile(base));
  for (let i = 0; i < imgs.length; i += 8) {
    const batch = imgs.slice(i, i + 8);
    const parts = [{ text: [
      '첫 이미지는 판매 상품의 쿠팡 대표 사진입니다. 후보마다 판정하세요.',
      'same_product: 브랜드·모델·형태·색이 같은 상품이면 true (비슷한 다른 제품이면 false).',
      'in_use: 사람이 이 상품을 실제로 쓰는 장면이면 true — 손으로 잡는 위치, 누르는 부위, 내용물·결과가 나오는 곳이 보이면 가장 좋음. 상품만 놓인 사진·포장·글자 배너는 false.',
      'score: 상품을 쓰는 방법이 얼마나 분명하게 보이는지 0~100.',
    ].join('\n') }, gemini.imagePart(baseSmall?.buf || assets.readFile(base), baseSmall?.mime || base.mime)];
    batch.forEach((im, j) => { parts.push({ text: `[후보 ${j + 1}]` }); parts.push(gemini.imagePart(im.small.buf, im.small.mime)); });
    try {
      const r = await gemini.generateJSON({ ownerId, temperature: 0, parts, system: '당신은 이커머스 상품 사진 검수자입니다. 확실하지 않으면 false 로 판정합니다.',
        schema: { type: 'OBJECT', required: ['items'], properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', required: ['index', 'same_product', 'in_use', 'score'], properties: {
          index: { type: 'INTEGER' }, same_product: { type: 'BOOLEAN' }, in_use: { type: 'BOOLEAN' }, score: { type: 'INTEGER' } } } } } } });
      for (const v of r.json?.items || []) {
        const im = batch[Number(v.index) - 1];
        if (im && v.same_product && v.in_use && Number(v.score) >= 60) picks.push({ ...im, score: Number(v.score) });
      }
      const k = settings.getSection('budget').gemini_call_krw || 0;
      if (k) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: k, note: `실제 사용 사진 확인 · 상품 #${productId}` });
    } catch (e) { logError(ownerId, 'refimages', e, { product_id: productId, step: 'usage_judge' }); }
  }
  // 4) 가장 분명한 2장 저장 (생성·검수 참고 전용)
  const saved = [];
  for (const im of picks.sort((a, b) => b.score - a.score)) {
    if (saved.length >= 2) break;
    try {
      const a = await assets.saveBuffer({ ownerId, productId, buffer: im.buf.length <= 6 * 1024 * 1024 ? im.buf : im.small.buf, kind: 'original_image', sourceType: 'usage_ref', sourceUrl: im.url, rights: 'reference_only',
        rightsNote: `구글 검색으로 찾은 실제 사용 사진 (출처 ${im.page}) · AI 생성·검수 기준 전용, 게시 안 함` });
      db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', a.id);
      saved.push(a.id);
    } catch (e) { if (e.code !== 'ASSET_DUPLICATE') logError(ownerId, 'refimages', e, { product_id: productId }); }
  }
  mark({ usage_refs: saved });
  return { added: saved.length, checked: imgs.length, pages: pages.length };
}

module.exports = { collectWebRefs, collectUsageRefs, imageUrlsFromHtml, allImageUrls, fetchableUrl, download };
