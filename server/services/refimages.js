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

module.exports = { collectWebRefs, imageUrlsFromHtml };
