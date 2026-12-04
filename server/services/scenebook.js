'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('../db');
const creds = require('../credentials');
const products = require('./products');
const assets = require('./assets');
const { logError } = require('./logs');

/**
 * 장면 설명서 (벤치마킹): "A는 사진으로, B·C는 설명서로"
 * - A = 판매 상품: 이미지 모델에는 판매 상품 사진만 넣는다.
 * - B = 시연 장면, C = 배경·빛·구도: 같은 기능의 다른 상품(또는 이 상품)의 실제 사진 3~5장에서 글로만 뽑아 지시문에 넣는다.
 * - 다른 상품 사진은 이미지 모델에 절대 넣지 않는다. 넣으면 상품이 섞이고(다른 시계의 흰 숫자·원통 투사부),
 *   그 사진 속 투사 자리를 따라 그리고, 남의 사진을 거의 그대로 베끼게 된다.
 * - 자동 검색으로 찾은 사진은 저장하지 않는다: 글·출처 주소·지각 해시(복제 검사용)만 남긴다.
 * - 직접 올린 참고 사진(kind scene_ref)은 판매자 확인용으로만 보관하고 게시·생성 입력에 쓰지 않는다.
 * 상품 속성 scene_book = { v, items: [...], web_checked_at, removed: [주소] }
 */
const VERSION = 3; // v3: 배경(C)은 실제 생활 공간이 보이는 사진에서만(room_visible) // v2: 사진 종류(scene_kind) — 실제 사용·생활 장면만 쓰고, 시연은 실제로 쓰는 장면에서만
const MAX_WEB = 5;       // 자동 검색으로 남길 장면 수
const MAX_UPLOADS = 5;   // 직접 올린 참고 사진 (최근 것부터)
const MIN_SCORE = 55;    // 자동 검색 사진을 남기는 최소 참고 가치
const COPY_DISTANCE = 26; // 256bit 해시의 해밍 거리 이하면 "거의 같은 사진" (약 10%)

const bookOf = (attrs) => (attrs?.scene_book?.v === VERSION ? attrs.scene_book : null);
function get(productId) {
  const p = db.one('SELECT attributes FROM products WHERE id = ?', productId);
  return bookOf(db.J(p?.attributes, {}));
}
function save(ownerId, productId, book) {
  products.patch(ownerId, productId, { attributes: { scene_book: { ...book, v: VERSION, updated_at: db.now() } } });
  return get(productId);
}

/** 판매 상품 사진 1장 (비교 기준) */
const productPhoto = (productId, ownerId) => require('./analysis').referenceImages(productId, ownerId)[0] || null;
/** 직접 올린 참고 사진(다른 상품) + 이 상품 실제 사용 사진 */
function localRefs(productId, ownerId) {
  const up = db.all("SELECT * FROM media_assets WHERE product_id = ? AND owner_id = ? AND kind = 'scene_ref' AND deleted_at IS NULL ORDER BY id DESC LIMIT ?", productId, ownerId, MAX_UPLOADS);
  const use = require('./analysis').usageRefs(productId, ownerId);
  return [...up.map((a) => ({ asset: a, src: 'upload' })), ...use.map((a) => ({ asset: a, src: 'usage' }))];
}

/**
 * 복제 검사용 지각 해시 (dHash 256bit: 17×16 회색조에서 옆 칸보다 밝은지). 64bit 보다 촘촘해 구도만 비슷한 사진은 걸리지 않음.
 * 단색·민무늬처럼 특징이 거의 없는 사진은 비교할 수 없어 null.
 */
async function hashOf(buf) {
  const f = path.join(os.tmpdir(), `sb-${process.pid}-${crypto.randomBytes(5).toString('hex')}.img`);
  try {
    fs.writeFileSync(f, buf);
    const raw = await require('./ffmpeg').ff(['-i', f, '-frames:v', '1', '-vf', 'scale=17:16:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1'], { binary: true, timeoutMs: 30000 });
    if (!raw || raw.length < 272) return null;
    let bits = ''; let ones = 0;
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { const b = raw[y * 17 + x] > raw[y * 17 + x + 1]; bits += b ? '1' : '0'; if (b) ones++; }
    if (ones < 32 || ones > 224) return null; // 특징이 너무 적음
    return BigInt(`0b${bits}`).toString(16).padStart(64, '0');
  } catch { return null; } finally { try { fs.unlinkSync(f); } catch { /* 없음 */ } }
}

const S = { type: 'STRING' };
const EXTRACT_SCHEMA = { type: 'OBJECT', required: ['items'], properties: { items: { type: 'ARRAY', items: { type: 'OBJECT',
  required: ['index', 'scene_kind', 'room_visible', 'usable', 'same_product', 'ad_graphics', 'score', 'demo_en', 'demo_ko', 'background_en', 'background_ko', 'light_en', 'camera_en', 'effect_visible', 'effect_where_en', 'effect_size_ratio', 'beam_visible'],
  properties: { index: { type: 'INTEGER' }, scene_kind: { type: 'STRING', enum: ['in_use', 'placed', 'product_shot', 'collage', 'banner', 'other'] }, room_visible: { type: 'BOOLEAN' }, usable: { type: 'BOOLEAN' }, same_product: { type: 'BOOLEAN' }, ad_graphics: { type: 'BOOLEAN' }, score: { type: 'INTEGER' },
    demo_en: S, demo_ko: S, background_en: S, background_ko: S, light_en: S, camera_en: S,
    effect_visible: { type: 'BOOLEAN' }, effect_where_en: S, effect_size_ratio: { type: 'NUMBER' }, beam_visible: { type: 'BOOLEAN' } } } } } };

const EXTRACT_PROMPT = [
  '첫 이미지는 판매 상품의 사진이에요. 비교용으로만 보세요.',
  '그 뒤의 후보 사진마다 판정하고, 사진을 새로 찍을 때 쓸 "장면 설명서"를 글로 뽑아 주세요. 이 설명서는 판매 상품을 새로 찍을 때 시연 방법과 배경·빛·구도만 빌려 쓰는 데 써요.',
  'scene_kind: in_use = 사람이 상품을 쓰는 중이거나, 상품의 기능(투사·빛·분사 등)이 실제로 작동하는 모습이 생활 공간에서 보이는 사진 / placed = 작동하지 않은 채 생활 공간(방·책상·주방 등 주변이 보이는 곳)에 놓인 사진 / product_shot = 상품만 가까이 찍어 주변이 거의 안 보이거나 단색·어두운 배경인 상세페이지 컷 / collage = 두 장 이상을 나란히 붙였거나 화면이 나뉜 사진 / banner = 글자·그래픽이 큰 광고 이미지 / other = 그 밖(포장 상자, 3D 렌더, 다른 종류 상품 등).',
  'room_visible: 상품 주변에 실제 생활 공간(가구·벽·창·소품 등)이 알아볼 수 있게 보이면 true. 단색·스튜디오 배경이거나 주변이 거의 안 보이면 false.',
  'usable: scene_kind 가 in_use 또는 placed 이고, 판매 상품과 같은 종류·같은 기능의 상품이 나오면 true. 그 밖에는 false.',
  'same_product: 판매 상품과 같은 모델이면 true (비슷한 다른 제품이면 false).',
  'ad_graphics: 사진 위에 광고용 글자·숫자·화살표·말풍선·합성 효과가 얹혀 있으면 true.',
  'score: 실제 사용 사진으로서의 참고 가치 0~100 (자연스러운 실제 장면이고 기능이 분명히 보일수록 높게).',
  '모든 글에서 상품은 "the product"(한국어는 "상품")로만 부르세요. 상품의 색·모양·재질·브랜드·글자·화면 색·크기는 절대 쓰지 마세요. 상품 모습은 판매 사진에서만 가져와요.',
  'demo_en: scene_kind 가 in_use 일 때만, 상품을 어떻게 쓰거나 작동시키는지 영어 1~2문장(손이 있으면 몇 개이고 어디에 두고 무엇을 하는지, 기능의 결과가 상품 기준 어디에 어떻게 보이는지). 그 밖에는 빈 문자열.',
  'background_en: 장소, 상품이 놓인 면, 뒤쪽 벽, 주변의 흔한 생활 소품(최대 3개), 시간대를 영어 1~2문장으로. 다른 상품·브랜드·글자는 빼세요.',
  'light_en: 빛의 방향·밝기·색 느낌을 영어 한 문장으로.',
  'camera_en: 촬영 거리·높이·각도, 화면에서 상품의 위치와 차지하는 비율을 영어 한 문장으로.',
  'demo_ko, background_ko: 판매자가 확인할 한국어 한 줄씩.',
  'effect_visible: 광고 그래픽이 아닌 실제 효과(투사된 화면·빛·분사·바람 등)가 사진에 보이면 true.',
  'effect_where_en: 그 효과가 상품 기준 어디에 보이는지(예: on the wall above the product, slightly toward the projector side, about three product heights up). 없으면 빈 문자열.',
  'effect_size_ratio: 효과의 가로 폭 ÷ 상품의 가로 폭 (예: 1.2). 없으면 0.',
  'beam_visible: 상품에서 효과까지 공중에 빛줄기가 눈에 보이면 true.',
].join('\n');

const clip = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
const en = (v, n) => { const t = clip(v, n); return /[가-힣]/.test(t) ? '' : t; }; // 영어 칸에 한국어가 오면 버림 (이미지 모델이 글자로 그림)
const SCENE_OK = ['in_use', 'placed'];
function itemOf(v, base) {
  const ad = !!v.ad_graphics;
  const kind = String(v.scene_kind || (v.usable ? 'placed' : 'other'));
  // 실제 사용·생활 장면만 씀 (상세페이지 제품 컷·붙인 사진·배너는 구도를 베끼면 광고처럼 나옴)
  return { ...base, kind, room: v.room_visible === undefined ? true : !!v.room_visible, usable: !!v.usable && SCENE_OK.includes(kind), same_product: !!v.same_product, ad, score: Math.max(0, Math.min(100, Math.round(Number(v.score) || 0))),
    demo_en: kind === 'in_use' ? en(v.demo_en, 400) : '', demo_ko: clip(v.demo_ko, 80), background_en: en(v.background_en, 400), background_ko: clip(v.background_ko, 80),
    light_en: en(v.light_en, 200), camera_en: en(v.camera_en, 240),
    // 광고 그래픽이 얹힌 사진의 "효과"는 합성일 수 있어 믿지 않음 (예: 쿠팡 사진에 떠 있는 PM 12:00)
    effect: { visible: !!v.effect_visible && !ad, where_en: ad ? '' : en(v.effect_where_en, 200), size_ratio: ad ? 0 : Math.max(0, Math.min(5, Number(v.effect_size_ratio) || 0)), beam: !!v.beam_visible && !ad } };
}

/** imgs: [{ small: {buf, mime}, base: 항목 기본값 }] → 항목 목록 (Gemini 1회, 8장 이내) */
async function extract(ownerId, productId, baseAsset, imgs) {
  if (!imgs.length) return [];
  const gemini = require('../providers/gemini');
  const baseSmall = await require('./visual').shrink(assets.readFile(baseAsset));
  const parts = [{ text: EXTRACT_PROMPT }, gemini.imagePart(baseSmall?.buf || assets.readFile(baseAsset), baseSmall?.mime || baseAsset.mime)];
  imgs.forEach((im, i) => { parts.push({ text: `[후보 ${i + 1}]` }); parts.push(gemini.imagePart(im.small.buf, im.small.mime)); });
  const r = await gemini.generateJSON({ ownerId, temperature: 0, parts, schema: EXTRACT_SCHEMA,
    system: '당신은 쇼핑 사진 디렉터입니다. 실제 사용 사진에서 장면(시연·배경·빛·구도)만 글로 옮기고, 상품의 생김새는 절대 옮기지 않습니다. 확실하지 않으면 usable=false.' });
  const k = require('../settings').getSection('budget').gemini_call_krw || 0;
  if (k) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: k, note: `장면 설명서(참고 사진 ${imgs.length}장) · 상품 #${productId}` });
  const out = [];
  for (const v of r.json?.items || []) {
    const im = imgs[Number(v.index) - 1];
    if (im && !out.some((x) => x.id === im.base.id)) out.push(itemOf(v, im.base));
  }
  return out;
}

/** 같은 종류·같은 기능 상품의 실제 사용 사진이 있는 페이지 (Gemini 구글 검색) → 이미지 후보 */
async function searchWeb(ownerId, productId, p, attrs, removed) {
  const refimages = require('./refimages');
  const a = require('./analysis').latest(productId)?.analysis || null;
  const look = attrs.creative?.look || null;
  const name = a?.product_name || attrs.product_name || p.title;
  const gemini = require('../providers/gemini');
  const r = await gemini.groundedSearch({ ownerId, prompt: [
    '다음 상품과 같은 종류·같은 기능의 제품(브랜드·모델 무관)을 실제로 사용하는 사진이 있는 한국어 후기·블로그·리뷰·상품 상세페이지를 구글에서 찾아 주세요.',
    `상품: ${name}`, attrs.category ? `종류: ${attrs.category}` : '', look?.name ? `무엇인지(영어): ${look.name}` : '',
    (a?.verified_features || []).length ? `핵심 기능: ${a.verified_features.slice(0, 3).join(' / ')}` : '',
    '이 상품 하나만이 아니라 같은 기능의 여러 제품을 찾아 주세요. 사용 장면 사진이 여러 장 있는 페이지 위주로 6~8곳. 찾은 페이지의 제목과 주소를 목록으로 알려 주세요.',
  ].filter(Boolean).join('\n') });
  const k = require('../settings').getSection('budget').gemini_search_krw || 0;
  if (k) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: k, note: `장면 참고 사진 검색(같은 기능 상품) · 상품 #${productId}` });
  // 쿠팡 페이지는 가져오지 않음
  const srcs = (r.sources || []).filter((s) => typeof s.uri === 'string' && /^https?:\/\//.test(s.uri) && !/coupang\.com/i.test(`${s.uri} ${s.title || ''}`));
  const titleOf = new Map(srcs.map((s) => [s.uri, String(s.title || '').slice(0, 80)]));
  const pages = [...new Set(srcs.map((s) => s.uri))].slice(0, 8);
  const urls = [];
  for (const pg of pages) {
    if (urls.length >= 24) break;
    try {
      const html = (await refimages.download(ownerId, refimages.fetchableUrl(pg), 3 * 1024 * 1024))?.toString('utf8') || '';
      for (const u of refimages.allImageUrls(html, refimages.fetchableUrl(pg))) if (urls.length < 24 && !urls.some((x) => x.url === u) && !removed.includes(u)) urls.push({ url: u, page: pg });
    } catch { /* 페이지 못 읽음 */ }
  }
  const imgs = [];
  for (const c of urls) {
    if (imgs.length >= 16) break;
    try {
      const buf = await refimages.download(ownerId, c.url);
      if (!buf || buf.length < 15 * 1024 || assets.sniff(buf)?.type !== 'image') continue; // 아이콘·썸네일 제외
      const small = await require('./visual').shrink(buf);
      if (!small) continue;
      const h = await hashOf(small.buf);
      if (h && imgs.some((x) => x.base.hash && require('./ffmpeg').hamming(x.base.hash, h) <= 20)) continue; // 같은 사진 중복
      imgs.push({ small, base: { id: `w${crypto.createHash('sha1').update(c.url).digest('hex').slice(0, 10)}`, src: 'web', url: c.url, page: c.page, title: titleOf.get(c.page) || '', hash: h } });
    } catch { /* 이미지 못 받음 */ }
  }
  return { pages: pages.length, imgs };
}

/**
 * 장면 설명서 만들기·갱신 (상품마다 자동 검색은 처음 한 번, force 면 다시).
 * 직접 올린 참고 사진·이 상품 사용 사진은 새로 생긴 것만 분석. 실패해도 예외를 던지지 않는다(설명서 없이 예전처럼 생성).
 */
async function collect(ownerId, productId, { web = true, force = false } = {}) {
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  const book = bookOf(attrs) || { items: [], removed: [] };
  book.removed = book.removed || [];
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return { book: get(productId), skipped: 'no_gemini' };
  const base = productPhoto(productId, ownerId);
  if (!base) return { book: get(productId), skipped: 'no_product_image' };
  let changed = false; let added = 0; let error = null;
  // 1) 직접 올린 참고 사진 + 이 상품 실제 사용 사진: 지워진 것은 빼고, 새로 생긴 것만 분석
  const local = localRefs(productId, ownerId);
  const before = book.items.length;
  book.items = book.items.filter((i) => !i.asset_id || local.some((l) => l.asset.id === i.asset_id));
  if (book.items.length !== before) changed = true;
  const todo = local.filter((l) => !book.items.some((i) => i.asset_id === l.asset.id)).slice(0, 8);
  if (todo.length) {
    try {
      const imgs = [];
      for (const l of todo) {
        const small = await require('./visual').shrink(assets.readFile(l.asset));
        if (small) imgs.push({ small, base: { id: `a${l.asset.id}`, src: l.src, asset_id: l.asset.id, hash: await hashOf(small.buf) } });
      }
      const items = await extract(ownerId, productId, base, imgs);
      // 판정이 빠진 사진도 다시 분석하지 않게 "참고하기 어려움"으로 기록
      for (const im of imgs) book.items.push(items.find((x) => x.id === im.base.id) || itemOf({ usable: false }, im.base));
      added += items.filter((x) => x.usable).length; changed = true;
    } catch (e) { error = e.code || e.message; logError(ownerId, 'scenebook', e, { product_id: productId, step: 'local' }); }
  }
  // 2) 같은 기능 상품 실제 사용 사진 자동 검색
  if (web && (force || !book.web_checked_at)) {
    try {
      const { imgs, pages } = await searchWeb(ownerId, productId, p, attrs, book.removed);
      const found = [];
      for (let i = 0; i < imgs.length; i += 8) {
        try { found.push(...await extract(ownerId, productId, base, imgs.slice(i, i + 8))); } catch (e) { error = e.code || e.message; logError(ownerId, 'scenebook', e, { product_id: productId, step: 'judge' }); }
      }
      const keep = found.filter((x) => x.usable && x.score >= MIN_SCORE).sort((x, y) => y.score - x.score).slice(0, MAX_WEB);
      book.items = [...book.items.filter((i) => i.src !== 'web'), ...keep];
      book.web_checked_at = db.now(); book.web_pages = pages; book.web_checked = imgs.length;
      added += keep.length; changed = true;
    } catch (e) { error = e.code || e.message; logError(ownerId, 'scenebook', e, { product_id: productId, step: 'search' }); if (!book.web_checked_at) { book.web_checked_at = db.now(); changed = true; } }
  }
  return { book: changed ? save(ownerId, productId, book) : get(productId), added, ...(error ? { error } : {}) };
}

const usable = (book) => (book?.items || []).filter((i) => i.usable);
const demoRank = (i) => i.score + (i.same_product ? 15 : 0); // 시연(B): 이 상품의 실제 사용 사진이 가장 정확
const bgRank = (i) => i.score - (i.ad ? 10 : 0);              // 배경(C): 광고 그래픽 없는 실제 사진 우선

/**
 * 이미지 한 장의 조합 (A + B 시연 + C 배경). seq 가 바뀌면 다른 조합(같은 글 안·다시 만들기마다 다른 배경).
 * B 와 C 는 가능하면 서로 다른 사진에서. → { b: 항목 id, c: 항목 id } | null
 */
function pick(book, { seq = 0 } = {}) {
  const ok = usable(book);
  if (!ok.length) return null;
  const demos = ok.filter((i) => i.demo_en).sort((x, y) => demoRank(y) - demoRank(x));
  // 배경(C)은 실제 생활 공간이 보이는 사진에서만 (스튜디오·단색 배경은 광고처럼 나옴)
  const bgs = ok.filter((i) => (i.background_en || i.camera_en) && i.room !== false).sort((x, y) => bgRank(y) - bgRank(x));
  const n = Math.max(0, Math.floor(seq));
  // 배경이 이미지마다 돌아가게 먼저 정하고, 시연은 다른 사진에서
  const c = bgs.length ? bgs[n % bgs.length] : null;
  let b = demos.length ? demos[n % demos.length] : null;
  if (c && b && c.id === b.id && demos.length > 1) b = demos[(n + 1) % demos.length];
  return b || c ? { b: b?.id || null, c: c?.id || null } : null;
}
function resolve(book, rec) {
  if (!rec) return null;
  const find = (id) => (id ? (book?.items || []).find((i) => i.id === id && i.usable) || null : null);
  const out = { b: find(rec.b), c: find(rec.c) };
  return out.b || out.c ? out : null;
}
/** 이 상품에서 지금까지 조합을 쓴 이미지 수 (다음 조합 순번) */
function uses(productId) {
  return db.one(`SELECT COUNT(*) AS c FROM generation_scenes gs JOIN generation_jobs gj ON gj.id = gs.job_id
    WHERE gj.product_id = ? AND gs.scene_type = 'ai_image' AND json_extract(gs.extra, '$.recipe') IS NOT NULL`, productId).c;
}

/**
 * 지시문 줄 (영어). rec = resolve() 결과.
 * composite(투사를 코드로 그리는 상품): 시연·빛 줄은 넣지 않음 — 이미지 모델은 투사를 끈 방만 그려야 하므로.
 */
function promptLines(rec, { role = 'usage', composite = false } = {}) {
  if (!rec || role === 'plain' || role === 'before') return [];
  const { b, c } = rec;
  const lines = [];
  const adapt = role === 'hook' ? ' Adapt it to the hook concept above.' : '';
  // 투사를 코드로 그리는 상품: 배경만 (구도·빛은 "렌즈 위 빈 벽이 보이는 어두운 방" 규칙을 따름 — 가까운 구도면 그릴 벽이 없어짐)
  if (c?.background_en) lines.push(`- Place and background: ${c.background_en}${adapt}`);
  if (c?.light_en && !composite) lines.push(`- Light: ${c.light_en}`);
  if (c?.camera_en && !composite) lines.push(`- Camera: ${c.camera_en}${adapt}`);
  if (b?.demo_en && !composite) lines.push(`- How it is shown: ${b.demo_en} Do it with this product exactly the way this product is actually used (see above).`);
  if (!lines.length) return [];
  return ['SCENE RECIPE (written in words from real photos of similar products; it sets the scene only and never the product, which looks only like reference image 1):', ...lines,
    '- Make a new, original photo of this kind of scene; it must not look like a copy of any one photo. The product identity, real size, placement, how it is used and output physics above always win over this recipe.'];
}

/** 투사 합성 규칙: 참고 사진에서 본 투사 크기(상품 폭 대비)·빛줄기 여부. 근거가 없으면 빛줄기 없음(실제 사진에는 거의 안 보임) */
function projectionStyle(book) {
  const fx = usable(book).filter((i) => i.effect?.visible);
  const ratios = fx.map((i) => i.effect.size_ratio).filter((r) => r >= 0.3 && r <= 4).sort((x, y) => x - y);
  const med = ratios.length ? ratios[Math.floor(ratios.length / 2)] : null;
  return { beam: fx.length > 0 && fx.filter((i) => i.effect.beam).length * 2 > fx.length, size_ratio: med ? Math.max(0.6, Math.min(2.2, med)) : null, evidence: fx.length };
}

/** 생성 이미지가 참고 사진 하나와 거의 같은지 (지각 해시). → { id, distance, src } | null */
async function copyCheck(book, buffer) {
  const withHash = (book?.items || []).filter((i) => i.hash);
  if (!withHash.length || !buffer?.length) return null;
  const small = await require('./visual').shrink(buffer);
  const h = small && await hashOf(small.buf);
  if (!h) return null;
  const ff = require('./ffmpeg');
  let best = null;
  for (const i of withHash) {
    const d = ff.hamming(i.hash, h);
    if (d <= COPY_DISTANCE && (!best || d < best.distance)) best = { id: i.id, distance: d, src: i.src };
  }
  return best;
}

/** 검수에 줄 장면 설명 (한국어): 배경·시연이 지시대로인지는 보지 않고, 참고만 */
function summaryKo(rec) {
  if (!rec) return '';
  return [rec.b?.demo_ko && `시연: ${rec.b.demo_ko}`, rec.c?.background_ko && `배경: ${rec.c.background_ko}`].filter(Boolean).join(' / ');
}

/** 화면용 */
function view(book) {
  if (!book) return { items: [], web_checked_at: null, style: projectionStyle(null) };
  return { web_checked_at: book.web_checked_at || null, web_pages: book.web_pages ?? null, web_checked: book.web_checked ?? null, updated_at: book.updated_at || null, style: projectionStyle(book),
    items: book.items.map((i) => ({ id: i.id, src: i.src, kind: i.kind || null, page: i.page || null, title: i.title || null, asset_id: i.asset_id || null, usable: i.usable, same_product: i.same_product, ad: i.ad, score: i.score,
      demo_ko: i.demo_ko, background_ko: i.background_ko, effect: i.effect?.visible ? { size_ratio: i.effect.size_ratio, beam: i.effect.beam } : null })) };
}

/** 직접 올린 참고 사진 (비슷한 상품): 보관은 판매자 확인용, 게시·생성 입력에는 안 씀 */
async function addUpload(ownerId, productId, buffer) {
  products.getOwned(productId, ownerId);
  const t = buffer?.length ? assets.sniff(buffer) : null;
  if (!t || t.type !== 'image') throw new (require('../errors').AppError)('ASSET_UNSUPPORTED', { message: '참고 사진은 JPG·PNG·WEBP 이미지만 올릴 수 있어요.' });
  const a = await assets.saveBuffer({ ownerId, productId, buffer, kind: 'scene_ref', sourceType: 'upload', rights: 'reference_only',
    rightsNote: '장면 참고 사진(비슷한 상품) · 시연·배경·구도만 글로 뽑아 씀 · 이미지 생성에 넣지 않음 · 게시 안 함', allowDuplicate: true });
  db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', a.id);
  for (const old of db.all("SELECT id FROM media_assets WHERE product_id = ? AND kind = 'scene_ref' AND deleted_at IS NULL ORDER BY id DESC LIMIT -1 OFFSET ?", productId, MAX_UPLOADS)) db.run('UPDATE media_assets SET deleted_at = ? WHERE id = ?', db.now(), old.id);
  return { asset: a, ...(await collect(ownerId, productId, { web: false })) };
}

/** 설명서에서 빼기: 올린 사진·사용 사진은 보관 처리, 검색 사진은 다시 검색해도 넣지 않음 */
function remove(ownerId, productId, itemId) {
  products.getOwned(productId, ownerId);
  const book = get(productId);
  const it = book?.items.find((i) => i.id === itemId);
  if (!it) throw new (require('../errors').AppError)('NOT_FOUND');
  if (it.asset_id) db.run("UPDATE media_assets SET deleted_at = ? WHERE id = ? AND product_id = ? AND (kind = 'scene_ref' OR source_type = 'usage_ref')", db.now(), it.asset_id, productId);
  return save(ownerId, productId, { ...book, items: book.items.filter((i) => i.id !== itemId), removed: [...(book.removed || []), ...(it.url ? [it.url] : [])].slice(-50) });
}

/** 설계(효과 장면)에 줄 시연 요약: 다시 설계할지 판단하는 키 + 글 */
function designNote(book) {
  const ok = usable(book).filter((i) => i.demo_en).sort((x, y) => demoRank(y) - demoRank(x)).slice(0, 3);
  return { key: ok.map((i) => i.id).join(','), lines: ok.map((i, n) => `- 참고 시연 ${n + 1}${i.same_product ? '(이 상품)' : '(비슷한 상품)'}: ${i.demo_en}`) };
}

module.exports = { VERSION, MAX_UPLOADS, COPY_DISTANCE, hashOf, get, collect, extract, itemOf, pick, resolve, uses, promptLines, projectionStyle, copyCheck, summaryKo, view, addUpload, remove, designNote };
