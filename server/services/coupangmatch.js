'use strict';
const db = require('../db');
const products = require('./products');
const settings = require('../settings');
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * 샤오홍슈·도우인 → 쿠팡파트너스 같은 상품 찾기 (지시서 STEP 4~7, §6)
 *   1) 원본 상품 사진으로 이미지 역검색 → 같은 사진을 쓴 쿠팡 상품 페이지(실제 페이지 제목)
 *   2) 그 페이지의 실제 상품명을 그대로 쿠팡파트너스에서 검색 → 같은 상품 번호인지 확인 (파트너스 링크는 API 가 준 것만)
 *   3) 검색에서 빠지면: 사진 증거가 있는 실제 쿠팡 주소만 파트너스 딥링크로 보완
 *   4) 그래도 같은 상품이 없으면 상품 특징 검색어로 쿠팡파트너스를 더 찾는다 (rankCandidates)
 * 판정은 항목별(외형 30·구조 25·기능 20·브랜드/모델 15·규격 10) 점수와 확인율로 code 가 정한다 (AI 자기 보고 확률을 그대로 쓰지 않음).
 */
const cfg = () => settings.getSection('match');
const J = (s, d) => db.J(s, d);

// ───────────── 실행 기록 (공급자 상태·검색 횟수) ─────────────
function newRun() {
  return { searches: 0, cached: 0, statuses: {}, paths: {}, notes: [] };
}
/** 공급자 상태 기록: 이미 실패로 기록된 공급자는 OK 로 덮지 않음 */
function mark(run, key, status) {
  const order = { OK: 0, NO_RESULTS: 1, NOT_CONFIGURED: 2, RATE_LIMITED: 3, TIMEOUT: 3, ERROR: 3, AUTH_ERROR: 4, ACCESS_RESTRICTED: 4 };
  const prev = run.statuses[key];
  if (!prev || (order[status] ?? 3) >= (order[prev] ?? 3) || prev === 'NO_RESULTS') run.statuses[key] = status;
}
const statusOf = (e) => require('../providers/reverseimage').statusOf(e);

// ───────────── 쿠팡 검색 (캐시 + 시간당 제한) ─────────────
/** 최근 1시간 쿠팡 검색 API 호출 수 (발굴·직접 검색 포함) */
function searchesLastHour(ownerId) {
  const hourAgo = new Date(Date.now() - 3600000).toISOString();
  return db.one("SELECT COUNT(*) AS c FROM api_usage WHERE owner_id = ? AND provider = 'coupang' AND endpoint LIKE '%products/search%' AND created_at >= ?", ownerId, hourAgo).c;
}
/**
 * 쿠팡 검색 시간당 한도가 need 번 비는 시각 (최근 1시간 호출 중 오래된 것부터 1시간이 지나는 때) + 2분 여유.
 * 실제 쿠팡이 429 를 준 경우처럼 기록으로 알 수 없으면 15분 뒤.
 */
function quotaFreeAt(ownerId, need = 3) {
  const hourAgo = new Date(Date.now() - 3600000).toISOString();
  const rows = db.all("SELECT created_at FROM api_usage WHERE owner_id = ? AND provider = 'coupang' AND endpoint LIKE '%products/search%' AND created_at >= ? ORDER BY created_at", ownerId, hourAgo);
  const k = rows.length - cfg().partners_search_hourly_max + need - 1;
  const at = k >= 0 && rows[Math.min(k, rows.length - 1)] ? Date.parse(rows[Math.min(k, rows.length - 1)].created_at) + 3600000 : Date.now() + 15 * 60000;
  return new Date(Math.max(at, Date.now()) + 2 * 60000).toISOString();
}
const cacheKey = (kw) => String(kw || '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * 쿠팡파트너스 상품 검색 (같은 검색어는 캐시, 상품 1건 매칭당·시간당 상한).
 * 상한에 걸리면 호출하지 않고 PROVIDER_RATE_LIMITED.
 */
async function search(ownerId, keyword, run) {
  const kw = String(keyword || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (!kw) return [];
  const c = cfg();
  const hit = db.one('SELECT result, created_at FROM coupang_search_cache WHERE keyword = ?', cacheKey(kw));
  if (hit && Date.now() - Date.parse(hit.created_at) < c.search_cache_hours * 3600000) {
    if (run) run.cached += 1;
    return J(hit.result, []);
  }
  if (run && run.searches >= c.partners_search_per_run_max) throw new AppError('PROVIDER_RATE_LIMITED', { provider: 'coupang', message: `이번 매칭의 쿠팡 검색 횟수(${c.partners_search_per_run_max}번)를 다 썼어요.` });
  if (searchesLastHour(ownerId) >= c.partners_search_hourly_max) throw new AppError('PROVIDER_RATE_LIMITED', { provider: 'coupang', message: '쿠팡 검색 API 시간당 제한에 가까워 잠시 쉬어요.', hint: '1시간 안에 다시 시도하면 이어서 찾아요.' });
  if (run) run.searches += 1;
  const items = await require('../providers/coupang').search(ownerId, kw, 10);
  db.run('INSERT INTO coupang_search_cache (keyword, result, created_at) VALUES (?,?,?) ON CONFLICT(keyword) DO UPDATE SET result = excluded.result, created_at = excluded.created_at', cacheKey(kw), db.S(items), db.now());
  return items;
}

// ───────────── 특징 검색어 순서 (지시서 STEP 7) ─────────────
const ANGLE_ORDER = { brand: 0, design: 1, target: 2, feature: 3, category: 4 };
/**
 * 쿠팡파트너스 특징 검색어 순서: 짧은 검색어(4단어 이하)만, 관점 순서(브랜드 → 디자인 → 사용자·장소 → 기능 → 품목명)로 두되
 * 먼저 품목 이름(마지막 단어)이 서로 다른 검색어를 하나씩 → 품목을 잘못 알아봐도(예: 수전을 연장기로) 다른 품목 이름으로도 찾게.
 * 쿠팡 검색 API 는 검색어당 10개만 주므로 같은 품목 안에서도 디자인 표현을 여러 개 쓴다.
 */
function planQueries(a, extra = [], max = 10) {
  const matching = require('./matching');
  const lookQ = a.look && a.category ? `${String(a.look).replace(/\s*(모양|형태)$/, '')} ${a.category}` : '';
  const bm = a.brand || a.model ? [a.brand, a.model, a.category].filter(Boolean).join(' ') : '';
  const kws = [...(a.ko_keywords || [])].sort((x, y) => (ANGLE_ORDER[x.angle] ?? 5) - (ANGLE_ORDER[y.angle] ?? 5)).map((k) => k.q);
  const pool = matching.cleanQueries([bm, ...kws, lookQ, ...(a.alt_names || []), ...(a.search_queries || []), ...extra, a.category], 40).filter((q) => q.split(' ').length <= 4);
  const head = (q) => q.split(' ').at(-1);
  const out = [];
  const heads = new Set();
  for (const q of pool) if (!heads.has(head(q))) { heads.add(head(q)); out.push(q); }
  for (const q of pool) if (!out.includes(q)) out.push(q);
  // 첫 검색어는 관점 순서상 가장 앞선 것(디자인 등)으로
  if (pool[0] && out[0] !== pool[0]) out.splice(out.indexOf(pool[0]), 1), out.unshift(pool[0]);
  return out.slice(0, max);
}

// ───────────── 이미지 역검색 ─────────────
const REVERSE_V = 1;
/**
 * 상품 사진(상품 영역을 자른 사진 우선)으로 역검색. 첫 호출은 가장 좋은 사진 1장, 쿠팡 페이지를 못 찾으면 다른 각도로 (최대 reverse_images_max 장).
 * 같은 사진·같은 공급자는 캐시. 공급자 하나가 실패해도 나머지 경로는 계속.
 */
async function reverseFind(ownerId, productId, run = newRun()) {
  const rev = require('../providers/reverseimage');
  const mf = require('./matchframes');
  const a = J(products.getOwned(productId, ownerId).attributes, {});
  const provs = rev.configured(ownerId);
  const out = { v: REVERSE_V, at: db.now(), statuses: {}, images: [], coupang: [], others: [], entities: [], guess: '', calls: 0, cached: 0 };
  for (const p of rev.PROVIDERS) if (!provs.includes(p)) out.statuses[p] = 'NOT_CONFIGURED';
  const imgs = (a.match_images || []).slice(0, cfg().reverse_images_max);
  if (!provs.length || !imgs.length) {
    if (provs.length && !imgs.length) for (const p of provs) out.statuses[p] = 'NO_RESULTS';
    for (const [k, v] of Object.entries(out.statuses)) mark(run, `reverse_${k}`, v);
    products.patch(ownerId, productId, { attributes: { reverse_find: out } });
    return out;
  }
  const config = require('../config');
  const sec = require('../security');
  const budget = settings.getSection('budget');
  const dead = new Set();
  for (const m of imgs) {
    const img = mf.read(productId, m);
    if (!img) continue;
    out.images.push({ name: img.name, label: m.label });
    for (const p of provs) {
      if (dead.has(p)) continue;
      let res = null;
      const cached = db.one('SELECT result, created_at FROM reverse_search_cache WHERE provider = ? AND image_hash = ?', p, img.sha);
      if (cached && Date.now() - Date.parse(cached.created_at) < cfg().reverse_cache_days * 86400000) { res = J(cached.result, null); out.cached += 1; }
      for (let attempt = 0; !res && attempt < 3; attempt++) {
        try {
          const imageUrl = p === 'serpapi' && String(config.publicBaseUrl || '').startsWith('https://') ? `${config.publicBaseUrl}/mi/${sec.signMatchImageToken(productId, img.name)}` : null;
          res = await rev.search(ownerId, { provider: p, image: img.buf, imageUrl });
          out.calls += 1;
          const krw = p === 'google_vision' ? budget.reverse_vision_krw : budget.reverse_serpapi_krw;
          if (krw) require('./budget').recordSpent({ ownerId, productId, provider: p, modelId: p, krw, note: `이미지 역검색 · 상품 #${productId}` });
          db.run('INSERT INTO reverse_search_cache (provider, image_hash, result, created_at) VALUES (?,?,?,?) ON CONFLICT(provider, image_hash) DO UPDATE SET result = excluded.result, created_at = excluded.created_at', p, img.sha, db.S(res), db.now());
        } catch (e) {
          const st = statusOf(e);
          // 일시 오류만 최대 2번 더 (지수 대기), 인증·권한 오류는 다시 시도하지 않음
          if (['TIMEOUT', 'ERROR'].includes(st) && e.code !== 'PROVIDER_BAD_REQUEST' && attempt < 2) { await new Promise((r) => setTimeout(r, Number(process.env.REVERSE_RETRY_MS || 1500) * (2 ** attempt))); continue; }
          out.statuses[p] = st;
          // 인증·권한·호출 제한이면 이번 매칭에서는 이 공급자에 더 보내지 않음
          if (['AUTH_ERROR', 'ACCESS_RESTRICTED', 'NOT_CONFIGURED', 'RATE_LIMITED'].includes(st) || e.code === 'PROVIDER_BAD_REQUEST') dead.add(p);
          logError(ownerId, 'reverse_search', e, { product_id: productId, provider: p });
          break;
        }
      }
      if (!res) continue;
      out.coupang.push(...res.coupang.map((x) => ({ ...x, provider: p, image: img.name })));
      out.others.push(...res.others.map((x) => ({ ...x, provider: p })));
      out.entities.push(...(res.entities || []));
      if (res.guess && !out.guess) out.guess = res.guess;
      if (!out.statuses[p] || out.statuses[p] === 'NO_RESULTS') out.statuses[p] = res.coupang.length || res.others.length ? 'OK' : 'NO_RESULTS';
    }
    if (out.coupang.length) break; // 쿠팡 페이지를 찾으면 더 보내지 않음
  }
  out.coupang = rev.mergeCoupang(out.coupang).slice(0, 8);
  out.others = out.others.slice(0, 10);
  out.entities = [...new Set(out.entities)].slice(0, 8);
  for (const [k, v] of Object.entries(out.statuses)) mark(run, `reverse_${k}`, v);
  products.patch(ownerId, productId, { attributes: { reverse_find: out } });
  console.log(`[match] 이미지 역검색 #${productId}: ${Object.entries(out.statuses).map(([k, v]) => `${k}=${v}`).join(' ')} · 사진 ${out.images.length}장 · 쿠팡 페이지 ${out.coupang.length}개 · 다른 판매처 ${out.others.length}개 · 호출 ${out.calls}번(캐시 ${out.cached})`);
  return out;
}

// ───────────── 실제 쿠팡 상품명 그대로 검색 ─────────────
/** 광고성 문구·수량 표현만 뺀 상품명 (모델명·용량 등 핵심 규격은 유지) */
function cleanTitle(t) {
  return String(t || '')
    .replace(/\[[^\]]*\]|【[^】]*】/g, ' ')
    .replace(/(무료\s*배송|당일\s*발송|오늘\s*출발|특가|초특가|할인|행사|인기|신상품?|베스트|정품|국내\s*배송|국내\s*발송|빠른\s*배송|사은품|증정)/g, ' ')
    .replace(/\b\d+\s*\+\s*\d+\b/g, ' ')
    .replace(/(^|\s)(x|X|×)\s*\d+\b/g, ' ')
    .replace(/(^|\s)\d+\s*(개입|개|팩|세트|박스|EA|ea|매입)(?=\s|$)/g, ' ')
    .replace(/[,/|]+/g, ' ').replace(/\s+/g, ' ').trim();
}
/** 다른 판매처에서 찾은 같은 상품의 상품명 → 쿠팡 검색어 (광고 문구·수량 빼고 앞 6단어·40자 이내) */
function titleQuery(t) {
  const w = cleanTitle(String(t || '').replace(/\([^)]*\)/g, ' ')).replace(/[+~!?*'"“”]/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const out = [];
  for (const x of w) {
    if (out.length >= 6 || [...out, x].join(' ').length > 40) break;
    out.push(x);
  }
  return out.join(' ');
}
/** 쿠팡 검색 결과 주소에서 옵션 번호 */
const itemOf = (url) => ({ itemId: String(url || '').match(/[?&]itemId=(\d+)/)?.[1] || null, vendorItemId: String(url || '').match(/[?&]vendorItemId=(\d+)/)?.[1] || null });

/** 후보 추가 + 경로·상품명 출처·링크 상태 기록 */
function addFound(ownerId, productId, it, { path, titleSource, affiliate, itemId = null, vendorItemId = null, partnerUrl = null, discovery = null }) {
  const matching = require('./matching');
  const cid = matching.addCandidate(ownerId, productId, it);
  if (!cid) return null;
  const c = db.one('SELECT * FROM coupang_candidates WHERE id = ?', cid);
  const detail = { ...J(c.match_detail, {}), ...(discovery ? { discovery } : {}) };
  const ev = J(c.evidence, []).filter((e) => e.field !== '발견 경로');
  if (discovery) ev.unshift({ field: '발견 경로', expected: '원본 상품과 같은 쿠팡 상품', found: discovery.text, result: discovery.evidence === 'exact' ? 'match' : 'unknown' });
  db.run(`UPDATE coupang_candidates SET search_path = COALESCE(search_path, ?), title_source = COALESCE(title_source, ?), affiliate_status = ?, item_id = COALESCE(?, item_id), vendor_item_id = COALESCE(?, vendor_item_id),
            partner_url = COALESCE(?, partner_url), match_detail = ?, evidence = ? WHERE id = ?`,
  path, titleSource, affiliate, itemId, vendorItemId, partnerUrl, db.S(detail), db.S(ev), cid);
  return cid;
}

/**
 * 역검색·웹 검색에서 찾은 쿠팡 상품을 실제 쿠팡파트너스 상품으로 확인해 후보에 넣는다.
 *   검색 순서 (지시서 STEP 6): 실제 상품명 전체 → 확인된 브랜드+모델+품목 → 광고·수량 문구 뺀 상품명 → 품목+특징
 * @returns {Promise<number[]>} 넣은 후보 id
 */
async function resolveDiscovered(ownerId, productId, run = newRun()) {
  const coupang = require('../providers/coupang');
  const matching = require('./matching');
  const a = J(products.getOwned(productId, ownerId).attributes, {});
  const found = [];
  // 발견 목록: 역검색(실제 페이지 제목) 먼저, 그다음 웹 검색이 준 쿠팡 주소
  const disc = [];
  for (const x of a.reverse_find?.coupang || []) disc.push({ ...x, from: 'IMAGE_REVERSE', text: `${x.provider === 'serpapi' ? 'Google Lens' : 'Google Vision'} ${x.evidence === 'exact' ? '같은 사진' : x.evidence === 'partial' ? '사진 일부 일치' : '비슷한 사진'} 쿠팡 페이지${x.title ? `: ${x.title.slice(0, 50)}` : ''}` });
  for (const x of a.web_find?.pages || []) if (!disc.some((d) => d.productId === x.productId)) disc.push({ ...x, evidence: 'web', from: 'WEB_TEXT', text: `웹 검색 쿠팡 페이지${x.title ? `: ${x.title.slice(0, 50)}` : ''}` });
  for (const id of a.web_find?.coupang_ids || []) if (!disc.some((d) => d.productId === String(id))) disc.push({ productId: String(id), itemId: null, vendorItemId: null, url: `https://www.coupang.com/vp/products/${id}`, title: null, evidence: 'web', from: 'WEB_TEXT', text: '웹 검색이 알려준 쿠팡 상품 번호 (제목 없음)' });
  const coreName = [a.category, (a.must_match || [])[0]].filter(Boolean).join(' ');
  const bm = a.brand || a.model ? [a.brand, a.model, a.category].filter(Boolean).join(' ') : null;
  for (const d of disc.slice(0, 4)) {
    const have = db.one('SELECT id FROM coupang_candidates WHERE product_id = ? AND coupang_product_id = ?', productId, d.productId);
    if (have) { found.push(have.id); continue; }
    // 제목이 없는 웹 번호는 웹에서 찾은 판매 상품명으로만 확인
    const titles = d.title ? [d.title, bm, cleanTitle(d.title), d.title && coreName] : [...(a.web_find?.titles || []).slice(0, 2), bm];
    let hit = null;
    let usedQ = null;
    for (const q of [...new Set(titles.filter(Boolean).map((t) => String(t).trim()).filter((t) => t.length >= 2))].slice(0, 2)) {
      let items;
      try { items = await search(ownerId, q, run); mark(run, 'coupang_search', 'OK'); } catch (e) { mark(run, 'coupang_search', statusOf(e)); logError(ownerId, 'match', e, { step: 'exact_title', product_id: productId }); break; }
      hit = items.find((x) => String(x.coupang_product_id) === String(d.productId));
      if (hit) { usedQ = q; break; }
    }
    if (hit) {
      const opt = itemOf(hit.url);
      const cid = addFound(ownerId, productId, hit, { path: 'PARTNERS_EXACT_TITLE', titleSource: 'partners_api', affiliate: 'VERIFIED', itemId: opt.itemId || d.itemId, vendorItemId: opt.vendorItemId || d.vendorItemId,
        discovery: { from: d.from, evidence: d.evidence, provider: d.provider || 'gemini', title: d.title || null, query: usedQ, text: `${d.text} → 쿠팡파트너스 "${String(usedQ).slice(0, 40)}" 검색에서 같은 상품 번호 확인`, option_diff: d.itemId && opt.itemId && d.itemId !== opt.itemId ? `옵션 번호 다름 (원본 페이지 ${d.itemId} · 검색 ${opt.itemId})` : null } });
      if (cid) { found.push(cid); run.paths.PARTNERS_EXACT_TITLE = (run.paths.PARTNERS_EXACT_TITLE || 0) + 1; }
      continue;
    }
    // 검색에서 빠짐: 쿠팡 상품 페이지 → 사진 증거가 있는 실제 페이지면 파트너스 딥링크로 보완
    const page = await coupang.productPage(d.productId, d.itemId ? { itemId: d.itemId, vendorItemId: d.vendorItemId } : {}).catch(() => null);
    const imageEvidence = d.from === 'IMAGE_REVERSE' && ['exact', 'partial'].includes(d.evidence) && d.title;
    if (!page && !imageEvidence) { run.notes.push(`쿠팡 ${d.productId}: 파트너스 검색에서 같은 번호를 찾지 못해 확인 불가`); continue; }
    let link = null;
    try {
      const dl = await coupang.deeplink(ownerId, [d.url], { subId: matching.subIdFor(productId) });
      link = dl[0] && matching.verifyAffiliate(dl[0], d.productId).ok ? dl[0] : null;
      mark(run, 'coupang_deeplink', link ? 'OK' : 'ERROR');
    } catch (e) { mark(run, 'coupang_deeplink', statusOf(e)); logError(ownerId, 'match', e, { step: 'deeplink', product_id: productId }); }
    const it = page || { coupang_product_id: d.productId, name: d.title, price: d.price ?? null, image: d.thumb || null, url: d.url, is_rocket: 0 };
    const cid = addFound(ownerId, productId, it, { path: 'VERIFIED_DEEPLINK', titleSource: page ? 'coupang_page' : 'web_page_title', affiliate: link ? 'VERIFIED' : 'ERROR', itemId: d.itemId, vendorItemId: d.vendorItemId, partnerUrl: link?.shortenUrl || null,
      discovery: { from: d.from, evidence: d.evidence, provider: d.provider || 'gemini', title: d.title || null, text: `${d.text} → 파트너스 검색에는 없어 ${link ? '실제 쿠팡 주소를 파트너스 링크로 변환' : '링크 변환 실패'}` } });
    if (cid) { found.push(cid); run.paths.VERIFIED_DEEPLINK = (run.paths.VERIFIED_DEEPLINK || 0) + 1; }
  }
  if (found.length) await matching.checkCandidateViews(ownerId, productId, found).catch((e) => logError(ownerId, 'match', e, { step: 'image_view', product_id: productId }));
  console.log(`[match] 찾은 쿠팡 상품 확인 #${productId}: 발견 ${disc.length}개 → 후보 ${found.length}개 (상품명 검색 ${run.paths.PARTNERS_EXACT_TITLE || 0} · 딥링크 ${run.paths.VERIFIED_DEEPLINK || 0}) · 쿠팡 검색 ${run.searches}번(캐시 ${run.cached})`);
  return found;
}

// ───────────── 판정 (§6.1) ─────────────
const WEIGHTS = { look: 30, structure: 25, function: 20, brand_model: 15, spec: 10 };
const DIM_LABEL = { look: '외형·디자인', structure: '구조·부품', function: '기능·사용 방식', brand_model: '브랜드·모델', spec: '규격·구성품' };

/**
 * 항목별 판정(1 일치 / 0~1 부분 / 0 불일치 / null 확인 불가) → 확인율·관측 일치도·증거 반영 점수·분류.
 * @param dims {look, structure, function, brand_model, spec}
 * @param ctx {critical: 중대한 불일치, independent: 식별력 높은 독립 증거 목록, brandConflict, legacyLevel}
 */
function classify(dims, ctx = {}) {
  const c = cfg();
  let known = 0;
  let got = 0;
  for (const [k, w] of Object.entries(WEIGHTS)) {
    const v = dims[k];
    if (v == null || Number.isNaN(Number(v))) continue;
    known += w;
    got += w * Math.max(0, Math.min(1, Number(v)));
  }
  if (!known) return { coverage: 0, observed: null, score: null, cls: 'REJECTED', why: '확인 가능한 항목 없음' };
  const coverage = Math.round(known);
  const observed = Math.round((got / known) * 100);
  const score = Math.round((observed * coverage) / 100);
  const fn = dims.function == null ? null : Number(dims.function);
  let cls;
  let why;
  if (fn != null && fn < 0.5) { cls = 'REJECTED'; why = '품목·핵심 기능이 달라요'; }
  else if (observed >= c.exact_observed_min && coverage >= c.exact_coverage_min && !ctx.critical && !ctx.brandConflict && (ctx.independent || []).length) { cls = 'EXACT_VERIFIED'; why = `독립 증거: ${ctx.independent.join(', ')}`; }
  else if (observed >= c.uncertain_observed_min && coverage >= c.similar_coverage_min && !ctx.brandConflict && (dims.look == null || dims.look >= 0.85)) {
    cls = 'EXACT_UNCERTAIN';
    why = ctx.critical ? `중대한 차이: ${ctx.critical}` : coverage < c.exact_coverage_min ? `확인율 ${coverage}% (모델·규격 등 확인 불가)` : !(ctx.independent || []).length ? '같은 상품이라는 독립 증거(같은 사진·모델명·역검색 일치) 없음' : '판정 기준 미달';
  } else if (observed >= c.similar_observed_min && coverage >= c.similar_coverage_min) { cls = 'SIMILAR'; why = ctx.brandConflict ? '브랜드·모델이 달라요' : '같은 품목·핵심 기능, 세부가 달라요'; }
  else { cls = 'REJECTED'; why = coverage < c.similar_coverage_min ? `확인율 ${coverage}%로 판단 근거 부족` : `일치도 ${observed}%`; }
  return { coverage, observed, score, cls, why };
}
/** 분류 → 예전 화면·댓글용 수준 (identical/similar/related/different) */
function levelOf(cls, dims) {
  if (cls === 'EXACT_VERIFIED') return 'identical';
  if (cls === 'EXACT_UNCERTAIN' || cls === 'SIMILAR') return 'similar';
  return dims?.function != null && Number(dims.function) >= 0.5 ? 'related' : 'different';
}

/** 결과 요약 (§6.2): 작업 상태·매칭 결과 */
// 항목별 판정 없이 수준만 있는 후보(예전 방식 판정)는 보수적으로: 같은 상품(identical)이어도 '확인 필요'
const LEGACY_CLASS = { identical: 'EXACT_UNCERTAIN', similar: 'SIMILAR', related: 'REJECTED', different: 'REJECTED' };
const classOf = (c) => c.match_class || LEGACY_CLASS[c.sim_level] || null;
function summarize(cands, run) {
  const by = (k) => cands.filter((c) => classOf(c) === k);
  const exact = by('EXACT_VERIFIED').filter((c) => c.affiliate_status !== 'ERROR');
  const uncertain = by('EXACT_UNCERTAIN');
  const similar = by('SIMILAR');
  const st = run.statuses;
  const failed = Object.entries(st).filter(([, v]) => ['AUTH_ERROR', 'RATE_LIMITED', 'TIMEOUT', 'ACCESS_RESTRICTED', 'ERROR'].includes(v));
  const compared = cands.filter((c) => c.match_class || c.sim_level).length;
  const result = exact.length ? 'EXACT_MATCH' : uncertain.length ? 'EXACT_UNCERTAIN' : similar.length ? 'SIMILAR_ONLY' : compared ? (failed.length ? 'NOT_DETERMINED' : 'NO_VERIFIED_MATCH') : 'NOT_DETERMINED';
  const status = failed.length ? (compared ? 'PARTIAL' : 'FAILED') : 'COMPLETED';
  return { status, result, failed: failed.map(([k, v]) => `${k}=${v}`), counts: { exact: exact.length, uncertain: uncertain.length, similar: similar.length, rejected: by('REJECTED').length, compared } };
}

module.exports = { newRun, mark, statusOf, search, searchesLastHour, quotaFreeAt, planQueries, reverseFind, resolveDiscovered, cleanTitle, titleQuery, itemOf, addFound, classify, classOf, levelOf, summarize, WEIGHTS, DIM_LABEL, REVERSE_V };
