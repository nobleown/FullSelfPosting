'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, makeImage, mockFetch, json, bin, geminiReply } = require('./helpers');

const dir = setupEnv('discovery');
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const settings = require('../server/settings');
const tikhub = require('../server/providers/tikhub');
const discovery = require('../server/services/discovery');
discovery.timing.retryMs = 1;

const U = 1;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'd@x.co', '발굴', 'x', 'admin')");
for (const [p, s] of [['gemini', { api_key: 'g-key-123456789' }], ['tikhub', { api_key: 't-key-123456789' }], ['coupang', { access_key: 'ak-123456789', secret_key: 'sk-123456789' }]]) creds.save(U, p, s);
settings.saveSection('budget', { gemini_cost_verified: true });
const DAY = 86400000;
const ago = (d) => new Date(Date.now() - d * DAY).toISOString();
const IMG = makeImage(dir, 'p.jpg', 'green');

test('해외 지표 숫자 변환·도우인 글 정규화·구매 의도 댓글·상품명 키', () => {
  assert.equal(tikhub.cnNum('1.2万'), 12000);
  assert.equal(tikhub.cnNum('10万+'), 100000);
  assert.equal(tikhub.cnNum('3.4w'), 34000);
  assert.equal(tikhub.cnNum('1,234'), 1234);
  assert.equal(tikhub.cnNum('abc'), null);
  const a = tikhub.normalizeAweme({ aweme_id: '99', desc: '厨房神器', create_time: Math.floor(Date.now() / 1000), statistics: { digg_count: 5000, comment_count: 300, share_count: 40, collect_count: 900 }, author: { unique_id: 'cook', follower_count: 1200 }, video: { cover: { url_list: ['https://img/c.jpg'] } } });
  assert.deepEqual([a.platform, a.remote_id, a.like_count, a.save_count, a.follower_count, a.media[0].url], ['douyin', 'dy_99', 5000, 900, 1200, 'https://img/c.jpg']);
  assert.ok(discovery.isIntent('이거 어디서 사요?'));
  assert.ok(discovery.isIntent('링크 좀 주세요'));
  assert.ok(discovery.isIntent('求链接'));
  assert.ok(!discovery.isIntent('예쁘네요'));
  assert.equal(discovery.nameKey('루메나 H3X, 무선-가습기!'), '루메나h3x무선가습기');
});

test('점수: 평소보다 터지고 구매 문의가 많고 국내에 덜 알려진 새 상품은 조건 충족, 많이 소개됐거나 쿠팡 베스트면 포화', () => {
  const now = Date.now();
  const posts = [
    { platform: 'threads', username: 'a', posted_at: ago(1), like_count: 900, reply_count: 80, repost_count: 20, comments_checked: 40, intent_count: 14 },
    { platform: 'threads', username: 'b', posted_at: ago(2), like_count: 300, reply_count: 30, repost_count: 5 },
    { platform: 'douyin', username: 'c', posted_at: ago(9), like_count: 20000, reply_count: 900, save_count: 6000, follower_count: 3000 },
  ];
  const r = discovery.computeScores({ posts, baseOf: (p) => (p.username === 'a' ? 100 : null), novelty: 80, now });
  assert.ok(r.qualified, JSON.stringify(r));
  assert.equal(r.stage, 'early');
  assert.ok(r.reasons.some((x) => /평소보다/.test(x)));
  assert.ok(r.reasons.some((x) => /구매 문의 댓글 35%/.test(x)));
  assert.ok(r.reasons.some((x) => /도우인에서 먼저 유행/.test(x)));
  assert.equal(r.metrics.kr7, 2);
  // 같은 반응이어도 쿠팡 베스트 상품이면 포화(추천 제외 대상)
  const best = discovery.computeScores({ posts, baseOf: () => 100, novelty: 80, best: 3, now });
  assert.equal(best.stage, 'saturated');
  assert.equal(best.qualified, false);
  // 국내 소개 계정이 8개 이상이면 포화, 흔한 소모품은 유니크 감점
  const many = Array.from({ length: 9 }, (_, i) => ({ platform: 'threads', username: `u${i}`, posted_at: ago(i + 1), like_count: 200, reply_count: 10 }));
  const sat = discovery.computeScores({ posts: many, novelty: 30, commodity: true, now });
  assert.equal(sat.stage, 'saturated');
  assert.ok(sat.scores.unique < 20);
});

test('예상 수수료 가중치: 3만~8만원 강하게 가점, 8만~15만원 완만한 가점, 1만~3만원 완만한 감점, 1만원 미만 강한 감점', () => {
  const now = Date.now();
  const posts = [{ platform: 'threads', username: 'a', posted_at: ago(1), like_count: 300, reply_count: 30, repost_count: 5 }];
  const at = (price) => discovery.computeScores({ posts, baseOf: () => 100, novelty: 60, price, now });
  const base = at(null);
  assert.equal(base.metrics.expected_commission, null);
  assert.equal(base.metrics.price_delta, 0);
  const sweet = at(50000);
  assert.equal(sweet.metrics.price_delta, 12);
  assert.equal(sweet.metrics.expected_commission, 1500);
  assert.equal(sweet.total, Math.min(100, base.total + 12));
  assert.ok(sweet.reasons.some((x) => /예상 수수료 약 1,500원\/건/.test(x)), JSON.stringify(sweet.reasons));
  assert.equal(at(30000).metrics.price_delta, 12);
  assert.equal(at(80000).metrics.price_delta, 12);
  assert.equal(at(100000).metrics.price_delta, 6);
  assert.equal(at(150000).metrics.price_delta, 6);
  assert.equal(at(200000).metrics.price_delta, 0);
  assert.equal(at(20000).metrics.price_delta, -5);
  assert.equal(at(10000).metrics.price_delta, -5);
  const cheap = at(5590);
  assert.equal(cheap.metrics.price_delta, -15);
  assert.equal(cheap.metrics.expected_commission, 168);
  assert.ok(cheap.reasons.some((x) => /저단가 감점.*예상 수수료 약 168원\/건/.test(x)), JSON.stringify(cheap.reasons));
  // 설정 기본값도 기준과 같다
  const cfg = settings.DEFAULTS.discovery;
  assert.deepEqual([cfg.min_recommended_price, cfg.sweet_spot_min, cfg.sweet_spot_max], [10000, 30000, 80000]);
});

/** 발굴 한 바퀴를 위한 외부 API 모의 응답 */
function cycleMock({ coupangFound = true } = {}) {
  const geminiCalls = [];
  const mk = mockFetch([
    [/fetch_user_info/, () => json(200, { code: 200, data: { user: { pk: '5551', follower_count: 20000 } } })],
    [/threads\/web\/fetch_user_posts/, () => json(200, { code: 200, data: { posts: [
      { pk: '9001', code: 'C9001', user: { username: 'curator' }, caption: { text: '이 접이식 전기주전자 진짜 신세계 쿠팡' }, taken_at: Math.floor((Date.now() - DAY) / 1000), like_count: 1500, text_post_app_info: { direct_reply_count: 60, repost_count: 30 }, image_versions2: { candidates: [{ url: 'https://img/k1.jpg' }] } },
      { pk: '9002', code: 'C9002', user: { username: 'curator' }, caption: { text: '오늘 점심' }, taken_at: Math.floor((Date.now() - 3 * DAY) / 1000), like_count: 40, text_post_app_info: { direct_reply_count: 2, repost_count: 0 }, image_versions2: { candidates: [{ url: 'https://img/k2.jpg' }] } },
      { pk: '9003', code: 'C9003', user: { username: 'curator' }, caption: { text: '수건 정리' }, taken_at: Math.floor((Date.now() - 5 * DAY) / 1000), like_count: 60, text_post_app_info: { direct_reply_count: 1, repost_count: 0 }, image_versions2: { candidates: [{ url: 'https://img/k3.jpg' }] } },
    ] } })],
    [/fetch_post_comments/, () => json(200, { code: 200, data: { comments: [
      { pk: 'r1', caption: { text: '어디서 사요?' }, taken_at: 1, user: { username: 'x' } },
      { pk: 'r2', caption: { text: '링크 주세요' }, taken_at: 1, user: { username: 'y' } },
      { pk: 'r3', caption: { text: '예쁘다' }, taken_at: 1, user: { username: 'z' } },
    ] } })],
    [/fetch_general_search_v1/, () => json(200, { code: 200, data: { data: [{ aweme_info: { aweme_id: '777', desc: '折叠电热水壶 神器', create_time: Math.floor((Date.now() - 6 * DAY) / 1000), statistics: { digg_count: 30000, comment_count: 2000, share_count: 500, collect_count: 9000 }, author: { unique_id: 'cn1', follower_count: 5000 }, video: { cover: { url_list: ['https://img/d1.jpg'] } } } }] } })],
    [/fetch_hot_total_low_fan_list/, () => json(200, { code: 200, data: { objs: [] } })],
    [/xiaohongshu/, () => json(400, { code: 400, message: 'bad' })],
    [/generateContent/, (u, o) => {
      const body = JSON.parse(o.body);
      const t = body.contents[0].parts.map((x) => x.text || '').join(' ');
      geminiCalls.push(t.slice(0, 40));
      if (t.includes('쇼핑 콘텐츠 분류기') || body.systemInstruction?.parts?.[0]?.text?.includes('쇼핑 콘텐츠 분류기') || t.includes('각 게시물을 분류하고')) {
        const ids = [...t.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1]));
        return geminiReply({ items: ids.map((id) => ({ id, type: 'product', keywords: ['전기주전자'] })) });
      }
      if (t.includes('[게시물 ') && t.includes('판매·추천하는 상품의 "실제 모습"')) {
        const ids = [...t.matchAll(/\[게시물 (\d+)\]/g)].map((m) => Number(m[1]));
        return geminiReply({ items: ids.map((id) => ({ id, view: 'visible' })) });
      }
      if (t.includes('소개하는 상품을 식별')) {
        const ids = [...t.matchAll(/\[게시물 (\d+)\]/g)].map((m) => Number(m[1]));
        const existing = t.match(/#(\d+) [^\n]*전기주전자/);
        const isKettle = (id) => new RegExp(`\\[게시물 ${id}\\][^\\[]*(주전자|热水壶)`).test(t);
        return geminiReply({ items: ids.map((id) => (!isKettle(id) ? { id, kind: 'not_product', view: 'unclear', match_id: 0, name: '', category: '', brand: '', model: '', feature: '', novelty: 0, novelty_reason: '', commodity: false, search_query: '' } : { id, kind: 'single', view: 'visible', match_id: existing ? Number(existing[1]) : 0, name: '접이식 실리콘 전기주전자', category: '전기주전자', brand: '', model: '', feature: '실리콘이라 납작하게 접혀요', novelty: 85, novelty_reason: '접어서 보관하는 주전자는 드물어요', commodity: false, search_query: '접이식 전기주전자', xhs_keywords: ['折叠电热水壶', '#硅胶烧水壶', 'foldable kettle', '접이식 주전자', '旅行电水壶', '便携烧水壶'] })) });
      }
      if (t.includes('아래 한국 상품마다 keywords')) {
        const ids = [...t.matchAll(/#(\d+) /g)].map((m) => Number(m[1]));
        return geminiReply({ items: ids.map((id) => ({ id, keywords: ['水槽置物架', '沥水篮', '龙头挂篮'] })) });
      }
      if (t.includes('쿠팡 검색 결과에서 고르세요')) return geminiReply(coupangFound ? { match: 1, confidence: 0.9, view: 'visible', reason: '같은 형태' } : { match: 0, confidence: 0.2, view: 'unclear' });
      return geminiReply({ items: [] });
    }],
    [/bestcategories/, () => json(200, { rCode: '0', data: [{ productId: 1, productName: '생수', rank: 1 }] })],
    [/products\/search/, () => json(200, { rCode: '0', data: { productData: [{ productId: 4242, productName: '접이식 실리콘 전기포트 0.6L', productPrice: 23900, productImage: 'https://img/cp.jpg', productUrl: 'https://link.coupang.com/re/x', isRocket: true }] } })],
    [/^https:\/\/img\//, () => bin(IMG, 'image/jpeg')],
  ]);
  return { ...mk, geminiCalls };
}

test('발굴 한 바퀴: 계정 자동 추적 → 새 글 → 상품 식별·묶기(국내+도우인) → 댓글 구매 의도 → 점수 → 쿠팡 동일 상품 → 오늘의 추천', async () => {
  // 이미 모은 국내 상품 글: 반응이 컸던 계정이 추적 목록에 자동으로 들어감
  for (const [i, user, likes] of [[1, 'curator', 900], [2, 'curator', 400], [3, 'small', 30]]) {
    db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, reply_count, repost_count, is_shopping, status, provider, item_type, product_view, platform)
      VALUES (?, ?, ?, '상품 소개 쿠팡', '[]', ?, ?, ?, 5, 1, 1, 'accepted', 'tikhub', 'product', 'no_image', 'threads')`, U, `seed${i}`, user, ago(10), db.now(), likes);
  }
  discovery.saveOwnerSettings(U, { sources: { instagram: false } });
  const mk = cycleMock();
  const r = await discovery.cycle(U, 'manual');
  mk.restore();
  const watch = discovery.listWatch(U);
  assert.deepEqual(watch.map((w) => w.username), ['curator'], '반응이 작은 계정은 추가하지 않음');
  assert.equal(watch[0].follower_count, 20000);
  assert.ok(watch[0].median_eng > 0);
  assert.equal(watch[0].hits, 1);
  assert.equal(r.stats.watch_posts, 3);
  assert.ok(r.errors.every((e) => e.step !== 'watch'), JSON.stringify(r.errors));
  // 국내 글과 도우인 글이 같은 상품 하나로 묶임
  const list = db.all('SELECT * FROM discovery_products WHERE owner_id = ?', U);
  assert.equal(list.length, 1, JSON.stringify(list.map((x) => x.name)));
  const d = list[0];
  const evPlats = db.all('SELECT platform FROM threads_posts WHERE discovery_id = ?', d.id).map((x) => x.platform).sort();
  assert.deepEqual(evPlats, ['douyin', 'threads']);
  // 댓글 3개 중 2개가 구매 문의
  const kr = db.one("SELECT * FROM threads_posts WHERE discovery_id = ? AND platform = 'threads'", d.id);
  assert.deepEqual([kr.comments_checked, kr.intent_count], [3, 2]);
  assert.equal(d.coupang_status, 'found');
  assert.equal(JSON.parse(d.coupang).coupang_product_id, '4242');
  assert.equal(d.recommended_on, discovery.kstDate());
  const scores = JSON.parse(d.scores);
  assert.ok(scores.needs >= 25 && scores.unique >= 40, JSON.stringify(scores));
  assert.ok(JSON.parse(d.reasons).some((x) => /도우인에서 먼저 유행/.test(x)), d.reasons);
  // 화면
  const v = discovery.view(U);
  assert.equal(v.items.length, 1);
  assert.equal(v.today_count, 1);
  assert.ok(v.items[0].evidence.length >= 2);
  // 샤오홍슈 검색어: 식별 때 함께 받은 중국어만 3개 (해시태그 기호·영어·한국어는 뺌), 따로 보충 요청 없음
  assert.deepEqual(v.items[0].xhs_keywords, ['折叠电热水壶', '硅胶烧水壶', '旅行电水壶']);
  assert.equal(mk.geminiCalls.filter((x) => /keywords/.test(x)).length, 0);
  assert.ok(v.overseas.errors.some((e) => /샤오홍슈/.test(e)), '샤오홍슈 실패는 기록하고 계속 진행');
  assert.equal(db.one('SELECT COUNT(*) AS c FROM discovery_runs WHERE owner_id = ?', U).c, 1);
  // 바로 다시 돌면 이미 식별한 글은 다시 묻지 않음 (추적 간격 전이라 새 글 조회도 없음)
  const mk2 = cycleMock();
  await discovery.cycle(U, 'manual');
  mk2.restore();
  assert.equal(mk2.geminiCalls.filter((x) => /식별/.test(x)).length, 0);
  assert.equal(mk2.calls.filter((c) => /fetch_user_posts/.test(c.url)).length, 0);
});

test('샤오홍슈 검색어 보충: 검색어 없는 기존 상품만 한 번에 묶어 채우고, 다시 묻지 않음', async () => {
  const O = 77;
  creds.save(O, 'gemini', { api_key: 'g-key-123456789' });
  const ins = (name, kw) => db.run(`INSERT INTO discovery_products (owner_id, name, name_key, category, feature, xhs_keywords, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, '수세미 거치대', '수도꼭지에 끼우는 물받침 선반', ?, ?, ?)`, O, name, name, kw, db.now(), db.now()).lastInsertRowid;
  const a = ins('수도꼭지 수세미 걸이', null);
  const b = ins('이미 있는 상품', JSON.stringify(['已有']));
  const mk = cycleMock();
  const stats = { gemini: 0, xhs_keywords: 0 };
  assert.equal(await discovery.fillXhsKeywords(O, stats), 1);
  assert.equal(mk.geminiCalls.length, 1);
  assert.deepEqual(JSON.parse(db.one('SELECT xhs_keywords FROM discovery_products WHERE id = ?', a).xhs_keywords), ['水槽置物架', '沥水篮', '龙头挂篮']);
  assert.deepEqual(JSON.parse(db.one('SELECT xhs_keywords FROM discovery_products WHERE id = ?', b).xhs_keywords), ['已有']);
  assert.equal(await discovery.fillXhsKeywords(O, stats), 0);
  assert.equal(mk.geminiCalls.length, 1, '채운 뒤에는 다시 묻지 않음');
  mk.restore();
});

test('발굴 상품으로 만들기: 상품·식별 정보·쿠팡 동일 상품이 미리 채워지고 바로 선택됨 (자동 만들기 없음)', async () => {
  const d = db.one('SELECT * FROM discovery_products WHERE owner_id = ?', U);
  const mk = mockFetch([]); // 외부 호출 없이
  const r = await discovery.start(U, d.id);
  mk.restore();
  assert.equal(r.autopilot, undefined, '자동 만들기는 사이트에서 뺐음');
  const p = db.one('SELECT * FROM products WHERE id = ?', r.product.id);
  const attrs = JSON.parse(p.attributes);
  assert.equal(attrs.extracted_by, 'discovery');
  assert.equal(attrs.autopilot, undefined);
  assert.equal(p.title, '접이식 실리콘 전기주전자');
  const c = db.one('SELECT * FROM coupang_candidates WHERE product_id = ?', p.id);
  assert.deepEqual([c.coupang_product_id, c.verdict, c.image_view], ['4242', 'same', 'visible']);
  assert.equal(p.matched_candidate_id, c.id, '발굴에서 확인한 동일 상품을 골라 둠');
  assert.equal(db.one('SELECT status FROM discovery_products WHERE id = ?', d.id).status, 'picked');
  // 샤오홍슈 검색어도 상품으로 이어받음 (상품 카드 아래에 미디어 찾기까지 계속 보여 주기 위해)
  assert.deepEqual(attrs.xhs_keywords, ['折叠电热水壶', '硅胶烧水壶', '旅行电水壶']);
  assert.equal(attrs.xhs_keywords_by, 'discovery');
  const none = mockFetch([]); // 이미 있으므로 Gemini 호출 없이 그대로
  const got = await require('../server/services/xhskeywords').ensure(U, p.id);
  none.restore();
  assert.deepEqual([got.keywords, got.source, got.generated, got.cost_krw, none.calls.length], [['折叠电热水壶', '硅胶烧水壶', '旅行电水壶'], 'discovery', false, 0, 0]);
});

test('발굴 카드: 사진·제목은 원문 게시물로 연결, 초기화하면 만들던 작업을 지우고 다시 고를 수 있음 (발행한 작업은 남김)', async () => {
  const d = db.one('SELECT * FROM discovery_products WHERE owner_id = ?', U);
  const item = discovery.view(U).items.find((x) => x.id === d.id);
  const src = db.one('SELECT url, media FROM threads_posts WHERE discovery_id = ? AND url = ?', d.id, item.source_url);
  assert.ok(src, `원문 주소: ${item.source_url}`);
  assert.ok(JSON.parse(src.media).some((m) => m.url === d.image_url || m.thumb === d.image_url), '카드 사진을 가져온 글');
  // 만드는 중인 상품 → 초기화
  const pid = d.product_id;
  const r = discovery.reset(U, d.id);
  assert.ok(r.removed && !r.kept);
  assert.equal(r.item.status, 'new');
  assert.equal(r.item.product_id, null);
  const old = db.one('SELECT archived FROM products WHERE id = ?', pid);
  assert.equal(old.archived, 1, '작업 목록에서 지움');
  // 다시 만들면 새 상품 (지운 상품 재사용 안 함)
  const mkS = mockFetch([]); // 외부 호출 없이 (링크 생성 실패는 매칭 화면에서 다시 시도)
  const again = await discovery.start(U, d.id);
  mkS.restore();
  assert.notEqual(again.product.id, pid);
  // 발행 기록이 있으면 작업 목록에 남기고 연결만 풂
  db.run("INSERT INTO publication_jobs (product_id, owner_id, post_text, scheduled_at, dedupe_key, publication_status) VALUES (?, ?, 't', ?, ?, 'published')", again.product.id, U, db.now(), `reset-${again.product.id}`);
  const r2 = discovery.reset(U, d.id);
  assert.ok(r2.kept && !r2.removed);
  assert.equal(db.one('SELECT archived FROM products WHERE id = ?', again.product.id).archived, 0);
  assert.equal(r2.item.status, 'new');
});

test('오늘의 추천: 쿠팡 확인된 상품 중 조건 충족 우선으로 하루 목표 이상 채우고, 관심 없음은 빼고 빈자리를 채움', () => {
  const O = 2;
  db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (2, 'e@x.co', 'b', 'x', 'member')");
  const add = (i, q, score, cp = 'found', stage = 'early') => db.run(`INSERT INTO discovery_products (owner_id, name, name_key, last_seen_at, scored_at, total_score, qualified, stage, coupang_status, coupang)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')`, O, `상품${i}`, `k${i}`, db.now(), db.now(), score, q, stage, cp);
  for (let i = 0; i < 4; i++) add(i, 1, 70 + i);
  for (let i = 4; i < 14; i++) add(i, 0, 40 + i);
  add(20, 1, 99, 'not_found');
  add(21, 1, 98, 'found', 'saturated');
  const cfg = settings.getSection('discovery');
  assert.equal(discovery.refreshToday(O, cfg), 10);
  const today = db.all('SELECT name, qualified FROM discovery_products WHERE owner_id = ? AND recommended_on IS NOT NULL ORDER BY total_score DESC', O);
  assert.equal(today.filter((x) => x.qualified).length, 4, '조건 충족 4개 모두 포함');
  assert.ok(!today.some((x) => ['상품20', '상품21'].includes(x.name)), '쿠팡 미확인·포화 상품 제외');
  const first = db.one('SELECT id FROM discovery_products WHERE owner_id = ? AND recommended_on IS NOT NULL ORDER BY total_score LIMIT 1', O);
  discovery.dismiss(O, first.id);
  assert.equal(db.one("SELECT COUNT(*) AS c FROM discovery_products WHERE owner_id = ? AND recommended_on = ? AND status != 'dismissed'", O, discovery.kstDate()).c, 10);
  assert.equal(discovery.top(O, 5).items.length, 5);
});

test('쿠팡 검색은 시간당 한도 안에서만 (사용자 검색 몫을 남김)', async () => {
  const O = 3;
  db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (3, 'f@x.co', 'c', 'x', 'member')");
  creds.save(O, 'coupang', { access_key: 'ak-1', secret_key: 'sk-1' });
  creds.save(O, 'gemini', { api_key: 'g-key-1' });
  for (let i = 0; i < 3; i++) db.run("INSERT INTO discovery_products (owner_id, name, name_key, last_seen_at, scored_at, total_score, qualified, stage) VALUES (?, ?, ?, ?, ?, 60, 1, 'early')", O, `p${i}`, `p${i}`, db.now(), db.now());
  for (let i = 0; i < 8; i++) db.run("INSERT INTO api_usage (owner_id, provider, endpoint, ok) VALUES (?, 'coupang', 'api-gateway.coupang.com/v2/providers/affiliate_open_api/apis/openapi/products/search', 1)", O);
  const cfg = settings.getSection('discovery');
  assert.equal(discovery.coupangBudget(O, cfg).left, 0);
  const mk = mockFetch([]);
  await discovery.coupangMatch(O, cfg, { coupang: 0, gemini: 0, coupang_found: 0 });
  mk.restore();
  assert.equal(mk.calls.length, 0);
  db.run('DELETE FROM api_usage WHERE owner_id = ?', O);
  assert.equal(discovery.coupangBudget(O, cfg).left, cfg.coupang_per_hour);
});

test('추적 계정: 프로필 주소·@아이디로 추가, 삭제한 계정은 자동으로 다시 넣지 않음', () => {
  assert.deepEqual(discovery.parseHandle('https://www.threads.com/@abc.def'), { platform: 'threads', username: 'abc.def' });
  assert.deepEqual(discovery.parseHandle('https://instagram.com/xyz/'), { platform: 'instagram', username: 'xyz' });
  assert.deepEqual(discovery.parseHandle('@hello'), { platform: null, username: 'hello' });
  assert.throws(() => discovery.addWatch(U, { platform: 'threads', username: '한글 아이디' }), (e) => e.code === 'VALIDATION');
  let w = discovery.addWatch(U, { platform: 'instagram', username: '@pick_shop' });
  assert.ok(w.some((x) => x.username === 'pick_shop' && x.source === 'manual'));
  const cur = w.find((x) => x.username === 'curator');
  w = discovery.removeWatch(U, cur.id);
  assert.ok(!w.some((x) => x.username === 'curator'));
  discovery.seedWatchlist(U, settings.getSection('discovery'), { threads: true, instagram: true });
  assert.ok(!discovery.listWatch(U).some((x) => x.username === 'curator'), '삭제한 계정은 다시 추가 안 됨');
});

test('댓글 확인 대상: 상품당 이미 확인한 글이 2개면 건너뛰고, 다른 사용자의 글은 세지 않음', async () => {
  db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (7, 'c7@x.co', 'c7', 'x', 'member')");
  db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (8, 'c8@x.co', 'c8', 'x', 'member')");
  creds.save(7, 'tikhub', { api_key: 't-key-777777777' });
  const prod = (id, owner) => db.run("INSERT INTO discovery_products (id, owner_id, name, name_key, status, total_score, qualified) VALUES (?, ?, ?, ?, 'new', 60, 0)", id, owner, `p${id}`, `k${id}`);
  prod(9101, 7); prod(9102, 7);
  let n = 0;
  const post = (owner, did, checked) => db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, reply_count, status, provider, platform, discovery_id, comments_checked_at)
    VALUES (?, ?, 'u', 't', '[]', ?, ?, 20, 'accepted', 'tikhub', 'threads', ?, ?)`, owner, `cc${n += 1}`, ago(1), db.now(), did, checked ? db.now() : null);
  post(7, 9101, true); post(7, 9101, true); post(7, 9101, false); // 이미 2개 확인 → 제외
  post(7, 9102, true); post(7, 9102, false); post(7, 9102, false); // 1개 확인 → 대상
  post(8, 9102, true); post(8, 9102, true); // 다른 사용자의 확인 기록은 세지 않음
  const mk = mockFetch([[/fetch_post_comments/, () => json(200, { code: 200, data: { comments: [{ pk: 'r1', caption: { text: '어디서 사요?' }, taken_at: 1, user: { username: 'x' } }, { pk: 'r2', caption: { text: '이거 찾던 분들 여기요' }, taken_at: 2, user: { username: 'U' } }] } })]]);
  const stats = { tikhub: 0, comments: 0 };
  await discovery.checkComments(7, {}, stats);
  mk.restore();
  const done = db.all('SELECT discovery_id, intent_count, comments_checked, author_reply FROM threads_posts WHERE owner_id = 7 AND comments_checked IS NOT NULL');
  assert.deepEqual(done.map((r) => r.discovery_id), [9102, 9102]);
  assert.equal(stats.comments, 2);
  assert.deepEqual(done.map((r) => [r.intent_count, r.comments_checked, r.author_reply]), [[1, 2, '이거 찾던 분들 여기요'], [1, 2, '이거 찾던 분들 여기요']], '글쓴이(대소문자 무관)가 직접 단 댓글은 첫 댓글 흐름 학습용으로 저장 (추가 호출 없음)');
});

test('샤오홍슈 검색어 (2026-12-14): 쿠팡 링크·상품명으로 시작한 상품은 고른 쿠팡 상품명으로 한 번 만들어 저장하고, 같은 상품은 다시 묻지 않음', async () => {
  const xhs = require('../server/services/xhskeywords');
  const products = require('../server/services/products');
  const budget = require('../server/services/budget');
  const O = 79;
  db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (79, 'x79@x.co', 'x79', 'x', 'member')");
  creds.save(O, 'gemini', { api_key: 'g-key-797979797' });
  const krw = settings.getSection('budget').gemini_call_krw || 0;
  const calls = [];
  let reply = { keywords: ['便携折叠水壶', '#硅胶电热水壶', 'foldable kettle', '접이식 포트', '旅行烧水壶', '电水壶 便携'] };
  const mk = mockFetch([[/generateContent/, (u, o) => { calls.push(JSON.parse(o.body).contents[0].parts.map((x) => x.text || '').join(' ')); return geminiReply(reply); }]]);
  const cand = (pid, name) => db.run(`INSERT INTO coupang_candidates (product_id, coupang_product_id, name, price, image, url, is_rocket, score, verdict, evidence, image_view)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, pid, String(5000 + pid + name.length), name, 9900, 'https://img/c.jpg', 'https://link.coupang.com/x', 0, 90, 'same', '[]', 'visible').lastInsertRowid;
  const matched = (title, name) => { const pid = products.createManual(O, title).id; db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cand(pid, name), pid); return pid; };
  const attrsOf = (pid) => JSON.parse(db.one('SELECT attributes FROM products WHERE id = ?', pid).attributes);
  const spent = (pid) => db.one("SELECT COALESCE(SUM(actual_krw),0) AS s, COUNT(*) AS c FROM budget_ledger WHERE product_id = ? AND provider = 'gemini'", pid);

  // 1) 처음: 쿠팡 상품명으로 만들고 정리(한자만·#제거·최대 3개), 비용을 이 스레드에 기록
  const pid = matched('접이식 포트', '접이식 실리콘 전기포트 0.6L');
  const r1 = await xhs.ensure(O, pid);
  assert.deepEqual(r1.keywords, ['便携折叠水壶', '硅胶电热水壶', '旅行烧水壶']);
  assert.deepEqual([r1.source, r1.generated, r1.cost_krw, calls.length], ['ai', true, krw, 1]);
  assert.ok(calls[0].includes('접이식 실리콘 전기포트 0.6L'), '쿠팡 상품명이 지시문에 들어감');
  assert.deepEqual([spent(pid).s, spent(pid).c], [krw, krw > 0 ? 1 : 0], '비용은 이 상품(스레드)에 기록');
  const a1 = attrsOf(pid);
  assert.deepEqual([a1.xhs_keywords, a1.xhs_keywords_by, a1.xhs_keywords_for], [r1.keywords, 'ai', '접이식 실리콘 전기포트 0.6L']);
  assert.ok(a1.xhs_keywords_at);
  assert.equal(products.decorate(products.getOwned(pid, O)).attributes.xhs_keywords.length, 3, '상품 조회(decorate)로 화면에 전달됨');

  // 2) 두 번째부터는 저장된 것을 그대로 (Gemini·비용 없음)
  const r2 = await xhs.ensure(O, pid);
  assert.deepEqual([r2.keywords, r2.source, r2.generated, r2.cost_krw, calls.length, spent(pid).s], [r1.keywords, 'ai', false, 0, 1, krw]);

  // 3) 다시 만들기(force): 새로 묻고 바꿈
  reply = { keywords: ['电热水壶折叠', '硅胶烧水壶'] };
  const r3 = await xhs.ensure(O, pid, { force: true });
  assert.deepEqual([r3.keywords, r3.generated, calls.length, spent(pid).s], [['电热水壶折叠', '硅胶烧水壶'], true, 2, krw * 2]);

  // 4) 쿠팡 상품을 다른 것으로 바꾸면 한 번 더 만듦
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cand(pid, '다른 쿠팡 상품 캠핑 포트'), pid);
  reply = { keywords: ['露营电热水壶'] };
  const r4 = await xhs.ensure(O, pid);
  assert.deepEqual([r4.keywords, r4.generated, calls.length], [['露营电热水壶'], true, 3]);
  assert.ok(calls[2].includes('다른 쿠팡 상품 캠핑 포트'));

  // 5) 한자 검색어가 하나도 안 나오면 '못 찾음'으로 저장하고, 같은 상품은 다시 묻지 않음 (다시 만들기로만)
  reply = { keywords: ['kettle', '포트'] };
  const pid5 = matched('빈 결과', '아무 상품');
  const r5 = await xhs.ensure(O, pid5);
  assert.deepEqual([r5.keywords, r5.reason, r5.generated, calls.length], [[], 'EMPTY', true, 4]);
  const r5b = await xhs.ensure(O, pid5);
  assert.deepEqual([r5b.keywords, r5b.generated, calls.length], [[], false, 4]);

  // 6) 쿠팡 상품을 아직 안 골랐으면 상품명(제목)으로 만듦 (화면은 쿠팡 상품을 고른 뒤에 요청하지만, 서버는 상품명이 있으면 만들 수 있음)
  reply = { keywords: ['收纳架'] };
  const pid6 = products.createManual(O, '아직 매칭 전').id;
  const r6 = await xhs.ensure(O, pid6);
  assert.deepEqual([r6.keywords, r6.generated, calls.length], [['收纳架'], true, 5]);
  assert.ok(calls[4].includes('아직 매칭 전'));

  // 7) 이 스레드 비용 상한에 닿았으면 만들지 않고 알림
  const pid7 = matched('상한 도달', '상한 상품');
  const cap = budget.productSpent(pid7).cap;
  budget.recordSpent({ ownerId: O, productId: pid7, provider: 'fal', modelId: 'x', krw: cap, note: '상한 채우기' });
  const r7 = await xhs.ensure(O, pid7);
  assert.deepEqual([r7.keywords, r7.reason, calls.length], [[], 'BUDGET', 5]);
  assert.equal(attrsOf(pid7).xhs_keywords_at, undefined, '못 만든 경우는 시도한 것으로 표시하지 않음 (한도가 풀리면 다시 만들 수 있음)');

  // 8) Gemini 호출이 실패하면 FAILED 로 알리고 시도 표시·비용 없음
  const pid8 = matched('호출 실패', '실패 상품');
  mk.restore();
  const bad = mockFetch([[/generateContent/, () => json(500, { error: { message: 'boom' } })]]);
  const r8 = await xhs.ensure(O, pid8);
  bad.restore();
  assert.deepEqual([r8.keywords, r8.reason, spent(pid8).c, attrsOf(pid8).xhs_keywords_at], [[], 'FAILED', 0, undefined]);

  // 9) Gemini 키가 없으면 NO_GEMINI (호출·비용 없음)
  db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (80, 'x80@x.co', 'x80', 'x', 'member')");
  const pid9 = products.createManual(80, '키 없음').id;
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cand(pid9, '키 없는 상품'), pid9);
  const none = mockFetch([]);
  const r9 = await xhs.ensure(80, pid9);
  none.restore();
  assert.deepEqual([r9.keywords, r9.reason, none.calls.length, spent(pid9).c], [[], 'NO_GEMINI', 0, 0]);

  // 10) 다른 사용자의 상품은 열 수 없음
  await assert.rejects(() => xhs.ensure(80, pid), (e) => e.code === 'NOT_FOUND');

  // 11) 예전에 발굴에서 만든 상품(상품에 검색어 없음)은 발굴 카드의 검색어를 무료로 이어받음
  const pid11 = matched('옛 발굴 상품', '옛 발굴 쿠팡 상품');
  db.run("INSERT INTO discovery_products (owner_id, name, name_key, product_id, xhs_keywords, first_seen_at, last_seen_at) VALUES (?, '옛 발굴 상품', 'oldk', ?, ?, ?, ?)", O, pid11, db.S(['收纳盒', '桌面收纳']), db.now(), db.now());
  const before = calls.length;
  const r11 = await xhs.ensure(O, pid11);
  assert.deepEqual([r11.keywords, r11.source, r11.generated, r11.cost_krw, calls.length], [['收纳盒', '桌面收纳'], 'discovery', false, 0, before]);
  assert.equal(attrsOf(pid11).xhs_keywords_by, 'discovery');
});
