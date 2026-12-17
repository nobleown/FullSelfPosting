'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setupEnv, makeImage, makeVideo, mockFetch, json, bin, geminiReply } = require('./helpers');

const dir = setupEnv('pipeline');
process.env.PUBLIC_BASE_URL = 'https://autopilot.example.com';
const db = require('../server/db');
db.open();
require('../server/services/templates').seed();
const creds = require('../server/credentials');
const settings = require('../server/settings');
const collector = require('../server/services/collector');
const products = require('../server/services/products');
const matching = require('../server/services/matching');
const assets = require('../server/services/assets');
const analysis = require('../server/services/analysis');
const production = require('../server/services/production');
const publisher = require('../server/services/publisher');
const writer = require('../server/services/writer');
const ffmpeg = require('../server/services/ffmpeg');

const OWNER = 1;
// 2026-12-16 TOP 3 문체 예시는 1→2→3 순서(0-based i%3: 0 수다 반말, 1 친근한 해요체, 2 감탄·반문 반말) — 말투 검사도 그 문체로
const styleTone = (i) => (i % 3 === 1 ? '다정한 존댓말' : '스레드 썰체');
// 기존 수집 테스트는 Threads만 대상 (인스타그램 수집은 별도 테스트)
collector.saveFilter(OWNER, { days: 90, sources: ['threads'], likes: { on: true, min: 10 }, replies: { on: false, min: 5 }, reposts: { on: false, min: 5 } });
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
for (const [p, s] of [['gemini', { api_key: 'g-key-123456789' }], ['tikhub', { api_key: 't-key-123456789' }], ['coupang', { access_key: 'ak-123456789', secret_key: 'sk-123456789' }], ['fal', { api_key: 'f-key-123456789' }], ['threads', { access_token: 'THAAtesttoken0123456789abcdefghijklmnopqrstuvwxyz', user_id: '777' }]]) creds.save(OWNER, p, s);

// 기존 시나리오는 "아주 싼 가성비 이미지 모델"(GPT Image 1.5, 장당 약 19원) 기준으로 짜여 있다.
// 실제 서비스에서는 이 모델이 fal 에서 없어져 사용 중지(settings.RETIRED_MODELS)지만, 예산 맞춤 로직 검증을 위해 테스트에서만 살려 둔다.
// 사용 중지 동작 자체는 별도 테스트("공급자에서 없어진 모델")에서 확인한다.
const RETIRED_SAVED = { ...settings.RETIRED_MODELS };
for (const k of Object.keys(settings.RETIRED_MODELS)) delete settings.RETIRED_MODELS[k];
// 가격 확인 (운영자 확인 절차를 테스트에서 수행)
const m = settings.getSection('models');
const patch = { video: {}, image: {} };
for (const id of Object.keys(m.video)) patch.video[id] = { pricing_verified: true };
for (const id of Object.keys(m.image)) patch.image[id] = { pricing_verified: true };
settings.saveSection('models', { ...patch, default_image_model: 'fal-ai/gpt-image-1.5/edit' }); // 기존 시나리오는 저가 모델 기준
settings.saveSection('budget', { gemini_cost_verified: true, video_cap_krw: 100, thread_cap_krw: 250 }); // 기존 100원 시나리오 검증 (기본값은 별도 테스트). 예전 시나리오는 스레드 250원 한도 기준이라 명시적으로 낮춰 둔다
settings.saveSection('production', { operator_review_required: false, feature_ai_video: true, default_image_count: 2, effect_image_model: 'fal-ai/gpt-image-1.5/edit' }); // 영상 코드 회귀 테스트용 (서비스 기본값은 영상 끔), 기존 시나리오는 이미지 2장

const NOW = Math.floor(Date.now() / 1000);
const aiVideoFile = makeVideo(dir, 'ai.mp4', { size: '480x640', seconds: 5.4, fps: 30 });
const aiImageFile = makeImage(dir, 'ai.jpg', 'blue', '768x1024');

const ANALYSIS = {
  product_name: '냉장고 틈새 수납선반', category: '수납용품', product_identity: '화이트 4단 슬림 바퀴형 선반',
  verified_features: ['4단 구조', '하단 바퀴'], unverified_features: ['하중 20kg'], product_color: '화이트', product_material: 'PP',
  components: ['선반 본체'], usage_environment: '냉장고 옆 틈새', visual_selling_points: ['슬림한 폭'], generation_risk_level: 'medium',
  recommended_templates: ['installation', 'hand_showcase', 'final_result'], allowed_ai_actions: ['완료 상태 보여주기'], prohibited_ai_actions: ['설치 과정 생성'],
  reference_image_ids: [], real_video_required: true,
  recommended_scene_plan: [{ purpose: '외관', template_id: 'hand_showcase', action: '보여주기', camera: 'fixed', duration: 5, source: 'ai_video' }],
  recommended_duration: 10, recommended_video_model: 'longcat', estimated_cost: 70, confidence_score: 0.82,
};
const PASS_REVIEW = { identity: 95, realism: 92, consistency: 93, interaction: 90, camera: 90, clarity: 85, hands_present: true, critical_failures: [], failure_reasons: [], uncertain_items: [] };

let falSubmits = 0;
function apiMock(extra = []) {
  return mockFetch([
    ...extra,
    // Gemini: 요청 프롬프트 내용으로 응답 분기
    [/generativelanguage\.googleapis\.com/, (u, o) => {
      const body = JSON.parse(o.body);
      const text = body.contents[0].parts[0].text || '';
      if (text.includes('대표 사진을 보고')) return geminiReply({ items: body.contents[0].parts.map((x) => x.text?.match(/\[상품 (\d+)\]/)?.[1]).filter(Boolean).map((id) => ({ id: Number(id), view: 'visible' })) });
      if (text.includes('실제 상품을 식별')) return geminiReply({ product_name: '냉장고 틈새 수납선반', brand: '스마트홈', model: 'SR-200', spec: '20cm 4단', color: '화이트', shape: '틈새 수납선반', category: '수납', search_queries: ['스마트홈 SR-200 틈새 수납선반'], evidence: '본문' });
      if (text.includes('UGC) 상품 콘텐츠 제작 계획')) return geminiReply(ANALYSIS);
      if (text.includes('최소 영역')) return geminiReply({ x1: 0.3, y1: 0.1, x2: 0.6, y2: 0.9 });
      if (text.includes('실제 판매 상품의 기준 이미지')) return geminiReply(PASS_REVIEW);
      if (text.includes('Threads 쇼핑 게시물 본문')) return geminiReply({ post_text: '틈새 공간 정리에 딱 맞는 슬림 선반을 소개해요.\n4단 구조라 양념통 정리가 쉬워요.', comment_text: '자세한 정보는 아래에서 확인하세요', cta: '확인' });
      return json(400, { error: { message: `unexpected prompt ${text.slice(0, 40)}` } });
    }],
    // TikHub 인스타그램 (기본 테스트에서는 결과 없음)
    [/api\.tikhub\.io\/api\/v1\/instagram\//, () => json(200, { code: 200, data: { data: { items: [] } } })],
    // TikHub
    [/api\.tikhub\.io\/api\/v1\/threads\/web\/search_top/, () => json(200, { code: 200, data: { items: [
      { post: { pk: '1001', code: 'POPULAR1', taken_at: NOW - 86400, like_count: 3200, caption: { text: '냉장고 틈새 정리 끝! 쿠팡 링크 댓글에' }, user: { username: 'living.pick' }, text_post_app_info: { direct_reply_count: 210, repost_count: 40 }, image_versions2: { candidates: [{ url: 'https://cdn.example/a.jpg' }] } } },
      { post: { pk: '1002', code: 'OLD1', taken_at: NOW - 10 * 86400, like_count: 9000, caption: { text: '추천템 쿠팡' }, user: { username: 'x' }, text_post_app_info: { direct_reply_count: 500, repost_count: 10 } } },
      { post: { pk: '1003', code: 'DAISO', taken_at: NOW - 3600, like_count: 5000, caption: { text: '다이소 꿀템 추천' }, user: { username: 'y' }, text_post_app_info: { direct_reply_count: 100, repost_count: 10 } } },
    ] } })],
    // Coupang
    [/api-gateway\.coupang\.com.*products\/search/, () => json(200, { rCode: '0', data: { productData: [
      { productId: 123, productName: '스마트홈 SR-200 냉장고 틈새 수납선반 20cm 4단 화이트', productPrice: 19900, productImage: 'https://img/c.jpg', productUrl: 'https://link.coupang.com/re/x', isRocket: true },
      { productId: 456, productName: '스마트홈 SR-200 냉장고 틈새 수납선반 15cm 4단 화이트', productPrice: 17900, productImage: 'https://img/d.jpg', productUrl: 'https://link.coupang.com/re/y', isRocket: false },
    ] } })],
    [/api-gateway\.coupang\.com.*deeplink/, () => json(200, { rCode: '0', data: [{ originalUrl: 'https://www.coupang.com/vp/products/123', shortenUrl: 'https://link.coupang.com/a/TEST1', landingUrl: 'https://www.coupang.com/vp/products/123?lptag=AF123' }] })],
    // fal.ai
    [(u, o) => /queue\.fal\.run\/fal-ai\/gpt-image-1\.5\/edit$/.test(u) && o.method === 'POST', (u, o) => {
      falSubmits++;
      const body = JSON.parse(o.body);
      assert.ok(Array.isArray(body.image_urls) && body.image_urls.length >= 1, 'GPT Image: image_urls 목록');
      assert.equal(body.image_size, '1024x1536');
      return json(200, { request_id: 'img-req-1', status_url: 'https://queue.fal.run/fal-ai/gpt-image-1.5/requests/img-req-1/status', response_url: 'https://queue.fal.run/fal-ai/gpt-image-1.5/requests/img-req-1' });
    }],
    [(u, o) => /queue\.fal\.run\/fal-ai\/longcat-video\/distilled\/image-to-video\/480p$/.test(u) && o.method === 'POST', (u, o) => {
      falSubmits++;
      const body = JSON.parse(o.body);
      assert.equal(body.num_frames, 162);
      assert.equal(body.enable_prompt_expansion, false);
      assert.match(body.image_url, /^https:\/\/autopilot\.example\.com\/m\//);
      assert.ok(body.prompt.includes('Preserve the exact product'));
      return json(200, { request_id: 'vid-req-1', status_url: 'https://queue.fal.run/fal-ai/longcat-video/requests/vid-req-1/status', response_url: 'https://queue.fal.run/fal-ai/longcat-video/requests/vid-req-1', cancel_url: 'https://queue.fal.run/fal-ai/longcat-video/requests/vid-req-1/cancel' });
    }],
    [/requests\/(img|vid)-req-1\/status/, () => json(200, { status: 'COMPLETED' })],
    [/requests\/img-req-1$/, () => json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] })],
    [/requests\/vid-req-1$/, () => json(200, { video: { url: 'https://fal.media/out/ai.mp4' } })],
    [/fal\.media\/out\/ai\.jpg/, () => bin(aiImageFile, 'image/jpeg')],
    [/^https:\/\/img\/c\.jpg/, () => bin(makeImage(dir, 'coupang.jpg', 'yellow'), 'image/jpeg')],
    [/fal\.media\/out\/ai\.mp4/, () => bin(aiVideoFile, 'video/mp4')],
  ]);
}

let productId;
let postRow;

test('T07/T08 수집: 실제 지표 매핑 + 7일·다이소 제외 이유 기록', async () => {
  const mk = apiMock();
  settings.saveSection('collection', { keywords: ['살림템'], max_pages_per_keyword: 1 });
  const run = await collector.run(OWNER, 'manual');
  mk.restore();
  assert.equal(run.status, 'success');
  assert.equal(run.fetched_count, 3);
  assert.equal(run.accepted_count, 1);
  assert.equal(run.rejection_summary.reasons.OLDER_THAN_WINDOW, 1);
  assert.equal(run.rejection_summary.reasons.EXCLUDED_TERM, 1);
  const [acc] = collector.list(OWNER, { status: 'accepted' });
  assert.equal(acc.remote_id, '1001');
  assert.equal(acc.url, 'https://www.threads.com/@living.pick/post/POPULAR1');
  assert.equal(acc.like_count, 3200);
  postRow = acc;
});

test('T06/T09 수집 실패는 0건 성공으로 위장하지 않음 (401 → failed)', async () => {
  const mk = mockFetch([[/api\.tikhub\.io/, () => json(401, { detail: 'Invalid token' })]]);
  const run = await collector.run(OWNER, 'manual');
  mk.restore();
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'PROVIDER_AUTH_FAILED');
  const st = collector.status(OWNER);
  assert.equal(st.last_success.status, 'success'); // 마지막 성공 시각은 유지
  assert.equal(st.last_failure.error_code, 'PROVIDER_AUTH_FAILED');
});

test('T10/T11 상품 매칭: 다른 규격 차단, 동일 상품만 연결 + 파트너스 링크 검증', async () => {
  const mk = apiMock();
  const p = products.createFromPost(OWNER, postRow.id);
  productId = p.id;
  await matching.extractAttributes(OWNER, productId);
  const { candidates } = await matching.searchCandidates(OWNER, productId);
  const same = candidates.find((c) => c.coupang_product_id === '123');
  const diff = candidates.find((c) => c.coupang_product_id === '456');
  assert.equal(same.verdict, 'same');
  assert.equal(diff.verdict, 'different');
  assert.equal(same.image_view, 'visible', '검색 시 쿠팡 사진 실물 확인');
  assert.equal(diff.image_view, 'unavailable', '사진을 못 불러온 후보는 다음에 다시 확인');
  await assert.rejects(() => matching.confirmMatch(OWNER, productId, diff.id), (e) => e.code === 'MATCH_NOT_SAME');
  await matching.confirmMatch(OWNER, productId, same.id);
  const linked = await matching.createAffiliateLink(OWNER, productId);
  const imp = await matching.importCoupangImages(OWNER, productId);
  assert.equal(imp.imported, 1, JSON.stringify(imp));
  assert.equal(imp.url, 'https://img/c.jpg');
  const ci = db.one("SELECT * FROM media_assets WHERE product_id = ? AND source_type = 'coupang'", productId);
  assert.equal(ci.rights_status, 'supplier');
  db.run('UPDATE media_assets SET deleted_at = ? WHERE id = ?', db.now(), ci.id); // 이후 테스트는 직접 확보 소재로 진행
  mk.restore();
  assert.equal(linked.affiliate.shorten_url, 'https://link.coupang.com/a/TEST1');
  assert.equal(linked.stage, 'assets');
});

test('T12 소재: 업로드·해시 중복 차단·권리 미확인 소재는 제작 불가', async () => {
  const img = makeImage(dir, 'orig1.jpg', 'red');
  const a1 = await assets.saveBuffer({ ownerId: OWNER, productId, buffer: img, kind: 'original_image', sourceType: 'xiaohongshu', sourceUrl: 'https://www.xiaohongshu.com/explore/abc' });
  await assert.rejects(assets.saveBuffer({ ownerId: OWNER, productId, buffer: img, kind: 'original_image', sourceType: 'upload' }), (e) => e.code === 'ASSET_DUPLICATE');
  assert.equal(a1.rights_status, 'unverified');
  assert.ok(a1.dhash);
  await assert.rejects(analysis.analyze(OWNER, productId), (e) => e.code === 'ASSETS_INSUFFICIENT');
  db.run("UPDATE media_assets SET rights_status = 'supplier' WHERE id = ?", a1.id);
  const a2 = await assets.saveBuffer({ ownerId: OWNER, productId, buffer: makeImage(dir, 'orig2.jpg', 'green'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const v = await assets.saveBuffer({ ownerId: OWNER, productId, buffer: makeVideo(dir, 'real.mp4', { size: '540x960', seconds: 9 }), kind: 'original_video', sourceType: 'upload', rights: 'licensed' });
  assert.equal(v.asset_type, 'video');
  assert.ok(v.thumb_key);
  assert.ok(a2.id);
});

test('T13 선택하지 않은 옵션은 실행·과금하지 않음 (기존 영상만 → AI 호출 0회)', async () => {
  falSubmits = 0;
  const mk = apiMock();
  const out = production.createJob(OWNER, productId, { use_real_video: true, duration: 7 });
  assert.equal(out.plan.strategy, 'A');
  assert.equal(out.plan.ai_video, null);
  for (let i = 0; i < 10; i++) await production.advance(out.job.id);
  mk.restore();
  const j = production.getJob(out.job.id, OWNER);
  assert.equal(falSubmits, 0);
  assert.equal(j.job_status, 'completed', `${j.job_status} ${j.error_message}`);
  const fin = db.one('SELECT * FROM media_assets WHERE id = ?', j.outcomes.finals.main.asset_id);
  assert.equal(fin.width, 720);
  assert.equal(fin.height, 960);
  assert.ok(fin.duration >= 6.9 && fin.duration <= 7.1, `duration ${fin.duration}`);
  assert.equal(fin.validation_status, 'pass');
  assert.ok(mk.calls.every((c) => !/fal\.run/.test(c.url)));
});

let fullJobId;
test('T14~T19 전체 선택: 분석 → 예산 예약 → AI 이미지 → AI 영상(AI 이미지 기준) → FFmpeg 혼합 편집 → 검수 (100원 이내)', async () => {
  falSubmits = 0;
  const mk = apiMock();
  const an = await analysis.analyze(OWNER, productId);
  assert.ok(an.analysis.reference_image_ids.length >= 1, '존재하지 않는 이미지 ID 제거 후 기본값');
  // 720p 고화질 요청은 예산 초과 → 차단 + 대안 제시
  const p720 = production.previewPlan(OWNER, productId, { use_real_video: true, ai_image: true, ai_video: true, duration: 10, quality: '720p' });
  assert.ok(p720.blockers.some((b) => b.code === 'BUDGET_EXCEEDED'));
  assert.ok(p720.blockers[0].alternatives.some((x) => x.patch.quality === '480p' && x.feasible));
  assert.throws(() => production.createJob(OWNER, productId, { use_real_video: true, ai_image: true, ai_video: true, duration: 10, quality: '720p' }), (e) => e.code === 'BUDGET_EXCEEDED');

  const opts = { use_real_video: true, ai_image: true, ai_video: true, duration: 10, quality: 'auto', image_count: 1 };
  const out = production.createJob(OWNER, productId, opts);
  assert.equal(out.plan.strategy, 'C');
  assert.equal(out.plan.ai_video.resolution, '480p', '자동 최적화 → 예산 내 480p');
  assert.ok(out.plan.estimate.total_krw <= 100, `estimate ${out.plan.estimate.total_krw}`);
  assert.deepEqual(out.plan.composition_summary, ['혼합 편집 영상: 실제 영상 5초 + AI 영상 5초 = 최종 10초']);
  // 중복 클릭 → 같은 작업 반환 (T16)
  const dup = production.createJob(OWNER, productId, opts);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.job.id, out.job.id);
  fullJobId = out.job.id;
  for (let i = 0; i < 20; i++) {
    await production.advance(fullJobId);
    if (production.getJob(fullJobId, OWNER).terminal) break;
  }
  mk.restore();
  const j = production.getJob(fullJobId, OWNER);
  assert.equal(j.job_status, 'completed', `${j.job_status}: ${j.error_message}`);
  assert.equal(falSubmits, 2, 'AI 이미지 1회 + AI 영상 1회');
  const vidScene = j.scenes.find((s) => s.scene_type === 'ai_video');
  const imgScene = j.scenes.find((s) => s.scene_type === 'ai_image');
  assert.equal(vidScene.provider_request_id, 'vid-req-1');
  assert.equal(vidScene.source_asset_id, imgScene.generated_asset_id, '검수 통과 AI 이미지를 영상 기준으로 사용');
  const fin = db.one('SELECT * FROM media_assets WHERE id = ?', j.outcomes.finals.main.asset_id);
  const info = await ffmpeg.probe(assets.absPath(fin.storage_key));
  assert.deepEqual(ffmpeg.validateOutputSpec(info), { ok: true, issues: [] });
  assert.ok(info.duration >= 9.9 && info.duration <= 10.1);
  assert.equal(fin.source_width, 480, '480p 원본 해상도를 별도 기록');
  assert.ok(j.totals.spent <= 100, `spent ${j.totals.spent}`);
  assert.equal(j.totals.reserved, 0);
  assert.equal(j.billing_status, 'settled');
  assert.ok(j.ledger.some((l) => l.transaction_type === 'settle' && l.note === '상품 분석(사전 실행)'));
});

test('T15 가격 미확인 모델은 호출 전 차단', () => {
  settings.saveSection('models', { video: { 'fal-ai/longcat-video/distilled/image-to-video/480p': { pricing_verified: false } } });
  const plan = production.previewPlan(OWNER, productId, { ai_video: true, duration: 5, quality: '480p' });
  settings.saveSection('models', { video: { 'fal-ai/longcat-video/distilled/image-to-video/480p': { pricing_verified: true } } });
  assert.ok(plan.blockers.some((b) => b.code === 'PRICING_UNVERIFIED'));
});

test('기본 구성(AI 이미지 1 + AI 영상 720p)은 상한 150원 이내로 계획됨', () => {
  settings.saveSection('budget', { video_cap_krw: 150 });
  const plan = production.previewPlan(OWNER, productId, { ai_image: true, ai_video: true, image_count: 1, duration: 5, quality: '720p' });
  settings.saveSection('budget', { video_cap_krw: 100 });
  assert.deepEqual(plan.blockers, []);
  assert.equal(plan.ai_video.resolution, '720p');
  assert.equal(plan.ai_images.length, 1);
  assert.ok(plan.estimate.total_krw <= 150 && plan.estimate.total_krw > 100, `total ${plan.estimate.total_krw}`);
});

test('T20 품질 FAIL 영상은 게시 차단 + 실패 시 기존 소재 보존 / 실패 장면만 재생성', async () => {
  let reviewCalls = 0;
  const bad = { ...PASS_REVIEW, identity: 40, critical_failures: ['버튼·주요 구조 변경'], failure_reasons: ['버튼 위치가 다름'] };
  const mk = apiMock([
    [/generativelanguage.*/, (u, o) => {
      const text = JSON.parse(o.body).contents[0].parts[0].text;
      if (text.includes('실제 판매 상품의 기준 이미지')) { reviewCalls++; return geminiReply(bad); }
      if (text.includes('최소 영역')) return geminiReply({ x1: 0.3, y1: 0.1, x2: 0.6, y2: 0.9 });
      return json(500, {});
    }],
    [(u, o) => /longcat.*480p$/.test(u) && o.method === 'POST', () => json(422, { detail: [{ msg: 'image too small' }] })],
  ]);
  const out = production.createJob(OWNER, productId, { ai_video: true, duration: 5, quality: '480p' });
  for (let i = 0; i < 15; i++) { await production.advance(out.job.id); if (production.getJob(out.job.id, OWNER).terminal) break; }
  mk.restore();
  const j = production.getJob(out.job.id, OWNER);
  assert.equal(j.job_status, 'failed');
  const sc = j.scenes.find((s) => s.scene_type === 'ai_video');
  assert.equal(sc.error_code, 'PROVIDER_BAD_REQUEST');
  assert.equal(sc.submit_state, 'rejected');
  assert.equal(j.totals.reserved, 0, '명확한 거절 → 예약 해제');
  assert.ok(j.totals.spent <= 100);
  // 재생성 (같은 작업 ID, 남은 예산 내)
  const rj = production.retry(out.job.id, OWNER);
  assert.equal(rj.id, out.job.id);
  assert.equal(rj.job_status, 'ai_video_pending');
  const mk2 = apiMock([[/generativelanguage.*/, (u, o) => {
    const text = JSON.parse(o.body).contents[0].parts[0].text;
    if (text.includes('최소 영역')) return geminiReply({ x1: 0.3, y1: 0.1, x2: 0.6, y2: 0.9 });
    reviewCalls++;
    return geminiReply(bad);
  }]]);
  for (let i = 0; i < 15; i++) { await production.advance(out.job.id); if (production.getJob(out.job.id, OWNER).terminal) break; }
  mk2.restore();
  const j2 = production.getJob(out.job.id, OWNER);
  assert.equal(j2.job_status, 'failed', '검수 FAIL → 제작 실패');
  const fin = db.one('SELECT * FROM media_assets WHERE id = ?', j2.outcomes.finals.main.asset_id);
  assert.equal(fin.validation_status, 'fail');
  assert.ok(fs.existsSync(assets.absPath(fin.storage_key)), '실패 결과물도 파일 보존');
  assert.ok(reviewCalls >= 1);
  assert.throws(() => publisher.schedule(OWNER, productId, { media_asset_ids: [fin.id], post_text: 'x' }), (e) => e.code === 'QA_FAILED');
});

test('T16 제출 응답 유실 시 자동 재전송 금지 → 정산 대기', async () => {
  let submits = 0;
  const mk = apiMock([[(u, o) => /longcat.*480p$/.test(u) && o.method === 'POST', () => { submits++; throw new TypeError('socket hang up'); }]]);
  const out = production.createJob(OWNER, productId, { ai_video: true, duration: 7, quality: '480p' });
  for (let i = 0; i < 12; i++) { await production.advance(out.job.id); if (production.getJob(out.job.id, OWNER).terminal) break; }
  mk.restore();
  const j = production.getJob(out.job.id, OWNER);
  assert.equal(submits, 1);
  const sc = j.scenes.find((s) => s.scene_type === 'ai_video');
  assert.equal(sc.error_code, 'SUBMIT_UNKNOWN');
  assert.ok(j.totals.pending > 0, '과금 불명확 → 예약 유지(정산 대기)');
  assert.equal(j.billing_status, 'pending');
  assert.throws(() => production.retry(out.job.id, OWNER), (e) => e.code === 'JOB_NOT_RETRYABLE');
});

test('T22~T24 게시글 생성 → 혼합 캐러셀 게시 → 자동 댓글 → 중복 게시 방지', async () => {
  const mk = apiMock();
  const draft = await writer.generate(OWNER, productId, { actually_used: false });
  mk.restore();
  assert.ok(draft.validation.ok, JSON.stringify(draft.validation));
  assert.ok(draft.comment_text.includes('https://link.coupang.com/a/TEST1'));
  const job = production.getJob(fullJobId, OWNER);
  const finalId = job.outcomes.finals.main.asset_id;
  const aiImg = job.scenes.find((s) => s.scene_type === 'ai_image').generated_asset_id;
  const orig = db.one("SELECT id FROM media_assets WHERE product_id = ? AND kind = 'original_image' AND rights_status != 'unverified' AND deleted_at IS NULL ORDER BY id LIMIT 1", productId).id;
  const pub = publisher.schedule(OWNER, productId, { media_asset_ids: [aiImg, finalId, orig], post_text: draft.post_text, comment_text: draft.comment_text, scheduled_at: new Date(Date.now() - 1000).toISOString() });
  assert.equal(pub.publication_status, 'scheduled');
  assert.throws(() => publisher.schedule(OWNER, productId, { media_asset_ids: [aiImg, finalId, orig], post_text: draft.post_text, comment_text: draft.comment_text }), (e) => e.code === 'CONFLICT');

  let n = 0;
  const created = [];
  let videoPolls = 0;
  const th = mockFetch([
    [(u, o) => /graph\.threads\.net\/v1\.0\/777\/threads\?/.test(u) && o.method === 'POST', (u) => {
      const q = new URL(u).searchParams;
      created.push(Object.fromEntries(q));
      return json(200, { id: `c${++n}` });
    }],
    [/graph\.threads\.net\/v1\.0\/c\d+\?fields=id%2Cstatus/, (u) => {
      const id = u.match(/\/(c\d+)\?/)[1];
      if (id === 'c1' && videoPolls++ < 1) return json(200, { id, status: 'IN_PROGRESS' }); // 영상이 맨 앞(c1)
      return json(200, { id, status: 'FINISHED' });
    }],
    [/threads_publish\?creation_id=c3/, () => json(200, { id: 'POST999' })],
    [/threads_publish\?creation_id=c4/, () => json(200, { id: 'REPLY111' })],
    [/graph\.threads\.net\/v1\.0\/POST999\?fields=id%2Cpermalink/, () => json(200, { id: 'POST999', permalink: 'https://www.threads.com/@me/post/ABC' })],
  ]);
  await publisher.tick(); // 컨테이너 생성 (영상 1 + 사진 1), 영상 처리 중 → 대기
  let p = publisher.getOwned(OWNER, pub.id);
  assert.equal(p.publication_status, 'waiting_media');
  const W = { ...publisher.COMMENT };
  Object.assign(publisher.COMMENT, { waitMs: 0, checkMs: 0 });
  await publisher.tick(); // 처리 완료 → 캐러셀 → 게시 → 댓글 컨테이너 (바로 게시하지 않음)
  p = publisher.getOwned(OWNER, pub.id);
  assert.equal(p.publication_status, 'publishing', '댓글 컨테이너 처리 대기');
  assert.equal(p.comment_id, null);
  await publisher.tick(); // 댓글 컨테이너 FINISHED 확인 → 댓글 게시
  Object.assign(publisher.COMMENT, W);
  th.restore();
  p = publisher.getOwned(OWNER, pub.id);
  assert.equal(p.publication_status, 'published', p.last_error_message);
  assert.equal(p.platform_post_id, 'POST999');
  assert.equal(p.comment_id, 'REPLY111');
  assert.equal(p.permalink, 'https://www.threads.com/@me/post/ABC');
  assert.equal(created.length, 4, '미디어 2 (영상 1 + 사진 1) + 캐러셀 1 + 댓글 1 (재시도 시 재생성 없음)');
  assert.equal(created[0].media_type, 'VIDEO', '영상이 캐러셀 맨 앞 (타이틀을 넣은 공통 영상)');
  assert.equal(created[1].media_type, 'IMAGE', '고른 사진 중 첫 장 1개만 (2026-12-16 미디어 통일)');
  assert.equal(created[0].is_carousel_item, 'true');
  assert.match(created[0].video_url, /^https:\/\/autopilot\.example\.com\/m\//);
  assert.equal(created[2].media_type, 'CAROUSEL');
  assert.equal(created[2].children, 'c1,c2');
  assert.equal(created[3].reply_to_id, 'POST999');
  assert.throws(() => publisher.schedule(OWNER, productId, { media_asset_ids: [aiImg, finalId, orig], post_text: draft.post_text, comment_text: draft.comment_text }), (e) => e.code === 'ALREADY_PUBLISHED');
});

test('T24 게시 응답 유실 → verify_needed (자동 재게시 금지)', async () => {
  const disc = settings.getSection('publishing').disclosure_text;
  const pub = publisher.schedule(OWNER, productId, { media_asset_ids: [], post_text: '텍스트 게시 테스트', comment_text: `[광고] ${disc}\n👉 https://link.coupang.com/a/TEST1`, scheduled_at: new Date(Date.now() - 1000).toISOString() });
  let publishCalls = 0;
  const th = mockFetch([
    [/777\/threads\?/, () => json(200, { id: 't1' })],
    [/threads_publish/, () => { publishCalls++; throw new TypeError('ECONNRESET'); }],
  ]);
  await publisher.tick();
  await publisher.tick();
  th.restore();
  const p = publisher.getOwned(OWNER, pub.id);
  assert.equal(p.publication_status, 'verify_needed');
  assert.equal(publishCalls, 1);
});

test('상품 정보 수집: 웹 검색(출처 포함)·캡처 분석 결과가 저장되고 비용은 별도 기록', async () => {
  const mk = mockFetch([[/generativelanguage\.googleapis\.com/, (u, o) => {
    const body = JSON.parse(o.body);
    if (body.tools) {
      return json(200, { candidates: [{ content: { parts: [{ text: '{"summary":"냉장고 옆 틈새용 4단 선반","features":["4단 구조","하단 바퀴"],"benefits":["좁은 틈새 활용"],"specs":[{"name":"폭","value":"20cm"}],"target_users":["좁은 주방"],"cautions":[],"confidence":0.8}' }] },
        groundingMetadata: { groundingChunks: [{ web: { uri: 'https://maker.example/sr-200', title: '제조사 상품 페이지' } }], webSearchQueries: ['스마트홈 SR-200'] } }] });
    }
    return geminiReply({ summary: '캡처 요약', features: ['캡처 특징'], benefits: ['캡처 장점'], specs: [], target_users: [], cautions: [], confidence: 0.9 });
  }]]);
  const info = await require('../server/services/productinfo').collectWeb(OWNER, productId);
  assert.equal(info.method, 'web_search');
  assert.deepEqual(info.sources, [{ uri: 'https://maker.example/sr-200', title: '제조사 상품 페이지' }]);
  assert.ok(info.features.includes('하단 바퀴'));
  const png = makeImage(dir, 'cap.png', 'white');
  const cap = await require('../server/services/productinfo').extractCapture(OWNER, productId, { text: '상세 설명', images: [`data:image/png;base64,${png.toString('base64')}`] });
  mk.restore();
  assert.equal(cap.method, 'detail_capture');
  const led = db.all("SELECT * FROM budget_ledger WHERE job_id IS NULL AND note LIKE '상품 정보 수집%'");
  assert.equal(led.length, 2);
  assert.equal(products.decorate(products.getOwned(productId, OWNER)).attributes.product_info.summary, '캡처 요약');
});

test('인기 쇼핑 스레드 검색: 기간 필수 + 체크한 지표 AND, 지표 최소 1개, 10개씩 페이지', () => {
  const U = 777;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'search@x.co', 's', 'x', 'member')", U);
  const ins = (i, { days = 10, likes = 0, replies = 0, reposts = 0, shopping = 1, reasons = [] } = {}) => db.run(
    `INSERT INTO threads_posts (owner_id, remote_id, text, media, posted_at, observed_at, like_count, reply_count, repost_count, is_shopping, shopping_signals, status, reject_reasons, provider, product_view)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'tikhub','visible')`, U, `s${i}`, '쿠팡 추천템', '[]', new Date(Date.now() - days * 86400000).toISOString(), db.now(), likes, replies, reposts, shopping, '["쿠팡"]', 'rejected', JSON.stringify(reasons));
  for (let i = 0; i < 12; i++) ins(i, { likes: 200 + i, replies: 20, reposts: 1 });   // 좋아요·댓글 충족
  ins(100, { likes: 500, replies: 2 });                                               // 댓글 미달
  ins(101, { likes: 900, replies: 50, days: 40 });                                    // 기간 밖(30일 전보다 오래됨)
  ins(104, { likes: 900, replies: 50, days: 2 });                                     // 최근 7일 → 겹침 방지로 제외
  ins(102, { likes: 900, replies: 50, shopping: 0 });                                 // 쇼핑 아님
  ins(103, { likes: 900, replies: 50, reasons: [{ code: 'EXCLUDED_TERM' }] });        // 다이소
  let r = collector.search(U, { days: 30, likes: 100 });
  assert.equal(r.total, 13);
  assert.equal(r.items.length, 10, '한 페이지 10개');
  assert.equal(r.pages, 2);
  assert.equal(r.items[0].like_count, 500, '좋아요 순');
  r = collector.search(U, { days: 30, likes: 100, replies: 10 });
  assert.equal(r.total, 12, 'AND: 댓글 미달 제외');
  assert.equal(collector.search(U, { days: 30, likes: 100, replies: 10, page: 2 }).items.length, 2);
  assert.equal(collector.search(U, { days: 30, likes: 100, replies: 10, reposts: 5 }).total, 0);
  assert.equal(collector.search(U, { days: 60, likes: 100, replies: 10 }).total, 13, '기간 확장 시 포함');
  assert.throws(() => collector.search(U, { days: 30 }), (e) => e.code === 'VALIDATION', '지표 최소 1개 필수');
  assert.throws(() => collector.search(U, { days: 120, likes: 1 }), (e) => e.code === 'VALIDATION', '최대 90일 전');
  assert.throws(() => collector.search(U, { likes: 1 }), (e) => e.code === 'VALIDATION', '기간 필수');
});

test('Gemini 모델 종료(404) 시 사용 가능한 모델로 자동 교체 후 재시도', async () => {
  const gemini = require('../server/providers/gemini');
  const L = (ids) => ids.map((id) => ({ id, methods: ['generateContent'] }));
  assert.equal(gemini.pickTextModel(L(['gemini-2.0-flash', 'gemini-3.0-flash', 'gemini-3.5-flash-preview', 'gemini-3.0-flash-image', 'gemini-3.0-pro'])), 'gemini-3.0-flash');
  assert.equal(gemini.pickTextModel(L(['gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-3.5-flash-lite-preview'])), 'gemini-3.1-flash-lite', '비용 우선: 안정판 flash-lite 최신');
  assert.equal(gemini.pickTextModel(L(['gemini-flash-latest', 'gemini-flash-lite-latest'])), 'gemini-flash-lite-latest');
  assert.equal(gemini.pickTextModel(L(['gemini-3-pro', 'text-embedding-004'])), 'gemini-3-pro');
  db.run("DELETE FROM settings WHERE key = 'gemini_auto_model'");
  const old = settings.getSection('models').gemini_text_model;
  const called = [];
  const mk = mockFetch([
    [/\/models\?pageSize/, () => json(200, { models: [{ name: 'models/gemini-3.0-flash', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-2.0-flash', supportedGenerationMethods: ['generateContent'] }] })],
    [new RegExp(`models/${old}:generateContent`), (u) => { called.push(u); return json(404, { error: { code: 404, message: 'model not found', status: 'NOT_FOUND' } }); }],
    [/models\/gemini-3\.0-flash:generateContent/, (u, o) => { called.push(u); assert.ok(String(o.body).includes('"thinkingLevel":"low"'), 'Gemini 3: 사고 수준 low'); return json(200, { candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }); }],
  ]);
  const r = await gemini.generateJSON({ ownerId: OWNER, parts: [{ text: 'hi' }] });
  assert.equal(r.model, 'gemini-3.0-flash');
  assert.deepEqual(r.json, { ok: true });
  assert.equal(gemini.textModel(), 'gemini-3.0-flash', '교체 모델 기억');
  await gemini.generateJSON({ ownerId: OWNER, parts: [{ text: 'again' }] });
  mk.restore();
  assert.equal(called.filter((u) => u.includes(old)).length, 1, '두 번째 호출부터 바로 새 모델');
  db.run("DELETE FROM settings WHERE key = 'gemini_auto_model'");
});

test('Gemini: 사고 설정 미지원(400) 모델은 설정 없이 재시도', async () => {
  const gemini = require('../server/providers/gemini');
  const bodies = [];
  const mk = mockFetch([
    [/models\/gemini-3\.1-flash-lite:generateContent/, (u, o) => {
      bodies.push(String(o.body));
      if (bodies.length === 1) return json(400, { error: { code: 400, message: 'Thinking level is not supported for this model.', status: 'INVALID_ARGUMENT' } });
      return json(200, { candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }] });
    }],
  ]);
  const r = await gemini.generateJSON({ ownerId: OWNER, model: 'gemini-3.1-flash-lite', parts: [{ text: 'x' }] });
  mk.restore();
  assert.deepEqual(r.json, { a: 1 });
  assert.ok(bodies[0].includes('thinkingConfig') && !bodies[1].includes('thinkingConfig'));
});

test('인기 쇼핑 스레드: 필터 저장 후 상품명 검색에 계속 적용', () => {
  const U = 777;
  assert.deepEqual(collector.getFilter(U), collector.DEFAULT_FILTER);
  assert.throws(() => collector.saveFilter(U, { days: 30, likes: { on: false }, replies: { on: false }, reposts: { on: false } }), (e) => e.code === 'VALIDATION');
  assert.throws(() => collector.saveFilter(U, { days: 7, likes: { on: true, min: 1 } }), (e) => e.code === 'VALIDATION');
  collector.saveFilter(U, { days: 30, likes: { on: true, min: 100 }, replies: { on: true, min: 10 }, reposts: { on: false, min: 3 } });
  db.run("UPDATE threads_posts SET text = '무선 청소기 추천템 쿠팡' WHERE owner_id = ? AND remote_id IN ('s0','s1')", U);
  db.run("UPDATE threads_posts SET text = '100%_청소기' WHERE owner_id = ? AND remote_id = 's2'", U);
  let r = collector.searchSaved(U, {});
  assert.equal(r.total, 12, '저장 필터(좋아요100·댓글10·7~30일 전) 적용');
  r = collector.searchSaved(U, { q: '청소기' });
  assert.equal(r.total, 3);
  assert.equal(collector.searchSaved(U, { q: '무선 청소기' }).total, 2, '단어 AND');
  assert.equal(collector.searchSaved(U, { q: '100%_' }).total, 1, '% _ 문자 그대로 검색');
});

test('글 작성: Claude 연결 시 Sonnet 5.5로 작성(구조화 출력·effort low·거절 대체), 실제 사용량 비용 기록', async () => {
  db.run('UPDATE budget_ledger SET product_id = NULL WHERE product_id = ?', productId); // 공유 테스트 상품의 누적 비용 초기화
  const claudeReply = (obj, extra = {}, model = 'claude-sonnet-5-5') => json(200, { id: 'msg_1', type: 'message', role: 'assistant', model, stop_reason: 'end_turn',
    content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 3000, output_tokens: 1000 }, ...extra });
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const sent = [];
  let mk = mockFetch([
    [/api\.anthropic\.com\/v1\/models\/claude-sonnet-5-5/, () => json(200, { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', type: 'model' })],
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => { sent.push({ u, headers: o.headers, body: JSON.parse(o.body) }); return claudeReply({ post_text: '아침마다 정리 안 되는 현관\n신발이 늘 뒤엉켜 있었는데\n이거 하나로 끝났어', topic: '현관 정리' }, {}, JSON.parse(o.body).model); }],
  ]);
  const t = await require('../server/providers/claude').test(OWNER);
  assert.ok(t.detail.includes('Claude Sonnet 5.5'));
  const draft = await writer.generate(OWNER, productId, { actually_used: false });
  mk.restore();
  const b = sent[0].body;
  assert.equal(b.model, 'claude-sonnet-5-5');
  assert.equal(b.output_config.effort, 'low');
  assert.equal(b.output_config.format.type, 'json_schema');
  assert.equal(b.fallbacks, 'default', '거절 시 서버측 대체 모델');
  assert.equal(b.temperature, undefined, 'Sonnet 5.5: 샘플링 파라미터 미전송');
  assert.equal(b.thinking, undefined, '사고는 기본(적응형)');
  const h = sent[0].headers instanceof Headers ? Object.fromEntries(sent[0].headers) : Object.fromEntries(Object.entries(sent[0].headers).map(([k, v]) => [k.toLowerCase(), v]));
  assert.ok(String(h['anthropic-beta']).includes('server-side-fallback-2026-07-01'));
  assert.ok(Array.isArray(b.system) && b.system[0].cache_control?.type === 'ephemeral' && b.system[0].text.includes('Threads'), 'system 프롬프트 캐싱(cache_control)');
  assert.ok(b.messages[0].content.includes('[꼭 지킬 것]') && b.messages[0].content.includes('[쓰는 순서]'), '짧은 지시문: 쓰는 순서 + 꼭 지킬 것');
  assert.ok(b.output_config.format.schema.properties.candidates.items.required.includes('scene'), '장면 먼저');
  assert.equal(draft.generated_by, 'claude-sonnet-5-5');
  // 작성 Sonnet 24원 + 심사 Haiku 2원 (2026-12-17: 다듬기 없이 2회)
  assert.equal(draft.cost_krw, 26);
  assert.equal(sent.length, 2, '작성·심사 2회');
  assert.equal(sent[0].body.model, 'claude-sonnet-5-5', '작성은 Sonnet');
  assert.equal(sent[1].body.model, 'claude-haiku-5-5', '심사는 경량 Haiku');
  assert.ok(draft.validation.ok, JSON.stringify(draft.validation));
  assert.ok(db.one("SELECT * FROM budget_ledger WHERE provider = 'anthropic' AND note LIKE '글 작성%'"));
  // 거절 → 안내 오류
  db.run('UPDATE budget_ledger SET product_id = NULL WHERE product_id = ?', productId);
  mk = mockFetch([[/api\.anthropic\.com\/v1\/messages/, () => claudeReply({}, { stop_reason: 'refusal', content: [], stop_details: { type: 'refusal', category: null, explanation: 'declined' } })]]);
  await assert.rejects(() => writer.generate(OWNER, productId, {}), (e) => e.code === 'GENERATION_FAILED');
  mk.restore();
  // 크레딧 부족 → 잔액 부족 안내
  db.run('UPDATE budget_ledger SET product_id = NULL WHERE product_id = ?', productId);
  mk = mockFetch([[/api\.anthropic\.com\/v1\/messages/, () => json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } })]]);
  await assert.rejects(() => writer.generate(OWNER, productId, {}), (e) => e.code === 'PROVIDER_PAYMENT_REQUIRED');
  mk.restore();
  creds.remove(OWNER, 'anthropic');
});

test('AI 느낌 검사: 상투어·이모지·느낌표·대시·말투·베끼기 감지와 서버 정리', () => {
  const humanize = require('../server/services/humanize');
  const bad = '여러분 이거 강력 추천해요!!\n완벽한 수납! — 인생템 😍😍😍\n지금 바로 확인해보세요!';
  const codes = humanize.detect(bad, { tone: '친근한 반말' }).issues.map((i) => i.code);
  for (const c of ['AI_PHRASE', 'AI_EMOJI', 'AI_EXCLAIM', 'AI_PUNCT']) assert.ok(codes.includes(c), c);
  assert.ok(humanize.detect('정리 끝났습니다.\n편해요', { tone: '친근한 반말' }).issues.some((i) => i.code === 'AI_TONE'));
  assert.ok(humanize.detect('현관이 좁아서 신발이 늘 엉망이었는데', { refs: ['우리집 현관이 좁아서 신발이 늘 엉망이었는데 이걸로'] }).issues.some((i) => i.code === 'AI_COPY'));
  const c = humanize.cleanup('좋아!! 진짜!!!!\n😀😀😀😀 — 끝! #a #b');
  assert.equal((c.match(/\p{Extended_Pictographic}/gu) || []).length, 2);
  assert.ok(c.startsWith('좋아!! 진짜!!\n'), `강조 "!!"는 두 군데까지 살림: ${c}`);
  assert.equal((c.match(/!/g) || []).length, 4, '세 번째 느낌표는 마침표로');
  assert.ok(humanize.detect('와!! 이게 접힌다고?\n반으로 접히는 인덕션이네\n수납장에 쏙 들어가겠다!!', { tone: '친근한 반말' }).ok, '첫 줄 반응 "와!!" 정도는 자연스러움');
  // 사용자 요청: "~나온다더라" 같은 전해 들은 말투는 직접 경험하지 않은 것처럼 들려서 금지 (본 것에 대한 "~더라"·의지 "~래"·예상 "~라고 할 듯"은 괜찮음)
  for (const t of ['음악이랑 불빛까지 나온다더라', '반으로 접히는 인덕션이래', '이거 진짜 편하대요', '소리가 거의 안 난대', '세탁기에 돌려도 된다던데', '접힌다고 하더라'])
    assert.ok(humanize.detect(t).issues.some((i) => i.code === 'AI_HEARSAY'), t);
  for (const t of ['음악이랑 불빛까지 나오더라', '누가 이렇게 만들래', '보는 순간 사달라고 할 듯', '애들 금방 자라더라', '침대 옆 거치대', '출근 시간대'])
    assert.ok(!humanize.detect(t).issues.some((i) => i.code === 'AI_HEARSAY'), t);
  assert.ok(humanize.RULES.some((r) => r.includes('전해 들은 말투')) && !Object.values(humanize.TONES).some((x) => /(이래|대)\n|이래$/.test(x.example)), '규칙에 전언 금지, 말투 예시에도 전언 없음');
  assert.ok(!/—/.test(c) && !c.includes('#b'));
  assert.ok(humanize.detect('아침마다 현관 신발 정리하느라 5분씩 썼거든\n이거 붙이고 나서 그냥 쓱 넣어\n너네 현관은 어때?', { tone: '친근한 반말' }).ok, '자연스러운 글은 통과');
});

test('글 작성: 장면 먼저 짧은 지시문 → 후보 3개 → 다듬기(줄을 자르지 않고 말을 줄임) → 서버 검사 → Claude 심사(자연스러움 35) → 3개 다 보여 줌, 고른 후보·첫 댓글은 학습', async () => {
  db.run('UPDATE budget_ledger SET product_id = NULL WHERE product_id = ?', productId); // 공유 테스트 상품의 누적 비용 초기화
  const U = OWNER;
  db.run('DELETE FROM hook_insights WHERE owner_id = ?', U);
  const since = new Date(Date.now() - 2 * 86400000).toISOString();
  for (let i = 0; i < 10; i++) {
    db.run(`INSERT OR REPLACE INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, reply_count, repost_count, is_shopping, shopping_signals, status, reject_reasons, provider)
      VALUES (?,?,?,?, '[]', ?, ?, ?, 5, 0, 1, '["쿠팡"]', 'accepted', '[]', 'tikhub')`, U, `bm${i}`, `u${i}`, `자취 3년차인데 이건 진짜 몰랐다 ${i}\n좁은 방에서 제일 거슬리던 게 이거였거든\n다들 어떻게 해?`, since, db.now(), 1000 - i);
  }
  const refs = writer.references(U, productId, 5);
  assert.equal(refs.length, 5);
  assert.ok(refs.every((r) => r.window), '최신 글 기간 표시');
  const mine = refs.filter((r) => /^u\d$/.test(r.username));
  assert.ok(mine.length >= 3, JSON.stringify(refs.map((r) => r.username)));
  creds.save(U, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const calls = { write: [], polish: [], judge: [] };
  const reply = (obj, model = 'claude-sonnet-5-5') => json(200, { id: 'm', type: 'message', role: 'assistant', model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 2000, output_tokens: 500 } });
  const long = '외출 준비할 때마다 현관에서 신발 찾느라 한참 서 있는 사람\n바닥에 신발이 다 늘어져 있으니까 발 디딜 데도 없고 매번 짜증 남\n벽에 붙이는 선반이 있었네\n신발이 위로 올라가니까 바닥이 다 보일 듯\n이번 주말엔 현관부터 정리함';
  const cands = [
    { scene: '옆집 현관에서 본 선반', angle: '인물 썰', text: '옆집 사는 사람 집에 갔더니\n\n현관 바닥이 다 비어 있더라\n벽에 붙이는 선반이면 바닥이 비겠네', comment: '현관 좁은 집이면 여기' },
    { scene: '주말에 현관 정리하려는 사람', angle: '고민 해결', text: long, comment: '외출 전에 신발 찾을 때 딱일 듯' },
    { scene: '광고', angle: '광고투', text: '여러분 이거 강력 추천해요!!\n현관 정리 끝', comment: '정리가 금방 된대' },
    { scene: '넷째', angle: '남는 후보', text: '넷째 후보는 안 씀\n현관 얘기\n선반 얘기', comment: '넷째 댓글은 안 씀' },
  ];
  const polishedTexts = [
    '옆집 사는 사람 집에 갔더니\n\n현관 바닥이 다 비어 있더라\n벽에 붙이는 선반이면 바닥이 비겠네',
    '외출할 때마다 현관에서 신발 찾는 사람\n바닥에 신발이 다 늘어져서 발 디딜 데가 없음\n벽에 붙이는 선반이 있었네\n바닥이 다 보일 듯',
    'ㅋㅋ 여러분 강력 추천 인생템!!\n현관 정리 끝 😍😍',
  ];
  const sc = (t) => (t.includes('바닥이 비겠네') ? [18, 33, 15, 13, 9, 4] : [16, 30, 13, 12, 8, 3]);
  const mk = mockFetch([
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
      const body = JSON.parse(o.body);
      const text = body.messages[0].content;
      if (text.startsWith('Threads 쇼핑 게시물 본문')) { calls.write.push(body); return reply({ candidates: cands, topic: '현관' }); }
      if (text.includes('[다듬을 후보]')) { calls.polish.push(text); return reply({ items: polishedTexts.map((t, i) => ({ n: i + 1, text: t })) }); }
      if (text.includes('[본문 후보]')) {
        calls.judge.push(text);
        const block = text.split('[본문 후보]')[1].split('[첫 댓글 첫 줄 후보]');
        const posts = [...block[0].matchAll(/^(\d+)\) (.+)$/gm)].map((m) => {
          const [hook, natural, relevance, click, fresh, trend] = sc(m[2]);
          return { n: Number(m[1]), hook, natural, relevance, click, fresh, trend, fail: '', note: '첫 문장이 약함' };
        });
        const comments = [...(block[1] || '').matchAll(/^(\d+)\) (.+)$/gm)].map((m) => ({ n: Number(m[1]), score: m[2].includes('현관 좁은 집이면') ? 95 : 80, fail: '' }));
        return reply({ posts, comments }, JSON.parse(o.body).model);
      }
      return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'unexpected' } });
    }],
    [/generativelanguage\.googleapis\.com/, (u, o) => {
      const text = JSON.parse(o.body).contents[0].parts[0].text;
      if (text.includes('[반응 상위]')) {
        return geminiReply({ summary: '불편을 먼저 말하고 해결은 가볍게', first_line: ['질문으로 시작'], triggers: [{ kind: '공감', how: '누구나 겪는 순간' }], tone: '반말 혼잣말', emotion: '짜증에서 만족으로',
          humor: ['의인화'], structure: ['셋째 줄에 제품'], selling: ['디테일 하나'], click_reason: ['정체가 궁금'], new_expressions: ['개꿀'], ad_tone: ['강력 추천'], endings: ['짧은 감탄'] });
      }
      return json(400, { error: { message: 'unexpected' } });
    }],
  ]);
  const pick = [mine[1].id, mine[2].id];
  const d = await writer.generate(U, productId, { reference_ids: pick, persona: { tone: '친근한 반말' } });
  mk.restore();
  assert.deepEqual([calls.write.length, calls.polish.length, calls.judge.length], [1, 0, 1], '작성 1번 → 심사 1번 (다듬기 없음)');
  // 지시문: 짧게, 장면 먼저, 입장(안 써 봄), 특징은 사람 말로
  const p1 = calls.write[0].messages[0].content;
  assert.ok(p1.startsWith('Threads 쇼핑 게시물 본문 5개'), '후보 넉넉히 5개(탈락이 나와도 통과 3개가 남게)');
  assert.ok(p1.length < 7800, `지시문 길이 ${p1.length}`); // 확인된 것만·직접 본 것처럼 쓰기 + 리듬·댓글 후킹 + 지인 집·집들이 방문 경험담 공식(2026-12-17)
  assert.ok(p1.includes('[쓰는 순서]') && p1.includes('장면부터 정하기(scene)') && p1.includes('친구한테 말하듯'), '장면 먼저');
  assert.ok(p1.includes('평소 쓰는 말로') && p1.includes('월넛 → 나무'), '특징은 사람 말로');
  assert.ok(p1.includes('제품 이름보다 사람이 먼저') && p1.includes('서로 다른 사람으로') && !p1.includes('[잘 되는 첫 줄 유형') && !p1.includes('→ 이번엔'), '인물 이야기 형식: 첫 줄 유형 지시 대신 인물 먼저');
  assert.ok(p1.includes('[인물 이야기 — 작성자는 아직 안 써 봤어요') && p1.includes('공정위') && p1.includes('보자마자 찜함') && p1.includes('이걸로 정함'), '안 써 봤을 때 입장: 발견·고민 해결');
  assert.ok(p1.includes('후보 1번은 반드시 지인·전문가 접점형') && p1.includes('친구 집 갔더니') && p1.includes('전문가 지인 집에 갔더니'), '후보 3개 중 1개는 지인·전문가 접점형 필수');
  assert.ok(p1.includes('"샀는데"') && p1.includes('"써 보니"') && !p1.includes('"놀러 갔다가"'), '안 써 봤을 땐 내 사용 경험만 금지 — 지인 집·지인 사용 장면은 허용');
  assert.ok(p1.includes('누구나 공감하게') && p1.includes('기숙사·원룸·자취·신혼·육아·엄마·아빠·남편·아내') && p1.includes('설거지 쌓였을 때'), '보편적 공감: 작성자 특징·타겟 단어 금지');
  assert.ok(p1.includes('[안 써 봤을 때 잘 되는 인물 이야기') && (p1.match(/\[예시 \d\]/g) || []).length === 2 && !p1.includes('인테리어 하는 친구가 놀러'), '안 써 봤을 땐 목격담 예시 대신 인물이 배경인 발견·고민 예시 2개');
  const chosenBlock = p1.split('[사용자가 고른 참고 글')[1]?.split('\n')[0] || '';
  assert.ok(p1.includes('[사용자가 고른 참고 글') && p1.includes(mine[1].text.split('\n')[0]) && !chosenBlock.includes(mine[0].text.split('\n')[0]), '고른 글만 참고'); // 반응 상위 글 텐션 블록(2026-12-16)은 따로 보여 주므로 고른 글 블록만 검사
  assert.ok(p1.includes('[요즘 스레드 흐름 — 원리만] 불편을 먼저 말하고 해결은 가볍게') && p1.includes('개꿀'), '최신 분석은 한 줄로');
  assert.ok(p1.includes('3~4줄(최대 4줄, 한 줄 25자 안팎') && p1.includes('공백 포함 100자 이내') && p1.includes('[꼭 지킬 것]') && !p1.includes('2~6줄') && !p1.includes('4~5줄'), '모바일 최대 4줄 모양');
  for (const s of ['[요즘 스레드에서 먹히는 글]', '[최신 쇼핑 스레드 분석', '마무리 예:', '[핵심 원칙]', '[필수 규칙', '[본문 포맷']) assert.ok(!p1.includes(s), `긴 규칙 더미는 뺌: ${s}`);
  const sch = calls.write[0].output_config.format.schema;
  assert.deepEqual(sch.required, ['candidates', 'topic'], '분석 필드 없이 바로 후보(첫 댓글 첫 줄은 후보마다)');
  assert.deepEqual(sch.properties.candidates.items.required, ['scene', 'angle', 'text', 'comment'], '장면을 먼저 정하고 본문, 그 본문과 짝인 첫 댓글 한 줄');
  assert.ok(p1.includes('선물 고르다 찾은 그 전동솔, 진작 알았으면 링크 여기') && p1.includes('지인이 쓰는 장면') && !p1.includes('comment_hooks'), '댓글 첫 줄: 본문 인물·장면 이어받기 + 후킹 결, 지인 장면은 이어받기 허용');
  // 마지막 줄 클로징 후킹 (2026-12-14): 감상·설명으로 끝내지 않고 7가지 심리 중 하나, 안 써 본 글이라 본 척하는 예시는 없음
  assert.ok(p1.includes('[마지막 줄 = 클로징 후킹]') && p1.includes('"~가 갑자기 떠오름"') && p1.includes('소유욕(나도 당장 갖고 싶다)') && p1.includes('궁금증(어디서 파는지 알고 싶다)') && p1.includes('마지막 줄은 클로징 후킹(아래 [마지막 줄] 규칙)'), '마지막 줄 규칙: 7가지 심리·나쁜 예');
  for (const need of ['구매 강요', '꾸며낸 체험담', '"써 보니"·"샀더니" 없이', '[마지막 줄 예시 — 방식만 느끼고']) assert.ok(p1.includes(need), `안 써 봤을 땐 광고·강요·꾸며낸 체험담·써 본 척 금지: ${need}`);
  const hk = require('../server/services/hooks');
  assert.equal(hk.CLOSING_EXAMPLES.filter((e) => p1.includes(e.ex)).length, 0, '목격형 마지막 줄 예시(저거 보니까…)는 안 써 본 글에 없음');
  assert.equal(hk.NOT_USED_CLOSING_EXAMPLES.filter((e) => p1.includes(e.ex)).length, 3, '안 써 본 글에는 바람·궁금함으로 끝내는 예시 3개(서로 다른 심리)');
  assert.ok(p1.includes('댓글이 그 답이 되게'), '마지막 줄이 궁금하게 끝나면 첫 댓글이 답');
  assert.ok(!p1.includes('→ 반응 한마디'), '마지막 줄은 반응 한마디가 아니라 클로징 후킹');
  // 다듬기(polish) 없이 작성 1회로 끝난다 (2026-12-17 사용자 지시: 비용 1/4, 말투가 밍밍해지던 문제 해결)
  assert.equal(calls.polish.length, 0, '다듬기를 따로 부르지 않는다');
  const mustBlock = p1.split('[꼭 지킬 것]')[1].split('[첫 댓글 맨 위 한 줄')[0];
  assert.ok(p1.includes('[꼭 지킬 것]') && mustBlock.includes('그 밖엔 자유') && !mustBlock.includes('"~잖아요" 1회 이하') && !mustBlock.includes('음슴체'), '어미·말버릇 제한은 프롬프트에서 덜어 냄(톤을 풀기 위해)');
  assert.ok(p1.includes('[어그로 — 세게, 단 사실 안에서]') && p1.includes('세게 쓴다고 탈락하지 않아요'), '어그로는 세게');
  // 심사: Claude, 자연스러움 35·후킹 20, 어색함 감점
  const j1 = calls.judge[0];
  assert.ok(j1.includes('natural (0~35)') && j1.includes('hook (0~20)') && j1.includes('trend (0~5)') && j1.includes('써 보지 않음'), '심사 기준');
  assert.ok(j1.includes('(본문 1번에 달릴 댓글)') && j1.includes('본문과 따로 놀거나') && j1.includes('지인 집·지인이 쓰는 장면을 이어받는 건'), '심사: 댓글은 짝인 본문과 이어지는지');
  assert.ok(j1.includes('상품 설명서 말') && j1.includes('AI 상투어') && j1.includes('어미·말버릇·줄 길이는 개성'), '어색함 감점(설명서 말·AI 상투어)');
  assert.ok(j1.includes('[이번 글은 주변 사람 이야기로 시작하는 형식') && j1.includes(hk.NOT_USED_STORY_EXAMPLES[0].replace(/\n/g, ' ⏎ ')) && j1.includes(hk.NOT_USED_STORY_EXAMPLES[1].replace(/\n/g, ' ⏎ ')) && j1.includes(hk.HOUSE_VISIT_EXAMPLES[0].replace(/\n/g, ' ⏎ ')) && !j1.includes('엄지 척') && j1.includes('근거 없는 화제성'), '안 써 봤을 땐 지인 접점 예시를 기준으로');
  assert.ok(j1.includes('내가 사서 써 본 경험을 지어냄') && j1.includes('자취·신혼·육아·엄마'), '심사: 내 사용 경험 조작과 타겟 단어는 감점');
  assert.ok(j1.includes('마지막 줄이 클로징 후킹인가') && j1.includes('click 6점 이하'), '심사: 마지막 줄이 감상·설명이면 click 감점');
  assert.ok(!j1.includes('강력 추천') && !j1.includes('달았더니'), '검사에서 걸린 글·다듬기 전 글은 심사에 안 보냄');
  // 결과: 후보 1번(지인 집 방문담)이 92점으로 본문
  assert.ok(d.post_text.startsWith(cands[0].text), d.post_text);
  assert.equal(d.quality.score, 92);
  assert.equal(d.quality.passed, true);
  assert.equal(d.quality.rounds, 1);
  assert.equal(d.quality.threshold, 90);
  assert.equal(d.quality.written, 4, '쓴 4개를 모두 검사');
  assert.equal(d.quality.polished, 0, '다듬기 없이 작성 1회');
  assert.equal(d.quality.screened_out, 1, '광고투 후보는 서버 검사에서 탈락');
  assert.equal(d.quality.passing, 3, '기준을 통과한 후보 수');
  assert.match(d.quality.judge, /haiku/, '심사는 경량 모델(Haiku)');
  assert.equal(d.story, true, '기본값은 인물 이야기 형식');
  assert.deepEqual(d.candidates[0].scores, { hook: 18, natural: 33, relevance: 15, click: 13, fresh: 9, trend: 4 });
  assert.deepEqual([d.candidates[0].scene, d.candidates[0].polished], ['옆집 현관에서 본 선반', false]);
  assert.equal(d.candidates.length, 3, '화면에는 기준을 통과한 후보 3개만');
  const c2 = d.candidates.find((c) => c.text.startsWith('외출 준비할 때마다 현관에서'));
  assert.ok(c2 && c2.ok && c2.text.split('\n').length === 4, `5줄 후보는 서버가 4줄로 맞춤(최대 4줄): ${JSON.stringify(c2)}`);
  assert.equal(d.shape.fixed_by, null, '고른 본문은 손대지 않음(넘친 후보만 서버가 모양을 맞춤)');
  const bad = d.candidates.find((c) => c.text.includes('강력 추천'));
  assert.equal(bad, undefined, '탈락(광고투)한 후보는 후보 목록에 없음');
  assert.ok(d.candidates.every((c) => c.ok), '보여 주는 후보는 모두 기준 통과');
  assert.equal(d.analysis, undefined);
  assert.equal(d.reference_posts, 2);
  assert.equal(d.trend.status, 'fresh');
  // 첫 댓글: 고른 본문과 짝으로 쓴 줄 + 쿠팡파트너스 링크는 1줄만 (본문과 이어지는 댓글, 2026-12-13)
  assert.ok(d.comment_text.startsWith('[광고]\n현관 좁은 집이면 여기\n\n'), d.comment_text);
  assert.equal(d.comment_text.split('\n').filter((l) => /^https?:\/\//.test(l.trim())).length, 1, `링크는 1줄만: ${d.comment_text}`);
  assert.deepEqual(d.comment_hook_options.map((h) => [h.text, h.ok, !!h.paired]), [['현관 좁은 집이면 여기', true, true], ['외출 전에 신발 찾을 때 딱일 듯', true, false], ['넷째 댓글은 안 씀', true, false]], '고른 본문의 짝이 맨 앞, 검사 경고·탈락 댓글은 목록에서 빠짐');
  assert.ok(!d.comment_hook_options.some((h) => h.text === '정리가 금방 된대'), '검사 경고 댓글은 후보 목록에 없음');
  assert.deepEqual(d.candidates.slice(0, 2).map((c) => [c.comment, c.comment_ok]), [['현관 좁은 집이면 여기', true], ['넷째 댓글은 안 씀', true]], '후보마다 짝인 댓글 첫 줄');
  assert.ok(!writer.screenCommentHook('현관 정리 선반이에요', { tone: '친근한 반말', actuallyUsed: false }).ok, '말투가 어긋난 첫 줄은 검사 경고');
  const one = Math.ceil((2000 * 2 + 500 * 10) / 1e6 * 1500);      // Sonnet 작성
  const cheap = Math.ceil((2000 * 0.1 + 500 * 0.5) / 1e6 * 1500);  // Haiku 심사
  assert.equal(d.cost_krw, one + cheap, '작성(Sonnet) + 심사(Haiku) 2회');
  for (const n of ['후보 작성', '후보 심사']) assert.ok(db.one(`SELECT * FROM budget_ledger WHERE product_id = ? AND provider = 'anthropic' AND note LIKE '글 작성 (${n})%'`, productId), n);
  assert.ok(d.validation.ok, JSON.stringify(d.validation));
  // 화면에서 다른 후보·첫 댓글 첫 줄을 고르면 본문·댓글이 바뀌고, 다음 글 작성에 쓰이게 기록
  const other = d.candidates.findIndex((c) => c.comment === '외출 전에 신발 찾을 때 딱일 듯');
  const d2 = writer.pickCandidate(U, productId, other);
  assert.ok(d2.post_text.startsWith(d.candidates[other].text.split('\n')[0]) && d2.validation.ok, JSON.stringify(d2.validation));
  assert.equal(d2.generated_text, d.candidates[other].text);
  assert.equal(d2.chosen_index, other);
  assert.ok(d2.comment_text.startsWith('[광고]\n외출 전에 신발 찾을 때 딱일 듯\n\n') && d2.comment_parts.hook === '외출 전에 신발 찾을 때 딱일 듯', `본문을 바꾸면 댓글 첫 줄도 그 본문의 짝으로: ${d2.comment_text}`);
  assert.deepEqual([d2.comment_hook_options[0].text, d2.comment_hook_options[0].paired, d2.comment_hook_options[1].paired], ['외출 전에 신발 찾을 때 딱일 듯', true, false]);
  const d3 = writer.pickCommentHook(U, productId, 1);
  assert.ok(d3.comment_text.startsWith('[광고]\n현관 좁은 집이면 여기\n\n'), d3.comment_text);
  const fb = require('../server/services/feedback').prefs(U);
  assert.equal(fb.picks[0].chosen, d.candidates[other].text.split('\n')[0]);
  assert.equal(fb.comments[0].chosen, '현관 좁은 집이면 여기');
  assert.throws(() => writer.pickCandidate(U, productId, 99), (e) => e.code === 'VALIDATION');
  creds.remove(U, 'anthropic');
});

test('인물 이야기 끄기·포맷 직접 선택: 끄면 예전 지시문(첫 줄 결·2~4줄), 포맷을 고르면 포맷이 우선, 체크 상태는 상품에 기억', async () => {
  db.run('UPDATE budget_ledger SET product_id = NULL WHERE product_id = ?', productId);
  const U = OWNER;
  creds.save(U, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const reply = (obj) => json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 2000, output_tokens: 500 } });
  const cm = ['현관 좁은 집이면 여기', '신발 찾을 때 딱일 듯', '부착+수납 둘 다 챙긴 선반'];
  const texts = ['옆집 사는 사람 집에 갔더니\n현관 바닥이 텅 비어 있더라\n벽에 붙이는 선반 때문인가 봐', '신발 찾느라 늦은 적 있어?\n벽에 붙이는 선반이 있더라\n이건 바닥이 다 보이겠네', '현관이 늘 복잡한 집\n벽에 붙이는 선반 발견\n바닥이 비면 기분도 좋아질 듯'];
  const prompts = [];
  const run = async (opts) => {
    const mk = mockFetch([
      [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
        const text = JSON.parse(o.body).messages[0].content;
        if (text.startsWith('Threads 쇼핑 게시물 본문')) { prompts.push(text); return reply({ candidates: texts.map((t, i) => ({ scene: `장면${i}`, angle: '발견', text: t, comment: cm[i] })), topic: '현관' }); }
        if (text.includes('[다듬을 후보]')) return reply({ items: texts.map((t, i) => ({ n: i + 1, text: t })) });
        if (text.includes('[본문 후보]')) {
          const block = text.split('[본문 후보]')[1].split('[첫 댓글 첫 줄 후보]');
          return reply({ posts: [...block[0].matchAll(/^(\d+)\) (.*)$/gm)].map((m) => ({ n: Number(m[1]), hook: 16, natural: m[2].includes('늦은 적 있어') ? 34 : 30, relevance: 13, click: 12, fresh: 8, trend: 3, fail: '', note: '' })), comments: [...(block[1] || '').matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), score: 80, fail: '' })) });
        }
        return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'unexpected' } });
      }],
      [/generativelanguage\.googleapis\.com/, () => json(400, { error: { message: 'unexpected' } })],
    ]);
    try { return await writer.generate(U, productId, { persona: { tone: '친근한 반말' }, ...opts }); } finally { mk.restore(); }
  };
  const dOff = await run({ story: false });
  assert.equal(dOff.story, false);
  assert.equal(db.J(products.getOwned(productId, U).options, {}).story, false, '끈 상태를 이 상품에 기억');
  const pOff = prompts[0];
  assert.ok(pOff.includes('[첫 댓글 맨 위 한 줄 — 후보마다 comment]') && pOff.includes('본문에 나온 장면·물건을') && !pOff.includes('본문에 나온 인물·장면·물건을') && pOff.includes('그 ○○ 여기 있어(요)') && require('../server/services/hooks').COMMENT_HOOK_EXAMPLES.banmal.some((x) => pOff.includes(x)), '인물 이야기를 끄면 댓글 첫 줄은 장면·물건을 이어받되 후킹·어그로 결로');
  assert.ok(dOff.comment_text.startsWith('[광고]\n') && dOff.comment_text.split('\n').filter((l) => /^https?:\/\//.test(l)).length === 1, dOff.comment_text);
  assert.ok(pOff.includes('첫 줄 결은 장면에서 자연스럽게') && pOff.includes('2~4줄(최대 4줄') && !pOff.includes('[인물 이야기') && !pOff.includes('제품 이름보다 사람이 먼저'), '끄면 예전 지시문');
  assert.ok(pOff.includes('후보 1번은 반드시 지인·전문가 접점형') && pOff.includes('○○집 갔더니'), '인물 이야기를 꺼도 후보 1개는 지인·전문가 접점형');
  assert.ok(pOff.includes('[마지막 줄 = 클로징 후킹]') && pOff.includes('불편 → 이거 → 마지막 줄은 클로징 후킹'), '인물 이야기를 꺼도 마지막 줄 후킹 규칙은 그대로(모든 쇼핑 본문)');
  // 체크 상태를 따로 주지 않으면 기억한 값(끔)을 따름
  const dKeep = await run({});
  assert.equal(dKeep.story, false);
  // 다시 켜면 인물 이야기, 기억도 켬으로
  const dOn = await run({ story: true });
  assert.equal(dOn.story, true);
  assert.ok(prompts[2].includes('[인물 이야기 — 작성자는 아직 안 써 봤어요'));
  assert.notEqual(db.J(products.getOwned(productId, U).options, {}).story, false);
  // 포맷을 직접 고르면 포맷이 우선(인물 이야기 안내를 섞지 않음)
  const dFmt = await run({ format: 'fake_flaw', story: true, actually_used: true });
  assert.equal(dFmt.story, false, '포맷 우선');
  assert.ok(!prompts[3].includes('[인물 이야기'), '포맷 선택 시 인물 이야기 지시문 없음');
  assert.ok(!prompts[3].includes('[마지막 줄 = 클로징 후킹]') && !prompts[3].includes('클로징 후킹(아래 [마지막 줄] 규칙)'), '포맷을 직접 고르면 그 포맷의 맺음이 우선(마지막 줄 규칙 안 섞음)');
  // 짝 댓글: 첫 댓글 첫 줄은 "고른 본문과 짝으로 쓴 줄" 이거나(검사 통과 시) 상품 소개 줄이고, 다른 본문의 줄이나 직전 초안의 예전 줄은 아님
  const dGood = await run({ story: false });
  const hookOf = (d) => d.comment_text.split('\n')[1];
  assert.equal(hookOf(dGood), dGood.candidates[0].comment, `고른 본문의 짝: ${dGood.comment_text}`);
  assert.ok(dGood.candidates[0].comment_ok);
  // 직전에 저장한 본문은 중복 글이라 탈락하므로 이번엔 다른 후보가 고른 본문이 됨 → 그 후보의 짝을 일부러 검사 탈락(전해 들은 말투)으로
  cm[0] = '정리가 금방 된대'; cm[1] = '신발 찾을 때 딱이래'; cm[2] = '부착+수납 둘 다 챙긴 선반이래';
  const dBad = await run({ story: false });
  const first = dBad.candidates[0];
  assert.equal(first.comment_ok, true, '짝 댓글이 검사 탈락하면 본문 말투에 맞는 기본 줄로 보완');
  assert.ok(Object.values(require('../server/services/hooks').COMMENT_FALLBACK).flat().includes(first.comment), `기본 줄: ${first.comment}`);
  assert.ok(dBad.candidates.every((c) => c.comment_ok), '검사 탈락한 줄 대신 기본 줄로 후보 3개를 유지');
  assert.ok(dBad.comment_text.startsWith('[광고]\n') && !cm.includes(hookOf(dBad)), `짝이 탈락하면 다른 본문의 줄·직전 초안의 예전 줄을 가져오지 않음: ${dBad.comment_text}`);
  assert.ok(dBad.comment_parts?.hook && dBad.comment_parts.hook === hookOf(dBad), '상품 소개 줄이 첫 줄');
  products.patch(U, productId, { options: { story: true } }); // 다음 테스트를 위해 기본값으로
  creds.remove(U, 'anthropic');
});

test('수집: TikHub 일시 오류(400 "Please retry")는 재시도, 2페이지 실패는 1페이지 결과 유지', async () => {
  creds.save(OWNER, 'tikhub', { api_key: 'tk-test-0123456789' });
  const old = settings.getSection('collection');
  settings.saveSection('collection', { keywords: ['테스트키워드'], max_pages_per_keyword: 2 });
  let calls = 0;
  const post = { pk: '99001', code: 'RT1', caption: { text: '쿠팡 추천템 정리' }, taken_at: Math.floor(Date.now() / 1000), like_count: 300, user: { username: 'rt' }, text_post_app_info: { direct_reply_count: 20, repost_count: 2 } };
  const mk = mockFetch([[/threads\/web\/search_top/, (u) => {
    calls++;
    if (calls === 1) return json(400, { detail: { message: "Request failed. Please retry. You won't be charged for this request." } });
    if (u.includes('cursor=')) return json(400, { detail: { message: 'bad cursor' } });
    return json(200, { data: { items: [post], end_cursor: 'NEXT1' } });
  }]]);
  const run = await collector.run(OWNER, 'manual');
  mk.restore();
  settings.saveSection('collection', { keywords: old.keywords, max_pages_per_keyword: old.max_pages_per_keyword });
  creds.remove(OWNER, 'tikhub');
  assert.equal(run.status, 'success', JSON.stringify(run.rejection_summary));
  assert.equal(run.fetched_count, 1);
  assert.equal(calls, 3, '첫 요청 재시도 1회 + 2페이지 1회');
  const d = collector.diagnostics(OWNER);
  assert.ok(d.total >= 1 && 'max_likes' in d);
});

test('쿠팡 매칭: "추가 확인 필요" 후보도 체크 없이 선택, "쿠팡 ↗"은 파트너스 링크(생성 후 재사용)', async () => {
  // 선택된 상품은 이미 만든 파트너스 링크를 그대로 사용 (API 호출 없음)
  const sel = products.getOwned(productId, OWNER);
  assert.equal(await matching.candidatePartnerLink(OWNER, productId, sel.matched_candidate_id), 'https://link.coupang.com/a/TEST1');
  // 별도 상품: review 후보 선택 + 미선택 후보 링크 생성·캐시
  const pid = Number(db.run("INSERT INTO products (owner_id, title) VALUES (?, '리뷰 후보 테스트')", OWNER).lastInsertRowid);
  const cid = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, verdict, score) VALUES (?, '777', '후보', 'review', 0)", pid).lastInsertRowid);
  const did = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, verdict, score) VALUES (?, '888', '다른 규격', 'different', 0)", pid).lastInsertRowid);
  await assert.rejects(() => matching.confirmMatch(OWNER, pid, did), (e) => e.code === 'MATCH_NOT_SAME');
  let calls = 0;
  const mk = mockFetch([[/deeplink/, () => { calls++; return json(200, { rCode: '0', data: [{ originalUrl: 'https://www.coupang.com/vp/products/777', shortenUrl: 'https://link.coupang.com/a/P777', landingUrl: 'https://link.coupang.com/re/AFFSDP?lptag=AF1&pageKey=777' }] }); }]]);
  creds.save(OWNER, 'coupang', { access_key: 'ak-test', secret_key: 'sk-test' });
  const u1 = await matching.candidatePartnerLink(OWNER, pid, cid);
  const u2 = await matching.candidatePartnerLink(OWNER, pid, cid);
  mk.restore();
  assert.equal(u1, 'https://link.coupang.com/a/P777');
  assert.equal(u2, u1);
  assert.equal(calls, 1, '두 번째는 저장된 링크 재사용');
  db.run("UPDATE coupang_candidates SET image_view = 'visible' WHERE id = ?", cid);
  assert.equal((await matching.confirmMatch(OWNER, pid, cid)).match_status, 'matched_manual');
});

test('정기 자동 수집: 주기가 지나면 백그라운드 수집, 최근 수집이 있으면 건너뜀', async () => {
  creds.save(OWNER, 'tikhub', { api_key: 'tk-test-0123456789' });
  const old = settings.getSection('collection');
  settings.saveSection('collection', { keywords: ['자동키워드'], max_pages_per_keyword: 1, auto_interval_hours: 12 });
  db.run("INSERT INTO collection_runs (owner_id, trigger, provider, keywords, status, started_at, finished_at) VALUES (?, 'manual', 'tikhub', '[]', 'success', ?, ?)", OWNER, new Date(Date.now() - 13 * 3600000).toISOString(), new Date(Date.now() - 13 * 3600000).toISOString());
  const mk = mockFetch([[/threads\/web\/search_top/, () => json(200, { data: { items: [] } })]]);
  assert.equal(collector.maybeScheduledCollect(OWNER), true, '13시간 지남 → 수집');
  for (let i = 0; i < 50 && collector.status(OWNER).running; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(collector.maybeScheduledCollect(OWNER), false, '방금 수집함 → 건너뜀');
  mk.restore();
  const last = db.one("SELECT trigger, status FROM collection_runs WHERE owner_id = ? ORDER BY id DESC LIMIT 1", OWNER);
  assert.equal(last.trigger, 'schedule');
  settings.saveSection('collection', { keywords: old.keywords, max_pages_per_keyword: old.max_pages_per_keyword, auto_interval_hours: 0 });
  assert.equal(collector.maybeScheduledCollect(OWNER), false, '0이면 꺼짐');
  settings.saveSection('collection', { auto_interval_hours: 12 });
  creds.remove(OWNER, 'tikhub');
});

test('핫 TOP5: 최근·짧은 시간 반응 우선, 계정당 1개, 작업 시작한 글·다이소 제외 / 인기 탭 20개 최신순 / 트렌드', async () => {
  const U = 778;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'hot@x.co', 'h', 'x', 'member')", U);
  const ins = (i, { h, likes = 0, replies = 0, reposts = 0, user = `u${i}`, text = `무선 청소기 쿠팡 추천템 ${i}`, reasons = [] }) => Number(db.run(
    `INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, reply_count, repost_count, is_shopping, shopping_signals, status, reject_reasons, provider, product_view)
     VALUES (?,?,?,?, '[]', ?, ?, ?, ?, ?, 1, '["쿠팡"]', 'accepted', ?, 'tikhub', 'visible')`, U, `h${i}`, user, text, new Date(Date.now() - 7 * 86400000 - h * 3600000).toISOString(), db.now(), likes, replies, reposts, JSON.stringify(reasons)).lastInsertRowid);
  const fresh = ins(1, { h: 3, likes: 120, replies: 30 });        // 3시간 만에 반응 → 1위 예상
  ins(2, { h: 240, likes: 2000, replies: 50 });                   // 10일 전 대량 반응
  ins(3, { h: 5, likes: 100, user: 'u1' });                       // 같은 계정 → 제외
  const used = ins(4, { h: 2, likes: 500 });                      // 이미 작업 시작 → 제외
  ins(5, { h: 1, likes: 900, reasons: [{ code: 'EXCLUDED_TERM' }] }); // 다이소 → 제외
  for (let i = 6; i < 12; i++) ins(i, { h: 20 + i * 5, likes: 30 + i, text: `무선 청소기 거치대 쿠팡 ${i}` });
  db.run("INSERT INTO products (owner_id, source_post_id, title) VALUES (?, ?, '사용중')", U, used);
  const hot = await collector.hotPicks(U, 5);
  assert.equal(hot.length, 5);
  assert.equal(hot[0].id, fresh, '최근 급상승 글이 1위');
  assert.ok(!hot.some((x) => x.id === used), '작업 시작한 글 제외');
  assert.equal(new Set(hot.map((x) => x.username)).size, 5, '계정당 1개');
  assert.ok(hot[0].hot_reasons.length >= 1);
  const pg = collector.search(U, { days: 30, likes: 0, sort: 'recent', pageSize: 20 });
  assert.equal(pg.page_size, 20);
  assert.ok(new Date(pg.items[0].posted_at) >= new Date(pg.items[1].posted_at), '최신순');
  const t = collector.trends(U, { days: 30 });
  assert.ok(t.some((x) => x.word === '청소기'), JSON.stringify(t));
  assert.ok(!t.some((x) => x.word === '쿠팡'), '일반 쇼핑어 제외');
});

test('상품 분류: 부업·교육·앱 홍보 글은 추천·검색에서 제외 (키워드 1차 + AI 최종)', async () => {
  const U = 779;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'cls@x.co', 'c', 'x', 'member')", U);
  const collectorMod = collector;
  assert.equal(collectorMod.looksNonProduct('100명중 99명이 안합니다. 금요일 저녁 이거 하세요. 1. 쿠팡 파트너스 하세요 월 300만원 수익'), true);
  assert.equal(collectorMod.looksNonProduct('이 포스팅은 쿠팡 파트너스 활동의 일환으로 수수료를 받습니다\n현관 신발장 정리 끝'), false, '광고 고지는 판단 근거 아님');
  const ins = (i, text, type = null) => Number(db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, reply_count, repost_count, is_shopping, shopping_signals, status, reject_reasons, provider, item_type, product_view)
     VALUES (?,?,?,?, '[]', ?, ?, 50, 10, 1, 1, '["쿠팡"]', 'accepted', '[]', 'tikhub', ?, 'visible')`, U, `c${i}`, `c${i}`, text, new Date(Date.now() - 7 * 86400000 - 3600000 * (i + 1)).toISOString(), db.now(), type).lastInsertRowid);
  const prod = ins(1, '주방 수납 선반 이거 하나로 정리 끝 쿠팡 추천템');
  const app = ins(2, '토스 컬리 앱 이렇게 쓰면 할인 받아요 추천');
  const hint = ins(3, '부업으로 쿠팡 파트너스 하세요 수익 인증', 'service_hint');
  creds.save(U, 'gemini', { api_key: 'g-test-key-0123456789' });
  const mk = mockFetch([[/generateContent/, (u, o) => {
    const txt = JSON.parse(o.body).contents[0].parts[0].text;
    const items = [...txt.matchAll(/\[(\d+)\] (.*)/g)].map(([, id, t]) => ({ id: Number(id), type: /토스|컬리|앱/.test(t) ? 'service' : /부업|수익/.test(t) ? 'education' : 'product' }));
    return geminiReply({ items });
  }]]);
  const r = await collector.classifyPending(U);
  mk.restore();
  assert.equal(r.classified, 3);
  const type = (id) => db.one('SELECT item_type FROM threads_posts WHERE id = ?', id).item_type;
  assert.equal(type(prod), 'product'); assert.equal(type(app), 'service'); assert.equal(type(hint), 'education');
  const hot = (await collector.hotPicks(U, 5)).map((x) => x.id);
  assert.deepEqual(hot, [prod], '상품만 추천');
  assert.equal(collector.search(U, { days: 14, likes: 0 }).total, 1);
  creds.remove(U, 'gemini');
});

test('fal 잔액 소진(403 Exhausted balance)은 잔액 부족으로 안내 / 제작 진행률·남은 시간', async () => {
  const { request } = require('../server/providers/http');
  const mk = mockFetch([[/queue\.fal\.run/, () => json(403, { detail: 'User is locked. Reason: Exhausted balance. Top up your balance at fal.ai/dashboard/billing.' })]]);
  await assert.rejects(() => request('fal', 'https://queue.fal.run/x', { method: 'POST', body: {} }), (e) => e.code === 'PROVIDER_PAYMENT_REQUIRED' && /잔액/.test(e.message) && /충전/.test(e.hint));
  mk.restore();
  // 진행률: 이미지 완료 + 영상 진행 중인 작업
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan, outcomes) VALUES (?, ?, '{}', 'prog-1', 150, 'generating_ai_video', ?, ?)",
    OWNER, productId, JSON.stringify({ finals: [{ id: 'main' }] }), JSON.stringify({ timeline: { queued: new Date(Date.now() - 120000).toISOString() } })).lastInsertRowid);
  db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, started_at, finished_at) VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'done', ?, ?)", jid, new Date(Date.now() - 100000).toISOString(), new Date(Date.now() - 60000).toISOString());
  db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, started_at) VALUES (?, 2, 'ai_video', 5, 'fal-ai/longcat-video/distilled/image-to-video/720p', 'running', ?)", jid, new Date(Date.now() - 30000).toISOString());
  const pr = production.getJob(jid, OWNER).progress;
  assert.ok(pr.percent > 10 && pr.percent < 90, JSON.stringify(pr));
  assert.ok(pr.eta_seconds > 30, JSON.stringify(pr));
  assert.equal(pr.stage, 'AI 영상 생성 중');
  db.run("UPDATE generation_jobs SET job_status = 'completed' WHERE id = ?", jid);
  assert.equal(production.getJob(jid, OWNER).progress.percent, 100);
});

test('AI 영상 품질: 흰 배경 쿠팡 사진으로는 영상 생성 안 함(비용 미발생), 손은 필요할 때 한 손만', async () => {
  const analysisSvc = require('../server/services/analysis');
  const vp = analysisSvc.buildVideoPrompt({ product_name: '에어프라이어' }, null, { action: 'No people and no hands. camera push-in', duration: 5 }, true);
  assert.ok(vp.prompt.includes('Never show more than one hand') && vp.negative_prompt.includes('duplicated hands'));
  // 쿠팡 원문만 있는 상품의 영상 단계: AI 이미지 실패 → 영상 미제출
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '흰배경 테스트', 'produce')", OWNER).lastInsertRowid);
  const img = makeImage(dir, 'coupang-white.jpg', 'white');
  const ca = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: img, kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  const vid = 'fal-ai/longcat-video/distilled/image-to-video/720p';
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'white-1', 150, 'ai_video_pending', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true, ai_video: true }, reference_asset_id: ca.id, finals: [] })).lastInsertRowid);
  db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'failed', '{}')", jid);
  const sid = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 2, 'ai_video', 5, ?, 'pending', '{}')", jid, vid).lastInsertRowid);
  let submitted = 0;
  const mk = mockFetch([[/queue\.fal\.run/, () => { submitted++; return json(200, { request_id: 'x' }); }]]);
  await production.advance(jid);
  mk.restore();
  assert.equal(submitted, 0, '영상 제출 안 함');
  const sc = db.one('SELECT scene_status, error_code FROM generation_scenes WHERE id = ?', sid);
  assert.equal(sc.scene_status, 'failed');
  assert.equal(sc.error_code, 'AI_IMAGE_REQUIRED');
});

test('이미지 모델: fal.ai 잔액 소진 → 같은 이미지를 Gemini(최신 이미지 모델)로 즉시 재생성, 이후 작업은 처음부터 Gemini', async () => {
  const imageModel = require('../server/services/imageModel');
  imageModel.clearFalExhausted();
  db.run("DELETE FROM settings WHERE key = 'gemini_image_model'");
  settings.saveSection('models', { image: { 'gemini-image-auto': { pricing_verified: true } } });
  assert.equal(imageModel.effectiveImageModel(), 'fal-ai/gpt-image-1.5/edit');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '전환 테스트', 'produce')", OWNER).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'fb-ref.jpg', 'blue'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'fb-1', 150, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [] })).lastInsertRowid);
  const sid = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'pending', '{}')", jid).lastInsertRowid);
  const imgB64 = makeImage(dir, 'fb-out.jpg', 'green').toString('base64');
  const usedModels = [];
  const mk = apiMock([
    [/queue\.fal\.run\/fal-ai\/gpt-image-1\.5\/edit$/, () => json(403, { detail: 'User is locked. Reason: Exhausted balance. Top up your balance at fal.ai/dashboard/billing.' })],
    [/generativelanguage\.googleapis\.com\/v1beta\/models\?/, () => json(200, { models: [{ name: 'models/gemini-3.1-flash-image', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] }, { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] }] })],
    [/models\/gemini-[\d.]+-flash-image:generateContent/, (u) => { usedModels.push(u.match(/models\/([^:]+)/)[1]); return json(200, { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: imgB64 } }] } }] }); }],
  ]);
  await production.advance(jid);   // fal 거절 → Gemini 로 전환 예약
  let sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
  assert.equal(sc.model_id, 'gemini-image-auto');
  assert.ok(imageModel.falExhausted(), '잔액 소진 표시');
  await production.advance(jid);   // Gemini 로 생성
  mk.restore();
  sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
  assert.ok(sc.generated_asset_id, JSON.stringify(sc));
  assert.deepEqual(usedModels, ['gemini-3.1-flash-image'], '최신 안정판 flash-image 자동 선택');
  assert.equal(imageModel.effectiveImageModel(), 'gemini-image-auto', '이후 작업은 처음부터 Gemini');
  imageModel.clearFalExhausted();
  assert.equal(imageModel.effectiveImageModel(), 'fal-ai/gpt-image-1.5/edit', '다시 사용 → fal 우선');
});

test('이미지 전용: 기본 설정에서는 AI 영상·보유 영상 옵션을 보내도 무시하고 이미지로만 계획', () => {
  const planner = require('../server/services/planner');
  const prodDefaults = settings.DEFAULTS.production;
  assert.equal(prodDefaults.feature_ai_video, false);
  assert.equal(prodDefaults.default_ai_video, false);
  const o = planner.normalizeOptions({ ai_image: true, ai_video: true, use_real_video: true, image_count: 1 }, { ...settings.getSection('production'), feature_ai_video: false });
  assert.equal(o.ai_video, false);
  assert.equal(o.use_real_video, false);
  assert.equal(o.ai_image, true);
  settings.saveSection('production', { feature_ai_video: false });
  settings.saveSection('budget', { video_cap_krw: 150 });
  const plan = production.previewPlan(OWNER, productId, { ai_image: true, ai_video: true, image_count: 1 });
  settings.saveSection('budget', { video_cap_krw: 100 });
  settings.saveSection('production', { feature_ai_video: true });
  assert.equal(plan.ai_video, null);
  assert.equal(plan.finals.length, 0);
  assert.equal(plan.ai_images.length, 1);
  assert.ok(plan.estimate.total_krw < 60, `이미지 전용 비용 ${plan.estimate.total_krw}원`);
});

test('후킹 콘셉트: 상품별 콘셉트 선택(최근 콘셉트 회피) → 이미지 장면·본문에 함께 반영, 최근 글과 같은 시작은 재작성', async () => {
  const creative = require('../server/services/creative');
  const humanize = require('../server/services/humanize');
  const analysisSvc = require('../server/services/analysis');
  // Gemini 응답으로 콘셉트 선택
  const mk = mockFetch([[/generateContent/, (u, o) => {
    const txt = JSON.parse(o.body).contents[0].parts[0].text;
    assert.ok(txt.includes('지금 시즌') && txt.includes('최근에 쓴 콘셉트'));
    return geminiReply({ angle_id: 'scale_detail', reason: '실제 크기가 궁금한 상품이라', scene: 'Close handheld shot next to a coffee mug on a wooden kitchen counter, window daylight.', scene_ko: '머그컵 옆에서 크기 비교', hook_idea: '이게 이렇게 작다고?', structure: '크기 → 수납력 → 질문' });
  }]]);
  const c = await creative.generate(OWNER, productId);
  mk.restore();
  assert.equal(c.angle_id, 'scale_detail');
  assert.equal(c.label, '크기·디테일');
  assert.equal(creative.get(OWNER, productId).angle_id, 'scale_detail', '상품에 저장');
  // 이미지 지시문에 장면 반영 + 상품 보존 유지
  const ip = analysisSvc.buildImagePrompt({ product_name: '수납선반' }, null, c);
  assert.ok(ip.includes('SCENE CONCEPT (hook): Close handheld shot') && ip.includes('Preserve') && ip.includes('smartphone at home'));
  // 다른 콘셉트로: 현재 콘셉트 제외 (Gemini 없으면 규칙 기반)
  creds.remove(OWNER, 'gemini');
  const c2 = await creative.generate(OWNER, productId, { exclude: 'scale_detail' });
  assert.notEqual(c2.angle_id, 'scale_detail');
  assert.equal(c2.by, 'rule');
  creds.save(OWNER, 'gemini', { api_key: 'AIza-test-key-0123456789' });
  // 최근 글과 같은 시작 감지
  const rep = humanize.detect('현관 신발 정리 끝났어\n이거 하나로', { recentFirst: ['현관 신발 정리 이제 안 해도 됨'] });
  assert.ok(rep.issues.some((i) => i.code === 'AI_REPEAT'));
  assert.ok(humanize.detect('냉장고 틈새가 이렇게 쓸모 있을 줄\n몰랐지', { recentFirst: ['현관 신발 정리 이제 안 해도 됨'] }).ok);
  // 시작 단어가 달라도 같은 첫 줄 틀("…집 특징")이 반복되면 감지
  assert.equal(humanize.hookFrame('설거지 끝나면 수세미가 늘 흥건한 집 특징')?.id, 'feature');
  assert.equal(humanize.hookFrame('이거 만든 사람 진짜 살림 좀 해본 듯 ㅋㅋ')?.id, 'maker');
  assert.equal(humanize.hookFrame('설거지는 끝났는데 수세미는 아직도 물놀이 중 ㅋㅋ'), null);
  const fr = humanize.detect('고양이 키우는 집 특징\n소파가 늘 털 범벅', { recentFirst: ['설거지 끝나면 수세미가 늘 흥건한 집 특징'] });
  assert.ok(fr.issues.some((i) => i.code === 'AI_REPEAT_FRAME'));
  assert.ok(!humanize.detect('소파에 털이 이렇게 많았나\n이건 굴리기만 하면 됨', { recentFirst: ['설거지 끝나면 수세미가 늘 흥건한 집 특징'] }).issues.some((i) => i.code === 'AI_REPEAT_FRAME'));
});

test('잘 되는 첫 줄 유형(사용자 예시 22개): 유형 인식 · 작성 지시(써 보지 않았으면 바꿔 쓰기·근거 없으면 단정 금지·최근 쓴 유형 빼기)', () => {
  const humanize = require('../server/services/humanize');
  const hooks = require('../server/services/hooks');
  assert.equal(hooks.FIRST_LINE_EXAMPLES.length, 22);
  // 사용자가 준 첫 줄은 모두 해당 유형으로 인식 (최근에 쓴 유형 반복 방지·내 계정 유형별 성과 집계에 쓰임)
  for (const h of hooks.FIRST_LINE_HOOKS) for (const e of h.ex) assert.equal(humanize.hookFrame(e.split(' ⏎ ')[0])?.id, h.id, `${e} → ${h.id}`);
  // 상품에 맞게 바꾼 첫 줄도 같은 유형
  for (const [t, id] of [['우리집 고양이한테 절대 보여주면 안 돼요', 'reverse_warn'], ['남편이 이거 자꾸 하나 더 사래요', 'third_party'], ['캠핑 좋아하는 아빠에게 최고의 선물', 'gift'],
    ['간호사들이 이 신발만 찾는 이유', 'insider'], ['다이소 가시는 분들 이거 꼭 보세요', 'mission'], ['요즘은 빨래집게 대신 이거', 'our_way'], ['설거지하는 시간이 제일 아까웠는데..', 'pain'],
    ['응?? 이게 우산이라고요?', 'misbelief'], ['수건걸이 다 갖다 버렸어요', 'replace'], ['욕실 문 여는 순간 호텔 온 기분 될 듯', 'fantasy'], ['이거 하나면 아침이 편해져요', 'simple_easy']]) {
    assert.equal(humanize.hookFrame(t)?.id, id, t);
  }
  for (const t of ['애들 방학이 벌써 무섭다', '요즘 우리집 주방 서열 1위임', '와 이건 진짜 신기하다', '현관이 늘 복잡한 집']) assert.equal(humanize.hookFrame(t), null, t);
  // 선물 유형의 "최고의 선물"은 광고투로 보지 않음 (다른 "최고의 ○○"는 그대로)
  assert.ok(!humanize.detect('게임 좋아하는 남편에게 최고의 선물\n밤새 패드 쥐고 안 놓더라').issues.some((i) => i.code === 'AI_PHRASE'));
  assert.ok(humanize.detect('최고의 제품 찾았다\n밤새 패드 쥐고 안 놓더라').issues.some((i) => i.code === 'AI_PHRASE'));
  // 써 보지 않음 + 화제성 근거 없음 → 경험·화제 단정 틀은 앞으로의 일·상상으로, 매장 이름은 근거 있을 때만
  const p0 = hooks.firstLinePrompt({ actuallyUsed: false, hasProof: false, avoid: ['maker', 'pain'], candidates: 5 }).join('\n');
  assert.ok(p0.startsWith('[잘 되는 첫 줄 유형'));
  assert.ok(p0.includes('"집주인이 이거 자꾸 팔고 가래요." → 이번엔: "집주인이 보면 팔고 가라고 할 듯"') && p0.includes('→ 이번엔: "하루 종일 서 있는 사람이라면 좋아할 이유"'));
  assert.ok(p0.includes('써 보지 않았으니') && p0.includes('특정 매장에서 판다는 단정 금지') && p0.includes('매장 이름은 거기서 판다는 근거가 있을 때만'));
  assert.ok(!p0.includes('만든 사람 소환') && !p0.includes('불편 고백') && p0.includes('최근 글에서 쓴 유형 2개는 목록에서 뺐어요'), '최근 쓴 유형은 빼기');
  assert.ok(p0.includes('후보 5개 중 3개 이상은 위 유형으로') && p0.includes('angle 에 유형 이름'));
  // 실제로 써 봤고 화제성 근거도 있으면 원래 틀 그대로
  const p1 = hooks.firstLinePrompt({ actuallyUsed: true, hasProof: true }).join('\n');
  assert.ok(!p1.includes('→ 이번엔') && !p1.includes('써 보지 않았으니') && !p1.includes('단정 금지') && p1.includes('만든 사람 소환') && p1.includes('"이거 만든 사람 잡아와요 ⏎ 통장 털리게 생겼으니까!"'));
  assert.equal(hooks.typeLabel('mission'), '장소 미션');
});

test('쇼핑글 본문 말투: 사용자가 고른 본문 6개 → "스레드 썰체"(기본 말투) · 본문 예시 3개씩 돌려 가며 · 예전 기본 "친근한 반말" 설정은 옮김', () => {
  const humanize = require('../server/services/humanize');
  const hooks = require('../server/services/hooks');
  assert.equal(hooks.BODY_EXAMPLES.length, 6);
  assert.equal(humanize.toneOf('스레드 썰체').register, 'banmal');
  assert.equal(humanize.toneOf('발랄한 해요체').register, 'haeyo');
  // 사용자가 준 본문은 썰체 검사를 그대로 통과 (써 본 경우), 해요체 문장이 섞이면 걸림
  const styleTone = (i) => (i % 3 === 1 ? '다정한 존댓말' : '스레드 썰체');
  for (const [i, e] of hooks.BODY_EXAMPLES.entries()) if (e.replace(/\n/g, '').length <= 100) assert.ok(humanize.detect(e, { tone: styleTone(i), actuallyUsed: true }).ok, e);
  assert.ok(humanize.detect('애들 양치 실랑이 나만 그런 거 아니지...?\n이거 끼우면 어금니까지 다 보여요', { tone: '스레드 썰체' }).issues.some((i) => i.code === 'AI_TONE'));
  // 첫 줄 후크(해요체)도 발랄한 해요체에선 통과, "~는데.." 말줄임은 해요체 글에서도 괜찮음
  for (const e of hooks.FIRST_LINE_EXAMPLES) assert.ok(humanize.detect(e, { tone: '발랄한 해요체', actuallyUsed: true }).ok, e);
  assert.ok(humanize.toneIssues('아기 손발 본뜨는 걸 집에서 한다고?\n풀세트라 따로 챙길 게 없어서 편했거든', '발랄한 해요체').length, '해요체에 반말(~거든) 섞임');
  // 본문 예시: 3개씩, 상품마다 돌려 가며 · 반말 계열 아니면 구성·리듬만 · 써 봤으면 바로 보인 반응 그대로
  const b0 = hooks.bodyExamplesPrompt({ seed: 0 }).join('\n'); const b1 = hooks.bodyExamplesPrompt({ seed: 1 }).join('\n');
  assert.equal((b0.match(/\[본문 \d\]/g) || []).length, 3);
  assert.notEqual(b0, b1, '상품마다 다른 예시');
  assert.ok(b0.includes('음슴체') && b0.includes('앞으로의 일로'));
  const bh = hooks.bodyExamplesPrompt({ register: 'haeyo', actuallyUsed: true }).join('\n');
  assert.ok(bh.includes('구성·리듬만') && !bh.includes('음슴체') && bh.includes('줬더니') && !bh.includes('앞으로의 일로'));
  // 기본 말투 + 예전 기본값을 저장해 둔 설정 옮기기 (직접 고른 다른 말투는 그대로)
  const writer = require('../server/services/writer');
  assert.equal(writer.getPersona(99123).tone, '스레드 썰체');
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('persona:99124', ?), ('persona:99125', ?)", JSON.stringify({ tone: '친근한 반말', age: '30대' }), JSON.stringify({ tone: '다정한 존댓말' }));
  const fs = require('fs'); const path = require('path');
  for (const sql of fs.readFileSync(path.join(__dirname, '../server/migrations/033_persona_tone_sseol.sql'), 'utf8').replace(/^--.*$/gm, '').split(';').map((x) => x.trim()).filter(Boolean)) db.run(sql);
  assert.deepEqual([writer.getPersona(99124).tone, writer.getPersona(99124).age, writer.getPersona(99125).tone], ['스레드 썰체', '30대', '다정한 존댓말']);
});

test('자연스러운 글 (2026-12-11): 안 써 봤을 땐 발견·고민 해결 입장 · 써 봤을 땐 경험담 예시 · 첫 줄 결은 이름만 · 써 본 듯한 "~해 줬더니"·"~사 둠" 감지', () => {
  const humanize = require('../server/services/humanize');
  const hooks = require('../server/services/hooks');
  const writer = require('../server/services/writer');
  // 안 써 봄(기본): 발견·고민 해결 입장, 추측은 한 번까지, 경험담 대신 안 써 본 예시 2개
  const n = hooks.stancePrompt({ seed: 0 }).join('\n');
  assert.ok(n.includes('[작성자는 아직 안 써 봤어요') && n.includes('공정위') && n.includes('발견:') && n.includes('고민 해결:') && n.includes('한 번까지만'), n);
  assert.ok(!n.includes('후기:'), '리뷰를 넣지 않은 글엔 후기 입장 없음');
  assert.equal((n.match(/\[예시 \d\]/g) || []).length, 2);
  const shown = (e) => n.includes(e.split('\n').join(' ⏎ '));
  assert.ok(hooks.NOT_USED_EXAMPLES.filter(shown).length === 2 && !hooks.BODY_EXAMPLES.some(shown), '안 써 봤을 땐 경험담 예시를 보여 주지 않음(시점이 섞이지 않게)');
  assert.ok(hooks.stancePrompt({ reviews: true }).join('\n').includes('후기 보니까'), '리뷰를 넣은 글은 후기 입장');
  assert.ok(hooks.stancePrompt({ register: 'haeyo' }).join('\n').includes('말투는 [작성자] 설정대로'), '해요체면 리듬·입장만');
  // 써 봄: 경험담 예시(사용자가 고른 본문)
  const u = hooks.stancePrompt({ actuallyUsed: true, seed: 1 }).join('\n');
  assert.ok(u.includes('[작성자가 실제로 써 봤어요]') && hooks.BODY_EXAMPLES.some((e) => u.includes(e.split('\n').join(' ⏎ '))) && !u.includes('발견:'), u);
  // 안 써 본 예시는 썰체 검사·경험 조작 검사를 그대로 통과 (예시가 규칙과 어긋나지 않게)
  for (const [i, e] of hooks.NOT_USED_EXAMPLES.entries()) {
    assert.ok(humanize.detect(e, { tone: styleTone(i) }).ok, e);
    assert.deepEqual(writer.findFakeReview(e), [], e);
    assert.ok(e.replace(/\n/g, '').length <= 100, e);
  }
  // 첫 줄 결: 이름만 한 줄, 최근에 쓴 결은 뺌, 할당 없음
  const fb = hooks.firstLineBrief({ avoid: ['maker'] });
  assert.equal(fb.length, 1);
  assert.ok(fb[0].includes('억지로 맞추지 않기') && !fb[0].includes('만든 사람 소환') && fb[0].includes('반어 경고'), fb[0]);
  // 써 본 뒤의 결과처럼 들리는 말 (안 써 봤으면 탈락) / 찜·장바구니·검색은 괜찮음
  for (const t of ['애한테 해 줬더니 바로 잠듦', '거실에 깔았더니 애가 안 나감', '하나 사 둠 ㅋㅋ', '주말용으로 쟁여 놨음', '현관에 붙였더니 넓어 보임'])
    assert.ok(writer.findFakeReview(t).length, t);
  for (const t of ['찾아봤더니 이런 게 있네', '친구네 백일 선물 뭐 주지 하고 며칠째 검색만 함', '장바구니에 넣어 둠', '양치하자 했더니 입 꽉 다묾', '링크 저장해 놨음', '보자마자 찜함', '이걸로 정함'])
    assert.deepEqual(writer.findFakeReview(t), [], t);
  // 심사 비중: 자연스러움 35 · 후킹 20 (합 100)
  assert.deepEqual(writer.RUBRIC, { hook: 20, natural: 35, relevance: 15, click: 15, fresh: 10, trend: 5 });
  assert.equal(Object.values(writer.RUBRIC).reduce((a, b) => a + b, 0), 100);
  assert.equal(writer.CANDIDATES, 3);
  // 줄 맞춤: 검사만 할 땐(fit=false) 줄을 잘라 내지 않음 → 다듬기가 말을 줄여서 맞춤
  const long = '외출 준비할 때마다 현관에서 신발 찾느라 한참 서 있는 사람\n바닥에 신발이 다 늘어져 있으니까 발 디딜 데도 없고 매번 짜증 남\n벽에 붙이는 선반이 있었네\n신발이 위로 올라가니까 바닥이 다 보일 듯\n이번 주말엔 현관부터 정리함';
  const ctx = { shape: { lines: 3, max: 100, minLines: 2, maxLines: 4 }, tone: '스레드 썰체', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [] };
  const raw = writer.screenCandidate(long, ctx, { fit: false });
  assert.ok(raw.text === long && raw.shaped === null && raw.fatal.some((i) => i.code === 'POST_SHAPE_LENGTH'), JSON.stringify(raw.fatal));
  const cut = writer.screenCandidate(long, ctx);
  assert.equal(cut.shaped, 'server', '마지막 수단으로만 서버가 줄을 맞춤');
});

test('인물 이야기 (2026-12-13): 인물을 먼저 · 3~4줄(최대 4줄) · 써 봤을 땐 목격담, 안 써 봤을 땐 인물이 배경인 발견·고민 해결 · 목격담 표현 감지', () => {
  const humanize = require('../server/services/humanize');
  const hooks = require('../server/services/hooks');
  const writer = require('../server/services/writer');
  // 사용자가 준 예시 10개: 모두 인물이 첫 줄, 4줄, 100자 이내, 썰체 검사 통과
  assert.equal(hooks.CHARACTERS.length, 10);
  assert.equal(hooks.STORY_EXAMPLES.length, 13); // 지인 집·집들이 방문담 3개(2026-12-17) + 기존 10개
  for (const [i, e] of hooks.STORY_EXAMPLES.entries()) {
    assert.ok(humanize.detect(e, { tone: styleTone(i), actuallyUsed: true }).ok, e);
    assert.equal(e.split('\n').length, 4, e);
    assert.ok(e.replace(/\n/g, '').length <= 100, e);
    assert.ok(e.split('\n').every((l) => l.length <= 25), `한 줄은 한 호흡: ${e}`);
    assert.ok(hooks.CHARACTERS.some((c) => c.re.test(e.split('\n')[0] + e.split('\n')[1])), `인물이 앞쪽에 나옴: ${e}`);
  }
  // 지인 집·집들이 방문담(2026-12-17 사용자 지시)이 앞에 3개
  for (const e of hooks.STORY_EXAMPLES.slice(0, 3)) assert.ok(hooks.isHouseVisit(e), e);
  // 안 써 본 인물 예시: 인물은 배경, 목격담 없음 (썰체·경험 조작 검사 통과)
  assert.ok(hooks.NOT_USED_STORY_EXAMPLES.length >= 4);
  for (const [i, e] of hooks.NOT_USED_STORY_EXAMPLES.entries()) {
    assert.ok(humanize.detect(e, { tone: styleTone(i) }).ok, e);
    assert.deepEqual(writer.findFakeReview(e), [], e);
    const n = e.split('\n').length;
    assert.ok(n >= 4 && n <= 5 && e.replace(/\n/g, '').length <= 100, e);
  }
  // 목격담: 지인 집·지인 사용 장면은 이 글의 형식이 됐고(2026-12-16 사용자 요청), 내가 사서 쓴 것·내 물건으로 보이는 것만 탈락
  for (const t of ['이거 사서 써 봤는데 좋음', '집들이 온 친구가 감탄함', '거실에서 내 물건을 펼쳐 버림'])
    assert.ok(writer.findFakeReview(t).length, t);
  for (const t of ['인테리어 하는 친구 집에 놀러 갔다가\n거실 불빛이 예뻐서', '친구가 이거 보여줌', '이불 꺼내니까 먼지가 안 보임', '직장 동료한테 물어봤더니 다 쓴다고 함', '집들이 갔더니 이게 있음'])
    assert.deepEqual(writer.findFakeReview(t), [], t);
  // 인물 최근 사용: 첫 줄에서 인물을 찾아 다음 글에서 뺌
  assert.deepEqual(hooks.recentCharacters(['사촌이 놀러 왔는데', '옆집 사람이 꺼내길래', '아무 인물 없음']).sort(), ['사촌', '옆집 사는 사람'].sort());
  assert.deepEqual(hooks.recentCharacters(['오늘 날씨 좋네']), []);
  // 프롬프트: 써 봤을 땐 목격담 예시, 안 써 봤을 땐 배경 예시 + 금지 표현, 최근 인물은 빼기
  const used = hooks.storyPrompt({ actuallyUsed: true, seed: 0, avoid: ['사촌언니'] }).join('\n');
  assert.ok(used.includes('직접 써 봤거나 쓰는 걸 직접 본 상품') && used.includes('서로 다른 사람으로') && used.includes('사촌언니') && used.includes('최근'), used);
  assert.equal((used.match(/\[예시 \d\]/g) || []).length, 2);
  assert.ok(hooks.STORY_EXAMPLES.filter((e) => used.includes(e.split('\n').join(' ⏎ '))).length === 2 && !hooks.NOT_USED_STORY_EXAMPLES.some((e) => used.includes(e.split('\n').join(' ⏎ '))), '써 봤을 땐 사용자 예시만');
  assert.ok(!used.includes('"놀러 갔다가"'), '써 봤을 땐 목격담 금지 문구 없음');
  // 인물이 한 말을 "~다고 함"·"~이래"로 옮기면 전해 들은 말투로 탈락 → 두 모드 모두 말하듯 풀어 쓰라고 안내 (2026-12-13 운영 점검에서 3개 중 2개 탈락)
  const tip = (t) => t.includes('인물이 한 말은 "~다고 함"·"~이래"·"~다더라"로 옮기지 말고');
  assert.ok(tip(used) && tip(hooks.storyPrompt({ actuallyUsed: false, seed: 0 }).join('\n')), '인물 말은 풀어서');
  for (const t of ['허리 아프다고 맨날 그러시거든', '빨래 널 데가 없다고 투덜대거든', '선물 뭐 하냐고 물어봄']) assert.ok(humanize.detect(t, { tone: '스레드 썰체' }).ok, `안내 예시는 검사를 통과: ${t}`);
  for (const t of ['허리가 아프다고 함', '백일이 코앞이래', '좁아서 힘들다더라']) assert.ok(humanize.detect(t, { tone: '스레드 썰체' }).issues.some((i) => i.code === 'AI_HEARSAY'), `옮겨 적은 말은 계속 감지: ${t}`);
  const not = hooks.storyPrompt({ actuallyUsed: false, seed: 0 }).join('\n');
  assert.ok(not.includes('아직 안 써 봤어요') && not.includes('공정위') && not.includes('지인 집·지인이 쓰는 장면') && not.includes('"샀는데"') && not.includes('"써 보니"') && not.includes('보자마자 찜함'), not);
  assert.ok(hooks.NOT_USED_STORY_EXAMPLES.filter((e) => not.includes(e.split('\n').join(' ⏎ '))).length === 2 && !hooks.STORY_EXAMPLES.some((e) => not.includes(e.split('\n').join(' ⏎ '))), '안 써 봤을 땐 안 써 본 예시만(써 본 예시 섞지 않기)');
  assert.notEqual(hooks.storyPrompt({ seed: 0 }).join('\n'), hooks.storyPrompt({ seed: 1 }).join('\n'), '예시는 seed 로 돌려 가며');
  // 모바일 줄 수: 3~4줄이 아니면 소프트 안내(탈락 아님), 한 줄이 길면 안내. 4줄을 넘으면 본문 모양 검사에서 탈락(최대 4줄)
  const ctx = { shape: { lines: 3, max: 100, minLines: 2, maxLines: 4 }, tone: '스레드 썰체', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [], story: true };
  const two = writer.screenCandidate('시어머니 생신이 다음 주인데\n재료 넣고 돌리면 되는 전동 채칼을 발견함', ctx, { fit: false });
  assert.ok(two.soft.some((i) => i.code === 'LINES_PREF') && !two.fatal.length, JSON.stringify(two));
  const three = writer.screenCandidate('시어머니 생신이 다음 주인데\n채 써는 게 제일 힘들다고 하시거든\n재료 넣고 돌리면 되는 전동 채칼을 발견함', ctx, { fit: false });
  assert.ok(!three.soft.some((i) => i.code === 'LINES_PREF') && !three.fatal.length, '3줄도 보기 좋음: ' + JSON.stringify(three));
  const five = writer.screenCandidate('시어머니 생신이 다음 주인데\n채 써는 게 제일 힘들다고 하시거든\n재료 넣고 돌리면 되는\n전동 채칼을 발견함\n이건 선물 후보', ctx, { fit: false });
  assert.ok(five.fatal.some((i) => i.code === 'POST_SHAPE_LINES'), '5줄은 최대 4줄을 넘어 탈락');
  assert.equal(writer.screenCandidate('시어머니 생신이 다음 주인데\n채 써는 게 제일 힘들다고 하시거든\n재료 넣고 돌리면 되는\n전동 채칼을 발견함\n이건 선물 후보', ctx).text.split('\n').length, 4, '마지막 수단으로 서버가 4줄에 맞춤');
  const four = writer.screenCandidate(hooks.NOT_USED_STORY_EXAMPLES[3], ctx, { fit: false });
  assert.ok(!four.soft.some((i) => i.code === 'LINES_PREF') && !four.fatal.length, JSON.stringify(four));
  const wide = writer.screenCandidate('시어머니 생신이 다음 주인데 채 써는 게 제일 힘들다고 하시거든 매번 그래\n재료 넣고 돌리면 되는\n전동 채칼을 발견함\n이건 선물 후보', ctx, { fit: false });
  assert.ok(wide.soft.some((i) => i.code === 'LINE_LONG'), JSON.stringify(wide.soft));
  const off = writer.screenCandidate('시어머니 생신이 다음 주인데\n채 써는 게 힘들다고 하시거든\n전동 채칼을 발견함', { ...ctx, story: false }, { fit: false });
  assert.ok(!off.soft.some((i) => i.code === 'LINES_PREF'), '인물 이야기 형식이 아니면 줄 수 안내 없음');
});

test('보편적 공감 (2026-12-16 2차): 작성자 특징·타겟 단어 없이 · 인물·상황 예시도 보편적으로 · 지인 접점 시작은 탈락시키지 않음', () => {
  const hooks = require('../server/services/hooks');
  const writer = require('../server/services/writer');
  // 좁히는 말 감지: 주거형태·나이·직업·가족구성·타겟
  assert.deepEqual(writer.narrowWords('자취하는 30대 직장인'), ['자취', '30대', '직장인']);
  assert.deepEqual(writer.narrowWords('혼자 사는 사람이 원룸에서'), ['원룸', '혼자 사는']);
  assert.deepEqual(writer.narrowWords('설거지가 쌓였을 때 공간이 좁을 때'), [], '누구나 겪는 상황은 통과');
  assert.ok(writer.NARROW_WORDS.includes('엄마') && writer.NARROW_WORDS.includes('남편') && writer.NARROW_WORDS.includes('기숙사'), '가족구성·주거형태 단어 포함');
  // 인물 목록·예시도 보편적 (나이·성별·주거형태·직업·가족구성을 드러내지 않음)
  for (const e of [...hooks.STORY_EXAMPLES, ...hooks.NOT_USED_STORY_EXAMPLES]) assert.deepEqual(writer.narrowWords(e), [], e);
  for (const c of hooks.CHARACTERS) assert.deepEqual(writer.narrowWords(c.label), [], c.label);
  assert.ok(hooks.storyPrompt({ actuallyUsed: false, seed: 0 }).join('\n').includes('나이·성별·주거형태·직업을 한정하지 않는 보편적인 사람으로'), '인물도 보편적으로');
  // 서버 검사: 좁히는 말은 참고 경고(NARROW_TARGET, 탈락 아님) → 순위만 뒤로. 캐릭터를 직접 골랐거나 강조 포인트에 적은 말은 예외
  const ctx = { shape: { lines: 3, max: 100, minLines: 2, maxLines: 4 }, tone: '스레드 썰체', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [], story: true };
  const body = (first) => `${first}\n벽에 붙이는 선반이 있음\n바닥이 비어 보임\n이건 사야겠음`;
  const narrow = writer.screenCandidate(body('자취하는 사람 집에 갔더니'), ctx, { fit: false });
  assert.ok(narrow.soft.some((i) => i.code === 'NARROW_TARGET') && !narrow.fatal.some((i) => i.code === 'NARROW_TARGET'), JSON.stringify(narrow));
  assert.ok(!writer.screenCandidate(body('자취하는 사람 집에 갔더니'), { ...ctx, customPersona: true }, { fit: false }).soft.some((i) => i.code === 'NARROW_TARGET'), '캐릭터 설정을 켰으면 예외');
  assert.ok(!writer.screenCandidate(body('자취하는 사람 집에 갔더니'), { ...ctx, keyPoints: '자취하는 사람에게 좋은 선반' }, { fit: false }).soft.some((i) => i.code === 'NARROW_TARGET'), '강조 포인트에 직접 적은 말은 예외');
  // 지인 집·전문가 지인 집에서 본 이야기로 시작해도 가짜 리뷰로 탈락하지 않음 (2026-12-16 사용자 요청)
  for (const first of ['친구 집 갔더니', '이 분야 전문가 지인 집에 갔더니', '옆집 사는 사람 집에 갔더니']) {
    const s = writer.screenCandidate(body(first), ctx, { fit: false });
    assert.ok(!s.fatal.some((i) => i.code === 'FAKE_REVIEW_RISK'), `${first}: ${JSON.stringify(s.fatal)}`);
  }
  // 내가 사서 쓴 경험은 그대로 탈락
  assert.ok(writer.screenCandidate(body('친구 집 갔더니 샀는데 좋더라'), ctx, { fit: false }).fatal.some((i) => i.code === 'FAKE_REVIEW_RISK'), '내 구매·사용 경험은 계속 막음');
});

test('마지막 줄 클로징 후킹 (2026-12-14): 감상·설명으로 끝나면 약함 · 7가지 심리 · 써 본/안 써 본 예시 분리 · 반복 끝말 감지 · 참고 경고만(탈락 아님)', () => {
  const humanize = require('../server/services/humanize');
  const hooks = require('../server/services/hooks');
  const writer = require('../server/services/writer');
  const story = '옆집 엄마가 반찬 넣어 준다고 냉장고를 열었는데\n선반 바닥이 반짝반짝한 거야.\n뭘 깔아 놨나 봤더니 4개입 매트였음\n';
  // 사용자가 지적한 약한 마지막 줄(감상) · 특징 요약 vs 사용자가 준 개선 예시 10개
  assert.equal(hooks.closingWeak(`${story}우리 집 끈적한 선반이 갑자기 떠오름`), true);
  assert.equal(hooks.closingWeak('이렇게 작은데\n흡입력이 꽤 좋네.'), true);
  assert.equal(hooks.closingWeak('깔끔해 보이네'), true);
  assert.equal(hooks.closingLine(`${story}우리 집 끈적한 선반이 갑자기 떠오름`), '우리 집 끈적한 선반이 갑자기 떠오름');
  assert.equal(hooks.CLOSING_EXAMPLES.length, 10);
  for (const e of hooks.CLOSING_EXAMPLES) assert.equal(hooks.closingWeak(`${story}${e.ex}`), false, e.ex);
  for (const e of hooks.NOT_USED_CLOSING_EXAMPLES) assert.equal(hooks.closingWeak(`${story}${e.ex}`), false, e.ex);
  // 7가지 심리가 모두 있고, 두 예시 묶음이 7가지를 다 덮음
  assert.deepEqual(hooks.CLOSING_TYPES.map((t) => t.label), ['소유욕', '뒤늦은 발견', '사회적 비교', '불편함 해소', '감탄과 반전', '자기합리화', '궁금증']);
  for (const pool of [hooks.CLOSING_EXAMPLES, hooks.NOT_USED_CLOSING_EXAMPLES]) assert.deepEqual([...new Set(pool.map((e) => e.type))].sort(), hooks.CLOSING_TYPES.map((t) => t.id).sort());
  // 예시 자체도 우리 검사를 통과: 광고투·AI 상투어 없음, 안 써 본 예시는 써 본 척이 아님
  for (const [i, e] of hooks.CLOSING_EXAMPLES.entries()) assert.ok(humanize.detect(e.ex, { tone: styleTone(i) }).ok, `${e.ex}: ${JSON.stringify(humanize.detect(e.ex, { tone: styleTone(i) }).issues)}`);
  for (const [i, e] of hooks.NOT_USED_CLOSING_EXAMPLES.entries()) assert.ok(humanize.detect(e.ex, { tone: styleTone(i) }).ok, `${e.ex}: ${JSON.stringify(humanize.detect(e.ex, { tone: styleTone(i) }).issues)}`);
  for (const e of hooks.NOT_USED_CLOSING_EXAMPLES) assert.deepEqual(writer.findFakeReview(e.ex), [], e.ex);
  // 지시문: 써 봤을 땐 목격형 예시, 안 써 봤을 땐 바람·궁금함 예시 + 써 본 척 금지, 서로 다른 심리 3가지, 최근 마지막 줄 피하기
  const used = hooks.closingPrompt({ actuallyUsed: true, seed: 0 }).join('\n');
  const not = hooks.closingPrompt({ actuallyUsed: false, seed: 0, recent: ['여태 손으로 하던 나는 뭐냐고ㅋㅋ'] }).join('\n');
  const labelsIn = (t) => [...t.matchAll(/\((소유욕|뒤늦은 발견|사회적 비교|불편함 해소|감탄과 반전|자기합리화|궁금증)\) "/g)].map((m) => m[1]);
  assert.ok(used.includes('[마지막 줄 = 클로징 후킹]') && used.includes('나쁜 예: "~가 갑자기 떠오름"') && used.includes('꾸며낸 체험담') && !used.includes('"써 보니"·"샀더니" 없이'), used);
  assert.equal(hooks.CLOSING_EXAMPLES.filter((e) => used.includes(e.ex)).length, 3);
  assert.equal(new Set(labelsIn(used)).size, 3, '서로 다른 심리 3가지');
  assert.ok(not.includes('"써 보니"·"샀더니" 없이 바람·궁금함·아쉬움으로') && hooks.NOT_USED_CLOSING_EXAMPLES.filter((e) => not.includes(e.ex)).length === 3 && !hooks.CLOSING_EXAMPLES.some((e) => not.includes(e.ex)), not);
  assert.equal(new Set(labelsIn(not)).size, 3);
  assert.ok(not.includes('최근 글 마지막 줄과 같은 표현·끝말은 반복하지 않기: "여태 손으로 하던 나는 뭐냐고ㅋㅋ"') && !used.includes('최근 글 마지막 줄'), '최근 마지막 줄은 있을 때만');
  assert.notEqual(hooks.closingPrompt({ seed: 0 }).join('\n'), hooks.closingPrompt({ seed: 1 }).join('\n'), '예시는 상품마다 돌려 가며');
  assert.ok(hooks.closingPrompt({ register: 'haeyo' }).join('\n').includes('말투는 [작성자] 설정을 따르고'), '존댓말 설정이면 예시는 방식만');
  for (const sd of [0, 1, 2, 3, 4, 5, 6]) assert.equal(new Set(labelsIn(hooks.closingPrompt({ actuallyUsed: sd % 2 === 0, seed: sd }).join('\n'))).size, 3, `seed ${sd}`);
  // 서버 검사: 약한 마지막 줄은 참고 경고(CLOSING_WEAK)만 — 탈락시키지 않고 순위에서 뒤로. 포맷을 직접 고른 글(closing 꺼짐)엔 적용 안 함
  const ctx = { shape: { lines: 3, max: 100, minLines: 2, maxLines: 4 }, tone: '스레드 썰체', actuallyUsed: true, copyRefs: [], recentFirst: [], ownBodies: [], story: true, closing: true, recentClosings: [] };
  const weak = writer.screenCandidate(`${story}우리 집 끈적한 선반이 갑자기 떠오름`, ctx, { fit: false });
  assert.ok(weak.soft.some((i) => i.code === 'CLOSING_WEAK') && !weak.fatal.length, JSON.stringify(weak));
  const good = writer.screenCandidate(`${story}여태 선반 꺼내서 닦았던 나는 뭐냐고ㅋㅋ`, { ...ctx, copyRefs: [] }, { fit: false });
  assert.ok(!good.soft.some((i) => i.code === 'CLOSING_WEAK') && !good.fatal.length, JSON.stringify(good));
  assert.ok(!writer.screenCandidate(`${story}우리 집 끈적한 선반이 갑자기 떠오름`, { ...ctx, closing: false }, { fit: false }).soft.some((i) => i.code === 'CLOSING_WEAK'), '포맷 직접 선택 시 적용 안 함');
  // 예시 문장을 그대로 옮기면 베끼기(AI_COPY)로 탈락
  const refs = [...hooks.CLOSING_EXAMPLES, ...hooks.NOT_USED_CLOSING_EXAMPLES].map((e) => e.ex);
  assert.ok(writer.screenCandidate(`${story}${hooks.CLOSING_EXAMPLES[9].ex}.`, { ...ctx, copyRefs: refs }, { fit: false }).fatal.some((i) => i.code === 'AI_COPY'), '예시 문장 그대로는 탈락');
  // 같은 끝말·비슷한 마지막 줄 반복: 최근 글 마지막 줄과 비슷하거나, 최근 3개 중 2개와 같은 끝말이면 참고 경고
  const rep = (recent, line) => writer.screenCandidate(`${story}${line}`, { ...ctx, recentClosings: recent }, { fit: false }).soft.some((i) => i.code === 'CLOSING_REPEAT');
  assert.equal(rep(['여태 선반 꺼내서 닦았던 나는 뭐냐고ㅋㅋ'], '여태 선반 꺼내서 닦았던 나는 뭐냐고ㅋㅋ'), true, '같은 줄');
  assert.equal(rep(['이건 우리 집에도 당장 하나 두고 싶음', '냉장고 칸마다 깔고 싶음ㅋㅋ', '오늘 저녁은 뭐 먹지'], '이 매트는 진짜 갖고 싶음!'), true, '최근 3개 중 2개가 같은 끝말(~고 싶음)');
  assert.equal(rep(['이건 우리 집에도 당장 하나 두고 싶음', '오늘 저녁은 뭐 먹지', '주말엔 비 온대'], '이 매트는 진짜 갖고 싶음!'), false, '끝말이 한 번만 겹치면 괜찮음');
  assert.equal(rep(['오늘 저녁은 뭐 먹지'], '이런 건 대체 어디서 찾아내는 거임?'), false, '다른 마지막 줄');
  assert.equal(hooks.closingKey('이 매트는 진짜 갖고 싶음ㅋㅋ!'), '고싶음', 'ㅋㅋ·문장부호는 빼고 끝말');
});

test('강조할 포인트 (2026-12-14): 적은 말의 핵심 표현이 후보마다 들어가게 — 지시문 필수 조건 · 빠진 후보는 한 번 더 고쳐 넣기 · 그래도 빠지면 경고와 감점 · 그 줄의 전해 들은 투는 허용', async () => {
  const U = OWNER;
  // 핵심어 뽑기: 조사·서술어는 떼고 명사 위주 (사용자가 적은 실제 문장)
  assert.deepEqual(writer.keyTerms('재난 전문가가 가방에 꼭 넣어둔다는 이 것'), ['재난', '전문가', '가방']);
  assert.deepEqual(writer.keyTerms('혼자 논다, 집중력, 질리지 않음'), ['혼자', '집중력']);
  assert.deepEqual(writer.keyTerms(''), []);
  assert.deepEqual(writer.keyTerms('이 것 꼭'), []);
  // 빠짐 확인: 3개 이하면 전부 있어야 통과, 3글자 이상은 끝 글자 하나 빼고도 인정(집중력→집중)
  assert.deepEqual(writer.keyMissing('재난 전문가들은 가방에 이걸 넣어둔대', ['재난', '전문가', '가방']), []);
  assert.deepEqual(writer.keyMissing('전문가들은 가방에 이걸 넣어둔대', ['재난', '전문가', '가방']), ['재난']);
  assert.deepEqual(writer.keyMissing('혼자서도 집중이 잘 돼', ['혼자', '집중력']), []);
  assert.deepEqual(writer.keyMissing('아무 말', []), []);
  // 서버 검사: 빠지면 참고 경고(KEYPOINT_MISSING, 탈락 아님) · 사용자가 적은 말이 든 줄의 전해 들은 투는 허용, 다른 줄의 전해 들은 투는 그대로 탈락
  const ctx = { shape: { lines: 3, max: 100, minLines: 2, maxLines: 4 }, tone: '친근한 반말', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [], story: true, closing: false, keyTerms: ['재난', '전문가', '가방'] };
  const hear = '재난 전문가들은 가방에 꼭 넣어둔대\n나는 손전등 건전지가 항상 걱정이었음\n이런 건 하나쯤 있으면 마음이 놓일 듯';
  const withKey = writer.screenCandidate(hear, ctx, { fit: false });
  assert.ok(!withKey.fatal.some((i) => i.code === 'AI_HEARSAY') && !withKey.soft.some((i) => i.code === 'KEYPOINT_MISSING'), JSON.stringify(withKey));
  // 2026-12-17: 전해 들은 말투는 탈락이 아니라 경고(순위 감점) — 톤을 풀기 위해
  assert.ok(writer.screenCandidate(hear, { ...ctx, keyTerms: [] }, { fit: false }).issues.some((i) => i.code === 'AI_HEARSAY'), '강조 포인트가 없으면 전해 들은 투는 경고로 잡음');
  assert.ok(writer.screenCandidate(`${hear}\n주방 선반도 좋대`, ctx, { fit: false }).issues.some((i) => i.code === 'AI_HEARSAY'), '사용자 말이 없는 줄의 전해 들은 투도 경고');
  const lost = writer.screenCandidate('손전등 건전지가 항상 걱정이었음\n비상용 라디오가 하나 있으면 좋겠다 싶음\n집에 하나 두면 마음이 놓일 듯', ctx, { fit: false });
  assert.ok(lost.soft.some((i) => i.code === 'KEYPOINT_MISSING' && i.message.includes('재난·전문가·가방')) && !lost.fatal.some((i) => i.code === 'KEYPOINT_MISSING'), JSON.stringify(lost));

  // 글 작성: 사용자가 적은 말이 지시문·다듬기·심사에 전달되고, 빠진 후보는 한 번 더 고쳐 넣음
  db.run('UPDATE budget_ledger SET product_id = NULL WHERE product_id = ?', productId);
  creds.save(U, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const EXTRA = '재난 전문가가 가방에 꼭 넣어둔다는 이 것';
  const reply = (obj) => json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 2000, output_tokens: 500 } });
  const without = ['정전 나면 제일 무서운 게 깜깜한 거래서 걱정이었음\n손전등은 꼭 필요할 때 건전지가 없더라\n전기 없이 도는 라디오가 있다니 신기함', '캠핑 간다는 친구가 짐이 많아 고민이라 했음\n손으로 돌려 쓰는 비상 라디오가 있다니까\n불 켜지는 거면 나도 갖고 싶음', '등산 가는 엄마가 가방 무겁다고 맨날 투덜댐\n랜턴이랑 라디오를 따로 챙기느라 더 그런 거거든\n작은 거 하나로 끝나면 나도 갖고 싶음'];
  const withKey2 = ['재난 전문가 가방에 꼭 들어 있다는 그거 있잖아\n손으로 돌려서 충전하는 라디오라는데\n이건 우리 집에도 하나 있어야 할 듯', '재난 전문가가 가방에 꼭 넣는 게 뭔가 했더니\n돌려서 불도 켜지는 비상 라디오였음\n이런 건 하나쯤 두고 싶음', '재난 전문가들 가방에 이게 들어 있다니까\n전기 없어도 라디오가 나온다는 거지\n나도 현관에 하나 두고 싶네'];
  const run = async (polishFixes, writeTexts = without) => {
    const calls = { write: [], polish: [], judge: [] };
    const mk = mockFetch([
      [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
        const text = JSON.parse(o.body).messages[0].content;
        if (text.startsWith('Threads 쇼핑 게시물 본문')) { calls.write.push(text); return reply({ candidates: writeTexts.map((t, i) => ({ scene: `장면${i}`, angle: '각도', text: t, comment: '재난 대비 라디오 여기 있음' })), topic: '비상 라디오' }); }
        if (text.includes('[다듬을 후보]')) {
          calls.polish.push(text);
          const fix = polishFixes && text.includes('[꼭]');
          const rows = [...text.split('[다듬을 후보]')[1].matchAll(/^(\d+)\) (.*) \(\d+자\)$/gm)]; // 받은 후보만큼 돌려줌 (보정 단계는 빠진 후보만 옴)
          return reply({ items: rows.map((m) => ({ n: Number(m[1]), text: fix ? withKey2[Number(m[1]) - 1] : m[2].replace(/ ⏎ /g, '\n') })) });
        }
        if (text.includes('[본문 후보]')) {
          calls.judge.push(text);
          const block = text.split('[본문 후보]')[1].split('[첫 댓글 첫 줄 후보]');
          return reply({ posts: [...block[0].matchAll(/^(\d+)\) (.*)$/gm)].map((m) => ({ n: Number(m[1]), hook: 16, natural: 30, relevance: 13, click: 12, fresh: 8, trend: 3, fail: '', note: '' })), comments: [] });
        }
        return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'unexpected' } });
      }],
      [/generativelanguage\.googleapis\.com/, () => json(400, { error: { message: 'unexpected' } })],
    ]);
    try { return { d: await writer.generate(U, productId, { persona: { tone: '친근한 반말' }, extra: EXTRA }), calls }; } finally { mk.restore(); }
  };
  // 1) 처음엔 3개 다 빠졌지만 보정 한 번으로 모두 들어감
  const a = await run(true);
  const wp = a.calls.write[0];
  assert.ok(wp.includes(`[사용자 요청 — 5개 후보 모두 반드시 반영] "${EXTRA}"`) && wp.includes('핵심 표현(재난·전문가·가방)을 본문 안에 사용자가 적은 그대로 넣기'), wp);
  assert.ok(wp.includes('이 말이 든 줄은 "~다는"·"~대" 같은 전해 들은 투여도 괜찮아요(그 줄만 예외)'), '그 줄만 전해 들은 투 예외');
  assert.deepEqual([a.calls.write.length, a.calls.polish.length, a.calls.judge.length], [1, 1, 1], '작성 → 강조 포인트 보정 → 심사 (일반 다듬기는 부르지 않음)');
  assert.ok(a.calls.polish[0].includes('[꼭] 사용자가 적은 강조 포인트'), '보정 단계는 꼭');
  assert.ok(a.calls.judge[0].includes('[사용자가 직접 적은 강조 포인트') && a.calls.judge[0].includes('재난·전문가·가방') && a.calls.judge[0].includes('강조 포인트 빠짐'), '심사에도 알려 줌');
  assert.equal(a.d.candidates.length, 3);
  for (const c of a.d.candidates) assert.ok(c.text.includes('재난 전문가') && c.text.includes('가방') && !c.issues.some((m) => m.includes('강조할 포인트')), c.text + JSON.stringify(c.issues));
  assert.ok(a.d.post_text.includes('재난 전문가'), '고른 본문에도 들어 있음');
  // 2) 강조 포인트를 안 적으면 아무것도 바뀌지 않음 (지시문·다듬기 1번)
  const mk0 = mockFetch([
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => { const text = JSON.parse(o.body).messages[0].content; return text.startsWith('Threads 쇼핑 게시물 본문') ? (mk0.p = text, reply({ candidates: without.map((t, i) => ({ scene: `장면${i}`, angle: '각도', text: t, comment: '여기 있음' })), topic: 'x' })) : json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'stop' } }); }],
    [/generativelanguage\.googleapis\.com/, () => json(400, { error: { message: 'unexpected' } })],
  ]);
  try { await writer.generate(U, productId, { persona: { tone: '친근한 반말' } }); } finally { mk0.restore(); }
  assert.ok(!mk0.p.includes('[사용자 요청') && !mk0.p.includes('강조할 포인트'), '적지 않으면 지시문에 안 들어감');
  // 3) 보정으로도 못 고치면: 핵심 표현이 든 후보가 먼저 보이고, 빠진 후보는 경고 + 감점
  db.run('UPDATE budget_ledger SET product_id = NULL WHERE product_id = ?', productId);
  const mixed = [without[0], withKey2[1].replace('재난 전문가가', '재난 전문가들이'), without[2]];
  const b = await run(false, mixed);
  assert.equal(b.d.candidates[0].text.includes('재난 전문가'), true, '핵심 표현이 든 후보가 첫째');
  const miss = b.d.candidates.filter((c) => !c.text.includes('재난 전문가'));
  assert.equal(miss.length, 2, JSON.stringify(b.d.candidates.map((c) => [c.text, c.score, c.issues, c.ok])));
  for (const c of miss) assert.ok(c.issues.some((m) => m.includes('강조할 포인트가 빠졌어요: 재난·전문가')) && c.score === 82 - writer.KEY_PENALTY - writer.umsPenalty(c.text), JSON.stringify(c)); // 심사 점수 합계 82 · 강조 포인트 + 음슴체(2줄 이상) 감점
  assert.equal(b.d.candidates[0].score, 82 - writer.umsPenalty(b.d.candidates[0].text), '들어간 후보는 강조 포인트 감점 없음(음슴체 감점만)');
  assert.ok(b.d.human_check.issues.every((i) => i.code !== 'KEYPOINT_MISSING'), 'AI 느낌 검사 목록에는 섞지 않음');
  creds.remove(U, 'anthropic');
});

test('첫 댓글 링크는 1줄만 · 본문과 이어지는 댓글: 예전 3줄 링크 정리, "~네서 본" 목격 표현 감지, 예시 댓글 줄', () => {
  const writer = require('../server/services/writer');
  const link = 'https://link.coupang.com/a/jrIMB8a3jw';
  // 새 양식: 링크는 1줄 (사용자 예시: [광고] → 본문 이어받는 한 줄 → 링크 → 공정위 문구)
  const disc = settings.getSection('publishing').disclosure_text;
  const c = writer.buildComment({ title: '받침대', matched_candidate_id: null, affiliate: JSON.stringify({ shorten_url: link }) }, 1, { hook: '사촌언니네서 본 그 받침대 여기 있음', uses: [] });
  assert.equal(c, `[광고]\n사촌언니네서 본 그 받침대 여기 있음\n\n${link}\n\n${disc}`);
  assert.equal(writer.COMMENT_TEMPLATES[0].label.includes('링크 1줄'), true);
  // 예전에 저장된 3줄: 같은 링크 줄이 연달아 반복될 때만 1줄로 (다른 줄·떨어진 링크는 그대로)
  const old3 = `[광고]\n훅\n\n${link}\n${link}\n${link}\n\n${disc}`;
  assert.equal(writer.collapseLinkLines(old3), `[광고]\n훅\n\n${link}\n\n${disc}`);
  assert.equal(writer.collapseLinkLines(c), c);
  const two = `${link}\n다른 말\n${link}`;
  assert.equal(writer.collapseLinkLines(two), two, '떨어진 링크는 그대로');
  // 저장된 글감·아직 댓글을 달지 않은 예약 글만 정리 (이미 댓글이 달린 글은 그대로)
  const U = OWNER;
  const pid = Number(db.run("INSERT INTO products (owner_id, title, draft) VALUES (?, '링크 정리', ?)", U, JSON.stringify({ comment_text: old3, post_text: '본문' })).lastInsertRowid);
  const mkJob = (key, commentId) => Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, post_text, comment_text, comment_id, scheduled_at, dedupe_key, publication_status) VALUES (?,?, '본문', ?, ?, ?, ?, 'scheduled')", pid, U, old3, commentId, db.now(), key).lastInsertRowid);
  const pending = mkJob('links-pending', null); const done = mkJob('links-done', 'c1');
  const r = writer.cleanRepeatedLinks();
  assert.ok(r.drafts >= 1 && r.jobs >= 1, JSON.stringify(r));
  assert.equal(db.J(db.one('SELECT draft FROM products WHERE id = ?', pid).draft, {}).comment_text, `[광고]\n훅\n\n${link}\n\n${disc}`);
  assert.equal(db.one('SELECT comment_text FROM publication_jobs WHERE id = ?', pending).comment_text, `[광고]\n훅\n\n${link}\n\n${disc}`, '예약 글의 댓글도 1줄');
  assert.equal(db.one('SELECT comment_text FROM publication_jobs WHERE id = ?', done).comment_text, old3, '이미 댓글을 단 글은 그대로');
  assert.deepEqual(writer.cleanRepeatedLinks(), { drafts: 0, jobs: 0 }, '여러 번 돌려도 결과가 같음');
  // 본문과 이어지는 댓글 첫 줄: 써 봤을 땐 본 걸 이어받고, 안 써 봤을 땐 "~네서 본" 같은 본 경험은 탈락
  assert.ok(writer.findFakeReview('사촌 집에서 본 그 받침대 여기 있음').length === 0, '지인 집에서 본 장면은 이제 통과(2026-12-16 사용자 요청)');
  assert.deepEqual(writer.findFakeReview('친구 집에서 본 그 받침대 여기 있음'), []);
  for (const t of ['선물 고르다 찾은 그 전동솔 여기 있음', '영상에서 본 그 제품 여기 있음', '집들이 선물로 찜한 그거 여기 있음'])
    assert.deepEqual(writer.findFakeReview(t), [], t);
  for (const [mode, byRegister] of Object.entries(writer.COMMENT_PAIR_EX)) {
    for (const [reg, t] of Object.entries(byRegister)) {
      const tone = reg === 'haeyo' ? '다정한 존댓말' : reg === 'plain' ? '정보체' : '스레드 썰체';
      assert.ok(writer.screenCommentHook(t, { tone, actuallyUsed: mode === 'used' }).ok, `${mode}/${reg}: ${t}`);
      assert.ok([...t].length <= 30, t);
    }
  }
  assert.ok(!writer.screenCommentHook('내가 사서 써 봤는데 좋은 그 받침대 여기 있음', { tone: '스레드 썰체', actuallyUsed: false }).ok, '안 써 본 상품에 써 본 경험을 말한 댓글은 검사 경고');
});

test('이미지 역할: 1장 후킹 장면 / 2장 실사용 느낌 지시, 작업별 모델 선택', () => {
  const analysisSvc = require('../server/services/analysis');
  const planner = require('../server/services/planner');
  const c = { scene: 'On a beige blanket with autumn leaves', image_guide: 'g' };
  const hook = analysisSvc.buildImagePrompt({ product_name: '하네스' }, null, c, 'hook');
  const usage = analysisSvc.buildImagePrompt({ product_name: '하네스' }, null, c, 'usage');
  assert.ok(hook.includes('hook image') && hook.includes('autumn leaves'));
  assert.ok(usage.includes('real-use review photo') && !usage.includes('autumn leaves'));
  assert.ok(usage.includes('Preserve') && hook.includes('Preserve'), '두 장 모두 상품 보존');
  assert.equal(settings.DEFAULTS.production.default_image_count, 1, '서비스 기본 1장(후킹, 비용 절감)');
  const o = planner.normalizeOptions({ ai_image: true, image_count: 2, image_model: 'fal-ai/flux-pro/kontext' });
  assert.equal(o.image_model, 'fal-ai/flux-pro/kontext');
  const plan = production.previewPlan(OWNER, productId, { ai_image: true, image_count: 2, image_model: 'fal-ai/flux-pro/kontext' });
  assert.deepEqual(plan.ai_images.map((x) => x.purpose), ['후킹 이미지', '실사용 느낌 사진']);
  assert.equal(plan.ai_images[0].model_id, 'fal-ai/flux-pro/kontext', '고른 모델로 ① 후킹');
  assert.ok(plan.estimate.within_cap, '상한(테스트 100원)에 맞춰 ②는 필요 시 가성비 모델로');
});

test('이미지 생성이 콘텐츠 필터에 걸리면 장면 연출 없이 1회 다시 생성', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '필터 테스트', 'produce')", OWNER).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'cp-ref.jpg', 'gray'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'cp-1', 250, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [] })).lastInsertRowid);
  const sid = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'pending', '{}')", jid).lastInsertRowid);
  const prompts = [];
  let results = 0;
  const mk = apiMock([
    [(u, o) => /queue\.fal\.run\/fal-ai\/gpt-image-1\.5\/edit$/.test(u) && o.method === 'POST', (u, o) => { prompts.push(JSON.parse(o.body).prompt); return json(200, { request_id: `cp-${prompts.length}`, status_url: `https://queue.fal.run/x/requests/cp-${prompts.length}/status`, response_url: `https://queue.fal.run/x/requests/cp-${prompts.length}` }); }],
    [/requests\/cp-\d\/status/, () => json(200, { status: 'COMPLETED' })],
    [/requests\/cp-\d$/, () => (++results === 1
      ? json(422, { detail: [{ loc: ['body', 'prompt'], msg: 'The content could not be processed because it contained material flagged by a content check' }] })
      : json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] }))],
  ]);
  for (let i = 0; i < 4; i++) await production.advance(jid);
  mk.restore();
  const sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
  assert.equal(prompts.length, 2, '1회 재생성');
  assert.ok(sc.generated_asset_id, JSON.stringify(sc));
  assert.ok(!prompts[1].includes('real-use review photo') && !prompts[1].includes('hook image') && prompts[1].includes('Preserve'), '재시도는 장면·역할 연출 없는 기본 지시문');
});

test('스레드 한도 기본 500원·video_cap_krw가 더 높으면 함께 올라감', () => {
  const budget = require('../server/services/budget');
  const prev = settings.getSection('budget');
  try {
    assert.equal(settings.DEFAULTS.budget.thread_cap_krw, 500, '기본 최저값 500원');
    settings.saveSection('budget', { thread_cap_krw: 500, video_cap_krw: 500 });
    assert.equal(budget.threadCap(null, { count: 0 }), 500, '이미지 없어도 기본 500원');
    settings.saveSection('budget', { thread_cap_krw: 250, video_cap_krw: 500 });
    assert.equal(budget.threadCap(null, { count: 0 }), 500, '제작 1건 상한 500원이 더 높으면 스레드 한도도 500원');
    settings.saveSection('budget', { thread_cap_krw: 250, video_cap_krw: 400 });
    assert.equal(budget.threadCap(null, { count: 0 }), 400, 'video_cap_krw가 최저값보다 높으면 그만큼 보장');
  } finally {
    settings.saveSection('budget', { thread_cap_krw: prev.thread_cap_krw, video_cap_krw: prev.video_cap_krw });
  }
});

test('스레드 1개 총비용 상한 = 이미지 외 비용 + 장수 × 3회 시도: 이미지 계획·예약·글 작성 모두 남은 금액 안에서만', async () => {
  const budget = require('../server/services/budget');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '상한 테스트', 'produce')", OWNER).lastInsertRowid);
  const per = budget.imageAttemptKrw('fal-ai/flux-2-pro/edit');
  assert.ok(per >= 85 && per <= 95, `1회 시도(생성·저장·검수) ${per}원`);
  assert.equal(budget.imageAttempts(), 3, '이미지 1장당 최대 3회 시도');
  const F = 'fal-ai/flux-2-pro/edit';
  const cap1 = budget.threadCap(pid, { count: 1, modelId: F });
  assert.equal(cap1, Math.ceil((60 + 3 * per) / 10) * 10, '1장 × 3회 시도');
  assert.ok(cap1 >= 3 * per + 35 + 10, `3회 시도 + 글 35원 + 분석 10원이 들어감 (${cap1}원)`);
  assert.equal(budget.threadCap(pid, { count: 2, modelId: F }), Math.ceil((60 + 6 * per) / 10) * 10, '2장이면 2장 × 3회');
  // 상품의 마지막 제작 옵션(장수·모델) 기준
  products.patch(OWNER, pid, { options: { ai_image: true, image_count: 1, image_model: F } });
  assert.equal(budget.threadCap(pid), cap1);
  assert.equal(budget.productSpent(pid).cap, cap1, '화면의 "이 스레드 비용 ○원 / ○원"도 같은 상한');
  assert.equal(budget.threadCap(null, { count: 0 }), 250, '이미지 없으면 운영자 최저값(250원)');
  assert.equal(budget.threadCap(pid, { count: 0 }), cap1, '이미 만든 장수 기준 상한은 줄지 않음');
  settings.saveSection('budget', { thread_cap_krw: 999 });
  assert.equal(budget.threadCap(null, { count: 0 }), 999, '운영자 최저값은 999원까지 그대로 반영');
  settings.saveSection('budget', { thread_cap_krw: 5000 });
  assert.equal(budget.threadCap(null, { count: 0 }), budget.MAX_THREAD_CAP_KRW, '최대 1500원으로 제한');
  settings.saveSection('budget', { thread_cap_krw: 250 });
  // 상한 근처까지 쓴 상품: 남은 20원 → 이미지 제작 불가, 글은 저가 모델로
  budget.recordSpent({ ownerId: OWNER, productId: pid, provider: 'fal', modelId: 'x', krw: cap1 - 20, note: '테스트' });
  const ps = budget.productSpent(pid);
  assert.equal(ps.remaining, 20);
  assert.equal(ps.attempts, 3);
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw) VALUES (?, ?, '{}', 'cap-1', 1000)", OWNER, pid).lastInsertRowid);
  const item = budget.estimate({ aiImages: [{ model_id: 'fal-ai/flux-2-pro/edit' }] }).items[0];
  assert.throws(() => budget.reserve({ ownerId: OWNER, jobId: jid, item, capKrw: 1000 }), (e) => e.code === 'BUDGET_EXCEEDED' && e.message.includes(`${cap1}원`), '스레드 상한 초과 예약 거부');
});

test('상품 실물 확인: 상자·포장만 보이거나 사진 없는 글은 핫 TOP5·인기 탭에서 제외', async () => {
  const U = 780;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'view@x.co', 'v', 'x', 'member')", U);
  const png = makeImage(dir, 'view.png', 'blue');
  const ins = (i, { media, h = 2, likes = 300 }) => Number(db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, reply_count, repost_count,
       is_shopping, shopping_signals, status, reject_reasons, provider, item_type) VALUES (?,?,?,?,?,?,?,?,5,1,1,'["쿠팡"]','accepted','[]','tikhub','product')`,
    U, `v${i}`, `v${i}`, `냄비 손잡이 쿠팡 ${i}`, JSON.stringify(media), new Date(Date.now() - 7 * 86400000 - h * 3600000).toISOString(), db.now(), likes).lastInsertRowid);
  const shown = ins(1, { media: [{ type: 'image', url: 'https://cdn.example/shown.jpg' }] });
  const boxed = ins(2, { media: [{ type: 'image', url: 'https://cdn.example/box.jpg' }], likes: 900 });
  const vid = ins(3, { media: [{ type: 'video', url: 'https://cdn.example/v.mp4', thumb: 'https://cdn.example/vthumb.jpg' }] });
  const textOnly = ins(4, { media: [], likes: 2000 });
  const broken = ins(5, { media: [{ type: 'image', url: 'https://cdn.example/404.jpg' }] });
  creds.save(U, 'gemini', { api_key: 'g-test-key-0123456789' });
  let calls = 0;
  let images = 0;
  const mk = mockFetch([
    [/cdn\.example\/404/, () => json(404, { error: 'gone' })],
    [/cdn\.example\//, () => new Response(png, { status: 200, headers: { 'content-type': 'image/png' } })],
    [/generateContent/, (u, o) => {
      calls++;
      const parts = JSON.parse(o.body).contents[0].parts;
      images += parts.filter((p) => p.inlineData).length;
      const ids = parts.map((p) => p.text?.match(/\[게시물 (\d+)\]/)?.[1]).filter(Boolean).map(Number);
      return geminiReply({ items: ids.map((id) => ({ id, view: id === boxed ? 'packaging' : 'visible' })) });
    }],
  ]);
  const hot = (await collector.hotPicks(U, 5)).map((x) => x.id);
  mk.restore();
  const view = (id) => db.one('SELECT product_view FROM threads_posts WHERE id = ?', id).product_view;
  assert.equal(view(boxed), 'packaging');
  assert.equal(view(shown), 'visible');
  assert.equal(view(vid), 'visible', '영상은 썸네일로 확인');
  assert.equal(view(textOnly), 'no_image');
  assert.equal(view(broken), 'unavailable');
  assert.equal(calls, 1, '여러 글을 한 번에 확인');
  assert.equal(images, 3);
  assert.deepEqual(hot.sort(), [shown, vid].sort(), '실물 보이는 글만 추천');
  const s = collector.search(U, { days: 14, likes: 0 });
  assert.deepEqual(s.items.map((x) => x.id).sort(), [shown, vid].sort());
  assert.equal(s.visual.hidden, 3, '상자·사진 없음·불러오기 실패 제외 수');
  // 다시 불러도 확인한 글은 재호출하지 않음
  const mk2 = mockFetch([[/generateContent/, () => { calls++; return geminiReply({ items: [] }); }]]);
  await collector.hotPicks(U, 5);
  mk2.restore();
  assert.equal(calls, 1);
  assert.ok(db.one("SELECT COUNT(*) AS c FROM budget_ledger WHERE owner_id = ? AND note LIKE '인기 글 상품 실물 확인%'", U).c === 1);
  creds.remove(U, 'gemini');
});

test('쿠팡 상품 사진이 상자 모습이면 선택·제작 불가 (다음 단계로 진행 안 됨)', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title) VALUES (?, '상자 사진 테스트')", OWNER).lastInsertRowid);
  const ins = (code, image) => Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, image, verdict, score) VALUES (?, ?, ?, ?, 'review', 50)", pid, code, `후보 ${code}`, image).lastInsertRowid);
  const box = ins('901', 'https://img/box.jpg');
  const ok = ins('902', 'https://img/real.jpg');
  const noimg = ins('903', null);
  const png = makeImage(dir, 'boxcheck.png', 'gray');
  let calls = 0;
  const mk = mockFetch([
    [/^https:\/\/img\//, () => bin(png, 'image/png')],
    [/generateContent/, (u, o) => {
      calls++;
      const ids = JSON.parse(o.body).contents[0].parts.map((x) => x.text?.match(/\[상품 (\d+)\]/)?.[1]).filter(Boolean).map(Number);
      return geminiReply({ items: ids.map((id) => ({ id, view: id === box ? 'packaging' : 'visible' })) });
    }],
  ]);
  await assert.rejects(() => matching.confirmMatch(OWNER, pid, box), (e) => e.code === 'COUPANG_NO_PRODUCT_VIEW' && /상자/.test(e.message));
  await assert.rejects(() => matching.confirmMatch(OWNER, pid, noimg), (e) => e.code === 'COUPANG_NO_PRODUCT_VIEW' && /사진이 없어/.test(e.message));
  const p = await matching.confirmMatch(OWNER, pid, ok);
  mk.restore();
  assert.equal(p.matched_candidate_id, ok);
  assert.equal(calls, 2, '확인 전 후보는 선택할 때 확인 (사진 없는 후보는 호출 없음)');
  const view = (id) => db.one('SELECT image_view FROM coupang_candidates WHERE id = ?', id).image_view;
  assert.equal(view(box), 'packaging'); assert.equal(view(ok), 'visible'); assert.equal(view(noimg), 'no_image');
  // 예전에 상자 사진 상품이 이미 연결돼 있으면 제작 계획에서 막힘
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', box, pid);
  const planner = require('../server/services/planner');
  let blocked;
  try { blocked = planner.build({ ownerId: OWNER, productId: pid, rawOptions: { ai_image: false } }).blockers; } catch (e) { blocked = [{ code: e.code }]; }
  assert.ok(blocked.some((b) => b.code === 'COUPANG_NO_PRODUCT_VIEW'), JSON.stringify(blocked));
});

test('쿠팡 검색어: 본문 첫 줄(후킹 문장)이 아니라 본문·사진에서 식별한 상품명 사용 + 관련 없으면 다음 검색어', async () => {
  const U = 781;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'q@x.co', 'q', 'x', 'member')", U);
  const text = '자다가 코 건조해서 코피 난 적 있지?\n가습기 켰는데 유독 침대옆만 건조하다거나.\n오늘 추천템 ✅루메나 H3X 무선가습기 유명템이지만 써보고 너무 좋아서';
  const postId = Number(db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, is_shopping, status, provider, item_type, product_view)
     VALUES (?, 'q1', 'yc', ?, ?, ?, ?, 22, 1, 'accepted', 'tikhub', 'product', 'visible')`, U, text, JSON.stringify([{ type: 'image', url: 'https://cdn.example/humid.jpg' }]), db.now(), db.now()).lastInsertRowid);
  const p = products.createFromPost(U, postId);
  assert.equal(p.title, '자다가 코 건조해서 코피 난 적 있지?');
  creds.save(U, 'gemini', { api_key: 'g-test-key-0123456789' });
  creds.save(U, 'coupang', { access_key: 'ak-test', secret_key: 'sk-test' });
  const png = makeImage(dir, 'humid.png', 'white');
  const searched = [];
  let sawImage = false;
  const mk = mockFetch([
    [/cdn\.example\/humid/, () => bin(png, 'image/png')],
    [/products\/search/, (u) => {
      const kw = new URL(u).searchParams.get('keyword');
      searched.push(kw);
      const data = kw.includes('H3X')
        ? [{ productId: 11, productName: '[대전] 아쿠아리움 입장권', productPrice: 13900, productImage: 'https://img/aq.jpg', productUrl: 'https://link.coupang.com/re/a' }]
        : [{ productId: 12, productName: '루메나 무선 가습기 H3X 그레이', productPrice: 39900, productImage: 'https://img/hm.jpg', productUrl: 'https://link.coupang.com/re/b' }];
      return json(200, { rCode: '0', data: { productData: data } });
    }],
    [/generateContent/, (u, o) => {
      const parts = JSON.parse(o.body).contents[0].parts;
      const t = parts[0].text || '';
      if (t.includes('실제 상품을 식별')) {
        sawImage = parts.some((x) => x.inlineData);
        assert.ok(t.includes('루메나 H3X'), '본문 전체 전달');
        return geminiReply({ product_name: '루메나 H3X 무선 가습기', brand: '루메나', model: 'H3X', spec: '', color: '', shape: '', category: '무선 가습기', search_queries: ['루메나 H3X 무선가습기', '루메나 가습기'] });
      }
      const ids = parts.map((x) => x.text?.match(/\[상품 (\d+)\]/)?.[1]).filter(Boolean).map(Number);
      return geminiReply({ items: ids.map((id) => ({ id, view: 'visible' })) });
    }],
  ]);
  const r = await matching.searchCandidates(U, p.id, '자다가 코 건조해서 코피 난 적 있지?');
  mk.restore();
  assert.ok(sawImage, '스레드 사진도 식별에 사용');
  assert.deepEqual(searched, ['루메나 H3X 무선가습기', '루메나 가습기'], '첫 결과가 엉뚱하면 다음 검색어로 한 번 더');
  assert.equal(r.query, '루메나 가습기');
  assert.deepEqual(r.candidates.map((c) => c.coupang_product_id), ['12'], '엉뚱한 후보는 남기지 않음');
  assert.equal(r.candidates[0].verdict, 'same');
  assert.equal(products.getOwned(p.id, U).title, '루메나 H3X 무선 가습기', '제목도 실제 상품명으로');
  assert.deepEqual(matching.cleanQueries(['✅루메나 H3X!', '자다가 코 건조해서 코피 난 적 있지 정말 너무 힘들었어', '루메나 h3x']), ['루메나 H3X']);

  // 이미 고른 쿠팡 상품은 다시 검색해도 후보로 또 나오지 않음 (선택 상품 1건 + 다른 상품만)
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', r.candidates[0].id, p.id);
  let only = true;
  const mk2 = mockFetch([
    [/products\/search/, () => json(200, { rCode: '0', data: { productData: [
      { productId: 12, productName: '루메나 무선 가습기 H3X 그레이', productPrice: 39900, productImage: 'https://img/hm.jpg', productUrl: 'https://link.coupang.com/re/b' },
      ...(only ? [] : [{ productId: 13, productName: '루메나 무선 가습기 H3X 화이트', productPrice: 41900, productImage: 'https://img/hw.jpg', productUrl: 'https://link.coupang.com/re/c' }]),
    ] } })],
    [/generateContent/, (u, o) => geminiReply({ items: JSON.parse(o.body).contents[0].parts.map((x) => x.text?.match(/\[상품 (\d+)\]/)?.[1]).filter(Boolean).map((id) => ({ id: Number(id), view: 'visible' })) })],
  ]);
  await assert.rejects(() => matching.searchCandidates(U, p.id, '루메나 가습기'), (e) => e.code === 'COUPANG_NO_RESULT' && /선택한 상품 말고는/.test(e.message));
  only = false;
  db.run('DELETE FROM coupang_search_cache'); // 같은 검색어는 6시간 캐시 → 쿠팡 결과가 바뀐 상황을 보려고 비움
  const r2 = await matching.searchCandidates(U, p.id, '루메나 가습기');
  mk2.restore();
  assert.deepEqual(r2.candidates.map((c) => c.coupang_product_id).sort(), ['12', '13'], '선택한 상품은 한 번만');
  assert.equal(products.getOwned(p.id, U).matched_candidate_id, r.candidates[0].id, '선택은 그대로 유지');
  creds.remove(U, 'gemini'); creds.remove(U, 'coupang');
});

test('Threads 다중 계정: 로그인 1개에 계정 여러 개 연결, 고른 계정의 토큰으로 게시', async () => {
  const accounts = require('../server/services/accounts');
  const U = 790;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'multi@x.co', 'm', 'x', 'member')", U);
  const T1 = `TH${'a'.repeat(60)}`; const T2 = `TH${'b'.repeat(60)}`;
  const users = { [T1]: { id: '111', username: 'shop.one' }, [T2]: { id: '222', username: 'daily.two' } };
  const calls = [];
  const mk = mockFetch([[/graph\.threads\.net/, (u, o) => {
    const url = new URL(u);
    const tok = url.searchParams.get('access_token');
    calls.push({ path: url.pathname, tok, method: o.method || 'GET', text: url.searchParams.get('text') });
    if (url.pathname.endsWith('/me')) return users[tok] ? json(200, users[tok]) : json(400, { error: { code: 190, message: 'Invalid OAuth access token' } });
    if (url.pathname.endsWith('/threads')) return json(200, { id: `c-${tok.slice(2, 3)}` });
    if (url.pathname.endsWith('/threads_publish')) return json(200, { id: `p-${tok.slice(2, 3)}` });
    if (/\/p-/.test(url.pathname)) return json(200, { id: 'p', permalink: 'https://www.threads.com/@x/post/abc' });
    return json(200, { id: 'x', status: 'FINISHED' });
  }]]);
  const a1 = await accounts.add(U, { access_token: T1 });
  const a2 = await accounts.add(U, { access_token: T2, label: '일상 계정' });
  assert.equal(a1.is_default, true, '첫 계정이 기본');
  assert.equal(a2.is_default, false);
  assert.equal(a2.display, '일상 계정');
  const again = await accounts.add(U, { access_token: T1, label: '쇼핑' });
  assert.equal(again.id, a1.id, '같은 계정은 토큰·이름만 갱신');
  assert.equal(accounts.list(U).length, 2);
  await assert.rejects(() => accounts.add(U, { access_token: `TH${'z'.repeat(60)}` }), (e) => e.code === 'PROVIDER_AUTH_FAILED');
  assert.throws(() => accounts.getOwned(OWNER, a2.id), (e) => e.code === 'NOT_FOUND', '다른 회원의 계정은 못 씀');
  // 쇼핑글: 두 번째 계정으로 텍스트 게시
  const pid = Number(db.run("INSERT INTO products (owner_id, title, affiliate) VALUES (?, '다중 계정 상품', ?)", U, JSON.stringify({ shorten_url: 'https://link.coupang.com/a/M1' })).lastInsertRowid);
  const disc = settings.getSection('publishing').disclosure_text;
  const pub = publisher.schedule(U, pid, { post_text: '정리 고민 끝난 이야기', comment_text: `[광고] ${disc}\nhttps://link.coupang.com/a/M1`, account_id: a2.id });
  assert.equal(pub.account_id, a2.id);
  const W = { ...publisher.COMMENT };
  Object.assign(publisher.COMMENT, { waitMs: 0, checkMs: 0 });
  await publisher.process(pub.id); // 본문 게시 → 댓글 컨테이너
  await publisher.process(pub.id); // 댓글 컨테이너 처리 확인 → 댓글 게시
  Object.assign(publisher.COMMENT, W);
  const done = publisher.getOwned(U, pub.id);
  assert.equal(done.publication_status, 'published', JSON.stringify(done));
  const posting = calls.filter((c) => c.method === 'POST');
  assert.ok(posting.length >= 3 && posting.every((c) => c.tok === T2), '본문·댓글 모두 고른 계정 토큰으로');
  assert.ok(posting.some((c) => c.path.includes('/222/threads')), '고른 계정의 사용자 ID로 게시');
  assert.equal(publisher.list(U)[0].account_username, 'daily.two');
  // 계정을 고르지 않으면 기본 계정
  const pub2 = publisher.schedule(U, pid, { post_text: '다른 글', comment_text: `[광고] ${disc}\nhttps://link.coupang.com/a/M1` });
  assert.equal(pub2.account_id, a1.id);
  publisher.cancel(U, pub2.id);
  // 기본 계정 바꾸기 / 예약이 있는 계정은 삭제 막기
  accounts.update(U, a2.id, { is_default: true });
  assert.equal(accounts.list(U)[0].id, a2.id);
  const pub3 = publisher.schedule(U, pid, { post_text: '예약 글', comment_text: `[광고] ${disc}\nhttps://link.coupang.com/a/M1`, account_id: a1.id, scheduled_at: new Date(Date.now() + 86400000).toISOString() });
  assert.throws(() => accounts.remove(U, a1.id), (e) => e.code === 'CONFLICT');
  publisher.cancel(U, pub3.id);
  assert.equal(accounts.remove(U, a1.id).length, 1);
  mk.restore();
});

test('자동 일상글: 요일·시간(KST) 스케줄 → 글 생성(반응 구걸 문구 차단) → 고른 계정으로 발행 / 승인 모드', async () => {
  const accounts = require('../server/services/accounts');
  const daily = require('../server/services/daily');
  const U = 791;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'daily@x.co', 'd', 'x', 'member')", U);
  const TK = `TH${'d'.repeat(60)}`;
  let published = [];
  let gen = 0;
  const mk = mockFetch([
    [/graph\.threads\.net/, (u, o) => {
      const url = new URL(u);
      if (url.pathname.endsWith('/me')) return json(200, { id: '333', username: 'my.daily' });
      if (url.pathname.endsWith('/threads')) { published.push({ text: url.searchParams.get('text'), tok: url.searchParams.get('access_token') }); return json(200, { id: 'dc1' }); }
      if (url.pathname.endsWith('/threads_publish')) return json(200, { id: 'dp1' });
      return json(200, { id: 'dp1', permalink: 'https://www.threads.com/@my.daily/post/d1' });
    }],
    [/generateContent/, (u, o) => {
      gen++;
      const t = JSON.parse(o.body).contents[0].parts[0].text;
      assert.ok(t.includes('일상글') && t.includes('형식:') && t.includes('주제:'));
      // 첫 초안은 반응 구걸 문구 → 다시 쓰기 요청이 와야 함
      if (!t.includes('초안의 문제를 고쳐')) return geminiReply({ post_text: '퇴근하고 라면 끓였는데\n물 조절 또 실패함\n좋아요 눌러줘', topic: '야식' });
      return geminiReply({ post_text: '퇴근하고 라면 끓였는데\n물 조절 또 실패함\n다들 물 몇 컵 넣어?', topic: '야식' });
    }],
  ]);
  creds.save(U, 'gemini', { api_key: 'g-test-key-0123456789' });
  const acc = await accounts.add(U, { access_token: TK });
  // KST 시간 계산: 지금 기준 1시간 뒤(KST) 슬롯
  const now = Date.now();
  const kst = new Date(now + 9 * 3600000 + 3600000);
  const hhmm = `${String(kst.getUTCHours()).padStart(2, '0')}:${String(kst.getUTCMinutes()).padStart(2, '0')}`;
  assert.throws(() => daily.createSchedule(U, { account_id: acc.id, days: [], times: [hhmm] }), (e) => e.code === 'VALIDATION');
  assert.throws(() => daily.createSchedule(U, { account_id: acc.id, days: [1], times: ['25:00'] }), (e) => e.code === 'VALIDATION');
  const s = daily.createSchedule(U, { account_id: acc.id, days: [kst.getUTCDay()], times: [hhmm], jitter_min: 0, topics: '야식, 퇴근', tone: 'casual', mode: 'auto' });
  const slots = daily.upcomingSlots(s, now, 30);
  assert.equal(slots.length, 1);
  assert.ok(Math.abs(slots[0].at - (now + 3600000)) < 61000, 'KST 시각을 UTC로 정확히 변환');
  // 아직 20분 전이 아니면 글을 쓰지 않음
  await daily.tick(now);
  assert.equal(gen, 0);
  const row = db.one('SELECT * FROM daily_posts WHERE schedule_id = ?', s.id);
  assert.equal(row.status, 'pending');
  // 발행 15분 전 → 생성, 발행 시각 → 게시
  await daily.tick(now + 45 * 60000);
  let p = db.one('SELECT * FROM daily_posts WHERE id = ?', row.id);
  assert.equal(p.status, 'scheduled', p.last_error_message || '');
  assert.equal(gen, 2, '반응 구걸 문구가 있어 1회 다시 씀');
  assert.ok(!/좋아요 눌러/.test(p.post_text));
  assert.ok(!/https?:|#/.test(p.post_text), '링크·해시태그 없음');
  await daily.tick(now + 61 * 60000);
  p = db.one('SELECT * FROM daily_posts WHERE id = ?', row.id);
  assert.equal(p.status, 'published');
  assert.equal(p.permalink, 'https://www.threads.com/@my.daily/post/d1');
  assert.equal(published.length, 1);
  assert.equal(published[0].tok, TK, '스케줄의 계정 토큰으로 발행');
  await daily.tick(now + 62 * 60000);
  assert.equal(published.length, 1, '같은 슬롯은 한 번만');
  // 승인 모드: 미리 써두고 승인한 글만 발행
  daily.updateSchedule(U, s.id, { mode: 'review', days: [0, 1, 2, 3, 4, 5, 6], times: ['00:00', '06:00', '12:00', '18:00'] });
  const pv = await daily.previewNow(U, s.id);
  assert.equal(pv.status, 'review');
  await daily.tick(Date.now() + 2 * 3600000);
  assert.equal(db.one('SELECT status FROM daily_posts WHERE id = ?', pv.id).status, 'review', '승인 전에는 발행 안 함');
  daily.approve(U, pv.id, { post_text: '오늘은 일찍 잘 거야\n진짜로' });
  await daily.tick(Date.now() + 2 * 3600000);
  assert.equal(db.one('SELECT status FROM daily_posts WHERE id = ?', pv.id).status, 'published');
  assert.equal(published.at(-1).text, '오늘은 일찍 잘 거야\n진짜로');
  assert.ok(daily.BANNED_BAIT.test('맞팔해요') && daily.BANNED_BAIT.test('팔로우하면 정보 드림') && !daily.BANNED_BAIT.test('다들 어떻게 생각해?'));
  // 계정을 지우면 스케줄 꺼짐
  accounts.remove(U, acc.id);
  assert.equal(daily.listSchedules(U)[0].enabled, false);
  mk.restore();
  creds.remove(U, 'gemini');
});

test('다중 계정 수정·전환: 이름·메모·계정별 말투·토큰 교체(같은 계정만), 상품의 작성 계정이 말투와 발행 계정을 정함', async () => {
  const accounts = require('../server/services/accounts');
  const U = 792;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'sw@x.co', 's', 'x', 'member')", U);
  const tok = (c) => `TH${c.repeat(60)}`;
  const users = { [tok('e')]: { id: '501', username: 'acc.one' }, [tok('f')]: { id: '502', username: 'acc.two' }, [tok('g')]: { id: '501', username: 'acc.one' } };
  const mk = mockFetch([[/graph\.threads\.net/, (u) => { const t = new URL(u).searchParams.get('access_token'); return users[t] ? json(200, users[t]) : json(400, { error: { code: 190, message: 'bad' } }); }]]);
  // 개수 제한 없음
  const a1 = await accounts.add(U, { access_token: tok('e') });
  const a2 = await accounts.add(U, { access_token: tok('f') });
  for (let i = 0; i < 12; i++) db.run("INSERT INTO threads_accounts (owner_id, username, threads_user_id, enc_secret) VALUES (?, ?, ?, ?)", U, `bulk${i}`, `9${i}`, db.one('SELECT enc_secret FROM threads_accounts WHERE id = ?', a1.id).enc_secret);
  assert.equal(accounts.list(U).length, 14);
  // 수정: 이름·메모·말투
  const ed = await accounts.update(U, a2.id, { label: '육아 계정', memo: '육아템 위주', persona: { age: '30대', gender: '여자', job: '주부', tone: '다정한 존댓말', bogus: 'x' } });
  assert.equal(ed.display, '육아 계정');
  assert.deepEqual(ed.persona, { age: '30대', gender: '여자', job: '주부', tone: '다정한 존댓말' });
  // 토큰 교체: 같은 계정의 새 토큰은 OK, 다른 계정 토큰은 거절
  await accounts.update(U, a1.id, { access_token: tok('g') });
  assert.equal(accounts.resolve(U, a1.id).access_token, tok('g'));
  await assert.rejects(() => accounts.update(U, a1.id, { access_token: tok('f') }), (e) => e.code === 'VALIDATION' && /다른 계정/.test(e.message));
  // 상품에 고른 작성 계정 → 말투 적용 + 발행 기본 계정
  const pid = Number(db.run("INSERT INTO products (owner_id, title, affiliate, options) VALUES (?, '전환 상품', ?, ?)", U, JSON.stringify({ shorten_url: 'https://link.coupang.com/a/S1' }), JSON.stringify({ account_id: a2.id })).lastInsertRowid);
  assert.deepEqual(accounts.personaOf(U, a2.id).tone, '다정한 존댓말');
  assert.equal(accounts.personaOf(OWNER, a2.id), null, '남의 계정 말투는 못 씀');
  const disc = settings.getSection('publishing').disclosure_text;
  const pub = publisher.schedule(U, pid, { post_text: '전환 테스트 글', comment_text: `[광고] ${disc}\nhttps://link.coupang.com/a/S1`, scheduled_at: new Date(Date.now() + 86400000).toISOString() });
  assert.equal(pub.account_id, a2.id, '작성 계정이 발행 기본 계정');
  publisher.cancel(U, pub.id);
  // 작성 계정이 지워졌으면 기본 계정으로
  accounts.remove(U, a2.id);
  const pub2 = publisher.schedule(U, pid, { post_text: '전환 테스트 글 2', comment_text: `[광고] ${disc}\nhttps://link.coupang.com/a/S1`, scheduled_at: new Date(Date.now() + 86400000).toISOString() });
  assert.equal(pub2.account_id, a1.id);
  publisher.cancel(U, pub2.id);
  mk.restore();
});

test('수집: TikHub 주 검색이 계속 "Please retry"면 최신글 검색으로 대신 수집, 일시 오류 안내 문구, 전체 실패 시 30분 뒤 재수집', async () => {
  creds.save(OWNER, 'tikhub', { api_key: 'tk-test-0123456789' });
  const old = settings.getSection('collection');
  settings.saveSection('collection', { keywords: ['대체검색'], max_pages_per_keyword: 1, auto_interval_hours: 12 });
  const post = { pk: '99101', code: 'FB1', caption: { text: '쿠팡 추천템 대체' }, taken_at: Math.floor(Date.now() / 1000), like_count: 50, user: { username: 'fb' }, text_post_app_info: { direct_reply_count: 3, repost_count: 1 } };
  let top = 0; let recent = 0;
  const retry = () => json(400, { detail: { message: "Request failed. Please retry. You won't be charged for this request." } });
  let mk = mockFetch([
    [/threads\/web\/search_top/, () => { top++; return retry(); }],
    [/threads\/web\/search_recent/, () => { recent++; return json(200, { data: { items: [post] } }); }],
  ]);
  let run = await collector.run(OWNER, 'manual');
  mk.restore();
  assert.equal(run.status, 'success', JSON.stringify(run.rejection_summary));
  assert.equal(top, 4, '주 검색 4번(재시도 3번)');
  assert.equal(recent, 1, '최신글 검색으로 대신 수집');
  assert.equal(run.fetched_count, 1);
  // 둘 다 실패 → 일시 오류로 안내(형식 오류 아님), 30분 지나면 자동 재수집
  mk = mockFetch([[/threads\/web\/search_(top|recent)/, retry]]);
  run = await collector.run(OWNER, 'manual');
  mk.restore();
  assert.equal(run.status, 'failed');
  assert.equal(run.error_code, 'PROVIDER_UNAVAILABLE');
  assert.ok(/일시적으로/.test(run.error_message), run.error_message);
  assert.equal(collector.maybeScheduledCollect(OWNER), false, '30분 전에는 재수집 안 함');
  db.run('UPDATE collection_runs SET started_at = ? WHERE id = ?', new Date(Date.now() - 31 * 60000).toISOString(), run.id);
  mk = mockFetch([[/threads\/web\/search_top/, () => json(200, { data: { items: [post] } })]]);
  assert.equal(collector.maybeScheduledCollect(OWNER), true, '일시 오류 실패 30분 뒤 자동 재수집');
  for (let i = 0; i < 100 && collector.status(OWNER).running; i++) await new Promise((r) => setTimeout(r, 10));
  mk.restore();
  settings.saveSection('collection', { keywords: old.keywords, max_pages_per_keyword: old.max_pages_per_keyword, auto_interval_hours: 12 });
  creds.remove(OWNER, 'tikhub');
});

test('인스타그램 인기 쇼핑 게시물: 해시태그 수집(v1 → 실패 시 v2), 출처 선택(Threads·Instagram)으로 수집·검색·추천', async () => {
  const U = 795;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'ig@x.co', 'i', 'x', 'member')", U);
  creds.save(U, 'tikhub', { api_key: 'tk-test-0123456789' });
  const old = settings.getSection('collection');
  settings.saveSection('collection', { keywords: ['쿠팡 추천템'], max_pages_per_keyword: 1 });
  assert.throws(() => collector.saveFilter(U, { days: 90, sources: [], likes: { on: true, min: 1 } }), (e) => e.code === 'VALIDATION', '출처는 하나 이상');
  collector.saveFilter(U, { days: 90, sources: ['instagram'], likes: { on: true, min: 0 } });
  const ts = Math.floor(Date.now() / 1000) - 10 * 86400;
  const v1 = { status: 'ok', data: { hashtag: { edge_hashtag_to_top_posts: { page_info: { has_next_page: true, end_cursor: 'C2' }, edges: [
    { node: { id: '3101', shortcode: 'IGA1', taken_at_timestamp: ts, edge_media_to_caption: { edges: [{ node: { text: '쿠팡 늦으면 못사는 3가지\n프로필 링크 클릭' } }] }, edge_liked_by: { count: 16249 }, edge_media_to_comment: { count: 1116 }, display_url: 'https://cdn.example/ig1.jpg', owner: { id: '9', username: 'salim_nam' }, is_video: true, video_view_count: 3092585, video_url: 'https://cdn.example/ig1.mp4' } },
    { node: { id: '3102', shortcode: 'IGA2', taken_at_timestamp: ts, edge_media_to_caption: { edges: [{ node: { text: '오늘 날씨 좋다' } }] }, edge_liked_by: { count: 50 }, edge_media_to_comment: { count: 2 }, display_url: 'https://cdn.example/ig2.jpg', owner: { username: 'daily' } } },
  ] } } } };
  const v2 = { data: { data: { items: [{ pk: '3201', code: 'IGB1', taken_at: ts, caption: { text: '쿠팡 추천템 수납함' }, like_count: 900, comment_count: 40, play_count: 1000, user: { username: 'store_b' },
    carousel_media: [{ image_versions2: { candidates: [{ url: 'https://cdn.example/b1.jpg' }] } }, { image_versions2: { candidates: [{ url: 'https://cdn.example/b2.jpg' }] } }] }] }, pagination_token: null } };
  let threadsCalls = 0; let v1Calls = 0; let v2Calls = 0; let tagSent = null;
  let mk = mockFetch([
    [/threads\/web\//, () => { threadsCalls++; return json(200, { data: { items: [] } }); }],
    [/instagram\/v1\/fetch_hashtag_posts/, (u) => { v1Calls++; tagSent = new URL(u).searchParams.get('hashtag'); return json(200, { code: 200, data: v1 }); }],
    [/instagram\/v2\/fetch_hashtag_posts/, () => { v2Calls++; return json(200, { code: 200, data: v2 }); }],
  ]);
  let run = await collector.run(U, 'manual');
  mk.restore();
  assert.equal(run.status, 'success', JSON.stringify(run.rejection_summary));
  assert.equal(threadsCalls, 0, 'Instagram만 선택하면 Threads는 수집 안 함');
  assert.equal(tagSent, '쿠팡추천템', '키워드 → 해시태그(공백 제거)');
  const ig = db.one("SELECT * FROM threads_posts WHERE owner_id = ? AND remote_id = 'ig_3101'", U);
  assert.equal(ig.platform, 'instagram');
  assert.equal(ig.url, 'https://www.instagram.com/p/IGA1/');
  assert.equal(ig.username, 'salim_nam');
  assert.equal(ig.like_count, 16249); assert.equal(ig.reply_count, 1116); assert.equal(ig.view_count, 3092585);
  assert.deepEqual(JSON.parse(ig.media), [{ type: 'video', url: 'https://cdn.example/ig1.mp4', thumb: 'https://cdn.example/ig1.jpg' }]);
  assert.equal(db.one("SELECT is_shopping FROM threads_posts WHERE remote_id = 'ig_3102'").is_shopping, 0, '쇼핑 신호 없는 글은 쇼핑 아님');
  // v1 실패 → v2 대체
  mk = mockFetch([
    [/instagram\/v1\/fetch_hashtag_posts/, () => { v1Calls++; return json(400, { detail: { message: 'Request failed. Please retry.' } }); }],
    [/instagram\/v2\/fetch_hashtag_posts/, () => { v2Calls++; return json(200, { code: 200, data: v2 }); }],
  ]);
  run = await collector.run(U, 'manual');
  mk.restore();
  assert.equal(run.status, 'success');
  assert.equal(v2Calls, 1, 'v1이 계속 실패하면 v2로 대신 수집');
  const b = db.one("SELECT * FROM threads_posts WHERE remote_id = 'ig_3201'");
  assert.equal(b.platform, 'instagram');
  assert.equal(JSON.parse(b.media).length, 2, '캐러셀 이미지 2장');
  // 검색·추천은 선택한 출처만
  db.run("UPDATE threads_posts SET product_view = 'visible', item_type = 'product' WHERE owner_id = ?", U);
  db.run("INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, reply_count, is_shopping, status, provider, item_type, product_view, platform) VALUES (?, 'th1', 'tt', '쿠팡 추천템 스레드', '[]', ?, ?, 99999, 10, 1, 'accepted', 'tikhub', 'product', 'visible', 'threads')", U, new Date(ts * 1000).toISOString(), db.now());
  let r = collector.searchSaved(U, {});
  assert.ok(r.items.length >= 2 && r.items.every((x) => x.platform === 'instagram'), JSON.stringify(r.items.map((x) => x.platform)));
  assert.ok((await collector.hotPicks(U, 5)).every((x) => x.platform === 'instagram'));
  collector.saveFilter(U, { days: 90, sources: ['threads', 'instagram'], likes: { on: true, min: 0 } });
  r = collector.searchSaved(U, {});
  assert.ok(r.items.some((x) => x.platform === 'threads') && r.items.some((x) => x.platform === 'instagram'), '둘 다 선택하면 함께');
  settings.saveSection('collection', { keywords: old.keywords, max_pages_per_keyword: old.max_pages_per_keyword });
  creds.remove(U, 'tikhub');
});

test('효과 컨셉 이미지 2장(③④): 상품이 가져오는 효과 장면, 사람 허용(얼굴 제외), 가성비 모델, 250원 상한 자동 맞춤', async () => {
  const analysisSvc = require('../server/services/analysis');
  const creativeSvc = require('../server/services/creative');
  const planner = require('../server/services/planner');
  // 프롬프트: 효과 장면·사람 허용 규칙·상품 보존
  const c = { scene: 'hook scene', image_guide: 'g', effect_scenes: [{ scene: 'A fit person mid-workout with the battle rope, sweat on the arms', scene_ko: '땀 흘리며 운동' }, { scene: 'A lean muscular person holding the rope', scene_ko: '로프를 든 탄탄한 몸' }] };
  const e1 = analysisSvc.buildImagePrompt({ product_name: '배틀로프' }, null, c, 'effect', null, 0);
  const e2 = analysisSvc.buildImagePrompt({ product_name: '배틀로프' }, null, c, 'effect', null, 1);
  assert.ok(e1.includes('benefit photo') && e1.includes('sweat on the arms') && e1.includes('face out of frame') && e1.includes('Preserve'));
  assert.ok(e2.includes('holding the rope') && !e2.includes('sweat on the arms'), '두 장은 서로 다른 장면');
  assert.ok(/before\/after/i.test(e1), '비포·애프터 금지 문구');
  // Gemini 로 장면 설계 (상품별), 실패하면 기본 장면
  const pid = Number(db.run("INSERT INTO products (owner_id, title, attributes) VALUES (?, '배틀로프', ?)", OWNER, JSON.stringify({ creative: { angle_id: 'daily_scene', scene: 's' } })).lastInsertRowid);
  let mk = mockFetch([[/generateContent/, (u, o) => {
    const t = JSON.parse(o.body).contents[0].parts[0].text;
    assert.ok(t.includes('효과') && t.includes('운동기구'));
    return geminiReply({ scenes: [{ scene: 'Person mid-workout, sweat, face out of frame', scene_ko: '운동 중 땀' }, { scene: 'Lean person holding the rope at home gym', scene_ko: '로프를 든 탄탄한 몸' }] });
  }]]);
  const sc = await creativeSvc.ensureEffects(OWNER, pid);
  mk.restore();
  assert.deepEqual(sc.map((x) => x.scene_ko), ['운동 중 땀', '로프를 든 탄탄한 몸']);
  assert.equal(creativeSvc.get(OWNER, pid).angle_id, 'daily_scene', '후킹 콘셉트는 그대로');
  // 계획: 4장 = 후킹·실사용(선택 모델) + 효과 2장(가성비 모델), 상한 넘으면 자동 맞춤
  const oldB = settings.getSection('budget');
  settings.saveSection('budget', { video_cap_krw: 250 });
  let plan = production.previewPlan(OWNER, productId, { ai_image: true, image_count: 4, image_model: 'fal-ai/flux-2-pro/edit' });
  assert.deepEqual(plan.ai_images.map((x) => x.purpose).slice(0, 4), ['후킹 이미지', '실사용 느낌 사진', '효과 컨셉 1', '효과 컨셉 2'].slice(0, plan.ai_images.length));
  assert.ok(plan.ai_images.slice(2).every((x) => x.model_id === 'fal-ai/gpt-image-1.5/edit'), '효과 컨셉은 가성비 모델');
  assert.ok(plan.estimate.within_cap, JSON.stringify(plan.estimate));
  // 상한이 빠듯하면: ② 가성비 모델로 → 효과 1장 → 효과 없음 (막히지 않고 맞춤)
  settings.saveSection('budget', { video_cap_krw: 150 });
  plan = production.previewPlan(OWNER, productId, { ai_image: true, image_count: 4, image_model: 'fal-ai/flux-2-pro/edit' });
  assert.ok(plan.estimate.within_cap, `맞춤 후 상한 안: ${plan.estimate.total_krw}/${plan.estimate.cap_krw}`);
  assert.equal(plan.ai_images[0].model_id, 'fal-ai/flux-2-pro/edit', '① 후킹은 고른 모델 유지');
  assert.equal(plan.ai_images[1].model_id, 'fal-ai/gpt-image-1.5/edit', '② 가성비로 바뀜');
  assert.ok(plan.warnings.some((w) => w.code === 'AUTO_OPTIMIZED'));
  settings.saveSection('budget', { video_cap_krw: oldB.video_cap_krw });
});

test('이미지 지시문: 실제 크기·사용법, 인물 성별·연령, 요청사항, 다시 만들기 의도 / 옵션 정규화', () => {
  const analysisSvc = require('../server/services/analysis');
  const planner = require('../server/services/planner');
  const physical = { size: 'about 9 m long, 38 mm thick', scale: 'longer than an adult is tall', handling: 'both ends held at waist height, middle anchored on the floor', avoid: 'a short bar or a coiled hose' };
  const pr = analysisSvc.buildImagePrompt({ product_name: '배틀로프' }, null, { effect_scenes: [{ scene: 'workout', scene_ko: 'w' }] }, 'effect', null, 0,
    { physical, person: { gender: 'female', age: '20s' }, request: 'bright living room', instruction: 'rope stretched long on the floor', sceneOverride: 'Woman swinging the long rope' });
  assert.ok(pr.includes('REAL SIZE & HANDLING') && pr.includes('9 m long') && pr.includes('never depict it as: a short bar'));
  assert.ok(pr.includes('a Korean woman in their 20s'));
  assert.ok(pr.includes('ADDITIONAL REQUEST') && pr.includes('bright living room'));
  assert.ok(pr.includes("SELLER'S REGENERATION REQUEST") && pr.includes('Woman swinging the long rope') && !pr.includes('SCENE (benefit): workout'));
  assert.ok(pr.includes('26mm') && pr.includes('true real-world size'), '휴대폰 카메라·실제 크기 지시');
  const plain = analysisSvc.buildImagePrompt({ product_name: '배틀로프' }, null, null, 'plain', null, 0, { physical, person: { gender: 'male' }, request: 'x' });
  assert.ok(plain.includes('REAL SIZE') && !plain.includes('PERSON') && !plain.includes('ADDITIONAL REQUEST'), '안전 재시도는 크기만 유지');
  const o = planner.normalizeOptions({ ai_image: true, person_gender: 'female', person_age: '30s', image_request: '  밝은 거실 ' });
  assert.deepEqual([o.person_gender, o.person_age, o.image_request], ['female', '30s', '밝은 거실']);
  const o2 = planner.normalizeOptions({ ai_image: true, person_gender: 'x', person_age: '99' });
  assert.deepEqual([o2.person_gender, o2.person_age, o2.image_request], ['auto', 'auto', '']);
});

test('AI 이미지 다시 만들기: 의도(선택) 반영, 같은 자리 교체·이전 보관, 250원 한도 안에서 가성비 모델로/부족하면 막기', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '다시 만들기 상품', 'produce')", OWNER).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'rg-ref.jpg', 'gray'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const src = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'rg-src', 250, 'completed', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true, image_count: 2 }, reference_asset_id: ref.id, finals: [], ai_images: [] })).lastInsertRowid);
  const old1 = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'rg-a.jpg', 'red'), kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true });
  const old2 = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'rg-b.jpg', 'green'), kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true });
  db.run('UPDATE media_assets SET include_in_post = 1, sort_order = 1 WHERE id = ?', old1.id);
  db.run('UPDATE media_assets SET include_in_post = 1, sort_order = 2 WHERE id = ?', old2.id);
  db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, generated_asset_id, generation_prompt, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/flux-2-pro/edit', 'done', ?, 'old hook prompt', '{}')", src, old1.id);
  db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, generated_asset_id, generation_prompt, extra) VALUES (?, 2, 'ai_image', 0, 'fal-ai/flux-2-pro/edit', 'done', ?, 'old usage prompt', '{}')", src, old2.id);
  db.run("INSERT INTO quality_reviews (asset_id, review_model, review_version, review_status, failure_reasons) VALUES (?, 'g', 'v', 'FAIL', ?)", old2.id, JSON.stringify(['로프가 짧은 막대처럼 보임']));
  let improveText = '';
  let mk = mockFetch([[/generateContent/, (u, o) => {
    const t = JSON.parse(o.body).contents[0].parts[0].text || '';
    if (t.includes('이전 이미지 지시문')) { improveText = t; return geminiReply({ scene: 'The long rope stretched across the living room floor, held at both ends', instruction_en: 'stretch the rope long on the floor', summary_ko: '로프를 길게 펼쳐 실제 사용처럼' }); }
    return geminiReply({ physical: { size: 'about 9 m', scale: 'longer than a person', handling: 'both ends held', avoid: 'short bar' }, scenes: [] });
  }]]);
  const r = await production.createRegenJob(OWNER, old2.id, { instruction: '로프를 바닥에 길게 펼친 모습' });
  mk.restore();
  assert.ok(improveText.includes('로프가 짧은 막대처럼 보임') && improveText.includes('로프를 바닥에 길게 펼친 모습'), '검수 지적·의도 전달');
  assert.equal(r.summary, '로프를 길게 펼쳐 실제 사용처럼');
  const sc = db.one('SELECT * FROM generation_scenes WHERE job_id = ?', r.job.id);
  const ex = JSON.parse(sc.extra);
  assert.equal(ex.role, 'usage'); assert.equal(ex.regen_of, old2.id);
  assert.ok(ex.scene_override.includes('stretched across'));
  // 생성 → 같은 자리(2번)에 교체, 이전 이미지는 게시에서 빠지고 보관
  db.run("UPDATE generation_jobs SET job_status = 'generating_ai_image' WHERE id = ?", r.job.id);
  const prompts = [];
  mk = apiMock([[(u, o) => /queue\.fal\.run\/fal-ai\/.+\/edit$/.test(u) && o.method === 'POST', (u, o) => { prompts.push(JSON.parse(o.body).prompt); return json(200, { request_id: 'rg-1', status_url: 'https://queue.fal.run/x/requests/rg-1/status', response_url: 'https://queue.fal.run/x/requests/rg-1' }); }],
    [/requests\/rg-1\/status/, () => json(200, { status: 'COMPLETED' })], [/requests\/rg-1$/, () => json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] })]]);
  for (let i = 0; i < 4; i++) await production.advance(r.job.id);
  mk.restore();
  assert.ok(prompts[0].includes('stretched across'), 'scene'); assert.ok(prompts[0].includes("SELLER'S REGENERATION REQUEST"), 'instr'); assert.ok(prompts[0].includes('REAL SIZE'), prompts[0].split('\n').slice(-8).join(' / '));
  const done = db.one('SELECT * FROM generation_scenes WHERE job_id = ?', r.job.id);
  assert.ok(done.generated_asset_id, JSON.stringify(done));
  const fresh = db.one('SELECT * FROM media_assets WHERE id = ?', done.generated_asset_id);
  assert.equal(fresh.sort_order, 2); assert.equal(fresh.include_in_post, 1);
  assert.equal(db.one('SELECT include_in_post, deleted_at FROM media_assets WHERE id = ?', old2.id).include_in_post, 0, '이전 이미지는 게시에서 빠짐(보관)');
  assert.equal(db.one('SELECT include_in_post FROM media_assets WHERE id = ?', old1.id).include_in_post, 1, '다른 이미지는 그대로');
  // 한도: 남은 금액이 FLUX.2 보다 적으면 가성비 모델, 그것도 안 되면 막기
  db.run("INSERT INTO budget_ledger (owner_id, product_id, transaction_type, provider, actual_krw, reconciliation_status, note) VALUES (?, ?, 'settle', 'x', ?, 'estimated', 'test')", OWNER, pid, 250 - 35 - 60 - budget_spent(pid));
  mk = mockFetch([[/generateContent/, () => geminiReply({ scene: 's', instruction_en: '', summary_ko: '자동 개선' })]]);
  const r2 = await production.createRegenJob(OWNER, old1.id, {});
  assert.equal(r2.model, 'fal-ai/gpt-image-1.5/edit', '한도 부족 → 가성비 모델');
  db.run("UPDATE generation_jobs SET job_status = 'cancelled' WHERE id = ?", r2.job.id);
  db.run("INSERT INTO budget_ledger (owner_id, product_id, transaction_type, provider, actual_krw, reconciliation_status, note) VALUES (?, ?, 'settle', 'x', 60, 'estimated', 'test')", OWNER, pid);
  await assert.rejects(() => production.createRegenJob(OWNER, old1.id, {}), (e) => e.code === 'BUDGET_EXCEEDED' && /250원 한도/.test(e.message));
  mk.restore();
  function budget_spent(id) { return require('../server/services/budget').productSpent(id).committed; }
});

test('상품 참고 이미지: 출처 페이지 대표 이미지 중 같은 상품·상품만 나온 사진만 생성 기준(게시 안 함)으로', async () => {
  const refimages = require('../server/services/refimages');
  assert.deepEqual(refimages.imageUrlsFromHtml('<meta property="og:image" content="/img/p1.jpg"><meta name="twitter:image" content="https://cdn.x/p2.png"><link rel="icon" href="/favicon.ico">', 'https://maker.example/item'),
    ['https://maker.example/img/p1.jpg', 'https://cdn.x/p2.png']);
  const pid = Number(db.run("INSERT INTO products (owner_id, title, attributes) VALUES (?, '참고 이미지 상품', ?)", OWNER, JSON.stringify({ product_info: { sources: [{ uri: 'https://maker.example/item' }, { uri: 'https://shop.example/p' }] } })).lastInsertRowid);
  const base = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'rf-base.jpg', 'yellow'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  const good = makeImage(dir, 'rf-good.jpg', 'orange'); const bad = makeImage(dir, 'rf-bad.jpg', 'purple');
  const mk = mockFetch([
    [/maker\.example\/item/, () => new Response('<html><meta property="og:image" content="https://cdn.example/good.jpg"></html>', { status: 200, headers: { 'content-type': 'text/html' } })],
    [/shop\.example\/p/, () => new Response('<meta property="og:image" content="https://cdn.example/bad.jpg">', { status: 200 })],
    [/cdn\.example\/good/, () => bin(good, 'image/jpeg')], [/cdn\.example\/bad/, () => bin(bad, 'image/jpeg')],
    [/generateContent/, () => geminiReply({ items: [{ index: 1, same_product: true, product_only: true }, { index: 2, same_product: false, product_only: true }] })],
  ]);
  const r = await refimages.collectWebRefs(OWNER, pid);
  mk.restore();
  assert.equal(r.added, 1);
  const refs = analysis.referenceImages(pid, OWNER);
  assert.equal(refs[0].id, base.id, '쿠팡 대표 사진이 먼저');
  assert.equal(refs[1].rights_status, 'reference_only');
  assert.equal(refs[1].include_in_post, 0, '게시에는 넣지 않음');
  assert.equal((await refimages.collectWebRefs(OWNER, pid)).skipped, 'done', '상품마다 한 번만');
});

test('작동 방식 오류 방지: 잡는 곳·작동 부위·나오는 곳과 방향을 지시, 틀리면 검수 탈락 → 실패 이유를 넣어 1회 다시 생성', async () => {
  const analysisSvc = require('../server/services/analysis');
  const creativeSvc = require('../server/services/creative');
  const operation = { orientation: 'kept upright above the pan', grip: 'fingers around the white base, thumb on the grey front lever', actuation: 'squeezing the grey lever', output: 'a nozzle on the bottom of the base', direction: 'a fine mist straight down', wrong: 'spraying from the top cap; holding the glass bottle' };
  const pr = analysisSvc.buildImagePrompt({ product_name: '오일스프레이' }, null, { effect_scenes: [{ scene: 'cooking', scene_ko: 'c' }] }, 'effect', null, 0, { operation, fixNotes: '분사가 위쪽 뚜껑에서 나옴' });
  assert.ok(pr.includes('HOW THIS PRODUCT IS ACTUALLY USED') && pr.includes('thumb on the grey front lever') && pr.includes('straight down'));
  assert.ok(pr.includes('DO NOT depict the common wrong version: spraying from the top cap'));
  assert.ok(pr.includes('THE PREVIOUS ATTEMPT WAS REJECTED FOR: 분사가 위쪽 뚜껑에서 나옴'));
  // 설계: 실제 사진을 보고 작동 방식까지 (예전 v1 설계는 다시)
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, attributes) VALUES (?, '하향분사 오일스프레이', 'produce', ?)", OWNER,
    JSON.stringify({ product_info: { summary: '하단 노즐 하향 분사', features: ['하향 분사'], specs: [] }, creative: { angle_id: 'daily_scene', scene: 's', physical: { size: '100ml' } } })).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'op-ref.jpg', 'white'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  let sawImg = false;
  let mk = mockFetch([[/generateContent/, (u, o) => {
    const parts = JSON.parse(o.body).contents[0].parts;
    sawImg = parts.some((x) => x.inlineData);
    return geminiReply({ physical: { size: '100 ml, 20 cm tall', scale: 'hand-sized', handling: 'held upright', avoid: 'a perfume bottle' }, operation, scenes: [{ scene: 'Spraying straight down onto a pan', scene_ko: '팬 위로 하향 분사' }, { scene: 'Evenly oiled vegetables', scene_ko: '고르게 코팅된 채소' }] });
  }]]);
  const d = await creativeSvc.ensureDesign(OWNER, pid, { effects: true });
  mk.restore();
  assert.ok(sawImg, '상품 실제 사진을 보고 설계');
  assert.equal(d.operation.output, 'a nozzle on the bottom of the base');
  assert.equal(creativeSvc.get(OWNER, pid).design_version, creativeSvc.DESIGN_VERSION);
  // 생성 → 검수에서 작동 방식 오류 → 실패 이유를 넣어 다시 생성 → 통과
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'op-1', 250, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [] })).lastInsertRowid);
  const sid = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'pending', '{}')", jid).lastInsertRowid);
  const prompts = []; let reviews = 0; let reviewText = '';
  mk = apiMock([
    [(u, o) => /queue\.fal\.run\/fal-ai\/.+\/edit$/.test(u) && o.method === 'POST', (u, o) => { prompts.push(JSON.parse(o.body).prompt); return json(200, { request_id: `op-${prompts.length}`, status_url: `https://queue.fal.run/x/requests/op-${prompts.length}/status`, response_url: `https://queue.fal.run/x/requests/op-${prompts.length}` }); }],
    [/requests\/op-\d\/status/, () => json(200, { status: 'COMPLETED' })], [/requests\/op-\d$/, () => json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] })],
    [(u, o) => /generateContent/.test(u) && (JSON.parse(o.body).contents[0].parts[0].text || '').includes('실제 판매 상품의 기준 이미지'), (u, o) => {
      reviews++; reviewText = JSON.parse(o.body).contents[0].parts[0].text;
      return geminiReply(reviews === 1 ? { ...PASS_REVIEW, operation_correct: false, operation_issue: '분사가 위쪽 뚜껑에서 옆으로 나오고 유리 용기를 잡고 있음', fix_en: 'the mist must come out of the nozzle at the bottom of the base straight down, with the thumb on the grey lever, not from the top cap' } : { ...PASS_REVIEW, operation_correct: true });
    }],
  ]);
  for (let i = 0; i < 8; i++) await production.advance(jid);
  mk.restore();
  assert.ok(reviewText.includes('손으로 잡는 곳') && reviewText.includes('grey front lever'), '검수에 실제 작동 방식 전달');
  assert.equal(prompts.length, 2, '탈락 후 1회 다시 생성');
  assert.ok(prompts[0].includes('HOW THIS PRODUCT IS ACTUALLY USED'));
  assert.ok(prompts[1].includes('REJECTED FOR') && prompts[1].includes('nozzle at the bottom of the base straight down'), '검수가 이미지를 보고 쓴 영어 고칠 점을 다음 지시문에');
  assert.ok(prompts[1].includes('the way it is used or installed was wrong'), '작동 방식 오류 → 영어 고칠 점');
  assert.ok(!/[가-힣]{4,}/.test(prompts[1].split('THE PREVIOUS ATTEMPT WAS REJECTED FOR:')[1].split('\n')[0]), '고칠 점에 한국어 문장 없음');
  const sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
  const first = db.one("SELECT * FROM quality_reviews WHERE asset_id = (SELECT MIN(id) FROM media_assets WHERE product_id = ? AND kind = 'ai_image')", pid);
  assert.equal(first.review_status, 'FAIL', '작동 방식이 틀리면 점수와 관계없이 탈락');
  assert.equal(sc.validation_status, 'PASS');
});

test('작동 방식 바로잡기: 판매자 메모(한국어→영문)가 지시문·검수에 최우선으로, 다시 설계해도 유지', async () => {
  const creativeSvc = require('../server/services/creative');
  const analysisSvc = require('../server/services/analysis');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, attributes) VALUES (?, '메모 상품', ?)", OWNER, JSON.stringify({ creative: { angle_id: 'daily_scene', operation: { grip: 'the bottle', summary_ko: '병을 잡음' }, design_version: 2, physical: { size: 's' }, effect_scenes: [{ scene: 'a', scene_ko: 'a' }, { scene: 'b', scene_ko: 'b' }] } })).lastInsertRowid);
  const mk = mockFetch([[/generateContent/, () => geminiReply({ en: 'Hold the white base upright and press the grey lever; the mist goes straight down from the bottom nozzle.' })]]);
  const op = await creativeSvc.setOperationNote(OWNER, pid, '흰 본체를 세워 잡고 회색 레버를 누르면 바닥에서 아래로 분사');
  mk.restore();
  assert.ok(op.user_note.includes('straight down') && op.user_note_ko.includes('회색 레버'));
  const pr = analysisSvc.buildImagePrompt({}, null, { effect_scenes: [{ scene: 'x', scene_ko: 'x' }] }, 'effect', null, 0, { operation: creativeSvc.get(OWNER, pid).operation });
  assert.ok(pr.includes("SELLER'S CORRECTION OF HOW IT WORKS") && pr.includes('straight down'));
  assert.equal((await creativeSvc.setOperationNote(OWNER, pid, '')).user_note, null, '비우면 삭제');
});

test('실제 사용 사진 근거: 업로드한 사용 사진으로 작동 방식 재분석, 생성에는 글(장면 설명서)로만 전달, 검수는 사진으로 비교', async () => {
  const creativeSvc = require('../server/services/creative');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, attributes) VALUES (?, '사용사진 상품', 'produce', ?)", OWNER,
    JSON.stringify({ creative: { angle_id: 'daily_scene', scene: 's', physical: { size: '100ml' }, operation: { grip: 'old guess' }, design_version: 3, usage_key: '', effect_scenes: [{ scene: 'a', scene_ko: 'a' }, { scene: 'b', scene_ko: 'b' }] } })).lastInsertRowid);
  const prodRef = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'us-prod.jpg', 'white'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  const use = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'us-use.jpg', 'pink'), kind: 'original_image', sourceType: 'usage_ref', rights: 'reference_only' });
  db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', use.id);
  assert.ok(!analysis.referenceImages(pid, OWNER).some((x) => x.id === use.id), '사용 사진은 상품 기준 사진과 분리');
  assert.equal(analysis.usageRefs(pid, OWNER)[0].id, use.id);
  // 사용 사진이 생기면 다시 분석 (라벨을 붙여 함께 전달)
  let labels = [];
  let mk = mockFetch([[/generateContent/, (u, o) => {
    if (JSON.parse(o.body).systemInstruction?.parts?.[0]?.text?.includes('상품 감수자')) return json(500, {}); // 판매 사진 기준 신분증(따로) — 이 테스트와 무관
    labels = JSON.parse(o.body).contents[0].parts.map((x) => x.text).filter((t) => t && t.startsWith('['));
    return geminiReply({ physical: { size: '100 ml', scale: 'hand-sized', handling: 'held in the air', avoid: '-' },
      operation: { orientation: 'held upright in the air', grip: 'hand wraps the white lower body', hand_pose: 'fingers squeeze the front lever', actuation: 'squeeze the lever', output: 'bottom nozzle', output_point: 'the flat bottom face below the logo', direction: 'cone straight down', wrong: 'spray from the lever side or top', summary_ko: '본체를 감싸 쥐고 레버를 누르면 바닥면에서 아래로 원뿔 분사', evidence: 'usage_photo', confidence: 0.95 },
      scenes: [{ scene: 'cone mist down onto salad', scene_ko: '샐러드 위 하향 분사' }, { scene: 'steak pan mist', scene_ko: '팬 위 분사' }] });
  }]]);
  const d = await creativeSvc.ensureDesign(OWNER, pid, { effects: true });
  mk.restore();
  assert.ok(labels.some((t) => t.includes('실제 사용 사진 1')) && labels.some((t) => t.includes('상품 사진 1')), JSON.stringify(labels));
  assert.equal(d.operation.evidence, 'usage_photo');
  assert.ok(d.operation.output_point.includes('flat bottom face'));
  // 생성: ③ 효과 장면에는 사용 사진을 마지막 기준 이미지로, 지시문에 따라 그리라고
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'us-1', 250, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, reference_asset_id: prodRef.id, finals: [], ai_images: [] })).lastInsertRowid);
  db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'pending', ?)", jid, JSON.stringify({ role: 'effect', effect_index: 0 }));
  const bodies = []; let reviewImgs = 0; let sbImgs = 0;
  mk = apiMock([
    // 장면 설명서: 사용 사진에서 시연·배경을 글로 (상품 생김새는 쓰지 않음)
    [(u, o) => /generateContent/.test(u) && (JSON.parse(o.body).contents[0].parts[0].text || '').includes('장면 설명서'), (u, o) => {
      sbImgs = JSON.parse(o.body).contents[0].parts.filter((x) => x.inlineData).length;
      return geminiReply({ items: [{ index: 1, scene_kind: 'in_use', usable: true, same_product: true, ad_graphics: false, score: 88, demo_en: 'One hand squeezes the product above a salad bowl and a fine mist falls straight down.', demo_ko: '샐러드 위에서 눌러 분사',
        background_en: 'A bright home kitchen counter with a wooden cutting board and a salad bowl, late morning.', background_ko: '밝은 주방 조리대', light_en: 'Soft window daylight from the left.', camera_en: 'Eye-level, close, the product in the right third of the frame.',
        effect_visible: true, effect_where_en: 'below the product', effect_size_ratio: 0, beam_visible: false }] });
    }],
    [(u, o) => /queue\.fal\.run\/fal-ai\/.+\/edit$/.test(u) && o.method === 'POST', (u, o) => { bodies.push(JSON.parse(o.body)); return json(200, { request_id: 'us-1', status_url: 'https://queue.fal.run/x/requests/us-1/status', response_url: 'https://queue.fal.run/x/requests/us-1' }); }],
    [/requests\/us-1\/status/, () => json(200, { status: 'COMPLETED' })], [/requests\/us-1$/, () => json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] })],
    [(u, o) => /generateContent/.test(u) && (JSON.parse(o.body).contents[0].parts[0].text || '').includes('실제 판매 상품의 기준 이미지'), (u, o) => {
      const parts = JSON.parse(o.body).contents[0].parts; reviewImgs = parts.filter((x) => x.inlineData).length;
      assert.ok(parts[0].text.includes('실제로 사용하는 사진') && parts[0].text.includes('flat bottom face'));
      return geminiReply({ ...PASS_REVIEW, operation_correct: true });
    }],
  ]);
  for (let i = 0; i < 4; i++) await production.advance(jid);
  mk.restore();
  // A는 사진으로, B·C는 설명서로: 이미지 모델에는 판매 상품 사진만, 사용 사진은 글로
  assert.equal(sbImgs, 2, '설명서 뽑기: 판매 사진(비교) + 사용 사진');
  assert.equal(bodies[0].image_urls.length, 1, '이미지 모델 입력은 판매 상품 사진만');
  assert.ok(!bodies[0].prompt.includes('REFERENCE IMAGE 2') && bodies[0].prompt.includes('exact output point'));
  assert.ok(bodies[0].prompt.includes('SCENE RECIPE') && bodies[0].prompt.includes('bright home kitchen counter') && bodies[0].prompt.includes('fine mist falls straight down'), bodies[0].prompt);
  assert.equal(reviewImgs, 3, '검수: 상품 사진 + 사용 사진 + 대상');
});

test('실제 사용 사진 자동 확보: 같은 모델명 구글 검색 → 페이지 이미지 수집 → 같은 상품·사용 장면만 2장 (게시 안 함)', async () => {
  const refimages = require('../server/services/refimages');
  const { execFileSync } = require('node:child_process');
  const big = (name) => { const f = require('node:path').join(dir, name); execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=800x1000:rate=1', '-frames:v', '1', '-q:v', '2', f]); return fs.readFileSync(f); };
  assert.equal(refimages.fetchableUrl('https://blog.naver.com/PostView.naver?blogId=abc&logNo=123'), 'https://m.blog.naver.com/abc/123', '네이버 블로그는 모바일 본문');
  assert.deepEqual(refimages.allImageUrls('<img src="/a.jpg"><img data-src="https://cdn.x/b.jpg"><img src="/logo.png"><img src="/x.gif">', 'https://r.example/p'), ['https://r.example/a.jpg', 'https://cdn.x/b.jpg']);
  const pid = Number(db.run("INSERT INTO products (owner_id, title, attributes) VALUES (?, '키텐실 오일스프레이', ?)", OWNER, JSON.stringify({ brand: '키텐실', model: 'OS-100', category: '오일 스프레이' })).lastInsertRowid);
  await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'ur-base.jpg', 'white'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  const imgA = big('ur-a.jpg'); const imgB = big('ur-b.jpg');
  let searchPrompt = '';
  const mk = mockFetch([
    [(u, o) => /generateContent/.test(u) && JSON.parse(o.body).tools, (u, o) => {
      searchPrompt = JSON.parse(o.body).contents[0].parts[0].text;
      return json(200, { candidates: [{ content: { parts: [{ text: '찾은 페이지: 후기 블로그' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://blog.naver.com/PostView.naver?blogId=cook&logNo=9', title: '키텐실 후기' } }] } }] });
    }],
    [/m\.blog\.naver\.com\/cook\/9/, () => new Response('<html><img src="https://postfiles.example/use1.jpg"><img src="https://postfiles.example/pack.jpg"><img src="/icon.png"></html>', { status: 200 })],
    [/postfiles\.example\/use1/, () => bin(imgA, 'image/jpeg')], [/postfiles\.example\/pack/, () => bin(imgB, 'image/jpeg')],
    [/generateContent/, () => geminiReply({ items: [{ index: 1, same_product: true, in_use: true, score: 92 }, { index: 2, same_product: true, in_use: false, score: 10 }] })],
  ]);
  const r = await refimages.collectUsageRefs(OWNER, pid);
  mk.restore();
  assert.ok(searchPrompt.includes('키텐실 OS-100') && searchPrompt.includes('실제로 사용하는 모습'), searchPrompt);
  assert.equal(r.added, 1, '사용 장면만 저장 (포장 사진 제외)');
  const u = analysis.usageRefs(pid, OWNER);
  assert.equal(u.length, 1);
  assert.equal(u[0].source_url, 'https://postfiles.example/use1.jpg');
  assert.equal(u[0].rights_status, 'reference_only'); assert.equal(u[0].include_in_post, 0);
  assert.equal((await refimages.collectUsageRefs(OWNER, pid)).skipped, 'done', '상품마다 한 번');
});

test('트렌드 키워드: AI가 뽑은 상품 키워드로 집계 (안내 문구·동사 제외), 키워드 없으면 개선된 단어 방식', async () => {
  const U = 796;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'tr@x.co', 't', 'x', 'member')", U);
  const ins = (i, text) => Number(db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, reply_count, is_shopping, status, provider, platform)
     VALUES (?, ?, ?, ?, '[]', ?, ?, 100, 20, 1, 'accepted', 'tikhub', 'instagram')`, U, `tr${i}`, `u${i}`, text, new Date(Date.now() - 3 * 86400000).toISOString(), db.now()).lastInsertRowid);
  const texts = ['만원대 오일스프레이 댓글 남겨주시면 보내드릴게요 이런 분들 있어서', '주방 오일스프레이 남겨주세요 보내드릴게 사이즈 가지', '가습기 추천 댓글 남겨주시면 보내드릴게요 자주 있어', '무선 가습기 만원대 분들 남겨주세 기름 가장'];
  // 키워드 없이(분류 전) → 개선된 단어 방식: 동사·안내 문구 제외
  texts.forEach((t, i) => ins(i, t));
  let words = collector.trends(U, { days: 14 }).map((x) => x.word);
  for (const bad of ['보내드릴게', '남겨주시면', '있어', '만원대', '분들', '남겨주세', '있어서', '사이즈', '가지', '자주', '가장']) assert.ok(!words.includes(bad), `${bad} 제외: ${words}`);
  assert.ok(words.includes('오일스프레이') && words.includes('가습기'), JSON.stringify(words));
  // AI 분류 때 상품 키워드 추출 → 트렌드는 그 키워드로
  creds.save(U, 'gemini', { api_key: 'g-test-key-0123456789' });
  const mk = mockFetch([[/generateContent/, (u, o) => {
    const t = JSON.parse(o.body).contents[0].parts[0].text;
    assert.ok(t.includes('keywords'));
    const items = [...t.matchAll(/\[(\d+)\] (.*)/g)].map(([, id, x]) => ({ id: Number(id), type: 'product', keywords: /오일/.test(x) ? ['오일스프레이', '추천템'] : ['가습기', '만원대'] }));
    return geminiReply({ items });
  }]]);
  const r = await collector.classifyPending(U);
  mk.restore();
  assert.equal(r.classified, 4);
  assert.deepEqual(JSON.parse(db.one("SELECT keywords FROM threads_posts WHERE owner_id = ? AND remote_id = 'tr0'", U).keywords), ['오일스프레이'], '일반어(추천템) 제거');
  words = collector.trends(U, { days: 14 }).map((x) => x.word);
  assert.deepEqual(words.sort(), ['가습기', '오일스프레이']);
  assert.equal((await collector.classifyPending(U)).classified, 0, '키워드 추출 끝난 글은 다시 처리하지 않음');
  creds.remove(U, 'gemini');
});

test('네이버쇼핑 인기검색어: 데이터랩 분야별 순위 20개 + 전날 대비 ▲▼NEW, 같은 조건은 1시간 보관', async () => {
  const naver = require('../server/services/naver');
  naver._cache.clear();
  const sent = [];
  const mk = mockFetch([[/datalab\.naver\.com\/shoppingInsight\/getCategoryKeywordRank/, (u, o) => {
    const p = new URLSearchParams(o.body); sent.push(Object.fromEntries(p));
    const today = p.get('count') === '20';
    const ranks = today ? ['비데', '텀블러', '빨래건조대', '난방텐트'] : ['텀블러', '비데', '빨래건조대', '멀티탭'];
    return json(200, { statusCode: 200, range: p.get('startDate'), ranks: ranks.map((k, i) => ({ rank: i + 1, keyword: k, linkId: k })) });
  }]]);
  const r = await naver.popular({ cid: '50000008', gender: 'm', age: '40' });
  assert.equal(sent[0].cid, '50000008'); assert.equal(sent[0].gender, 'm'); assert.equal(sent[0].age, '40');
  assert.deepEqual(r.items.map((x) => [x.keyword, x.change]), [['비데', 'up'], ['텀블러', 'down'], ['빨래건조대', 'same'], ['난방텐트', 'new']]);
  assert.ok(/기준, 40대 남성$/.test(r.label), r.label);
  const n = sent.length;
  const again = await naver.popular({ cid: '50000008', gender: 'm', age: '40' });
  assert.equal(sent.length, n, '1시간 안에는 다시 조회하지 않음');
  assert.ok(again.cached);
  mk.restore();
  const bad = mockFetch([[/datalab/, () => new Response('<html>blocked</html>', { status: 200 })]]);
  naver._cache.clear();
  await assert.rejects(() => naver.popular({ cid: '50000004' }), (e) => e.code === 'PROVIDER_BAD_RESPONSE');
  bad.restore();
  // 쿠키 없는 요청을 막으면: 데이터랩 화면을 한 번 열어 쿠키를 받고 다시 요청
  naver._cache.clear();
  const cookies = [];
  const ck = mockFetch([
    [/sCategory\.naver/, () => new Response('<html>ok</html>', { status: 200, headers: { 'set-cookie': 'NNB=abc123; Path=/; Domain=.naver.com' } })],
    [/getCategoryKeywordRank/, (u, o) => {
      const c = (o.headers || {}).cookie || '';
      cookies.push(c);
      return c.includes('NNB=abc123') ? json(200, { ranks: [{ rank: 1, keyword: '전기포트' }] }) : new Response('<html>login</html>', { status: 200 });
    }],
  ]);
  const ok = await naver.popular({ cid: '50000003' });
  ck.restore();
  assert.equal(ok.items[0].keyword, '전기포트');
  assert.equal(cookies[0], '', '처음엔 쿠키 없이');
  assert.ok(cookies[1].includes('NNB=abc123'), '화면에서 받은 쿠키로 재시도');
});

test('사용기 영상 캡처 같은 역동적 장면: ③④는 같은 영상의 연속 두 장면(④는 ③ 결과를 이전 프레임으로), AI 티 방지 지시·검수', async () => {
  const analysisSvc = require('../server/services/analysis');
  const c = { effect_scenes: [{ scene: 'hand grabs the towel', scene_ko: '시작' }, { scene: 'wiping water off the sink', scene_ko: '닦는 중' }], effect_shared: 'a steel kitchen sink with water drops, daylight' };
  const f1 = analysisSvc.buildImagePrompt({}, null, c, 'effect', null, 0, {});
  const f2 = analysisSvc.buildImagePrompt({}, null, c, 'effect', null, 1, { prevFrameIndex: 2 });
  assert.ok(f1.includes('still frame grabbed from a vertical smartphone video') && f1.includes('frame 1 of 2') && f1.includes('SAME SCENE FOR BOTH SEQUENCE FRAMES'));
  assert.ok(f2.includes('frame 2 of 2') && f2.includes('REFERENCE IMAGE 2 is the previous frame'));
  assert.ok(f1.includes('MUST NOT LOOK AI-GENERATED') && f1.includes('five fingers'));
  const hook = analysisSvc.buildImagePrompt({}, null, { scene: 'h' }, 'hook', null, 0, {});
  assert.ok(hook.includes('MUST NOT LOOK AI-GENERATED') && !hook.includes('vertical smartphone video'), '후킹은 영상 캡처 스타일 강제 안 함');
  // 생산: ④는 ③이 끝날 때까지 기다리고, ③ 결과를 기준 이미지로 + 같은 빛·인테리어
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, attributes) VALUES (?, '행주', 'produce', ?)", OWNER,
    JSON.stringify({ creative: { angle_id: 'daily_scene', scene: 's', physical: { size: 'x' }, operation: { grip: 'g' }, design_version: 4, usage_key: '', ...c } })).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'sq-ref.jpg', 'yellow'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'sq-1', 250, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [] })).lastInsertRowid);
  const s3 = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'pending', ?)", jid, JSON.stringify({ role: 'effect', effect_index: 0 })).lastInsertRowid);
  const s4 = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 2, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'pending', ?)", jid, JSON.stringify({ role: 'effect', effect_index: 1 })).lastInsertRowid);
  const subs = [];
  const mk = apiMock([
    [(u, o) => /queue\.fal\.run\/fal-ai\/.+\/edit$/.test(u) && o.method === 'POST', (u, o) => { const b = JSON.parse(o.body); subs.push(b); const n = subs.length; return json(200, { request_id: `sq-${n}`, status_url: `https://queue.fal.run/x/requests/sq-${n}/status`, response_url: `https://queue.fal.run/x/requests/sq-${n}` }); }],
    [/requests\/sq-\d\/status/, () => json(200, { status: 'COMPLETED' })], [/requests\/sq-\d$/, () => json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] })],
  ]);
  await production.advance(jid);
  assert.equal(subs.length, 1, '④는 ③이 끝나기 전에는 제출하지 않음');
  for (let i = 0; i < 6; i++) await production.advance(jid);
  mk.restore();
  assert.equal(subs.length, 2);
  assert.equal(subs[1].image_urls.length, subs[0].image_urls.length + 1, '④ 기준 이미지에 ③ 결과 추가');
  assert.ok(subs[1].prompt.includes('previous frame of this same video'));
  const v3 = JSON.parse(db.one('SELECT extra FROM generation_scenes WHERE id = ?', s3).extra).variety;
  const v4 = JSON.parse(db.one('SELECT extra FROM generation_scenes WHERE id = ?', s4).extra).variety;
  assert.deepEqual([v4.light, v4.look, v4.interior], [v3.light, v3.look, v3.interior], '같은 영상이라 빛·느낌·인테리어 동일');
});

test('반응이 좋은 시간 (2026-12-14): 예약 화면에서도 쓰는 순위는 쌓인 지표로 그때그때 새로 계산 — 데이터가 늘면 순위·표본 수가 바로 바뀜', () => {
  const metrics = require('../server/services/metrics');
  const U = 798;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'bh@x.co', 'b', 'x', 'member')", U);
  const day = Date.now() - 3 * 86400000;
  let seq = 0;
  // KST hour 시에 올린 쇼핑글 1개 + 조회수 (published_at 은 UTC 로 저장)
  const post = (hourKst, views) => {
    const n = ++seq;
    const pid = Number(db.run("INSERT INTO products (owner_id, title, affiliate, attributes) VALUES (?, ?, '{}', '{}')", U, `시간대 상품 ${n}`).lastInsertRowid);
    const at = new Date(Math.floor(day / 86400000) * 86400000 + ((hourKst - 9 + 24) % 24) * 3600000).toISOString();
    const jid = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, post_text, scheduled_at, dedupe_key, publication_status, platform_post_id, published_at) VALUES (?,?,?,?,?, 'published', ?, ?)", pid, U, '글', db.now(), `bh-${n}`, `BH${n}`, at).lastInsertRowid);
    db.run("INSERT INTO post_metrics (owner_id, kind, ref_id, platform_post_id, views, likes, replies, reposts) VALUES (?, 'shop', ?, ?, ?, 0, 0, 0)", U, jid, `BH${n}`, views);
  };
  assert.deepEqual([metrics.bestHours(U).source === 'mine'], [false], '내 글이 5개 미만이면 내 글 기준이 아님(수집한 인기 글·없음)');
  for (const [h, v] of [[7, 1000], [7, 900], [7, 1100], [21, 300], [21, 250], [12, 100]]) post(h, v);
  let bh = metrics.bestHours(U);
  assert.deepEqual([bh.source, bh.sample, bh.hours], ['mine', 6, [7, 21, 12]], '내 글 6개: 조회가 높은 7시가 1위');
  // 새 데이터(18시 글 3개, 조회 5000)가 들어오면 다음에 부를 때 순위가 바뀜 — 따로 갱신 작업 없이
  for (const v of [5000, 4800, 5200]) post(18, v);
  bh = metrics.bestHours(U);
  assert.deepEqual([bh.source, bh.sample, bh.hours[0], bh.hours.length], ['mine', 9, 18, 3], '새 데이터 반영: 18시가 1위, 표본 9개');
  assert.ok(bh.hours.every((h) => Number.isInteger(h) && h >= 0 && h <= 23), '예약 화면 버튼은 0~23시 정수');
  assert.deepEqual(metrics.summary(U).best_hours, bh, '성과 화면과 예약 화면이 같은 순위를 씀');
});

test('성과 측정: Threads 인사이트(조회·반응) + 쿠팡 subId 클릭·주문 → 글·콘셉트·계정별 요약, 권한은 계정 단위로 확인(지운 글 오류로 표시 안 함·토큰 바꾸면 바로 다시)', async () => {
  const accounts = require('../server/services/accounts');
  const metrics = require('../server/services/metrics');
  const U = 797;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'mt@x.co', 'm', 'x', 'member')", U);
  assert.deepEqual(metrics.parseInsights({ data: [{ name: 'views', values: [{ value: 1200 }] }, { name: 'likes', total_value: { value: 34 } }, { name: 'bogus', values: [{ value: 1 }] }] }), { views: 1200, likes: 34 });
  const TK = `TH${'m'.repeat(60)}`; const TK2 = `TH${'n'.repeat(60)}`;
  let mk = mockFetch([[/graph\.threads\.net.*\/me/, (u) => json(200, new URL(u).searchParams.get('access_token') === TK ? { id: '901', username: 'perf.one' } : { id: '902', username: 'perf.two' })]]);
  const a1 = await accounts.add(U, { access_token: TK }); const a2 = await accounts.add(U, { access_token: TK2 });
  mk.restore();
  const mkProduct = (title, angle, cpid) => Number(db.run("INSERT INTO products (owner_id, title, affiliate, attributes) VALUES (?, ?, ?, ?)", U, title, JSON.stringify({ sub_id: 'Threadss', shorten_url: 'x', coupang_product_id: cpid }), JSON.stringify({ creative: { angle_id: angle, label: angle === 'price_shock' ? '가격 반전' : '일상 장면' } })).lastInsertRowid);
  const p1 = mkProduct('가습기', 'price_shock', '111'); const p2 = mkProduct('행거', 'daily_scene', '222');
  const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
  const today = ymd(Date.now()); const early = ymd(Date.now() - 10 * 86400000);
  const pub = (pid, acc, post) => Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, account_id, post_text, scheduled_at, dedupe_key, publication_status, platform_post_id, published_at) VALUES (?,?,?,?,?,?, 'published', ?, ?)",
    pid, U, acc, '글', db.now(), `mt-${pid}-${acc}`, post, new Date(Date.now() - 2 * 3600000).toISOString()).lastInsertRowid);
  pub(p1, a1.id, 'P1'); pub(p2, a2.id, 'P2');
  const p3 = mkProduct('지운 글 상품', 'daily_scene', '333'); pub(p3, a1.id, 'P3');
  creds.save(U, 'coupang', { access_key: 'ak-test', secret_key: 'sk-test' });
  const insightCalls = [];
  mk = mockFetch([
    // 계정 단위 권한 확인: perf.two 토큰엔 threads_manage_insights 가 없음
    [/graph\.threads\.net\/v1\.0\/me\/threads_insights/, (u) => { insightCalls.push(u); return new URL(u).searchParams.get('access_token') === TK ? json(200, { data: [{ name: 'views', total_value: { value: 9 } }] })
      : json(400, { error: { message: '(#10) Application does not have permission for this action', type: 'OAuthException', code: 10 } }); }],
    // Threads 에서 지운 글: "…missing permissions…" 문구가 섞인 #100 → 그 글만 오류, 계정은 권한 있음
    [/graph\.threads\.net\/v1\.0\/P3\/insights/, () => json(400, { error: { message: "Unsupported get request. Object with ID 'P3' does not exist, cannot be loaded due to missing permissions, or does not support this operation.", type: 'GraphMethodException', code: 100 } })],
    [/graph\.threads\.net\/v1\.0\/P1\/insights/, () => json(200, { data: [{ name: 'views', values: [{ value: 5000 }] }, { name: 'likes', values: [{ value: 120 }] }, { name: 'replies', values: [{ value: 30 }] }] })],
    [/graph\.threads\.net\/v1\.0\/P2\/insights/, () => json(400, { error: { message: '(#10) Application does not have permission for this action', type: 'OAuthException', code: 10 } })],
    // 쿠팡 클릭 리포트: 날짜·채널 아이디·ctag(상품 번호)·클릭 (글 단위 정보 없음), 주문 리포트: productId
    [/reports\/clicks/, () => json(200, { rCode: '0', data: [{ date: today, trackingCode: 'AF1', subId: 'Threadss', addtag: '400', ctag: '111', click: 150 }, { date: today, subId: 'Threadss', addtag: '400', ctag: '222', click: 3 },
      { date: early, subId: 'Threadss', addtag: '400', ctag: '111', click: 7 }, { date: today, subId: null, addtag: '400', ctag: 'HOME', click: 9 }] })],
    [/reports\/orders/, () => json(200, { rCode: '0', data: [{ date: today, subId: 'Threadss', productId: 111, quantity: 4, gmv: 120000, commission: 3600 }] })],
    [/reports\/commission/, () => json(200, { rCode: '0', data: [{ date: today, subId: 'Threadss', commission: 3600 }] })],
  ]);
  assert.ok(await metrics.syncThreads() >= 3);
  assert.equal(db.one('SELECT COUNT(*) AS c FROM post_metrics WHERE owner_id = ?', U).c, 3);
  assert.ok(db.one("SELECT error FROM post_metrics WHERE platform_post_id = 'P3'").error.includes('does not exist'), '지운 글은 그 글에만 오류');
  assert.equal(metrics.summary(U).posts[0].clicks, null, '쿠팡 리포트를 받기 전에는 클릭 모름(—)');
  assert.equal(metrics.summary(U).coupang.synced, false);
  assert.ok(await metrics.syncCoupang(U) >= 1);
  mk.restore();
  const s = metrics.summary(U);
  assert.equal(s.totals.views, 5000); assert.equal(s.totals.clicks, 153, '글 올리기 전 클릭(7)·글에 없는 링크(9)는 빼고'); assert.equal(s.totals.orders, 4); assert.equal(s.totals.commission, 3600);
  const row = s.posts.find((x) => x.product_id === p1);
  assert.deepEqual([row.views, row.likes, row.clicks, row.orders, row.angle_label], [5000, 120, 150, 4, '가격 반전']);
  assert.equal(s.posts.find((x) => x.product_id === p2).clicks, 3);
  assert.equal(s.coupang.synced, true); assert.equal(s.coupang.channel_clicks, 160, '같은 채널 아이디 전체 클릭(글 전 클릭 포함)');
  assert.equal(db.one('SELECT click_rows FROM coupang_sync WHERE owner_id = ?', U).click_rows, 4);
  assert.equal(s.by_angle[0].label, '가격 반전', '성과 좋은 콘셉트가 위로');
  const perm2 = s.permissions.find((p) => p.id === a2.id);
  assert.equal(perm2.insights, 'missing_permission', '권한 없는 계정 표시');
  assert.ok(perm2.error.includes('(#10)') && perm2.checked_at, 'Meta 응답·확인 시각을 보여 줌');
  assert.equal(s.permissions.find((p) => p.id === a1.id).insights, 'granted', '지운 글 오류(#100)로 권한 없음 표시하지 않음');
  // 갱신 주기: 방금 가져온 글은 다시 가져오지 않음
  const before = db.all('SELECT fetched_at FROM post_metrics WHERE owner_id = ? ORDER BY id', U).map((r) => r.fetched_at);
  const mk2 = mockFetch([[/graph\.threads\.net/, () => { throw new Error('다시 호출하면 안 됨'); }]]);
  await metrics.syncThreads();
  mk2.restore();
  assert.deepEqual(db.all('SELECT fetched_at FROM post_metrics WHERE owner_id = ? ORDER BY id', U).map((r) => r.fetched_at), before);
  assert.equal(Object.keys(await metrics.refreshAccess({ ownerId: U })).length, 0, '하루 안에는 계정 권한을 다시 확인하지 않음');
  // 권한을 추가해 새 토큰으로 바꾸면 그 자리에서 다시 확인 → 표시가 사라지고 실패했던 글을 바로 다시 가져옴
  const TK3 = `TH${'q'.repeat(60)}`;
  mk = mockFetch([
    [/graph\.threads\.net\/v1\.0\/me\/threads_insights/, (u) => (new URL(u).searchParams.get('access_token') === TK3 ? json(200, { data: [] }) : json(400, { error: { message: '(#10) no', type: 'OAuthException', code: 10 } }))],
    [/graph\.threads\.net\/v1\.0\/me\?/, () => json(200, { id: '902', username: 'perf.two' })],
    [/graph\.threads\.net\/v1\.0\/P2\/insights/, () => json(200, { data: [{ name: 'views', values: [{ value: 800 }] }] })],
  ]);
  const up = await accounts.update(U, a2.id, { access_token: TK3 });
  assert.equal(up.insights, 'granted', '토큰 교체 즉시 권한 확인');
  assert.equal(metrics.summary(U).permissions.find((p) => p.id === a2.id).insights, 'granted', '안내 문구 사라짐');
  await metrics.syncThreads();
  mk.restore();
  assert.equal(db.one("SELECT views FROM post_metrics WHERE platform_post_id = 'P2'").views, 800, '권한 생기면 실패했던 글 바로 다시');
  // 예전 방식으로 "권한 없음"이 찍힌 계정(계정 단위 확인 전)은 다음 회차에 바로 다시 확인
  db.run('UPDATE threads_accounts SET meta = json_set(meta, \'$.insights\', \'missing_permission\', \'$.insights_via\', NULL) WHERE id = ?', a1.id);
  assert.equal(metrics.needsCheck(JSON.parse(db.one('SELECT meta FROM threads_accounts WHERE id = ?', a1.id).meta)), true);
  creds.remove(U, 'coupang');
});

test('글별 쿠팡 클릭: 같은 상품을 다시 올리면 그날부터 새 글에 세고, 같은 날 같은 상품 글은 합계 · 다른 채널 아이디 클릭은 빼고 · 다시 받아도 두 번 안 셈', async () => {
  const metrics = require('../server/services/metrics');
  const U = 825; const DAY = 86400000;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'cp@x.co', 'c', 'x', 'member')", U);
  const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
  const d = (k) => ymd(Date.now() - k * DAY);
  const prod = (aff) => Number(db.run('INSERT INTO products (owner_id, title, affiliate) VALUES (?, ?, ?)', U, '상품', JSON.stringify(aff)).lastInsertRowid);
  const pA = prod({ sub_id: 'Ch', shorten_url: 'x', coupang_product_id: '555' });
  const pB = prod({ sub_id: 'Ch', shorten_url: 'y', original_url: 'https://www.coupang.com/vp/products/777' });
  const pC = prod({});
  let n = 0;
  const pub = (pid, daysAgo) => Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, post_text, scheduled_at, dedupe_key, publication_status, platform_post_id, published_at) VALUES (?,?,?,?,?, 'published', ?, ?)",
    pid, U, '글', db.now(), `cpw-${++n}`, `CPW${n}`, new Date(Date.now() - daysAgo * DAY).toISOString()).lastInsertRowid);
  const j1 = pub(pA, 6); const j2 = pub(pA, 3); const j3 = pub(pA, 3); const j4 = pub(pB, 1); const j5 = pub(pC, 1);
  assert.equal(metrics.coupangByPost(U).size, 0, '리포트를 받기 전에는 모름');
  creds.save(U, 'coupang', { access_key: 'ak-test', secret_key: 'sk-test' });
  const clicks = [[7, 'Ch', '555', 5], [6, 'Ch', '555', 10], [4, 'Ch', '555', 20], [3, 'Ch', '555', 30], [1, 'Ch', '555', 40], [3, 'Other', '555', 99], [0, 'Ch', '777', 2]]
    .map(([k, subId, ctag, click]) => ({ date: d(k), trackingCode: 'AF1', subId, addtag: '400', ctag, click }));
  const mk = mockFetch([
    [/reports\/clicks/, () => json(200, { rCode: '0', data: clicks })],
    [/reports\/orders/, () => json(200, { rCode: '0', data: [{ date: d(1), subId: 'Ch', productId: 555, quantity: 1, gmv: 30000, commission: 900 }] })],
    [/reports\/commission/, () => json(200, { rCode: '0', data: [] })],
  ]);
  await metrics.syncCoupang(U);
  await metrics.syncCoupang(U);
  mk.restore();
  const m = metrics.coupangByPost(U);
  assert.equal(m.get(j1).clicks, 30, '첫 글: 올린 날부터 다시 올리기 전날까지 (올리기 전 클릭 5·다른 채널 99 제외)');
  assert.deepEqual([m.get(j2).clicks, m.get(j2).orders, m.get(j2).shared], [70, 1, 2], '같은 날 다시 올린 두 글: 합계를 함께');
  assert.equal(m.get(j3).clicks, 70);
  assert.equal(m.get(j4).clicks, 2, '상품 번호가 없으면 원래 상품 주소에서 찾음');
  assert.equal(m.has(j5), false, '쿠팡 링크 없는 글은 모름');
  const s = metrics.summary(U);
  assert.equal(s.totals.clicks, 102, '같은 날 같은 상품 글의 합계는 한 번만 더함');
  assert.equal(s.totals.orders, 1);
  assert.equal(s.posts.find((x) => x.id === j2).coupang_shared, 2);
  assert.equal(s.posts.find((x) => x.id === j1).coupang_shared, null);
  assert.equal(s.posts.find((x) => x.id === j5).clicks, null);
  assert.equal(s.posts[0].coupang_window, undefined, '내부 키는 응답에서 뺌');
  assert.equal(s.coupang.channel_clicks, 107, '채널 Ch 전체 (다른 채널 제외)');
  creds.remove(U, 'coupang');
});

test('쿠팡 채널 아이디: 연결 화면에 넣은 값만 딥링크·검색의 subId 로 보냄 (없으면 보내지 않음, 등록 안 된 글별 태그 안 씀)', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, matched_candidate_id) VALUES (?, 'subId 상품', NULL)", OWNER).lastInsertRowid);
  const cid = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, verdict, score, image_view) VALUES (?, '555', '후보', 'same', 90, 'visible')", pid).lastInsertRowid);
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cid, pid);
  let sentBody = null;
  let searchUrl = null;
  const routes = [
    [/deeplink/, (u, o) => { sentBody = JSON.parse(o.body); return json(200, { rCode: '0', data: [{ originalUrl: 'https://www.coupang.com/vp/products/555', shortenUrl: 'https://link.coupang.com/a/S555', landingUrl: 'https://link.coupang.com/re/AFFSDP?lptag=AF1&pageKey=555' }] }); }],
    [/products\/search/, (u) => { searchUrl = u; return json(200, { rCode: '0', data: { productData: [] } }); }],
  ];
  // 채널 아이디 없음 → subId 를 보내지 않음
  creds.save(OWNER, 'coupang', { access_key: 'ak-test', secret_key: 'sk-test' });
  let mk = mockFetch(routes);
  let p = await matching.createAffiliateLink(OWNER, pid);
  await require('../server/providers/coupang').search(OWNER, '보온컵', 10);
  mk.restore();
  assert.equal('subId' in sentBody, false);
  assert.equal(p.affiliate.sub_id, null);
  assert.equal(new URL(searchUrl).searchParams.get('subId'), null);
  // 채널 아이디 저장 → 딥링크·검색 모두 그 값 (목록에는 가리지 않고 보여 줌)
  creds.save(OWNER, 'coupang', { channel_id: ' threads01 ' });
  assert.equal(creds.resolve(OWNER, 'coupang').access_key, 'ak-test', '키는 그대로 두고 채널 아이디만 저장');
  assert.equal(creds.list(OWNER).find((x) => x.provider === 'coupang').masked.channel_id, 'threads01');
  db.run("UPDATE products SET affiliate = '{}' WHERE id = ?", pid);
  mk = mockFetch(routes);
  p = await matching.createAffiliateLink(OWNER, pid);
  await require('../server/providers/coupang').search(OWNER, '보온컵 채널', 10);
  mk.restore();
  assert.equal(sentBody.subId, 'threads01');
  assert.equal(p.affiliate.sub_id, 'threads01');
  assert.equal(new URL(searchUrl).searchParams.get('subId'), 'threads01');
  assert.throws(() => creds.save(OWNER, 'coupang', { channel_id: 'thr eads' }), (e) => e.code === 'VALIDATION' && e.message.includes('채널 아이디'));
  // 비우고 저장하면 뺌
  creds.save(OWNER, 'coupang', { access_key: 'ak-test' });
  assert.equal(creds.resolve(OWNER, 'coupang').channel_id, undefined);
});


test('쿠팡이 상품 링크 변환을 거부하면(url convert failed) 검색 API 의 공식 파트너스 링크로 대신하고, 그것도 없으면 이유를 알려줌', async () => {
  const searchUrl = 'https://link.coupang.com/re/AFFSDP?lptag=AF7&pageKey=9405&itemId=279&vendorItemId=949&traceid=V0&requestid=20261202&token=31850C%7CGM';
  const pid = Number(db.run("INSERT INTO products (owner_id, title) VALUES (?, '거부 상품')", OWNER).lastInsertRowid);
  const cid = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, url, verdict, score, image_view) VALUES (?, '9405', '폼폼', ?, 'same', 90, 'visible')", pid, searchUrl).lastInsertRowid);
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cid, pid);
  creds.save(OWNER, 'coupang', { access_key: 'ak-test', secret_key: 'sk-test' });
  const refuse = () => json(200, { rCode: '400', rMessage: 'url convert failed', data: null });
  let mk = mockFetch([[/deeplink/, refuse]]);
  const p = await matching.createAffiliateLink(OWNER, pid);
  mk.restore();
  assert.equal(p.affiliate.shorten_url, searchUrl, '주소를 고치지 않고 그대로');
  assert.equal(p.affiliate.via, 'search');
  assert.equal(p.affiliate.sub_id, null);
  assert.ok(db.one("SELECT 1 FROM error_logs WHERE area = 'coupang_link' AND detail LIKE '%url convert failed%'"), '원인 기록');
  // 후보 링크도 같은 방식
  assert.equal(await matching.candidatePartnerLink(OWNER, pid, cid), searchUrl);
  // 다른 상품 ID 의 주소·쿠팡 도메인이 아닌 주소는 인정하지 않음
  assert.equal(matching.searchPartnerUrl({ coupang_product_id: '1', url: searchUrl }), null);
  assert.equal(matching.searchPartnerUrl({ coupang_product_id: '9405', url: searchUrl.replace('link.coupang.com', 'link.coupang.com.evil.kr') }), null);
  assert.equal(matching.searchPartnerUrl({ coupang_product_id: '9405', url: searchUrl.replace('lptag=AF7&', '') }), null);
  // 검색 주소가 없으면 쿠팡의 거부 이유를 알기 쉽게
  db.run("UPDATE coupang_candidates SET url = 'https://www.coupang.com/vp/products/9405', partner_url = NULL WHERE id = ?", cid);
  db.run("UPDATE products SET affiliate = '{}' WHERE id = ?", pid);
  mk = mockFetch([[/deeplink/, refuse]]);
  await assert.rejects(matching.createAffiliateLink(OWNER, pid), (e) => e.code === 'COUPANG_LINK_REFUSED' && e.message.includes('거부'));
  // 다른 형식 오류는 그대로 (대체하지 않음)
  mk.restore();
  db.run("UPDATE coupang_candidates SET url = ? WHERE id = ?", searchUrl, cid);
  mk = mockFetch([[/deeplink/, () => json(200, { rCode: '400', rMessage: 'invalid subId' })]]);
  await assert.rejects(matching.createAffiliateLink(OWNER, pid), (e) => e.code === 'PROVIDER_BAD_REQUEST');
  mk.restore();
});

test('이미지 구성: 기본 3장(①② 고품질 + ③ 효과 한 장), 한도가 빠듯하면 ④부터 빼고 ②의 고품질은 마지막까지 유지', async () => {
  const analysisSvc = require('../server/services/analysis');
  const oldB = settings.getSection('budget');
  // 4장 요청 + 상한 약 200원: ④만 빼면 들어감 → ②는 FLUX.2 유지
  settings.saveSection('budget', { video_cap_krw: 200 });
  const pid = Number(db.run("INSERT INTO products (owner_id, title) VALUES (?, '구성 상품')", OWNER).lastInsertRowid);
  await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'cmp-ref.jpg', 'teal'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  db.run(`INSERT INTO product_analysis (product_id, analysis_json, analysis_model, analysis_version, cost_krw) VALUES (?, ?, 'g', 'v', 0)`, pid, JSON.stringify(ANALYSIS));
  const plan = production.previewPlan(OWNER, pid, { ai_image: true, image_count: 4, image_model: 'fal-ai/flux-2-pro/edit' });
  assert.ok(plan.estimate.within_cap, `${plan.estimate.total_krw}/${plan.estimate.cap_krw}`);
  assert.equal(plan.ai_images.length, 3, '④를 먼저 뺌');
  assert.equal(plan.ai_images[1].model_id, 'fal-ai/flux-2-pro/edit', '②는 고품질 유지');
  settings.saveSection('budget', { video_cap_krw: oldB.video_cap_krw });
  // 효과 장면이 1장이면 작동·결과 한 장면 (연속 장면 문구 없음)
  const pr = analysisSvc.buildImagePrompt({}, null, { effect_scenes: [{ scene: 'start', scene_ko: 'a' }, { scene: 'spraying down onto the pan', scene_ko: 'b' }] }, 'effect', null, 1, { single: true });
  assert.ok(pr.includes('spraying down onto the pan') && pr.includes('single most convincing moment') && !pr.includes('frame 2 of 2'));
});

test('AI 이미지 서버가 상태 조회에 계속 5xx를 주면 무한 대기하지 않고 다른 모델로 1회 재생성, 그래도 정체면 그 장면만 건너뛰고 제작 종료', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '정체 테스트', 'produce')", OWNER).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'st-ref.jpg', 'gray'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'st-1', 250, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [] })).lastInsertRowid);
  const sid = Number(db.run(`INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, submit_state, provider_request_id, started_at, extra)
    VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'running', 'submitted', 'st-x', ?, ?)`, jid, db.now(), JSON.stringify({ status_url: 'https://queue.fal.run/fal-ai/gpt-image-1.5/requests/st-x/status', response_url: 'https://queue.fal.run/fal-ai/gpt-image-1.5/requests/st-x' })).lastInsertRowid);
  let polls = 0;
  const mk = apiMock([
    [/requests\/st-x\/status/, () => { polls += 1; return json(500, { detail: 'Internal Server Error' }); }],
    [/requests\/st-x\/cancel/, () => json(200, {})],
    [(u, o) => o.method === 'POST' && /queue\.fal\.run/.test(u), () => json(200, { request_id: 'st-y', status_url: 'https://queue.fal.run/x/requests/st-y/status', response_url: 'https://queue.fal.run/x/requests/st-y' })],
    [/requests\/st-y\/status/, () => json(200, { status: 'IN_QUEUE' })],
    [/generateContent/, () => json(500, { error: { message: 'down' } })],
  ]);
  for (let i = 0; i < 9; i++) await production.advance(jid); // 일시 오류: 예외 없이 계속 확인
  let sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
  assert.equal(sc.scene_status, 'running', '잠깐의 오류는 기다림');
  assert.equal(db.J(sc.extra).poll_errors, 9);
  await production.advance(jid); // 10번째 → 정체 판정
  sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
  assert.ok(polls >= 10);
  if (sc.scene_status === 'pending') {
    assert.notEqual(sc.model_id, 'fal-ai/gpt-image-1.5/edit', '다른 모델로 다시 생성');
    assert.equal(db.J(sc.extra).stuck_from, 'fal-ai/gpt-image-1.5/edit');
    // 다른 모델도 오래 끝나지 않으면(6분 초과) 이 장면만 건너뜀 → 제작이 끝까지 진행
    db.run("UPDATE generation_scenes SET scene_status = 'running', submit_state = 'submitted', provider_request_id = 'st-y', started_at = ?, extra = json_set(extra, '$.status_url', 'https://queue.fal.run/x/requests/st-y/status') WHERE id = ?", new Date(Date.now() - 7 * 60000).toISOString(), sid);
    await production.advance(jid);
    sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
  }
  mk.restore();
  assert.equal(sc.scene_status, 'failed');
  assert.equal(sc.error_code, 'PROVIDER_STUCK');
  for (let i = 0; i < 4; i++) await production.advance(jid);
  const js = db.one('SELECT job_status FROM generation_jobs WHERE id = ?', jid).job_status;
  assert.ok(production.TERMINAL.includes(js), `제작이 멈추지 않고 종료: ${js}`);
});

test('AI 이미지 생성 취소: 바로 멈추고(만드는 중인 이미지는 AI 서버에 취소 요청, 완성된 것은 유지), 처리 중이면 다음 순서에 취소 · 작업 목록 진행률 · 상품 삭제 연동', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '취소 테스트', 'produce')", OWNER).lastInsertRowid);
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'cx-1', 250, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, finals: [], ai_images: [] })).lastInsertRowid);
  const scene = (order, status, extra = {}) => Number(db.run(`INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, submit_state, provider_request_id, started_at, extra)
    VALUES (?, ?, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', ?, ?, ?, ?, ?)`, jid, order, status, status === 'pending' ? 'none' : 'submitted', status === 'pending' ? null : `cx${order}`, db.now(), JSON.stringify(extra)).lastInsertRowid);
  const s1 = scene(1, 'done');
  const s2 = scene(2, 'running', { cancel_url: 'https://queue.fal.run/fal-ai/gpt-image-1.5/requests/cx2/cancel' });
  const s3 = scene(3, 'pending');
  // 작업 목록: 생성 중인 작업은 진행률과 함께
  const dec = products.decorate(db.one('SELECT * FROM products WHERE id = ?', pid));
  assert.equal(dec.last_job.terminal, false);
  assert.equal(typeof dec.last_job.percent, 'number');
  // 다른 처리가 이 작업을 잡고 있으면 취소 요청만 남기고, 처리가 끝난 뒤 멈춘다
  db.run('UPDATE generation_jobs SET lock_until = ? WHERE id = ?', new Date(Date.now() + 60000).toISOString(), jid);
  production.requestCancel(jid, OWNER);
  assert.equal(await production.cancelNow(jid), false);
  assert.equal(db.one('SELECT job_status FROM generation_jobs WHERE id = ?', jid).job_status, 'generating_ai_image');
  // 잠금이 풀려 있으면 바로 취소
  db.run('UPDATE generation_jobs SET lock_until = NULL WHERE id = ?', jid);
  const mk = mockFetch([[/requests\/cx2\/cancel/, () => json(200, { status: 'CANCELLATION_REQUESTED' })]]);
  assert.equal(await production.cancelNow(jid), true);
  assert.equal(await production.cancelNow(jid), true, '두 번 눌러도 안전');
  mk.restore();
  assert.equal(mk.calls.filter((c) => /cx2\/cancel/.test(c.url)).length, 1, 'AI 서버에는 한 번만 취소 요청');
  assert.equal(db.one('SELECT job_status FROM generation_jobs WHERE id = ?', jid).job_status, 'cancelled');
  const st = (id) => db.one('SELECT scene_status FROM generation_scenes WHERE id = ?', id).scene_status;
  assert.deepEqual([st(s1), st(s2), st(s3)], ['done', 'cancelled', 'cancelled']);
  assert.equal(db.one('SELECT lock_until FROM generation_jobs WHERE id = ?', jid).lock_until, null);
  // 상품(작업)을 삭제하면 남은 제작은 취소되어 비용을 쓰지 않음
  const jid2 = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'cx-2', 250, 'queued', '{}')", OWNER, pid).lastInsertRowid);
  products.archive(OWNER, pid);
  assert.equal(db.one('SELECT cancel_requested FROM generation_jobs WHERE id = ?', jid2).cancel_requested, 1);
  await production.advance(jid2);
  assert.equal(db.one('SELECT job_status FROM generation_jobs WHERE id = ?', jid2).job_status, 'cancelled');
});

test('AI 이미지 서버 내부 오류(downstream 500): 미과금이라 예약을 바로 풀고 다른 모델로 다시 만들기, 연속 실패 모델은 잠시 제외, 실패 안내는 짧게', async () => {
  const imageModel = require('../server/services/imageModel');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '내부 오류 테스트', 'produce')", OWNER).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'ds-ref.jpg', 'gray'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'ds-1', 250, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [] })).lastInsertRowid);
  const sid = Number(db.run(`INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, submit_state, provider_request_id, started_at, extra)
    VALUES (?, 3, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'running', 'submitted', 'ds-0', ?, ?)`, jid, db.now(), JSON.stringify({ status_url: 'https://queue.fal.run/x/requests/ds-0/status', response_url: 'https://queue.fal.run/x/requests/ds-0' })).lastInsertRowid);
  const rid0 = require('../server/services/budget').reserve({ ownerId: OWNER, jobId: jid, sceneId: sid, item: require('../server/services/budget').estimate({ aiImages: [{ model_id: 'fal-ai/gpt-image-1.5/edit' }] }).items[0], capKrw: 250 });
  db.run("UPDATE generation_scenes SET extra = json_set(extra, '$.reserve_id', ?) WHERE id = ?", rid0, sid);
  const submits = [];
  const mk = apiMock([
    [(u, o) => o.method === 'POST' && /queue\.fal\.run\/fal-ai\//.test(u), (u) => { submits.push(u); const n = submits.length; return json(200, { request_id: `ds-${n}`, status_url: `https://queue.fal.run/x/requests/ds-${n}/status`, response_url: `https://queue.fal.run/x/requests/ds-${n}` }); }],
    [/requests\/ds-\d\/status/, () => json(200, { status: 'COMPLETED' })],
    [/requests\/ds-\d$/, () => json(500, { detail: [{ loc: ['body'], msg: 'Downstream service error', type: 'downstream_service_error', url: 'https://docs.fal.ai/errors' }] })],
  ]);
  try {
    await production.advance(jid); // 결과 조회 500 → 같은 결과를 10번 다시 조회하지 않고 바로 다시 만들기
    let sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
    assert.equal(sc.scene_status, 'pending');
    assert.notEqual(sc.model_id, 'fal-ai/gpt-image-1.5/edit', '1번째 재시도: 다른 모델');
    assert.equal(db.J(sc.extra).provider_retries, 1);
    assert.equal(db.one('SELECT reconciliation_status AS st FROM budget_ledger WHERE id = ?', rid0).st, 'closed', '5xx 실패는 fal 미과금 → 예약 해제(정산 대기로 묶지 않음)');
    for (let i = 0; i < 12 && db.one('SELECT scene_status FROM generation_scenes WHERE id = ?', sid).scene_status !== 'failed'; i++) await production.advance(jid);
    sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
    assert.equal(submits.length, 2, `다시 만들기 최대 2번: ${submits.join(', ')}`);
    assert.ok(submits.every((u) => !/gpt-image-1\.5/.test(u)), '실패한 모델로 바로 다시 보내지 않음');
    assert.equal(sc.scene_status, 'failed');
    assert.equal(sc.error_code, 'PROVIDER_ERROR');
    assert.ok(!/[{]|"loc"|HTTP|downstream|prompt/i.test(sc.error_message), `짧은 안내만: ${sc.error_message}`);
    assert.match(sc.error_message, /요금은 나가지 않았어요/);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM budget_ledger WHERE job_id = ? AND transaction_type = 'reserve' AND reconciliation_status IN ('open', 'pending')", jid).n, 0, '실패한 요청 예약은 모두 해제');
    // 같은 모델이 연속 2번 공급자 오류 → 6시간 동안 계획·재시도에서 제외, 성공하면 바로 복구
    assert.equal(imageModel.isDown('fal-ai/gpt-image-1.5/edit'), null);
    imageModel.recordFailure('fal-ai/gpt-image-1.5/edit', 'downstream_service_error');
    assert.ok(imageModel.isDown('fal-ai/gpt-image-1.5/edit'));
    assert.equal(imageModel.usableModel('fal-ai/gpt-image-1.5/edit'), false);
    imageModel.recordSuccess('fal-ai/gpt-image-1.5/edit');
    assert.equal(imageModel.usableModel('fal-ai/gpt-image-1.5/edit'), true);
  } finally {
    mk.restore();
    db.run("DELETE FROM settings WHERE key = 'image_model_health'");
  }
});

test('원문 장면 분석: 영상 장면 5장 → 사람들이 반응한 핵심 순간·눈에 보이는 변화를 첫 장(신기한 순간)으로, 쿠팡 상품과 작동이 다르면 원문 작동 장면은 안 씀', async () => {
  const sourcescene = require('../server/services/sourcescene');
  const creative = require('../server/services/creative');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '매직 발포펜', 'produce')", OWNER).lastInsertRowid);
  await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'ss-ref.jpg', 'yellow'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  // 원문 게시물이 없으면 Gemini 호출 없이 "없음"
  const none = await sourcescene.analyze(OWNER, pid);
  assert.equal(none.status, 'none');
  const SCENE = {
    has_usage_scene: true, summary_ko: '아이가 그린 그림에 드라이기 바람을 쐬는 장면', selling_point_ko: '드라이기 바람만 쐬면 그림이 폭신하게 부풀어 오르는 신기함',
    setting: 'kids table at home', lighting: 'soft daylight', lighting_kind: 'normal', subjects: ['child', 'hands'], action: 'a child blows warm air from a hair dryer over a drawing',
    key_moment: 'the drawn lines visibly puff up into soft 3D shapes under the warm air', key_moment_ko: '선이 폭신하게 부풀어 오르는 순간', mood: 'playful', camera: 'top-down phone',
    has_transformation: true, transformation: 'flat pen lines on paper -> warm air from a hair dryer -> lines puff up into raised soft 3D shapes',
    function_shown: 'heat-activated puffy ink that rises with a hair dryer', function_matches_product: true, mismatch_ko: '', light_is_function: false, child_fits: true,
    hook_scene: 'Close top-down shot: warm air from a hair dryer on a unicorn drawing whose lines are visibly puffing up.', hook_scene_ko: '드라이기 바람에 그림이 부풀어 오르는 순간',
    process_scene: 'A child draws a unicorn with the puffy pen on white paper.', process_scene_ko: '발포펜으로 그림 그리기',
    usage_scenes: [{ scene: 'drawing with the pen', scene_ko: '그리기' }, { scene: 'touching the puffed lines', scene_ko: '만져 보기' }], shared: 'same kids table',
    video_recommended: true, video_reason_ko: '부풀어 오르는 움직임이 핵심', video_motion: 'the lines slowly rise as warm air passes over',
    process_steps: ['paint the sketch with the water brush', 'blow warm air with a hair dryer', 'the lines puff up into soft 3D'], process_ko: '워터브러시로 칠하고 → 드라이기 바람 → 폭신하게 부풀어 올라요',
    required_props: ['a hair dryer blowing warm air'], must_show: 'a hair dryer blowing onto the drawing AND the lines visibly puffing up', must_show_ko: '드라이기 바람과 부풀어 오르는 선', video_motion_ko: '칠하고 드라이기로 부풀리기',
    before_state: 'flat glossy marker lines, dryer in position', before_state_ko: '납작한 그림', result_look: 'matte bumpy foam texture like popcorn icing, raised about 3-5 mm',
  };
  let reply = SCENE;
  const asked = [];
  const mk = apiMock([[(u, o) => /generativelanguage/.test(u) && JSON.parse(o.body).contents[0].parts.some((x) => x.text?.includes('마케팅 핵심부터')),
    (u, o) => { asked.push(JSON.parse(o.body).contents[0].parts.filter((x) => x.inlineData || x.inline_data).length); return geminiReply(reply); }]]);
  try {
    const ss = await sourcescene.analyze(OWNER, pid, { videoBuffer: makeVideo(dir, 'ss-src.mp4', { size: '360x480', seconds: 4 }) });
    assert.equal(ss.status, 'ok');
    assert.equal(ss.version, sourcescene.SCENE_VERSION);
    assert.equal(ss.frame_files.length, 5, '영상에서 장면 5장');
    assert.equal(asked[0], 6, '판매 상품 사진 1 + 원문 장면 5');
    assert.ok(sourcescene.frameFile(pid, 1));
    assert.deepEqual(ss.permissions, { child: true, dark: false, pet: false, transform: true });
    const hook = analysis.buildImagePrompt({ product_name: '발포펜' }, null, { scene: ss.hook_scene }, 'hook', null, 0, { source: ss });
    assert.ok(hook.includes('TRANSFORMATION PERMISSION') && hook.includes('HOOK RULE') && hook.includes('puff up'), '첫 장 = 변화가 일어나는 순간');
    assert.ok(hook.includes('NO ADDED TEXT') && hook.includes('"After"'), '이미지 속 설명 글자·라벨 금지');
    assert.ok(hook.includes('PEOPLE PERMISSION'), '아이 등장은 원문이 그렇고 상품에 맞을 때만');
    assert.ok(hook.includes('MUST BE CLEARLY VISIBLE IN THIS IMAGE: a hair dryer') && hook.includes('REQUIRED PROPS') && hook.includes('-> blow warm air with a hair dryer ->'), '여러 단계 사용 과정·필요한 도구(드라이기)·첫 장 필수 요소');
    assert.match(sourcescene.reviewNote(ss), /드라이기/);
    const usage = analysis.buildImagePrompt({ product_name: '발포펜' }, null, null, 'usage', null, 0, { source: ss });
    assert.ok(usage.includes('A child draws a unicorn') && !usage.includes('HOOK RULE'), '② 사용 장면 = 원문의 사용 과정');
    assert.ok(!analysis.buildImagePrompt({ product_name: '발포펜' }, null, null, 'plain', null, 0, { source: ss }).includes('SOURCE SITUATION'), '안전 재시도는 기본 지시만');
    assert.match(sourcescene.reviewNote(ss), /눈에 보이는 변화/);
    const c = await creative.generate(OWNER, pid);
    assert.equal(c.angle_id, 'wow_moment', '변화가 확인되면 "신기한 순간" 콘셉트');
    assert.equal(c.scene, SCENE.hook_scene);
    assert.equal(c.source_key, ss.key);
    const mp = analysis.buildMotionPrompt({}, ss, ss.video_motion, false).prompt;
    assert.ok(mp.includes('REAL CHANGE') && mp.includes('only the people and hands already in the photo'));
    assert.ok(!/[가-힣]/.test(mp) && !mp.includes('AVOID') && !/\b(text|logo|watermark|subtitle)/i.test(mp), '영상 지시문은 영어·긍정 문장만 (금지어를 적으면 오히려 그림)');
    // 참고 영상처럼 "변화 중인 순간": 도구가 닿은 곳은 이미 변하고 나머지는 그대로 + 변한 뒤 실제 질감
    assert.ok(hook.includes('SHOW IT MID-CHANGE') && hook.includes('popcorn icing'), '첫 장 = 반은 변하고 반은 그대로인 순간, 실제 질감');
    assert.ok(!usage.includes('SHOW IT MID-CHANGE'), '변화 중 연출은 첫 장에만');
    const dp = analysis.buildDemoMotionPrompt({}, ss, null, 4, false).prompt;
    assert.ok(dp.includes('spreading from exactly where the action is working') && dp.includes('popcorn icing'), '시연 영상: 도구가 닿는 곳부터 차례로 변함');
    // 참고 사진(캡처) 올리기: 지금까지 분석한 장면에 더해서 다시 분석
    const before = ss.frame_files.length;
    asked.length = 0;
    const withPhoto = await sourcescene.analyze(OWNER, pid, { imageBuffers: [makeImage(dir, 'ss-cap.png', 'orange', '900x1200')] });
    assert.equal(withPhoto.frame_files.length, before + 1, '기존 장면 + 참고 사진');
    assert.equal(withPhoto.source.images, 1);
    assert.equal(asked[0], before + 2, '상품 사진 + 기존 장면 + 참고 사진을 함께 분석');

    // 원문은 드라이기(열)로 부푸는 펜인데 쿠팡 상품은 물로 부푸는 종이 → 원문 작동 장면은 쓰지 않음(허위 시연 방지)
    reply = { ...SCENE, function_matches_product: false, mismatch_ko: '원문은 열로 부푸는 펜, 쿠팡 상품은 물로 부푸는 종이예요' };
    const bad = await sourcescene.analyze(OWNER, pid, { force: true, videoBuffer: makeVideo(dir, 'ss-src2.mp4', { size: '360x480', seconds: 3 }) });
    assert.equal(bad.function_matches_product, false);
    assert.match(bad.mismatch_ko, /물로/);
    assert.equal(sourcescene.usable(bad), false);
    assert.deepEqual(sourcescene.promptLines(bad), []);
    assert.equal(sourcescene.reviewNote(bad), '');
    const c2 = await creative.ensure(OWNER, pid); // 예전(원문 기반) 콘셉트를 그대로 두지 않음
    assert.notEqual(c2.angle_id, 'wow_moment');
    assert.ok(!c2.from_source && c2.scene !== SCENE.hook_scene);
    // AI 판단이 틀렸을 때 판매자가 "같은 상품이 맞아요" → 원문 장면 사용, 다시 분석해도 유지
    const ok2 = sourcescene.confirmMatch(OWNER, pid, true);
    assert.equal(sourcescene.usable(ok2), true);
    assert.ok(sourcescene.promptLines(ok2).length > 0);
    const c3 = await creative.ensure(OWNER, pid);
    assert.equal(c3.angle_id, 'wow_moment', '확인 후 원문 핵심 순간으로 콘셉트 다시');
    const again = await sourcescene.analyze(OWNER, pid, { force: true, videoBuffer: makeVideo(dir, 'ss-src3.mp4', { size: '360x480', seconds: 3 }) });
    assert.equal(sourcescene.usable(again), true, '판매자 확인은 다시 분석해도 유지');
  } finally { mk.restore(); }
});

test('첫 장 검수: 상품의 핵심 순간(예: 드라이기 바람에 부풀어 오름)이 안 보이면 불합격', async () => {
  const review = require('../server/services/review');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '핵심 순간 검수', 'produce')", OWNER).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'km-ref.jpg', 'gray'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const img = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'km-ai.jpg', 'blue'), kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true, model: 'x' });
  let seen = '';
  const mk = apiMock([[(u, o) => /generativelanguage/.test(u) && /첫 장입니다/.test(o.body), (u, o) => { seen = o.body; return geminiReply({ ...PASS_REVIEW, key_moment_visible: false, failure_reasons: ['결과물만 있고 드라이기가 없음'] }); }]]);
  try {
    const r = await review.reviewImage(OWNER, img, [ref], { mustShow: '드라이기 바람과 부풀어 오르는 선' });
    assert.ok(seen.includes('드라이기 바람과 부풀어 오르는 선'));
    assert.equal(r.status, 'FAIL');
    assert.ok(r.critical.includes('첫 장 핵심 장면 누락'));
  } finally { mk.restore(); }
});

test('원문 분석 지시문: 구성품·단계 차이는 같은 상품으로 (드라이기/물 예시로 다른 상품이라 단정하지 않음)', () => {
  const src = fs.readFileSync(require.resolve('../server/services/sourcescene'), 'utf8');
  assert.ok(!src.includes('드라이기 열로 부푸는 펜과 물로 부푸는 종이는 다른 상품'));
  assert.ok(src.includes('상품 종류 자체가 다를 때만 false') && src.includes('애매하면 true'));
});

test('고른 AI 이미지 → 짧은 영상: 만들기 전에 예상 비용·남은 금액·추천을 보여주고, 검수 미통과·기능 꺼짐·250원 한도 초과면 막음', async () => {
  assert.equal(settings.DEFAULTS.production.feature_ai_clip, false, '서비스 기본값은 시연 영상 끔 (운영자가 켜야 함)');
  assert.equal(settings.DEFAULTS.budget.clip_cap_krw, 0, '기본은 스레드 한도 안에서만');
  settings.saveSection('production', { feature_ai_clip: true });
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '영상 테스트', 'produce')", OWNER).lastInsertRowid);
  const img = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: aiImageFile, kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true, model: 'fal-ai/flux-2-pro/edit' });
  db.run("UPDATE media_assets SET validation_status = 'fail' WHERE id = ?", img.id);
  let v = await production.videoFromImage(OWNER, img.id, { preview: true });
  assert.ok(v.blockers.some((b) => b.code === 'QA_FAILED'));
  db.run("UPDATE media_assets SET validation_status = 'pass' WHERE id = ?", img.id);
  v = await production.videoFromImage(OWNER, img.id, { preview: true });
  assert.equal(v.mode, 'motion', '원문 분석(변화)이 없으면 고른 장면을 움직이는 방식');
  assert.equal(v.ok, true, JSON.stringify(v.blockers));
  assert.ok(v.estimated_krw > 0 && v.estimated_krw <= v.room_krw, `예상 ${v.estimated_krw}원 / 남은 ${v.room_krw}원`);
  assert.equal(db.one('SELECT COUNT(*) AS n FROM generation_jobs WHERE product_id = ?', pid).n, 0, '미리보기는 작업·비용 없음');
  // 운영자 설정에서 시연 영상이 꺼져 있으면 막음
  settings.saveSection('production', { feature_ai_clip: false });
  try {
    v = await production.videoFromImage(OWNER, img.id, { preview: true });
    assert.ok(v.blockers.some((b) => b.code === 'FEATURE_DISABLED'));
    await assert.rejects(production.videoFromImage(OWNER, img.id), (e) => e.code === 'FEATURE_DISABLED');
  } finally { settings.saveSection('production', { feature_ai_clip: true }); }
  // 만들기: 고른 이미지를 첫 장면으로 하는 영상 작업
  const r = await production.videoFromImage(OWNER, img.id);
  const sc = db.one("SELECT * FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_video'", r.job.id);
  assert.equal(db.J(sc.extra).from_asset_id, img.id);
  assert.equal(db.one("SELECT COUNT(*) AS n FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_image'", r.job.id).n, 0, '움직이기 방식은 시작 장면을 따로 만들지 않음');
  assert.ok((await production.videoFromImage(OWNER, img.id, { preview: true })).blockers.some((b) => b.code === 'CONFLICT'), '진행 중이면 중복 생성 막음');
  db.run("UPDATE generation_jobs SET job_status = 'cancelled' WHERE id = ?", r.job.id);
  // 이 스레드에서 이미 많이 썼으면 남은 금액 안에서만
  require('../server/services/budget').recordSpent({ ownerId: OWNER, productId: pid, provider: 'fal', modelId: 'x', krw: 230, note: '테스트 사용분' });
  v = await production.videoFromImage(OWNER, img.id, { preview: true });
  assert.ok(v.blockers.some((b) => b.code === 'BUDGET_EXCEEDED' && /남은 금액/.test(b.message)), JSON.stringify(v.blockers));
  await assert.rejects(production.videoFromImage(OWNER, img.id), (e) => e.code === 'BUDGET_EXCEEDED');
  settings.saveSection('production', { feature_ai_clip: false });
});

test('시연 영상(변화 과정): 변화 전 시작 장면을 먼저 만들고 → 고른 이미지로 끝나는 처음·끝 지정 영상, 비용은 운영자가 정한 영상 한도로 따로', async () => {
  const sourcescene = require('../server/services/sourcescene');
  const budget = require('../server/services/budget');
  settings.saveSection('production', { feature_ai_clip: true });
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '매직 발포펜 영상', 'produce')", OWNER).lastInsertRowid);
  const img = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: aiImageFile, kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true, model: 'fal-ai/flux-2-pro/edit' });
  db.run("UPDATE media_assets SET validation_status = 'pass' WHERE id = ?", img.id);
  require('../server/services/products').patch(OWNER, pid, { attributes: { source_scene: {
    version: sourcescene.SCENE_VERSION, status: 'ok', key: 'video:t1', has_usage_scene: true, summary_ko: '드라이기로 그림 부풀리기',
    has_transformation: true, transformation: 'flat pen lines on paper -> warm air from a hair dryer -> lines puff up into raised soft 3D shapes',
    function_matches_product: true, process_steps: ['color the dinosaur sketch with the magic pen', 'blow warm air with a hair dryer', 'the lines puff up into soft 3D'],
    process_ko: '매직펜으로 칠하고 → 드라이기 바람 → 입체로 부풀어 올라요', required_props: ['a hair dryer blowing warm air'],
    video_recommended: true, video_reason_ko: '부풀어 오르는 순간이 핵심', video_motion: 'a hair dryer blows warm air and the dinosaur lines slowly puff up into soft 3D',
    video_motion_ko: '드라이기 바람에 공룡 그림이 입체로 부풀어 올라요', before_state: 'the dinosaur sketch is still flat colored pen lines on paper, a hair dryer in position', before_state_ko: '아직 납작한 공룡 그림, 드라이기를 대기 직전',
  } } });
  // 변화가 있는 상품 → 변화 과정 방식 추천. 스레드 250원 한도에는 안 들어가면 영상 한도를 안내
  let v = await production.videoFromImage(OWNER, img.id, { preview: true });
  assert.equal(v.mode, 'demo');
  assert.equal(v.suggested_mode, 'demo');
  assert.equal(v.label, 'Seedance 1.0 Lite · 처음→끝 장면', '같은 해상도면 저렴한 모델 먼저');
  assert.equal(v.seconds, 4, '3~5초 중 기본 4초');
  assert.deepEqual(v.second_choices, [3, 4, 5]);
  assert.deepEqual(v.model_choices.map((c) => c.id).sort(), ['fal-ai/bytedance/seedance/v1/lite/image-to-video', 'fal-ai/veo3.1/lite/first-last-frame-to-video']);
  const veo = await production.videoFromImage(OWNER, img.id, { preview: true, model_id: 'fal-ai/veo3.1/lite/first-last-frame-to-video' });
  assert.equal(veo.model_id, 'fal-ai/veo3.1/lite/first-last-frame-to-video', '직접 고른 모델');
  assert.deepEqual(veo.second_choices, [4, 6]);
  assert.ok(veo.estimated_krw > v.estimated_krw, `고품질 ${veo.estimated_krw}원 > 가성비 ${v.estimated_krw}원`);
  assert.equal(v.start_model.id, 'fal-ai/flux-pro/kontext', '시작 장면은 사진 편집에 강한 모델');
  assert.equal(v.start_ko, '아직 납작한 공룡 그림, 드라이기를 대기 직전');
  assert.equal(v.motion_ko, '드라이기 바람에 공룡 그림이 입체로 부풀어 올라요');
  assert.equal(v.scope, 'thread');
  assert.ok(v.blockers.some((b) => b.code === 'BUDGET_EXCEEDED' && /시연 영상 1개 상한/.test(b.hint)), JSON.stringify(v.blockers));
  const motion = await production.videoFromImage(OWNER, img.id, { preview: true, mode: 'motion' });
  assert.equal(motion.mode, 'motion', '직접 고르면 장면 움직이기 방식');
  // 운영자가 영상 한도를 정하면 스레드 한도와 따로 계산
  settings.saveSection('budget', { clip_cap_krw: 5000 });
  assert.equal(settings.getSection('budget').clip_cap_krw, 1000, '영상 한도 최대 1000원');
  settings.saveSection('budget', { clip_cap_krw: 600 });
  try {
    v = await production.videoFromImage(OWNER, img.id, { preview: true });
    assert.equal(v.scope, 'clip');
    assert.equal(v.ok, true, JSON.stringify(v.blockers));
    assert.ok(v.estimated_krw > 0 && v.estimated_krw <= 600, `예상 ${v.estimated_krw}원`);
    const before = budget.productSpent(pid).committed;
    const subs = {};
    const mk = apiMock([
      [(u, o) => /queue\.fal\.run\/fal-ai\/flux-pro\/kontext$/.test(u) && o.method === 'POST', (u, o) => { subs.start = JSON.parse(o.body); return json(200, { request_id: 'start-req-1', status_url: 'https://queue.fal.run/fal-ai/flux-pro/requests/start-req-1/status', response_url: 'https://queue.fal.run/fal-ai/flux-pro/requests/start-req-1' }); }],
      [(u, o) => /queue\.fal\.run\/fal-ai\/bytedance\/seedance\/v1\/lite\/image-to-video$/.test(u) && o.method === 'POST', (u, o) => { subs.video = JSON.parse(o.body); return json(200, { request_id: 'flf-req-1', status_url: 'https://queue.fal.run/fal-ai/bytedance/requests/flf-req-1/status', response_url: 'https://queue.fal.run/fal-ai/bytedance/requests/flf-req-1' }); }],
      [/requests\/(start|flf)-req-1\/status/, () => json(200, { status: 'COMPLETED' })],
      [/requests\/start-req-1$/, () => json(200, { images: [{ url: 'https://fal.media/out/start.jpg' }] })],
      [/fal\.media\/out\/start\.jpg/, () => bin(makeImage(dir, 'clip-start.jpg', 'red', '768x1024'), 'image/jpeg')],
      [/requests\/flf-req-1$/, () => json(200, { video: { url: 'https://fal.media/out/ai.mp4' } })],
    ]);
    let job;
    try {
      const r = await production.videoFromImage(OWNER, img.id, { start_ko: '아직 납작한 공룡 그림, 드라이기를 대기 직전', motion_ko: '드라이기 바람에 공룡 그림이 입체로 부풀어 올라요' });
      job = r.job;
      for (let i = 0; i < 20; i++) { await production.advance(job.id); if (production.getJob(job.id, OWNER).terminal) break; }
    } finally { mk.restore(); }
    // 시작 장면: 고른 이미지를 고쳐서(같은 사진의 몇 초 전) 만들고, 게시에는 넣지 않음
    assert.ok(subs.start, '시작 장면 요청');
    assert.match(subs.start.image_url, /^https:\/\/autopilot\.example\.com\/m\//);
    assert.match(subs.start.prompt, /a few seconds EARLIER/);
    assert.match(subs.start.prompt, /still flat colored pen lines/);
    assert.match(subs.start.prompt, /has NOT happened yet/);
    const startScene = db.one("SELECT * FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_image'", job.id);
    assert.equal(startScene.scene_status, 'done');
    const startAsset = db.one('SELECT * FROM media_assets WHERE id = ?', startScene.generated_asset_id);
    assert.equal(startAsset.include_in_post, 0, '시작 장면은 게시하지 않음');
    assert.equal(assets.listForProduct(pid, OWNER).find((x) => x.id === startAsset.id).clip_start, true, '화면에서는 시연 영상 재료로 표시(목록에서 숨김)');
    // 영상: 처음 = 시작 장면, 끝 = 고른 이미지, 4초·3:4 세로·카메라 고정 (모델마다 입력 이름이 다름)
    assert.ok(subs.video, '처음·끝 지정 영상 요청');
    assert.equal(subs.video.duration, '4');
    assert.equal(subs.video.aspect_ratio, '3:4');
    assert.equal(subs.video.camera_fixed, true);
    assert.ok(subs.video.image_url && subs.video.end_image_url && subs.video.image_url !== subs.video.end_image_url);
    assert.equal(subs.video.first_frame_url, undefined);
    assert.match(subs.video.prompt, /starts exactly on the first frame and ends exactly on the last frame/);
    assert.match(subs.video.prompt, /puff up/);
    assert.doesNotMatch(subs.video.prompt, /AVOID|logo|watermark|subtitle/i, '부정 프롬프트를 받지 않는 모델에는 금지어를 적지 않음 (적으면 오히려 그림)');
    assert.equal(subs.video.negative_prompt, undefined);
    assert.match(subs.video.prompt, /plain unedited camera footage/);
    assert.ok(subs.video.prompt.includes('Preserve the exact product'));
    assert.equal(db.one("SELECT scene_status FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_video'", job.id).scene_status, 'done');
    // 4초 완성 영상 (5초 미만이어도 시연 영상은 규격 통과)
    const fin = db.one("SELECT * FROM media_assets WHERE job_id = ? AND kind = 'final_video'", job.id);
    assert.ok(fin, `완성 영상 ${JSON.stringify(db.J(production.getJob(job.id, OWNER).outcomes || '{}'))}`);
    assert.ok(fin.duration >= 3.9 && fin.duration <= 4.2, `길이 ${fin.duration}`);
    assert.ok(fin.width * 4 === fin.height * 3, '3:4');
    // 영상 비용은 스레드 한도와 따로 (영상 한도 안에서 예약·정산)
    assert.equal(budget.productSpent(pid).committed, before, '스레드 사용액에 영상 비용이 더해지지 않음');
    assert.ok(budget.jobTotals(job.id).committed > 0 && budget.jobTotals(job.id).committed <= 600);
  } finally {
    settings.saveSection('budget', { clip_cap_krw: 0 });
    settings.saveSection('production', { feature_ai_clip: false });
  }
});

test('공급자에서 없어진 모델(GPT Image 1.5): 저장된 설정에 남아 있어도 자동으로 꺼지고 효과 이미지 모델은 FLUX Kontext로', () => {
  Object.assign(settings.RETIRED_MODELS, RETIRED_SAVED);
  try {
    const mm = settings.getSection('models');
    assert.equal(mm.image['fal-ai/gpt-image-1.5/edit'].enabled, false);
    assert.match(mm.image['fal-ai/gpt-image-1.5/edit'].retired, /404/);
    assert.equal(mm.default_image_model, 'fal-ai/flux-pro/kontext', '저장된 기본 모델이 없어진 모델이면 대신');
    assert.equal(settings.getSection('production').effect_image_model, 'fal-ai/flux-pro/kontext');
  } finally { for (const k of Object.keys(RETIRED_SAVED)) delete settings.RETIRED_MODELS[k]; }
  assert.equal(settings.getSection('models').image['fal-ai/gpt-image-1.5/edit'].enabled, true, '테스트 밖 시나리오는 그대로');
});

test('이미지 프롬프트·검수: 색상은 첫 번째 기준 이미지(판매 옵션) 기준', () => {
  const p = analysis.buildImagePrompt(ANALYSIS, null, null, 'usage', null, 0, {});
  assert.match(p, /PRODUCT COLOR: exactly the colors and pattern of reference image 1/);
  assert.ok(fs.readFileSync(require.resolve('../server/services/review'), 'utf8').includes('첫 번째 기준 이미지(판매하는 옵션)'));
});

test('쇼츠형 영상(동작 하나): 이미지마다 동작 계획 1번 → 짧은 영어 지시문, 시드댄스 기본·LongCat 자동 제외, 0.5초 프레임 검사로 깨끗한 앞부분만 쓰고 너무 짧으면 불합격 → 다음 지시문에 반영', async () => {
  settings.saveSection('production', { feature_ai_clip: true });
  settings.saveSection('budget', { clip_cap_krw: 600 });
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '단열 암막커튼', 'produce')", OWNER).lastInsertRowid);
  const img = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'curtain-ai.jpg', 'silver', '768x1024'), kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true, model: 'fal-ai/flux-2-pro/edit' });
  db.run("UPDATE media_assets SET validation_status = 'pass' WHERE id = ?", img.id);
  const PLAN = {
    product_look_en: 'silver quilted thermal curtain panel with white edge binding',
    action_en: 'the hand presses the lifted corner of the curtain flat against the window frame and smooths the edge with the palm',
    action_ko: '들린 커튼 모서리를 창틀에 눌러 붙여요', result_en: 'the bright light leaking around the corner disappears and the room becomes slightly dimmer', result_ko: '모서리로 새던 빛이 사라져요',
    end_en: 'the hand moves out of frame and the curtain stays flat and still', seconds: 4,
    before_en: 'the curtain corner is still lifted', before_ko: '아직 모서리가 들려 있어요',
    shorts_start_en: 'a woman seen from behind holds the curtain up by its two lower corners at the window, daylight still coming in',
    shorts_start_ko: '뒷모습의 여자가 창 앞에서 커튼 아래 두 모서리를 들고 있어요',
    shorts_action_en: 'she presses the curtain onto the window glass and smooths it flat with both palms',
    shorts_action_ko: '커튼을 창에 대고 두 손바닥으로 눌러 붙여요', invisible_benefit: true,
  };
  let planCalls = 0;
  let badFrom = 7; // 7번째 장면(3.25초)부터 화면 위에 그래픽 → 앞 2.95초만 사용
  let overlayAsked = 0;
  const subs = { kontext: [], video: [] };
  const idOf = (url) => Number(String(url).split('/m/')[1].split('.')[0]);
  const gemText = (o) => JSON.parse(o.body).contents[0].parts[0].text || '';
  const mk = apiMock([
    [(u, o) => /generativelanguage/.test(u) && gemText(o).startsWith('[고른 이미지]'), (u, o) => { planCalls++; assert.ok(gemText(o) && JSON.parse(o.body).contents[0].parts.length >= 3); return geminiReply(PLAN); }],
    [(u, o) => /generativelanguage/.test(u) && gemText(o).includes('0.5초마다 뽑은 장면'), (u, o) => {
      const n = JSON.parse(o.body).contents[0].parts.filter((p) => p.inlineData).length;
      overlayAsked = n;
      return geminiReply({ frames: Array.from({ length: n }, (_, i) => ({ index: i + 1, clean: i + 1 < badFrom, issue: i + 1 < badFrom ? '' : '화면 위에 앱 화면·글자가 겹침' })) });
    }],
    [(u, o) => /queue\.fal\.run\/fal-ai\/flux-pro\/kontext$/.test(u) && o.method === 'POST', (u, o) => { subs.kontext.push(JSON.parse(o.body)); return json(200, { request_id: 'sh-start-1', status_url: 'https://queue.fal.run/fal-ai/flux-pro/requests/sh-start-1/status', response_url: 'https://queue.fal.run/fal-ai/flux-pro/requests/sh-start-1' }); }],
    [(u, o) => /queue\.fal\.run\/fal-ai\/bytedance\/seedance\/v1\/lite\/image-to-video$/.test(u) && o.method === 'POST', (u, o) => { subs.video.push(JSON.parse(o.body)); const k = `sh-vid-${subs.video.length}`; return json(200, { request_id: k, status_url: `https://queue.fal.run/fal-ai/bytedance/requests/${k}/status`, response_url: `https://queue.fal.run/fal-ai/bytedance/requests/${k}` }); }],
    [/requests\/sh-(start|vid)-\d+\/status/, () => json(200, { status: 'COMPLETED' })],
    [/requests\/sh-start-1$/, () => json(200, { images: [{ url: 'https://fal.media/out/sh-start.jpg' }] })],
    [/fal\.media\/out\/sh-start\.jpg/, () => bin(makeImage(dir, 'sh-start.jpg', 'purple', '768x1024'), 'image/jpeg')],
    [/requests\/sh-vid-\d+$/, () => json(200, { video: { url: 'https://fal.media/out/ai.mp4' } })],
  ]);
  const SEED = 'fal-ai/bytedance/seedance/v1/lite/image-to-video';
  const st0 = production.clipModelStats()[SEED] || { tries: 0, passes: 0 }; // 앞선 테스트의 시드댄스 기록
  const run = async (opts) => {
    const r = await production.videoFromImage(OWNER, img.id, opts);
    for (let i = 0; i < 25; i++) { await production.advance(r.job.id); if (production.getJob(r.job.id, OWNER).terminal) break; }
    return production.getJob(r.job.id, OWNER);
  };
  try {
    // 미리보기: 동작 계획(이미지마다 1번) → 판매자가 읽는 한국어, 길이는 동작에 맞춤
    let v = await production.videoFromImage(OWNER, img.id, { preview: true });
    assert.equal(v.ok, true, JSON.stringify(v.blockers));
    assert.equal(v.mode, 'motion');
    assert.equal(v.planned, true);
    assert.equal(v.motion_ko, PLAN.action_ko);
    assert.equal(v.result_ko, PLAN.result_ko);
    assert.equal(v.invisible_benefit, true);
    assert.equal(v.seconds, 5, '이 장면 움직이기는 5초 고정');
    assert.deepEqual(v.second_choices, [5]);
    assert.equal(v.fixed_seconds, 5);
    assert.equal((await production.videoFromImage(OWNER, img.id, { preview: true, seconds: 3 })).seconds, 5, '길이를 바꿔 보내도 5초');
    assert.equal(v.model_id, 'fal-ai/bytedance/seedance/v1/lite/image-to-video', '시드댄스 Lite 기본');
    assert.deepEqual(Object.keys(v.mode_labels), ['motion', 'shorts', 'demo']);
    assert.equal(v.modes.shorts, true);
    const lc = v.model_choices.find((c) => /longcat/.test(c.id));
    assert.ok(lc && lc.manual_only && !lc.auto, '초저가 LongCat 은 직접 고를 때만');
    assert.ok(v.model_choices.findIndex((c) => /seedance/.test(c.id)) < v.model_choices.findIndex((c) => /veo3\.1\/lite\/image-to-video/.test(c.id)), '시드댄스 → Veo 순서');
    await production.videoFromImage(OWNER, img.id, { preview: true });
    assert.equal(planCalls, 1, '계획은 이미지마다 한 번만 (저장 후 재사용)');
    assert.equal(require('../server/services/clipplan').get(pid, img.id).action_en, PLAN.action_en);

    // ① 이 장면 움직이기: 고른 이미지 한 장에서 시작(끝 장면 없음), 짧은 영어 지시문
    const j1 = await run({});
    const b1 = subs.video[0];
    assert.ok(b1, '영상 요청');
    assert.equal(idOf(b1.image_url), img.id, '고른 이미지에서 시작');
    assert.equal(b1.end_image_url, undefined, '끝 장면 없이');
    assert.equal(b1.duration, '5', '5초로 생성');
    assert.match(b1.prompt, /one continuous 5-second shot/);
    assert.equal(b1.negative_prompt, undefined, '시드댄스는 부정 프롬프트 없음');
    assert.ok(!/[가-힣]/.test(b1.prompt), '지시문에 한국어 없음 (글자로 그려짐 방지)');
    assert.doesNotMatch(b1.prompt, /\b(text|logo|watermark|subtitle|caption|graphic|VERIFIED FEATURES)/i, '금지어·특징 목록을 적지 않음');
    for (const s of [PLAN.action_en, PLAN.result_en, PLAN.end_en, PLAN.product_look_en]) assert.ok(b1.prompt.includes(s), s);
    assert.ok(b1.prompt.length < 1400, `짧게 (${b1.prompt.length}자)`);
    // 프레임 검사: 3.25초부터 그래픽 → 앞 2.95초만 잘라 쓰고 검수 통과
    assert.equal(overlayAsked, 11, '5.4초 영상 → 0.5초마다 11장');
    assert.equal(j1.outcomes.overlay.bad_at, 3.25);
    assert.equal(j1.outcomes.finals.clip.trimmed.from, 3.25);
    const f1 = db.one('SELECT * FROM media_assets WHERE id = ?', j1.outcomes.finals.clip.asset_id);
    assert.ok(f1.duration >= 2.9 && f1.duration <= 3.0, `잘라 쓴 길이 ${f1.duration}`);
    assert.equal(j1.outcomes.finals.clip.review, 'PASS');
    assert.equal(production.lastClipFailure(img.id), null, '통과했으면 고칠 점 없음');

    // ② 쇼츠처럼 새로 시작: 사람이 상품을 막 쓰려는 첫 장면을 만들고 → 그 장면에서 동작 하나
    v = await production.videoFromImage(OWNER, img.id, { preview: true, mode: 'shorts' });
    assert.equal(v.seconds, 4, '쇼츠는 동작 길이에 맞춤(3~5초)');
    assert.equal(v.start_ko, PLAN.shorts_start_ko);
    assert.equal(v.motion_ko, PLAN.shorts_action_ko);
    assert.equal(v.start_model.id, 'fal-ai/flux-pro/kontext');
    badFrom = 3; // 1.25초부터 그래픽 → 깨끗한 앞부분이 3초 미만 → 불합격
    const j2 = await run({ mode: 'shorts' });
    const k = subs.kontext[0];
    assert.ok(k, '첫 장면 요청');
    assert.match(k.prompt, /FIRST FRAME of a short real-life smartphone video/);
    assert.ok(k.prompt.includes(PLAN.shorts_start_en) && k.prompt.includes(PLAN.product_look_en));
    assert.equal(idOf(k.image_url), img.id, '고른 이미지의 상품·방을 그대로');
    const startScene = db.one("SELECT * FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_image'", j2.id);
    const b2 = subs.video[1];
    assert.equal(idOf(b2.image_url), startScene.generated_asset_id, '새 첫 장면에서 시작');
    assert.equal(b2.end_image_url, undefined);
    assert.ok(b2.prompt.includes(PLAN.shorts_action_en) && b2.prompt.includes('only the person and hands already in the first frame'));
    assert.ok(!b2.prompt.includes(PLAN.result_en), '"이 장면 움직이기" 결과 문장은 쇼츠에 넣지 않음');
    assert.equal(j2.outcomes.finals.clip.review, 'FAIL');
    assert.equal(j2.outcomes.finals.clip.overlay_fail.bad_at, 1.25);
    const rv = db.one('SELECT * FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', j2.outcomes.finals.clip.asset_id);
    assert.match(db.J(rv.failure_reasons, [])[0], /1\.25초부터 화면 위에 앱 화면·글자가 겹침.*3초가 안 돼/);
    assert.equal(db.one('SELECT include_in_post FROM media_assets WHERE id = ?', j2.outcomes.finals.clip.asset_id).include_in_post, 0);

    // ③ 다시 만들 때: 지난 불합격 이유를 보여주고, 지시문에는 "글자" 같은 단어 대신 긍정 문장으로 반영 (자동 재시도·추가 비용 없음)
    const lf = production.lastClipFailure(img.id);
    assert.match(lf.reasons_ko[0], /1\.25초부터/);
    assert.match(lf.fix_en, /plain real footage/);
    assert.ok(!/text|logo|graphic/i.test(lf.fix_en));
    v = await production.videoFromImage(OWNER, img.id, { preview: true });
    assert.match(v.last_failure.reasons_ko[0], /1\.25초부터/);
    const r3 = await production.videoFromImage(OWNER, img.id, {});
    const sc3 = db.one("SELECT extra FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_video'", r3.job.id);
    assert.match(db.J(sc3.extra).clip.fix, /plain real footage/);
    const p3 = analysis.buildClipPrompt({ action: PLAN.action_en, fix: db.J(sc3.extra).clip.fix, seconds: 4 }, false).prompt;
    assert.match(p3, /LAST TRY WAS REJECTED: .*plain real footage/);
    db.run("UPDATE generation_jobs SET job_status = 'cancelled' WHERE id = ?", r3.job.id);

    // 모델별 합격률: 시드댄스 2번 중 1번 합격 → 아직 자동 선택 유지 (50% 미만일 때만 뒤로)
    const st = production.clipModelStats()[SEED];
    assert.deepEqual(st, { tries: st0.tries + 2, passes: st0.passes + 1 }, '이번에 2번 중 1번 합격');
    v = await production.videoFromImage(OWNER, img.id, { preview: true });
    assert.equal(v.model_id, 'fal-ai/bytedance/seedance/v1/lite/image-to-video');
    // LongCat 은 직접 고르면 사용 가능
    const lcv = await production.videoFromImage(OWNER, img.id, { preview: true, model_id: lc.id });
    assert.equal(lcv.model_id, lc.id);
  } finally {
    mk.restore();
    settings.saveSection('budget', { clip_cap_krw: 0 });
    settings.saveSection('production', { feature_ai_clip: false });
  }
});

// 커튼(창에 붙이는 150cm 퀼팅 패널) 실제 사례: 노을빛·어두운 감성 연출로 은색이 갈색이 되어 탈락 → 가성비 모델이 "탁자 위·손에 든" 연출을 따라 가방 모양으로 그려 다시 탈락
const CURTAIN_DESIGN = {
  physical: { size: '150cm x 150cm', scale: 'covers an entire standard bedroom window frame completely', handling: 'held by the upper corners with both hands to align and attach to the window frame', avoid: 'a tiny handheld piece of fabric' },
  operation: { orientation: 'kept upright and flat against the window surface', grip: 'both hands hold the upper corners', direction: 'flat against the window glass', output: 'blocks cold draft and sunlight' },
};

test('설치·대형 상품(창에 붙이는 커튼): 탁자 위·손에 든 연출과 색을 바꾸는 빛을 넣지 않고, 실제 설치 상태·본래 색을 지시', () => {
  const variety = require('../server/services/variety');
  assert.equal(analysis.isPlaced(CURTAIN_DESIGN.physical, CURTAIN_DESIGN.operation), true);
  assert.equal(analysis.isPlaced({ size: '20cm 4단', handling: 'held in one hand' }, { orientation: 'upright on a shelf' }), false, '작은 상품은 그대로');
  const tpl = { prompt: 'A hand holding the exact product at a front or 45-degree angle in a natural indoor space.' };
  const v = { role: 'hook', angle: 'close_detail', surface: 'oak', light: 'golden', look: 'moody' };
  const p = analysis.buildImagePrompt({ product_name: 'curtain', product_color: 'silver and black' }, tpl, { scene: 'heavy thermal curtains hanging by a window' }, 'hook', v, 0, CURTAIN_DESIGN);
  assert.match(p, /PLACEMENT \(overrides the scene concept and variation lines if they conflict\)/);
  assert.match(p, /never shrunk, folded, rolled up, turned into a small handheld object, or set on a table/);
  assert.ok(!p.includes('- Surface:') && !p.includes('light oak'), '탁자 바닥면 연출 없음');
  assert.ok(!p.includes('A hand holding the exact product'), '손에 든 템플릿 연출 없음');
  assert.ok(!p.includes('Close-up that fills most of the frame') && p.includes('whole product at full size in its real installed place'), '바짝 붙은 구도 대신 전체가 보이는 구도');
  assert.match(p, /COLOR ACCURACY: neutral white balance on the product/);
  for (const bad of ['Warm late-afternoon sunlight', 'moody low-key look', 'warm table lamp', 'Warm, cozy color tone']) assert.ok(!p.includes(bad), bad);
  // 모든 빛·느낌 선택지가 상품 색을 바꾸지 않는 문구
  for (const dim of ['light', 'look']) for (const x of variety.POOLS[dim]) assert.doesNotMatch(x.en, /^Warm|golden|moody low-key|warm table lamp/i, `${dim}.${x.id}`);
  // 작은 상품은 지금처럼 다양한 바닥면·구도
  const small = analysis.buildImagePrompt({ product_name: 'shelf' }, tpl, { scene: 's' }, 'hook', v, 0, { physical: { size: '20cm' } });
  assert.ok(small.includes('- Surface:') && small.includes('A hand holding the exact product') && !small.includes('PLACEMENT ('));
  // 예전에 저장된(목록에 없는) 연출 값이 있어도 오류 없이 그 줄만 생략
  assert.doesNotThrow(() => variety.promptLines({ role: 'hook', angle: 'gone', light: 'gone' }));
});

test('이미지 검수 불합격 → 1회 재생성은 한도 안의 가장 좋은 모델 + 연출 없는 안전 지시문 + 영어 고칠 점 (가성비 모델로 같은 연출 반복 금지)', async () => {
  const creative = require('../server/services/creative');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '단열 커튼 재생성', 'produce')", OWNER).lastInsertRowid);
  await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'qr-ref.jpg', 'silver'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  products.patch(OWNER, pid, { attributes: { creative: { angle_id: 'problem_solution', label: '문제 해결', scene: 'heavy thermal curtains hanging by a window', ...CURTAIN_DESIGN, design_version: creative.DESIGN_VERSION, usage_key: '' } } });
  const ref = db.one("SELECT id FROM media_assets WHERE product_id = ? AND kind = 'original_image'", pid);
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'qr-1', 215, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [{ order: 1, role: 'hook', model_id: 'fal-ai/flux-2-pro/edit' }] })).lastInsertRowid);
  const sid = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/flux-2-pro/edit', 'pending', ?)", jid,
    JSON.stringify({ role: 'hook', variety: { role: 'hook', angle: 'close_detail', surface: 'oak', light: 'golden', look: 'moody' } })).lastInsertRowid);
  const subs = [];
  let reviews = 0;
  const mk = apiMock([
    [(u, o) => /generativelanguage/.test(u) && JSON.parse(o.body).contents[0].parts[0].text.includes('실제 판매 상품의 기준 이미지'), () => (++reviews === 1
      ? geminiReply({ ...PASS_REVIEW, identity: 55, critical_failures: ['판매 옵션과 다른 색상'], failure_reasons: ['기준 이미지의 은색 퀼팅 커튼과 달리 황금빛/갈색 빛을 띰'] })
      : geminiReply(PASS_REVIEW))],
    [(u, o) => /queue\.fal\.run\/fal-ai\/(flux-2-pro\/edit|flux-pro\/kontext|gpt-image-1\.5\/edit)$/.test(u) && o.method === 'POST', (u, o) => { subs.push({ url: u, body: JSON.parse(o.body) }); const k = `qr-${subs.length}`; return json(200, { request_id: k, status_url: `https://queue.fal.run/x/requests/${k}/status`, response_url: `https://queue.fal.run/x/requests/${k}` }); }],
    [/requests\/qr-\d\/status/, () => json(200, { status: 'COMPLETED' })],
    [/requests\/qr-\d$/, () => json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] })],
  ]);
  try { for (let i = 0; i < 8; i++) { await production.advance(jid); if (production.getJob(jid, OWNER).terminal) break; } } finally { mk.restore(); }
  assert.equal(subs.length, 2, '처음 1번 + 불합격 재생성 1번');
  assert.match(subs[0].body.prompt, /VARIATION \(make this photo/);
  assert.match(subs[0].body.prompt, /PLACEMENT \(/, '처음부터 설치 상태 지시');
  assert.match(subs[1].url, /flux-2-pro\/edit$/, '재생성도 한도 안의 가장 좋은 모델 (가성비 모델로 내리지 않음)');
  const p2 = subs[1].body.prompt;
  assert.ok(!p2.includes('VARIATION (make this photo') && !p2.includes('hook image') && !p2.includes('hanging by a window'), '재생성은 연출·콘셉트 없는 안전 지시문');
  assert.match(p2, /THE PREVIOUS ATTEMPT WAS REJECTED FOR: the product colors were wrong/);
  assert.ok(!/황금빛|판매 옵션/.test(p2), '한국어 불합격 문장은 넣지 않음');
  assert.match(p2, /PLACEMENT \(/);
  assert.match(p2, /COLOR ACCURACY/);
  const sc = db.one('SELECT * FROM generation_scenes WHERE id = ?', sid);
  assert.equal(sc.validation_status, 'PASS');
  assert.match(db.J(sc.extra).fix_reasons_ko, /황금빛/, '화면 표시용 한국어 이유는 보관');
  assert.equal(db.one('SELECT include_in_post FROM media_assets WHERE id = ?', sc.generated_asset_id).include_in_post, 1, '합격한 재생성 이미지가 게시 대상');
});

/** 불합격 재생성 시나리오: reviewsFail = 불합격시킬 검수 횟수, first = 처음 모델, cap = 작업 한도 */
async function qaRun(tag, { reviewsFail, first = 'fal-ai/flux-2-pro/edit', cap = 1000, look = null }) {
  const creative = require('../server/services/creative');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, ?, 'produce')", OWNER, `단열 커튼 ${tag}`).lastInsertRowid);
  await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, `${tag}-ref.jpg`, 'silver'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  products.patch(OWNER, pid, { attributes: { creative: { angle_id: 'problem_solution', label: '문제 해결', scene: 'heavy thermal curtains hanging by a window', ...CURTAIN_DESIGN, look, design_version: creative.DESIGN_VERSION, usage_key: '' } } });
  const ref = db.one("SELECT id FROM media_assets WHERE product_id = ? AND kind = 'original_image'", pid);
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', ?, ?, 'generating_ai_image', ?)",
    OWNER, pid, `qa3-${tag}`, cap, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [{ order: 1, role: 'hook', model_id: first }] })).lastInsertRowid);
  const sid = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, ?, 'pending', ?)", jid, first,
    JSON.stringify({ role: 'hook', variety: { role: 'hook', angle: 'eye_level', light: 'daylight', look: 'clean' } })).lastInsertRowid);
  const subs = [];
  let reviews = 0;
  const fails = [
    { critical_failures: ['판매 옵션과 다른 색상'], failure_reasons: ['은색이 아니라 금색'], fix_en: 'keep the front bright silver, not gold' },
    { critical_failures: ['실제와 다른 설치 방법'], failure_reasons: ['커튼봉에 걸려 있음'], fix_en: 'press the panel flat against the glass, no rod' },
    { critical_failures: ['상품 형태 심각한 변형'], failure_reasons: ['주름이 생김'], fix_en: 'no pleats' },
  ];
  const mk = apiMock([
    [(u, o) => /generativelanguage/.test(u) && JSON.parse(o.body).contents[0].parts[0].text.includes('실제 판매 상품의 기준 이미지'), () => {
      const n = reviews++;
      return geminiReply(n < reviewsFail ? { ...PASS_REVIEW, identity: 50, ...fails[n % 3] } : PASS_REVIEW);
    }],
    [(u, o) => /queue\.fal\.run\/fal-ai\/(flux-2-pro\/edit|flux-pro\/kontext|gpt-image-1\.5\/edit)$/.test(u) && o.method === 'POST', (u, o) => { subs.push({ url: u, body: JSON.parse(o.body) }); const k = `${tag}-${subs.length}`; return json(200, { request_id: k, status_url: `https://queue.fal.run/x/requests/${k}/status`, response_url: `https://queue.fal.run/x/requests/${k}` }); }],
    [new RegExp(`requests/${tag}-\\d/status`), () => json(200, { status: 'COMPLETED' })],
    [new RegExp(`requests/${tag}-\\d$`), () => json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] })],
  ]);
  try { for (let i = 0; i < 14; i++) { await production.advance(jid); if (production.getJob(jid, OWNER).terminal) break; } } finally { mk.restore(); }
  return { pid, jid, sid, subs, reviews, sc: db.one('SELECT * FROM generation_scenes WHERE id = ?', sid) };
}

test('이미지 1장당 최대 3회 시도: 두 번 불합격하면 같은 품질 모델로 3번째, 고칠 점은 누적, 세 번 모두 불합격이면 멈추고 원문 이미지로', async () => {
  const r = await qaRun('qa3a', { reviewsFail: 2 });
  assert.equal(r.subs.length, 3, '처음 + 재생성 2회');
  assert.ok(r.subs.every((x) => /flux-2-pro\/edit$/.test(x.url)), '세 번 모두 같은 품질 모델');
  const p3 = r.subs[2].body.prompt;
  assert.match(p3, /attempt 3 of 3/);
  assert.ok(p3.includes('press the panel flat against the glass') && p3.includes('keep the front bright silver'), '이번·지난 검수의 고칠 점 모두');
  assert.ok(p3.indexOf('press the panel flat') < p3.indexOf('keep the front bright silver'), '최근 고칠 점이 앞에');
  assert.equal(r.sc.validation_status, 'PASS');
  const ex = db.J(r.sc.extra);
  assert.equal(ex.qa_tries, 2);
  assert.equal(ex.failed_asset_ids.length, 2);
  assert.equal(ex.first_model, 'fal-ai/flux-2-pro/edit');

  const all = await qaRun('qa3b', { reviewsFail: 9 });
  assert.equal(all.subs.length, 3, '세 번까지만 시도 (네 번째 없음)');
  assert.equal(all.sc.validation_status, 'FAIL');
  assert.equal(db.one("SELECT COUNT(*) AS c FROM media_assets WHERE product_id = ? AND kind = 'ai_image' AND include_in_post = 1", all.pid).c, 0, '불합격 이미지는 게시에서 빠짐');
  assert.equal(db.one("SELECT COUNT(*) AS c FROM media_assets WHERE product_id = ? AND kind = 'original_image' AND include_in_post = 1", all.pid).c, 1, '원문 이미지로 되돌림');
});

test('불합격 재생성은 처음 모델보다 싼 모델로 내리지 않음 (한도가 모자라면 시도하지 않음), 가성비 모델로 시작했으면 좋은 모델로', async () => {
  const budget = require('../server/services/budget');
  const it = (id) => budget.estimate({ aiImages: [{ model_id: id }] }).items.find((i) => i.model_id === id);
  const per = budget.itemMaxKrw(it('fal-ai/flux-2-pro/edit'));
  const kper = budget.itemMaxKrw(it('fal-ai/flux-pro/kontext'));
  assert.ok(kper < per);
  // 3번째에 FLUX.2 는 안 들어가고 Kontext 는 들어가는 한도 → 3번째 시도 없음
  const r = await qaRun('qa3c', { reviewsFail: 9, cap: per + kper }); // (이 시나리오의 첫 시도는 예약 없이 시작)
  assert.equal(r.subs.length, 2);
  assert.ok(!r.subs.some((x) => /kontext/.test(x.url)), '가성비 모델로 내리지 않음');
  // Kontext 로 시작한 장면은 재생성 때 FLUX.2 로
  const up = await qaRun('qa3d', { reviewsFail: 1, first: 'fal-ai/flux-pro/kontext' });
  assert.equal(up.subs.length, 2);
  assert.match(up.subs[0].url, /kontext$/);
  assert.match(up.subs[1].url, /flux-2-pro\/edit$/);
});

test('이미지 지시문: 영어 상품 신분증을 맨 앞에, 고칠 점·배치·색 규칙을 연출보다 먼저, 한국어 목록 대신 영어, 끝에 검수 기준 점검표', () => {
  const look = { name: 'insulating window cover panel', form: 'one flat rectangular quilted panel about 2 cm thick', colors: 'front: bright silver metallic; back: white', material: 'foil fabric over padding', parts: 'four suction cups at the corners; no rings', setting: 'pressed against an apartment bedroom window', not: 'not a curtain hanging from a rod', forbidden: ['pleats', 'curtain rod'] };
  const a = { product_name: '단열 커튼', product_identity: '은색 패널', verified_features: ['단열 효과'], product_color: '은색', product_material: '호일', usage_environment: '침실 창문', prohibited_ai_actions: ['과장 금지'] };
  const creativeObj = { scene: 'A cold winter morning by the window', image_guide: 'g' };
  const p = analysis.buildImagePrompt(a, null, creativeObj, 'hook', { role: 'hook', angle: 'eye_level', light: 'daylight', look: 'clean' }, 0, { ...CURTAIN_DESIGN, look, fixNotes: 'no pleats', attempt: 2 });
  const at = (t) => { const k = p.indexOf(t); assert.ok(k >= 0, `없음: ${t}`); return k; };
  assert.ok(at('Create a photorealistic') < at('PRODUCT IDENTITY'));
  assert.ok(at('PRODUCT IDENTITY') < at('THE PREVIOUS ATTEMPT WAS REJECTED FOR: no pleats'));
  assert.ok(at('REJECTED FOR') < at('PLACEMENT (') && at('PLACEMENT (') < at('COLOR ACCURACY') && at('COLOR ACCURACY') < at('SCENE CONCEPT (hook)'), '배치·색 규칙이 장면 연출보다 먼저');
  assert.ok(at('SCENE CONCEPT (hook)') < at('Place the product in a natural residential'), '촬영 느낌 문구는 뒤로');
  assert.ok(at('FINAL CHECK') > at('FORBIDDEN'), '점검표는 맨 끝');
  assert.ok(p.includes('- colors by part: front: bright silver metallic; back: white'));
  assert.ok(p.includes('- it is NOT: a curtain hanging from a rod'), '중복 not 제거');
  assert.ok(p.includes('SETTING: pressed against an apartment bedroom window') && p.includes('FORBIDDEN: pleats; curtain rod'));
  assert.ok(!/[가-힣]/.test(p), '상품 신분증이 있으면 한국어 없음');
  assert.ok(p.indexOf('PRODUCT IDENTITY') < 700, '앞부분만 읽는 모델도 상품 신분증을 읽음');
  // 신분증이 없으면 예전처럼 분석 결과로
  const old = analysis.buildImagePrompt(a, null, creativeObj, 'hook', null, 0, {});
  assert.ok(old.includes('PRODUCT: 단열 커튼') && old.includes('VERIFIED FEATURES: 단열 효과') && old.includes(analysis.FINAL_CHECK));
  // 신분증 정리: 한국어 항목은 버림
  const creative = require('../server/services/creative');
  const lk = creative.lookOf({ name: '창문 단열재', form: 'a flat panel', colors: 'silver front', forbidden: ['주름', 'pleats'] });
  assert.equal(lk.name, '');
  assert.deepEqual(lk.forbidden, ['pleats']);
  assert.equal(creative.lookOf({ name: 'x' }), null, '모양·색이 없으면 신분증 없음');
});

// 시계(천장 투사 LED 알람시계) 실제 사례: 12:00 이 영상 중간에 12:13 으로 바뀌고 투사 숫자는 그대로 → 검수 93점 통과
test('화면·투사 숫자가 있는 상품: 동작 계획이 화면 숫자를 읽어 모든 지시문에 고정, 변화 과정 추천 안 함, 0.5초 검사에서 숫자가 바뀌면 그 앞까지만', async () => {
  settings.saveSection('production', { feature_ai_clip: true });
  settings.saveSection('budget', { clip_cap_krw: 600 });
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '천장 투사 LED 디지털 알람시계', 'produce')", OWNER).lastInsertRowid);
  const img = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'clock-ai.jpg', 'navy', '768x1024'), kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true, model: 'fal-ai/flux-2-pro/edit' });
  db.run("UPDATE media_assets SET validation_status = 'pass' WHERE id = ?", img.id);
  const DISPLAY = 'front LED display: 12:00 with a small PM; projection on the ceiling: PM 12:00';
  const PLAN = {
    has_display: true, display_text_en: DISPLAY,
    product_look_en: 'small white rounded alarm clock with a red LED display and a projector lens on top',
    action_en: 'a hand reaches in, rests next to the clock for a moment and moves away',
    action_ko: '손이 시계 옆에 잠깐 머물다 빠져요', result_en: 'the room light dims slightly so the projected time on the ceiling looks clearer', result_ko: '방이 조금 어두워져 천장 시간이 또렷해져요',
    end_en: 'everything stays still, the display and the projected time unchanged', seconds: 4,
    before_en: 'the same bedroom a moment earlier with the room light a little brighter, the display and projection exactly the same', before_ko: '조금 더 밝은 방',
    shorts_start_en: 'a person seen from behind lies in bed looking up at the ceiling', shorts_start_ko: '침대에 누워 천장을 보는 뒷모습',
    shorts_action_en: 'the person reaches over and rests a hand next to the clock', shorts_action_ko: '손을 시계 옆에 둬요', invisible_benefit: false,
  };
  let overlayPrompt = '';
  let finalReviewPrompt = '';
  let planAsk = '';
  let changeFrom = 8; // 8번째 장면(3.75초)부터 숫자가 12:13 으로 바뀜
  const subs = [];
  const gemText = (o) => JSON.parse(o.body).contents[0].parts[0].text || '';
  const mk = apiMock([
    [(u, o) => /generativelanguage/.test(u) && gemText(o).startsWith('[고른 이미지]'), (u, o) => {
      planAsk = JSON.parse(o.body).contents[0].parts.map((x) => x.text || '').join('\n');
      return geminiReply(PLAN);
    }],
    [(u, o) => /generativelanguage/.test(u) && gemText(o).includes('0.5초마다 뽑은 장면'), (u, o) => {
      overlayPrompt = gemText(o);
      const n = JSON.parse(o.body).contents[0].parts.filter((p) => p.inlineData).length;
      return geminiReply({ frames: Array.from({ length: n }, (_, i) => (i + 1 < changeFrom
        ? { index: i + 1, clean: true, issue: '', display_read: '12:00 / PM 12:00' }
        : { index: i + 1, clean: false, issue: '상품 화면 숫자가 바뀜(12:00 → 12:13)', display_read: '12:13 / PM 12:00' })) });
    }],
    [(u, o) => /generativelanguage/.test(u) && gemText(o).includes('영상의 시작·25%'), (u, o) => { finalReviewPrompt = gemText(o); return geminiReply(PASS_REVIEW); }],
    [(u, o) => /queue\.fal\.run\/fal-ai\/bytedance\/seedance\/v1\/lite\/image-to-video$/.test(u) && o.method === 'POST', (u, o) => { subs.push(JSON.parse(o.body)); const k = `dp-vid-${subs.length}`; return json(200, { request_id: k, status_url: `https://queue.fal.run/fal-ai/bytedance/requests/${k}/status`, response_url: `https://queue.fal.run/fal-ai/bytedance/requests/${k}` }); }],
    [/requests\/dp-vid-\d+\/status/, () => json(200, { status: 'COMPLETED' })],
    [/requests\/dp-vid-\d+$/, () => json(200, { video: { url: 'https://fal.media/out/ai.mp4' } })],
  ]);
  try {
    const v = await production.videoFromImage(OWNER, img.id, { preview: true });
    assert.equal(v.ok, true, JSON.stringify(v.blockers));
    assert.match(planAsk, /has_display \/ display_text_en/, '계획 지시문이 화면 숫자를 묻는다');
    assert.equal(v.display, DISPLAY, '화면 숫자를 미리보기에 알려 줌');
    assert.notEqual(v.suggested_mode, 'demo', '숫자가 나타나는 변화 과정은 추천하지 않음');
    const plan = require('../server/services/clipplan').get(pid, img.id);
    assert.equal(plan.has_display, true);
    assert.equal(plan.display_text_en, DISPLAY);

    // 워터마크를 켜 두면 최종 편집에 들어가고, 검수자는 감점하지 않음
    require('../server/services/watermark').save(OWNER, { enabled: true, text: '@clock.pick', position: 'top_left', size: 'small' });
    const r = await production.videoFromImage(OWNER, img.id, { mode: 'motion' });
    for (let i = 0; i < 25; i++) { await production.advance(r.job.id); if (production.getJob(r.job.id, OWNER).terminal) break; }
    require('../server/services/watermark').save(OWNER, { enabled: false });
    const j = production.getJob(r.job.id, OWNER);
    assert.deepEqual({ ...j.outcomes.finals.clip.watermark, font_px: 0, tone: '' }, { text: '@clock.pick', position: 'top_left', requested: 'top_left', size: 'small', font_px: 0, tone: '' });
    assert.match(finalReviewPrompt, /"@clock\.pick"는 판매자가 넣은 워터마크/);
    const body = subs[0];
    assert.ok(body, '영상 요청');
    assert.ok(body.prompt.includes(`DISPLAY LOCK (the product's own built-in display, part of the product): ${DISPLAY}`), '영상 지시문에 화면 숫자 고정');
    assert.match(body.prompt, /the time never advances/);
    assert.doesNotMatch(body.prompt, /\b(text|logo|watermark|subtitle|caption|graphic)/i, '글자를 부르는 단어 없음');
    // 0.5초 검사: 화면 숫자를 프레임마다 읽게 하고, 바뀐 곳(3.75초) 앞까지만 사용
    assert.ok(overlayPrompt.includes(DISPLAY) && /display_read/.test(overlayPrompt), '프레임 검사가 화면 숫자를 읽음');
    assert.equal(j.outcomes.overlay.bad_at, 3.75);
    assert.match(j.outcomes.overlay.issue, /12:00 → 12:13/);
    assert.equal(j.outcomes.finals.clip.trimmed.from, 3.75);
    const f = db.one('SELECT duration FROM media_assets WHERE id = ?', j.outcomes.finals.clip.asset_id);
    assert.ok(f.duration >= 3.4 && f.duration <= 3.5, `숫자가 바뀌기 전까지 ${f.duration}초`);
    assert.ok(finalReviewPrompt.includes(DISPLAY) && finalReviewPrompt.includes('화면 숫자·글자 변형'), '최종 검수도 숫자를 비교');

    // 숫자가 처음부터 틀어지면 불합격 → 다음 지시문에 숫자 고정 고칠 점
    changeFrom = 2;
    const r2 = await production.videoFromImage(OWNER, img.id, { mode: 'motion' });
    for (let i = 0; i < 25; i++) { await production.advance(r2.job.id); if (production.getJob(r2.job.id, OWNER).terminal) break; }
    const j2 = production.getJob(r2.job.id, OWNER);
    assert.equal(j2.outcomes.finals.clip.review, 'FAIL');
    assert.equal(j2.outcomes.finals.clip.watermark, undefined, '끄면 넣지 않음');
    const lf = production.lastClipFailure(img.id);
    assert.match(lf.reasons_ko.join(' '), /12:13/);
    assert.match(lf.fix_en, /exactly the same digits in every frame/);
    // AI 시연 영상이 불합격이면 합격한 이미지로 사진 움직임 영상을 자동으로 (비용 0원) → 발행할 영상이 남음
    const fb = j2.outcomes.fallback;
    assert.ok(fb?.asset_id, JSON.stringify(fb));
    assert.equal(fb.sources[0], img.id, '고른 이미지부터');
    const pv = db.one('SELECT * FROM media_assets WHERE id = ?', fb.asset_id);
    assert.deepEqual([pv.kind, pv.generation_model, pv.validation_status, pv.include_in_post, pv.ai_generated], ['final_video', 'photo-motion', 'pass', 1, 1]);
    assert.equal(j2.totals.spent, production.getJob(r2.job.id, OWNER).totals.spent, '대신 만든 영상은 비용 없음');
    assert.equal(j.outcomes.fallback, undefined, '합격한 AI 영상이 있으면 만들지 않음');
  } finally {
    mk.restore();
    settings.saveSection('budget', { clip_cap_krw: 0 });
    settings.saveSection('production', { feature_ai_clip: false });
  }
});

test('화면 숫자 고정 지시문: 시작 장면·변화 전 장면·부정 지시, 화면 없는 상품은 그대로', () => {
  const D = 'front LED display: 12:00';
  assert.equal(analysis.displayLock(''), '');
  assert.equal(analysis.displayLock('앞면 12:00'), '', '한국어는 넣지 않음(글자로 그려짐)');
  assert.match(analysis.displayLock(D, 'image'), /Keep these exact digits.*do not turn the display or projection off/);
  const st = analysis.buildStartScenePrompt({ product_name: 'LED clock' }, 'a person in bed', 'white clock', D);
  assert.ok(st.includes(`PRODUCT DISPLAY (part of the product, not added text): ${D}`));
  // 이미지 공통 "글자 금지"가 상품 화면 숫자까지 지우지 않게
  assert.match(st, /its own screen or projected digits\) stay exactly as they are/);
  const ss = { status: 'ok', has_transformation: true, transformation: 'the blank ceiling lights up with glowing digits', matches_product: true };
  const before = analysis.buildBeforeFramePrompt({ product_name: 'LED clock' }, ss, 'the room a moment earlier', D);
  assert.ok(!before.includes('glowing digits'), '숫자가 나타나는 변화를 지시하지 않음');
  assert.ok(before.includes(D));
  const clip = analysis.buildClipPrompt({ action: 'a hand rests next to the clock', change: 'digits appear on the ceiling', display: D, seconds: 4 }, true);
  assert.ok(!clip.prompt.includes('digits appear'), '변화 문장 대신 고정');
  assert.equal(clip.negative_prompt, analysis.CLIP_NEGATIVE_DISPLAY);
  assert.doesNotMatch(clip.negative_prompt, /(^|, )(text|letters|words|numbers)(,|$)/, '상품 화면 숫자를 지우는 금지어 없음');
  assert.match(clip.negative_prompt, /changing digits/);
  const plain = analysis.buildClipPrompt({ action: 'a hand presses the curtain', change: 'light disappears', seconds: 4 }, true);
  assert.ok(plain.prompt.includes('REAL CHANGE') && !plain.prompt.includes('DISPLAY LOCK'));
  assert.equal(plain.negative_prompt, analysis.CLIP_NEGATIVE);
  const review = require('../server/services/review');
  assert.equal(review.displayRule(''), '');
  assert.match(review.displayRule(D), /display_read/);
});

test('영상 워터마크: 계정별 저장·검증, 켜면 최종 영상에 반투명 문구(자동 위치는 가장 빈 모서리, 오른쪽 아래는 감점), 끄면 그대로', async () => {
  const wm = require('../server/services/watermark');
  const OTHER = 2;
  db.run("DELETE FROM settings WHERE key LIKE 'watermark:%'"); // 앞선 테스트에서 켰던 설정 지움
  assert.deepEqual(wm.get(OWNER), { enabled: false, text: '', position: 'auto', size: 'small' }, '기본은 꺼짐');
  assert.throws(() => wm.save(OWNER, { enabled: true, text: '   ' }), /문구를 입력/);
  assert.throws(() => wm.save(OWNER, { enabled: true, text: '가'.repeat(wm.MAX_LEN + 1) }), /24자까지/);
  assert.throws(() => wm.save(OWNER, { position: 'middle' }), /위치/);
  assert.throws(() => wm.save(OWNER, { size: 'huge' }), /크기/);
  let s = wm.save(OWNER, { enabled: true, text: ' @풀셀프 \n포스팅 😀 ', position: 'top_right', size: 'medium' });
  assert.deepEqual(s, { enabled: true, text: '@풀셀프 포스팅', position: 'top_right', size: 'medium' }, '줄바꿈·이모지 정리');
  s = wm.save(OWNER, { position: 'auto' });
  assert.equal(s.text, '@풀셀프 포스팅', '보낸 항목만 바뀜');
  assert.equal(s.position, 'auto');
  assert.equal(wm.get(OTHER).enabled, false, '다른 계정에는 영향 없음');

  // 배치: 여백 안쪽, 긴 문구는 가로 60% 안으로 줄임
  const L = wm.layout('bottom_right', 'FullSelfPosting', 'large', 720, 960);
  assert.equal(L.xExpr, `w-tw-${Math.round(720 * 0.045)}`);
  assert.equal(L.yExpr, `h-th-${Math.round(960 * 0.05)}`);
  const long = wm.fontPx('가'.repeat(24), 'large', 720, 960);
  assert.ok(long * 24 <= 720 * 0.6 + 1 && long >= 15, `긴 문구 글자 크기 ${long}`);
  assert.ok(wm.fontPx('abc', 'small', 720, 960) < wm.fontPx('abc', 'large', 720, 960));

  // 자동 위치: 가장 덜 복잡한 모서리. 같으면 오른쪽 아래(스레드 음소거 버튼)는 피함
  assert.equal(wm.pickAuto({ top_left: { busy: 9 }, top_right: { busy: 2 }, bottom_left: { busy: 5 }, bottom_right: { busy: 1 } }), 'bottom_right', '확실히 비어 있으면 오른쪽 아래도');
  assert.equal(wm.pickAuto({ top_left: { busy: 3 }, top_right: { busy: 3 }, bottom_left: { busy: 3 }, bottom_right: { busy: 2.5 } }), 'top_left');

  // 실제 합성: 위쪽이 복잡하고 아래 왼쪽이 밝고 평평한 영상 → 아래 왼쪽, 밝은 배경이라 어두운 글자
  const src = `${dir}/wm-src.mp4`;
  require('node:child_process').execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=720x960:rate=24:duration=3',
    '-vf', 'drawbox=x=0:y=480:w=360:h=480:color=white@1:t=fill,drawbox=x=360:y=480:w=360:h=480:color=gray@1:t=fill,noise=alls=40:allf=t', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', src]);
  const out = `${dir}/wm-out.mp4`;
  const info = await wm.apply(src, out, wm.get(OWNER));
  assert.equal(info.requested, 'auto');
  assert.ok(['bottom_left', 'bottom_right'].includes(info.position), `복잡한 위쪽을 피함: ${info.position}`);
  assert.equal(info.text, '@풀셀프 포스팅');
  const p = await ffmpeg.probe(out);
  assert.equal(ffmpeg.validateOutputSpec(p, { minSeconds: 2.9 }).ok, true, '규격(3:4·H.264·무음) 유지');
  assert.ok(Math.abs(p.duration - 3) < 0.1);
  assert.equal(await wm.apply(src, `${dir}/wm-off.mp4`, { ...wm.get(OWNER), enabled: false }), null, '꺼져 있으면 넣지 않음');
  assert.equal(fs.existsSync(`${dir}/wm-off.mp4`), false);
  assert.match(wm.reviewNote(info), /워터마크.*감점하거나/);
  assert.equal(wm.reviewNote({ error: 'x' }), '');
  wm.save(OWNER, { enabled: false });
});

test('빛·투사 방향(프로젝션 시계): 렌즈가 향하는 면에만 맺히게 설계 → 지시문 → 검수 탈락 → 고칠 점 넣어 다시 생성', async () => {
  const creativeSvc = require('../server/services/creative');
  const review = require('../server/services/review');
  // 빛·투사와 관계없는 상품은 분석 호출 없이 '해당 없음'
  const plainPid = Number(db.run("INSERT INTO products (owner_id, title, stage, attributes) VALUES (?, '원목 도마', 'produce', '{}')", OWNER).lastInsertRowid);
  let calls = 0;
  let mk = mockFetch([[/generateContent/, () => { calls++; return json(500, {}); }]]);
  assert.deepEqual((({ emits }) => ({ emits }))(await creativeSvc.ensureOptics(OWNER, plainPid)), { emits: false });
  mk.restore();
  assert.equal(calls, 0, '관계없는 상품은 호출(비용) 없음');
  // 프로젝션 시계: 사진을 보고 렌즈 방향·맺히는 면을 정함 (한 번만)
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, attributes) VALUES (?, '프로젝션 탁상 시계 LED', 'produce', ?)", OWNER,
    JSON.stringify({ creative: { angle_id: 'daily_scene', scene: 'A bedside table at night with the clock projecting the time on the wall.', physical: { size: '19 cm wide' } } })).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'clock-ref.jpg', 'black'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  const OPT = { emits: true, kind: 'projection', emitter: 'the round lens on top of the black projector arm at the right end', aim: 'up and slightly toward the front, the same side as the main display',
    adjustable: '', lands_on: 'the ceiling above and in front of the clock; never the wall behind the clock', framing: 'from the bed looking up: the clock at the bottom and the projected time on the ceiling',
    wrong: 'the projected time on the wall behind the clock while the lens faces forward', summary_ko: '렌즈가 위·앞쪽을 향해 시간은 천장에 맺혀요', evidence: 'product_photo_only' };
  let sawImg = false; calls = 0;
  mk = mockFetch([[/generateContent/, (u, o) => { calls++; sawImg = JSON.parse(o.body).contents[0].parts.some((x) => x.inlineData); return geminiReply(OPT); }]]);
  const o = await creativeSvc.ensureOptics(OWNER, pid);
  await creativeSvc.ensureOptics(OWNER, pid);
  mk.restore();
  assert.equal(calls, 1, '상품마다 한 번만');
  assert.ok(sawImg, '상품 사진을 보고 판단');
  assert.equal(o.emits, true);
  assert.equal(db.J(db.one('SELECT attributes FROM products WHERE id = ?', pid).attributes, {}).optics.lands_on, OPT.lands_on, '콘셉트와 별도로 저장');
  // 지시문: 상품 신분증 다음, 색·장면보다 앞에. 장면 콘셉트("뒤 벽에 투사")보다 우선
  const pr = analysis.buildImagePrompt({ product_name: 'clock' }, null, { scene: 'time projected on the wall behind' }, 'hook', null, 0, { optics: o });
  assert.ok(pr.includes('OUTPUT PHYSICS') && pr.includes('overrides the scene concept') && pr.includes(OPT.lands_on) && pr.includes('never appears on a surface behind or beside'));
  assert.ok(pr.indexOf('OUTPUT PHYSICS') < pr.indexOf('PRODUCT COLOR') && pr.indexOf('OUTPUT PHYSICS') < pr.indexOf('SCENE CONCEPT'));
  assert.match(pr, /softer and dimmer than the product's own display/);
  assert.ok(analysis.buildImagePrompt({ product_name: 'clock' }, null, null, 'plain', null, 0, { optics: o }).includes('OUTPUT PHYSICS'), '탈락 뒤 안전한 지시문에도');
  assert.ok(!analysis.buildImagePrompt({ product_name: 'board' }, null, null, 'hook', null, 0, { optics: { emits: false } }).includes('OUTPUT PHYSICS'));
  assert.match(analysis.fixNotesEn(['[즉시 탈락] 빛·투사·분사 방향이 물리적으로 불가능']), /land only where the emitting part actually points/);
  assert.match(review.physicsNote(o), /렌즈가 앞이나 위를 보는데 투사가 상품 뒤 벽에 맺히거나/);
  assert.ok(review.physicsNote(o).includes(OPT.lands_on));
  // 제작: 지시문에 물리 고정 → 검수가 "뒤 벽에 맺힘"으로 탈락 → 고칠 점을 넣어 다시 생성 → 통과
  const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', 'optics-1', 250, 'generating_ai_image', ?)",
    OWNER, pid, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [] })).lastInsertRowid);
  const sid = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'pending', '{}')", jid).lastInsertRowid);
  const prompts = []; let reviews = 0; let reviewText = ''; let physChecks = 0;
  mk = apiMock([
    // 투사 물리 검사(따로 1회): 보이는 사실만 → 코드가 판정. 1번째 사진은 렌즈가 앞·위인데 뒤 벽에 맺힘
    [(u, o2) => /generateContent/.test(u) && (JSON.parse(o2.body).contents[0].parts[0].text || '').includes('보이는 사실만 적으세요'), () => {
      physChecks++;
      return geminiReply(physChecks === 1 ? { output_visible: true, output_surface: 'wall_behind_product', emitter_visible: true, emitter_faces: 'up_toward_camera', note: '렌즈가 앞을 보는데 뒤 벽에 시간' }
        : { output_visible: true, output_surface: 'ceiling', emitter_visible: true, emitter_faces: 'up_toward_camera', note: '천장에 시간' });
    }],
    [(u, o2) => /queue\.fal\.run\/fal-ai\/.+\/edit$/.test(u) && o2.method === 'POST', (u, o2) => { prompts.push(JSON.parse(o2.body).prompt); return json(200, { request_id: `opt-${prompts.length}`, status_url: `https://queue.fal.run/x/requests/opt-${prompts.length}/status`, response_url: `https://queue.fal.run/x/requests/opt-${prompts.length}` }); }],
    [/requests\/opt-\d\/status/, () => json(200, { status: 'COMPLETED' })], [/requests\/opt-\d$/, () => json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] })],
    [(u, o2) => /generateContent/.test(u) && (JSON.parse(o2.body).contents[0].parts[0].text || '').includes('실제 판매 상품의 기준 이미지'), (u, o2) => {
      reviews++; reviewText = JSON.parse(o2.body).contents[0].parts[0].text;
      // 종합 검수는 (가벼운 모델처럼) 놓쳐서 통과시킴 → 따로 하는 물리 검사가 잡아야 함
      return geminiReply({ ...PASS_REVIEW, physics_correct: true });
    }],
    [/generateContent/, (u, o2) => {
      const t = JSON.parse(o2.body).contents.flatMap((c) => c.parts).map((x) => x.text || '').join(' ');
      if (t.includes('사진 디렉터')) return geminiReply({ physical: { size: '19 cm wide', scale: 'fits on a nightstand', handling: 'stands on a nightstand', avoid: 'a wall clock' }, operation: { orientation: 'standing upright', grip: '', hand_pose: '', actuation: 'a button on top', output: 'the projector lens', output_point: 'the lens on the arm', direction: 'up and forward', wrong: '', summary_ko: '', evidence: 'product_photo_only', confidence: 0.5, process_steps: [], tools: [] }, look: { name: 'projection alarm clock', form: 'a long black mirror box', colors: 'black with rainbow digits', material: 'glossy plastic', parts: 'projector arm at the right end', setting: 'a nightstand', not: 'not a wall clock', forbidden: [] }, scenes: [], shared: '' });
      return json(400, { error: { message: 'unexpected' } });
    }],
  ]);
  for (let i = 0; i < 8; i++) await production.advance(jid);
  mk.restore();
  assert.ok(prompts.length >= 2, `탈락 후 다시 생성 (${prompts.length})`);
  assert.ok(prompts[0].includes('OUTPUT PHYSICS') && prompts[0].includes(OPT.emitter));
  assert.ok(reviewText.includes('물리 점검') && reviewText.includes(OPT.lands_on), '검수에 이 상품의 빛·투사 기준 전달');
  assert.equal(physChecks, 2, '이미지마다 물리 검사 1회');
  assert.ok(prompts[1].includes('REJECTED FOR') && prompts[1].includes(`must land where ${OPT.emitter} points`), prompts[1].slice(0, 900));
  assert.ok(prompts[1].includes('OUTPUT PHYSICS'), '다시 만들 때도 물리 고정');
  const first = db.one("SELECT * FROM quality_reviews WHERE asset_id = (SELECT MIN(id) FROM media_assets WHERE product_id = ? AND kind = 'ai_image')", pid);
  assert.equal(first.review_status, 'FAIL', '투사가 렌즈 방향과 다르면 점수와 관계없이 탈락');
  assert.match(first.failure_reasons, /빛·투사·분사 방향이 물리적으로 불가능/);
  assert.match(first.failure_reasons, /나오는 부위는 위·앞쪽을 향하는데 투사된 화면이 상품 뒤 벽에 맺혀/);
  assert.equal(db.one('SELECT validation_status FROM generation_scenes WHERE id = ?', sid).validation_status, 'PASS');
  assert.equal(JSON.parse(db.one('SELECT outcomes FROM generation_jobs WHERE id = ?', jid).outcomes || '{}').gemini_calls >= 4, true, '물리 검사 호출도 비용에 집계');
  // 판정 규칙(순수 함수): 렌즈를 뒤로 돌린 게 보이면 뒤 벽도 가능, 투사가 안 보이면 해당 없음
  assert.equal(review.judgePhysics({ output_visible: true, output_surface: 'wall_behind_product', emitter_faces: 'away_from_camera' }, o).ok, true);
  assert.equal(review.judgePhysics({ output_visible: true, output_surface: 'wall_behind_product', emitter_faces: 'unclear' }, o).ok, false);
  assert.equal(review.judgePhysics({ output_visible: true, output_surface: 'ceiling', emitter_faces: 'up' }, o).ok, true);
  assert.equal(review.judgePhysics({ output_visible: false, output_surface: 'none', emitter_faces: 'unclear' }, o).ok, true);
});

test('시간 투사(프로젝션 시계): AI는 투사를 끈 방만 그리고, 투사된 시간·빛줄기는 렌즈 바로 위 빈 벽에 코드로 그림 → 방향이 항상 맞음', async () => {
  const projection = require('../server/services/projection');
  const creativeSvc = require('../server/services/creative');
  const review = require('../server/services/review');
  // 시간 읽기: 시간 형식만 합성 (별빛·그림 투사는 제외)
  assert.deepEqual(projection.timeOf('PM 12:00'), { time: '12:00', ampm: 'PM' });
  assert.deepEqual(projection.timeOf('07:30'), { time: '7:30', ampm: '' });
  assert.equal(projection.timeOf('starry sky'), null);
  assert.equal(projection.timeOf('12:80'), null, '잘못 그린 화면 숫자는 쓰지 않음');
  // 분석 결과 → 합성 대상 표시 (시간을 투사하는 상품만)
  const base = { emits: true, kind: 'projection', emitter: 'the lens on top of the projector arm at the right end', aim: 'up', adjustable: '', lands_on: 'the wall behind or the ceiling', framing: '', wrong: '', summary_ko: '시간을 벽·천장에 투사해요', evidence: 'product_photo_only' };
  const o = creativeSvc.opticsOf({ ...base, output_text: 'PM 12:00', output_color: 'Red' });
  assert.equal(o.composite, true); assert.equal(o.output_text, 'PM 12:00'); assert.equal(o.output_color, 'red');
  assert.equal(projection.active(o), true);
  assert.equal(creativeSvc.opticsOf({ ...base, kind: 'light_pattern', output_text: '' }).composite, undefined, '별빛 무늬는 기존 방식(물리 검사)');
  assert.equal(projection.active(creativeSvc.opticsOf({ ...base, output_text: '' })), false);
  // 지시문: 투사를 끈 방 + 렌즈 위 빈 벽 (기존 "OUTPUT PHYSICS" 대신)
  const pr = analysis.buildImagePrompt({ product_name: 'clock' }, null, { scene: 'red digits projected on the ceiling' }, 'hook', null, 0, { optics: o });
  assert.ok(pr.includes('PROJECTION SWITCHED OFF') && pr.includes('no light beam') && pr.includes('plain, flat and completely empty') && !pr.includes('OUTPUT PHYSICS'));
  // 투사부 자세를 바꾸라고 하면 모델이 모양까지 바꿈(원통형으로 길어짐) → 기준 사진 그대로 유지
  assert.ok(pr.includes('including its projector part, looks exactly as in reference image 1') && pr.includes('never drawn as a cylinder') && !/turned up and back/.test(pr));
  assert.ok(pr.indexOf('PROJECTION SWITCHED OFF') < pr.indexOf('SCENE CONCEPT'), '장면 콘셉트보다 앞(우선)');
  assert.match(pr, /Also rejected: any projected digits/);
  assert.ok(analysis.buildImagePrompt({ product_name: 'clock' }, null, null, 'plain', null, 0, { optics: o }).includes('PROJECTION SWITCHED OFF'), '탈락 뒤 안전한 지시문에도');
  // 지난 검수의 "투사 방향" 고칠 점은 빼고(투사를 그리지 않으므로), 다른 고칠 점은 그대로
  const fxLine = analysis.buildImagePrompt({ product_name: 'clock' }, null, null, 'plain', null, 0, { optics: o, fixNotes: analysis.fixNotesEn(['[즉시 탈락] 빛·투사·분사 방향이 물리적으로 불가능'], 'keep the silver stand under the clock') }).split('\n').find((l) => l.startsWith('THE PREVIOUS'));
  assert.ok(fxLine.includes('keep the silver stand') && !/projection|emitting part/.test(fxLine), fxLine);
  // 자리 정하기(순수 함수): 렌즈 바로 위, 상품 위로 띄움 / 빈 벽이 없거나 렌즈가 상품 밖이면 그리지 않음
  const lay = projection.layout('12:00', 'PM');
  const px = projection.toPx({ lens: [600, 700], product_box: [590, 200, 780, 740], wall_box: [20, 30, 560, 1000] }, 768, 1024);
  const pl = projection.place(px, 768, 1024, lay);
  assert.ok(!pl.skip && Math.abs(pl.cx - px.lens.x) <= 768 * 0.1 + 1 && pl.y1 < px.product.y0, JSON.stringify(pl));
  // 화면 가장자리에 붙지 않음 (실제 확인: 렌즈가 오른쪽에 있을 때 오른쪽 끝에 닿았음)
  const edge = projection.place(projection.toPx({ lens: [395, 818], product_box: [369, 104, 734, 910], wall_box: [0, 0, 369, 1000] }, 768, 1024), 768, 1024, lay);
  assert.ok(!edge.skip && edge.cx + (edge.pw * edge.key) / 2 <= 768 * 0.97 + 1, JSON.stringify(edge));
  assert.equal(projection.place(projection.toPx({ lens: [600, 700], product_box: [590, 200, 780, 740], wall_box: [0, 0, 0, 0] }, 768, 1024), 768, 1024, lay).skip, 'no_wall_space');
  assert.equal(projection.place(projection.toPx({ lens: [100, 100], product_box: [590, 200, 780, 740], wall_box: [20, 30, 560, 1000] }, 768, 1024), 768, 1024, lay).skip, 'lens_off_product');
  assert.equal(projection.place(projection.toPx({ lens: [600, 980], product_box: [590, 700, 780, 990], wall_box: [20, 0, 560, 400] }, 768, 1024), 768, 1024, lay).skip, 'no_wall_above_lens', '렌즈에서 옆으로 멀리 떨어진 벽에는 그리지 않음');
  // 그리기: 투사 자리와 렌즈는 붉게 밝아지고, 멀리 떨어진 곳은 그대로
  const rgb = new Uint8ClampedArray(768 * 1024 * 3).fill(40);
  projection.render(rgb, 768, 1024, pl, { time: '12:00', ampm: 'PM', color: 'red' });
  const at = (x, y) => Array.from(rgb.slice((y * 768 + x) * 3, (y * 768 + x) * 3 + 3));
  let lit = 0;
  for (let y = pl.y0; y < pl.y1; y++) for (let x = pl.cx - (pl.pw >> 1); x < pl.cx + (pl.pw >> 1); x++) { const [r, g] = at(x, y); if (r > 120 && r > g + 60) lit++; }
  assert.ok(lit > 500, `투사된 숫자 (${lit}px)`);
  assert.ok(at(px.lens.x, px.lens.y)[0] > 200, '렌즈 불빛');
  assert.deepEqual(at(20, 1000), [40, 40, 40], '먼 곳은 그대로');
  assert.ok(at(px.lens.x, px.lens.y - 40)[0] <= 42, '기본: 공중 빛줄기 없음 (실제 사용 사진에는 거의 안 보임)');
  const rgbB = new Uint8ClampedArray(768 * 1024 * 3).fill(40);
  projection.render(rgbB, 768, 1024, pl, { time: '12:00', ampm: 'PM', color: 'red', beam: true });
  assert.ok(rgbB[((px.lens.y - 40) * 768 + px.lens.x) * 3] > 45, '참고 사진에 빛줄기가 보이면 옅게 그림');
  // 참고 사진에서 본 투사 크기(상품 폭 대비)로, 자리보다 크게는 안 그림
  const prodW = px.product.x1 - px.product.x0;
  const smallPl = projection.place(px, 768, 1024, lay, { sizeRatio: 0.6 });
  assert.ok(!smallPl.skip && Math.abs(smallPl.pw - Math.round(0.6 * prodW)) <= 2 && smallPl.pw < pl.pw, JSON.stringify({ smallPl, prodW, pw: pl.pw }));
  assert.ok(projection.place(px, 768, 1024, lay, { sizeRatio: 2.2 }).pw <= pl.pw);
  // 합성해도 원본의 메타데이터(AI 출처 정보 등)는 그대로
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 0x0c]), Buffer.from('Exif\0\0AIGN')]);
  const src = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, Buffer.from([0xff, 0xda, 0x00, 0x02, 0xff, 0xd9])]);
  const dst = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xda, 0x00, 0x02, 0xff, 0xd9]);
  assert.ok(projection.copyJpegMeta(src, dst).includes(Buffer.from('Exif\0\0AIGN')));

  // 제작: 투사를 끈 방 → 렌즈 찾기 → 합성 → 검수(투사 방향 대신 합성 티만, 따로 하는 물리 검사 없음)
  const OPT = { ...o, key: '2||', at: db.now() };
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, attributes) VALUES (?, '프로젝션 탁상 시계 LED', 'produce', ?)", OWNER,
    JSON.stringify({ optics: OPT, creative: { angle_id: 'daily_scene', scene: 'A bedside table at night.', physical: { size: '19 cm wide' } } })).lastInsertRowid);
  const ref = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'proj-ref.jpg', 'black'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  const mkJob = (key) => {
    const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', ?, 250, 'generating_ai_image', ?)",
      OWNER, pid, key, JSON.stringify({ options: { ai_image: true }, reference_asset_id: ref.id, finals: [], ai_images: [] })).lastInsertRowid);
    const sid = Number(db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, 1, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'pending', '{}')", jid).lastInsertRowid);
    return { jid, sid };
  };
  const run = async (jid, locateReply) => {
    const seen = { prompts: [], locates: 0, phys: 0, reviewText: '' };
    const mk = apiMock([
      [(u, o2) => /generateContent/.test(u) && (JSON.parse(o2.body).contents[0].parts[0].text || '').includes('시간을 다른 면에 투사하는 상품'), () => { seen.locates++; return geminiReply(locateReply); }],
      [(u, o2) => /generateContent/.test(u) && (JSON.parse(o2.body).contents[0].parts[0].text || '').includes('보이는 사실만 적으세요'), () => { seen.phys++; return geminiReply({ output_visible: true, output_surface: 'ceiling', emitter_visible: true, emitter_faces: 'up', note: '천장' }); }],
      [(u, o2) => /queue\.fal\.run\/fal-ai\/.+\/edit$/.test(u) && o2.method === 'POST', (u, o2) => { seen.prompts.push(JSON.parse(o2.body).prompt); return json(200, { request_id: `pj-${jid}`, status_url: `https://queue.fal.run/x/requests/pj-${jid}/status`, response_url: `https://queue.fal.run/x/requests/pj-${jid}` }); }],
      [/requests\/pj-\d+\/status/, () => json(200, { status: 'COMPLETED' })], [/requests\/pj-\d+$/, () => json(200, { images: [{ url: 'https://fal.media/out/ai.jpg' }] })],
      [(u, o2) => /generateContent/.test(u) && (JSON.parse(o2.body).contents[0].parts[0].text || '').includes('실제 판매 상품의 기준 이미지'), (u, o2) => { seen.reviewText = JSON.parse(o2.body).contents[0].parts[0].text; return geminiReply({ ...PASS_REVIEW, physics_correct: true }); }],
      [/generateContent/, (u, o2) => {
        const t = JSON.parse(o2.body).contents.flatMap((c) => c.parts).map((x) => x.text || '').join(' ');
        if (t.includes('사진 디렉터')) return geminiReply({ physical: { size: '19 cm wide', scale: 'fits on a nightstand', handling: 'stands on a nightstand', avoid: 'a wall clock' }, operation: { orientation: 'standing upright', grip: '', hand_pose: '', actuation: 'a button on top', output: 'the projector lens', output_point: 'the lens on the arm', direction: 'up', wrong: '', summary_ko: '', evidence: 'product_photo_only', confidence: 0.5, process_steps: [], tools: [] }, look: { name: 'projection alarm clock', form: 'a long black box', colors: 'black', material: 'plastic', parts: 'projector arm at the right end', setting: 'a nightstand', not: 'not a wall clock', forbidden: [] }, scenes: [], shared: '' });
        return json(400, { error: { message: 'unexpected' } });
      }],
    ]);
    for (let i = 0; i < 6; i++) await production.advance(jid);
    mk.restore();
    return seen;
  };
  const LOC = { lens: [600, 700], product_box: [590, 200, 780, 740], wall_box: [20, 30, 560, 1000], already_projected: false, display_text: '12:00', note: '빈 벽 위 시계' };
  const j1 = mkJob('proj-1');
  const s1 = await run(j1.jid, LOC);
  assert.equal(s1.prompts.length, 1);
  assert.ok(s1.prompts[0].includes('PROJECTION SWITCHED OFF') && !s1.prompts[0].includes('OUTPUT PHYSICS'), '이미지 모델에는 투사를 끈 방');
  assert.equal(s1.locates, 1, '렌즈·빈 벽 찾기 1회');
  assert.equal(s1.phys, 0, '합성한 투사는 방향을 따로 검사하지 않음 (렌즈에 맞춰 그림)');
  assert.ok(s1.reviewText.includes('나중에 그려 넣은') && s1.reviewText.includes('12:00') && !s1.reviewText.includes('렌즈가 앞이나 위를 보는데'), '검수는 합성 티·화면 숫자 일치를 봄');
  const sc1 = db.one('SELECT * FROM generation_scenes WHERE id = ?', j1.sid);
  assert.equal(sc1.validation_status, 'PASS');
  const a1 = db.one('SELECT * FROM media_assets WHERE id = ?', sc1.generated_asset_id);
  assert.notDeepEqual(assets.readFile(a1), aiImageFile, '합성된 이미지로 저장');
  assert.equal(a1.ai_generated, 1, 'AI 생성 표시 유지');
  const { rgb: out1 } = await projection.decode(assets.absPath(a1.storage_key));
  const pl1 = projection.place(projection.toPx(LOC, 768, 1024), 768, 1024, projection.layout('12:00', 'PM'));
  let red = 0;
  for (let y = pl1.y0; y < pl1.y1; y += 2) for (let x = pl1.cx - (pl1.pw >> 1); x < pl1.cx + (pl1.pw >> 1); x += 2) { const i = (y * 768 + x) * 3; if (out1[i] > 90) red++; } // 파란 바탕(빨강 0)에 붉은 빛이 더해짐
  assert.ok(red > 100, `렌즈 위 벽에 붉은 시간 (${red})`);
  const tech = JSON.parse(db.one('SELECT technical FROM quality_reviews WHERE asset_id = ?', a1.id).technical || '{}');
  assert.equal(tech.projection?.applied, true); assert.equal(tech.projection.time, '12:00');
  assert.equal(db.J(sc1.extra, {}).projection.applied, true, '장면 기록에 합성 정보');
  assert.ok(JSON.parse(db.one('SELECT outcomes FROM generation_jobs WHERE id = ?', j1.jid).outcomes || '{}').gemini_calls >= 2, '렌즈 찾기도 비용에 집계');
  // 이미지 모델이 지시를 어기고 투사를 그렸으면: 합성하지 않고 평소처럼 물리 검사
  const j2 = mkJob('proj-2');
  const s2 = await run(j2.jid, { ...LOC, already_projected: true });
  assert.equal(s2.phys, 1, '이미 그려진 투사는 물리 검사');
  const sc2 = db.one('SELECT * FROM generation_scenes WHERE id = ?', j2.sid);
  assert.deepEqual(assets.readFile(db.one('SELECT * FROM media_assets WHERE id = ?', sc2.generated_asset_id)), aiImageFile, '원본 그대로');
  assert.equal(db.J(sc2.extra, {}).projection.reason, 'already_projected');
  assert.ok(s2.reviewText.includes('물리 점검') && !s2.reviewText.includes('나중에 그려 넣은'));
});

test('상품 신분증: 원문 영상·사용 사진이 섞여 있으면 판매 사진만 보고 따로 만듦 (비슷한 다른 모델의 색·모양이 섞이지 않게)', async () => {
  const creativeSvc = require('../server/services/creative');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, attributes) VALUES (?, '무지개 프로젝션 시계', 'produce', '{}')", OWNER).lastInsertRowid);
  await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'lk-ref.jpg', 'black'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'lk-use.jpg', 'white'), kind: 'original_image', sourceType: 'usage_ref', rights: 'reference_only' });
  const MIXED = { name: 'projection alarm clock', form: 'a clock with a tall cylindrical projection head', colors: 'black body, bright white LED digits', material: 'plastic', parts: 'cylinder head', setting: 'nightstand', not: 'not a wall clock', forbidden: [] };
  const PHOTO = { name: 'projection alarm clock', form: 'a long mirror box with a small rectangular box-shaped projector block at the right end', colors: 'black mirror front, rainbow gradient LED digits, silver stand', material: 'glossy acrylic', parts: 'projector block with a round lens on top', setting: 'nightstand', not: 'not a cylinder projector', forbidden: ['white digits'] };
  let lookCalls = 0; let lookImgs = 0;
  const mk = mockFetch([[/generateContent/, (u, o) => {
    const body = JSON.parse(o.body);
    const t = body.contents.flatMap((c) => c.parts).map((x) => x.text || '').join(' ');
    if (t.includes('상품 신분증"을 만드세요')) { lookCalls++; lookImgs = body.contents[0].parts.filter((x) => x.inlineData).length; return geminiReply(PHOTO); }
    if (t.includes('사진 디렉터') || (body.systemInstruction?.parts?.[0]?.text || '').includes('사진 디렉터')) return geminiReply({ physical: { size: '15 cm', scale: 'nightstand', handling: 'stands', avoid: '' }, operation: { orientation: 'upright', grip: '', hand_pose: '', actuation: 'button', output: 'lens', output_point: 'lens', direction: 'up', wrong: '', summary_ko: '', evidence: 'usage_photo', confidence: 0.5, process_steps: [], tools: [] }, look: MIXED, scenes: [], shared: '' });
    return json(400, { error: { message: 'unexpected' } });
  }]]);
  const d = await creativeSvc.ensureDesign(OWNER, pid, { effects: false });
  mk.restore();
  assert.equal(lookCalls, 1);
  assert.equal(lookImgs, 1, '판매 사진만 (사용 사진·원문 영상 장면 제외)');
  assert.match(d.look.colors, /rainbow/); assert.match(d.look.form, /box-shaped/);
  assert.match(db.J(db.one('SELECT attributes FROM products WHERE id = ?', pid).attributes, {}).creative.look.colors, /rainbow/, '저장도 판매 사진 기준');
  // 신분증 호출이 실패하면 설계 결과 그대로 (제작은 계속)
  const pid2 = Number(db.run("INSERT INTO products (owner_id, title, stage, attributes) VALUES (?, '시계2', 'produce', '{}')", OWNER).lastInsertRowid);
  await assets.saveBuffer({ ownerId: OWNER, productId: pid2, buffer: makeImage(dir, 'lk-ref2.jpg', 'gray'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  await assets.saveBuffer({ ownerId: OWNER, productId: pid2, buffer: makeImage(dir, 'lk-use2.jpg', 'olive'), kind: 'original_image', sourceType: 'usage_ref', rights: 'reference_only' });
  const mk2 = mockFetch([[/generateContent/, (u, o) => {
    const body = JSON.parse(o.body);
    if ((body.systemInstruction?.parts?.[0]?.text || '').includes('사진 디렉터')) return geminiReply({ physical: { size: '15 cm', scale: '', handling: '', avoid: '' }, operation: { orientation: '', grip: '', hand_pose: '', actuation: '', output: 'lens', output_point: '', direction: '', wrong: '', summary_ko: '', evidence: 'usage_photo', confidence: 0.5, process_steps: [], tools: [] }, look: MIXED, scenes: [], shared: '' });
    return json(500, {});
  }]]);
  const d2 = await creativeSvc.ensureDesign(OWNER, pid2, { effects: false });
  mk2.restore();
  assert.match(d2.look.colors, /white/);
});

test('사진 움직임 영상: 합격·승인 이미지로만(고른 이미지부터), 새로 그린 장면 없이 합격 처리, 게시 가능 / 불합격 이미지는 거부', async () => {
  const pv = require('../server/services/photovideo');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '사진 영상 테스트 상품', 'edit')", OWNER).lastInsertRowid);
  const mkImg = async (color, status, order, extra = {}) => {
    const a = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, `pv-${color}.jpg`, color, '768x1024'), kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true, model: 'fal-ai/flux-2-pro/edit', allowDuplicate: true, ...extra });
    db.run('UPDATE media_assets SET validation_status = ?, include_in_post = ?, sort_order = ? WHERE id = ?', status, status === 'fail' ? 0 : 1, order, a.id);
    return a.id;
  };
  await assert.rejects(pv.make(OWNER, pid), (e) => e.code === 'ASSETS_INSUFFICIENT', '합격 이미지가 없으면 만들지 않음');
  const a1 = await mkImg('red', 'pass', 1);
  const a2 = await mkImg('green', 'approved', 2);
  const bad = await mkImg('gray', 'fail', 3);
  const a3 = await mkImg('blue', 'pass', 4);
  const r = await pv.make(OWNER, pid, { first: a3 });
  assert.deepEqual(r.sources, [a3, a1, a2], '고른 이미지부터, 불합격 이미지는 빠짐');
  assert.ok(r.seconds >= 7 && r.seconds <= 10, `${r.seconds}초`);
  const v = db.one('SELECT * FROM media_assets WHERE id = ?', r.asset.id);
  assert.deepEqual([v.kind, v.asset_type, v.validation_status, v.include_in_post, v.rights_status], ['final_video', 'video', 'pass', 1, 'ai_from_verified']);
  const info = await ffmpeg.probe(assets.absPath(v.storage_key));
  assert.deepEqual([info.width, info.height], [720, 960]);
  const q = db.one('SELECT review_model, review_status FROM quality_reviews WHERE asset_id = ?', v.id);
  assert.deepEqual([q.review_model, q.review_status], ['photo-motion', 'PASS'], '다시 검수하지 않고(비용 0원) 합격 기록');
  // 불합격 이미지를 직접 고르면 거부
  await assert.rejects(pv.make(OWNER, pid, { assetIds: [a1, bad] }), (e) => e.code === 'QA_FAILED' && e.message.includes(`#${bad}`));
  // 게시 검증 통과 (AI 소재지만 합격 처리됨)
  try {
    const pub = publisher.schedule(OWNER, pid, { media_asset_ids: [v.id, a1], post_text: '사진 영상 테스트 글이에요. 이건 직접 써 보고 남기는 기록이에요.', comment_text: '', scheduled_at: new Date(Date.now() + 3600000).toISOString() });
    assert.ok(pub.id);
  } catch (e) {
    assert.ok(!['QA_FAILED', 'RIGHTS_UNVERIFIED'].includes(e.code), `게시 소재 검증에서 막히면 안 됨: ${e.code} ${e.message}`);
  }
});

test('장면 설명서(A는 사진으로, B·C는 설명서로): 같은 기능 상품 실제 사진 → 시연·배경 글만, 이미지 모델에는 판매 사진만, 이미지마다 다른 조합, 복제 검사', async () => {
  const sb = require('../server/services/scenebook');
  const { execFileSync } = require('node:child_process');
  const tex = (name, src) => { const f = require('node:path').join(dir, name); execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `${src}=size=800x1000:rate=1`, '-frames:v', '1', '-q:v', '2', f]); return fs.readFileSync(f); };
  // 1) 조합·지시문·투사 규칙 (순수 함수)
  const it = (id, o) => sb.itemOf({ usable: true, score: 70, scene_kind: o.demo_en ? 'in_use' : 'placed', ...o }, { id, src: 'web' });
  const book = { items: [
    it('w1', { score: 90, demo_en: 'Two hands hold the product and press the top button.', background_en: 'A bedside table in a dim bedroom.', light_en: 'Warm lamp light.', camera_en: 'Eye-level, medium distance.', effect_visible: true, effect_size_ratio: 1.4 }),
    it('w2', { score: 80, background_en: 'A white desk by a window with a laptop.', light_en: 'Daylight.', camera_en: 'Slightly high angle.', effect_visible: true, effect_size_ratio: 1.0 }),
    it('w3', { score: 75, ad_graphics: true, demo_en: 'A hand turns the projector head.', background_en: 'A wooden table against a white wall.', camera_en: 'Close.', effect_visible: true, effect_size_ratio: 3, beam_visible: true }),
    sb.itemOf({ usable: false, score: 95, background_en: 'A white studio.' }, { id: 'w4', src: 'web' }),
  ] };
  const r0 = sb.pick(book, { seq: 0 }); const r1 = sb.pick(book, { seq: 1 });
  assert.ok(r0.b && r0.c); assert.notEqual(r0.c, r0.b, 'B(시연)와 C(배경)는 가능하면 다른 사진에서');
  assert.notEqual(r0.c, r1.c, '다음 이미지는 다른 배경');
  const r2 = sb.pick(book, { seq: 2 });
  assert.equal(new Set([r0.c, r1.c, r2.c]).size, 3, '배경이 이미지마다 돌아감');
  assert.ok([r0, r1, r2].every((r) => r.b === 'w1' || r.b === 'w3'), '시연은 시연이 있는 사진에서만');
  const studio = { items: [...book.items, it('w5', { score: 99, background_en: 'A plain studio backdrop.', room_visible: false })] };
  assert.ok(![0, 1, 2, 3].some((k) => sb.pick(studio, { seq: k }).c === 'w5'), '스튜디오·단색 배경은 배경 참고로 안 씀');
  assert.ok(![r0.b, r0.c, r1.b, r1.c].includes('w4'), '실제 사용 장면이 아닌 사진은 안 씀');
  const rec = sb.resolve(book, r0);
  const lines = sb.promptLines(rec, { role: 'usage' }).join('\n');
  assert.ok(lines.includes('SCENE RECIPE') && lines.includes(`- How it is shown: ${rec.b.demo_en}`) && lines.includes(rec.c.background_en) && lines.includes('never the product'), lines);
  const comp = sb.promptLines(rec, { role: 'hook', composite: true }).join('\n');
  assert.ok(!comp.includes('How it is shown') && !comp.includes('- Light:') && comp.includes('Adapt it to the hook concept'), '투사 합성 상품: 시연·빛 줄은 빼고 배경·구도만');
  assert.deepEqual(sb.promptLines(rec, { role: 'plain' }), []);
  const pr = analysis.buildImagePrompt({ product_name: 'x' }, null, null, 'usage', require('../server/services/variety').pick(OWNER, 'usage', []), 0, { recipe: rec });
  assert.ok(pr.includes('SCENE RECIPE') && !pr.includes('- Background style:') && !pr.includes('- Framing:'), '설명서가 있으면 무작위 배경·구도 대신');
  assert.deepEqual(sb.projectionStyle(book), { beam: false, size_ratio: 1.4, evidence: 2 }, '광고 그래픽 사진의 효과(빛줄기)는 믿지 않음');
  assert.equal(sb.projectionStyle({ items: [] }).beam, false, '근거 없으면 빛줄기 없음');
  assert.equal(sb.itemOf({ usable: true, scene_kind: 'in_use', demo_en: '손으로 잡음' }, { id: 'k' }).demo_en, '', '영어 칸의 한국어는 버림');
  assert.equal(sb.itemOf({ usable: true, scene_kind: 'collage', background_en: 'x' }, { id: 'c' }).usable, false, '붙인 사진·상세 컷·배너는 안 씀');
  assert.equal(sb.itemOf({ usable: true, scene_kind: 'product_shot', background_en: 'x' }, { id: 'p' }).usable, false);
  assert.equal(sb.itemOf({ usable: true, scene_kind: 'placed', demo_en: 'The product sits on a desk.' }, { id: 'q' }).demo_en, '', '시연은 실제로 쓰는 장면에서만');
  assert.ok(!sb.promptLines(rec, { role: 'usage', composite: true }).join(' ').includes('- Camera:'), '투사 합성 상품은 구도도 빼고 배경만 (렌즈 위 빈 벽이 보여야 함)');

  // 2) 자동 검색: 같은 기능 상품 → 사진은 저장하지 않고 글·출처·해시만, 쿠팡 페이지는 안 가져옴
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, attributes) VALUES (?, '프로젝션 시계 X', 'produce', ?)", OWNER, JSON.stringify({ category: '탁상시계' })).lastInsertRowid);
  const prodRef = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'sb-prod.jpg', 'black'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  const webA = tex('sb-a.jpg', 'testsrc'); const webB = tex('sb-b.jpg', 'cellauto'); const upImg = tex('sb-up.jpg', 'testsrc2'); const useImg = tex('sb-use.jpg', 'mandelbrot');
  for (const b of [webA, upImg, useImg]) assert.ok(await sb.hashOf(b), '무늬 있는 사진은 해시가 나옴');
  assert.equal(await sb.hashOf(makeImage(dir, 'sb-flat.jpg', 'gray')), null, '민무늬 사진은 비교 안 함(오탐 방지)');
  let searchPrompt = ''; const EXTRACT = (u, o) => /generateContent/.test(u) && (JSON.parse(o.body).contents[0].parts[0].text || '').includes('장면 설명서');
  const ITEM = (o) => ({ index: 1, scene_kind: 'in_use', room_visible: true, usable: true, same_product: false, ad_graphics: false, score: 86, demo_en: '', demo_ko: '', background_en: '', background_ko: '', light_en: '', camera_en: '', effect_visible: false, effect_where_en: '', effect_size_ratio: 0, beam_visible: false, ...o });
  let mk = mockFetch([
    [(u, o) => /generateContent/.test(u) && JSON.parse(o.body).tools, (u, o) => { searchPrompt = JSON.parse(o.body).contents[0].parts[0].text; return json(200, { candidates: [{ content: { parts: [{ text: 'ok' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://review.example/p1', title: 'r' } }, { web: { uri: 'https://www.coupang.com/vp/products/1', title: 'c' } }] } }] }); }],
    [/review\.example\/p1/, () => new Response('<html><img src="https://img.example/a.jpg"><img src="https://img.example/b.jpg"></html>', { status: 200 })],
    [/img\.example\/a\.jpg/, () => bin(webA, 'image/jpeg')], [/img\.example\/b\.jpg/, () => bin(webB, 'image/jpeg')],
    [EXTRACT, () => geminiReply({ items: [ITEM({ demo_en: 'A hand rests on the product top while the time shows on the wall above.', demo_ko: '손을 얹고 벽에 시간', background_en: 'A nightstand beside a bed, at night.', background_ko: '침대 옆 협탁', light_en: 'Dim room lit by the display.', camera_en: 'Eye-level, medium distance.', effect_visible: true, effect_size_ratio: 1.2 }),
      ITEM({ index: 2, usable: false, ad_graphics: true, score: 20 })] })],
  ]);
  const out = await sb.collect(OWNER, pid);
  mk.restore();
  assert.ok(searchPrompt.includes('같은 종류·같은 기능') && searchPrompt.includes('프로젝션 시계 X'), searchPrompt);
  assert.ok(!mk.calls.some((c) => /coupang\.com/.test(c.url)), '쿠팡 페이지는 가져오지 않음');
  assert.equal(out.added, 1);
  const web = sb.get(pid).items;
  assert.equal(web.length, 1); assert.equal(web[0].src, 'web'); assert.ok(web[0].hash && web[0].page === 'https://review.example/p1');
  assert.equal(db.one('SELECT COUNT(*) AS c FROM media_assets WHERE product_id = ?', pid).c, 1, '검색한 남의 사진은 저장하지 않음');
  mk = mockFetch([]);
  await sb.collect(OWNER, pid);
  mk.restore();
  assert.equal(mk.calls.length, 0, '자동 검색은 상품마다 한 번');

  // 3) 직접 올린 참고 사진: 게시·생성 기준에서 빠지고 글로만
  mk = mockFetch([[EXTRACT, () => geminiReply({ items: [ITEM({ score: 80, demo_en: 'Two hands set the product down on a desk.', demo_ko: '책상에 올려 둠', background_en: 'A tidy home office desk with a plant.', background_ko: '홈오피스 책상', light_en: 'Daylight from a window.', camera_en: 'Slightly high angle, close.' })] })]]);
  const up = await sb.addUpload(OWNER, pid, upImg);
  mk.restore();
  assert.equal(up.asset.kind, 'scene_ref');
  assert.equal(db.one('SELECT include_in_post FROM media_assets WHERE id = ?', up.asset.id).include_in_post, 0);
  assert.ok(!analysis.referenceImages(pid, OWNER).some((x) => x.id === up.asset.id) && !analysis.usageRefs(pid, OWNER).some((x) => x.id === up.asset.id), '상품 기준 사진·사용 사진과 분리');
  assert.ok(sb.get(pid).items.some((i) => i.asset_id === up.asset.id && i.src === 'upload' && i.usable));

  // 4) 제작: 이미지 모델에는 판매 사진만 (사용 사진·참고 사진은 글로), 이미지마다 다른 조합
  const use = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: useImg, kind: 'original_image', sourceType: 'usage_ref', rights: 'reference_only' });
  db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', use.id);
  const mkJob = (key, roles) => {
    const jid = Number(db.run("INSERT INTO generation_jobs (owner_id, product_id, generation_options, idempotency_key, budget_cap_krw, job_status, plan) VALUES (?, ?, '{}', ?, 400, 'generating_ai_image', ?)",
      OWNER, pid, key, JSON.stringify({ options: { ai_image: true }, reference_asset_id: prodRef.id, finals: [], ai_images: [] })).lastInsertRowid);
    roles.forEach((role, i) => db.run("INSERT INTO generation_scenes (job_id, scene_order, scene_type, duration, model_id, scene_status, extra) VALUES (?, ?, 'ai_image', 0, 'fal-ai/gpt-image-1.5/edit', 'pending', ?)", jid, i + 1, JSON.stringify({ role })));
    return jid;
  };
  const run = async (jid, result) => {
    const bodies = []; let extractImgs = 0; let rev = 0;
    const m2 = apiMock([
      [EXTRACT, (u, o) => { extractImgs = JSON.parse(o.body).contents[0].parts.filter((x) => x.inlineData).length; return geminiReply({ items: [ITEM({ same_product: true, score: 90, demo_en: 'One hand presses the top snooze bar while the product stands on a nightstand.', demo_ko: '윗면 버튼 누름', background_en: 'A bedroom nightstand with a book.', background_ko: '침실 협탁', camera_en: 'Eye-level, close.' })] }); }],
      [(u, o) => /queue\.fal\.run\/fal-ai\/.+\/edit$/.test(u) && o.method === 'POST', (u, o) => { bodies.push(JSON.parse(o.body)); const n = bodies.length; return json(200, { request_id: `sb-${jid}-${n}`, status_url: `https://queue.fal.run/x/requests/sb-${jid}-${n}/status`, response_url: `https://queue.fal.run/x/requests/sb-${jid}-${n}` }); }],
      [/requests\/sb-\d+-\d+\/status/, () => json(200, { status: 'COMPLETED' })], [/requests\/sb-\d+-\d+$/, () => json(200, { images: [{ url: `https://fal.media/out/${result}` }] })],
      [/fal\.media\/out\/copy\.jpg/, () => bin(webA, 'image/jpeg')],
      [(u, o) => /generateContent/.test(u) && (JSON.parse(o.body).contents[0].parts[0].text || '').includes('실제 판매 상품의 기준 이미지'), () => { rev++; return geminiReply(PASS_REVIEW); }],
    ]);
    for (let i = 0; i < 6; i++) await production.advance(jid);
    m2.restore();
    return { bodies, extractImgs, rev };
  };
  const j1 = mkJob('sb-1', ['hook', 'usage']);
  const s1 = await run(j1, 'ai.jpg');
  assert.equal(s1.extractImgs, 2, '새로 생긴 사용 사진만 설명서로 (판매 사진 + 사용 사진)');
  assert.equal(s1.bodies.length, 2);
  for (const b of s1.bodies) {
    assert.equal(b.image_urls.length, 1, '이미지 모델 입력은 판매 상품 사진만');
    assert.ok(b.prompt.includes('SCENE RECIPE') && !b.prompt.includes('REFERENCE IMAGE 2'), b.prompt);
  }
  const recs = db.all("SELECT extra FROM generation_scenes WHERE job_id = ? ORDER BY scene_order", j1).map((r) => db.J(r.extra, {}).recipe);
  assert.ok(recs[0] && recs[1] && JSON.stringify(recs[0]) !== JSON.stringify(recs[1]), `이미지마다 다른 조합 ${JSON.stringify(recs)}`);
  assert.equal(db.all("SELECT validation_status FROM generation_scenes WHERE job_id = ?", j1).filter((r) => r.validation_status === 'PASS').length, 2);

  // 5) 복제 검사: 참고 사진과 거의 같은 이미지는 탈락
  const j2 = mkJob('sb-2', ['usage']);
  await run(j2, 'copy.jpg');
  const qr = db.one('SELECT q.* FROM quality_reviews q JOIN media_assets a ON a.id = q.asset_id WHERE a.job_id = ? ORDER BY q.id LIMIT 1', j2);
  assert.equal(qr.review_status, 'FAIL');
  assert.ok(qr.critical_failure && qr.failure_reasons.includes('장면 참고 사진(검색)과 거의 같아요'), qr.failure_reasons);
  assert.equal(JSON.parse(qr.technical).copy_of.src, 'web');

  // 6) 빼기: 검색 사진은 다시 찾아도 넣지 않고, 올린 사진은 보관 처리
  const wid = sb.get(pid).items.find((i) => i.src === 'web').id;
  const after = sb.remove(OWNER, pid, wid);
  assert.ok(!after.items.some((i) => i.id === wid) && after.removed.includes('https://img.example/a.jpg'));
  sb.remove(OWNER, pid, `a${up.asset.id}`);
  assert.ok(db.one('SELECT deleted_at FROM media_assets WHERE id = ?', up.asset.id).deleted_at);
});

test('운영 점검(asProbe) 안의 비용은 상품(스레드) 한도에 들어가지 않음', async () => {
  const budget = require('../server/services/budget');
  const pid = db.one('SELECT id FROM products ORDER BY id LIMIT 1').id;
  const before = budget.productSpent(pid).spent;
  budget.recordSpent({ ownerId: OWNER, productId: pid, provider: 'gemini', modelId: 'x', krw: 7, note: `장면 설명서 · 상품 #${pid}` });
  assert.equal(budget.productSpent(pid).spent, before + 7, '평소에는 상품 한도에 들어감');
  await budget.asProbe(async () => {
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(budget.inProbe(), true);
    budget.recordSpent({ ownerId: OWNER, productId: pid, provider: 'gemini', modelId: 'x', krw: 9, note: `장면 설명서 · 상품 #${pid}` });
  });
  assert.equal(budget.inProbe(), false);
  assert.equal(budget.productSpent(pid).spent, before + 7, '점검 비용은 상품 한도와 별도');
  const r = db.one("SELECT product_id, note FROM budget_ledger WHERE actual_krw = 9 ORDER BY id DESC LIMIT 1");
  assert.equal(r.product_id, null);
  assert.match(r.note, /^운영 점검 · 장면 설명서.*스레드 한도와 별도/);
});

// 아이 이젤 영상 실제 사례: 손보다 빠르게 그림이 그려지고, 펜이 닿지 않은 곳(종이 왼쪽)에 점이 저절로 생김
test('흔적이 남는 동작(그리기): 계획이 도구 끝·새 흔적 양을 정하고, 지시문에 원인·결과 고정, 0.5초 검사가 저절로 생긴 그림을 잡음', async () => {
  settings.saveSection('production', { feature_ai_clip: true });
  settings.saveSection('budget', { clip_cap_krw: 600 });
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '유아 원목 롤 이젤 그림판', 'produce')", OWNER).lastInsertRowid);
  const img = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'easel-ai.jpg', 'beige', '768x1024'), kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true, model: 'fal-ai/flux-2-pro/edit' });
  db.run("UPDATE media_assets SET validation_status = 'pass' WHERE id = ?", img.id);
  const PLAN = {
    has_display: false, display_text_en: '',
    product_look_en: 'light wooden floor easel with a white paper roll on top and a shelf below',
    action_en: 'the girl keeps the marker tip on the paper and slowly draws one small curve next to the face',
    action_ko: '아이가 얼굴 옆에 작은 곡선 하나를 천천히 그려요', result_en: 'one small curve appears next to the face', result_ko: '얼굴 옆에 곡선 하나',
    end_en: 'the girl lifts the marker off the paper and holds still', seconds: 4,
    before_en: 'the same drawing without the small curve', before_ko: '곡선이 없는 그림',
    shorts_start_en: 'a girl seen from behind stands at the easel holding a marker to the paper', shorts_start_ko: '이젤 앞 뒷모습',
    shorts_action_en: 'she draws one short line', shorts_action_ko: '짧은 선 하나', invisible_benefit: false,
    leaves_marks: true, tool_en: 'the tip of the marker', surface_en: 'the paper on the easel', marks_en: 'one small curve about a palm wide next to the face',
  };
  let planAsk = '';
  let overlayPrompt = '';
  let finalReviewPrompt = '';
  let planCalls = 0;
  let badFrom = 9; // 9번째 장면(4초)부터 펜이 닿지 않은 곳에 점이 생김 (흔적 영상은 0초부터 0.5초마다)
  let ghosts = [];
  const subs = [];
  const gemText = (o) => JSON.parse(o.body).contents[0].parts[0].text || '';
  const mk = apiMock([
    [(u, o) => /generativelanguage/.test(u) && gemText(o).startsWith('[고른 이미지]'), (u, o) => {
      planAsk = JSON.parse(o.body).contents[0].parts.map((x) => x.text || '').join('\n');
      planCalls += 1;
      return planCalls === 1 ? json(200, { candidates: [{ finishReason: 'RECITATION' }] }) : geminiReply(PLAN); // 첫 요청은 Gemini 가 답을 막음 → 1회 재시도
    }],
    [(u, o) => /generativelanguage/.test(u) && gemText(o).includes('0.5초마다 뽑은 장면'), (u, o) => {
      overlayPrompt = gemText(o);
      const n = JSON.parse(o.body).contents[0].parts.filter((p) => p.inlineData).length;
      return geminiReply({ frames: Array.from({ length: n }, (_, i) => (i + 1 < badFrom ? { index: i + 1, clean: true, issue: '', marks_seen: '가운데 타원', tool_at: '타원 오른쪽' } : { index: i + 1, clean: false, issue: '펜이 닿지 않은 곳에 그림이 저절로 생김' })), new_marks: ghosts });
    }],
    [(u, o) => /generativelanguage/.test(u) && gemText(o).includes('영상의 시작·25%'), (u, o) => { finalReviewPrompt = gemText(o); return geminiReply(PASS_REVIEW); }],
    [(u, o) => /queue\.fal\.run\/fal-ai\/bytedance\/seedance\/v1\/lite\/image-to-video$/.test(u) && o.method === 'POST', (u, o) => { subs.push(JSON.parse(o.body)); const k = `dr-vid-${subs.length}`; return json(200, { request_id: k, status_url: `https://queue.fal.run/fal-ai/bytedance/requests/${k}/status`, response_url: `https://queue.fal.run/fal-ai/bytedance/requests/${k}` }); }],
    [/requests\/dr-vid-\d+\/status/, () => json(200, { status: 'COMPLETED' })],
    [/requests\/dr-vid-\d+$/, () => json(200, { video: { url: 'https://fal.media/out/ai.mp4' } })],
  ]);
  try {
    const v = await production.videoFromImage(OWNER, img.id, { preview: true });
    assert.equal(v.ok, true, JSON.stringify(v.blockers));
    assert.match(planAsk, /leaves_marks/, '계획이 흔적 남는 동작인지 묻는다');
    assert.equal(planCalls, 2, 'Gemini 가 답을 막으면(RECITATION) 한 번 더 시도');
    assert.match(planAsk, /3초 안에 그릴 수 있는 만큼만/);
    assert.notEqual(v.suggested_mode, 'demo', '두 그림을 섞는 처음→끝 방식은 추천하지 않음');
    const plan = require('../server/services/clipplan').get(pid, img.id);
    assert.deepEqual(plan.marks, { tool_en: 'the tip of the marker', surface_en: 'the paper on the easel', marks_en: 'one small curve about a palm wide next to the face' });

    const r = await production.videoFromImage(OWNER, img.id, { mode: 'motion' });
    for (let i = 0; i < 25; i++) { await production.advance(r.job.id); if (production.getJob(r.job.id, OWNER).terminal) break; }
    const j = production.getJob(r.job.id, OWNER);
    const body = subs[0];
    assert.ok(body.prompt.includes('MARKS: only the tip of the marker changes the paper on the easel.'), '도구 끝에서만 그림이 생김');
    assert.ok(body.prompt.includes('AMOUNT: in the whole clip the only new marks are one small curve about a palm wide next to the face.'));
    assert.ok(body.prompt.includes(analysis.CAUSE_LINE), '모든 영상에 원인·결과 규칙');
    assert.doesNotMatch(body.prompt, /by itself.*dot|dots appearing/i, '본문에는 "저절로 생기는 점" 같은 말을 쓰지 않음(그 말이 그림을 부름)');
    assert.ok(overlayPrompt.includes('the tip of the marker') && overlayPrompt.includes('펜이 닿지 않은 곳에 그림이 저절로 생김'), '프레임 검사가 앞뒤 장면을 비교해 저절로 생긴 그림을 찾음');
    assert.match(overlayPrompt, /new_marks/, '첫 장면에 없던 흔적 장부');
    assert.equal(j.outcomes.overlay.checked, 11, '0초부터 0.5초마다 (5.4초 영상 → 11장)');
    assert.equal(j.outcomes.overlay.bad_at, 4);
    assert.equal(j.outcomes.finals.clip.trimmed.from, 4, '깨끗한 앞부분만 사용');
    assert.match(finalReviewPrompt, /흔적이 남는 동작\(도구 끝: the tip of the marker\)/, '최종 검수도 같은 기준');

    // 장면마다는 깨끗해 보여도, 가려져 있다 드러난 점처럼 펜이 닿은 적 없는 흔적(7번째 장면=3초) → 불합격 → 다음 지시문에 고칠 점
    badFrom = 99;
    ghosts = [{ where: '종이 왼쪽 위 점', first_seen: 7, touched: false }, { where: '타원 안 점', first_seen: 3, touched: true }];
    const r2 = await production.videoFromImage(OWNER, img.id, { mode: 'motion' });
    for (let i = 0; i < 25; i++) { await production.advance(r2.job.id); if (production.getJob(r2.job.id, OWNER).terminal) break; }
    const j2 = production.getJob(r2.job.id, OWNER);
    assert.equal(j2.outcomes.finals.clip.overlay_fail.bad_at, 3);
    assert.match(j2.outcomes.overlay.issue, /펜이 닿지 않은 곳에 그림이 저절로 생김\(종이 왼쪽 위 점\)/);
    const v3 = await production.videoFromImage(OWNER, img.id, { preview: true });
    assert.match(v3.last_failure.reasons_ko[0], /펜이 닿지 않은 곳/);
    const r3 = await production.videoFromImage(OWNER, img.id, { mode: 'motion' });
    const sc3 = db.one("SELECT extra FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_video'", r3.job.id);
    assert.match(db.J(sc3.extra).clip.fix, /only under the tool tip while it touches/);
    db.run("UPDATE generation_jobs SET job_status = 'cancelled' WHERE id = ?", r3.job.id);
  } finally { mk.restore(); }
});

test('게시: 영상과 이미지를 함께 올리면 영상이 캐러셀 맨 앞 (같은 종류끼리는 고른 순서)', () => {
  const publisher = require('../server/services/publisher');
  const imgs = db.all("SELECT id FROM media_assets WHERE owner_id = ? AND asset_type = 'image' ORDER BY id LIMIT 2", OWNER).map((r) => r.id);
  const vids = db.all("SELECT id FROM media_assets WHERE owner_id = ? AND asset_type = 'video' ORDER BY id LIMIT 2", OWNER).map((r) => r.id);
  assert.ok(imgs.length === 2 && vids.length === 2);
  assert.deepEqual(publisher.videoFirst(OWNER, [imgs[0], vids[0], imgs[1], vids[1]]), [vids[0], vids[1], imgs[0], imgs[1]]);
  assert.deepEqual(publisher.videoFirst(OWNER, [imgs[1], imgs[0]]), [imgs[1], imgs[0]], '이미지만이면 순서 그대로');
});

// 실제 사례: "다정한 존댓말"로 설정했는데 첫 줄은 반말("고민이잖아"), 나머지는 "요"만 붙인 문장("식으로요")
test('말투: 설정한 말투로 통일(반말 섞임·명사+요·전언 반복 감지), 지시문·첫 댓글까지 같은 말투', async () => {
  const humanize = require('../server/services/humanize');
  const sample = '겨울방학 아이방에서 뭐 하고 놀지, 매일 고민이잖아\n\n양면 자석 보드라는 게 있더라고요\n한쪽엔 마커로 큰 원도 그리고\n다른 쪽엔 자석 교구를 붙이는 식으로요\n\n우드 프레임이라 방에 두어도 깔끔해 보여요\n미술, 가베, 유아 학습까지 쓸 수 있다고 해요\n\n보드가 넓으면 아이가 어떤 걸 제일 먼저 그릴까요?';
  const msgs = humanize.detect(sample, { tone: '다정한 존댓말' }).issues.filter((i) => i.code === 'AI_TONE').map((i) => i.message).join(' | ');
  assert.match(msgs, /반말 문장이 섞여 있어요: "[^"]*고민이잖아"/);
  assert.match(msgs, /"요"만 붙인 어색한 존댓말[^|]*식으로요/);
  assert.ok(humanize.detect('그거 진짜 편하대요\n쓸 수 있다고 해요\n좋더라고요', { tone: '다정한 존댓말' }).issues.some((i) => /전해 들은 말투/.test(i.message)));
  assert.ok(humanize.detect('방학이면 뭐 하고 놀지 고민되시죠\n양면 보드라는 게 있더라고요\n아이가 뭘 먼저 그릴지 궁금하네요', { tone: '다정한 존댓말' }).ok, '자연스러운 해요체는 통과');
  assert.ok(humanize.detect('이거 진짜 편하더라\n한번 보세요', { tone: '친근한 반말' }).issues.some((i) => /존댓말 문장이 섞여/.test(i.message)), '반말에 존댓말 섞임');
  assert.ok(humanize.detect('원목 프레임이라 튀지 않아요\n양면 사용 가능', { tone: '담백한 정보체' }).issues.some((i) => /정보체인데/.test(i.message)));
  assert.ok(humanize.detect('방학 3일 차, 벽지가 도화지가 되는 중\n그래서 찾아봤지 합법적인 낙서판\n이제 벽도 좀 쉬어도 될 듯', { tone: '유머러스' }).ok);
  for (const k of Object.keys(humanize.TONES)) assert.ok(humanize.detect(humanize.TONES[k].example, { tone: k }).ok, `${k} 예시는 자기 기준을 통과`);
  assert.equal(humanize.toneOf('정중한 존대').register, 'haeyo', '직접 입력한 말투도 가까운 기준으로');

  // 지시문: 훅형도 반말 강제 없음, 말투 기준·마무리 예시가 그 말투로, 첫 댓글 문장도 같은 말투. 말투가 섞인 후보는 탈락
  assert.doesNotMatch(writer.STYLES.hook.prompt, /반말/);
  db.run('UPDATE budget_ledger SET product_id = NULL WHERE product_id = ?', productId);
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const bodies = [];
  const reply = (obj) => json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 2000, output_tokens: 500 } });
  const bm = { hook: '공감 질문', structure: '4줄', tone: '해요체', ending: '질문' };
  const good = '방학이면 아이랑 뭐 하고 놀지 매일 고민되시죠\n\n한쪽엔 마커로 그리고\n다른 쪽엔 자석을 붙이는 보드예요\n아이가 뭘 먼저 그릴지 궁금해지네요';
  const mk = mockFetch([
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
      const b = JSON.parse(o.body);
      const text = b.messages[0].content;
      if (text.includes('[다듬을 후보]')) return reply({ items: [] }); // 다듬을 게 없으면 그대로
      if (text.includes('[본문 후보]')) {
        const block = text.split('[본문 후보]')[1].split('[첫 댓글 첫 줄 후보]');
        return reply({ posts: [...block[0].matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), hook: 18, natural: 33, relevance: 14, click: 14, fresh: 9, trend: 4, fail: '', note: '' })),
          comments: [...(block[1] || '').matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), score: 90, fail: '' })) });
      }
      bodies.push(b);
      return reply({ topic: '이젤', candidates: [{ scene: '방학', angle: '섞임', text: sample }, { scene: '방학 놀거리 고민', angle: '공감', text: good }],
        comment_hooks: [{ angle: '반말', text: '양면으로 쓰는 원목 보드야' }, { angle: '해요체', text: '양면으로 쓰는 원목 보드예요' }] });
    }],
  ]);
  const d = await writer.generate(OWNER, productId, { persona: { tone: '다정한 존댓말' }, comment_template: 1 });
  mk.restore();
  creds.remove(OWNER, 'anthropic');
  const p1 = bodies[0].messages[0].content;
  assert.ok(p1.includes('[말투 — 반드시 지키기: 다정한 존댓말]') && p1.includes('"요"만 붙이는 게 아니에요'), '말투 기준을 구체적으로');
  assert.ok(p1.includes('양면 보드라는 게 있더라고요') && !p1.includes('왜 이제 나온 거냐'), '반말 계열이 아니면 그 말투의 느낌 예시');
  assert.ok(p1.includes('댓글 안내는 본문에 쓰지 않기') && !p1.includes('댓글을 열어볼') && !p1.includes('댓글에서 확인하게'), '본문에 댓글 유도 금지 (예전 "댓글 보게" 지시는 없음)');
  assert.ok(p1.includes('본문과 같은 말투(다정한 존댓말)') && require('../server/services/hooks').COMMENT_HOOK_EXAMPLES.haeyo.some((x) => p1.includes(x)), '첫 댓글 첫 줄도 존댓말 (해요체 예)');
  assert.equal(bodies.length, 1, '다시 쓰지 않음 (2차 작성 없음)');
  assert.ok(d.post_text.startsWith(good), d.post_text);
  assert.ok(d.candidates.find((c) => c.angle === '섞임'), '말투가 섞인 후보도 목록에는 남는다(탈락 아님)');
  assert.ok(d.candidates.find((c) => c.angle === '섞임').issues.some((m) => m.includes('반말 문장이 섞여')), '말투 섞임은 경고로 표시');
  assert.equal(d.quality.screened_out, 0, '말투 섞임은 이제 탈락이 아니라 경고');
  assert.deepEqual([d.quality.score, d.quality.passed, d.quality.rounds], [92, true, 1]);
  assert.ok(d.human_check.ok);
  assert.ok(d.comment_text.startsWith('[광고]\n양면으로 쓰는 원목 보드예요\n\n'), d.comment_text);
  assert.ok(!d.comment_hook_options.some((h) => h.text === '양면으로 쓰는 원목 보드야'), '반말 첫 줄은 검사 경고로 후보 목록에서 빠짐');
  assert.ok(!d.comment_text.includes('이럴 때 좋아'), '기본 양식에는 상황 목록 없음');
});

// 실제 사례: 이미 여러 번 만든 상품에서 "예상 제작비 86원이 상한을 초과(최대 85원)" → 이 상품 한도만 올려 이번 제작 최대 100원
test('이 스레드 한도 올리기: 이미 쓴 금액 때문에 막힌 제작을 이 상품만 한도를 올려 풀고, 다른 상품·운영자 설정은 그대로', async () => {
  const budget = require('../server/services/budget');
  const F = 'fal-ai/flux-2-pro/edit';
  const mk = (t) => Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, ?, 'produce')", OWNER, t).lastInsertRowid);
  const pid = mk('한도 올리기'); const other = mk('다른 상품');
  const opts = { ai_image: true, image_count: 1, image_model: F };
  for (const id of [pid, other]) {
    products.patch(OWNER, id, { options: opts });
    await assets.saveBuffer({ ownerId: OWNER, productId: id, buffer: makeImage(dir, `cap-ref-${id}.jpg`, 'teal'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
    db.run(`INSERT INTO product_analysis (product_id, analysis_json, analysis_model, analysis_version, cost_krw) VALUES (?, ?, 'g', 'v', 0)`, id, JSON.stringify(ANALYSIS));
  }
  const cap = budget.threadCap(pid);
  const reserve = settings.getSection('budget').text_reserve_krw ?? 35;
  budget.recordSpent({ ownerId: OWNER, productId: pid, provider: 'fal', modelId: F, krw: cap - reserve - 85, note: '테스트: 앞선 제작' });
  let plan = production.previewPlan(OWNER, pid, opts);
  assert.equal(plan.estimate.cap_krw, 85, '이번 제작 최대 85원');
  assert.ok(plan.estimate.total_krw > 85, `예상 ${plan.estimate.total_krw}원`);
  assert.ok(plan.blockers.some((b) => b.code === 'BUDGET_EXCEEDED'));
  assert.equal(plan.cap_info.limited_by, 'thread', '스레드에서 이미 쓴 금액 때문에 막힘');
  assert.equal(plan.cap_info.room_krw, 85);
  const r = production.raiseRoom(OWNER, pid, 100, opts);
  assert.equal(r.added, 15);
  assert.equal(r.room_krw, 100);
  assert.equal(r.thread_cap_krw, cap + 15);
  plan = production.previewPlan(OWNER, pid, opts);
  assert.equal(plan.estimate.cap_krw, 100, '이번 제작 최대 100원');
  assert.ok(!plan.blockers.some((b) => b.code === 'BUDGET_EXCEEDED'), JSON.stringify(plan.blockers));
  assert.equal(budget.productSpent(pid).cap, cap + 15, '예약 검사도 올린 한도 기준');
  assert.equal(budget.threadCap(other), cap, '다른 상품 한도는 그대로');
  assert.equal(production.raiseRoom(OWNER, pid, 90, opts).added, 0, '줄이지는 않음');
  assert.throws(() => production.raiseRoom(OWNER, pid, 0, opts), (e) => e.code === 'VALIDATION');
  assert.throws(() => production.raiseRoom(OWNER, pid, budget.MAX_THREAD_CAP_KRW, opts), (e) => e.code === 'BUDGET_EXCEEDED' && /최대 1500원/.test(e.message), '스레드 1개 최대 한도는 넘지 않음');
  assert.throws(() => production.raiseRoom(OWNER + 999, pid, 120, opts), '남의 상품은 못 올림');
});

// 실제 사례: 본문은 올라갔는데 첫 댓글(파트너스 링크)이 "The requested resource does not exist"(400)로 거부 → "인증 실패(401)"로 잘못 표시되고 같은 컨테이너만 반복
test('첫 댓글: 바로 게시하지 않고 기다렸다 처리 완료 확인, "대상 없음"은 인증 실패가 아니라 새 컨테이너로 자동 재시도, 이미 게시된 댓글은 중복 게시 안 함', async () => {
  const http = require('../server/providers/http');
  // Meta 오류 분류: 대상 없음(#100·#24) ≠ 인증 실패, 권한(#10) = 권한 없음, 토큰(#190) = 인증 실패
  for (const [body, status, want] of [
    [{ message: 'The requested resource does not exist', type: 'OAuthException', code: 24, error_subcode: 4279009 }, 400, 'PROVIDER_BAD_REQUEST'],
    [{ message: 'Unsupported post request', type: 'OAuthException', code: 100, error_subcode: 33 }, 400, 'PROVIDER_BAD_REQUEST'],
    [{ message: '(#10) Application does not have permission for this action', type: 'OAuthException', code: 10 }, 400, 'PROVIDER_FORBIDDEN'],
    [{ message: 'Error validating access token: Session has expired', type: 'OAuthException', code: 190, error_subcode: 463 }, 400, 'PROVIDER_AUTH_FAILED'],
    [{ message: 'Invalid token', type: 'OAuthException', code: 1 }, 401, 'PROVIDER_AUTH_FAILED'],
  ]) {
    const m = mockFetch([[/graph\.threads\.net/, () => json(status, { error: body })]]);
    await assert.rejects(http.request('threads', 'https://graph.threads.net/v1.0/x'), (e) => e.code === want, `${body.code} → ${want}`);
    m.restore();
  }

  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '댓글 재시도', 'done')", OWNER).lastInsertRowid);
  const jid = Number(db.run(`INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key, publication_status, platform_post_id, published_at, platform_container_ids)
    VALUES (?, ?, '[]', '본문', '첫 댓글 https://link.coupang.com/a/X', ?, ?, 'publishing', 'POSTX', ?, ?)`, pid, OWNER, db.now(), `cm-${pid}`, db.now(), JSON.stringify({ comment: 'OLD1' })).lastInsertRowid);
  const W = { ...publisher.COMMENT };
  Object.assign(publisher.COMMENT, { waitMs: 0, checkMs: 0, backoffMin: [0, 0, 0, 0, 0] });
  let n = 0; let publishCalls = 0; let failNext = 1;
  const th = mockFetch([
    [/OLD1\?fields=id%2Cstatus/, () => json(400, { error: { message: 'The requested resource does not exist', type: 'OAuthException', code: 24, error_subcode: 4279009 } })],
    [(u, o) => /\/777\/threads\?/.test(u) && o.method === 'POST', (u) => { assert.equal(new URL(u).searchParams.get('reply_to_id'), 'POSTX'); return json(200, { id: `R${++n}` }); }],
    [/R\d+\?fields=id%2Cstatus/, () => json(200, { status: 'FINISHED' })],
    [/threads_publish\?creation_id=R/, () => { publishCalls++; if (failNext-- > 0) return json(400, { error: { message: 'The requested resource does not exist', type: 'OAuthException', code: 24, error_subcode: 4279009 } }); return json(200, { id: 'REPLY_OK' }); }],
  ]);
  const step = async () => { await publisher.tick(); return publisher.getOwned(OWNER, jid); };
  let p = await step(); // 사라진 옛 컨테이너(OLD1) → 새 컨테이너 R1 (바로 게시하지 않음)
  assert.equal(p.publication_status, 'publishing');
  assert.equal(p.platform_container_ids.comment, 'R1');
  p = await step(); // R1 처리 완료 → 게시 거부(대상 없음) → 인증 실패가 아니라 자동 재시도 예정
  assert.equal(p.publication_status, 'publishing', p.last_error_message);
  assert.equal(p.last_error_code, 'PROVIDER_BAD_REQUEST');
  assert.match(p.last_error_message, /자동으로 다시 시도/);
  assert.equal(p.platform_container_ids.comment, undefined, '거부된 컨테이너는 버리고 새로');
  p = await step(); // 새 컨테이너 R2
  assert.equal(p.platform_container_ids.comment, 'R2');
  p = await step(); // R2 게시 성공
  assert.equal(p.publication_status, 'published', p.last_error_message);
  assert.equal(p.comment_id, 'REPLY_OK');
  assert.equal(p.last_error_message, null);
  assert.equal(publishCalls, 2);
  th.restore();

  // 응답을 못 받았지만 실제로는 이미 게시된 댓글 컨테이너 → 다시 게시하지 않음
  const jid2 = Number(db.run(`INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key, publication_status, platform_post_id, published_at, platform_container_ids)
    VALUES (?, ?, '[]', '본문', '첫 댓글', ?, ?, 'publishing', 'POSTY', ?, ?)`, pid, OWNER, db.now(), `cm2-${pid}`, db.now(), JSON.stringify({ comment: 'DONE1' })).lastInsertRowid);
  let pubs = 0;
  const th2 = mockFetch([
    [/DONE1\?fields=id%2Cstatus/, () => json(200, { status: 'PUBLISHED' })],
    [/threads_publish/, () => { pubs++; return json(200, { id: 'DUP' }); }],
  ]);
  await publisher.tick();
  th2.restore();
  const p2 = publisher.getOwned(OWNER, jid2);
  assert.equal(p2.publication_status, 'published');
  assert.equal(pubs, 0, '중복 댓글 없음');

  // 재시도 한도를 넘으면 댓글 실패로 멈추고, 사용자가 다시 시도하면 횟수를 새로 셈
  const jid3 = Number(db.run(`INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key, publication_status, platform_post_id, published_at, platform_container_ids)
    VALUES (?, ?, '[]', '본문', '첫 댓글', ?, ?, 'publishing', 'POSTZ', ?, ?)`, pid, OWNER, db.now(), `cm3-${pid}`, db.now(), JSON.stringify({ comment_tries: publisher.COMMENT.tries - 1 })).lastInsertRowid);
  const th3 = mockFetch([[(u, o) => /\/777\/threads\?/.test(u) && o.method === 'POST', () => json(500, { error: { message: 'Service temporarily unavailable', type: 'OAuthException', code: 2 } })]]);
  await publisher.tick();
  th3.restore();
  let p3 = publisher.getOwned(OWNER, jid3);
  assert.equal(p3.publication_status, 'comment_failed');
  assert.match(p3.last_error_message, /^댓글 등록 실패/);
  p3 = publisher.retry(OWNER, jid3);
  assert.equal(p3.publication_status, 'publishing');
  assert.equal(p3.platform_container_ids.comment_tries, undefined);
  db.run("UPDATE publication_jobs SET publication_status = 'cancelled' WHERE id = ?", jid3);
  Object.assign(publisher.COMMENT, W);
});

// 사용자 요청: 첫 댓글에 쿠팡 링크 미리보기 카드가 나오지 않게 (글자만 있는 글의 첫 링크에만 카드가 붙음 → 상품 사진을 붙임)
// 사용자 요청: "👇👇 영상 속 제품과 비슷한 상품 👇👇" 줄은 이미 저장된 글감·예약 글에서도 빼기
test('첫 댓글 예전 안내 줄 정리: 예전 기본 양식 글감은 새 양식으로, 그 밖에는 안내 줄만 빼고, 예약·게시 때도 다시 뺌', async () => {
  const disc = settings.getSection('publishing').disclosure_text;
  const L = 'https://link.coupang.com/a/OLD1';
  const old1 = `[광고] ${disc}\n\n📌 접어서 들고 다니는 선풍기야\n\n👇👇 영상 속 제품과 비슷한 상품 👇👇\n${L}\n${L}\n${L}\n\n✅ 이럴 때 좋아\n- 캠핑 갈 때`;
  const mkP = (draft) => Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, draft) VALUES (?, '예전 댓글', 'write', ?, ?)", OWNER, JSON.stringify({ shorten_url: L }), JSON.stringify(draft)).lastInsertRowid);
  const pA = mkP({ post_text: '본문', comment_text: old1, comment_template: 1, comment_parts: { hook: '접어서 들고 다니는 선풍기야', uses: ['캠핑 갈 때'] } });
  const edited = `${disc}\n\n제가 고른 선풍기\n👇👇 사진 속 제품 정보 👇👇\n${L}\n※ 영상 속 제품과 비슷한 상품이에요`;
  const pB = mkP({ post_text: '본문', comment_text: edited, comment_template: 3 });
  const pC = mkP({ post_text: '본문', comment_text: `[광고]\n새 양식\n\n${L}\n\n${disc}` });
  const job = Number(db.run(`INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key, publication_status)
    VALUES (?, ?, '[]', '본문', ?, ?, ?, 'scheduled')`, pA, OWNER, old1, new Date(Date.now() + 86400000).toISOString(), `legacy-${pA}`).lastInsertRowid);
  const r = writer.cleanLegacyComments();
  assert.deepEqual(r, { drafts: 2, rebuilt: 1, jobs: 1 });
  const dA = JSON.parse(db.one('SELECT draft FROM products WHERE id = ?', pA).draft);
  assert.equal(dA.comment_text, `[광고]\n접어서 들고 다니는 선풍기야\n\n${L}\n\n${disc}`, '예전 기본 양식 → 새 양식(링크 1줄)');
  const dB = JSON.parse(db.one('SELECT draft FROM products WHERE id = ?', pB).draft);
  assert.equal(dB.comment_text, `${disc}\n\n제가 고른 선풍기\n${L}`, '직접 고친 댓글은 안내 줄만 뺌');
  assert.ok(JSON.parse(db.one('SELECT draft FROM products WHERE id = ?', pC).draft).comment_text.startsWith('[광고]\n새 양식'), '새 양식은 그대로');
  const jc = db.one('SELECT comment_text FROM publication_jobs WHERE id = ?', job).comment_text;
  assert.ok(!/👇|비슷한 상품/.test(jc) && jc.startsWith('[광고]\n접어서'), jc);
  assert.deepEqual(writer.cleanLegacyComments(), { drafts: 0, rebuilt: 0, jobs: 0 }, '다시 돌려도 바뀌는 것 없음');
  // 열려 있던 화면에서 예전 문구를 다시 저장·예약해도 안내 줄은 빠짐
  assert.equal(writer.stripLegacyCommentLines(`a\n\n👇👇 영상 속 제품과 비슷한 상품 👇👇\n${L}`), `a\n\n${L}`);
  assert.equal(writer.stripLegacyCommentLines(null), null);
  assert.equal(writer.stripLegacyCommentLines(`👇 영상 속 제품 정보 ${L}\n${disc}`), `${L}\n${disc}`, '같은 줄의 링크는 남김');
  db.run('DELETE FROM publication_jobs WHERE id = ?', job);
});

// 사용자 요청: 댓글 사진은 쿠팡 상품 사진이 아니라 본문 사진으로 (본문과 어울리게)
test('첫 댓글 사진 = 본문 사진: 표지 → 본문 첫 사진 (다시 받거나 변환하지 않음), 영상뿐이면 영상 첫 장면 캡처(재사용)', async () => {
  const assets = require('../server/services/assets');
  const cp = require('node:child_process');
  const path = require('node:path');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '댓글 본문 사진', 'done')", OWNER).lastInsertRowid);
  const cid = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, price, image, url, is_rocket, score, verdict, evidence, image_view) VALUES (?, '6666', '보드', 1000, 'https://img/cmt2/230x230ex/a.jpg', 'x', 0, 90, 'same', '[]', 'visible')", pid).lastInsertRowid);
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cid, pid);
  const jpg = (c) => { const f = path.join(dir, `body-${c}.jpg`); cp.execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${c}:s=640x800`, '-frames:v', '1', f]); return fs.readFileSync(f); };
  const mp4 = path.join(dir, 'body.mp4');
  cp.execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=320x568:r=30:d=2', '-pix_fmt', 'yuv420p', mp4]);
  const save = (o) => assets.saveBuffer({ ownerId: OWNER, productId: pid, kind: 'original_image', sourceType: 'xiaohongshu', rights: 'unverified', ...o });
  const a1 = await save({ buffer: jpg('red') });
  const a2 = await save({ buffer: jpg('blue') });
  const v = await save({ filePath: mp4, kind: 'original_video', rightsNote: '샤오홍슈 원본 영상' });
  db.run('UPDATE media_assets SET is_cover = 1 WHERE id = ?', a2.id);
  const job = (ids) => ({ product_id: pid, owner_id: OWNER, media_asset_ids: ids });
  const before = db.one('SELECT COUNT(*) n FROM media_assets WHERE product_id = ?', pid).n;
  const fetched = [];
  const mk = mockFetch([[/^https:\/\/img\/cmt2\//, (u) => { fetched.push(u); return json(404, {}); }]]);
  try {
    assert.equal(await publisher.commentImage(job([v.id, a1.id, a2.id])), a2.id, '표지로 정한 본문 사진');
    db.run('UPDATE media_assets SET is_cover = 0 WHERE id = ?', a2.id);
    assert.equal(await publisher.commentImage(job([v.id, a1.id, a2.id])), a1.id, '표지가 없으면 본문 첫 사진 (영상 다음)');
    assert.equal(db.one('SELECT COUNT(*) n FROM media_assets WHERE product_id = ?', pid).n, before, '본문 사진은 그대로 다시 씀 (새 소재 없음)');
    // 본문이 영상뿐: 영상 첫 장면을 JPEG 로 캡처해 댓글에 (게시 목록에는 넣지 않음), 다음엔 재사용
    const f1 = await publisher.commentImage(job([v.id]));
    const fa = db.one('SELECT * FROM media_assets WHERE id = ?', f1);
    assert.equal(fa.asset_type, 'image');
    assert.equal(fa.mime, 'image/jpeg');
    assert.equal(fa.include_in_post, 0);
    assert.match(fa.rights_note, new RegExp(`영상 #${v.id} 첫 장면 · 첫 댓글용`));
    assert.equal(fa.source_type, 'xiaohongshu', '출처·권리 표시는 영상 그대로');
    assert.equal(await publisher.commentImage(job([v.id])), f1, '한 번 만든 캡처 재사용');
    assert.equal(fetched.length, 0, '본문 미디어가 있으면 쿠팡 사진은 받지 않음');
  } finally { mk.restore(); }
});

test('첫 댓글: 본문에 사진·영상이 없을 때만 쿠팡 상품 사진 (링크 미리보기 카드 없음), WebP는 JPEG로, 사진 처리 오류면 글자 댓글로', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '댓글 사진', 'done')", OWNER).lastInsertRowid);
  const cid = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, price, image, url, is_rocket, score, verdict, evidence, image_view) VALUES (?, '5555', '양면 자석 보드', 39000, 'https://img/cmt/230x230ex/a.webp', 'x', 0, 90, 'same', '[]', 'visible')", pid).lastInsertRowid);
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cid, pid);
  const webp = require('node:path').join(dir, 'cmt.webp');
  require('node:child_process').execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=orange:s=1600x1600', '-frames:v', '1', webp]);
  const mkJob = (key, extra = {}) => Number(db.run(`INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key, publication_status, platform_post_id, published_at, platform_container_ids)
    VALUES (?, ?, '[]', '본문', '영상 속 제품 정보 https://link.coupang.com/a/IMG1', ?, ?, 'publishing', 'POSTIMG', ?, ?)`, pid, OWNER, db.now(), key, db.now(), JSON.stringify(extra)).lastInsertRowid);
  const W = { ...publisher.COMMENT };
  Object.assign(publisher.COMMENT, { waitMs: 0, checkMs: 0, backoffMin: [0, 0, 0, 0, 0] });
  const created = [];
  let status = 'FINISHED';
  const th = mockFetch([
    [/^https:\/\/img\/cmt\//, (u) => { created.push({ dl: u }); return bin(fs.readFileSync(webp), 'image/webp'); }],
    [(u, o) => /\/777\/threads\?/.test(u) && o.method === 'POST', (u) => { const q = new URL(u).searchParams; created.push(Object.fromEntries(q)); return json(200, { id: `C${created.length}` }); }],
    [/\/C\d+\?fields=id%2Cstatus/, () => json(200, status === 'ERROR' ? { status: 'ERROR', error_message: 'Media download failed' } : { status })],
    [/threads_publish\?creation_id=C/, () => json(200, { id: 'REPLY_IMG' })],
  ]);
  try {
    const jid = mkJob(`ci-${pid}`);
    await publisher.tick();
    let j = publisher.getOwned(OWNER, jid);
    const c1 = created.find((x) => x.media_type);
    assert.equal(c1.media_type, 'IMAGE', '사진 댓글');
    assert.equal(c1.reply_to_id, 'POSTIMG');
    assert.ok(c1.text.includes('https://link.coupang.com/a/IMG1'), '링크는 글에 그대로');
    assert.match(c1.image_url, /\/m\//);
    assert.ok(created.some((x) => x.dl && x.dl.includes('/492x492ex/')), '큰 쿠팡 사진으로 받음');
    const imgAsset = db.one('SELECT * FROM media_assets WHERE id = ?', j.platform_container_ids.comment_image);
    assert.equal(imgAsset.mime, 'image/jpeg', 'WebP → JPEG');
    assert.ok(imgAsset.width <= 1440, `폭 1440 이하 (${imgAsset.width})`);
    assert.equal(imgAsset.include_in_post, 0, '본문 소재에는 넣지 않음');
    assert.match(imgAsset.rights_note, /상품 ID 5555/);
    await publisher.tick();
    j = publisher.getOwned(OWNER, jid);
    assert.equal(j.publication_status, 'published', j.last_error_message);
    assert.equal(j.comment_id, 'REPLY_IMG');

    // 다음 글: 이미 받아 둔 사진을 다시 씀 (다시 받지 않음), Threads가 사진을 처리하지 못하면 글자 댓글로
    created.length = 0; status = 'ERROR';
    const jid2 = mkJob(`ci2-${pid}`);
    await publisher.tick();
    assert.equal(created.filter((x) => x.dl).length, 0, '받아 둔 사진 재사용');
    assert.equal(created.find((x) => x.media_type).media_type, 'IMAGE');
    await publisher.tick(); // 컨테이너 ERROR → 사진 빼고 글자 댓글 새로
    status = 'FINISHED';
    const texts = created.filter((x) => x.media_type);
    assert.deepEqual(texts.map((x) => x.media_type), ['IMAGE', 'TEXT']);
    const j2 = publisher.getOwned(OWNER, jid2);
    assert.match(j2.platform_container_ids.comment_image_failed, /Media download failed/);
  } finally { th.restore(); Object.assign(publisher.COMMENT, W); }
});

// 사용자 요청: 본문은 빈 줄 없이 3줄·100자 이내, 클릭을 부르는 5가지 패턴(가격 반전·신기한 발견·불편 해결·고가 대체·사용 결과) 중 하나로
test('본문 모양(2~4줄·첫 줄 다음 빈 줄 허용·100자) + 서버 검사(말투·전언·댓글 유도·베끼기·경험 조작·최근 글 반복) + 포맷 직접 지정·실사용·심사 실패 시', async () => {
  assert.deepEqual(Object.keys(writer.PATTERNS), ['meme_trait', 'fake_flaw', 'gukrule', 'split_reaction', 'daily_lesson', 'regret_flip', 'jealous', 'reverse_ban', 'foul_play'], '직접 고를 수 있는 포맷 9가지');
  const S = writer.postShape();
  assert.deepEqual(S, { lines: 3, max: 100, minLines: 2, maxLines: 4 }, '2~4줄(최대 4줄) · 100자 (2026-12-13 사용자 요청: 본문이 너무 길어 최대 4줄)');
  // 사용자 예시: 최대 4줄 이전에 고른 첫 예시만 5줄 (예시는 말투·리듬 기준일 뿐이라 그대로 두고, 새 글은 4줄 안으로)
  const over = writer.QUALITY_EXAMPLES.filter((x) => writer.shapeIssues(x.text).length);
  assert.deepEqual(over.map((x) => writer.shapeIssues(x.text).map((i) => i.code)), [['POST_SHAPE_LINES']], over.map((x) => x.text).join(' / '));
  assert.equal(over[0].text.split('\n').filter(Boolean).length, 5);
  assert.equal(writer.QUALITY_EXAMPLES.length, 5);
  assert.deepEqual(writer.shapeIssues('첫 줄\n둘째 줄\n\n셋째 줄').map((i) => i.code), ['POST_SHAPE_LINES'], '빈 줄은 첫 줄 바로 다음 한 번만');
  assert.deepEqual(writer.shapeIssues('첫 줄\n\n\n둘째 줄').map((i) => i.code), ['POST_SHAPE_LINES']);
  assert.deepEqual(writer.shapeIssues('한 줄만 있어요').map((i) => i.code), ['POST_SHAPE_LINES']);
  assert.deepEqual(writer.shapeIssues('하나\n둘\n셋\n넷\n다섯\n여섯\n일곱').map((i) => i.code), ['POST_SHAPE_LINES']);
  assert.deepEqual(writer.shapeIssues('하나\n둘\n셋\n넷').map((i) => i.code), [], '4줄은 통과');
  assert.deepEqual(writer.shapeIssues('하나\n둘\n셋\n넷\n다섯').map((i) => i.code), ['POST_SHAPE_LINES'], '5줄은 최대 4줄을 넘어 탈락');
  assert.equal(writer.fitShape('하나 둘 셋\n넷 다섯\n여섯 일곱\n여덟 아홉\n열 열하나').split('\n').length, 4, '서버가 맞출 땐 4줄 안으로');
  assert.equal(writer.fitShape('세상에, 이거 진짜 대박 아이템 발견했어 ㅋㅋ 한 손에 쏙 들어오는 미니 미싱인데 성능이 아주 야무지네 바느질 할 일 있을 때 이제 집에서 간편하게 해결해야겠어!'),
    '세상에, 이거 진짜 대박 아이템 발견했어 ㅋㅋ\n한 손에 쏙 들어오는 미니 미싱인데 성능이 아주 야무지네\n바느질 할 일 있을 때 이제 집에서 간편하게 해결해야겠어!', '한 줄로 붙은 글은 자연스러운 자리에서 나눔');
  const long = '겨울엔 애가 집에만 있어서 놀거리 찾는 게 일이잖아\n\n아이방 한쪽에 양면 자석 보드 세워두니까\n마커 들고 커다랗게 원부터 그리더라\n지우개로 쓱 지우면 또 새 그림 시작이고\n어디 거냐고 물어볼까 봐 댓글에 남겨둠';
  const fit = writer.fitShape(long);
  assert.deepEqual(writer.shapeIssues(fit), [], fit);
  assert.ok(fit.startsWith('겨울엔 애가 집에만 있어서 놀거리 찾는 게 일이잖아\n\n') && fit.endsWith('댓글에 남겨둠'), '첫 줄·빈 줄·마지막 줄은 살림');
  assert.ok(fit.includes('마커 들고') && !fit.includes('지우개로'), '마무리 바로 앞 줄부터 통째로 뺌 (문장 중간을 자르지 않음)');
  // 서버 검사: 바로 빼는 문제
  const disc = settings.getSection('publishing').disclosure_text;
  const ctx = { shape: S, tone: '친근한 반말', actuallyUsed: false, copyRefs: ['우리집 현관이 좁아서 신발이 늘 엉망이었는데 이걸로'], recentFirst: [],
    ownBodies: ['아직도 수세미 싱크대 바닥에 놓는 사람 있음?\n\n설거지 다 해놓고\n물 고여 있는 거 짜증 남'] };
  const codes = (t, c = ctx) => writer.screenCandidate(t, c).fatal.map((i) => i.code);
  const allCodes = (t, c = ctx) => writer.screenCandidate(t, c).issues.map((i) => i.code);
  assert.deepEqual(codes('아직도 수세미 싱크대 바닥에 두는 사람 있음?\n\n물 고이는 거 은근 짜증\n걸어두면 되네'), ['DUP_OWN'], '최근 글과 첫 줄이 거의 같으면 탈락');
  assert.deepEqual(codes('현관이 좁아서 신발이 늘 엉망이었는데\n\n벽 선반 하나면 되네'), ['AI_COPY']);
  // 2026-12-17: 전언·말투는 탈락이 아니라 경고(순위 감점)로 완화
  assert.ok(allCodes('이거 진짜 편하대\n\n벽에 붙이면 끝').includes('AI_HEARSAY') && codes('이거 진짜 편하대\n\n벽에 붙이면 끝').length === 0);
  assert.deepEqual(codes('어제 써보니 진짜 편함\n\n벽에 붙이는 선반'), ['FAKE_REVIEW_RISK']);
  assert.deepEqual(codes('어제 써보니 진짜 편함\n\n벽에 붙이는 선반', { ...ctx, actuallyUsed: true }), [], '실제로 써 봤으면 1인칭 경험 가능');
  assert.ok(allCodes('현관 정리가 편해졌어요\n\n벽에 붙이는 선반이야').includes('AI_TONE') && codes('현관 정리가 편해졌어요\n\n벽에 붙이는 선반이야').length === 0, '말투 섞임은 경고');
  const bait = writer.screenCandidate('현관이 늘 복잡한 집\n\n벽에 붙이는 선반이야\n궁금하면 댓글 봐', ctx);
  assert.deepEqual(bait.fatal, [], '댓글 유도 줄은 서버가 빼고 통과');
  assert.ok(!bait.text.includes('댓글'), bait.text);
  assert.equal(writer.similarity('현관 신발 정리', '현관신발정리'), 1, '띄어쓰기 무시');
  assert.ok(writer.similarity('현관 신발 정리', '주방 칼 수납') < 0.3);
  assert.equal(writer.bodyOnly(`본문 첫 줄\n둘째 줄\n\n${disc}`), '본문 첫 줄\n둘째 줄', '고지 줄 제외');
  const hk = (t, tone = '친근한 반말') => writer.screenCommentHook(t, { tone, actuallyUsed: false });
  assert.ok(hk('현관 좁은 집이면 여기').ok);
  assert.ok(!hk('정리가 금방 된대').ok && !hk('현관 좁은 집이면 여기예요').ok && !hk('써보니 편한 선반').ok && !hk('가'.repeat(33)).ok);
  assert.ok(hk('현관 좁은 집이라면 여기예요', '다정한 존댓말').ok);

  // Gemini로 작성(Claude 없음) · 포맷 직접 지정 · 실제로 써 봄 · 심사 실패 → 서버 검사만 통과한 후보 중 첫 번째
  db.run('UPDATE budget_ledger SET product_id = NULL WHERE product_id = ?', productId);
  const g = [];
  const one = '굳이 흠을 찾자면 너무 잘 보여서 정리 욕심이 생긴다는 거 한번 넣으면 안쪽 물건까지 다 보이니까 계속 정리하게 됨 슬라이드로 쏙 빠지는 선반이라 그럴 수밖에 없음 진짜로';
  const mk = mockFetch([[/generativelanguage\.googleapis\.com/, (u, o) => {
    const b = JSON.parse(o.body); g.push(b);
    const text = b.contents[0].parts[0].text;
    if (text.startsWith('Threads 쇼핑 게시물 본문')) {
      return geminiReply({ analysis: { problem: 'p', target: 't', moment: 'm', selling: 's', emotion: 'e' }, benchmark: { hook: 'h', structure: 's', tone: 't', ending: 'e' }, strategy: '단점인 척 장점', topic: '정리',
        candidates: [{ angle: '전언', text: '정리가 쉽게 된대\n\n슬라이드 선반이라' }, { angle: '단점', text: one }, { angle: '단점2', text: '이 선반 치명적인 단점 하나\n\n안쪽까지 다 보여서 정리하고 싶어짐\n써 보니 슬라이드가 진짜 부드러움' }],
        comment_hooks: [{ angle: '대상', text: '싱크대 아래 꽉 찬 집이면 여기' }] });
    }
    return json(500, { error: { message: 'down' } });
  }]]);
  const d = await writer.generate(OWNER, productId, { persona: { tone: '친근한 반말' }, format: 'fake_flaw', actually_used: true });
  mk.restore();
  const wp = g.find((x) => x.contents[0].parts[0].text.startsWith('Threads 쇼핑 게시물 본문'));
  const wt = wp.contents[0].parts[0].text;
  assert.ok(wt.includes('[이번 글 포맷 — 사용자가 직접 고름: 단점 반전형]') && !wt.includes('밈 공감형'), '고른 포맷만');
  assert.ok(wt.includes('[작성자가 실제로 써 봤어요]') && !wt.includes('[작성자는 아직 안 써 봤어요') && wt.includes('[사용자가 고른 잘 되는 본문'), '실사용이면 1인칭 경험(경험담 예시)');
  assert.ok(wp.generationConfig.responseSchema.required.includes('candidates'));
  assert.ok(g.some((x) => x.contents[0].parts[0].text.includes('[본문 후보]')), '심사 시도');
  assert.deepEqual([d.pattern, d.pattern_label, d.format_forced], ['fake_flaw', '단점 반전형', true]);
  assert.equal(d.quality.judge, null);
  assert.equal(d.quality.passed, null);
  assert.match(d.quality.note, /심사 모델 호출에 실패/);
  assert.ok(d.post_text.startsWith('굳이 흠을 찾자면'), d.post_text);
  assert.equal(d.shape.fixed_by, 'server', '긴 한 줄은 서버가 다듬음');
  assert.deepEqual(writer.shapeIssues(d.post_text), [], d.post_text);
  const hearsayCand = d.candidates.find((c) => c.angle === '전언');
  assert.ok(!hearsayCand || hearsayCand.issues.some((m) => m.includes('전해 들은 말투')), '전해 들은 말투는 경고로만 남는다(탈락 아님)');
  assert.equal(d.quality.screened_out, 0, '전언·말투는 탈락시키지 않는다(경고만)');
  assert.ok(d.candidates.find((c) => c.angle === '단점2').ok, '실제로 써 봤으면 "써 보니"도 통과');
  assert.ok(d.validation.ok, JSON.stringify(d.validation));
  assert.equal(d.hook_options, undefined, '예전 첫 줄 바꾸기 필드 없음');
  // 직접 고친 글에 댓글 유도 문장이 있으면 경고
  const w = writer.validateDraft({ post_text: '이건 반칙이지\n음악에 불빛까지\n궁금하면 댓글 확인', comment_text: `[광고]\n소개\n\n${disc}` }).warnings;
  assert.ok(w.some((i) => i.code === 'COMMENT_BAIT'), JSON.stringify(w));
});

test('최신 쇼핑 스레드: 24시간→72시간→7일로 넓혀 30개 이상, 반응 가중(댓글·리포스트·좋아요·최신·관련), 원리 분석 6시간 캐시, 내 계정 성과·사용자 취향 반영', async () => {
  const hooks = require('../server/services/hooks');
  const trends = require('../server/services/trends');
  const fb = require('../server/services/feedback');
  const U = 882;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'hook@x.co', 'h', 'x', 'member')", U);
  creds.save(U, 'gemini', { api_key: 'g-key-123456789' });
  let seq = 0;
  const ins = ({ likes = 50, replies = 5, reposts = 0, views = null, text, hours = 30, shopping = 1, user } = {}) => {
    seq += 1;
    return Number(db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, reply_count, repost_count, quote_count, share_count, view_count, is_shopping, shopping_signals, status, reject_reasons, provider)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'["쿠팡"]','rejected','[]','tikhub')`, U, `tr${seq}`, user || `u${seq}`, text || `쇼핑 글 ${seq}번 첫 줄이에요\n둘째 줄은 조금 더 길게 써 봐요`, '[]',
      new Date(Date.now() - hours * 3600000).toISOString(), db.now(), likes, replies, reposts, 0, 0, views, shopping).lastInsertRowid);
  };
  for (let i = 0; i < 7; i++) ins({ likes: 100 + i });
  ins({ text: '쇼핑 아닌 글이에요\n둘째 줄', shopping: 0 });
  ins({ text: '아주 오래된 글이에요\n둘째 줄도 있어요', hours: 24 * 10 });
  assert.equal(await hooks.analyze(U), null, '분석할 글 8개 미만이면 분석 안 함');
  let pl = trends.pool(U);
  assert.deepEqual([pl.window, pl.collected], ['7d', 7], '30개가 안 되면 7일까지 넓힘 (쇼핑 아닌 글·기간 밖 제외)');
  for (let i = 0; i < 32; i++) ins({ hours: 5 });
  ins({ hours: 2, likes: 10, replies: 80, text: '설마 이게 된다고?\n해봤더니 진짜 되더라' });
  ins({ hours: 2, likes: 900, replies: 0, text: '좋아요만 많은 글이에요\n둘째 줄은 조금 더 길게 써요' });
  ins({ hours: 1, user: 'dup', text: '설마 이게 된다고?\n해봤더니 진짜 되더라' });
  for (let i = 0; i < 3; i++) ins({ hours: 1, user: 'heavy', text: `한 계정에서 쓴 글 ${i}번이에요\n둘째 줄도 길게 있어요` });
  ins({ hours: 1, text: 'https://link.coupang.com/a/1\nhttps://link.coupang.com/a/2\n특가' });
  ins({ hours: 1, text: '수세미 둘 곳이 없어서 맨날 고민\n싱크대 구석에 던져둠 ㅋㅋ' });
  pl = trends.pool(U);
  assert.equal(pl.window, '24h', '24시간 안에 30개 이상이면 24시간만');
  const at = (s) => pl.posts.findIndex((p) => p.text.startsWith(s));
  assert.ok(at('설마') >= 0 && at('설마') < at('좋아요만'), '댓글(30%)이 좋아요(20%)보다 무거움');
  assert.equal(pl.posts.filter((p) => p.text.startsWith('설마')).length, 1, '같은 글 반복 제외');
  assert.equal(pl.posts.find((p) => p.text.startsWith('설마')).reply_count, 80, '반복 글 중 반응 큰 쪽을 남김');
  assert.equal(pl.posts.filter((p) => p.username === 'heavy').length, 2, '한 계정 글은 2개까지');
  assert.ok(!pl.posts.some((p) => p.text.includes('특가')), '링크만 있는 나열 글 제외');
  const rel = trends.pool(U, { product: { title: '수세미 거치대', attributes: '{}' } });
  assert.ok(rel.posts.find((p) => p.text.startsWith('수세미')).relevance > 0 && rel.posts.find((p) => p.text.startsWith('설마')).relevance === 0, '상품 관련성');
  // 원리 분석: 반응 상위 40개 + 하위 글 → Gemini, 숫자는 서버가
  const sent = [];
  let mk = mockFetch([[/generativelanguage\.googleapis\.com/, (u, o) => {
    sent.push(JSON.parse(o.body));
    return geminiReply({ summary: '불편을 먼저 말하고 해결은 가볍게', first_line: ['질문으로 시작'], triggers: [{ kind: '호기심', how: '정체를 늦게 공개' }, { kind: '', how: '빈 값' }], tone: '반말 혼잣말', emotion: '짜증에서 만족',
      humor: ['의인화'], structure: ['셋째 줄에 제품'], selling: ['디테일 하나'], click_reason: ['정체가 궁금'], new_expressions: ['개꿀', '가'.repeat(40)], ad_tone: ['강력 추천'], endings: ['짧은 감탄'] });
  }]]);
  const a = await hooks.analyze(U);
  mk.restore();
  const prompt0 = sent[0].contents[0].parts[0].text;
  assert.ok(prompt0.includes('최근 24시간') && prompt0.includes('[반응 상위]') && prompt0.includes('댓글 80') && prompt0.includes('원리만'), prompt0.slice(0, 300));
  assert.ok(!prompt0.includes('쇼핑 아닌 글') && !prompt0.includes('아주 오래된'));
  assert.deepEqual([a.window, a.sample, a.collected], ['24h', Math.min(hooks.TOP_N, pl.posts.length), pl.collected]);
  assert.deepEqual(a.triggers, [{ kind: '호기심', how: '정체를 늦게 공개' }], '빈 값 제거');
  assert.ok(a.new_expressions.every((x) => x.length <= 16));
  assert.ok(a.stats.first_line_chars > 0 && a.stats.lines >= 2, '모양은 서버가 셈');
  assert.ok(db.one("SELECT * FROM budget_ledger WHERE owner_id = ? AND note LIKE '최신 인기 쇼핑 글 분석%'", U), '분석 비용 기록');
  let calls = 0;
  mk = mockFetch([[/generativelanguage\.googleapis\.com/, () => { calls++; return json(500, {}); }]]);
  assert.equal((await hooks.ensure(U)).summary, a.summary);
  assert.equal(calls, 0, '6시간 캐시');
  db.run('UPDATE hook_insights SET updated_at = ? WHERE owner_id = ?', new Date(Date.now() - 7 * 3600000).toISOString(), U);
  assert.equal((await hooks.ensure(U)).summary, a.summary, '새 분석 실패 → 예전 분석');
  assert.equal(calls, 1, '6시간 지나면 새로 분석 시도');
  mk.restore();
  // 화제성 근거: 원본 글의 확인된 반응만
  const src = ins({ likes: 12000, replies: 3, text: '원본 글' });
  db.run("UPDATE threads_posts SET platform = 'douyin', save_count = 2500, share_count = 10 WHERE id = ?", src);
  const pf = hooks.proofFacts({ source_post_id: src, attributes: '{}' });
  assert.deepEqual(pf, ['해외에서 반응 높은 상품 — 좋아요 1.2만 · 저장 2.5천']);
  assert.ok(!pf.join(' ').match(/도우인|샤오홍슈/), '해외 플랫폼 이름은 화제성 근거에 넣지 않음');
  assert.deepEqual(hooks.proofFacts({ source_post_id: null, attributes: '{}' }), []);
  // 내 계정 성과: 게시한 지 하루 지난 글 5개 이상 → 잘된 3개·덜 된 2개 (쿠팡 클릭·주문 반영)
  assert.equal(fb.performance(U), null);
  for (let i = 0; i < 6; i++) {
    const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate) VALUES (?, ?, 'publish', ?)", U, `성과 ${i}`, JSON.stringify({ sub_id: 'sub0', coupang_product_id: `90${i}` })).lastInsertRowid);
    const jid = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, post_text, scheduled_at, dedupe_key, publication_status, platform_post_id, published_at) VALUES (?,?,?,?,?, 'published', ?, ?)",
      pid, U, `성과 글 ${i}번 첫 줄\n둘째 줄`, db.now(), `perf-${i}`, `pp${i}`, new Date(Date.now() - 3 * 86400000).toISOString()).lastInsertRowid);
    db.run("INSERT INTO post_metrics (owner_id, kind, ref_id, views, likes, replies, reposts, quotes, shares) VALUES (?, 'shop', ?, ?, ?, ?, 0, 0, 0)", U, jid, 100 * (i + 1), i, i);
    if (i === 0) db.run("INSERT INTO coupang_daily (owner_id, sub_id, product_key, date, clicks, orders, fetched_at) VALUES (?, 'sub0', '900', ?, 40, 2, ?)", U, new Date(Date.now() - 2 * 86400000 + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, ''), db.now());
  }
  db.run('INSERT INTO coupang_sync (owner_id, fetched_at) VALUES (?, ?)', U, db.now());
  const perf = fb.performance(U);
  assert.equal(perf.posts, 6);
  assert.equal(perf.best[0].first, '성과 글 0번 첫 줄', '조회는 적어도 쿠팡 주문이 난 글이 1위');
  assert.deepEqual([perf.best[0].clicks, perf.best[0].orders], [40, 2]);
  assert.equal(perf.worst.length, 2);
  assert.ok(perf.clicks_tracked);
  // 첫 줄 유형별 반응: 사용자가 고른 유형으로 묶어 평균 점수 좋은 순 → 평균보다 좋은 유형만 작성 지시에 "우선"
  const setFirst = (i, first) => db.run('UPDATE publication_jobs SET post_text = ? WHERE dedupe_key = ?', `${first}\n둘째 줄`, `perf-${i}`);
  setFirst(4, '머리 말리는 시간이 제일 아까웠는데..'); setFirst(5, '설거지하는 시간이 너무 귀찮았는데..');
  setFirst(1, '이거 왜 아무도 안 알려준 거죠?!'); setFirst(2, '이거 왜 다들 안 알려줬어요');
  const pt = fb.performance(U).types;
  assert.deepEqual(pt.map((t) => [t.id, t.n]), [['pain', 2], ['found', 2]], JSON.stringify(pt));
  assert.equal(pt[0].label, '불편 고백');
  assert.ok(pt[0].avg > pt[1].avg && pt[1].good === false, JSON.stringify(pt));
  const fl = hooks.firstLinePrompt({ perfTypes: pt }).join('\n');
  assert.ok(!fl.includes('왜 아무도 안 알려줬어(글 2개)'), '평균보다 낮은 유형은 우선 안 함');
  assert.equal(fl.includes('불편 고백(글 2개)'), pt[0].good, fl);
  // 사용자 취향: 고친 글은 글감마다 마지막 것만
  fb.record(U, 1, 'edit', { before: 'AI 글', after: '내가 고친 글 1' });
  fb.record(U, 1, 'edit', { before: 'AI 글', after: '내가 고친 글 2' });
  assert.equal(fb.record(U, 1, 'edit', { before: '같음', after: ' 같음 ' }), false, '바뀐 게 없으면 기록 안 함');
  fb.record(U, 1, 'regen', { before: '다시 만든 첫 줄\n둘째' });
  const pr = fb.prefs(U);
  assert.deepEqual(pr.edits, [{ before: 'AI 글', after: '내가 고친 글 2' }]);
  assert.deepEqual(pr.dropped, ['다시 만든 첫 줄']);
  assert.equal(fb.record(U, 1, 'nope', {}), false);
});

test('샤오홍슈·도우인 링크 주소 인식: 공유 문구째 붙여 넣어도 주소·글 ID를 찾고, Threads 주소·상품명은 기존 흐름', () => {
  const li = require('../server/services/linkimport');
  assert.deepEqual(li.parseLink('https://v.douyin.com/e3x2fjE/'), { platform: 'douyin', url: 'https://v.douyin.com/e3x2fjE/', id: null });
  const share = li.parseLink('7.94 复制打开抖音，看看【小美的作品】这个折叠小风扇太好用了 https://v.douyin.com/iAbCdEf/ k@V.yt 12/08 FuS:/');
  assert.equal(share.platform, 'douyin'); assert.equal(share.url, 'https://v.douyin.com/iAbCdEf/');
  assert.equal(li.parseLink('https://www.douyin.com/video/7592116912205630761?previous_page=app').id, '7592116912205630761');
  assert.equal(li.parseLink('https://www.douyin.com/jingxuan?modal_id=7592116912205630761').id, '7592116912205630761');
  assert.equal(li.parseLink('v.douyin.com/AbC123/ 复制此链接').platform, 'douyin', 'http 없이 붙여 넣어도');
  assert.deepEqual(li.parseLink('http://xhslink.com/o/8GqargIxrko'), { platform: 'xiaohongshu', url: 'http://xhslink.com/o/8GqargIxrko', id: null, xsec_token: null });
  assert.equal(li.parseLink('https://www.xiaohongshu.com/discovery/item/697c0eee000000000a03c308?type=video&xsec_token=CBx%3D').xsec_token, 'CBx=');
  assert.equal(li.parseLink('https://www.iesdouyin.com/share/video/7592116912205630761/?region=CN').id, '7592116912205630761');
  assert.equal(li.parseLink('https://www.xiaohongshu.com/explore/697c0eee000000000a03c308?xsec_token=AB1').id, '697c0eee000000000a03c308');
  assert.equal(li.parseLink('【收纳神器】 http://xhslink.cn/a/Zz9 复制后打开【小红书】').platform, 'xiaohongshu');
  // PC 공유 문구: "번호 [제목 | rednote - …] 코드 https://www.rednote.com/discovery/item/…" → 같은 글의 xiaohongshu.com 주소·글 ID·토큰
  const pc = li.parseLink('54 [轻松熊超实用谷🫨 - 喵哉喵哉| rednote - 나만의 라이프스타일을 발견하고 공유하세요] wKhmb52X8pI7tzH https://www.rednote.com/discovery/item/6b07f085000000002b03f8b5?source=webshare&xhsshare=pc_web&xsec_token=CBcT9xrRL3tmZkjz14IHrSlRkWGFbsk_pKsceaIsPYe_A=&xsec_source=pc_share');
  assert.deepEqual([pc.platform, pc.id, pc.xsec_token], ['xiaohongshu', '6b07f085000000002b03f8b5', 'CBcT9xrRL3tmZkjz14IHrSlRkWGFbsk_pKsceaIsPYe_A=']);
  assert.ok(pc.url.startsWith('https://www.xiaohongshu.com/discovery/item/6b07f085000000002b03f8b5?'), pc.url);
  assert.equal(li.parseLink('rednote.com/explore/6b07f085000000002b03f8b5 공유').id, '6b07f085000000002b03f8b5', 'http 없이도');
  assert.equal(li.parseLink('https://www.xiaohongshu.com/explore/697c0eee000000000a03c308?xsec_token=AB+c%3D').xsec_token, 'AB+c=', '토큰의 + 는 그대로');
  assert.equal(li.parseLink('참고 https://example.com/a 그리고 http://xhslink.com/o/AdQloGPJoT0 복사').url, 'http://xhslink.com/o/AdQloGPJoT0', '앞의 다른 주소는 건너뜀');
  assert.equal(li.parseLink('https://www.threads.com/@a/post/xyz'), null);
  assert.equal(li.parseLink('이동식 행거'), null);
});

test('링크 읽기: 단축 주소는 직접 풀어 글 ID로 조회, TikHub 일시 오류는 한 번 더 → 다른 경로, 인증 오류는 바로 멈춤', async () => {
  const li = require('../server/services/linkimport');
  const U = 816;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'link2@x.co', 'l', 'x', 'member')", U);
  creds.save(U, 'tikhub', { api_key: 'tk-link2-0123456789' });
  process.env.LINK_RETRY_MS = '1';
  const NID = '6a2f423d000000001003cb36';
  const retry = () => json(400, { code: 400, message: 'Request failed. Please retry.' });
  const seen = [];
  // 1) 샤오홍슈: 단축 주소 302 → 글 ID·xsec_token, 앱 조회는 계속 일시 오류 → 웹 조회로 글·영상 주소
  let mk = mockFetch([
    [/^http:\/\/xhslink\.com\/o\/AdQ/, (u, o) => { seen.push(['short', o.redirect]); return new Response(null, { status: 302, headers: { location: `https://www.xiaohongshu.com/discovery/item/${NID}?app_platform=ios&xsec_token=CBtok%3D&type=video` } }); }],
    [/app_v2\/get_image_note_detail/, (u) => { seen.push(['app', u]); return retry(); }],
    [/web_v3\/fetch_note_detail/, (u) => { seen.push(['web', u]); return json(200, { code: 200, data: { data: { items: [{ id: NID, model_type: 'note', note_card: { type: 'video', title: '折叠风扇', desc: '超好用',
      user: { nickname: '小红', user_id: 'u1' }, interact_info: { liked_count: '1.1万', comment_count: '20' }, time: 1764800000000,
      image_list: [{ url_default: 'https://xhs.cdn/cover.jpg' }], video: { media: { stream: { h264: [{ master_url: 'https://sns-video.cdn/a.mp4', backup_urls: ['https://sns-video.cdn/b.mp4'] }] } }, capa: { duration: 12 } } } }] } } }); }],
  ]);
  try {
    const post = await li.fetchPost(U, li.parseLink('http://xhslink.com/o/AdQloGPJoT0'));
    assert.deepEqual(seen[0], ['short', 'manual']);
    const apps = seen.filter((x) => x[0] === 'app');
    assert.equal(apps.length, 2, '일시 오류는 한 번 더 시도');
    assert.ok(apps[0][1].includes(`note_id=${NID}`) && !apps[0][1].includes('share_text'), '풀린 글 ID로 조회');
    const web = seen.find((x) => x[0] === 'web');
    assert.ok(web && web[1].includes(`note_id=${NID}`) && web[1].includes('xsec_token=CBtok%3D'));
    assert.equal(seen.filter((x) => x[0] === 'video').length, 0, '웹에서 찾으면 영상 노트 조회 안 함');
    assert.deepEqual([post.id, post.kind, post.username, post.like_count], [NID, 'video', '小红', 11000]);
    assert.deepEqual(post.video.urls, ['https://sns-video.cdn/a.mp4', 'https://sns-video.cdn/b.mp4']);
    assert.deepEqual(post.images, [], '영상 노트 표지는 이미지로 쓰지 않음');
  } finally { mk.restore(); }

  // 2) 단축 주소를 못 풀고 모든 경로가 일시 오류 → 링크용 안내 (지금 수집 안내 아님), 과금 없음 표시
  seen.length = 0;
  mk = mockFetch([
    [/^http:\/\/xhslink\.com\//, () => { throw new TypeError('fetch failed'); }],
    [/api\.tikhub\.io/, (u) => { seen.push(u); return retry(); }],
  ]);
  try {
    await assert.rejects(() => li.start(U, 'http://xhslink.com/o/AdQloGPJoT0'), (e) => e.code === 'PROVIDER_UNAVAILABLE' && /샤오홍슈 글을 읽지 못했어요/.test(e.message) && /다시 눌러/.test(e.hint) && !/지금 수집/.test(e.hint));
    assert.ok(seen[0].includes('share_text=http%3A%2F%2Fxhslink.com%2Fo%2FAdQloGPJoT0'), '못 풀면 공유 주소로');
    assert.deepEqual(seen.slice(0, 6).map((u) => u.match(/app_v2\/(\w+)/)[1]), ['get_image_note_detail', 'get_image_note_detail', 'get_image_note_detail', 'get_image_note_detail', 'get_video_note_detail', 'get_video_note_detail'], '앱 조회 → 잠시 뒤 공유 주소로 다시 → 영상 조회 (각각 일시 오류면 한 번 더)');
    assert.equal(seen.length, 18, '모두 일시 오류(과금 없음)면 간격을 두고 2차례 더');
  } finally { mk.restore(); }

  // 3) 인증 오류는 다른 경로로 넘어가지 않고 바로 멈춤
  seen.length = 0;
  mk = mockFetch([
    [/^http:\/\/xhslink\.com\//, () => { throw new TypeError('fetch failed'); }],
    [/api\.tikhub\.io/, (u) => { seen.push(u); return json(401, { detail: 'Invalid token' }); }],
  ]);
  try {
    await assert.rejects(() => li.fetchPost(U, li.parseLink('http://xhslink.com/o/AdQloGPJoT0')), (e) => e.code !== 'PROVIDER_UNAVAILABLE');
    assert.equal(seen.length, 1);
  } finally { mk.restore(); }

  // 4) 도우인 단축 주소 → 글 ID로 앱 조회 (공유 주소 조회는 하지 않음)
  seen.length = 0;
  mk = mockFetch([
    [/^https:\/\/v\.douyin\.com\//, () => new Response(null, { status: 302, headers: { location: 'https://www.iesdouyin.com/share/video/7592116912205630761/?region=CN&mid=1' } })],
    [/douyin\/app\/v3\/fetch_one_video\?/, (u) => { seen.push(u); return json(200, { code: 200, data: { aweme_detail: { aweme_id: '7592116912205630761', desc: '风扇', create_time: NOW, author: { nickname: '小美' }, statistics: {},
      video: { duration: 5000, play_addr: { url_list: ['https://dy.cdn/p.mp4'] } } } } }); }],
  ]);
  try {
    const post = await li.fetchPost(U, li.parseLink('https://v.douyin.com/iAbCdEf/'));
    assert.equal(seen.length, 1);
    assert.ok(seen[0].includes('aweme_id=7592116912205630761'));
    assert.deepEqual([post.id, post.kind, post.video.duration], ['7592116912205630761', 'video', 5]);
  } finally { mk.restore(); delete process.env.LINK_RETRY_MS; creds.remove(U, 'tikhub'); }
});

test('샤오홍슈: TikHub가 모두 일시 오류면 글 페이지를 직접 읽어(무료) 글·영상 주소·사진을 얻고, 그것도 안 되면 다음 차례에 TikHub로', async () => {
  const li = require('../server/services/linkimport');
  const U = 819;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'link5@x.co', 'l', 'x', 'member')", U);
  creds.save(U, 'tikhub', { api_key: 'tk-link5-0123456789' });
  process.env.LINK_RETRY_MS = '1';
  const NID = '6a2f423d000000001003cb77';
  const state = { global: {}, note: { noteDetailMap: { [NID]: { comments: {}, note: { noteId: NID, type: 'video', title: '캐릭터 쓰레기통', desc: '大容量 #好物', time: 1764900000000,
    user: { userId: 'u9', nickname: '小绿', avatar: 'x' }, interactInfo: { likedCount: '3.4万', commentCount: '120', collectedCount: '9000', shareCount: '80' },
    imageList: [{ urlDefault: 'http://sns-webpic.cdn/cover.jpg', infoList: [{ imageScene: 'WB_DFT', url: 'http://sns-webpic.cdn/cover.jpg' }] }],
    video: { media: { stream: { h264: [{ masterUrl: 'http://sns-video.cdn/v.mp4', backupUrls: ['http://sns-video.cdn/v2.mp4'] }], h265: [] } }, capa: { duration: 15 } } } } } } };
  const html = `<html><script>window.__INITIAL_STATE__=${JSON.stringify(state).replace('"comments":{}', '"comments":{},"x":undefined')}</script></html>`;
  let page = 'ok';
  const pages = [];
  const rpages = [];
  const tik = [];
  const mk = mockFetch([
    [/^http:\/\/xhslink\.com\//, () => new Response(null, { status: 302, headers: { location: `https://www.xiaohongshu.com/discovery/item/${NID}?xsec_token=CBp%3D&type=video` } })],
    [/^https:\/\/www\.rednote\.com\/explore\//, (u) => { rpages.push(u); return new Response('<html>login</html>', { status: 200 }); }],
    [/^https:\/\/www\.xiaohongshu\.com\/explore\//, (u) => { pages.push(u); return page === 'ok' ? new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('<html>login</html>', { status: 200 }); }],
    [/api\.tikhub\.io/, (u) => { tik.push(u); return json(400, { code: 400, message: 'Request failed. Please retry.' }); }],
  ]);
  try {
    const post = await li.fetchPost(U, li.parseLink('http://xhslink.com/o/9goZiKf5MBo'));
    assert.equal(rpages.length, 1, '해외판(rednote.com) 페이지 먼저');
    assert.ok(rpages[0].includes(`/explore/${NID}?xsec_token=CBp%3D`));
    assert.equal(pages.length, 1);
    assert.ok(pages[0].includes(`/explore/${NID}?xsec_token=CBp%3D`));
    assert.equal(tik.length, 8, '첫 차례 TikHub 4경로(각 2번) 뒤에 페이지');
    assert.deepEqual([post.id, post.kind, post.username, post.like_count, post.save_count], [NID, 'video', '小绿', 34000, 9000]);
    assert.deepEqual(post.video.urls, ['https://sns-video.cdn/v.mp4', 'https://sns-video.cdn/v2.mp4']);
    assert.equal(post.video.duration, 15);
    assert.deepEqual(post.images, [], '영상 노트 표지는 이미지로 쓰지 않음');

    // 페이지도 막히면 TikHub 를 간격을 두고 2차례 더 (모두 일시 오류 → 링크용 안내)
    page = 'blocked'; pages.length = 0; tik.length = 0;
    await assert.rejects(() => li.start(U, 'http://xhslink.com/o/9goZiKf5MBo'), (e) => e.code === 'PROVIDER_UNAVAILABLE' && /3차례 시도했지만/.test(e.message) && /10~30분 뒤/.test(e.hint));
    assert.equal(pages.length, 1, '페이지는 한 번만');
    assert.equal(tik.length, 24);
  } finally { mk.restore(); delete process.env.LINK_RETRY_MS; creds.remove(U, 'tikhub'); }
});

test('링크 읽기 실패 기록: 경로마다 상위 응답(success·msg)을 남기고, 안내는 다시 시도·긴 주소', async () => {
  const li = require('../server/services/linkimport');
  const U = 817;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'link3@x.co', 'l', 'x', 'member')", U);
  creds.save(U, 'tikhub', { api_key: 'tk-link3-0123456789' });
  process.env.LINK_RETRY_MS = '1';
  const mk = mockFetch([
    // 보안 확인 페이지로 돌려보내도 redirectPath 속 글 주소를 찾음 (토큰 없음 → 웹 조회는 건너뜀)
    [/^http:\/\/xhslink\.com\//, () => new Response(null, { status: 302, headers: { location: 'https://www.xiaohongshu.com/website-login/captcha?redirectPath=https%3A%2F%2Fwww.xiaohongshu.com%2Fdiscovery%2Fitem%2F6a2f423d000000001003cb99%3Fsource%3Dapp' } })],
    [/api\.tikhub\.io/, () => json(200, { code: 200, data: { code: -1, success: false, msg: '服务异常', data: {}, version: '1' } })],
  ]);
  const logs = [];
  const orig = console.warn;
  console.warn = (m) => logs.push(String(m));
  try {
    await assert.rejects(() => li.start(U, 'http://xhslink.com/o/A8t2sxt49Kl'), (e) => e.code === 'PROVIDER_BAD_RESPONSE' && /다시 눌러/.test(e.hint) && /긴 주소/.test(e.hint));
    const calls = mk.calls.filter((c) => c.url.includes('tikhub')).map((c) => c.url);
    assert.ok(calls[0].includes('note_id=6a2f423d000000001003cb99'), '보안 확인 주소 속 글 ID');
    assert.equal(calls.filter((u) => u.includes('web_v3')).length, 0);
    assert.ok(calls.some((u) => u.includes('share_text=https%3A%2F%2Fwww.xiaohongshu.com')), '풀린 긴 주소로 한 번 더');
    const line = logs.find((l) => l.includes('[link] xiaohongshu 읽기 실패'));
    assert.ok(line && line.includes('앱·ID: 글 없음') && line.includes('success=false') && line.includes('msg=服务异常'), line);
  } finally { console.warn = orig; mk.restore(); delete process.env.LINK_RETRY_MS; creds.remove(U, 'tikhub'); }
});

test('링크 쿠팡 후보: 영상·사진과 비교해 일치도 순으로 정렬, 100% 같은 상품(사진·모델명)만 자동 선택, 아니면 목록에서 고르기', async () => {
  const li = require('../server/services/linkimport');
  const { execFileSync } = require('node:child_process');
  const U = 818;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'link4@x.co', 'l', 'x', 'member')", U);
  creds.save(U, 'gemini', { api_key: 'g-link4-key-0123456789' });
  creds.save(U, 'coupang', { access_key: 'ak-l4', secret_key: 'sk-l4' });
  // 무늬 있는 사진 (사진 지문 비교용): SNS 사진 / 다른 사진
  const tex = (name, src) => { const f = `${dir}/${name}`; execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `${src}=size=600x800`, '-frames:v', '1', f]); return fs.readFileSync(f); };
  const snsImg = tex('l4-sns.jpg', 'testsrc');
  const otherImg = tex('l4-other.jpg', 'mandelbrot');
  const mkProduct = async (cands, attrs = {}) => {
    const p = products.createManual(U, '돼지 전기 보온컵');
    products.patch(U, p.id, { options: { source_mode: 'link', ai_image: false, ai_video: false },
      attributes: { extracted_at: db.now(), identify_v: matching.IDENTIFY_V, product_name: '돼지 모양 전기 보온컵', category: '전기 보온컵', shape: '돼지 모양 컵', search_queries: ['돼지 전기 보온컵', '전기 보온컵'], searched_queries: ['돼지 전기 보온컵', '전기 보온컵'], ...attrs } });
    await assets.saveBuffer({ ownerId: U, productId: p.id, buffer: snsImg, kind: 'original_image', sourceType: 'xiaohongshu', rights: 'sns_original', rightsNote: '샤오홍슈 원본 사진 1', allowDuplicate: true });
    for (const [cid, name, img] of cands) {
      db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, price, image, url, is_rocket, score, verdict, evidence, image_view) VALUES (?,?,?,?,?,?,0,40,'review','[]','visible')",
        p.id, String(cid), name, 15000, `https://img/${img}.jpg`, 'x');
    }
    return p.id;
  };
  const searched = [];
  const rankCalls = [];
  let judgeBy = {};
  let queries = [];
  const mk = mockFetch([
    [/generateContent/, (u, o) => {
      const t = JSON.parse(o.body).contents[0].parts.map((x) => x.text || '').join(' ');
      if (t.includes('후보마다 SNS 속 상품과 얼마나 같은지')) {
        const names = [...t.matchAll(/후보 (\d+): ([^(\n]+?)(?: \(|\n|$)/g)].map((m) => [Number(m[1]), m[2].trim()]);
        rankCalls.push(names.map(([, n]) => n));
        return geminiReply({ sns_text: '', queries, items: names.map(([n, name]) => ({ n, model_match: 'unknown', view: 'visible', reason: '', ...(judgeBy[name] || { level: 'different', score: 5 }) })) });
      }
      const ids = JSON.parse(o.body).contents[0].parts.map((x) => x.text?.match(/\[상품 (\d+)\]/)?.[1]).filter(Boolean).map(Number);
      return geminiReply({ items: ids.map((id) => ({ id, view: 'visible' })) });
    }],
    [/products\/search/, (u) => {
      const kw = new URL(u).searchParams.get('keyword');
      searched.push(kw);
      const item = searched.length === 1 ? { productId: 801, productName: '핑크 돼지 전기 보온컵 400ml', productImage: 'https://img/p801.jpg' } : { productId: 802, productName: '미니 전기 보온컵 화이트', productImage: 'https://img/p802.jpg' };
      return json(200, { rCode: '0', data: { productData: [{ ...item, productPrice: 19000, productUrl: 'y' }] } });
    }],
    [/deeplink/, (u, o) => {
      const pid = JSON.parse(o.body).coupangUrls[0].match(/products\/(\d+)/)[1];
      return json(200, { rCode: '0', data: [{ originalUrl: `https://www.coupang.com/vp/products/${pid}`, shortenUrl: `https://link.coupang.com/a/L${pid}`, landingUrl: `https://link.coupang.com/re/AFFSDP?lptag=AF1&pageKey=${pid}` }] });
    }],
    [/^https:\/\/img\/same/, () => bin(snsImg, 'image/jpeg')],
    [/^https:\/\/img\//, () => bin(otherImg, 'image/jpeg')],
  ]);
  try {
    // 1) 같은 상품이 없으면: 넓게 더 찾아 비교하고, 고르지 않고 일치도 순으로 보여줌 (다른 품목은 선택 불가)
    judgeBy = {
      '도우스 마이포트 1.4L 휴대용 접이식 멀티포트': { level: 'related', score: 40, reason: '같은 전기포트지만 돼지 모양이 아님' },
      '리락쿠마 쿠션': { level: 'different', score: 3, reason: '쿠션' },
      '핑크 돼지 전기 보온컵 400ml': { level: 'similar', score: 80, reason: '돼지 얼굴 뚜껑은 같지만 손잡이 모양이 달라요' },
      '미니 전기 보온컵 화이트': { level: 'related', score: 45, reason: '보온컵이지만 돼지 모양이 아님' },
    };
    queries = ['돼지 전기 컵', '미니 전기 보온컵', '전기 보온컵'];
    const pid = await mkProduct([[701, '도우스 마이포트 1.4L 휴대용 접이식 멀티포트', 'c701'], [702, '리락쿠마 쿠션', 'c702']]);
    const r = await li.rankCandidates(U, pid, { broaden: true, autoPick: true });
    assert.equal(r.picked, null, '100% 같은 상품이 아니면 자동으로 고르지 않음');
    assert.equal(products.getOwned(pid, U).matched_candidate_id, null);
    assert.deepEqual(searched, ['돼지 전기 컵', '미니 전기 보온컵'], '처음 쓴 검색어(전기 보온컵)는 빼고 최대 2번 더 찾기');
    assert.deepEqual(matching.listCandidates(pid).map((c) => [c.name, c.sim_level, c.sim_score]), [
      ['핑크 돼지 전기 보온컵 400ml', 'similar', 80],
      ['미니 전기 보온컵 화이트', 'related', 45],
      ['도우스 마이포트 1.4L 휴대용 접이식 멀티포트', 'related', 40],
      ['리락쿠마 쿠션', 'different', 3],
    ]);
    assert.match(r.message, /100% 같은 상품이 없어요/);
    assert.match(products.getOwned(pid, U).attributes, /"link_rank"/);
    const cushion = matching.listCandidates(pid).find((c) => c.name === '리락쿠마 쿠션');
    await assert.rejects(() => matching.confirmMatch(U, pid, cushion.id), (e) => e.code === 'MATCH_NOT_SAME');
    // 사용자가 목록에서 비슷한 상품을 고르면 '비슷한 상품'으로 표시 (댓글 문구에 씀)
    const pig = matching.listCandidates(pid)[0];
    await matching.confirmMatch(U, pid, pig.id);
    await li.afterConfirm(U, pid);
    const pp = products.decorate(products.getOwned(pid, U));
    assert.deepEqual([pp.attributes.link_match.kind, pp.attributes.link_match.level, pp.attributes.link_match.by], ['similar', 'similar', 'user']);
    assert.equal(li.pickedBy(products.getOwned(pid, U)), 'user');
    assert.deepEqual(pp.attributes.link_rank.queries, ['돼지 전기 보온컵', '전기 보온컵', '돼지 전기 컵', '미니 전기 보온컵'], '화면에 보여줄 실제 검색어');
    assert.equal(pp.affiliate.shorten_url, 'https://link.coupang.com/a/L801');

    // 2) 쿠팡 판매자가 SNS와 같은 사진을 쓰면 같은 상품 → 자동 선택 (더 찾지 않음)
    searched.length = 0; rankCalls.length = 0;
    judgeBy = { '핑크 돼지 보온컵 같은사진': { level: 'similar', score: 84 }, '전기포트 1L': { level: 'related', score: 30 } };
    const pid2 = await mkProduct([[711, '핑크 돼지 보온컵 같은사진', 'same711'], [712, '전기포트 1L', 'c712']]);
    const r2 = await li.rankCandidates(U, pid2, { broaden: true, autoPick: true });
    assert.equal(searched.length, 0);
    const c711 = matching.listCandidates(pid2)[0];
    assert.deepEqual([c711.coupang_product_id, c711.sim_level, c711.photo_match, c711.sim_score], ['711', 'identical', 1, 92]);
    assert.match(c711.sim_reason, /SNS와 같은 사진/);
    assert.equal(r2.picked.id, c711.id);
    const p2 = products.decorate(products.getOwned(pid2, U));
    assert.equal(p2.matched_candidate_id, c711.id);
    assert.equal(p2.attributes.link_match.kind, 'same');
    assert.equal(li.pickedBy(products.getOwned(pid2, U)), 'auto');
    assert.equal(p2.affiliate.shorten_url, 'https://link.coupang.com/a/L711');
    assert.match(r2.message, /같은 상품을 찾아 골라 뒀어요/);

    // 3) 사진 비교가 '같은 상품'이어도 식별한 모델명이 상품명에 없으면 비슷한 상품으로 낮춰 자동 선택 안 함
    //    비슷한 상품만 있으면 같은 상품을 찾으려고 아직 안 쓴 검색어(외형 특징·다른 이름)로 더 찾음
    judgeBy = { '핑크 돼지 전기 보온컵': { level: 'identical', score: 95 } };
    queries = [];
    const pid3 = await mkProduct([[721, '핑크 돼지 전기 보온컵', 'c721']], { model: 'PG-300', look: '분홍 돼지 얼굴 모양', alt_names: ['휴대용 전기포트'], searched_queries: ['돼지 전기 보온컵'] });
    const r3 = await li.rankCandidates(U, pid3, { broaden: true, autoPick: true });
    const c721 = matching.listCandidates(pid3)[0];
    assert.deepEqual([c721.sim_level, c721.sim_score], ['similar', 84]);
    assert.match(c721.sim_reason, /모델명 PG-300 없음/);
    assert.equal(r3.picked, null);
    assert.equal(products.getOwned(pid3, U).matched_candidate_id, null);
    assert.deepEqual(searched, ['전기 보온컵', '분홍 돼지 얼굴 전기 보온컵'], '비슷한 상품만 있으면 안 쓴 검색어·외형 특징으로 더 찾기');
    assert.equal(matching.listCandidates(pid3)[0].name, '핑크 돼지 전기 보온컵', '더 찾은 후보도 비교해 순위에 넣음');

    // 4) 예전 '자동으로 만들기'가 강제로 고른 비슷한 상품: 지금 방식으로 비교해 같은 상품이 아니면 선택·링크·쿠팡 사진을 풀고 목록에서 고르게
    searched.length = 0; rankCalls.length = 0; queries = [];
    judgeBy = { '도우스 마이포트 1.4L 휴대용 접이식 멀티포트': { level: 'related', score: 40, reason: '접이식 전기포트, 돼지 모양 아님' }, '분홍 돼지 전기컵 350ml': { level: 'similar', score: 78 } };
    const pid4 = await mkProduct([[731, '도우스 마이포트 1.4L 휴대용 접이식 멀티포트', 'c731'], [732, '분홍 돼지 전기컵 350ml', 'c732']]);
    const old = matching.listCandidates(pid4).find((c) => c.coupang_product_id === '731');
    db.run("UPDATE products SET matched_candidate_id = ?, match_status = 'matched_manual', affiliate = ? WHERE id = ?", old.id, JSON.stringify({ shorten_url: 'https://link.coupang.com/a/OLD' }), pid4);
    products.patch(U, pid4, { attributes: { link_match: { kind: 'similar', level: 'similar', confidence: 0.7, reason: '접이식 구조와 휴대용 손잡이', candidate_id: old.id, name: old.name, at: db.now() } } });
    await assets.saveBuffer({ ownerId: U, productId: pid4, buffer: otherImg, kind: 'original_image', sourceType: 'coupang', rights: 'supplier', rightsNote: '쿠팡파트너스 상품 이미지 (상품 ID 731)', allowDuplicate: true });
    assert.equal(li.pickedBy(products.getOwned(pid4, U)), 'legacy_auto');
    const r4 = await li.rankCandidates(U, pid4, { broaden: false, autoPick: true });
    assert.ok(rankCalls[0].includes('도우스 마이포트 1.4L 휴대용 접이식 멀티포트'), '고른 상품도 비교');
    const p4 = products.decorate(products.getOwned(pid4, U));
    assert.equal(p4.matched_candidate_id, null, '같은 상품이 아니면 선택 해제');
    assert.equal(p4.match_status, 'none');
    assert.equal(p4.affiliate.shorten_url, undefined, '예전 파트너스 링크도 뺌');
    assert.equal(p4.attributes.link_match, null);
    assert.equal(db.one("SELECT COUNT(*) AS n FROM media_assets WHERE product_id = ? AND source_type = 'coupang' AND deleted_at IS NULL", pid4).n, 0, '예전 상품의 쿠팡 사진도 뺌');
    assert.match(r4.message, /예전에 자동으로 골랐던 "도우스 마이포트[^"]*"은\(는\) 원본과 같은 상품이 아니라서 선택을 풀었어요/);
    assert.equal(r4.picked, null);
    // 사용자가 직접 고른 상품은 비교만 하고 그대로 둠
    const pig4 = matching.listCandidates(pid4).find((c) => c.coupang_product_id === '732');
    await matching.confirmMatch(U, pid4, pig4.id); await li.afterConfirm(U, pid4);
    db.run('UPDATE coupang_candidates SET sim_level = NULL WHERE id = ?', pig4.id);
    await li.rankCandidates(U, pid4, { broaden: false });
    assert.equal(products.getOwned(pid4, U).matched_candidate_id, pig4.id, '사용자가 고른 건 유지');
  } finally { mk.restore(); creds.remove(U, 'gemini'); creds.remove(U, 'coupang'); }
});

test('링크 상품 식별: 중국식 직역 대신 한국 쇼핑 용어, 외형 특징·다른 이름까지 검색어로 (최대 4개)', async () => {
  const U = 820;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'link6@x.co', 'l', 'x', 'member')", U);
  creds.save(U, 'gemini', { api_key: 'g-link6-key-0123456789' });
  const post = Number(db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, is_shopping, shopping_signals, status, reject_reasons, provider, platform)
    VALUES (?, 'xhs-pig', 'u', '谁家小猪还会烧水呀🥣 软乎乎小猪养生杯', '[]', ?, ?, 1, '["link"]', 'accepted', '[]', 'tikhub', 'xiaohongshu')`, U, db.now(), db.now()).lastInsertRowid);
  const p = products.createFromPost(U, post);
  const sent = [];
  const mk = mockFetch([[/generateContent/, (u, o) => {
    sent.push(JSON.parse(o.body));
    return geminiReply({ product_name: '돼지 모양 휴대용 전기 보온컵', brand: '', model: '', spec: '350ml', color: '분홍', shape: '둥근 컵', look: '분홍 돼지 얼굴 모양', category: '전기 보온컵',
      alt_names: ['휴대용 전기포트', '미니 전기 텀블러'], search_queries: ['돼지 전기 보온컵', '휴대용 전기 보온컵'] });
  }]]);
  try { await matching.extractAttributes(U, p.id); } finally { mk.restore(); creds.remove(U, 'gemini'); }
  const prompt = sent[0].contents[0].parts[0].text;
  assert.ok(prompt.includes('"양생포트"') && prompt.includes('금지'), '한자음 직역 금지 안내');
  assert.ok(prompt.includes('look:') && prompt.includes('alt_names:'), '외형 특징·다른 이름 요청');
  assert.ok(sent[0].generationConfig.responseSchema.required.includes('look'));
  const a = products.decorate(products.getOwned(p.id, U)).attributes;
  assert.equal(a.identify_v, matching.IDENTIFY_V);
  assert.deepEqual(a.search_queries, ['돼지 전기 보온컵', '휴대용 전기 보온컵', '분홍 돼지 얼굴 전기 보온컵', '휴대용 전기포트']);
  assert.ok(matching.relevant(a, { name: '꿀꿀 돼지 머그 전기컵' }), '외형 단어(돼지)도 관련 후보로 봄');
});

test('링크 상품 다시 찾기: 예전 자동 선택 해제 → 웹에서 같은 상품(판매 상품명·쿠팡 번호) → 그 상품명으로 쿠팡 새로 검색 → 사진 비교, 쿠팡 주소로 직접 추가', async () => {
  const li = require('../server/services/linkimport');
  const prep = require('../server/services/linkprep');
  const { execFileSync } = require('node:child_process');
  const U = 821;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'link7@x.co', 'l', 'x', 'member')", U);
  creds.save(U, 'gemini', { api_key: 'g-link7-key-0123456789' });
  creds.save(U, 'coupang', { access_key: 'ak-l7', secret_key: 'sk-l7' });
  const tex = (name, src) => { const f = `${dir}/${name}`; execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `${src}=size=600x800`, '-frames:v', '1', f]); return fs.readFileSync(f); };
  const snsImg = tex('l7-sns.jpg', 'testsrc');
  const otherImg = tex('l7-other.jpg', 'mandelbrot');
  const post = Number(db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, is_shopping, shopping_signals, status, reject_reasons, provider, platform)
    VALUES (?, 'xhs-pig7', 'u', '谁家小猪还会烧水呀🥣 软乎乎小猪养生杯', '[]', ?, ?, 1, '["link"]', 'accepted', '[]', 'tikhub', 'xiaohongshu')`, U, db.now(), db.now()).lastInsertRowid);
  const pid = products.createFromPost(U, post).id;
  products.patch(U, pid, { options: { source_mode: 'link', ai_image: false, ai_video: false },
    attributes: { link_import: { platform: 'xiaohongshu', imported_at: db.now() }, extracted_at: db.now(), identify_v: matching.IDENTIFY_V, product_name: '돼지 모양 전기 보온컵', category: '전기 보온컵', look: '분홍 돼지 얼굴 모양', search_queries: ['미니 양생포트'], searched_queries: ['미니 양생포트'] } });
  await assets.saveBuffer({ ownerId: U, productId: pid, buffer: snsImg, kind: 'original_image', sourceType: 'xiaohongshu', rights: 'sns_original', rightsNote: '샤오홍슈 원본 사진 1', allowDuplicate: true });
  // 예전 '자동으로 만들기'가 고른 접이식 멀티포트 (level 까지 저장돼 있었음)
  db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, price, image, url, is_rocket, score, verdict, evidence, image_view) VALUES (?, '500', '도우스 마이포트 1.4L 휴대용 접이식 멀티포트', 33800, 'https://img/c500.jpg', 'x', 1, 0, 'review', '[]', 'visible')", pid);
  const oldC = db.one("SELECT id FROM coupang_candidates WHERE product_id = ? AND coupang_product_id = '500'", pid).id;
  db.run("UPDATE products SET matched_candidate_id = ?, match_status = 'matched_manual', affiliate = ? WHERE id = ?", oldC, JSON.stringify({ shorten_url: 'https://link.coupang.com/a/OLD' }), pid);
  products.patch(U, pid, { attributes: { link_match: { kind: 'similar', level: 'similar', confidence: 0.8, reason: '접이식 구조', candidate_id: oldC, name: '도우스 마이포트', at: db.now() } } });
  assert.equal(li.pickedBy(products.getOwned(pid, U)), 'legacy_auto', 'level 이 있어도 지금 방식으로 비교된 적 없으면 예전 자동 선택');

  const searched = [];
  const grounded = [];
  let judgeBy = {};
  const mk = mockFetch([
    [/generateContent/, (u, o) => {
      const body = JSON.parse(o.body);
      const t = body.contents[0].parts.map((x) => x.text || '').join(' ');
      if (body.tools) {
        grounded.push(body);
        return json(200, { candidates: [{ content: { parts: [{ text: '찾았어요.\n{"meaning":"아기 돼지 모양 전기 건강컵","titles":["[꿀꿀] 아기돼지 캐릭터 전기포트 휴대용 미니 전기컵 400ml","돼지 전기컵 여행용 포트"],"coupang_ids":["9805424280"],"keywords":["돼지 캐릭터 전기포트","아기돼지 전기컵"]}' }] },
          groundingMetadata: { groundingChunks: [{ web: { uri: 'https://vertexaisearch.example/r1', title: 'coupang.com' } }], webSearchQueries: ['아기돼지 전기컵 쿠팡'] } }] });
      }
      if (t.includes('후보마다 SNS 속 상품과 얼마나 같은지')) {
        const names = [...t.matchAll(/후보 (\d+): ([^(\n]+?)(?: \(|\n|$)/g)].map((m) => [Number(m[1]), m[2].trim()]);
        return geminiReply({ sns_text: '', queries: [], items: names.map(([n, name]) => ({ n, model_match: 'unknown', view: 'visible', reason: '', ...(judgeBy[name] || { level: 'different', score: 5 }) })) });
      }
      const ids = body.contents[0].parts.map((x) => x.text?.match(/\[상품 (\d+)\]/)?.[1]).filter(Boolean).map(Number);
      return geminiReply({ items: ids.map((id) => ({ id, view: 'visible' })) });
    }],
    [/products\/search/, (u) => {
      const kw = new URL(u).searchParams.get('keyword');
      searched.push(kw);
      const items = kw === '분홍 돼지 전기컵' ? [{ productId: 9163552065, productName: '분홍 돼지 전기컵 350ml', productImage: 'https://img/c9163.jpg' }]
        : [{ productId: 9658732639, productName: '아기돼지 전기컵 휴대용 미니포트', productImage: 'https://img/c9658.jpg' }, { productId: 600, productName: '스텐 전기포트 1.7L', productImage: 'https://img/c600.jpg' }];
      return json(200, { rCode: '0', data: { productData: items.map((x) => ({ ...x, productPrice: 25000, productUrl: 'y' })) } });
    }],
    [/www\.coupang\.com\/vp\/products\/9805424280/, () => new Response('<html><head><meta property="og:title" content="아기돼지 캐릭터 전기포트 휴대용 미니 전기컵 400ml - 쿠팡!"><meta property="og:image" content="//img/same9805.jpg"></head></html>', { status: 200 })],
    [/www\.coupang\.com\/vp\/products\/9163552065/, () => new Response('<html>Access Denied</html>', { status: 403 })],
    [/deeplink/, (u, o) => {
      const id = JSON.parse(o.body).coupangUrls[0].match(/products\/(\d+)/)[1];
      return json(200, { rCode: '0', data: [{ originalUrl: `https://www.coupang.com/vp/products/${id}`, shortenUrl: `https://link.coupang.com/a/L${id}`, landingUrl: `https://link.coupang.com/re/AFFSDP?lptag=AF1&pageKey=${id}` }] });
    }],
    [/^https:\/\/img\/same/, () => bin(snsImg, 'image/jpeg')],
    [/^https:\/\/img\//, () => bin(otherImg, 'image/jpeg')],
  ]);
  try {
    judgeBy = {
      '도우스 마이포트 1.4L 휴대용 접이식 멀티포트': { level: 'related', score: 35, reason: '돼지 모양 아님' },
      '아기돼지 캐릭터 전기포트 휴대용 미니 전기컵 400ml': { level: 'similar', score: 84, reason: '같은 돼지 얼굴 컵' },
      '아기돼지 전기컵 휴대용 미니포트': { level: 'similar', score: 80, reason: '돼지 얼굴 컵, 손잡이 다름' },
      '분홍 돼지 전기컵 350ml': { level: 'similar', score: 82 },
    };
    const st = await prep.runNow(U, pid);
    assert.equal(st.status, 'done', JSON.stringify(st));
    // 웹 검색: 원본 사진을 함께 보내고, 중국어 뜻 → 한국 판매 상품명
    assert.equal(grounded.length, 1);
    assert.ok(grounded[0].contents[0].parts.some((x) => x.inlineData), '원본 사진을 같이 보냄');
    assert.ok(grounded[0].contents[0].parts[0].text.includes('小猪养生杯'));
    const a = products.decorate(products.getOwned(pid, U)).attributes;
    assert.equal(a.web_find.meaning, '아기 돼지 모양 전기 건강컵');
    assert.deepEqual(a.web_find.coupang_ids, ['9805424280']);
    assert.equal(a.search_queries[0], '돼지 캐릭터 전기포트', '웹에서 찾은 판매 상품명 검색어가 맨 앞');
    assert.equal(searched[0], '돼지 캐릭터 전기포트', '예전 검색어(미니 양생포트) 대신 새 검색어로 다시 검색');
    assert.ok(!searched.includes('미니 양생포트'));
    // 웹에서 찾은 쿠팡 번호: 검색 결과에 없어도 상품 페이지에서 이름·사진을 읽어 후보로 → 원본과 같은 사진이라 같은 상품으로 자동 선택
    const c9805 = matching.listCandidates(pid).find((c) => c.coupang_product_id === '9805424280');
    assert.equal(c9805.name, '아기돼지 캐릭터 전기포트 휴대용 미니 전기컵 400ml');
    assert.deepEqual([c9805.sim_level, c9805.photo_match], ['identical', 1]);
    const pp = products.decorate(products.getOwned(pid, U));
    assert.equal(pp.matched_candidate_id, c9805.id, '예전 선택을 풀고 같은 상품을 고름');
    assert.equal(pp.attributes.link_match.by, 'auto');
    assert.equal(pp.affiliate.shorten_url, 'https://link.coupang.com/a/L9805424280');
    assert.match(st.message, /예전에 자동으로 골랐던 "도우스 마이포트[^"]*"은\(는\) 원본과 같은 상품이 아니라서 선택을 풀었어요/);
    assert.match(st.message, /같은 상품을 찾아 골라 뒀어요/);
    assert.ok(db.one("SELECT * FROM budget_ledger WHERE owner_id = ? AND note LIKE '쿠팡 같은 상품 웹 검색%'", U));

    // 쿠팡 주소로 직접 추가: 상품 페이지가 막히면 상품명으로 검색해 같은 번호를 찾고, 영상·사진과 비교
    await assert.rejects(() => li.addCoupangUrl(U, pid, { url: 'https://www.coupang.com/vp/products/9163552065' }), (e) => e.code === 'COUPANG_NO_RESULT' && /상품명/.test(e.hint));
    const r = await li.addCoupangUrl(U, pid, { url: '쿠팡 https://www.coupang.com/vp/products/9163552065?itemId=1', name: '분홍 돼지 전기컵' });
    assert.equal(r.candidate.coupang_product_id, '9163552065');
    assert.deepEqual([r.candidate.sim_level, r.candidate.sim_score], ['similar', 82], '추가한 상품도 사진 비교');
    assert.equal(products.getOwned(pid, U).matched_candidate_id, c9805.id, '주소 추가가 고른 상품을 바꾸지 않음');
    await assert.rejects(() => li.addCoupangUrl(U, pid, { url: 'https://example.com/x' }), (e) => e.code === 'VALIDATION');

    // 사용자가 직접 고른 상품이 있으면 같은 링크를 다시 넣어도 그대로
    const pick = matching.listCandidates(pid).find((c) => c.coupang_product_id === '9658732639');
    await matching.confirmMatch(U, pid, pick.id); await li.afterConfirm(U, pid);
    assert.equal(li.pickedBy(products.getOwned(pid, U)), 'user');
  } finally { mk.restore(); creds.remove(U, 'gemini'); creds.remove(U, 'coupang'); }
});

test('샤오홍슈 사진: HEIF 주소는 JPEG 주소로 먼저 받고, 웹페이지가 오면 다음 주소, HEIC 파일은 heif-convert 로 JPEG (영상 오류 문구 안 씀)', async () => {
  const li = require('../server/services/linkimport');
  const { execFileSync } = require('node:child_process');
  const U = 819;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'link5@x.co', 'l', 'x', 'member')", U);
  // 주소 고르기·바꾸기
  assert.equal(li.xhsImageUrl({ url_size_large: 'https://a.xhscdn.com/x?imageView2/2/w/1080/format/heif', url_default: 'https://a.xhscdn.com/x?imageView2/2/w/1080/format/webp' }), 'https://a.xhscdn.com/x?imageView2/2/w/1080/format/webp');
  assert.deepEqual(li.xhsJpegUrls('http://sns-img.xhscdn.com/1040g?imageView2/2/w/1080/format/heif'),
    ['https://sns-img.xhscdn.com/1040g?imageView2/2/w/1080/format/jpg', 'https://sns-img.xhscdn.com/1040g?imageView2/2/w/1080/format/heif', 'http://sns-img.xhscdn.com/1040g?imageView2/2/w/1080/format/heif']);
  assert.deepEqual(li.xhsJpegUrls('https://sns-webpic-qc.xhscdn.com/2026/abc/1040g!nd_dft_wlteh_webp_3'),
    ['https://sns-webpic-qc.xhscdn.com/2026/abc/1040g!nd_dft_wlteh_jpg_3', 'https://sns-webpic-qc.xhscdn.com/2026/abc/1040g!nd_dft_wlteh_webp_3']);
  assert.equal(li.xhsJpegUrls('https://ci.xiaohongshu.com/1040gabc')[0], 'https://ci.xiaohongshu.com/1040gabc?imageView2/2/w/1440/format/jpg');
  // HEIC 파일 (만들 수 있는 환경에서만)
  let heic = null;
  try { makeImage(dir, 'x5.jpg', 'orange', '640x800'); execFileSync('heif-enc', ['-q', '50', '-o', `${dir}/x5.heic`, `${dir}/x5.jpg`], { stdio: 'ignore' }); heic = fs.readFileSync(`${dir}/x5.heic`); } catch { heic = null; }
  let hasConvert = true;
  try { execFileSync('heif-convert', ['--version'], { stdio: 'ignore' }); } catch (e) { hasConvert = e.code !== 'ENOENT'; }
  const asked = [];
  const mk = mockFetch([[/^https?:\/\/xhs\.cdn\//, (u) => {
    asked.push(u);
    if (u.includes('n1') && u.includes('format/jpg')) return bin(Buffer.from('<html><body>403 Forbidden</body></html>'), 'text/html');
    if (u.includes('n1')) return heic ? bin(heic, 'image/heic') : bin(Buffer.from('<html>no</html>'), 'text/html');
    if (u.includes('n2') && u.includes('format/jpg')) return bin(makeImage(dir, 'n2.jpg', 'green', '800x1000'), 'image/jpeg');
    if (u.includes('_jpg_3')) return bin(makeImage(dir, 'n3.jpg', 'navy', '800x1000'), 'image/jpeg');
    return bin(Buffer.from('<html>x</html>'), 'text/html');
  }]]);
  try {
    const pid = Number(db.run("INSERT INTO products (owner_id, title, options, attributes) VALUES (?, '링크', ?, ?)", U, JSON.stringify({ source_mode: 'link' }),
      JSON.stringify({ link_import: { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/bbbbbbbbbbbbbbbbbbbbbbbb', kind: 'images',
        images: ['http://xhs.cdn/n1?imageView2/2/w/1080/format/heif', 'https://xhs.cdn/n2?imageView2/2/w/1080/format/heif', 'http://xhs.cdn/n3!nd_dft_wlteh_webp_3'] } })).lastInsertRowid);
    const r = await li.importMedia(U, pid);
    assert.equal(asked[0], 'https://xhs.cdn/n1?imageView2/2/w/1080/format/jpg', 'JPEG 로 달라고 한 주소 먼저');
    assert.ok(asked.includes('https://xhs.cdn/n1?imageView2/2/w/1080/format/heif'), '웹페이지가 오면 다음 주소');
    assert.ok(!asked.some((u) => u.includes('n2') && u.includes('format/heif')), 'JPEG 를 받으면 원래 주소는 안 받음');
    assert.ok(!r.errors.some((e) => /영상 생성은 완료/.test(e)), r.errors.join(' / '));
    if (heic && hasConvert) {
      assert.equal(r.images, 3, r.errors.join(' / '));
      assert.ok(li.linkAssets(pid).every((a) => a.mime === 'image/jpeg'));
    } else {
      assert.equal(r.images, 2);
      assert.match(r.errors[0], /사진 1: (사진 형식\(HEIC\)을 Threads용 JPEG로 바꾸지 못했어요|사진 대신 웹페이지)/);
    }
  } finally { mk.restore(); }
});

test('샤오홍슈 응답 해석: 영상 노트는 h264 주소 우선·표지를 이미지로 쓰지 않음, 이미지 노트는 사진 목록', () => {
  const li = require('../server/services/linkimport');
  const imgBody = { code: 200, data: { data: [{ note_list: [{ id: '697c0eee000000000a03c308', type: 'video', title: '桌面风扇', desc: '可折叠', user: { nickname: '小红', red_id: 'r1' }, liked_count: '1.2万',
    images_list: [{ url: 'https://xhs.cdn/cover.jpg', width: 720, height: 960 }] }] }] } };
  const n = li.findXhsNote(imgBody, '697c0eee000000000a03c308');
  assert.equal(n.type, 'video');
  const vBody = { data: { note: { id: '697c0eee000000000a03c308', video_info_v2: { media: { stream: { h265: [{ master_url: 'https://xhs.cdn/v265.mp4' }], h264: [{ master_url: 'https://xhs.cdn/v.mp4', backup_urls: ['https://xhs.cdn/v2.mp4'] }] } }, capa: { duration: 12 } } } } };
  const out = li.normalizeXhs(n, vBody);
  assert.equal(out.kind, 'video');
  assert.deepEqual(out.video.urls, ['https://xhs.cdn/v.mp4', 'https://xhs.cdn/v2.mp4', 'https://xhs.cdn/v265.mp4']);
  assert.deepEqual(out.images, [], '영상 노트 표지는 이미지로 쓰지 않음');
  assert.equal(out.like_count, 12000);
  assert.equal(out.text, '桌面风扇\n可折叠');
  const pic = li.normalizeXhs({ id: 'aaaaaaaaaaaaaaaaaaaaaaaa', type: 'normal', title: '收纳', images_list: [{ url_default: 'https://xhs.cdn/a.webp' }, { info_list: [{ image_scene: 'WB_PRV', url: 'https://xhs.cdn/b-prv.webp' }, { image_scene: 'WB_DFT', url: 'https://xhs.cdn/b.webp' }] }] });
  assert.deepEqual([pic.kind, pic.images], ['images', ['https://xhs.cdn/a.webp', 'https://xhs.cdn/b.webp']]);
  // 도우인: 공유용 파일(download_addr) 먼저, 이미지 글은 사진 목록, 저장 금지 표시
  const dy = li.normalizeAweme({ aweme_id: '1234567890', desc: 'x', video: { duration: 9000, download_addr: { url_list: ['https://dy/dl.mp4'] }, play_addr: { url_list: ['https://dy/play.mp4'] } }, video_control: { allow_download: false } });
  assert.deepEqual([dy.kind, dy.video.urls, dy.video.duration, dy.allow_download], ['video', ['https://dy/dl.mp4', 'https://dy/play.mp4'], 9, false]);
  const dyImg = li.normalizeAweme({ aweme_id: '1234567891', aweme_type: 68, desc: 'y', images: [{ url_list: ['https://dy/1.webp', 'https://dy/1.jpeg'] }, { url_list: ['https://dy/2.webp'] }], video: { play_addr: { url_list: ['https://dy/music.mp4'] } } });
  assert.deepEqual([dyImg.kind, dyImg.images, dyImg.video], ['images', ['https://dy/1.jpeg', 'https://dy/2.webp'], null]);
});

test('도우인 링크로 만들기: 글 읽기 → 원본 영상·첫 장면 캡처(SNS 원본, 바로 게시) → 상품 식별(한국어) → 쿠팡 후보 일치도 순위 → 사용자 선택 → 글 작성, AI 제작·자동 만들기 없음', async () => {
  const li = require('../server/services/linkimport');
  const prep = require('../server/services/linkprep');
  const { execFileSync } = require('node:child_process');
  const U = 815;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'link@x.co', 'l', 'x', 'member')", U);
  await assert.rejects(() => li.start(U, 'https://v.douyin.com/e3x2fjE/'), (e) => e.code === 'COLLECT_NO_PROVIDER' && /TikHub/.test(e.message));
  creds.save(U, 'tikhub', { api_key: 'tk-link-0123456789' });
  creds.save(U, 'gemini', { api_key: 'g-link-key-0123456789' });
  creds.save(U, 'coupang', { access_key: 'ak-link', secret_key: 'sk-link' });
  // 첫 0.6초가 검은 화면에서 밝아지는 영상 (첫 장면 캡처는 검은 화면을 건너뜀)
  const vfile = require('node:path').join(dir, 'dy-src.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=480x640:rate=30:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-vf', 'fade=in:st=0:d=0.6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', vfile]);
  const seen = { tik: [], dl: [], gem: [] };
  const aweme = { aweme_id: '7592116912205630761', desc: '这个折叠小风扇太好用了 #好物分享', create_time: NOW - 86400,
    author: { nickname: '小美', unique_id: 'xm01' }, statistics: { digg_count: 12000, comment_count: 300, share_count: 50, collect_count: 900 },
    video: { duration: 3000, width: 480, height: 640, download_addr: { url_list: ['https://dy.cdn/dl.mp4'] }, play_addr: { url_list: ['https://dy.cdn/play.mp4'] }, cover: { url_list: ['https://dy.cdn/cover.jpg'] } } };
  const mk = mockFetch([
    [/api\.tikhub\.io\/api\/v1\/douyin\/app\/v3\/fetch_one_video_by_share_url/, (u) => { seen.tik.push(u); return json(200, { code: 200, data: { aweme_detail: aweme } }); }],
    [/^https:\/\/dy\.cdn\/dl\.mp4/, (u, o) => { seen.dl.push({ u, h: o.headers }); return bin(fs.readFileSync(vfile), 'video/mp4'); }],
    [/^https:\/\/dy\.cdn\//, (u) => { seen.dl.push({ u }); return bin(makeImage(dir, 'dy-cover.jpg', 'pink'), 'image/jpeg'); }],
    [/generateContent/, (u, o) => {
      const body = JSON.parse(o.body);
      const t = body.contents[0].parts.map((x) => x.text || '').join(' ');
      const imgs = body.contents[0].parts.filter((x) => x.inlineData || x.inline_data).length;
      seen.gem.push({ t, imgs });
      if (t.includes('실제 상품을 식별')) return geminiReply({ product_name: '접이식 무선 미니 선풍기', brand: '', model: '', spec: '', color: '화이트', shape: '접이식 선풍기', category: '미니 선풍기', search_queries: ['접이식 무선 미니 선풍기', '미니 선풍기'] });
      if (t.includes('후보마다 SNS 속 상품과 얼마나 같은지')) {
        const names = [...t.matchAll(/후보 (\d+): ([^(\n]+?)(?: \(|\n|$)/g)].map((m) => [Number(m[1]), m[2].trim()]);
        return geminiReply({ sns_text: '', queries: [], items: names.map(([n, name]) => (/접이식/.test(name)
          ? { n, level: 'similar', score: 82, model_match: 'unknown', view: 'visible', reason: '같은 접이식 탁상 선풍기지만 버튼 위치가 달라요' }
          : { n, level: 'related', score: 40, model_match: 'unknown', view: 'visible', reason: '선풍기지만 접히지 않아요' })) });
      }
      const ids = body.contents[0].parts.map((x) => x.text?.match(/\[상품 (\d+)\]/)?.[1]).filter(Boolean).map(Number);
      if (ids.length) return geminiReply({ items: ids.map((id) => ({ id, view: 'visible' })) });
      return json(500, { error: { message: 'boom' } }); // 상품 정보 수집 실패해도 진행
    }],
    [/products\/search/, () => json(200, { rCode: '0', data: { productData: [
      { productId: 901, productName: '탁상용 USB 선풍기 원형', productPrice: 12900, productImage: 'https://img/f1.jpg', productUrl: 'x' },
      { productId: 902, productName: '접이식 무선 미니 선풍기 휴대용', productPrice: 15900, productImage: 'https://img/f2.jpg', productUrl: 'y' },
    ] } })],
    [/deeplink/, () => json(200, { rCode: '0', data: [{ originalUrl: 'https://www.coupang.com/vp/products/902', shortenUrl: 'https://link.coupang.com/a/LNK1', landingUrl: 'https://link.coupang.com/re/AFFSDP?pageKey=902' }] })],
    [/^https:\/\/img\//, () => bin(makeImage(dir, 'cp-fan.jpg', 'white'), 'image/jpeg')],
  ]);
  try {
    const r = await li.start(U, '7.94 复制打开抖音，看看【小美的作品】这个折叠小风扇太好用了 https://v.douyin.com/iAbCdEf/ k@V.yt');
    assert.ok(seen.tik[0].includes('share_url=https%3A%2F%2Fv.douyin.com%2FiAbCdEf%2F'));
    const pid = r.product.id;
    assert.deepEqual([r.link_prep.status, r.link_prep.step], ['running', 'media'], '링크로 만들기는 원본 소재부터');
    assert.equal(r.autopilot, undefined, '자동 만들기 없음');
    assert.equal(r.product.options.source_mode, 'link');
    const post = db.one('SELECT platform, origin, text, like_count FROM threads_posts WHERE id = ?', r.product.source_post_id);
    assert.deepEqual([post.platform, post.origin, post.like_count], ['douyin', 'link', 12000]);
    // 같은 링크를 다시 넣으면 같은 상품을 이어서
    const again = await li.start(U, 'https://v.douyin.com/iAbCdEf/');
    assert.equal(again.product.id, pid);

    // 1) 원본 소재
    let s = await prep.advance(U, pid);
    assert.equal(s.step, 'identify');
    assert.equal(seen.dl[0].u, 'https://dy.cdn/dl.mp4', '공유용 파일 먼저');
    assert.match(seen.dl[0].h.referer, /douyin\.com/);
    const la = li.linkAssets(pid);
    const vid = la.find((a) => a.asset_type === 'video');
    const frame = la.find((a) => a.asset_type === 'image');
    assert.ok(vid && frame, '영상 + 첫 장면 캡처');
    assert.deepEqual([vid.kind, vid.source_type, vid.rights_status, vid.include_in_post], ['original_video', 'douyin', 'sns_original', 1]);
    assert.equal(assets.decorate(vid).usable, true, '권리 선택 없이 게시 가능');
    assert.match(vid.rights_note, /도우인 @小美 원본 영상 · 원문 https:\/\/www\.douyin\.com\/video\/7592116912205630761 · 워터마크·자막 손대지 않음/);
    assert.equal(frame.mime, 'image/jpeg');
    assert.equal(frame.include_in_post, 1);
    const at = Number(frame.rights_note.match(/캡처\(([\d.]+)초/)[1]);
    assert.ok(at > 0, `검은 첫 화면은 건너뜀 (${at}초)`);
    assert.ok(vid.sort_order < frame.sort_order, '영상이 맨 앞');
    assert.equal(frame.is_cover, 1);

    // 2) 상품 식별: 중국 글 안내 + 한국어 검색어 + 영상 중간 장면
    s = await prep.advance(U, pid);
    assert.equal(s.step, 'web');
    const idc = seen.gem.find((g) => g.t.includes('실제 상품을 식별'));
    assert.ok(idc.t.includes('도우인') && idc.t.includes('한국어로 쓰세요'));
    // 시험 영상(testsrc)은 장면이 거의 같아서 첫 장면 캡처와 같은 장면은 빠짐 (지시서 STEP 1: 중복 장면 제거)
    assert.ok(idc.imgs >= 1, `캡처 + 서로 다른 영상 장면만 (${idc.imgs})`);
    assert.match(idc.t, /사진 1 \(원본 영상 (첫 장면|표지)\)/, '사진마다 출처 표시');
    assert.equal(products.getOwned(pid, U).title, '접이식 무선 미니 선풍기');
    // 2-1) 웹에서 같은 상품 찾기 (결과가 없어도 다음 단계로)
    s = await prep.advance(U, pid);
    assert.equal(s.step, 'match');

    // 3) 쿠팡: 원본 장면과 쿠팡 사진을 함께 보고 일치도 순으로 정렬. 100% 같은 상품이 아니면 고르지 않고 준비 끝
    s = await prep.advance(U, pid);
    assert.deepEqual([s.status, s.step], ['done', 'done'], s.error || '');
    assert.match(s.message, /가장 비슷한 순서/);
    assert.equal(products.getOwned(pid, U).matched_candidate_id, null, '비슷한 상품은 자동으로 고르지 않음');
    const ranked = matching.listCandidates(pid);
    assert.deepEqual(ranked.map((c) => [c.coupang_product_id, c.sim_level]), [['902', 'similar'], ['901', 'related']]);
    const rk = seen.gem.find((g) => g.t.includes('후보마다 SNS 속 상품과 얼마나 같은지'));
    assert.ok(rk.imgs >= 3, '원본 장면 + 후보 사진');
    assert.ok(ranked[0].evidence.some((e) => e.field === 'AI 이미지 비교' && /비슷한 상품/.test(e.found)));
    // 사용자가 쿠팡 매칭에서 1위를 고름 → 비슷한 상품 표시 + 파트너스 링크 + 쿠팡 사진(게시에서는 뺌)
    await matching.confirmMatch(U, pid, ranked[0].id);
    await li.afterConfirm(U, pid);
    const p3 = products.decorate(products.getOwned(pid, U));
    assert.equal(p3.matched.coupang_product_id, '902');
    assert.equal(p3.attributes.link_match.kind, 'similar');
    assert.ok(p3.affiliate.shorten_url.includes('LNK1'));
    const cp = db.all("SELECT include_in_post, rights_status FROM media_assets WHERE product_id = ? AND source_type = 'coupang'", pid);
    assert.ok(cp.length && cp.every((x) => x.include_in_post === 0 && x.rights_status === 'supplier'), '쿠팡 이미지는 받아 두되 게시에서 뺌');
    // 준비는 여기까지 (이후 단계는 사용자가 직접): 다시 진행해도 아무것도 안 함, AI 제작 없음
    assert.equal((await prep.advance(U, pid)).status, 'done');
    assert.equal(db.one('SELECT COUNT(*) AS c FROM generation_jobs WHERE product_id = ?', pid).c, 0);
  } finally { mk.restore(); }

  // 5) 글 작성: 원본 영상이 붙는다는 안내·원문(참고)·비슷한 상품 주의, 이미지 콘셉트 생성 없음, 중국어 원문은 벤치마킹 글로 안 씀
  const pid = db.one("SELECT id FROM products WHERE owner_id = ? AND json_extract(options, '$.source_mode') = 'link'", U).id;
  const prompts = [];
  const mk2 = mockFetch([[/generateContent/, (u, o) => {
    const t = JSON.parse(o.body).contents[0].parts.map((x) => x.text || '').join(' ');
    prompts.push(t);
    if (t.includes('Threads 쇼핑 게시물 본문')) return geminiReply({ post_text: '책상 위에서 접었다 펴는 선풍기 봤어?\n작아서 가방에도 쏙 들어가네\n비슷한 거 찾아서 댓글에 둘게', topic: '미니 선풍기', pattern: 'discovery', comment_hook: '접어서 들고 다니는 미니 선풍기', comment_uses: ['책상에서', '캠핑 갈 때'] });
    return json(500, { error: { message: 'no' } });
  }]]);
  let draft;
  try { draft = await writer.generate(U, pid, {}); } finally { mk2.restore(); }
  const wp = prompts.find((t) => t.includes('Threads 쇼핑 게시물 본문'));
  assert.ok(wp.includes('[게시 소재 — 다른 SNS의 원본 영상·사진]') && wp.includes('다른 SNS에서 가져온 원본 영상') && !wp.includes('도우인 글의 원본'));
  assert.ok(wp.includes('这个折叠小风扇太好用了'), '원문은 참고용으로 전달');
  assert.ok(wp.includes('"비슷한 상품"이에요'), '비슷한 상품이면 같은 제품이라고 단정 금지');
  assert.ok(!wp.includes('[이번 글의 후킹 콘셉트'), '링크 모드는 AI 이미지 콘셉트 없음');
  assert.ok(!wp.includes('[참고 글 1]') || !wp.includes('这个折叠'), '중국어 원문은 벤치마킹 글이 아님');
  assert.equal(writer.references(U, pid).filter((x) => x.source).length, 0);
  assert.ok(!/비슷한 상품|👇|속 제품 정보/.test(draft.comment_text), `댓글에는 "비슷한 상품" 안내 줄을 넣지 않음 (사용자 요청): ${draft.comment_text}`);
  assert.ok(draft.comment_text.startsWith('[광고]\n접어서 들고 다니는 미니 선풍기\n\n'), draft.comment_text);
  assert.ok(!/댓글/.test(draft.post_text), `본문의 "댓글에 둘게"는 빠짐: ${draft.post_text}`);
  assert.ok(draft.comment_text.includes('https://link.coupang.com/a/LNK1'));

  // 6) 원본 영상·사진을 권리 선택 없이 그대로 예약할 수 있고(영상이 맨 앞), 원하면 쿠팡 이미지로 바꿀 수 있음
  const inc = () => db.all('SELECT id FROM media_assets WHERE product_id = ? AND include_in_post = 1 ORDER BY sort_order', pid).map((x) => x.id);
  const job = publisher.schedule(U, pid, { media_asset_ids: inc(), post_text: draft.post_text, comment_text: draft.comment_text, scheduled_at: new Date(Date.now() + 86400000).toISOString() });
  assert.equal(job.media_asset_ids.length, 2);
  assert.equal(db.one('SELECT asset_type FROM media_assets WHERE id = ?', job.media_asset_ids[0]).asset_type, 'video');
  publisher.cancel(U, job.id);
  assert.equal(li.useCoupangImages(U, pid).included >= 1, true);
  const now = db.all('SELECT source_type FROM media_assets WHERE product_id = ? AND include_in_post = 1', pid).map((x) => x.source_type);
  assert.ok(now.length && now.every((x) => x === 'coupang'), '원본은 게시에서 빼고 쿠팡 이미지만');
  creds.remove(U, 'tikhub'); creds.remove(U, 'gemini'); creds.remove(U, 'coupang');
});

test('링크 소재: 작성자가 저장을 막은 도우인 영상은 가져오지 않고, 샤오홍슈 WebP·큰 사진은 Threads 규격 JPEG로', async () => {
  const li = require('../server/services/linkimport');
  const U = 816;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'link2@x.co', 'l', 'x', 'member')", U);
  const mkProduct = (linkInfo) => {
    const pid = Number(db.run("INSERT INTO products (owner_id, title, options, attributes) VALUES (?, '링크', ?, ?)", U, JSON.stringify({ source_mode: 'link' }), JSON.stringify({ link_import: linkInfo })).lastInsertRowid);
    return pid;
  };
  let dl = 0;
  const pid1 = mkProduct({ platform: 'douyin', url: 'https://www.douyin.com/video/1', kind: 'video', allow_download: false, video: { urls: ['https://dy.cdn/x.mp4'] }, images: [] });
  const mk = mockFetch([[/^https:\/\/(dy|xhs)\.cdn\//, (u) => { dl++; return u.endsWith('.webp') ? bin(makeImage(dir, 'x.webp', 'green', '800x1000'), 'image/webp') : bin(makeImage(dir, 'big.png', 'blue', '2000x2600'), 'image/png'); }]]);
  try {
    const r1 = await li.importMedia(U, pid1);
    assert.equal(dl, 0);
    assert.equal(r1.video, null);
    assert.match(r1.notes[0], /저장을 막아 둔 영상/);
    const pid2 = mkProduct({ platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa', username: '小红', kind: 'images', images: ['https://xhs.cdn/a.webp', 'https://xhs.cdn/b.png'] });
    const r2 = await li.importMedia(U, pid2);
    assert.equal(r2.images, 2);
    const imgs = li.linkAssets(pid2);
    assert.deepEqual(imgs.map((a) => [a.mime, a.rights_status, a.include_in_post]), [['image/jpeg', 'sns_original', 1], ['image/jpeg', 'sns_original', 1]]);
    assert.ok(imgs[1].width <= 1440, `폭 1440 이하 (${imgs[1].width})`);
    assert.match(imgs[0].rights_note, /샤오홍슈 @小红 원본 사진 1/);
    assert.equal(r2.frame, null, '사진 글은 캡처 안 함');
  } finally { mk.restore(); }
});

test('링크 원본 가져오기 메모리 보호: 영상은 디스크로 바로(크기 제한), 변환은 스레드 제한, 원본 단계에서 서버가 멈췄으면 다음엔 영상 빼고·또 멈추면 중단', async () => {
  const li = require('../server/services/linkimport');
  const prep = require('../server/services/linkprep');
  const { downloadToFile } = require('../server/providers/http');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const U = 822;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'oom@x.co', 'l', 'x', 'member')", U);
  const big = Buffer.alloc(3 * 1024 * 1024, 7);
  const stream = (buf) => new Response(new ReadableStream({ start(c) { for (let i = 0; i < buf.length; i += 65536) c.enqueue(buf.subarray(i, i + 65536)); c.close(); } }), { status: 200 });
  const mk = mockFetch([
    [/^https:\/\/dl\.test\/len/, () => new Response(big, { status: 200, headers: { 'content-length': String(big.length) } })],
    [/^https:\/\/dl\.test\/stream/, () => stream(big)],
    [/^https:\/\/xhs\.cdn\/v\.mp4/, () => { throw new Error('영상은 받으면 안 됨'); }],
    [/^https:\/\/xhs\.cdn\//, () => bin(makeImage(dir, 'oom-img.jpg', 'yellow'), 'image/jpeg')],
  ]);
  try {
    // 1) 크기 제한: Content-Length 로 바로, 없으면 받는 도중에 끊고 파일은 남기지 않음
    const f = path.join(dir, 'dl-test.bin');
    await assert.rejects(() => downloadToFile('download', 'https://dl.test/len', { file: f, maxBytes: 1024 * 1024 }), (e) => e.code === 'ASSET_TOO_LARGE');
    assert.equal(fs.existsSync(f), false);
    await assert.rejects(() => downloadToFile('download', 'https://dl.test/stream', { file: f, maxBytes: 1024 * 1024 }), (e) => e.code === 'ASSET_TOO_LARGE');
    assert.equal(fs.existsSync(f), false, '받다가 끊으면 파일 삭제');
    const ok = await downloadToFile('download', 'https://dl.test/stream', { file: f, maxBytes: 8 * 1024 * 1024 });
    assert.equal(ok.bytes, big.length);
    assert.ok(fs.readFileSync(f).equals(big), '디스크에 그대로');

    // 2) Threads 규격 변환은 스레드를 묶어 두고도 정상 변환
    const src = path.join(dir, 'oom-444.mp4');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x480:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv444p', src]);
    const vdir = fs.mkdtempSync(path.join(dir, 'tv-'));
    const tv = await li.threadsVideo(src, await ffmpeg.probe(src), vdir);
    assert.match(tv.transcoded, /픽셀 yuv444p/);
    assert.equal((await ffmpeg.probe(tv.file)).pix_fmt, 'yuv420p');
    // 세로로 긴 영상(예: 세로 4K)은 폭이 아니라 긴 변을 1920으로 (폭만 맞추면 1920×3413 → 메모리 부족)
    const tall = path.join(dir, 'oom-tall.mp4');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=540x2160:rate=30:duration=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', tall]);
    const tv2 = await li.threadsVideo(tall, await ffmpeg.probe(tall), fs.mkdtempSync(path.join(dir, 'tv-')));
    assert.match(tv2.transcoded, /크기 540x2160/);
    const o2 = await ffmpeg.probe(tv2.file);
    assert.deepEqual([o2.width, o2.height], [480, 1920]);

    // 3) 원본 단계에서 서버가 멈춘 뒤(시도 기록만 남음) → 두 번째는 영상 빼고 사진만, 다음 단계로
    const mkP = (prepState) => Number(db.run("INSERT INTO products (owner_id, title, options, attributes) VALUES (?, '쓰레기통', ?, ?)", U, JSON.stringify({ source_mode: 'link' }),
      JSON.stringify({ link_import: { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/bbbbbbbbbbbbbbbbbbbbbbbb', kind: 'video', video: { urls: ['https://xhs.cdn/v.mp4'] }, images: ['https://xhs.cdn/1.jpg'] }, link_prep: prepState })).lastInsertRowid);
    const p1 = mkP({ status: 'running', step: 'media', try_step: 'media', tries: 1 });
    const s1 = await prep.advance(U, p1);
    assert.deepEqual([s1.status, s1.step], ['running', 'identify']);
    const a1 = db.J(products.getOwned(p1, U).attributes, {}).link_import;
    assert.equal(a1.imported.video, null);
    assert.equal(a1.imported.images, 1);
    assert.match(a1.import_notes.join(' '), /영상은 빼고/);
    // 사진이 없는 영상 글이면 표지라도 가져옴 (식별·비교에 쓸 사진)
    const pc = Number(db.run("INSERT INTO products (owner_id, title, options, attributes) VALUES (?, '표지', ?, ?)", U, JSON.stringify({ source_mode: 'link' }),
      JSON.stringify({ link_import: { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/cccccccccccccccccccccccc', kind: 'video', video: { urls: ['https://xhs.cdn/v.mp4'] }, images: [], cover: 'https://xhs.cdn/cover.jpg' },
        link_prep: { status: 'running', step: 'media', try_step: 'media', tries: 1 } })).lastInsertRowid);
    await prep.advance(U, pc);
    const ac = db.J(products.getOwned(pc, U).attributes, {}).link_import;
    assert.equal(ac.imported.video, null);
    assert.ok(ac.imported.frame, '표지 사진');
    assert.match(li.linkAssets(pc)[0].rights_note, /원본 영상 표지/);
    // 배포(정상 종료)로 끊긴 단계는 시도 횟수에서 빼서 다음엔 영상 포함으로 다시
    const pd = Number(db.run("INSERT INTO products (owner_id, title, options, attributes) VALUES (?, '배포', ?, ?)", U, JSON.stringify({ source_mode: 'link' }),
      JSON.stringify({ link_prep: { status: 'running', step: 'media', try_step: 'media', tries: 1 } })).lastInsertRowid);
    prep.releaseOnShutdown([pd]);
    assert.equal(prep.state(products.getOwned(pd, U)).tries, 0);
    // 4) 같은 단계가 두 번 끝나지 못했으면 다시 하지 않고 이유를 남기고 멈춤
    const p2 = mkP({ status: 'running', step: 'media', try_step: 'media', tries: 2 });
    const s2 = await prep.advance(U, p2);
    assert.equal(s2.status, 'failed');
    assert.match(s2.error, /원본 확보 단계에서 서버가 여러 번 멈춰서 중단/);
    assert.equal(db.J(products.getOwned(p2, U).attributes, {}).link_import.imported_at, undefined, '다시 가져오지 않음');
    // 5) 다시 시작하면 시도 기록은 처음부터
    const s3 = prep.start(U, p2, { force: true });
    assert.deepEqual([s3.status, s3.step, s3.tries, s3.try_step], ['running', 'media', 0, null]);
  } finally { mk.restore(); }
});

test('원본 영상 구간 자르기: 고른 구간만 새 영상(정확한 시작 장면) → 게시에 켜고 원래 영상은 게시에서 뺌 · 짧은 구간·다른 소재는 거절', async () => {
  const li = require('../server/services/linkimport');
  const path = require('node:path');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, options) VALUES (?, '구간 자르기', ?)", OWNER, JSON.stringify({ source_mode: 'link' })).lastInsertRowid);
  makeVideo(dir, 'clipsrc.mp4', { size: '360x640', seconds: 12, fps: 30 });
  const v = await assets.saveBuffer({ ownerId: OWNER, productId: pid, filePath: path.join(dir, 'clipsrc.mp4'), kind: 'original_video', sourceType: 'xiaohongshu', sourceUrl: 'https://www.xiaohongshu.com/explore/clip', rights: 'sns_original', rightsNote: '샤오홍슈 원본 영상 · 워터마크·자막 손대지 않음' });
  db.run('UPDATE media_assets SET include_in_post = 1, sort_order = -100 WHERE id = ?', v.id);
  const img = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'clipimg.jpg', 'teal'), kind: 'original_image', sourceType: 'xiaohongshu', rights: 'sns_original' });
  const r = await li.clipVideo(OWNER, pid, v.id, { start: 4.04, end: 9.04 });
  assert.deepEqual([r.start, r.end, r.from], [4, 9, v.id], '0.1초 단위');
  const c = db.one('SELECT * FROM media_assets WHERE id = ?', r.asset.id);
  assert.ok(Math.abs(c.duration - 5) < 0.2, `길이 ${c.duration}`);
  assert.deepEqual([c.include_in_post, c.asset_type, c.source_type, c.rights_status], [1, 'video', 'xiaohongshu', 'sns_original'], '게시에 켜고 원본 출처·권리 그대로');
  assert.equal(db.one('SELECT include_in_post FROM media_assets WHERE id = ?', v.id).include_in_post, 0, '원래 영상은 게시에서 뺌 (지우지 않음)');
  assert.ok(c.sort_order < v.sort_order, '원래 영상 앞에');
  assert.deepEqual(r.asset.clip_range, { start: 4, end: 9, from: v.id });
  assert.match(c.rights_note, /워터마크·자막 손대지 않음 · 구간 4\.0~9\.0초/);
  // 시작 장면이 정확한지: 잘라낸 영상 첫 장면 = 원래 영상 4초 장면 (0초 장면과는 다름)
  const frame = async (file, t, name) => { const out = path.join(dir, name); await ffmpeg.ff(['-ss', String(t), '-i', file, '-frames:v', '1', out]); return ffmpeg.dhash(out); };
  const ham = ffmpeg.hamming;
  const [c0, s4, s0] = [await frame(assets.absPath(c.storage_key), 0, 'c0.jpg'), await frame(assets.absPath(v.storage_key), 4, 's4.jpg'), await frame(assets.absPath(v.storage_key), 0, 's0.jpg')];
  assert.ok(ham(c0, s4) < ham(c0, s0), `첫 장면이 4초 장면과 더 비슷 (${ham(c0, s4)} < ${ham(c0, s0)})`);
  // 끝이 영상 길이를 넘으면 끝까지만
  const r2 = await li.clipVideo(OWNER, pid, v.id, { start: 10, end: 30 });
  assert.equal(r2.end, 12);
  // 거절: 1초 미만 · 사진 · 다른 사람 소재
  await assert.rejects(li.clipVideo(OWNER, pid, v.id, { start: 3, end: 3.5 }), (e) => e.code === 'VALIDATION' && /1초 이상/.test(e.message));
  await assert.rejects(li.clipVideo(OWNER, pid, img.id, { start: 0, end: 3 }), (e) => e.code === 'VALIDATION');
  await assert.rejects(li.clipVideo(OWNER + 99, pid, v.id, { start: 0, end: 3 }), (e) => e.code === 'NOT_FOUND');
});

// 사용자 요청 2026-12-10: 영상을 올리거나 가져오면 소리는 무조건 없앤다
test('무음 영상: 올린 영상·직접 넣은 영상·자른 영상·편집 영상은 원래 소리를 빼고 무음 소리 트랙을 넣어 저장(음소거가 아니라 영상 자체가 무음), 예전 영상은 게시 전·일괄로 바꿈, AI 원본은 그대로', async () => {
  const li = require('../server/services/linkimport');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const withSound = (name, codec = 'aac') => {
    const f = path.join(dir, name);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=360x640:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', codec, '-shortest', f]);
    return f;
  };
  // 무음 소리 트랙: 소리 트랙은 있고(음소거 표시 없음) 실제 소리는 없음
  const maxVol = (file) => { const r = require('node:child_process').spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' }); return Number(r.stderr.match(/max_volume: (-?[\d.]+)/)?.[1]); };
  const silentFile = async (key) => {
    const f = assets.absPath(key);
    const i = await ffmpeg.probe(f);
    return i.has_audio && i.silent_audio && !i.audible && maxVol(f) < -80;
  };
  const pid = Number(db.run("INSERT INTO products (owner_id, title, options, attributes) VALUES (?, '무음', ?, ?)", OWNER, JSON.stringify({ source_mode: 'link' }),
    JSON.stringify({ link_import: { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/eeeeeeeeeeeeeeeeeeeeeeee', kind: 'video', images: [] } })).lastInsertRowid);
  const src = withSound('snd.mp4');
  assert.ok((await ffmpeg.probe(src)).audible && maxVol(src) > -20, '준비: 소리 있는 영상');
  // 1) 일반 업로드(버퍼): 원래 소리 빼고 무음 소리 트랙, 화면은 다시 인코딩하지 않음
  const up = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: fs.readFileSync(src), kind: 'original_video', sourceType: 'upload', rights: 'owned' });
  const upInfo = await ffmpeg.probe(assets.absPath(up.storage_key));
  assert.deepEqual([upInfo.has_audio, upInfo.silent_audio, upInfo.audio_codec, upInfo.codec, upInfo.width, upInfo.height], [true, true, 'aac', 'h264', 360, 640], '소리 트랙은 무음 AAC, 화면 그대로');
  assert.ok(await silentFile(up.storage_key), '실제 소리 없음');
  assert.equal(db.one('SELECT audio FROM media_assets WHERE id = ?', up.id).audio, 'silent');
  assert.ok(Math.abs(up.duration - 4) < 0.2, `길이 그대로 ${up.duration}`);
  assert.ok(!ffmpeg.validateOutputSpec(upInfo, { minW: 300, minH: 600, minSeconds: 3 }).issues.includes('음성 트랙 포함'), '무음 소리 트랙은 검수에서 문제 아님');
  assert.ok(ffmpeg.validateOutputSpec(await ffmpeg.probe(src), { minW: 300, minH: 600, minSeconds: 3 }).issues.includes('음성 트랙 포함'), '진짜 소리는 문제');
  // 소리 트랙이 아예 없는 영상도 무음 소리 트랙을 넣음
  const bare = path.join(dir, 'bare.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=360x640:rate=30:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', bare]);
  const nb = await assets.saveBuffer({ ownerId: OWNER, productId: pid, filePath: bare, kind: 'final_video', sourceType: 'edit', rights: 'owned', aiGenerated: true });
  assert.ok(await silentFile(nb.storage_key), '편집한 최종 영상(소리 트랙 없음)도 무음 소리 트랙');
  // AI 공급자가 만든 원본(소리 트랙 없음)은 파일을 건드리지 않음
  const ai = await assets.saveBuffer({ ownerId: OWNER, productId: pid, filePath: bare, kind: 'ai_video', sourceType: 'ai_generation', rights: 'ai_from_verified', aiGenerated: true, allowDuplicate: true });
  assert.deepEqual([(await ffmpeg.probe(assets.absPath(ai.storage_key))).has_audio, db.one('SELECT audio FROM media_assets WHERE id = ?', ai.id).audio], [false, 'kept']);
  assert.equal(await assets.ensureSilent(ai.id), false);
  // 2) 링크 상품에 직접 넣은 영상 (AAC 아닌 소리도)
  const r = await li.addOwnFile(OWNER, pid, withSound('snd-mp3.mp4', 'libmp3lame'), { name: '소리있음.mp4' });
  const own = db.one('SELECT * FROM media_assets WHERE id = ?', r.video);
  assert.ok(await silentFile(own.storage_key), '직접 넣은 영상 무음');
  // 3) 예전에 소리 있게 저장된 영상 → 자르면 무음, 게시 전 확인에서 무음 영상으로 바꿈
  const legacy = (name, src2) => {
    const key = `products/${pid}/original-videos/${name}.mp4`;
    fs.mkdirSync(path.dirname(assets.absPath(key)), { recursive: true });
    fs.copyFileSync(src2, assets.absPath(key));
    return [key, Number(db.run(`INSERT INTO media_assets (owner_id, product_id, asset_type, kind, source_type, storage_key, mime, size_bytes, file_hash, rights_status, rights_note, duration, sort_order, include_in_post)
      VALUES (?, ?, 'video', 'original_video', 'xiaohongshu', ?, 'video/mp4', ?, ?, 'sns_original', '샤오홍슈 원본 영상', 4, 0, 1)`, OWNER, pid, key, fs.statSync(src2).size, `legacy-${name}`).lastInsertRowid)];
  };
  const [key, old] = legacy('legacy-sound', src);
  const clip = await li.clipVideo(OWNER, pid, old, { start: 1, end: 3 });
  assert.ok(await silentFile(db.one('SELECT storage_key FROM media_assets WHERE id = ?', clip.asset.id).storage_key), '자른 영상 무음');
  assert.equal(await assets.ensureSilent(old), true, '소리 있던 예전 영상 → 바꿈');
  const after = db.one('SELECT * FROM media_assets WHERE id = ?', old);
  assert.notEqual(after.storage_key, key);
  assert.ok(await silentFile(after.storage_key));
  assert.ok(!fs.existsSync(assets.absPath(key)), '소리 있던 예전 파일은 지움');
  assert.deepEqual([after.file_hash !== 'legacy-legacy-sound', after.audio], [true, 'silent']);
  assert.equal(await assets.ensureSilent(old), false, '이미 무음 영상이면 그대로');
  assert.equal(await assets.ensureMuted(up.id), false, '예전 이름도 그대로 동작');
  // 4) 일괄 변환: 지난번 방식(소리 트랙만 뺀 영상)으로 저장된 영상도 무음 소리 트랙으로, 게시 중인 영상은 건너뜀
  const [, noTrack] = legacy('legacy-notrack', bare);
  const [, inFlight] = legacy('legacy-busy', src);
  db.run("INSERT INTO publication_jobs (product_id, owner_id, post_text, scheduled_at, dedupe_key, publication_status, media_asset_ids) VALUES (?, ?, 'x', ?, 'silent-busy', 'publishing', ?)", pid, OWNER, db.now(), JSON.stringify([inFlight]));
  db.run("UPDATE media_assets SET audio = 'silent' WHERE product_id = ? AND audio IS NULL AND id NOT IN (?, ?)", pid, noTrack, inFlight); // 다른 영상은 이미 처리됨
  assert.equal(await assets.backfillSilent({ force: true }), 1);
  assert.ok(await silentFile(db.one('SELECT storage_key FROM media_assets WHERE id = ?', noTrack).storage_key), '소리 트랙 없던 예전 영상도 무음 소리 트랙');
  assert.equal(db.one('SELECT audio FROM media_assets WHERE id = ?', inFlight).audio, null, '게시 중인 영상은 건너뜀');
  assert.equal(await assets.backfillSilent({ force: true }), 0, '할 일 없음');
  db.run("UPDATE publication_jobs SET publication_status = 'published' WHERE dedupe_key = 'silent-busy'");
  // 읽을 수 없는 파일은 'failed' 로 두고 다시 시도하지 않음
  const [badKey, bad] = legacy('legacy-bad', src);
  fs.writeFileSync(assets.absPath(badKey), Buffer.from('not a video'));
  assert.equal(await assets.backfillSilent({ force: true, max: 5 }), 2);
  assert.deepEqual([db.one('SELECT audio FROM media_assets WHERE id = ?', inFlight).audio, db.one('SELECT audio FROM media_assets WHERE id = ?', bad).audio], ['silent', 'failed']);
});

test('원본 직접 넣기: 저장해 둔 영상·사진 파일을 SNS 원본으로 저장(Threads 규격·게시 켬·영상 맨 앞·사진 없으면 첫 장면 캡처를 표지로) · 채운 종류의 오류 안내 지움 · 형식·상품 확인', async () => {
  const li = require('../server/services/linkimport');
  const path = require('node:path');
  const url = 'https://www.xiaohongshu.com/explore/dddddddddddddddddddddddd';
  const pid = Number(db.run("INSERT INTO products (owner_id, title, options, attributes) VALUES (?, '직접 넣기', ?, ?)", OWNER, JSON.stringify({ source_mode: 'link' }),
    JSON.stringify({ link_import: { platform: 'xiaohongshu', url, username: '小红', kind: 'video', video: { urls: ['https://xhs.cdn/v.mp4'] }, images: [],
      import_errors: ['영상: 샤오홍슈 서버가 영상 파일 받기를 거절했어요(403)', '표지: x', '사진 1: y'] } })).lastInsertRowid);
  // 쿠팡 이미지가 게시에 켜져 있던 상태
  const cp = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'own-cp.jpg', 'gray'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  db.run('UPDATE media_assets SET include_in_post = 1, is_cover = 1 WHERE id = ?', cp.id);
  const vfile = path.join(dir, 'own-in.mp4');
  makeVideo(dir, 'own-in.mp4', { size: '360x640', seconds: 3, fps: 30 });
  const r = await li.addOwnFile(OWNER, pid, vfile, { name: '저장한영상.mp4' });
  assert.ok(r.video && r.frame, '영상 + 첫 장면 캡처');
  const v = db.one('SELECT * FROM media_assets WHERE id = ?', r.video);
  assert.deepEqual([v.asset_type, v.source_type, v.rights_status, v.include_in_post, v.source_url], ['video', 'xiaohongshu', 'sns_original', 1, url]);
  assert.match(v.rights_note, /샤오홍슈 @小红 원본 영상 \(직접 올림: 저장한영상\.mp4\) · 원문 .+ · 워터마크·자막 손대지 않음/);
  const f = db.one('SELECT * FROM media_assets WHERE id = ?', r.frame);
  assert.deepEqual([f.asset_type, f.include_in_post, f.is_cover], ['image', 1, 1], '캡처가 표지');
  assert.match(f.rights_note, /첫 장면 캡처/);
  const order = db.all('SELECT id FROM media_assets WHERE product_id = ? AND deleted_at IS NULL ORDER BY sort_order, id', pid).map((x) => x.id);
  assert.equal(order[0], r.video, '영상이 맨 앞');
  assert.equal(db.one('SELECT include_in_post FROM media_assets WHERE id = ?', cp.id).include_in_post, 0, '원본이 있으니 쿠팡 이미지는 게시에서 뺌');
  let info = db.J(products.getOwned(pid, OWNER).attributes, {}).link_import;
  assert.deepEqual(info.import_errors, ['사진 1: y'], '영상·표지 오류 안내는 지움');
  assert.equal(info.own_uploads.length, 1);
  // 사진: 표지는 그대로(이미 원본 사진이 표지), 게시에 켬
  const ifile = path.join(dir, 'own-in.png');
  require('node:child_process').execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=pink:s=900x1200', '-frames:v', '1', ifile]);
  const r2 = await li.addOwnFile(OWNER, pid, ifile, { name: 'a.png' });
  const im = db.one('SELECT * FROM media_assets WHERE id = ?', r2.image);
  assert.deepEqual([im.asset_type, im.mime, im.source_type, im.include_in_post, im.is_cover], ['image', 'image/png', 'xiaohongshu', 1, 0], 'Threads가 받는 형식(PNG)은 그대로, 표지는 그대로');
  info = db.J(products.getOwned(pid, OWNER).attributes, {}).link_import;
  assert.deepEqual(info.import_errors, [], '사진 오류 안내도 지움');
  // 거절: 사진·영상이 아닌 파일, 빈 파일, 링크 상품이 아님, 다른 사람 상품
  const txt = path.join(dir, 'own.txt');
  fs.writeFileSync(txt, 'hello world, not a media file');
  await assert.rejects(li.addOwnFile(OWNER, pid, txt, { name: 'own.txt' }), (e) => e.code === 'ASSET_UNSUPPORTED' && /own\.txt/.test(e.message));
  fs.writeFileSync(txt, '');
  await assert.rejects(li.addOwnFile(OWNER, pid, txt), (e) => e.code === 'VALIDATION');
  const plain = Number(db.run("INSERT INTO products (owner_id, title) VALUES (?, '일반')", OWNER).lastInsertRowid);
  await assert.rejects(li.addOwnFile(OWNER, plain, ifile), (e) => e.code === 'VALIDATION' && /링크/.test(e.message));
  await assert.rejects(li.addOwnFile(OWNER + 99, pid, ifile), (e) => e.code === 'NOT_FOUND');
});

test('링크 영상 받기 403: 같은 주소를 출처 표시 없이 한 번 더 · 모두 거절되면 "API 권한" 대신 파일 서버가 거절했다고 안내', async () => {
  const li = require('../server/services/linkimport');
  const mp4 = makeVideo(dir, 'v403.mp4', { size: '320x568', seconds: 2, fps: 30 });
  const mkP = (urls) => Number(db.run("INSERT INTO products (owner_id, title, options, attributes) VALUES (?, '403', ?, ?)", OWNER, JSON.stringify({ source_mode: 'link' }),
    JSON.stringify({ link_import: { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/eeeeeeeeeeeeeeeeeeeeeeee', kind: 'video', video: { urls }, images: [] } })).lastInsertRowid);
  const seen = [];
  const mk = mockFetch([
    [/^https:\/\/cdn403\.test\/ref/, (u, o) => { seen.push(o.headers?.referer || ''); return o.headers?.referer ? new Response('Forbidden', { status: 403 }) : bin(mp4, 'video/mp4'); }],
    [/^https:\/\/cdn403\.test\/all/, () => new Response('<Error>AccessDenied</Error>', { status: 403 })],
    [/tikhub/, () => json(401, { detail: 'no key' })],
  ]);
  try {
    const p1 = mkP(['https://cdn403.test/ref.mp4']);
    const r1 = await li.importMedia(OWNER, p1);
    assert.ok(r1.video, '출처 표시 없이 받음');
    assert.deepEqual(seen, ['https://www.xiaohongshu.com/', '']);
    const p2 = mkP(['https://cdn403.test/all-1.mp4', 'https://cdn403.test/all-2.mp4']);
    const r2 = await li.importMedia(OWNER, p2);
    assert.equal(r2.video, null);
    assert.equal(r2.errors[0], '영상: 샤오홍슈 서버가 영상 파일 받기를 거절했어요(403)');
    assert.equal(mk.calls.filter((c) => /all-/.test(c.url)).length, 4, '주소마다 두 번씩');
  } finally { mk.restore(); }
});

test('직접 넣은 쿠팡파트너스 링크로 매칭 완료: 링크 그대로 사용·쿠팡 검색 안 씀 · 상품 주소는 채널 아이디로 딥링크 · 다른 계정 태그 경고 · 잘못된 링크 거절', async () => {
  const linkimport = require('../server/services/linkimport');
  const KEYS = { access_key: 'ak-123456789', secret_key: 'sk-123456789' };
  const OWN = 4471; // 다른 테스트의 쿠팡 주소(파트너스 태그)와 섞이지 않게 따로
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'own@x.co', 'o', 'x', 'member')", OWN);
  creds.save(OWN, 'coupang', KEYS);
  const pid = Number(db.run("INSERT INTO products (owner_id, title, options, attributes, stage) VALUES (?, '아동용 붕붕카', ?, ?, 'match')", OWN, JSON.stringify({ source_mode: 'link' }), JSON.stringify({ product_name: '유아 붕붕카' })).lastInsertRowid);
  // 이 계정의 파트너스 태그 기준 (검색 API 가 준 주소)
  const other = Number(db.run("INSERT INTO products (owner_id, title) VALUES (?, '태그 기준')", OWN).lastInsertRowid);
  db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, url, verdict, score) VALUES (?, '1', 'x', 'https://link.coupang.com/re/AFFSDP?lptag=AF5550001&pageKey=1', 'review', 10)", other);
  assert.equal(linkimport.myLptag(OWN), 'AF5550001');
  const noSearch = [/products\/search|deeplink/, (u) => { throw new Error(`호출하면 안 됨 ${u}`); }];

  // 1) 파트너스 단축 링크: 이동 주소에서 상품 번호·태그·채널 확인, 쿠팡 페이지는 막혀도(403) 입력한 상품명으로
  const loc = 'https://www.coupang.com/vp/products/8801?itemId=11&vendorItemId=22&src=1139000&lptag=AF5550001&subid=threads&traceid=V0';
  let mk = mockFetch([
    [/link\.coupang\.com\/a\/OWN1/, () => new Response(null, { status: 302, headers: { location: loc } })],
    [/www\.coupang\.com\/vp\/products/, () => new Response('blocked', { status: 403 })],
    noSearch,
  ]);
  const r = await linkimport.useOwnLink(OWN, pid, { url: '여기 링크 https://link.coupang.com/a/OWN1 입니다', name: '딩동카 붕붕카 유아 승용완구', kind: 'similar' });
  mk.restore();
  assert.ok(!mk.calls.some((c) => /products\/search|deeplink/.test(c.url)), '쿠팡 검색·딥링크를 쓰지 않음');
  assert.equal(r.product.affiliate.via, 'user_link');
  assert.equal(r.product.affiliate.shorten_url, 'https://link.coupang.com/a/OWN1', '넣은 링크를 그대로');
  assert.equal(r.product.affiliate.coupang_product_id, '8801');
  assert.equal(r.product.affiliate.sub_id, 'threads');
  assert.equal(r.product.stage, 'assets', '매칭 단계 완료');
  assert.equal(r.product.match_status, 'matched_manual');
  assert.equal(r.candidate.name, '딩동카 붕붕카 유아 승용완구');
  assert.equal(r.name_from, 'typed');
  assert.equal(r.candidate.item_id, '11');
  assert.deepEqual(r.warnings, []);
  let lm = db.J(products.getOwned(pid, OWN).attributes, {}).link_match;
  assert.deepEqual([lm.by, lm.kind], ['user_link', 'similar'], '댓글에 "비슷한 상품"으로 밝힘');

  // 2) 쿠팡 상품 주소 + 채널 아이디: 딥링크로 바꿈, 이미 찾은 후보의 쿠팡 상품명을 씀, 다른 상품으로 바꾸면 앞의 선택은 풀림
  creds.save(OWN, 'coupang', { ...KEYS, channel_id: 'threads01' });
  db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, verdict, score) VALUES (?, '9902', '쿠팡 진짜 상품명', 'review', 50)", pid);
  let sent = null;
  mk = mockFetch([[/deeplink/, (u, o) => { sent = JSON.parse(o.body); return json(200, { rCode: '0', data: [{ originalUrl: 'https://www.coupang.com/vp/products/9902', shortenUrl: 'https://link.coupang.com/a/DL9902', landingUrl: 'https://link.coupang.com/re/AFFSDP?lptag=AF5550001&pageKey=9902' }] }); }]]);
  const r2 = await linkimport.useOwnLink(OWN, pid, { url: 'https://www.coupang.com/vp/products/9902?itemId=5&vendorItemId=6', kind: 'same' });
  mk.restore();
  assert.equal(sent.subId, 'threads01');
  assert.deepEqual([r2.product.affiliate.via, r2.product.affiliate.sub_id, r2.product.affiliate.shorten_url], ['deeplink', 'threads01', 'https://link.coupang.com/a/DL9902']);
  assert.deepEqual([r2.candidate.name, r2.name_from, r2.product.match_status], ['쿠팡 진짜 상품명', 'candidate', 'matched']);
  lm = db.J(products.getOwned(pid, OWN).attributes, {}).link_match;
  assert.equal(lm.kind, 'same');

  // 3) 다른 파트너스 계정 태그면 경고 (진행은 함), 저장된 쿠팡 검색 결과에서 이름·사진
  const pid3 = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '캐시 상품', 'match')", OWN).lastInsertRowid);
  db.run("INSERT OR REPLACE INTO coupang_search_cache (keyword, result, created_at) VALUES ('예전 검색', ?, ?)", JSON.stringify([{ coupang_product_id: '7707', name: '캐시에 있던 상품', price: 12900, image: 'https://thumbnail.coupangcdn.com/7707.jpg', url: 'https://link.coupang.com/re/AFFSDP?lptag=AF5550001&pageKey=7707', is_rocket: 1 }]), '2026-01-01T00:00:00.000Z');
  mk = mockFetch([
    [/link\.coupang\.com\/a\/OTHER/, () => new Response(null, { status: 302, headers: { location: 'https://link.coupang.com/re/AFFSDP?lptag=AF9990009&pageKey=7707&itemId=3' } })],
    [/thumbnail\.coupangcdn\.com/, () => new Response('', { status: 404 })],
    noSearch,
  ]);
  const r3 = await linkimport.useOwnLink(OWN, pid3, { url: 'https://link.coupang.com/a/OTHER' });
  mk.restore();
  assert.match(r3.warnings[0], /AF9990009/);
  assert.deepEqual([r3.candidate.name, r3.candidate.price, r3.name_from], ['캐시에 있던 상품', 12900, 'search_cache']);
  assert.equal(r3.product.affiliate.shorten_url, 'https://link.coupang.com/a/OTHER');

  // 4) 거절: 쿠팡이 아닌 주소 · 상품 번호 없는 주소 · 파트너스 태그 없는 링크 · 다른 회원 상품
  await assert.rejects(linkimport.useOwnLink(OWN, pid3, { url: 'https://example.com/a/1' }), (e) => e.code === 'VALIDATION');
  await assert.rejects(linkimport.useOwnLink(OWN, pid3, { url: 'https://www.coupang.com/np/search?q=붕붕카' }), (e) => e.code === 'VALIDATION' && e.message.includes('상품 번호'));
  mk = mockFetch([[/link\.coupang\.com\/a\/NOTAG/, () => new Response(null, { status: 302, headers: { location: 'https://www.coupang.com/vp/products/8801' } })]]);
  await assert.rejects(linkimport.useOwnLink(OWN, pid3, { url: 'https://link.coupang.com/a/NOTAG' }), (e) => e.code === 'VALIDATION' && e.message.includes('파트너스 태그'));
  mk.restore();
  await assert.rejects(linkimport.useOwnLink(OWN + 999, pid3, { url: 'https://link.coupang.com/a/OWN1' }), (e) => e.code === 'NOT_FOUND');
  creds.save(OWN, 'coupang', KEYS);
});

test('미디어 추가 → 미디어 불러오기: 쿠팡 상품을 고른 상품에 링크 원본만 붙임(쿠팡 매칭·식별 다시 안 함) · 쿠팡·AI 이미지는 게시에서 뺌 · 링크 없이 파일 첨부도', async () => {
  const li = require('../server/services/linkimport');
  const writer = require('../server/services/writer');
  const path = require('node:path');
  const U = 823;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'attach@x.co', 'a', 'x', 'member')", U);
  creds.save(U, 'tikhub', { api_key: 'tk-attach-0123456789' });
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, options) VALUES (?, '발굴 상품', 'produce', ?)", U, JSON.stringify({ ai_image: true })).lastInsertRowid);
  const cp = await assets.saveBuffer({ ownerId: U, productId: pid, buffer: makeImage(dir, 'at-cp.jpg', 'gray'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  const ai = await assets.saveBuffer({ ownerId: U, productId: pid, buffer: makeImage(dir, 'at-ai.jpg', 'teal'), kind: 'ai_image', sourceType: 'ai', rights: 'owned', aiGenerated: true });
  const inc = (id) => db.one('SELECT include_in_post FROM media_assets WHERE id = ?', id).include_in_post;
  assert.deepEqual([inc(cp.id), inc(ai.id)], [1, 1]);
  // AI 제작 모드에서는 파일 첨부 불가 → "미디어 불러오기"를 고르면 링크 없이도 첨부 가능
  const ifile = path.join(dir, 'at-own.jpg');
  makeImage(dir, 'at-own.jpg', 'pink', '900x1200');
  await assert.rejects(li.addOwnFile(U, pid, ifile), (e) => e.code === 'VALIDATION' && /미디어 불러오기/.test(e.message));
  products.patch(U, pid, { options: { media_mode: 'import' } });
  assert.equal(writer.usesSourceMedia(products.getOwned(pid, U)), false, '원본을 넣기 전에는 AI 글 흐름');
  const r1 = await li.addOwnFile(U, pid, ifile, { name: '저장.jpg' });
  const own = db.one('SELECT * FROM media_assets WHERE id = ?', r1.image);
  assert.deepEqual([own.source_type, own.rights_status, own.include_in_post], ['xiaohongshu', 'sns_original', 1]);
  assert.doesNotMatch(own.rights_note, /원문 /, '링크가 없으면 원문 주소를 적지 않음');
  assert.deepEqual([inc(cp.id), inc(ai.id)], [0, 0], '원본을 넣으면 쿠팡·AI 이미지는 게시에서 뺌 (지우지 않음)');
  assert.equal(writer.usesSourceMedia(products.getOwned(pid, U)), true, '원본으로 게시하면 원본 영상·사진에 맞춰 글을 씀');
  // 링크로 불러오기 (도우인 공유 링크 · 영상 글)
  await assert.rejects(li.attachLink(U, pid, '그냥 상품 이름'), (e) => e.code === 'VALIDATION');
  const vfile = makeVideo(dir, 'at-src.mp4', { size: '480x640', seconds: 3, fps: 30 });
  const aweme = { aweme_id: '7592116912205630999', desc: '这个手持缝纫机太方便了', create_time: NOW - 86400, author: { nickname: '小缝', unique_id: 'xf01' },
    statistics: { digg_count: 5000, comment_count: 100, share_count: 10, collect_count: 300 },
    video: { duration: 3000, width: 480, height: 640, download_addr: { url_list: ['https://dy.cdn/at.mp4'] }, play_addr: { url_list: ['https://dy.cdn/at.mp4'] }, cover: { url_list: ['https://dy.cdn/at-cover.jpg'] } } };
  const mk = mockFetch([
    [/fetch_one_video_by_share_url/, () => json(200, { code: 200, data: { aweme_detail: aweme } })],
    [/^https:\/\/dy\.cdn\/at\.mp4/, () => bin(Buffer.isBuffer(vfile) ? vfile : fs.readFileSync(vfile), 'video/mp4')],
    [/^https:\/\/dy\.cdn\//, () => bin(makeImage(dir, 'at-cover.jpg', 'pink'), 'image/jpeg')],
  ]);
  let r;
  try { r = await li.attachLink(U, pid, '7.66 复制打开抖音 https://v.douyin.com/aTtAcH1/ 看看'); } finally { mk.restore(); }
  assert.ok(r.video, JSON.stringify(r.errors));
  const p = products.getOwned(pid, U);
  const o = db.J(p.options, {});
  const at = db.J(p.attributes, {});
  assert.equal(o.media_mode, 'import');
  assert.equal(o.source_mode, undefined, '링크 상품으로 바꾸지 않음');
  assert.equal(at.link_prep, undefined, '상품 식별·쿠팡 비교를 다시 시작하지 않음');
  assert.equal(at.link_import.platform, 'douyin');
  assert.match(at.link_import.text, /手持缝纫机/);
  const v = db.one('SELECT * FROM media_assets WHERE id = ?', r.video);
  assert.deepEqual([v.asset_type, v.source_type, v.include_in_post], ['video', 'douyin', 1]);
  assert.equal(inc(cp.id), 0);
  // 글 작성: 원본 영상이 붙는다는 것과 불러온 글 내용(참고용)
  const lp = writer.linkPrompt(p).join('\n');
  assert.match(lp, /다른 SNS에서 가져온 원본 영상/);
  assert.ok(!/도우인|샤오홍슈/.test(lp), '원본 소재 안내에도 해외 플랫폼 이름을 쓰지 않음');
  assert.match(lp, /手持缝纫机/);
});

test('원본 영상: 넣을 때마다 첫 장면 캡처 · 원하는 장면 직접 캡처 · 영상 지우면 그 캡처도 함께 지우고 표지는 남은 사진으로', async () => {
  const li = require('../server/services/linkimport');
  const path = require('node:path');
  const U = 824;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'cap@x.co', 'c', 'x', 'member')", U);
  const pid = Number(db.run("INSERT INTO products (owner_id, title, options, attributes) VALUES (?, '캡처', ?, ?)", U, JSON.stringify({ source_mode: 'link' }),
    JSON.stringify({ link_import: { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/eeeeeeeeeeeeeeeeeeeeeeee', kind: 'video', images: [] } })).lastInsertRowid);
  const v1f = path.join(dir, 'cap-v1.mp4');
  const v2f = path.join(dir, 'cap-v2.mp4');
  require('node:child_process').execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=360x640:rate=30:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', v1f]);
  require('node:child_process').execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=30:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', v2f]);
  const r1 = await li.addOwnFile(U, pid, v1f, { name: 'v1.mp4' });
  const r2 = await li.addOwnFile(U, pid, v2f, { name: 'v2.mp4' });
  assert.ok(r1.frame && r2.frame, '두 번째 영상도 첫 장면 캡처를 만듦');
  const deco = (id) => assets.decorate(db.one('SELECT * FROM media_assets WHERE id = ?', id));
  assert.deepEqual([deco(r1.frame).frame_of.video, deco(r2.frame).frame_of.video, deco(r2.frame).frame_of.auto], [r1.video, r2.video, true]);
  const order = db.all('SELECT id FROM media_assets WHERE product_id = ? AND deleted_at IS NULL ORDER BY sort_order, id', pid).map((x) => x.id);
  assert.deepEqual(order.slice(0, 2), [r2.video, r2.frame], '새 영상과 그 캡처가 맨 앞');
  // 원하는 장면 직접 캡처 (영상 길이를 넘으면 끝 장면으로)
  const c = await li.captureFrame(U, pid, r2.video, 2.34);
  assert.deepEqual([c.at, c.asset.frame_of.at, c.asset.frame_of.video, c.asset.frame_of.auto, c.asset.include_in_post, c.asset.source_type, c.asset.rights_status], [2.3, 2.3, r2.video, false, 1, 'xiaohongshu', 'sns_original']);
  assert.match(c.asset.rights_note, /원본 영상 장면 캡처\(2\.3초, 영상 #\d+\) · 원문 https:\/\/www\.xiaohongshu\.com/);
  assert.ok((await li.captureFrame(U, pid, r2.video, 99)).at < 4);
  await assert.rejects(li.captureFrame(U, pid, r2.frame, 1), (e) => e.code === 'VALIDATION');
  await assert.rejects(li.captureFrame(U, pid, r2.video, -1), (e) => e.code === 'VALIDATION');
  await assert.rejects(li.captureFrame(U + 99, pid, r2.video, 1), (e) => e.code === 'NOT_FOUND');
  // 첫 영상을 캡처째 지우기: 표지였던 첫 캡처가 지워지면 남은 원본 사진이 표지
  assert.equal(db.one('SELECT is_cover FROM media_assets WHERE id = ?', r1.frame).is_cover, 1);
  const gone = assets.remove(U, r1.video, { withFrames: true });
  assert.deepEqual(gone.sort(), [r1.video, r1.frame].sort());
  const left = db.all('SELECT id, is_cover FROM media_assets WHERE product_id = ? AND deleted_at IS NULL', pid);
  assert.ok(!left.some((x) => x.id === r1.video || x.id === r1.frame));
  assert.equal(left.filter((x) => x.is_cover).length, 1, '남은 사진 중 하나가 표지');
  // 사진만 지우기
  assert.deepEqual(assets.remove(U, c.asset.id), [c.asset.id]);
  await assert.rejects(async () => assets.remove(U + 99, r2.video), (e) => e.code === 'NOT_FOUND');
});

test('쿠팡 베스트 리뷰: 캡처·붙여넣기 → 리뷰만 저장(중복·짧은 것 빼고) · 충분하면 본문의 기초(리뷰 문장 베끼기·써 본 척은 탈락) · 부족하면 지금 방식 · 다른 상품 리뷰는 안 씀', async () => {
  const reviews = require('../server/services/reviews');
  const U = 826;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'rv@x.co', 'r', 'x', 'member')", U);
  creds.save(U, 'gemini', { api_key: 'AIza-test-key-0123456789' });
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate) VALUES (?, '자석 기차 레일', 'write', ?)", U, JSON.stringify({ shorten_url: 'https://link.coupang.com/a/RV1', coupang_product_id: '8800' })).lastInsertRowid);
  const R1 = '자석이라 블록끼리 딱딱 붙어서 생각보다 조립이 훨씬 쉬웠고 아이가 혼자서도 레일을 이어 붙이며 한참 놀았어요';
  const R2 = '66피스라 양이 넉넉하고 색감이 선명해서 거실에 펼쳐 두면 아이가 TV 대신 이걸 먼저 찾아요';
  const R3 = '별도 공구 없이 자석으로 연결되니 아이랑 같이 조립하기 딱 좋은 난이도였어요';
  const GOOD = '레일 장난감은 조립 걱정부터 드는 집 있지\n\n후기 보니까 자석이라 그냥 붙이면 끝\n공구 없이 아이 혼자서도 이어 붙이더라\n거실에 깔아 두면 TV는 잊을 듯';
  const gem = []; let extract = null;
  const mk = mockFetch([[/generateContent/, (u, o) => {
    const parts = JSON.parse(o.body).contents[0].parts;
    const t = parts.map((x) => x.text || '').join(' ');
    gem.push({ t, imgs: parts.filter((x) => x.inlineData).length });
    if (t.includes('구매자가 쓴 리뷰만')) return geminiReply(extract);
    if (t.includes('Threads 쇼핑 게시물 본문')) {
      return geminiReply({ benchmark: { hook: 'h', structure: 's', tone: 't', ending: 'e' }, analysis: { problem: '조립 걱정', target: '아이 있는 집', moment: '주말', selling: '자석 연결', emotion: '안도' }, strategy: '리뷰 공통점', topic: '자석 기차',
        candidates: [{ angle: '베낌', text: `레일 조립 걱정했지\n\n${R1.slice(0, 26)}\n아이도 한참 놀 듯` }, { angle: '써본척', text: '아이 장난감 샀는데\n\n자석이라 조립이 금방 끝남\n거실이 기차역 됨' }, { angle: '리뷰', text: GOOD }],
        comment_hooks: [{ angle: '장점', text: '공구 없이 붙이는 자석 기차 레일' }] });
    }
    if (t.includes('[본문 후보]')) {
      const block = t.split('[본문 후보]')[1].split('[첫 댓글 첫 줄 후보]');
      return geminiReply({ posts: [...block[0].matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), hook: 28, natural: 23, relevance: 14, click: 14, fresh: 9, trend: 4, fail: '', note: '' })),
        comments: [...(block[1] || '').matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), score: 90, fail: '' })) });
    }
    return json(500, { error: { message: 'no' } });
  }]]);
  try {
    // 1) 캡처: 리뷰 본문만, 같은 리뷰·너무 짧은 리뷰는 빼고, 전체 리뷰 수·최고 비율 저장, 비용 기록
    extract = { is_review_page: true, product_name: '선스마일 레일큐브 자석기차', review_count: 101, top_rating_pct: 96,
      reviews: [{ rating: 5, headline: '기차놀이의 끝판왕 장난감!', text: R1, option: '디럭스 66pcs' }, { rating: 5, headline: '', text: `${R1} `, option: '' }, { rating: 5, headline: '', text: '좋아요', option: '' }] };
    const v1 = await reviews.addScreen(U, pid, Buffer.from('png'), 'image/png');
    assert.deepEqual([v1.added, v1.reviews.items.length, v1.enough, v1.reviews.review_count, v1.reviews.top_rating_pct], [1, 1, false, 101, 96]);
    assert.equal(gem.at(-1).imgs, 1, '캡처 사진을 Gemini 에 보냄');
    assert.ok(gem.at(-1).t.includes('리뷰어 이름·닉네임'), '이름·날짜는 빼라고 지시');
    assert.ok(db.one("SELECT 1 FROM budget_ledger WHERE product_id = ? AND note LIKE '쿠팡 베스트 리뷰 읽기(캡처)%'", pid), '비용 기록');
    assert.equal(v1.coupang_url, 'https://www.coupang.com/vp/products/8800');
    await assert.rejects(() => reviews.addScreen(U, pid, Buffer.from('x'), 'application/pdf'), (e) => e.code === 'VALIDATION');
    extract = { is_review_page: false, product_name: '', review_count: 0, top_rating_pct: 0, reviews: [] };
    await assert.rejects(() => reviews.addScreen(U, pid, Buffer.from('png'), 'image/jpeg'), /리뷰 화면이 아닌/);

    // 2) "쿠팡 베스트 리뷰로 쓰기"를 안 켜면 리뷰를 쓰지 않음 / 켰는데 리뷰 1개(부족) → 지금 방식으로 쓰고 이유를 알려줌
    let d = await writer.generate(U, pid, {});
    assert.deepEqual([d.basis, d.basis_note, reviews.optedIn(products.getOwned(pid, U))], ['default', null, false]);
    d = await writer.generate(U, pid, { use_reviews: true });
    assert.equal(reviews.optedIn(products.getOwned(pid, U)), true, '체크 상태를 상품에 기억');
    let wp = gem.filter((g) => g.t.includes('Threads 쇼핑 게시물 본문')).at(-1).t;
    assert.ok(!wp.includes('[쿠팡 베스트 리뷰'), '부족하면 리뷰 블록 없음');
    assert.equal(d.basis, 'default'); assert.match(d.basis_note, /리뷰가 1개라 부족해서/);

    // 3) 붙여넣기로 2개 더 → 충분 → 리뷰를 기초로: 리뷰 블록·숫자 근거, 리뷰 문장 베끼기·써 본 척은 탈락
    extract = { is_review_page: true, product_name: '', review_count: 0, top_rating_pct: 0, reviews: [{ rating: 5, headline: '', text: R2, option: '' }, { rating: 4, headline: '', text: R3, option: '' }] };
    const v2 = await reviews.addText(U, pid, `파버카스텔\n2026.03.06\n${R2}\n도움이 돼요 3\n${R3}`);
    assert.ok(gem.at(-1).t.includes('도움이 돼요 3'), '붙여 넣은 글을 그대로 보내 리뷰만 고르게');
    assert.deepEqual([v2.added, v2.reviews.items.length, v2.enough, v2.reviews.review_count], [2, 3, true, 101], '앞 캡처의 리뷰 수는 유지');
    d = await writer.generate(U, pid, {});
    wp = gem.filter((g) => g.t.includes('Threads 쇼핑 게시물 본문')).at(-1).t;
    assert.ok(wp.includes('[쿠팡 베스트 리뷰 — 이번 본문의 기초') && wp.includes(R2) && wp.includes('★4'), '리뷰 본문을 기초로 전달');
    assert.ok(wp.includes('쿠팡 리뷰 101개 · 별점 "최고" 96%'), '숫자는 확인된 그대로');
    assert.ok(wp.indexOf('[쿠팡 베스트 리뷰') < wp.indexOf('[쓰는 순서]'), '리뷰가 쓰는 순서보다 먼저');
    assert.ok(gem.find((g) => g.t.includes('[본문 후보]') && g.t.includes('[쿠팡 베스트 리뷰 요지')), '심사도 리뷰 기준으로');
    const byAngle = Object.fromEntries(d.candidates.map((c) => [c.angle, c]));
    assert.equal(byAngle['베낌'], undefined, '리뷰 문장을 그대로 옮긴 후보는 후보 목록에 없음(탈락)');
    assert.equal(byAngle['써본척'], undefined, '써 본 척한 후보는 후보 목록에 없음(탈락)');
    assert.equal(d.candidates.every((c) => c.ok), true, '보여 주는 후보는 모두 기준 통과');
    assert.ok(d.post_text.startsWith(GOOD), d.post_text);
    assert.deepEqual([d.basis, d.reviews_used], ['reviews', 3]);
    assert.match(d.basis_note, /베스트 리뷰 3개를 기초로/);
    assert.equal(reviews.usedFor(products.getOwned(pid, U)), true, '리뷰로 쓴 글이면 검사에서 "후기 보니까 ~래" 허용');
    // 체크를 끄면 리뷰가 충분해도 지금 방식
    d = await writer.generate(U, pid, { use_reviews: false });
    wp = gem.filter((g) => g.t.includes('Threads 쇼핑 게시물 본문')).at(-1).t;
    assert.ok(!wp.includes('[쿠팡 베스트 리뷰'), '끄면 리뷰 블록 없음');
    assert.deepEqual([d.basis, d.basis_note, reviews.optedIn(products.getOwned(pid, U)), reviews.usedFor(products.getOwned(pid, U))], ['default', null, false, false]);

    // 4) 리뷰 빼기 → 글자 수가 모자라면 다시 지금 방식 / 다른 쿠팡 상품으로 다시 매칭하면 예전 리뷰는 안 씀
    const v3 = reviews.removeOne(U, pid, 0);
    assert.deepEqual([v3.reviews.items.length, v3.enough], [2, false], `${v3.chars}자 < ${reviews.MIN_CHARS}자`);
    db.run("UPDATE products SET affiliate = json_set(affiliate, '$.coupang_product_id', '9900') WHERE id = ?", pid);
    const p2 = products.getOwned(pid, U);
    assert.equal(reviews.view(p2).stale, true); assert.equal(reviews.forWriting(p2), null);
    assert.equal(reviews.clear(U, pid).reviews, null);
  } finally { mk.restore(); creds.remove(U, 'gemini'); }
});

// 사용자 요청 2026-12-10: 예약 관리에서 예약한 글의 미디어·본문·댓글·쿠팡 링크를 바로 고치기
test('예약 고치기: 미디어·본문·댓글·쿠팡 링크 (같은 검사·컨테이너 새로·게시 후엔 댓글·링크만)', async () => {
  const publisher = require('../server/services/publisher');
  const pid = Number(db.run("INSERT INTO products (owner_id, title, affiliate, draft) VALUES (?, '예약 고치기', ?, ?)", OWNER,
    JSON.stringify({ shorten_url: 'https://link.coupang.com/a/E1', coupang_product_id: '5001' }), JSON.stringify({ actually_used: false })).lastInsertRowid);
  const img = async (name, color, rights = 'owned') => assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, name, color), kind: 'original_image', sourceType: 'upload', rights });
  const i1 = await img('ed1.jpg', 'red');
  const i2 = await img('ed2.jpg', 'blue');
  const bad = await img('ed3.jpg', 'green', 'unverified');
  const disc = settings.getSection('publishing').disclosure_text;
  const comment = `[광고]\n이거 찾던 집이면 여기\n\nhttps://link.coupang.com/a/E1\n\n${disc}`;
  const pub = publisher.schedule(OWNER, pid, { media_asset_ids: [i1.id], post_text: '현관이 늘 복잡한 집\n\n벽에 붙이면 바닥이 비어요', comment_text: comment, scheduled_at: new Date(Date.now() + 86400000).toISOString() });
  assert.equal(db.one('SELECT actually_used FROM publication_jobs WHERE id = ?', pub.id).actually_used, 0, '예약할 때 실사용 여부를 남김');

  // 고치기 화면 정보: 게시할 수 있는 미디어만, 지금 링크
  const info = publisher.editInfo(OWNER, pub.id);
  assert.deepEqual(info.parts, ['media', 'post', 'comment', 'link', 'time', 'account', 'bgm']);
  assert.deepEqual(info.media.map((a) => a.id).sort(), [i1.id, i2.id].sort(), '권리 확인 안 된 사진은 고를 수 없음');
  assert.equal(info.link, 'https://link.coupang.com/a/E1');

  // 미디어: 고른 순서대로 · 만들어 둔 컨테이너는 버림
  db.run('UPDATE publication_jobs SET platform_container_ids = ? WHERE id = ?', JSON.stringify({ items: { [i1.id]: 'old-container' } }), pub.id);
  let r = await publisher.edit(OWNER, pub.id, { media_asset_ids: [i2.id, i1.id] });
  assert.deepEqual(r.publication.media_asset_ids, [i2.id, i1.id]);
  assert.deepEqual(r.publication.platform_container_ids, {}, '컨테이너 새로');
  assert.notEqual(r.publication.dedupe_key, pub.dedupe_key);
  await assert.rejects(publisher.edit(OWNER, pub.id, { media_asset_ids: [bad.id] }), (e) => e.code === 'RIGHTS_UNVERIFIED');

  // 본문: 같은 검사 (써 보지 않았는데 쓴 기간 → 막음)
  r = await publisher.edit(OWNER, pub.id, { post_text: '현관 바닥이 늘 신발 차지인 집\r\n\r\n벽에 붙이면 바닥이 비어요  ' });
  assert.equal(r.publication.post_text, '현관 바닥이 늘 신발 차지인 집\n\n벽에 붙이면 바닥이 비어요');
  await assert.rejects(publisher.edit(OWNER, pub.id, { post_text: '벌써 3주째인데 안 질려요\n\n현관이 넓어졌어요' }), (e) => e.code === 'FAKE_REVIEW_RISK');
  await assert.rejects(publisher.edit(OWNER, pub.id, { post_text: '   ' }), (e) => e.code === 'VALIDATION');
  // 실제로 써 봤다고 체크하면 경험 표현도 저장 (예약에 남김) → 다시 끄면 그 본문은 막힘
  assert.equal(publisher.editInfo(OWNER, pub.id).actually_used, false);
  r = await publisher.edit(OWNER, pub.id, { post_text: '벌써 3주째인데 안 질려요\n\n현관이 넓어졌어요', actually_used: true });
  assert.equal(db.one('SELECT actually_used FROM publication_jobs WHERE id = ?', pub.id).actually_used, 1);
  await assert.rejects(publisher.edit(OWNER, pub.id, { actually_used: false }), (e) => e.code === 'FAKE_REVIEW_RISK');
  r = await publisher.edit(OWNER, pub.id, { post_text: '현관 바닥이 늘 신발 차지인 집\n\n벽에 붙이면 바닥이 비어요', actually_used: false });
  assert.equal(publisher.editInfo(OWNER, pub.id).actually_used, false);

  // 댓글: 링크·광고 문구를 지우면 막음
  r = await publisher.edit(OWNER, pub.id, { comment_text: comment.replace('이거 찾던 집이면 여기', '현관 좁은 집이면 여기') });
  assert.ok(r.publication.comment_text.includes('현관 좁은 집이면 여기'));
  await assert.rejects(publisher.edit(OWNER, pub.id, { comment_text: `[광고]\n여기\n\n${disc}` }), (e) => e.code === 'POST_TEXT_INVALID' && /링크/.test(e.message));
  await assert.rejects(publisher.edit(OWNER, pub.id, { comment_text: '[광고]\nhttps://link.coupang.com/a/E1' }), (e) => e.code === 'DISCLOSURE_MISSING');

  // 쿠팡 링크: 파트너스 링크만, 본문·댓글 속 링크를 모두 바꿈 · 다른 상품이면 안내
  const mk = mockFetch([
    [/link\.coupang\.com\/a\/E2/, () => new Response(null, { status: 302, headers: { location: 'https://www.coupang.com/vp/products/5002?itemId=1&lptag=AF5559999&subid=Threadss' } })],
    [/link\.coupang\.com\/a\/NOTAG/, () => new Response(null, { status: 302, headers: { location: 'https://www.coupang.com/vp/products/5001' } })],
  ]);
  try {
    r = await publisher.edit(OWNER, pub.id, { link_url: ' https://link.coupang.com/a/E2 ' });
    assert.ok(r.publication.comment_text.includes('https://link.coupang.com/a/E2') && !r.publication.comment_text.includes('/a/E1'), r.publication.comment_text);
    assert.ok(r.warnings.some((w) => w.includes('다른 상품(5002)')), JSON.stringify(r.warnings));
    assert.equal(publisher.editInfo(OWNER, pub.id).link, 'https://link.coupang.com/a/E2');
    await assert.rejects(publisher.edit(OWNER, pub.id, { link_url: 'https://www.coupang.com/vp/products/5001' }), (e) => e.code === 'VALIDATION' && /파트너스/.test(e.message));
    await assert.rejects(publisher.edit(OWNER, pub.id, { link_url: 'https://link.coupang.com/a/NOTAG' }), (e) => e.code === 'VALIDATION' && /태그/.test(e.message));
    await assert.rejects(publisher.edit(OWNER, pub.id, { link_url: 'https://example.com/a/1' }), (e) => e.code === 'VALIDATION');
  } finally { mk.restore(); }

  // 게시 처리 중이면 막음
  db.run('UPDATE publication_jobs SET lock_until = ? WHERE id = ?', new Date(Date.now() + 60000).toISOString(), pub.id);
  await assert.rejects(publisher.edit(OWNER, pub.id, { post_text: '다른 본문이에요\n\n바닥이 비어요' }), (e) => e.code === 'CONFLICT' && /처리하는 중/.test(e.message));
  db.run('UPDATE publication_jobs SET lock_until = NULL WHERE id = ?', pub.id);
  await assert.rejects(publisher.edit(OWNER, pub.id, {}), (e) => e.code === 'VALIDATION');
  await assert.rejects(publisher.edit(OWNER + 99, pub.id, { post_text: 'x' }), (e) => e.code === 'NOT_FOUND');

  // 본문은 올라갔는데 댓글 실패: 댓글·링크만, 댓글 컨테이너만 버림(본문 사진은 그대로)
  db.run("UPDATE publication_jobs SET publication_status = 'comment_failed', platform_post_id = 'P1', platform_container_ids = ? WHERE id = ?", JSON.stringify({ items: { a: 1 }, comment: 'c-old', comment_tries: 3, comment_image: i2.id }), pub.id);
  assert.deepEqual(publisher.editInfo(OWNER, pub.id).parts, ['comment', 'link']);
  await assert.rejects(publisher.edit(OWNER, pub.id, { post_text: '고친 본문\n\n바닥이 비어요' }), (e) => e.code === 'CONFLICT' && /댓글·쿠팡 링크만/.test(e.message));
  db.run('UPDATE media_assets SET deleted_at = ? WHERE id = ?', db.now(), i1.id); // 이미 올라간 글의 미디어가 지워져도 댓글은 고칠 수 있음
  r = await publisher.edit(OWNER, pub.id, { comment_text: r.publication.comment_text.replace('현관 좁은 집이면 여기', '신발 정리 고민이면 여기') });
  assert.deepEqual(r.publication.platform_container_ids, { items: { a: 1 }, comment_image: i2.id }, '댓글 컨테이너만 새로');
  assert.equal(r.publication.publication_status, 'comment_failed', '"댓글만 재시도"는 사용자가 누름');
  db.run("UPDATE publication_jobs SET publication_status = 'published' WHERE id = ?", pub.id);
  assert.deepEqual(publisher.editInfo(OWNER, pub.id).parts, []);
  await assert.rejects(publisher.edit(OWNER, pub.id, { comment_text: 'x' }), (e) => e.code === 'CONFLICT');
});

// 사용자 요청 2026-12-10: 전체 수정은 새 예약을 만들지 않고 그 예약을 바꾼다 (시간·계정 포함) + 미리보기
test('전체 수정·미리보기: 작업 화면으로 불러와 고친 뒤 같은 예약의 내용·시간·계정이 바뀜 (중복 예약 없음), Threads 미리보기', async () => {
  const publisher = require('../server/services/publisher');
  const accounts = require('../server/services/accounts');
  const OWNER = 884;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'fe@x.co', 'f', 'x', 'member')", OWNER);
  const tok = (c) => `TH${c.repeat(60)}`;
  const users = { [tok('m')]: { id: '881', username: 'first_acc' }, [tok('n')]: { id: '882', username: 'second_acc' } };
  const mkg = mockFetch([[/graph\.threads\.net/, (u) => json(200, users[new URL(u).searchParams.get('access_token')])]]);
  await accounts.add(OWNER, { access_token: tok('m') });
  const acc2 = (await accounts.add(OWNER, { access_token: tok('n'), label: '두번째' })).id;
  mkg.restore();
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate) VALUES (?, '전체 수정', 'done', ?)", OWNER,
    JSON.stringify({ shorten_url: 'https://link.coupang.com/a/F1', coupang_product_id: '6001' })).lastInsertRowid);
  const img = async (name, color) => assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, name, color), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const i1 = await img('fe1.jpg', 'red');
  const i2 = await img('fe2.jpg', 'blue');
  const i3 = await img('fe3.jpg', 'green');
  const disc = settings.getSection('publishing').disclosure_text;
  const comment = `[광고]\n이거 찾던 집이면 여기\n\nhttps://link.coupang.com/a/F1\n\n${disc}`;
  const t1 = new Date(Date.now() + 86400000).toISOString();
  const job = publisher.schedule(OWNER, pid, { media_asset_ids: [i2.id, i1.id], post_text: '현관이 늘 복잡한 집\n\n벽에 붙이면 바닥이 비어요', comment_text: comment, scheduled_at: t1 });
  const count = () => db.one('SELECT COUNT(*) AS n FROM publication_jobs WHERE product_id = ?', pid).n;

  // 1) 전체 수정 시작: 예약 글(본문·댓글·미디어 선택·순서·계정)이 작업 화면 초안으로
  const r0 = publisher.loadIntoProduct(OWNER, job.id);
  assert.deepEqual([r0.product_id, r0.missing_media], [pid, 0]);
  let p = products.getOwned(pid, OWNER);
  const dr = JSON.parse(p.draft);
  assert.deepEqual([dr.post_text, dr.comment_text, dr.editing_publication_id, dr.validation.ok], [job.post_text, comment, job.id, true]);
  const inc = db.all('SELECT id FROM media_assets WHERE product_id = ? AND include_in_post = 1 AND deleted_at IS NULL ORDER BY sort_order', pid).map((x) => x.id);
  assert.deepEqual(inc, [i2.id, i1.id], '예약 글의 미디어·순서 그대로 선택');

  // 2) 작업 화면에서 고친 뒤 "수정 저장": 같은 예약이 바뀜 (본문·미디어·시간·계정), 새 예약 없음
  const t2 = new Date(Date.now() + 2 * 86400000).toISOString();
  let r = await publisher.edit(OWNER, job.id, { media_asset_ids: [i3.id], post_text: '현관 바닥이 늘 신발 차지인 집\n\n벽에 붙이면 바닥이 비어요', comment_text: comment, actually_used: false, scheduled_at: t2, account_id: acc2, finish_full_edit: true });
  assert.equal(count(), 1, '새 예약이 생기지 않음');
  assert.deepEqual([r.publication.id, r.publication.scheduled_at, r.publication.account_id, r.publication.media_asset_ids], [job.id, t2, acc2, [i3.id]]);
  assert.ok(r.changed.includes('time') && r.changed.includes('account'));
  assert.equal(JSON.parse(products.getOwned(pid, OWNER).draft).editing_publication_id, null, '저장하면 "수정 중" 표시 끔');
  // 시간만 바꿔도 같은 예약 · 잘못된 시간 · 남의 계정은 막음
  const t3 = new Date(Date.now() + 3 * 86400000).toISOString();
  r = await publisher.edit(OWNER, job.id, { scheduled_at: t3 });
  assert.deepEqual([r.publication.scheduled_at, count()], [t3, 1]);
  await assert.rejects(publisher.edit(OWNER, job.id, { scheduled_at: 'nope' }), (e) => e.code === 'VALIDATION');
  await assert.rejects(publisher.edit(OWNER, job.id, { account_id: 999999 }), (e) => e.code === 'NOT_FOUND');
  // 같은 내용을 이미 다른 예약에 넣었으면 막음 (중복 게시 방지)
  const other = publisher.schedule(OWNER, pid, { media_asset_ids: [i1.id], post_text: '다른 예약 본문이에요\n\n바닥이 비어요', comment_text: comment, scheduled_at: t1 });
  await assert.rejects(publisher.edit(OWNER, other.id, { media_asset_ids: [i3.id], post_text: '현관 바닥이 늘 신발 차지인 집\n\n벽에 붙이면 바닥이 비어요', account_id: acc2 }), (e) => e.code === 'CONFLICT' && /같은 내용/.test(e.message));
  publisher.cancel(OWNER, other.id);

  // 3) 게시 실패한 글: 고치면서 시간을 정하면 다시 예약 상태로
  db.run("UPDATE publication_jobs SET publication_status = 'failed', last_error_code = 'X', last_error_message = '실패' WHERE id = ?", job.id);
  r = await publisher.edit(OWNER, job.id, { scheduled_at: t2 });
  assert.deepEqual([r.publication.publication_status, r.publication.last_error_message, r.publication.scheduled_at], ['scheduled', null, t2]);

  // 4) 미리보기: 계정·본문·미디어 순서·첫 댓글(예전 안내 줄 뺌)·댓글에 붙는 사진(본문 첫 사진)
  await publisher.edit(OWNER, job.id, { media_asset_ids: [i1.id, i2.id], account_id: acc2 });
  let pv = publisher.previewInfo(OWNER, job.id);
  assert.deepEqual([pv.username, pv.account_label, pv.media.map((m) => m.id), pv.status], ['second_acc', '두번째', [i1.id, i2.id], 'scheduled']);
  assert.ok(pv.post_text.startsWith('현관 바닥이') && pv.comment_text.includes('https://link.coupang.com/a/F1'));
  assert.equal(pv.media[0].url, `/api/assets/${i1.id}/file`);
  assert.ok(pv.comment_image?.url && /본문 사진/.test(pv.comment_image.note), JSON.stringify(pv.comment_image));
  db.run('UPDATE media_assets SET is_cover = 1 WHERE id = ?', i2.id);
  assert.equal(publisher.previewInfo(OWNER, job.id).comment_image.url, publisher.previewInfo(OWNER, job.id).media[1].thumb_url, '표지 사진이 먼저');
  db.run('UPDATE media_assets SET deleted_at = ? WHERE id = ?', db.now(), i1.id);
  pv = publisher.previewInfo(OWNER, job.id);
  assert.deepEqual(pv.media.map((m) => m.deleted), [true, false], '지워진 미디어 표시');
  // 지워진 미디어는 전체 수정 때 빠지고 알려줌
  assert.equal(publisher.loadIntoProduct(OWNER, job.id).missing_media, 1);
  await assert.rejects(Promise.resolve().then(() => publisher.previewInfo(OWNER + 99, job.id)), (e) => e.code === 'NOT_FOUND');

  // 5) 이미 올라간 글은 전체 수정 불가 (미리보기는 됨)
  db.run("UPDATE publication_jobs SET publication_status = 'published', platform_post_id = 'PF1' WHERE id = ?", job.id);
  assert.throws(() => publisher.loadIntoProduct(OWNER, job.id), (e) => e.code === 'CONFLICT');
  assert.equal(publisher.previewInfo(OWNER, job.id).status, 'published');
});

test('최신 흐름 학습: 새 인기 쇼핑 글이 모이면 1시간만 지나도 다시 분석, 작성자 첫 댓글 흐름도 분석해 첫 댓글 지시에 반영', async () => {
  const hooks = require('../server/services/hooks');
  const U = 883;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'fresh@x.co', 'f', 'x', 'member')", U);
  creds.save(U, 'gemini', { api_key: 'g-key-fresh-0001' });
  let seq = 0;
  const ins = (extra = {}) => {
    seq += 1;
    return Number(db.run(`INSERT INTO threads_posts (owner_id, remote_id, username, text, media, posted_at, observed_at, like_count, reply_count, repost_count, quote_count, share_count, is_shopping, shopping_signals, status, reject_reasons, provider, author_reply)
       VALUES (?,?,?,?,'[]',?,?,?,?,0,0,0,1,'["쿠팡"]','rejected','[]','tikhub',?)`, U, `fr${seq}`, `fu${seq}`, `신발장 정리 ${seq}번째 고민이에요\n둘째 줄도 길게 써요`,
      new Date(Date.now() - 3 * 3600000).toISOString(), extra.observed || db.now(), 50 + seq, 5, extra.reply || null).lastInsertRowid);
  };
  for (let i = 0; i < 10; i++) ins({ reply: i < 3 ? `이거 저도 찾다가 겨우 찾음\n여기서 봤어요 ${i}` : null });
  const sent = [];
  const mk = mockFetch([[/generativelanguage\.googleapis\.com/, (u, o) => {
    sent.push(JSON.parse(o.body).contents[0].parts[0].text);
    return geminiReply({ summary: `흐름 ${sent.length}`, first_line: ['혼잣말'], triggers: [], tone: '반말', emotion: '공감', humor: [], structure: [], selling: [], click_reason: [], new_expressions: [], ad_tone: [], endings: [],
      comment_style: ['첫 줄은 본문 이어서 혼잣말', '링크 앞은 짧게'] });
  }]]);
  try {
    const a = await hooks.ensure(U, { maxAgeH: 6, freshH: 1 });
    assert.ok(sent[0].includes('[작성자 첫 댓글') && sent[0].includes('이거 저도 찾다가 겨우 찾음'), '작성자 첫 댓글을 분석에 넣음');
    assert.deepEqual([a.comment_style, a.comment_sample], [['첫 줄은 본문 이어서 혼잣말', '링크 앞은 짧게'], 3]);
    // 1시간 안: 그대로
    assert.equal((await hooks.ensure(U, { maxAgeH: 6, freshH: 1 })).summary, '흐름 1');
    // 1시간 지났지만 새 글이 5개 미만: 그대로
    db.run('UPDATE hook_insights SET updated_at = ? WHERE owner_id = ?', new Date(Date.now() - 2 * 3600000).toISOString(), U);
    db.run('UPDATE threads_posts SET observed_at = ? WHERE owner_id = ?', new Date(Date.now() - 3 * 3600000).toISOString(), U); // 분석 전에 모인 글
    for (let i = 0; i < 4; i++) ins();
    assert.equal((await hooks.ensure(U, { maxAgeH: 6, freshH: 1 })).summary, '흐름 1');
    assert.equal((await hooks.ensure(U)).summary, '흐름 1', '기본은 6시간 캐시');
    // 새 글 5개 이상: 다시 분석
    ins();
    assert.equal((await hooks.ensure(U, { maxAgeH: 6, freshH: 1 })).summary, '흐름 2');
    assert.equal(sent.length, 2);
  } finally { mk.restore(); creds.remove(U, 'gemini'); }
});


test('해외 플랫폼 단어 차단 (2026-12-16): 본문·첫 댓글 FOREIGN_PLATFORM FATAL · 강조 포인트 예외 · proofFacts/platform·reasons 이름 제거', () => {
  const humanize = require('../server/services/humanize');
  const hooks = require('../server/services/hooks');
  const writer = require('../server/services/writer');
  for (const w of ['도우인', '샤오홍슈', '타오바오', '웨이보', '티몰', '핀둬둬']) assert.ok(humanize.FOREIGN_PLATFORMS.includes(w), w);
  const ctx = { shape: { lines: 3, max: 100, minLines: 2, maxLines: 4 }, tone: 'AI 자동', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [] };
  // 본문: 6개 해외 플랫폼 단어 모두 FATAL 탈락
  for (const w of humanize.FOREIGN_PLATFORMS) {
    const body = `${w}에서 먼저 난리 난 접히는 건조기\n현관에 붙여 두면 좁은 집도 넓어 보여\n이거면 빨래 고민은 끝이지\n이건 진짜 사야겠어`;
    const r = writer.screenCandidate(body, ctx, { fit: false });
    assert.ok(r.fatal.some((i) => i.code === 'FOREIGN_PLATFORM'), `${w}: ${JSON.stringify(r.fatal)}`);
  }
  // 사용자가 강조할 포인트에 직접 적은 단어만 예외
  const body = '도우인에서 먼저 난리 난 접히는 건조기\n현관에 붙여 두면 좁은 집도 넓어 보여\n이거면 빨래 고민은 끝이지\n이건 진짜 사야겠어';
  assert.ok(!writer.screenCandidate(body, { ...ctx, keyPoints: '도우인에서 본 건조기' }, { fit: false }).fatal.some((i) => i.code === 'FOREIGN_PLATFORM'), '강조 포인트에 직접 적은 말은 예외');
  // 첫 댓글도 FOREIGN_PLATFORM 경고(ok=false), 강조 포인트 예외
  const hook = writer.screenCommentHook('도우인에서 먼저 뜬 그 건조기, 이 가격이면 반칙 아님?', { tone: 'AI 자동', actuallyUsed: false });
  assert.ok(!hook.ok && hook.issues.some((i) => i.code === 'FOREIGN_PLATFORM'), JSON.stringify(hook));
  const hookOk = writer.screenCommentHook('도우인에서 먼저 뜬 그 건조기, 이 가격이면 반칙 아님?', { tone: 'AI 자동', actuallyUsed: false, keyPoints: '도우인에서 뜬 건조기' });
  assert.ok(hookOk.ok && !hookOk.issues.some((i) => i.code === 'FOREIGN_PLATFORM'), JSON.stringify(hookOk));
  // proofFacts: 해외 원본 글의 플랫폼 이름은 빼고, reasons 의 해외 플랫폼 이름은 '해외'로 바꿔 넘김
  const src = Number(db.run("INSERT INTO threads_posts (owner_id, remote_id, platform, username, text, media, like_count, reply_count, repost_count, quote_count, share_count, save_count, posted_at, observed_at, is_shopping, shopping_signals, status, reject_reasons, provider) VALUES (?, 'dy-foreign-1', 'douyin', 'dy', '원문', '[]', 12000, 3, 0, 0, 10, 2500, ?, ?, 1, '[]', 'accepted', '[]', 'tikhub')", OWNER, db.now(), db.now()).lastInsertRowid);
  const did = Number(db.run("INSERT INTO discovery_products (owner_id, name, name_key, reasons) VALUES (?, '접히는 건조기', '접히는건조기', ?)", OWNER, JSON.stringify(['도우인에서 먼저 유행', '평소보다 3.0배 반응', '샤오홍슈에서도 인기', '타오바오 인기'])).lastInsertRowid);
  const pf = hooks.proofFacts({ source_post_id: src, attributes: JSON.stringify({ discovery_id: did }) });
  assert.ok(pf[0].startsWith('해외에서 반응 높은 상품') && pf.some((x) => x.includes('해외에서 먼저 유행')) && pf.some((x) => x.includes('해외에서도 인기')), JSON.stringify(pf));
  assert.ok(!pf.join(' ').match(/도우인|샤오홍슈|타오바오|웨이보|틱톡/), JSON.stringify(pf));
});

test('스레드 인기 문체 TOP 3 (2026-12-16): 예시 1→2→3 순서·음슴체 도배 없음 · UMS_OVERUSE 감지·감점 · 지시문 반영', () => {
  const humanize = require('../server/services/humanize');
  const hooks = require('../server/services/hooks');
  const writer = require('../server/services/writer');
  // TOP 3 순서와 문체별 끝맺음
  assert.deepEqual(hooks.TOP3_STYLES.map((x) => x.label), ['수다 반말체', '친근한 해요체', '감탄·반문 반말체']);
  assert.ok(hooks.TOP3_STYLES[0].endings.includes('~거든') && hooks.TOP3_STYLES[0].endings.includes('~더라'));
  assert.ok(hooks.TOP3_STYLES[1].endings.includes('~더라고요') && hooks.TOP3_STYLES[1].endings.includes('~인가요?'));
  assert.ok(hooks.TOP3_STYLES[2].endings.includes('~네') && hooks.TOP3_STYLES[2].endings.includes('~아님?'));
  // 예시문: 수다 반말(0) → 친근한 해요체(1) → 감탄·반문 반말(2) 순서로 고르게, 음슴체(~함·~임·~됨) 0줄
  const haeyoEnd = /(요|죠)\??$/;
  const exclaimEnd = /(네|구나|지|아님\?|잖아|거든|어|야|다)[.!?ㅋㅎㅠㅜ\s]*$/;
  const pools = [
    ['STORY', hooks.STORY_EXAMPLES.map((e) => e)],
    ['NOT_USED_STORY', hooks.NOT_USED_STORY_EXAMPLES],
    ['BODY', hooks.BODY_EXAMPLES],
    ['NOT_USED', hooks.NOT_USED_EXAMPLES],
    ['CLOSING', hooks.CLOSING_EXAMPLES.map((e) => e.ex)],
    ['NOT_USED_CLOSING', hooks.NOT_USED_CLOSING_EXAMPLES.map((e) => e.ex)],
  ];
  for (const [name, pool] of pools) {
    for (const [i, e] of pool.entries()) {
      assert.equal(writer.umsLineCount(e), 0, `${name}[${i}] 음슴체 없음: ${e}`);
      const lines = e.split('\n').map((l) => l.trim()).filter(Boolean);
      const style = i % 3;
      if (style === 1) {
        assert.ok(lines.filter((l) => !/(니까|는데|라서|어서|면서)$/.test(l)).every((l) => haeyoEnd.test(l)), `${name}[${i}] 친근한 해요체: ${e}`);
      } else if (style === 0) {
        assert.ok(lines.every((l) => !(/(요|죠)\??$/.test(l))), `${name}[${i}] 수다 반말체: ${e}`);
      } else {
        assert.ok(lines.some((l) => /(네|구나|지|아님\?)[.!?ㅋㅎㅠㅜ\s]*$/.test(l)), `${name}[${i}] 감탄·반문 반말체: ${e}`);
      }
    }
  }
  // 지시문: 음슴체 권장 제거 → 연속 2줄 이상 금지·구어체 안내, TOP 3 후보 순서
  const b0 = hooks.bodyExamplesPrompt({ seed: 0 }).join('\n');
  assert.ok(b0.includes('음슴체') && b0.includes('연속 2줄 이상 쓰지 않고') && b0.includes('살아 있는 구어체') && !b0.includes('끝맺음은 ~함'), b0);
  assert.ok(!humanize.TONES['스레드 썰체'].guide.join(' ').includes('짧은 끝맺음도 섞임'));
  assert.ok(humanize.TONES['스레드 썰체'].guide.join(' ').includes('음슴체(~함·~임·~됨)는 연속 2줄 이상 쓰지'));
  assert.ok(humanize.RULES.some((r) => r.includes('음슴체(~함·~임·~됨)는 연속 2줄 이상 쓰지 않고')));
  const pp = writer.personaPrompt({ mode: 'auto' }).lines.join('\n');
  assert.ok(pp.includes('후보 1번') && pp.includes('후보 2번') && pp.includes('후보 3번') && pp.indexOf('후보 1번') < pp.indexOf('후보 2번') && pp.indexOf('후보 2번') < pp.indexOf('후보 3번'), pp);
  assert.ok(pp.includes('수다 반말체') && pp.includes('친근한 해요체') && pp.includes('감탄·반문 반말체') && pp.includes('첫 댓글') && pp.includes('같은 문체'), pp);
  const autoStance = hooks.stancePrompt({ actuallyUsed: false, register: 'auto', seed: 0 }).join('\n');
  assert.ok(autoStance.includes('후보 1번') && autoStance.includes('후보 3번') && autoStance.includes('후보 사이에 문체가 달라도 정상'), autoStance);
  const autoStory = hooks.storyPrompt({ actuallyUsed: false, register: 'auto', seed: 0 }).join('\n');
  assert.ok(autoStory.includes('후보 1번') && autoStory.includes('후보 3번'), autoStory);
  const autoClosing = hooks.closingPrompt({ actuallyUsed: true, register: 'auto', seed: 0 }).join('\n');
  assert.ok(autoClosing.includes('후보 1번') && autoClosing.includes('후보 3번') && autoClosing.includes('2번은 해요체'), autoClosing);
  // UMS 과다 서버 검사: 2줄 이상 UMS_OVERUSE soft 경고(탈락 아님) + 3줄 이상 더 강한 감점
  const ctx = { shape: { lines: 3, max: 100, minLines: 2, maxLines: 4 }, tone: 'AI 자동', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [] };
  const two = writer.screenCandidate('현관 신발 정리가 늘 귀찮았음\n벽에 붙이는 선반이 있었음\n이거면 바닥이 넓어 보일 듯\n이번 주말에 정리해야겠어', ctx, { fit: false });
  assert.ok(two.soft.some((i) => i.code === 'UMS_OVERUSE') && !two.fatal.some((i) => i.code === 'UMS_OVERUSE') && two.fatal.length === 0, JSON.stringify(two));
  assert.ok(!writer.screenCandidate('현관 신발 정리가 늘 귀찮았더라\n벽에 붙이는 선반이 있었거든\n이거면 바닥이 넓어 보이지\n이번 주말에 정리해야겠어', ctx, { fit: false }).soft.some((i) => i.code === 'UMS_OVERUSE'), '구어체는 통과');
  assert.equal(writer.umsLineCount('했음\n좋음'), 2);
  assert.equal(writer.umsLineCount('했음\n좋음\n있음'), 3);
  assert.equal(writer.umsPenalty('했음\n좋음'), writer.UMS_PENALTY);
  assert.equal(writer.umsPenalty('했음\n좋음\n있음'), writer.UMS_PENALTY_STRONG);
  assert.ok(writer.UMS_PENALTY_STRONG > writer.UMS_PENALTY);
});
