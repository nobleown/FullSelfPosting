'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, mockFetch, json } = require('./helpers');

setupEnv('unit');
const db = require('../server/db');
db.open();
const sec = require('../server/security');
const { classifyStatus } = require('../server/providers/http');
const http = require('../server/providers/http');
const collector = require('../server/services/collector');
const tikhub = require('../server/providers/tikhub');
const matching = require('../server/services/matching');
const coupang = require('../server/providers/coupang');
const budget = require('../server/services/budget');
const settings = require('../server/settings');
const writer = require('../server/services/writer');
const review = require('../server/services/review');
const ffmpeg = require('../server/services/ffmpeg');
const analysis = require('../server/services/analysis');

test('비밀번호 정책: 12자 이상 + 대/소문자/숫자/특수문자', () => {
  assert.equal(sec.checkPasswordPolicy('Abcdefgh12!@'), true);
  assert.equal(sec.checkPasswordPolicy('abcdefgh12!@'), false);
  assert.equal(sec.checkPasswordPolicy('ABCDEFGH12!@'), false);
  assert.equal(sec.checkPasswordPolicy('Abcdefghij!@'), false);
  assert.equal(sec.checkPasswordPolicy('Abcdefgh1234'), false);
  assert.equal(sec.checkPasswordPolicy('Abc12!@'), false);
  const h = sec.hashPassword('Abcdefgh12!@');
  assert.ok(sec.verifyPassword('Abcdefgh12!@', h));
  assert.ok(!sec.verifyPassword('Abcdefgh12!#', h));
});

test('비밀값 암호화 왕복 + 마스킹 + 미디어 서명 토큰', () => {
  const enc = sec.encrypt('secret-key-123456');
  assert.notEqual(enc, 'secret-key-123456');
  assert.equal(sec.decrypt(enc), 'secret-key-123456');
  assert.equal(sec.mask('abcd1234efgh5678'), 'abcd••••5678');
  const t = sec.signMediaToken(42, 60);
  assert.equal(sec.verifyMediaToken(t), 42);
  assert.equal(sec.verifyMediaToken(t.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))), null);
  assert.equal(sec.verifyMediaToken(sec.signMediaToken(42, -10)), null);
});

test('HTTP 오류 분류: 401/402/400 을 각각 다른 코드로', async () => {
  assert.equal(classifyStatus(401), 'PROVIDER_AUTH_FAILED');
  assert.equal(classifyStatus(402), 'PROVIDER_PAYMENT_REQUIRED');
  assert.equal(classifyStatus(400), 'PROVIDER_BAD_REQUEST');
  assert.equal(classifyStatus(404), 'PROVIDER_ENDPOINT_NOT_FOUND');
  assert.equal(classifyStatus(429), 'PROVIDER_RATE_LIMITED');
  assert.equal(classifyStatus(503), 'PROVIDER_UNAVAILABLE');
  // HTTP 200 + 본문 code 402 (TikHub 방식)
  const m = mockFetch([[/x\.test/, () => json(200, { code: 402, message: 'Insufficient balance' })]]);
  await assert.rejects(http.request('tikhub', 'https://x.test/a'), (e) => e.code === 'PROVIDER_PAYMENT_REQUIRED' && /Insufficient/.test(e.detail));
  m.restore();
  const m2 = mockFetch([[/x\.test/, () => { throw new TypeError('fetch failed'); }]]);
  await assert.rejects(http.request('tikhub', 'https://x.test/a'), (e) => e.code === 'PROVIDER_NETWORK');
  m2.restore();
});

test('Threads URL 정규화 (threads.net / threads.com, 쿼리 제거)', () => {
  assert.deepEqual(collector.parseThreadsUrl('https://www.threads.net/@shop.mom/post/DAbC_12-x?igshid=1'),
    { username: 'shop.mom', code: 'DAbC_12-x', canonical: 'https://www.threads.com/@shop.mom/post/DAbC_12-x' });
  assert.equal(collector.parseThreadsUrl('https://threads.com/@a/post/XYZ').code, 'XYZ');
  assert.equal(collector.parseThreadsUrl('https://instagram.com/p/xx'), null);
});

test('수집 필터: 7일 경계·다이소 제외·지표 누락을 0으로 위장하지 않음', () => {
  const cfg = { ...settings.getSection('collection'), min_likes: 100, min_replies: 10, min_reposts: 0, days: 7 };
  const now = Date.parse('2026-11-27T00:00:00Z');
  const base = { text: '쿠팡 추천템 링크는 댓글에', like_count: 500, reply_count: 40, repost_count: 3 };
  assert.equal(collector.evaluatePost({ ...base, posted_at: new Date(now - 7 * 86400000 + 1000).toISOString() }, cfg, now).status, 'accepted');
  const old = collector.evaluatePost({ ...base, posted_at: new Date(now - 7 * 86400000 - 1000).toISOString() }, cfg, now);
  assert.equal(old.status, 'rejected');
  assert.equal(old.reasons[0].code, 'OLDER_THAN_WINDOW');
  const daiso = collector.evaluatePost({ ...base, text: '다이소 꿀템 추천', posted_at: new Date(now).toISOString() }, cfg, now);
  assert.ok(daiso.reasons.some((r) => r.code === 'EXCLUDED_TERM'));
  const missing = collector.evaluatePost({ ...base, like_count: null, posted_at: new Date(now).toISOString() }, cfg, now);
  assert.ok(missing.reasons.some((r) => r.code === 'METRICS_MISSING'));
  assert.ok(!missing.reasons.some((r) => r.code === 'LOW_LIKES'));
  const low = collector.evaluatePost({ ...base, like_count: 99, posted_at: new Date(now).toISOString() }, cfg, now);
  assert.equal(low.reasons[0].code, 'LOW_LIKES');
  const notShop = collector.evaluatePost({ ...base, text: '오늘 날씨 좋다', posted_at: new Date(now).toISOString() }, cfg, now);
  assert.ok(notShop.reasons.some((r) => r.code === 'NOT_SHOPPING'));
});

test('TikHub 응답 정규화: 중첩된 Threads 게시물 객체 탐색', () => {
  const body = { code: 200, data: { data: { searchResults: { edges: [{ node: { thread: { thread_items: [{ post: {
    pk: '3500000000000000001', code: 'DAbCdE', taken_at: 1764100000, like_count: 1234,
    caption: { text: '살림템 추천 쿠팡 링크' }, user: { username: 'home.pick' },
    text_post_app_info: { direct_reply_count: 56, repost_count: 7, quote_count: 1 },
    carousel_media: [{ image_versions2: { candidates: [{ url: 'https://cdn/x1.jpg' }] } }, { video_versions: [{ url: 'https://cdn/v.mp4' }], image_versions2: { candidates: [{ url: 'https://cdn/t.jpg' }] } }],
  } }] } } }] } } } };
  const [p] = tikhub.findThreadsPosts(body);
  assert.equal(p.remote_id, '3500000000000000001');
  assert.equal(p.url, 'https://www.threads.com/@home.pick/post/DAbCdE');
  assert.equal(p.like_count, 1234);
  assert.equal(p.reply_count, 56);
  assert.equal(p.repost_count, 7);
  assert.equal(p.posted_at, new Date(1764100000 * 1000).toISOString());
  assert.equal(p.media.length, 2);
  assert.equal(p.media[1].type, 'video');
  const noMetric = tikhub.normalizeThreadsPost({ pk: '1', code: 'A', taken_at: 1, caption: { text: 'x' } });
  assert.equal(noMetric.like_count, null);
});

test('쿠팡 매칭: 동일/유사(다른 규격)/추가확인 판정', () => {
  const attrs = { brand: '스마트홈', model: 'SR-200', spec: '20cm 4단', color: '화이트', product_name: '냉장고 틈새 수납선반' };
  const same = matching.scoreCandidate(attrs, { name: '스마트홈 SR-200 냉장고 틈새 수납선반 20cm 4단 화이트' });
  assert.equal(same.verdict, 'same');
  const diffSpec = matching.scoreCandidate(attrs, { name: '스마트홈 SR-200 냉장고 틈새 수납선반 15cm 4단 화이트' });
  assert.equal(diffSpec.verdict, 'different');
  assert.ok(diffSpec.evidence.some((e) => e.field === '규격' && e.result === 'mismatch'));
  const otherBrand = matching.scoreCandidate(attrs, { name: '홈플러스 냉장고 틈새 수납선반 20cm 4단 화이트' });
  assert.equal(otherBrand.verdict, 'different');
  const noModel = matching.scoreCandidate({ product_name: '냉장고 틈새 수납선반' }, { name: '냉장고 틈새 수납선반 20cm' });
  assert.equal(noModel.verdict, 'review');
  const wrongColor = matching.scoreCandidate(attrs, { name: '스마트홈 SR-200 냉장고 틈새 수납선반 20cm 4단 블랙' });
  assert.equal(wrongColor.verdict, 'different');
});

test('쿠팡 HMAC 서명 헤더 형식 + 파트너스 링크 검증', () => {
  const h = coupang.authorization('GET', '/v2/x', 'keyword=a', 'AK', 'SK', new Date(Date.UTC(2026, 10, 27, 1, 2, 3)));
  assert.match(h, /^CEA algorithm=HmacSHA256, access-key=AK, signed-date=261127T010203Z, signature=[0-9a-f]{64}$/);
  assert.ok(matching.verifyAffiliate({ shortenUrl: 'https://link.coupang.com/a/abc', landingUrl: 'https://www.coupang.com/vp/products/123?lptag=AF' }, '123').ok);
  assert.ok(!matching.verifyAffiliate({ shortenUrl: 'https://link.coupang.com/a/abc', landingUrl: 'https://www.coupang.com/vp/products/999' }, '123').ok);
  assert.ok(!matching.verifyAffiliate({ shortenUrl: 'https://evil.com/a', landingUrl: 'https://www.coupang.com/vp/products/123' }, '123').ok);
});

test('예산: 상한 100원이면 720p 차단·480p 허용, 기본 150원이면 AI 이미지1+720p 허용 (정수 계산)', () => {
  settings.saveSection('budget', { video_cap_krw: 100 });
  const m = settings.getSection('models');
  const v720 = m.video['fal-ai/longcat-video/distilled/image-to-video/720p'];
  const v480 = m.video['fal-ai/longcat-video/distilled/image-to-video/480p'];
  const o720 = budget.pickVideoOption(v720, 5);
  assert.equal(o720.usd_micros, 54000); // 162프레임/30fps = 5.4초 × $0.01
  const e720 = budget.estimate({ aiVideos: [{ model_id: 'fal-ai/longcat-video/distilled/image-to-video/720p', option: o720 }], geminiCalls: 2, needsFfmpeg: true });
  assert.equal(e720.items[0].krw, 81);
  assert.equal(e720.within_cap, false);
  const e480 = budget.estimate({ aiVideos: [{ model_id: 'fal-ai/longcat-video/distilled/image-to-video/480p', option: budget.pickVideoOption(v480, 5) }], geminiCalls: 2, needsFfmpeg: true });
  assert.ok(e480.within_cap, `480p total ${e480.total_krw}`);
  assert.ok(e480.pricing_unverified.length > 0, '가격 미확인 표시');
  // 사전 사용 비용 포함
  const e480b = budget.estimate({ aiVideos: [{ model_id: 'fal-ai/longcat-video/distilled/image-to-video/480p', option: budget.pickVideoOption(v480, 5) }], geminiCalls: 2, needsFfmpeg: true, alreadySpentKrw: 60 });
  assert.equal(e480b.within_cap, false);
  settings.saveSection('budget', { video_cap_krw: 150 });
  const both = budget.estimate({ aiImages: [{ model_id: 'fal-ai/gpt-image-1.5/edit' }], aiVideos: [{ model_id: 'fal-ai/longcat-video/distilled/image-to-video/720p', option: o720 }], geminiCalls: 3, needsFfmpeg: true, alreadySpentKrw: 2 });
  assert.equal(both.cap_krw, 150);
  assert.ok(both.within_cap, `image+720p total ${both.total_krw}`);
});

test('예산 예약: 상한 초과 거부 + 정산 멱등', () => {
  db.run("INSERT INTO users (id, email, password_hash) VALUES (900, 'b@x.co', 'x')");
  db.run("INSERT INTO products (id, owner_id, title) VALUES (900, 900, 'p')");
  db.run("INSERT INTO generation_jobs (id, owner_id, product_id, generation_options, idempotency_key, budget_cap_krw) VALUES (900, 900, 900, '{}', 'k900', 100)");
  const item = { label: 't', provider: 'fal', model_id: 'm', billing_unit: 'second', quantity: 5, usd_micros: 30000, krw_milli: 45000, taxable: true };
  const r1 = budget.reserve({ ownerId: 900, jobId: 900, item, capKrw: 100 });
  assert.ok(r1 > 0);
  assert.throws(() => budget.reserve({ ownerId: 900, jobId: 900, item, capKrw: 100 }), (e) => e.code === 'BUDGET_EXCEEDED');
  assert.equal(budget.settle(r1, { actualKrw: 40 }), 40);
  assert.equal(budget.settle(r1, { actualKrw: 40 }), null); // 중복 정산 없음
  assert.equal(budget.jobTotals(900).spent, 40);
  assert.equal(budget.jobTotals(900).reserved, 0);
});

test('제작비 상한은 기본 500원, 운영자도 1000원 초과 설정 불가', () => {
  assert.equal(settings.MAX_CAP_KRW, 1000);
  assert.equal(settings.DEFAULTS.budget.video_cap_krw, 500);
  const same = settings.saveSection('budget', { video_cap_krw: 500 });
  assert.equal(same.video_cap_krw, 500);
  const saved = settings.saveSection('budget', { video_cap_krw: 5000 });
  assert.equal(saved.video_cap_krw, 1000);
  settings.saveSection('budget', { video_cap_krw: 500 });
});

test('게시글 검증: 광고 고지 필수(기본: 첫 댓글) · 실사용 후기 표현 차단 · 500자', () => {
  const disc = settings.getSection('publishing').disclosure_text;
  assert.equal(settings.getSection('publishing').body_disclosure, 'none', '기본: 본문에 공정위 문구 없음');
  let v = writer.validateDraft({ post_text: '좋은 상품 소개', comment_text: '링크만' });
  assert.ok(v.issues.some((i) => i.code === 'DISCLOSURE_MISSING'), '댓글에도 고지가 없으면 차단');
  v = writer.validateDraft({ post_text: '내돈내산 써보니 최고', comment_text: `[광고] ${disc}` });
  assert.ok(v.issues.some((i) => i.code === 'FAKE_REVIEW_RISK'));
  v = writer.validateDraft({ post_text: '내돈내산 써보니 최고', comment_text: `[광고] ${disc}`, actually_used: true });
  assert.ok(v.ok, JSON.stringify(v));
  v = writer.validateDraft({ post_text: '가'.repeat(501), comment_text: `[광고] ${disc}` });
  assert.ok(v.issues.some((i) => i.code === 'POST_TEXT_INVALID'));
  const a = writer.assemble({ post: '정리 끝판왕 선반', comment: `[광고] ${disc}\n구매는 아래 링크`, link: 'https://link.coupang.com/a/x', hasAi: true });
  assert.ok(!a.post_text.includes(disc), '본문에 공정위 문구 없음');
  assert.ok(!a.post_text.includes('AI로 연출한 이미지'), '기본: 본문에 AI 표시 문구 없음');
  assert.equal(a.post_text, '정리 끝판왕 선반');
  const lab = { ...settings.getSection('publishing'), ai_label: 'body' };
  assert.ok(writer.assemble({ post: '선반', comment: 'x', link: 'https://link.coupang.com/a/x', hasAi: true, pub: lab }).post_text.includes('AI로 연출한 이미지'), '운영자가 켜면 표시');
  assert.ok(a.comment_text.includes('https://link.coupang.com/a/x'));
  assert.ok(writer.validateDraft({ ...a, link_url: 'https://link.coupang.com/a/x', hasAiMedia: true }).ok);
  // 운영자가 본문 표시를 켜면 기존 방식
  const full = { ...settings.getSection('publishing'), body_disclosure: 'full' };
  assert.ok(writer.assemble({ post: '선반', comment: 'x', link: 'https://link.coupang.com/a/x', pub: full }).post_text.includes(disc));
  const short = { ...settings.getSection('publishing'), body_disclosure: 'short' };
  assert.ok(writer.assemble({ post: '선반', comment: 'x', link: 'https://link.coupang.com/a/x', pub: short }).post_text.endsWith('#광고'));
});

test('품질 점수: 배점·손 미등장 비례배분·즉시 탈락', () => {
  const all = { identity: 100, realism: 100, consistency: 100, interaction: 100, camera: 100, clarity: 100, hands_present: true };
  assert.equal(review.computeScore(all), 100);
  assert.equal(review.computeScore({ ...all, interaction: 0, hands_present: false }), 100);
  assert.equal(review.computeScore({ ...all, identity: 0 }), 65);
  assert.equal(review.classify(95, true, 85), 'FAIL');
  assert.equal(review.classify(86, false, 85), 'PASS');
  assert.equal(review.classify(75, false, 85), 'REVIEW');
  assert.equal(review.classify(60, false, 85), 'FAIL');
});

test('프레이밍: 가로형 소스는 단순 중앙 크롭 대신 상품 위치 기반/안전 패딩', () => {
  assert.equal(ffmpeg.decideFraming(1280, 720, 720, 960, null).mode, 'pad');
  assert.equal(ffmpeg.decideFraming(1280, 720, 720, 960, { x1: 0.0, x2: 0.9, y1: 0, y2: 1 }).mode, 'pad');
  const c = ffmpeg.decideFraming(1280, 720, 720, 960, { x1: 0.6, x2: 0.8, y1: 0.2, y2: 0.9 });
  assert.equal(c.mode, 'crop');
  assert.ok(c.x > 0.5);
  assert.equal(ffmpeg.decideFraming(720, 960, 720, 960, null).mode, 'scale');
});

test('Gemini 분석 스키마 검증: 필수 누락 시 실행 불가', () => {
  const errs = analysis.validate(analysis.ANALYSIS_SCHEMA, { product_name: 'x' });
  assert.ok(errs.length > 10);
  assert.ok(errs.some((e) => e.includes('generation_risk_level')));
  const bad = analysis.validate(analysis.ANALYSIS_SCHEMA.properties.generation_risk_level, 'extreme');
  assert.equal(bad.length, 1);
});

test('Threads 토큰 사전 진단: 이메일 ID·Facebook 토큰·짧은 토큰 거부, 정상 토큰 허용', () => {
  const creds = require('../server/credentials');
  const ok = 'THAA' + 'x'.repeat(60);
  assert.throws(() => creds.validateThreadsSecret({ access_token: ok, user_id: 'nobleown@naver.com' }), (e) => e.code === 'VALIDATION' && /숫자/.test(e.message));
  assert.throws(() => creds.validateThreadsSecret({ access_token: 'EAAB' + 'x'.repeat(60) }), (e) => /Facebook/.test(e.message));
  assert.throws(() => creds.validateThreadsSecret({ access_token: 'abc123' }), (e) => /짧습니다/.test(e.message));
  assert.throws(() => creds.validateThreadsSecret({ access_token: `${ok} ` + 'y' }), (e) => /공백/.test(e.message));
  assert.doesNotThrow(() => creds.validateThreadsSecret({ access_token: ok }));
  assert.doesNotThrow(() => creds.validateThreadsSecret({ access_token: ok, user_id: '1234567890' }));
});

test('Meta OAuth 오류(400 + code 190)는 인증 실패로 분류', async () => {
  const m = mockFetch([[/graph\.threads\.net/, () => json(400, { error: { message: 'Invalid OAuth access token - Cannot parse access token', type: 'OAuthException', code: 190 } })]]);
  await assert.rejects(http.request('threads', 'https://graph.threads.net/v1.0/me'), (e) => e.code === 'PROVIDER_AUTH_FAILED');
  m.restore();
});

test('댓글 양식: 공정위 문구·링크·상품명 치환', () => {
  const writer2 = require('../server/services/writer');
  const disc = settings.getSection('publishing').disclosure_text;
  const p = { title: '테스트 상품', matched_candidate_id: null, affiliate: JSON.stringify({ shorten_url: 'https://link.coupang.com/a/X' }) };
  for (let i = 1; i <= writer2.COMMENT_TEMPLATES.length; i++) {
    const c = writer2.buildComment(p, i);
    assert.ok(c.includes(disc) && c.includes('https://link.coupang.com/a/X'), `양식 ${i}`);
    assert.ok(!/\{\w+\}/.test(c));
  }
  // 기본 양식(1번): [광고] → 댓글 후킹 한 줄 → 빈 줄 → 링크 1줄 → 빈 줄 → 공정위 문구 (사진은 게시할 때 댓글 아래에 붙음)
  // 강조 느낌표는 "!!"까지 그대로 두고, 그보다 길면 "!!"로 줄인다. 상황 목록(uses)은 이 양식에 넣지 않음
  const c1 = writer2.buildComment(p, 1, { hook: '📌 방충망 구석에 낀 묵은 때 밀어내는 솔이야!!!', uses: ['- 베란다 방충망에 먼지 쌓였을 때', '창문 열기 전에 한 번 싹 밀고 싶을 때', '세 번째는 버림'] });
  assert.equal(c1, `[광고]\n방충망 구석에 낀 묵은 때 밀어내는 솔이야!!\n\nhttps://link.coupang.com/a/X\n\n${disc}`);
  // AI 문장이 없으면 상품명으로 소개
  const c2 = writer2.buildComment(p, 1);
  assert.ok(c2.startsWith('[광고]\n테스트 상품\n\n') && !c2.includes('이럴 때 좋아'));
  // 공정위 문구가 [광고]로 시작하게 설정돼 있어도 [광고]는 맨 위에 한 번만
  const pub0 = settings.getSection('publishing');
  settings.saveSection('publishing', { ...pub0, disclosure_text: `[광고] ${disc}` });
  try {
    const c3 = writer2.buildComment(p, 1);
    assert.equal(c3.match(/\[광고\]/g).length, 1, c3);
    assert.ok(c3.endsWith(`\n\n${disc}`));
  } finally { settings.saveSection('publishing', pub0); }
});

test('심사 점수: 항목별 상한으로 자르고 합계는 서버가, 없는 번호·숫자 아닌 값은 무시', () => {
  const w = require('../server/services/writer');
  assert.equal(w.COMMENT_FORMAT_IDS.length, 8, '첫 댓글 좋은 예 8가지 (기준으로만)');
  assert.deepEqual(w.RUBRIC, { hook: 20, natural: 35, relevance: 15, click: 15, fresh: 10, trend: 5 }, '자연스러움 비중 ↑ (2026-12-11)');
  assert.equal(Object.values(w.RUBRIC).reduce((a, b) => a + b, 0), 100);
  assert.equal(w.PASS_SCORE, 90);
  const list = [{ text: 'a' }, { text: 'b' }, { text: 'c' }];
  const out = w.applyScores(list, [{ n: 1, hook: 99, natural: 25, relevance: 15, click: 15, fresh: 10, trend: 5, fail: '', note: ' 좋음 ' }, { n: 2, hook: 'x', natural: -5, relevance: 10, click: 10, fresh: 5, trend: 2, fail: '가격 단정', note: '' }, { n: 9, hook: 30 }]);
  assert.equal(out[0].score, 90, '후킹은 상한 20으로 자름');
  assert.equal(out[0].note, '좋음');
  assert.deepEqual([out[1].score, out[1].fail], [27, '가격 단정']);
  assert.equal(out[2], list[2], '점수 없는 후보는 그대로');
});

test('상품 정보 수집: 검색 응답 텍스트에서 JSON 추출·정규화', () => {
  const pi = require('../server/services/productinfo');
  const j = pi.extractJson('검색 결과입니다.\n```json\n{"summary":"슬림 4단 선반","features":["바퀴 이동"," "],"benefits":["틈새 활용"],"specs":[{"name":"폭","value":"20cm"},{"name":"x"}],"target_users":[],"cautions":[],"confidence":1.7}\n```');
  const nrm = pi.normalize(j);
  assert.deepEqual(nrm.features, ['바퀴 이동']);
  assert.equal(nrm.specs.length, 1);
  assert.equal(nrm.confidence, 1);
  assert.equal(pi.extractJson('JSON 없음'), null);
});

test('AI 이미지 다양화: 같은 글의 두 장은 구도·빛·느낌이 다르고, 최근에 쓴 연출은 뒤로 미룸', () => {
  const variety = require('../server/services/variety');
  const analysis = require('../server/services/analysis');
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (901, 'var@x.co', 'v', 'x', 'member')");
  const pid = Number(db.run("INSERT INTO products (owner_id, title) VALUES (901, '다양화')").lastInsertRowid);
  const hook = variety.pick(901, 'hook');
  const usage = variety.pick(901, 'usage', [hook]);
  assert.notEqual(hook.light, usage.light, '같은 글 안에서 빛이 겹치지 않음');
  assert.notEqual(hook.look, usage.look, '같은 글 안에서 사진 느낌이 겹치지 않음');
  assert.ok(hook.angle && hook.surface && usage.framing && usage.interior && usage.moment);
  // 최근 이미지 기록: 다음 글은 방금 쓴 값을 피한다
  const job = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, plan, job_status, idempotency_key, budget_cap_krw) VALUES (901, ?, '{}', '{}', 'done', 'var-test-1', 250)", pid).lastInsertRowid);
  for (const [i, v] of [hook, usage].entries()) db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, model_id, duration, extra) VALUES (?, ?, 'ai_image', 'm', 0, ?)", job, i + 1, JSON.stringify({ variety: v }));
  const next = variety.pick(901, 'hook');
  for (const dim of ['angle', 'light', 'look', 'surface']) assert.notEqual(next[dim], hook[dim], `다음 후킹 이미지는 ${dim} 다르게`);
  assert.notEqual(next.light, usage.light);
  // 프롬프트에 연출 문구 포함, 상품 보존 조건 유지
  const pr = analysis.buildImagePrompt({ product_name: '선반' }, null, null, 'usage', usage);
  assert.ok(pr.includes('VARIATION') && pr.includes('Moment:') && pr.includes('Background style:'));
  assert.ok(!analysis.buildImagePrompt({ product_name: '선반' }, null, null, 'plain', usage).includes('VARIATION ('), '안전 재시도는 기본 지시만');
  assert.ok(variety.summary(usage).split(' · ').length === 5);
});

// 2026-12-10: 써 보지 않은 글의 "산 거·사고 나서·몇 주째"도 경험 조작으로, 리뷰를 넣은 글은 "후기 보니까 ~래" 줄만 출처 있는 말로 허용
test('글 검사: 산 것·쓴 기간 표현은 경험 조작, 리뷰를 출처로 말한 줄은 허용', () => {
  const ctx = { shape: { minLines: 2, maxLines: 6, max: 100 }, tone: '다정한 존댓말', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [], forced: null };
  const codes = (t, c = ctx) => writer.screenCandidate(t, c).fatal.map((i) => i.code);
  const allCodes = (t, c = ctx) => writer.screenCandidate(t, c).issues.map((i) => i.code); // 2026-12-17: 전언·말투는 탈락이 아니라 경고(순위 감점)
  assert.deepEqual(writer.findFakeReview('설거지 끝났는데 조용해요\n벌써 3주째인데 안 질려요\n이거 산 거 잘한 일'), ['3주째', '산 거']);
  assert.deepEqual(writer.findFakeReview('사고 나서 애가 조용해졌어요'), ['사고 나서']);
  assert.deepEqual(writer.findFakeReview('장난감 몇 주째 고민만 하다가\n등산 거리 재 보니'), [], '불편을 말하는 기간·다른 낱말은 괜찮음');
  const rv = '애 혼자 30분만 놀아 줬으면 싶은 날 있잖아요\n\n후기 보니까 설거지 끝날 때까지 조용하더래요\n몇 주째 안 질린대요';
  assert.ok(allCodes(rv).includes('AI_HEARSAY') && codes(rv).includes('FAKE_REVIEW_RISK'), '리뷰 없이 쓰면 전언은 경고·기간 조작은 탈락');
  assert.deepEqual(codes(rv, { ...ctx, reviews: true }), [], '리뷰를 넣은 글: 후기를 출처로 전한 줄은 허용');
  assert.ok(codes('후기 보니까 다들 좋대요\n\n이거 산 거 올해 제일 잘한 일', { ...ctx, reviews: true }).includes('FAKE_REVIEW_RISK'), '출처 없는 줄의 내 경험은 여전히 금지');
  assert.ok(allCodes('정리가 금방 된대요\n\n벽에 붙이는 선반이라 편해요', { ...ctx, reviews: true }).includes('AI_HEARSAY'), '출처 없는 전언은 리뷰 모드에서도 경고로 잡음');
  assert.deepEqual(codes('설거지 끝났는데 조용해요\n\n벌써 3주째인데 안 질려요', { ...ctx, actuallyUsed: true }), [], '실제로 써 봤으면 허용');
  const v = writer.validateDraft({ post_text: rv, comment_text: '', actually_used: false, link_url: '', reviews: true });
  assert.ok(!v.issues.some((i) => i.code === 'FAKE_REVIEW_RISK') && !v.warnings.some((i) => i.code === 'AI_HEARSAY'), JSON.stringify(v));
  assert.ok(writer.validateDraft({ post_text: rv, comment_text: '', actually_used: false, link_url: '' }).issues.some((i) => i.code === 'FAKE_REVIEW_RISK'), '리뷰 없으면 검사에서 걸림');
});

test('Claude 프롬프트 캐싱·모델별 비용: system은 캐시 블록으로 보내고, 캐시 토큰·Haiku 단가를 비용에 반영', () => {
  const claude = require('../server/providers/claude');
  assert.deepEqual(claude.systemBlocks('시스템 프롬프트'), [{ type: 'text', text: '시스템 프롬프트', cache_control: { type: 'ephemeral' } }], 'system 프롬프트 캐싱 블록');
  assert.equal(claude.systemBlocks(''), undefined, '빈 system 은 보내지 않음');
  const per = (model, usage) => claude.costKrw(model, usage);
  assert.equal(per('claude-sonnet-5-5', { input_tokens: 1000000, output_tokens: 0 }), 3000, 'Sonnet 100만 입력 = $2 × 1500');
  assert.equal(per('claude-haiku-5-5', { input_tokens: 1000000, output_tokens: 0 }), 150, 'Haiku 는 Sonnet의 1/20 단가');
  assert.equal(per('claude-sonnet-5-5', { input_tokens: 0, cache_read_input_tokens: 1000000, output_tokens: 0 }), 300, '캐시 읽기는 입력의 0.1배');
  assert.equal(per('claude-sonnet-5-5', { input_tokens: 0, cache_creation_input_tokens: 1000000, output_tokens: 0 }), 3750, '캐시 생성은 입력의 1.25배');
});
