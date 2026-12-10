'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const products = require('./products');
const { AppError } = require('../errors');

/**
 * 쿠팡 베스트 리뷰 → 본문의 기초
 * 서버에서는 쿠팡 상품 페이지가 막혀(HTTP 403) 리뷰를 직접 읽을 수 없어서, 사용자가 상품 리뷰(베스트순)를
 * 캡처해 올리거나 글을 붙여 넣으면 리뷰 본문만 뽑아 상품에 저장한다(리뷰어 이름·날짜·판매자·버튼 글자는 버림).
 * 리뷰가 MIN_REVIEWS 개 이상 · 합계 MIN_CHARS 자 이상이면 글쓰기가 이 리뷰를 기초로 쓰고, 아니면 지금 방식으로 쓴다.
 */
const MIN_REVIEWS = 2;
const MIN_CHARS = 150;
const MAX_REVIEWS = 10;
const MAX_TEXT = 700;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif'];

const SCHEMA = {
  type: 'OBJECT', required: ['is_review_page', 'product_name', 'review_count', 'top_rating_pct', 'reviews'],
  properties: {
    is_review_page: { type: 'BOOLEAN' },
    product_name: { type: 'STRING' },
    review_count: { type: 'INTEGER' },
    top_rating_pct: { type: 'INTEGER' },
    reviews: { type: 'ARRAY', items: { type: 'OBJECT', required: ['rating', 'headline', 'text', 'option'], properties: {
      rating: { type: 'INTEGER' }, headline: { type: 'STRING' }, text: { type: 'STRING' }, option: { type: 'STRING' },
    } } },
  },
};
const RULES = [
  '쿠팡 상품 리뷰에서 구매자가 쓴 리뷰만 뽑아 주세요.',
  '- reviews: 리뷰 하나당 rating(별점 1~5, 안 보이면 0), headline(굵은 제목, 없으면 ""), text(리뷰 본문 그대로 · 보이는 만큼 · 줄바꿈은 공백으로), option(구매 옵션 줄, 없으면 "").',
  '- 리뷰어 이름·닉네임·프로필·날짜·판매자·"도움이 돼요" 수·"더보기"·검색창·정렬 버튼 같은 화면 글자는 넣지 마세요. 상품 사진은 무시.',
  '- 글자를 고치거나 요약하거나 지어내지 마세요. 잘려서 안 보이는 부분은 보이는 데까지만.',
  '- review_count: 화면에 보이는 전체 리뷰 수(예: 별점 옆 101), 안 보이면 0. top_rating_pct: "최고" 비율(%), 안 보이면 0.',
  '- product_name: 리뷰의 구매 옵션 줄이나 화면에 보이는 상품명(없으면 "").',
  '- is_review_page: 쿠팡(또는 쇼핑몰) 상품 리뷰 화면이 맞으면 true. 리뷰가 아닌 화면이면 false 와 빈 reviews.',
].join('\n');

const clean = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const key = (s) => String(s || '').replace(/[\s.,!?~…ㅋㅎ^]+/g, '').slice(0, 40);
const chars = (items) => items.reduce((n, r) => n + [...`${r.headline || ''}${r.text || ''}`].length, 0);
const cpidOf = (p) => String(db.J(p.affiliate, {}).coupang_product_id || '') || null;

function get(p) {
  const br = db.J(p.attributes, {}).best_reviews;
  return br && Array.isArray(br.items) ? br : null;
}

/** 지금 매칭된 쿠팡 상품의 리뷰인지 (다른 상품으로 다시 매칭하면 예전 리뷰는 쓰지 않음) */
function current(p) {
  const br = get(p);
  if (!br) return null;
  const now = cpidOf(p);
  return !br.coupang_product_id || !now || br.coupang_product_id === now ? br : null;
}

/** 글쓰기에 쓸 리뷰: 충분할 때만 */
function forWriting(p) {
  const br = current(p);
  if (!br) return null;
  return enough(br) ? br : null;
}
/** 이 상품 글이 리뷰를 기초로 쓰였나 (리뷰 옵션을 켜고 쓴 초안 + 리뷰가 지금도 충분) → 검사에서 "후기 보니까 ~래" 허용 */
function usedFor(p) {
  const d = typeof p?.draft === 'string' ? db.J(p.draft, {}) : (p?.draft || {});
  return d.basis === 'reviews' && !!forWriting(p);
}
/** 리뷰 옵션(본문 만들기의 "쿠팡 베스트 리뷰로 쓰기" 체크)이 켜져 있나 */
function optedIn(p) {
  const o = typeof p?.options === 'string' ? db.J(p.options, {}) : (p?.options || {});
  return !!o.use_reviews;
}
function enough(br) { return !!br && br.items.length >= MIN_REVIEWS && chars(br.items) >= MIN_CHARS; }

function view(p) {
  const br = get(p);
  const cpid = cpidOf(p);
  const stale = !!br && !current(p);
  return {
    reviews: br, enough: !stale && enough(br), stale, min_reviews: MIN_REVIEWS, min_chars: MIN_CHARS, chars: br ? chars(br.items) : 0,
    coupang_url: cpid ? `https://www.coupang.com/vp/products/${cpid}` : null,
    can_extract: !!creds.resolve(p.owner_id, 'gemini', { required: false }),
  };
}

function save(ownerId, productId, br) {
  products.patch(ownerId, productId, { attributes: { best_reviews: br } });
  return view(products.getOwned(productId, ownerId));
}

/** 뽑은 리뷰를 기존 리뷰에 더한다 (같은 리뷰는 한 번만, 최대 10개). 다른 상품 리뷰였으면 새로 시작 */
function merge(ownerId, productId, got, source) {
  const p = products.getOwned(productId, ownerId);
  const prev = current(p);
  const items = [...(prev?.items || [])];
  const seen = new Set(items.map((r) => key(r.text || r.headline)));
  let added = 0;
  for (const r of got.reviews || []) {
    const item = { rating: Math.max(0, Math.min(5, Math.round(Number(r.rating) || 0))), headline: clean(r.headline, 80), text: clean(r.text, MAX_TEXT), option: clean(r.option, 120) };
    const k = key(item.text || item.headline);
    if ([...`${item.headline}${item.text}`].length < 10 || !k || seen.has(k) || items.length >= MAX_REVIEWS) continue;
    seen.add(k); items.push(item); added++;
  }
  const br = {
    items, sources: [...new Set([...(prev?.sources || []), source])],
    review_count: Number(got.review_count) > 0 ? Math.round(got.review_count) : prev?.review_count || null,
    top_rating_pct: Number(got.top_rating_pct) > 0 && Number(got.top_rating_pct) <= 100 ? Math.round(got.top_rating_pct) : prev?.top_rating_pct || null,
    product_name: clean(got.product_name, 120) || prev?.product_name || '', coupang_product_id: cpidOf(p), updated_at: db.now(),
  };
  return { ...save(ownerId, productId, br), added };
}

async function extract(ownerId, productId, parts, note) {
  if (!creds.resolve(ownerId, 'gemini', { required: false })) throw new AppError('VALIDATION', { message: '리뷰를 읽으려면 Gemini 연결이 필요해요.', hint: '설정 → 연결에서 Gemini 키를 넣어 주세요.' });
  const gemini = require('../providers/gemini');
  const r = await gemini.generateJSON({ ownerId, parts, schema: SCHEMA, temperature: 0, system: '당신은 쇼핑몰 화면에서 구매자 리뷰 글만 정확히 옮겨 적는 도우미입니다. 없는 내용을 만들지 않습니다.' });
  const cost = settings.getSection('budget').gemini_call_krw || 0;
  if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `쿠팡 베스트 리뷰 읽기(${note}) · 상품 #${productId}` });
  return r.json || {};
}

/** 리뷰 화면 캡처 1장 → 리뷰 본문 */
async function addScreen(ownerId, productId, buf, mime) {
  products.getOwned(productId, ownerId);
  const type = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_TYPES.includes(type)) throw new AppError('VALIDATION', { message: '캡처 사진(PNG·JPG·WEBP·HEIC)만 올릴 수 있어요.' });
  if (!buf?.length) throw new AppError('VALIDATION', { message: '빈 파일이에요.' });
  const gemini = require('../providers/gemini');
  const got = await extract(ownerId, productId, [{ text: RULES }, gemini.imagePart(buf, type)], '캡처');
  if (got.is_review_page === false && !(got.reviews || []).length) throw new AppError('VALIDATION', { message: '리뷰 화면이 아닌 것 같아요.', hint: '쿠팡 상품 페이지의 "상품 리뷰" 부분(베스트순)을 캡처해 주세요.' });
  const out = merge(ownerId, productId, got, 'screenshot');
  console.log(`[reviews] 캡처에서 리뷰 읽음 #${productId}: 새 리뷰 ${out.added}개 · 모두 ${out.reviews.items.length}개 · ${out.enough ? '글쓰기 기초로 사용' : '아직 부족'}`);
  return out;
}

/** 붙여 넣은 리뷰 글 → 리뷰 본문 (이름·날짜 같은 화면 글자 정리) */
async function addText(ownerId, productId, text) {
  products.getOwned(productId, ownerId);
  const t = String(text || '').trim().slice(0, 12000);
  if ([...t].length < 20) throw new AppError('VALIDATION', { message: '리뷰 글을 붙여 넣어 주세요.' });
  const got = await extract(ownerId, productId, [{ text: `${RULES}\n\n[사용자가 쿠팡 리뷰 화면에서 복사해 붙여 넣은 글]\n${t}` }], '붙여넣기');
  const out = merge(ownerId, productId, got, 'paste');
  console.log(`[reviews] 붙여 넣은 글에서 리뷰 읽음 #${productId}: 새 리뷰 ${out.added}개 · 모두 ${out.reviews.items.length}개`);
  return out;
}

function removeOne(ownerId, productId, index) {
  const p = products.getOwned(productId, ownerId);
  const br = get(p);
  if (!br) return view(p);
  const items = br.items.filter((_, i) => i !== Number(index));
  return save(ownerId, productId, items.length ? { ...br, items, updated_at: db.now() } : null);
}
function clear(ownerId, productId) { return save(ownerId, productId, null); }

/** 글쓰기 프롬프트용: 리뷰 본문 + 지켜야 할 것 */
function prompt(br, { actuallyUsed = false } = {}) {
  if (!br) return [];
  const stat = [br.review_count ? `쿠팡 리뷰 ${br.review_count}개` : '', br.top_rating_pct ? `별점 "최고" ${br.top_rating_pct}%` : ''].filter(Boolean).join(' · ');
  return [
    `[쿠팡 베스트 리뷰 — 이번 본문의 기초. 이 상품 구매자들이 쓴 리뷰(베스트순) ${br.items.length}개${stat ? ` · ${stat}` : ''}]`,
    ...br.items.map((r, i) => `[리뷰 ${i + 1}]${r.rating ? ` ★${r.rating}` : ''}${r.headline ? ` ${r.headline} —` : ''} ${r.text.slice(0, 400)}`),
    '쓰는 법:',
    '- 본문의 불편·장면·장점·감정은 이 리뷰들에서 여러 구매자가 공통으로 말한 것을 기초로 쓰세요. 아래 트렌드·참고 글·포맷보다 리뷰 내용이 먼저예요(그쪽은 말투·첫 문장 결만 참고).',
    actuallyUsed
      ? '- 리뷰는 다른 구매자의 경험이에요. 작성자 본인 경험은 "추가 요청"에 적힌 것만 1인칭으로 쓰고, 리뷰 속 경험(아이 반응·기간·횟수 등)을 작성자 경험처럼 옮기지 마세요. 리뷰를 말할 땐 "후기 보니까 ~더라"처럼.'
      : '- 리뷰는 다른 구매자의 경험이에요. 작성자가 사거나 써 본 것처럼 쓰지 마세요("샀는데"·"써보니"·"내돈내산" 금지). 리뷰를 말할 땐 "후기 보니까 ~더라"·"리뷰마다 ~는 말이 꼭 있음"처럼 리뷰를 읽은 사람의 반응으로.',
    '- 리뷰 문장을 그대로 옮기지 마세요(같은 문장 12자 이상 금지). 리뷰어 이름·날짜는 쓰지 않기.',
    '- 한 명만 말한 내용은 단정하지 말고 여러 리뷰에 나온 내용 위주로. 리뷰에도 없는 효능·성능은 지어내지 않기.',
    stat ? `- 리뷰 수·별점 비율을 말한다면 위 숫자(${stat}) 그대로만.` : '- 리뷰 수·별점 비율 같은 숫자는 쓰지 않기(확인된 숫자가 없어요).',
    '',
  ];
}

/** 화제성 근거로 쓸 수 있는 리뷰 숫자 */
function proof(br) {
  if (!br?.review_count) return [];
  return [`쿠팡 리뷰 ${br.review_count}개${br.top_rating_pct ? ` · 별점 "최고" ${br.top_rating_pct}%` : ''} (사용자가 올린 리뷰 화면 기준)`];
}

module.exports = { MIN_REVIEWS, MIN_CHARS, SCHEMA, get, current, forWriting, usedFor, optedIn, enough, view, merge, addScreen, addText, removeOne, clear, prompt, proof };
