'use strict';
/**
 * 샤오홍슈·도우인 → 쿠팡 같은 상품 매칭 강화 (지시서 기준) 시험. 외부 API 는 모두 모의 응답.
 *   - 가중치 판정(일치도·확인율·분류) 계산
 *   - 이미지 역검색 응답 정리 · 미연결/인증 오류/호출 제한에서도 흐름 계속 · 캐시
 *   - 찾은 쿠팡 상품: 실제 상품명 그대로 파트너스 검색 → 같은 번호 확인 / 없으면 사진 증거 있을 때만 딥링크
 *   - 특징 검색으로 같은 상품 확인 · 관련 없는 후보만 있으면 '확인된 상품 없음'
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, makeImage, mockFetch, json, bin, geminiReply } = require('./helpers');

const dir = setupEnv('match');
process.env.PUBLIC_BASE_URL = 'https://autopilot.example.com';
process.env.REVERSE_RETRY_MS = '1';
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const products = require('../server/services/products');
const matching = require('../server/services/matching');
const cm = require('../server/services/coupangmatch');
const rev = require('../server/providers/reverseimage');
const mf = require('../server/services/matchframes');
const li = require('../server/services/linkimport');

const U = 1;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
creds.save(U, 'gemini', { api_key: 'g-key-123456789' });
creds.save(U, 'coupang', { access_key: 'ak-123456789', secret_key: 'sk-123456789' });

const RED = makeImage(dir, 'red.jpg', 'red');
const BLUE = makeImage(dir, 'blue.jpg', 'blue');
/** 매칭 사진(상품 식별이 고른 사진)이 있는 링크 상품 */
async function linkProduct(title, attrs = {}) {
  const p = products.createManual(U, title);
  const mi = await mf.saveSelected(p.id, [{ buf: RED, src: 'video_frame', label: '원본 영상 1.0초', t: 1 }, { buf: BLUE, src: 'post_image', label: '원본 사진 1' }], [{ n: 1, box: [100, 100, 900, 900], view: '정면' }, { n: 2, box: null, view: '옆면' }]);
  products.patch(U, p.id, { options: { source_mode: 'link' }, attributes: { extracted_at: db.now(), identify_v: matching.IDENTIFY_V, match_images: mi, product_name: title, category: '전기포트', must_match: ['돼지 얼굴 뚜껑'], ...attrs } });
  return p.id;
}
const cpItem = (id, name, extra = {}) => ({ productId: Number(id), productName: name, productPrice: 19900, productImage: `https://img.cp/${id}.jpg`, productUrl: `https://link.coupang.com/re/AFFSDP?lptag=AF1&pageKey=${id}&itemId=9${id}&vendorItemId=8${id}`, isRocket: false, categoryName: '주방가전', ...extra });
const searchReply = (items) => json(200, { rCode: '0', data: { productData: items } });

test('가중치 판정: 일치도 = 확인한 항목 가중 평균, 확인율 = 확인한 가중치 합, 독립 증거 없으면 같은 상품 확인 아님', () => {
  const all = { look: 1, structure: 1, function: 1, brand_model: 1, spec: 1 };
  let k = cm.classify(all, { independent: ['SNS와 같은 사진 사용'] });
  assert.deepEqual([k.coverage, k.observed, k.score, k.cls], [100, 100, 100, 'EXACT_VERIFIED']);
  k = cm.classify(all, { independent: [] });
  assert.equal(k.cls, 'EXACT_UNCERTAIN', '독립 증거 없이는 확인 필요');
  // 브랜드·규격을 확인할 수 없으면 확인율 75% → 같은 상품 확인 아님
  k = cm.classify({ look: 1, structure: 1, function: 1, brand_model: null, spec: null }, { independent: ['SNS와 같은 사진 사용'] });
  assert.deepEqual([k.coverage, k.observed, k.cls], [75, 100, 'EXACT_UNCERTAIN']);
  assert.match(k.why, /확인율 75%/);
  // 계산식: (30×1 + 25×0.5 + 20×1) / 75 = 83%, 점수 = 83 × 75 / 100 = 62
  k = cm.classify({ look: 1, structure: 0.5, function: 1, brand_model: null, spec: null }, {});
  assert.deepEqual([k.coverage, k.observed, k.score], [75, 83, 62]);
  // 같은 사진을 쓰지만 규격이 다름 → 같은 상품 확인 아님
  k = cm.classify({ ...all, spec: 0 }, { independent: ['SNS와 같은 사진 사용'] });
  assert.equal(k.observed, 90);
  assert.notEqual(k.cls, 'EXACT_VERIFIED');
  k = cm.classify(all, { independent: ['SNS와 같은 사진 사용'], critical: '용량이 다름 (1L vs 500ml)' });
  assert.equal(k.cls, 'EXACT_UNCERTAIN', '중대한 차이가 있으면 확인 필요');
  assert.equal(cm.classify(all, { independent: ['모델명 일치'], brandConflict: true }).cls, 'SIMILAR', '브랜드가 다르면 비슷한 상품');
  assert.equal(cm.classify({ look: 0.9, structure: 0.8, function: 0, brand_model: null, spec: null }).cls, 'REJECTED', '기능이 다르면 제외');
  assert.equal(cm.classify({ look: 0.6, structure: 0.5, function: 1, brand_model: null, spec: null }).cls, 'SIMILAR');
  assert.equal(cm.classify({ look: null, structure: null, function: 1, brand_model: null, spec: null }).cls, 'REJECTED', '확인율 20%는 판단 근거 부족');
  assert.equal(cm.levelOf('EXACT_UNCERTAIN', all), 'similar', '확인 필요는 예전 화면에서 identical 로 보이지 않음');
  // 결과 요약: 공급자 하나가 호출 제한이면 일부 실패(PARTIAL)
  const run = cm.newRun();
  cm.mark(run, 'coupang_search', 'OK');
  cm.mark(run, 'coupang_search', 'RATE_LIMITED');
  cm.mark(run, 'coupang_search', 'OK');
  assert.equal(run.statuses.coupang_search, 'RATE_LIMITED', '실패 기록을 OK 로 덮지 않음');
  const s = cm.summarize([{ match_class: 'SIMILAR' }, { match_class: 'REJECTED' }], run);
  assert.deepEqual([s.status, s.result], ['PARTIAL', 'SIMILAR_ONLY']);
  assert.deepEqual([cm.summarize([], cm.newRun()).result, cm.summarize([{ match_class: 'REJECTED' }], cm.newRun()).result], ['NOT_DETERMINED', 'NO_VERIFIED_MATCH']);
  assert.equal(cm.summarize([{ match_class: 'EXACT_VERIFIED', affiliate_status: 'ERROR' }], cm.newRun()).result, 'NO_VERIFIED_MATCH', '링크 변환 실패한 같은 상품은 찾음으로 치지 않음');
});

test('쿠팡 주소 정리·상품명 정리·역검색 응답 정리 (Vision / Google Lens)', () => {
  const cp = rev.coupangProduct('https://www.coupang.com/vp/products/8408077599?itemId=24316400744&vendorItemId=91328&src=1&q=x');
  assert.deepEqual(cp, { productId: '8408077599', itemId: '24316400744', vendorItemId: '91328', url: 'https://www.coupang.com/vp/products/8408077599?itemId=24316400744&vendorItemId=91328' });
  assert.equal(rev.coupangProduct('https://m.coupang.com/vm/products/123456')?.productId, '123456');
  assert.equal(rev.coupangProduct('https://www.coupang.com/np/search?q=돼지'), null, '검색 페이지 제외');
  assert.equal(rev.coupangProduct('https://www.coupang.com.evil.co/vp/products/123456'), null, '다른 도메인 제외');
  assert.equal(rev.coupangTitle('돼지 전기포트 미니 600ml - 쿠팡!'), '돼지 전기포트 미니 600ml');
  assert.equal(cm.cleanTitle('[무료배송] 오늘출발 돼지 전기포트 KP-600 600ml 2개입 1+1'), '돼지 전기포트 KP-600 600ml');
  const v = rev.parseVision({ responses: [{ webDetection: {
    pagesWithMatchingImages: [
      { url: 'https://www.coupang.com/vp/products/111111?itemId=5&vendorItemId=6', pageTitle: '<b>돼지</b> 전기포트 - 쿠팡!', partialMatchingImages: [{ url: 'https://t.cp/a.jpg' }] },
      { url: 'https://www.coupang.com/vp/products/111111?itemId=5', pageTitle: '돼지 전기포트 - 쿠팡!', fullMatchingImages: [{ url: 'https://t.cp/b.jpg' }] },
      { url: 'https://www.xiaohongshu.com/explore/abc', pageTitle: '小猪养生杯', fullMatchingImages: [{ url: 'https://x/c.jpg' }] },
    ],
    webEntities: [{ description: 'Electric kettle' }], bestGuessLabels: [{ label: 'pig kettle' }],
  } }] });
  assert.equal(v.coupang.length, 1, '같은 상품 번호·옵션은 하나로');
  assert.deepEqual([v.coupang[0].evidence, v.coupang[0].itemId, v.coupang[0].title], ['exact', '5', '돼지 전기포트'], '더 강한 증거(같은 사진)로');
  assert.equal(v.others[0].source, 'www.xiaohongshu.com');
  assert.deepEqual([v.entities, v.guess], [['Electric kettle'], 'pig kettle']);
  const l = rev.parseLens({ exact_matches: [{ link: 'https://www.coupang.com/vp/products/222222', title: '캐릭터 포트 - 쿠팡!', thumbnail: 'https://t/1.jpg' }], visual_matches: [{ link: 'https://smartstore.naver.com/x/products/1', title: '돼지컵', source: '네이버' }] });
  assert.deepEqual([l.coupang[0].productId, l.coupang[0].evidence, l.others[0].evidence], ['222222', 'exact', 'visual']);
  assert.throws(() => rev.parseLens({ error: 'Invalid API key.' }), (e) => e.code === 'PROVIDER_AUTH_FAILED');
  assert.equal(rev.statusOf({ code: 'PROVIDER_RATE_LIMITED' }), 'RATE_LIMITED');
});

test('이미지 역검색: 키가 없으면 미연결로 남기고 건너뜀, 인증 오류·호출 제한이어도 흐름 계속, 같은 사진은 캐시', async () => {
  const pid = await linkProduct('돼지 전기포트');
  // 1) 키 없음 → 외부 호출 없이 NOT_CONFIGURED
  let mk = mockFetch([]);
  let out;
  try { out = await cm.reverseFind(U, pid); } finally { mk.restore(); }
  assert.deepEqual(out.statuses, { google_vision: 'NOT_CONFIGURED', serpapi: 'NOT_CONFIGURED' });
  assert.equal(mk.calls.length, 0);
  assert.deepEqual(db.J(products.getOwned(pid, U).attributes, {}).reverse_find.statuses, out.statuses, '상태를 상품에 저장');

  // 2) Vision 401 → AUTH_ERROR, 다시 시도하지 않음 / SerpApi 429 → RATE_LIMITED
  creds.save(U, 'google_vision', { api_key: 'AIzaTest-0123456789' });
  creds.save(U, 'serpapi', { api_key: 'serp-0123456789abcdef' });
  let visionCalls = 0;
  let lensUrl = null;
  mk = mockFetch([
    [/vision\.googleapis\.com/, () => { visionCalls++; return json(401, { error: { code: 401, message: 'API key not valid' } }); }],
    [/serpapi\.com\/search/, (u) => { lensUrl = new URL(u).searchParams.get('url'); return json(429, { error: 'rate' }); }],
  ]);
  const run = cm.newRun();
  try { out = await cm.reverseFind(U, pid, run); } finally { mk.restore(); }
  assert.deepEqual(out.statuses, { google_vision: 'AUTH_ERROR', serpapi: 'RATE_LIMITED' });
  assert.equal(visionCalls, 1, '인증 오류는 다시 시도하지 않고 다른 사진도 보내지 않음');
  assert.match(lensUrl, /^https:\/\/autopilot\.example\.com\/mi\/\d+\.[0-9a-f]{16}-crop\.jpg\.\d+\.[\w-]+$/, 'SerpApi 에는 잠깐 쓰는 서명 주소 (상품 영역 자른 사진 먼저)');
  assert.deepEqual([run.statuses.reverse_google_vision, run.statuses.reverse_serpapi], ['AUTH_ERROR', 'RATE_LIMITED']);
  assert.ok(!JSON.stringify(db.all('SELECT * FROM api_usage')).includes('AIzaTest'), 'API 키는 기록에 남기지 않음');

  // 3) 서명 주소로 매칭 사진을 받을 수 있음 (15분)
  const sec = require('../server/security');
  const m0 = db.J(products.getOwned(pid, U).attributes, {}).match_images[0];
  assert.ok(sec.verifyMatchImageToken(sec.signMatchImageToken(pid, m0.name)));
  assert.equal(sec.verifyMatchImageToken(`${pid}.${m0.name}.1.deadbeef`), null);

  // 4) 성공 → 쿠팡 페이지 찾으면 다른 사진은 보내지 않음, 두 번째는 캐시
  creds.remove(U, 'serpapi');
  visionCalls = 0;
  const visionOk = () => { visionCalls++; return json(200, { responses: [{ webDetection: { pagesWithMatchingImages: [{ url: 'https://www.coupang.com/vp/products/333333?itemId=77', pageTitle: '[무료배송] 꿀꿀 돼지 전기포트 KP-600 - 쿠팡!', fullMatchingImages: [{ url: 'https://t/x.jpg' }] }] } }] }); };
  creds.save(U, 'google_vision', { api_key: 'AIzaTest-0123456789' });
  mk = mockFetch([[/vision\.googleapis\.com/, visionOk]]);
  try { out = await cm.reverseFind(U, pid); } finally { mk.restore(); }
  assert.equal(out.statuses.google_vision, 'OK');
  assert.deepEqual([out.coupang[0].productId, out.coupang[0].itemId, out.coupang[0].evidence], ['333333', '77', 'exact']);
  assert.equal(visionCalls, 1, '첫 사진에서 쿠팡 페이지를 찾아 더 보내지 않음');
  mk = mockFetch([[/vision\.googleapis\.com/, visionOk]]);
  try { out = await cm.reverseFind(U, pid); } finally { mk.restore(); }
  assert.deepEqual([visionCalls, out.cached], [1, 1], '같은 사진은 캐시');
});

test('찾은 쿠팡 상품: 실제 상품명 그대로 파트너스 검색 → 같은 번호 확인 / 검색에 없으면 사진 증거 있는 주소만 딥링크 / 딥링크 실패는 확인 안 됨', async () => {
  const pid = await linkProduct('돼지 전기포트 2');
  products.patch(U, pid, { attributes: {
    reverse_find: { v: cm.REVERSE_V, statuses: { google_vision: 'OK' }, coupang: [
      { productId: '444444', itemId: '41', vendorItemId: null, url: 'https://www.coupang.com/vp/products/444444?itemId=41', title: '꿀꿀 돼지 전기포트 KP-600 600ml', evidence: 'exact', provider: 'google_vision' },
      { productId: '555555', itemId: null, vendorItemId: null, url: 'https://www.coupang.com/vp/products/555555', title: '핑크 돼지 미니 포트', evidence: 'partial', provider: 'google_vision', thumb: 'https://t/5.jpg' },
      { productId: '666666', itemId: null, vendorItemId: null, url: 'https://www.coupang.com/vp/products/666666', title: '돼지 포트', evidence: 'visual', provider: 'google_vision' },
    ] },
    web_find: { v: li.WEB_V, coupang_ids: ['777777'], pages: [], titles: [] },
  } });
  const asked = [];
  let dlFail = false;
  const mk = mockFetch([
    [/products\/search/, (u) => {
      const kw = new URL(u).searchParams.get('keyword');
      asked.push(kw);
      if (kw === '꿀꿀 돼지 전기포트 KP-600 600ml') return searchReply([cpItem(444444, '꿀꿀 돼지 전기포트 KP-600 600ml'), cpItem(123, '다른 포트')]);
      return searchReply([cpItem(124, '관련 없는 상품')]);
    }],
    [/deeplink/, (u, o) => {
      const url = JSON.parse(o.body).coupangUrls[0];
      const id = url.match(/products\/(\d+)/)[1];
      return dlFail ? json(200, { rCode: '0', data: [{ originalUrl: url, shortenUrl: 'https://evil.example/x', landingUrl: 'https://evil.example/' }] })
        : json(200, { rCode: '0', data: [{ originalUrl: url, shortenUrl: `https://link.coupang.com/a/D${id}`, landingUrl: `https://link.coupang.com/re/AFFSDP?pageKey=${id}` }] });
    }],
    [/generativelanguage/, () => geminiReply({ items: [] })],
    [/img\.cp|t\//, () => bin(RED, 'image/jpeg')],
  ]);
  const run = cm.newRun();
  let found;
  try { found = await cm.resolveDiscovered(U, pid, run); } finally { mk.restore(); }
  assert.equal(asked[0], '꿀꿀 돼지 전기포트 KP-600 600ml', '실제 쿠팡 상품명 전체를 그대로 먼저 검색');
  const byId = Object.fromEntries(matching.listCandidates(pid).map((c) => [c.coupang_product_id, c]));
  const a = byId['444444'];
  assert.deepEqual([a.search_path, a.title_source, a.affiliate_status, a.item_id], ['PARTNERS_EXACT_TITLE', 'partners_api', 'VERIFIED', '9444444'], '파트너스 검색 결과의 옵션 번호 보존');
  assert.match(db.J(a.match_detail, {}).discovery.option_diff, /옵션 번호 다름/, '원본 페이지 옵션과 다르면 표시');
  assert.ok(a.evidence.some((e) => e.field === '발견 경로' && /같은 상품 번호 확인/.test(e.found)));
  const b = byId['555555'];
  assert.deepEqual([b.search_path, b.title_source, b.affiliate_status, b.partner_url], ['VERIFIED_DEEPLINK', 'web_page_title', 'VERIFIED', 'https://link.coupang.com/a/D555555'], '사진 일부 일치 + 실제 페이지 제목 → 딥링크');
  assert.equal(byId['666666'], undefined, '비슷한 사진뿐인 주소는 확인할 수 없어 넣지 않음');
  assert.equal(byId['777777'], undefined, '웹 검색 AI 가 알려준 번호는 파트너스 검색에서 확인될 때만');
  assert.ok(run.notes.some((n) => /666666/.test(n)));
  assert.equal(found.length, 2);
  assert.deepEqual(run.paths, { PARTNERS_EXACT_TITLE: 1, VERIFIED_DEEPLINK: 1 });

  // 딥링크가 상품 번호와 맞지 않으면 '확인됨'이 아님
  const pid2 = await linkProduct('돼지 전기포트 3');
  products.patch(U, pid2, { attributes: { reverse_find: { v: cm.REVERSE_V, statuses: {}, coupang: [{ productId: '888888', url: 'https://www.coupang.com/vp/products/888888', title: '돼지 포트 888', evidence: 'exact', provider: 'google_vision' }] } } });
  dlFail = true;
  const mk2 = mockFetch([[/products\/search/, () => searchReply([])], [/deeplink/, (u, o) => json(200, { rCode: '0', data: [{ originalUrl: JSON.parse(o.body).coupangUrls[0], shortenUrl: 'https://evil.example/x', landingUrl: 'https://evil.example/' }] })], [/generativelanguage/, () => geminiReply({ items: [] })]]);
  const run2 = cm.newRun();
  try { await cm.resolveDiscovered(U, pid2, run2); } finally { mk2.restore(); }
  const c8 = matching.listCandidates(pid2).find((c) => c.coupang_product_id === '888888');
  assert.equal(c8.affiliate_status, 'ERROR');
  assert.equal(c8.partner_url, null);
  assert.equal(run2.statuses.coupang_deeplink, 'ERROR');
  assert.equal(cm.summarize([{ ...c8, match_class: 'EXACT_VERIFIED' }], cm.newRun()).result, 'NO_VERIFIED_MATCH', '링크가 확인되지 않은 같은 상품은 성공으로 치지 않음');
  assert.equal(cm.summarize([{ ...c8, match_class: 'EXACT_VERIFIED' }], run2).result, 'NOT_DETERMINED', '링크 변환이 실패한 실행은 판단 못 함');
});

test('쿠팡 검색: 같은 검색어 캐시 · 매칭 1건당 검색 횟수 제한(넘으면 호출 안 함)', async () => {
  let n = 0;
  const mk = mockFetch([[/products\/search/, () => { n++; return searchReply([cpItem(901, '캐시 시험')]); }]]);
  const run = cm.newRun();
  try {
    await cm.search(U, '캐시 시험 검색어', run);
    await cm.search(U, '캐시   시험 검색어', run);
    assert.deepEqual([n, run.searches, run.cached], [1, 1, 1]);
    run.searches = 99;
    await assert.rejects(cm.search(U, '새 검색어', run), (e) => e.code === 'PROVIDER_RATE_LIMITED');
    assert.equal(n, 1, '상한에 걸리면 쿠팡 API 를 부르지 않음');
  } finally { mk.restore(); }
});

/** 판정(Gemini) 모의 응답: 후보 이름으로 항목별 점수 */
function judgeReply(t, table) {
  const names = [...t.matchAll(/후보 (\d+): ([^\n(]+)/g)].map((m) => [Number(m[1]), m[2].trim()]);
  return geminiReply({ sns_text: '', queries: [], items: names.map(([n, name]) => {
    const d = table(name);
    return { n, level: d.level || 'similar', score: 80, model_match: d.model_match || 'unknown', view: 'visible', reason: d.reason || '', look: d.look ?? null, structure: d.structure ?? null, function: d.function ?? null, brand_model: d.brand_model ?? null, spec: d.spec ?? null, matched: d.matched || [], different: d.different || [], unknown: [], critical: d.critical || '', option_note: '' };
  }) });
}

test('매칭 흐름: 특징 검색에서 같은 상품을 확인하면 자동 선택 · 관련 없는 후보만 있으면 확인된 상품 없음', async () => {
  // 1) 특징 검색 → 모델명까지 같은 후보는 같은 상품 확인(독립 증거: 모델명 글자 일치)
  const pid = await linkProduct('돼지 전기포트 4', { model: 'KP-600', search_queries: ['돼지 전기포트'] });
  const mk = mockFetch([
    [/products\/search/, () => searchReply([cpItem(1001, '꿀꿀 돼지 전기포트 KP-600'), cpItem(1002, '스테인리스 전기포트 1.7L')])],
    [/generativelanguage/, (u, o) => {
      const t = JSON.parse(o.body).contents[0].parts.map((x) => x.text || '').join('\n');
      if (t.includes('후보마다 SNS 속 상품과 얼마나 같은지')) {
        return judgeReply(t, (name) => (/KP-600/.test(name)
          ? { level: 'identical', model_match: 'yes', look: 1, structure: 1, function: 1, brand_model: 1, spec: null, matched: ['돼지 얼굴 뚜껑', '분홍색'] }
          : { level: 'related', look: 0.2, structure: 0.3, function: 1, different: ['돼지 모양 아님'] }));
      }
      return geminiReply({ items: [{ n: 1, view: 'visible' }, { n: 2, view: 'visible' }] });
    }],
    [/img\.cp/, () => bin(RED, 'image/jpeg')],
    [/deeplink/, () => json(200, { rCode: '0', data: [{ originalUrl: 'https://www.coupang.com/vp/products/1001', shortenUrl: 'https://link.coupang.com/a/K1001', landingUrl: 'https://link.coupang.com/re/AFFSDP?pageKey=1001' }] })],
  ]);
  let r;
  try { r = await li.rankCandidates(U, pid, { broaden: true, autoPick: true }); } finally { mk.restore(); }
  const cs = matching.listCandidates(pid);
  const exact = cs.find((c) => c.coupang_product_id === '1001');
  assert.equal(exact.match_class, 'EXACT_VERIFIED');
  assert.equal(exact.search_path, 'PARTNERS_FEATURES');
  const md = db.J(exact.match_detail, {});
  assert.deepEqual([md.coverage, md.observed], [90, 100], '규격은 확인 못 해 확인율 90%');
  assert.ok(md.independent.some((x) => /모델명/.test(x)));
  assert.deepEqual(md.matched, ['돼지 얼굴 뚜껑', '분홍색']);
  assert.equal(cs.find((c) => c.coupang_product_id === '1002').match_class, 'REJECTED');
  assert.equal(r.result, 'EXACT_MATCH');
  assert.equal(products.getOwned(pid, U).matched_candidate_id, exact.id, '같은 상품 확인만 자동 선택');
  const lr = db.J(products.getOwned(pid, U).attributes, {}).link_rank;
  assert.deepEqual([lr.v, lr.status, lr.result, lr.counts.exact], [2, 'COMPLETED', 'EXACT_MATCH', 1]);
  assert.equal(lr.providers.coupang_search, 'OK');

  // 2) 관련 없는 후보만 → 확인된 상품 없음, 자동 선택 없음
  const pid2 = await linkProduct('돼지 전기포트 5', { search_queries: ['돼지 미니 포트'] });
  const mk2 = mockFetch([
    [/products\/search/, () => searchReply([cpItem(2001, '불고기 양념 500g'), cpItem(2002, '자몽 주스')])],
    [/generativelanguage/, (u, o) => {
      const t = JSON.parse(o.body).contents[0].parts.map((x) => x.text || '').join('\n');
      if (t.includes('후보마다 SNS 속 상품과 얼마나 같은지')) return judgeReply(t, () => ({ level: 'different', look: 0, structure: 0, function: 0, different: ['다른 품목'] }));
      return geminiReply({ items: [{ n: 1, view: 'visible' }, { n: 2, view: 'visible' }] });
    }],
    [/img\.cp/, () => bin(BLUE, 'image/jpeg')],
  ]);
  try { r = await li.rankCandidates(U, pid2, { broaden: true, autoPick: true }); } finally { mk2.restore(); }
  assert.equal(r.result, 'NO_VERIFIED_MATCH');
  assert.equal(r.picked, null);
  assert.equal(products.getOwned(pid2, U).matched_candidate_id, null);
  assert.ok(matching.listCandidates(pid2).every((c) => c.match_class === 'REJECTED' && c.verdict === 'different'));
  assert.match(r.message, /확인하지 못했어요/);
});

test('상품 프로필: 원본 사진·영상 장면에 출처 표시, 추정 브랜드는 확인된 브랜드로 쓰지 않음, 상품 영역 자른 사진 저장', async () => {
  const assets = require('../server/services/assets');
  const r = db.run(`INSERT INTO threads_posts (owner_id, remote_id, text, media, posted_at, observed_at, platform, provider, status) VALUES (?, ?, ?, '[]', ?, ?, 'xiaohongshu', 'tikhub', 'candidate')`, U, 'xhs-1', '小猪养生杯 太可爱了 #养生壶', db.now(), db.now());
  const p = products.createFromPost(U, r.lastInsertRowid);
  await assets.saveBuffer({ ownerId: U, productId: p.id, buffer: RED, kind: 'original_image', sourceType: 'xiaohongshu', rights: 'sns_original', rightsNote: '샤오홍슈 원본 사진' });
  let sent = null;
  const mk = mockFetch([[/generativelanguage/, (u, o) => {
    const parts = JSON.parse(o.body).contents[0].parts;
    sent = { t: parts.map((x) => x.text || '').join('\n'), imgs: parts.filter((x) => x.inline_data || x.inlineData).length };
    return geminiReply({ product_name: '돼지 전기 보온컵', brand: 'Bear', model: 'X1', spec: '', color: '분홍', shape: '돼지 얼굴', category: '전기 보온컵', search_queries: ['돼지 전기컵'],
      main_product: '돼지 얼굴 전기 보온컵', other_products: [], main_confidence: 0.9, name_zh: '小猪养生杯', keywords_zh: ['小猪养生杯'], brand_status: 'guessed', model_status: 'unknown',
      functions: ['물 끓이기'], distinctive_features: ['돼지 귀 손잡이'], structure: ['뚜껑'], material: '', included_items: [], usage: ['사무실'],
      must_match: ['돼지 얼굴 뚜껑', '돼지 귀 손잡이'], variant_features: ['색상'], unknown_fields: ['용량'], evidence_list: [{ feature: '돼지 얼굴 뚜껑', source: '사진 1' }],
      best_images: [{ n: 1, box: [150, 150, 850, 850], view: '정면' }] });
  }]]);
  try { await matching.extractAttributes(U, p.id); } finally { mk.restore(); }
  assert.ok(sent.t.includes('사진 1 (원본 사진 1)'), '사진마다 출처');
  const a = db.J(products.getOwned(p.id, U).attributes, {});
  assert.deepEqual([a.brand, a.brand_guess, a.model, a.model_guess], ['', 'Bear', '', 'X1'], 'AI 가 추정한 브랜드·모델은 확인된 값으로 쓰지 않음');
  assert.deepEqual(a.must_match, ['돼지 얼굴 뚜껑', '돼지 귀 손잡이']);
  assert.equal(a.identify_v, matching.IDENTIFY_V);
  assert.equal(a.match_images.length, 1);
  assert.ok(a.match_images[0].crop && mf.filePath(p.id, a.match_images[0].crop), '상품 영역 자른 사진');
  assert.equal(a.match_images[0].label, '원본 사진 1');
  assert.equal(mf.filePath(p.id, '../../etc/passwd'), null, '이름 형식이 다르면 열지 않음');
});

test('장면 선명도: 실제 윤곽선 평균으로 재고(예전엔 모두 0 → 영상 장면 전부 빠짐), 흔들린 장면만 빼고, 전부 걸러져도 가장 선명한 장면은 남김', async () => {
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const sharp = path.join(dir, 'sharp.jpg');
  const blur = path.join(dir, 'blur.jpg');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=720x1280', '-frames:v', '1', sharp]);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', sharp, '-vf', 'gblur=sigma=12', blur]);
  const a = await mf.stats(sharp);
  const b = await mf.stats(blur);
  assert.ok(a.edge > 3, `선명한 사진 윤곽선 ${a.edge}`);
  assert.ok(b.edge < a.edge * 0.35, `흐린 사진 윤곽선 ${b.edge} < ${a.edge}`);
  assert.ok(a.bright > 25 && a.bright < 235);
  const fr = (t, edge, hash) => ({ t, edge, bright: 120, hash });
  const picked = mf.pickFrames([fr(0, 8, '0000000000000000'), fr(1, 1.0, 'ffffffffffffffff'), fr(2, 9, '00000000ffffffff'), fr(3, 2.0, 'ffffffff00000000'), fr(4, 8.5, '0f0f0f0f0f0f0f0f')], 12);
  assert.deepEqual(picked.map((f) => f.t), [0, 2, 4], '같은 영상에서 유독 흐린 장면(중앙값의 35% 미만)만 빠짐');
  assert.equal(mf.pickFrames([fr(0, 0.5, '0000000000000000'), fr(1, 0.8, 'ffffffffffffffff')], 12).length, 2, '전부 흐려도 가장 선명한 장면은 남김');
  assert.equal(mf.pickFrames([fr(0, null, '0000000000000000')], 12).length, 1, '측정 실패는 거르지 않음');
});

test('쿠팡 검색 시간당 한도: 지금까지 후보는 남기고 한도가 비는 시각에 이어서 찾기 · 그동안 상품 발굴은 쿠팡 검색을 쉼', async () => {
  const prep = require('../server/services/linkprep');
  const settings = require('../server/settings');
  const pid = await linkProduct('외출 알림기', { search_queries: ['외출 알림기', '현관 외출 알리미', '도어 센서 음성 알림'] });
  products.patch(U, pid, { attributes: { link_prep: { status: 'running', step: 'match', started_at: db.now() }, web_find: { v: li.WEB_V, status: 'OK', pages: [], coupang_ids: [], titles: [] }, reverse_find: { v: cm.REVERSE_V, statuses: { google_vision: 'NOT_CONFIGURED' }, coupang: [] } } });
  const hourly = settings.getSection('match').partners_search_hourly_max;
  // 최근 1시간에 다른 기능(상품 발굴 등)이 한도 - 1 번 씀 → 이번 매칭은 1번만 검색 가능
  db.run('DELETE FROM api_usage');
  const old = new Date(Date.now() - 50 * 60000).toISOString();
  for (let i = 0; i < hourly - 1; i++) db.run("INSERT INTO api_usage (owner_id, provider, endpoint, ok, created_at) VALUES (?, 'coupang', 'api-gateway.coupang.com/v2/providers/affiliate_open_api/apis/openapi/products/search', 1, ?)", U, old);
  // 상품 발굴: 링크 매칭이 진행 중이면 쿠팡 검색을 쉼
  assert.equal(require('../server/services/discovery').coupangBudget(U, { coupang_per_hour: 4 }).left, 0);
  let searches = 0;
  const routes = [
    [/products\/search/, () => { searches++; return searchReply([cpItem(5001 + searches * 10, `무선 센서벨 ${searches}`)]); }],
    [/generativelanguage/, (u, o) => {
      const t = JSON.parse(o.body).contents[0].parts.map((x) => x.text || '').join('\n');
      if (t.includes('후보마다 SNS 속 상품과 얼마나 같은지')) return judgeReply(t, () => ({ level: 'different', look: 0.2, structure: 0.2, function: 0.3, different: ['초인종'] }));
      return geminiReply({ items: [{ n: 1, view: 'visible' }] });
    }],
    [/img\.cp/, () => bin(BLUE, 'image/jpeg')],
  ];
  let mk = mockFetch(routes);
  let st;
  try { st = await prep.advance(U, pid); } finally { mk.restore(); }
  assert.equal(searches, 1, '한도까지만 검색');
  assert.equal(st.status, 'running', '끝내지 않고 대기');
  assert.ok(st.resume_at && Date.parse(st.resume_at) > Date.now() + 5 * 60000, '한도가 비는 시각(가장 오래된 호출 + 1시간)에 이어서');
  assert.equal(st.waits, 1);
  const lr = db.J(products.getOwned(pid, U).attributes, {}).link_rank;
  assert.deepEqual([lr.status, lr.result, lr.providers.coupang_search], ['PARTIAL', 'NOT_DETERMINED', 'RATE_LIMITED'], '검색을 다 못 했으니 쿠팡에 없다고 단정하지 않음');
  assert.match(lr.message, /비교한 후보 1개 중에는/);
  assert.match(lr.message, /시간당 한도.*자동으로 이어서/);
  assert.equal(matching.listCandidates(pid).length, 1, '지금까지 찾은 후보는 그대로');
  // 대기 중에는 작업 루프가 건너뜀
  mk = mockFetch(routes);
  try { assert.equal((await prep.advance(U, pid)).resume_at, st.resume_at); } finally { mk.restore(); }
  assert.equal(searches, 1);
  // 한도가 비면 이어서: 남은 특징 검색만 하고 끝
  db.run('DELETE FROM api_usage');
  products.patch(U, pid, { attributes: { link_prep: { ...st, resume_at: new Date(Date.now() - 1000).toISOString() } } });
  mk = mockFetch(routes);
  try { st = await prep.advance(U, pid); } finally { mk.restore(); }
  assert.deepEqual([st.status, st.step], ['done', 'done']);
  const fmax = settings.getSection('match').partners_feature_queries_max;
  const done = db.J(products.getOwned(pid, U).attributes, {}).searched_queries;
  assert.ok(searches > 1 && searches <= fmax, `처음 1번 + 이어서 남은 만큼 (특징 검색 전체 ${fmax}번 이내: ${searches})`);
  assert.equal(new Set(done).size, done.length, '이어서 찾을 때 이미 검색한 검색어는 다시 쓰지 않음');
  assert.ok(done.length >= searches, '검색한 검색어 기록 = 쿠팡 호출 + 6시간 캐시로 받은 검색어');
  const lr2 = db.J(products.getOwned(pid, U).attributes, {}).link_rank;
  assert.deepEqual([lr2.status, lr2.result], ['COMPLETED', 'NO_VERIFIED_MATCH']);
  assert.ok(matching.listCandidates(pid).length >= searches, '앞서 찾은 후보 + 새 후보');
  assert.ok(require('../server/services/discovery').coupangBudget(U, { coupang_per_hour: 4 }).left > 0, '매칭이 끝나면 발굴도 다시 검색');
});

test('쿠팡 검색어: 관점별 짧은 검색어, 품목 이름이 다른 검색어를 먼저 섞음(품목을 잘못 알아봐도 대비), 긴 문장형 검색어 제외', () => {
  const a = { category: '수도꼭지 연장기', search_queries: ['수도꼭지 연장기 요정 캐릭터 디자인'],
    ko_keywords: [{ q: '수도꼭지 연장기', angle: 'category' }, { q: '수전', angle: 'category' }, { q: '캐릭터 수전', angle: 'design' }, { q: '버섯 수전', angle: 'design' },
      { q: '귀여운 수도꼭지', angle: 'design' }, { q: '유아 세면대 수전', angle: 'target' }, { q: '회전 수전', angle: 'feature' }] };
  const plan = cm.planQueries(a);
  assert.equal(plan[0], '캐릭터 수전', '디자인 검색어부터');
  assert.ok(plan.slice(0, 5).includes('귀여운 수도꼭지') && plan.slice(0, 5).includes('수도꼭지 연장기'), '앞 5개 안에 품목 이름이 다른 검색어(수전·수도꼭지·연장기)가 모두');
  assert.ok(!plan.includes('수도꼭지 연장기 요정 캐릭터 디자인'), '5단어 이상 긴 검색어는 쓰지 않음');
  assert.equal(new Set(plan).size, plan.length);
  // 확인된 브랜드가 있으면 맨 앞
  assert.equal(cm.planQueries({ ...a, brand: 'Bear', model: 'X1', category: '수전' })[0], 'Bear X1 수전');
});

test('네이버쇼핑: 미연결이면 건너뜀 · 100개 중 원본 단어가 많은 상품을 사진으로 확인 → 같은 상품의 상품명으로 쿠팡 검색 → 쿠팡 상위 10개 밖이던 같은 상품 찾음', async () => {
  const kw = [{ q: '캐릭터 수전', angle: 'design' }, { q: '버섯 수전', angle: 'design' }, { q: '수도꼭지', angle: 'category' }, { q: '유아 세면대 수전', angle: 'target' }];
  const pid = await linkProduct('캐릭터 수전', { category: '수전', look: '버섯 모자 요정 캐릭터', must_match: ['버섯 모양 손잡이'], ko_keywords: kw, search_queries: ['캐릭터 수전'] });
  // 1) 키가 없으면 건너뜀 (오류 아님)
  assert.equal((await li.naverFind(U, pid)).status, 'NOT_CONFIGURED');
  creds.save(U, 'naver', { client_id: 'nid-1234567', client_secret: 'nsec-1234567' });
  // 네이버: 검색어마다 100개, 같은 상품은 46위(쿠팡 판매)·71위(스마트스토어)
  const naverItems = Array.from({ length: 100 }, (_, i) => ({ title: `세면대 <b>수전</b> 일반형 ${i}`, link: `https://search.shopping.naver.com/x/${i}`, image: `https://shop.naver.test/${i}.jpg`, lprice: '15000', mallName: '수전마트', productId: String(80000 + i), productType: '2', brand: '', maker: '', category1: '생활/건강' }));
  naverItems[45] = { ...naverItems[45], title: '키즈탭 <b>버섯</b> 캐릭터 수전 요정 세면대 회전 수도꼭지', mallName: '쿠팡', brand: '키즈탭' };
  naverItems[70] = { ...naverItems[70], title: '키즈탭 버섯 캐릭터 수전 유아 세면대 [무료배송]', mallName: '키즈탭스토어', brand: '키즈탭' };
  const naverCalls = [];
  const coupangQs = [];
  const sameName = '키즈탭 버섯 캐릭터 수전 요정 세면대 회전 수도꼭지, 1개';
  const routes = [
    [/openapi\.naver\.com/, (u, o) => { naverCalls.push({ u, h: o.headers }); return json(200, { total: 5321, start: 1, display: 100, items: naverItems }); }],
    [/shop\.naver\.test/, () => bin(BLUE, 'image/jpeg')],
    [/products\/search/, (u) => {
      const q = new URL(u).searchParams.get('keyword');
      coupangQs.push(q);
      // 쿠팡 검색: 짧은 검색어 상위 10개에는 같은 상품이 없고, 정확한 상품명으로 검색하면 맨 위
      return /키즈탭 버섯 캐릭터 수전/.test(q) ? searchReply([cpItem(7001, sameName), cpItem(7002, '오리 수도꼭지 연장탭')])
        : searchReply(Array.from({ length: 10 }, (_, i) => cpItem(7100 + coupangQs.length * 10 + i, `일반 세면대 수전 ${i}`)));
    }],
    [/generativelanguage/, (u, o) => {
      const t = JSON.parse(o.body).contents[0].parts.map((x) => x.text || '').join('\n');
      if (t.includes('네이버쇼핑 상품 사진마다')) {
        return geminiReply({ items: [...t.matchAll(/상품 (\d+): ([^\n]+)/g)].map((m) => ({ n: Number(m[1]), level: /버섯/.test(m[2]) ? 'same' : /수전/.test(m[2]) ? 'similar' : 'different' })) });
      }
      if (t.includes('후보마다 SNS 속 상품과 얼마나 같은지')) {
        return judgeReply(t, (name) => (/버섯/.test(name) ? { level: 'identical', look: 1, structure: 1, function: 1, brand_model: null, spec: null, matched: ['버섯 모양 손잡이'] }
          : { level: 'different', look: 0.2, structure: 0.3, function: 1, different: ['버섯 캐릭터 없음'] }));
      }
      return geminiReply({ items: [...t.matchAll(/\[상품 (\d+)\]/g)].map((m) => ({ id: Number(m[1]), view: 'visible' })) });
    }],
    [/img\.cp/, () => bin(RED, 'image/jpeg')],
  ];
  let mk = mockFetch(routes);
  let nf;
  try { nf = await li.naverFind(U, pid); } finally { mk.restore(); }
  const mcfg = require('../server/settings').getSection('match');
  assert.equal(naverCalls.length, mcfg.naver_queries_max, '짧은 검색어마다 1번');
  const nu = new URL(naverCalls[0].u);
  assert.deepEqual([nu.searchParams.get('display'), nu.searchParams.get('query')], ['100', '캐릭터 수전'], '한 번에 100개');
  assert.equal(naverCalls[0].h['X-Naver-Client-Id'], 'nid-1234567');
  assert.equal(nf.status, 'OK');
  assert.equal(nf.seen, 300);
  assert.ok(nf.checked <= mcfg.naver_check_max);
  assert.equal(nf.same.length, 2, '46위·71위 같은 상품을 원본 단어 점수로 추려 사진으로 확인');
  assert.deepEqual([nf.same[0].mall, nf.same[0].rank], ['쿠팡', 46], '쿠팡에서 파는 같은 상품 먼저');
  assert.equal(nf.titles[0], '키즈탭 버섯 캐릭터 수전 요정 세면대', '상품명 → 쿠팡 검색어 (앞 6단어, 광고 문구·태그 제외)');
  assert.ok(nf.keywords.includes('키즈탭 수전'), '여러 판매처가 함께 쓴 브랜드');
  assert.ok(nf.similar > 0);
  // 2) 쿠팡 매칭: 같은 상품 상품명으로 먼저 검색 → 같은 상품을 찾아 비교, 나머지 특징 검색은 남은 횟수만
  mk = mockFetch(routes);
  let r;
  try { r = await li.rankCandidates(U, pid, { broaden: true, autoPick: true }); } finally { mk.restore(); }
  assert.equal(coupangQs[0], nf.titles[0], '같은 상품의 상품명으로 먼저 쿠팡 검색');
  assert.ok(coupangQs.length <= mcfg.partners_feature_queries_max);
  const hit = matching.listCandidates(pid).find((c) => c.coupang_product_id === '7001');
  assert.ok(hit, '짧은 검색어 상위 10개에는 없던 같은 상품을 찾음');
  assert.equal(hit.match_class, 'EXACT_UNCERTAIN', '네이버에서 사진으로 고른 것은 독립 증거가 아님 → 확인 필요');
  assert.equal(r.result, 'EXACT_UNCERTAIN');
  const lr = db.J(products.getOwned(pid, U).attributes, {}).link_rank;
  assert.equal(lr.providers.naver_shop, 'OK');
  // 3) 인증 오류여도 매칭 결과를 '일부 실패'로 만들지 않음 (선택 보조 경로)
  mk = mockFetch([[/openapi\.naver\.com/, () => json(401, { errorMessage: 'Authentication failed. (인증에 실패했습니다.)', errorCode: '024' })], ...routes.slice(1)]);
  try { nf = await li.naverFind(U, pid); r = await li.rankCandidates(U, pid, { broaden: true, autoPick: true, research: true }); } finally { mk.restore(); }
  assert.equal(nf.status, 'AUTH_ERROR');
  const lr2 = db.J(products.getOwned(pid, U).attributes, {}).link_rank;
  assert.equal(lr2.providers.naver_shop, 'AUTH_ERROR');
  assert.equal(lr2.status, 'COMPLETED');
  creds.remove(U, 'naver');
});

test('쿠팡 검색어: 다른 판매처 상품명 → 광고 문구·수량·괄호 빼고 앞 6단어', () => {
  assert.equal(cm.titleQuery('[무료배송] 키즈탭 버섯 캐릭터 수전 (화이트) 요정 세면대 회전 수도꼭지 2개'), '키즈탭 버섯 캐릭터 수전 요정 세면대');
  assert.equal(cm.titleQuery(''), '');
});
