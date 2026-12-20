'use strict';
const db = require('./db');

/**
 * 운영 설정 기본값.
 * - 가격 정보는 작업지시서 작성 당시 공개 단가이며 verified=false 상태로 시작한다.
 *   운영자가 현재 공식 단가를 확인하고 저장(verified=true)하기 전에는 유료 호출을 승인하지 않는다.
 * - 엔드포인트 경로는 공급자 API 변경에 대응할 수 있도록 설정으로 관리한다.
 */
const MAX_CAP_KRW = 1000;
const MAX_CLIP_CAP_KRW = 1000;

const DEFAULTS = {
  budget: {
    video_cap_krw: 500,          // 제작 1건(AI 이미지 2장: 후킹 + 실사용)당 직접 변동비 상한 (최대 1000)
    thread_cap_krw: 500,         // 스레드 1개(상품 1개) 총비용 상한의 최저값 (최대 1500). 실제 상한은 아래 시도 횟수만큼 자동으로 늘어남
    image_attempts: 3,           // 이미지 1장당 최대 시도 횟수: 처음 1회 + 검수 불합격 시 같은 품질 모델로 재생성 2회 (운영자 요청 2026-12)
    thread_base_krw: 60,         // 스레드 상한 = 이 금액(분석·정보·콘셉트·글 몫) + 이미지 장수 × 시도 횟수 × 1회 비용(생성·저장·검수)
    text_reserve_krw: 35,        // 글 작성 몫으로 남겨두는 금액
    usd_krw_rate: 1500,          // 보수적 기준 환율
    usd_krw_rate_actual: 0,      // 실제 결제 예상 환율 (더 높으면 이 값 사용)
    contingency_bps: 1000,       // 가격 변동 예비비 10%
    fees_bps: 1000,              // 확인된 세금·결제 수수료 (해외 디지털 서비스 부가세 10% 기본)
    gemini_call_krw: 2,          // Gemini 분석/검수 1회 추정 비용
    gemini_search_krw: 2,        // Gemini 웹 검색(그라운딩) 1회 추정 비용 — 무료 한도 초과 시 약 53원/회로 조정
    reverse_vision_krw: 6,       // Google Cloud Vision 웹 감지(이미지 역검색) 1회 — 월 1,000회 무료, 이후 1,000회당 약 $3.5
    reverse_serpapi_krw: 0,      // SerpApi Google Lens 1회 — 무료 요금제(월 250회) 기준 0원. 유료 요금제로 바꾸면 1회 비용으로 다시 설정
    ffmpeg_job_krw: 1,           // 편집 변동 연산비
    storage_job_krw: 1,          // 저장/전송 변동비
    clip_cap_krw: 0,             // 시연 영상 1개 상한 (0 = 따로 두지 않음: 스레드 남은 한도 안에서만). 0보다 크면 영상은 스레드 한도와 따로 계산 (최대 1000)
    auto_paid_retry: false,      // 자동 유료 재시도 (기본 비활성)
    allow_auto_cost_optimize: false,
    gemini_cost_verified: false,
  },
  models: {
    video: {
      'fal-ai/longcat-video/distilled/image-to-video/480p': {
        label: 'LongCat Video Distilled 480p', provider: 'fal', family: 'longcat', resolution: '480p', tier: 'value',
        enabled: true, role: 'primary', billing_unit: 'second', usd_per_unit_micros: 5000,
        fps: 30, frame_choices: [162], supports_negative_prompt: true, orientation: 'any', clip_auto: false,
        out_width: 480, out_height: 640, pricing_verified: false, pricing_version: '2026-11 문서 기준',
      },
      'fal-ai/longcat-video/distilled/image-to-video/720p': {
        label: 'LongCat Video Distilled 720p', provider: 'fal', family: 'longcat', resolution: '720p', tier: 'quality',
        enabled: true, role: 'primary', billing_unit: 'second', usd_per_unit_micros: 10000,
        fps: 30, frame_choices: [162], supports_negative_prompt: true, orientation: 'any', clip_auto: false,
        out_width: 720, out_height: 960, pricing_verified: false, pricing_version: '2026-11 문서 기준',
      },
      // 상품 특징 시연 클립: 시작 장면(변화 전)과 끝 장면(고른 이미지)을 정해 주면 그 사이의 변화 과정을 만든다
      'fal-ai/bytedance/seedance/v1/lite/image-to-video': {
        label: 'Seedance 1.0 Lite · 처음→끝 장면', provider: 'fal', family: 'seedance', resolution: '720p', tier: 'value',
        enabled: true, role: 'demo', input_style: 'first_last', frame_keys: ['image_url', 'end_image_url'], billing_unit: 'second', usd_per_unit_micros: 22000,
        duration_choices: [3, 4, 5], supports_negative_prompt: false, orientation: 'portrait', end_frame_optional: true, clip_rank: 1,
        extra_input: { aspect_ratio: '3:4', resolution: '720p', camera_fixed: true },
        out_width: 720, out_height: 960, pricing_verified: false, pricing_version: 'fal 가격 API: 100만 토큰당 $1, 토큰=가로×세로×24fps×초÷1024 → 720p 약 $0.022/초',
      },
      'fal-ai/veo3.1/lite/first-last-frame-to-video': {
        label: 'Veo 3.1 Lite · 처음→끝 장면', provider: 'fal', family: 'veo', resolution: '720p', tier: 'quality',
        enabled: true, role: 'demo', input_style: 'first_last', billing_unit: 'second', usd_per_unit_micros: 50000,
        duration_choices: [4, 6], duration_suffix: 's', supports_negative_prompt: true, orientation: 'portrait', clip_rank: 2,
        extra_input: { aspect_ratio: '9:16', resolution: '720p', generate_audio: false },
        out_width: 720, out_height: 1280, pricing_verified: false, pricing_version: 'fal 가격 API $0.05/초 (2026-12 확인)',
      },
      'fal-ai/veo3.1/lite/image-to-video': {
        label: 'Veo 3.1 Lite · 이미지→영상', provider: 'fal', family: 'veo', resolution: '720p', tier: 'quality',
        enabled: true, role: 'primary', billing_unit: 'second', usd_per_unit_micros: 50000,
        duration_choices: [4, 6], duration_suffix: 's', supports_negative_prompt: true, orientation: 'portrait', clip_rank: 2,
        extra_input: { aspect_ratio: '9:16', resolution: '720p', generate_audio: false },
        out_width: 720, out_height: 1280, pricing_verified: false, pricing_version: 'fal 가격 API $0.05/초 (2026-12 확인)',
      },
    },
    // 이미지 편집 모델 (원문 상품 이미지 → 생활 공간 실사 이미지). tier: value=가성비, quality=고품질
    image: {
      'fal-ai/gpt-image-1.5/edit': {
        label: 'GPT Image 1.5 Edit', provider: 'fal', enabled: true, tier: 'value',
        billing_unit: 'image', usd_per_unit_micros: 10000, input_style: 'image_urls',
        extra_input: { image_size: '1024x1536', quality: 'low', output_format: 'jpeg' },
        pricing_verified: false, pricing_version: '추정값 (low 품질) — fal 모델 페이지에서 확인',
      },
      'fal-ai/flux-2-pro/edit': {
        label: 'FLUX.2 [pro] Edit', provider: 'fal', enabled: true, tier: 'balanced',
        billing_unit: 'image', usd_per_unit_micros: 45000, input_style: 'image_urls',
        extra_input: { image_size: 'portrait_4_3', output_format: 'jpeg' },
        pricing_verified: false, pricing_version: 'fal 공식: 첫 1MP $0.03 + 추가 MP당 $0.015 → 세로 768×1024 + 참고 이미지 기준 $0.045/장',
      },
      'fal-ai/flux-pro/kontext': {
        label: 'FLUX.1 Kontext [pro]', provider: 'fal', enabled: true,
        billing_unit: 'image', usd_per_unit_micros: 40000, input_style: 'image_url',
        extra_input: { aspect_ratio: '3:4', output_format: 'jpeg' },
        pricing_verified: false, pricing_version: 'fal 문서 $0.04/장 (2026-11)',
      },
      'gemini-image-auto': {
        label: 'Gemini 이미지 (최신 자동 선택)', provider: 'gemini', enabled: true,
        billing_unit: 'image', usd_per_unit_micros: 39000,
        pricing_verified: false, pricing_version: 'Google 공식 $0.039/장 (Flash Image 기준) — 확인 필요',
      },
      'fal-ai/flux-pro/kontext/max': {
        label: 'FLUX.1 Kontext [max]', provider: 'fal', enabled: true, tier: 'quality',
        billing_unit: 'image', usd_per_unit_micros: 80000, input_style: 'image_url',
        extra_input: { aspect_ratio: '3:4', output_format: 'jpeg' },
        pricing_verified: false, pricing_version: '추정값 — fal 모델 페이지에서 확인',
      },
    },
    default_image_model: 'fal-ai/flux-pro/kontext',   // 2026-12 성과 기반 기본값: 검수 실패율 9% (기존 flux-2-pro 43% 대비 제작비 절감)
    // fal.ai 잔액 소진 시 자동 전환할 이미지 모델 (Gemini, 연결된 키로 쓸 수 있는 최신 이미지 모델을 자동 선택)
    image_fallback_model: 'gemini-image-auto',
    primary_video_family: 'longcat',
    fallback_video_family: '',
    gemini_text_model: 'gemini-2.5-flash',
    // 글 작성: auto = Claude 연결 시 Claude, 아니면 Gemini / claude / gemini
    writer_provider: 'auto',
    claude_writer_model: 'claude-sonnet-5-5',
    // 심사·첫 댓글 줄 보완은 경량 모델로 (2026-12-17 사용자 지시: 비용 절감)
    claude_judge_model: 'claude-haiku-5-5',
    claude_effort: 'low',          // low | medium | high — 높을수록 사고 토큰(출력 요금) 증가
    // Anthropic 공식 요금 (USD / 100만 토큰) — 변경 시 운영자 설정에서 수정
    claude_pricing: {
      'claude-sonnet-5-5': { input_usd_per_mtok: 2, output_usd_per_mtok: 10 },
      'claude-sonnet-5': { input_usd_per_mtok: 2, output_usd_per_mtok: 10 },
      'claude-haiku-5-5': { input_usd_per_mtok: 0.1, output_usd_per_mtok: 0.5 },
      'claude-opus-5-5': { input_usd_per_mtok: 4, output_usd_per_mtok: 20 },
      'claude-opus-4-8': { input_usd_per_mtok: 5, output_usd_per_mtok: 25 },
    },
  },
  production: {
    default_duration: 5,          // 5 | 7 | 10 | auto
    default_ai_image: true,
    default_ai_video: false,      // 영상 제작은 사용하지 않음 (이미지 전용)
    default_quality: '720p',      // auto | 480p | 720p (기본: AI 이미지 1 + AI 영상 720p)
    default_image_count: 1,       // 기본 1장(① 후킹, 비용 절감 · 운영자 요청 2026-12). 2장 ② 실사용(고품질), 3장 ③ 효과 장면(가성비), 4장이면 ③④ = 같은 영상의 연속 두 장면
    effect_image_model: 'fal-ai/flux-pro/kontext', // ③④ 효과 컨셉 이미지 모델 (가성비: 사람·장면 표현, 제작 1건 상한 안). GPT Image 1.5 는 fal 에서 없어짐
    max_image_count: 4,
    output_width: 720,
    output_height: 960,
    output_fps: 30,
    qa_pass_score: 85,
    operator_review_required: true,  // 신규 모델 도입 초기 운영자 직접 검수
    feature_ai_image: true,
    feature_ai_video: false,      // 영상 기능 끔: 자동 제작에서 AI 영상·보유 영상 편집 모두 사용 안 함
    feature_ai_clip: false,       // 고른 AI 이미지로 3~6초 시연 영상 (사용자가 직접 눌러서 만들 때만, 운영자가 켜야 함)
  },
  collection: {
    keywords: ['쿠팡 추천템', '살림템', '자취템', '꿀템 추천', '내돈내산', '주방용품 추천', '생활용품 추천', '육아템', '캠핑용품', '정리템'],
    days: 7,
    min_likes: 100,
    min_replies: 10,
    min_reposts: 0,
    exclude_terms: ['다이소', 'daiso', 'DAISO'],
    shopping_terms: ['쿠팡', 'coupang', '링크', '구매', '구입', '추천템', '꿀템', '살림템', '내돈내산', '할인', '최저가', '제품', '상품', '프로필', '댓글에', '어디서 샀', '정보는', '쇼핑', '득템', '사세요', '강추'],
    max_pages_per_keyword: 2,
    auto_interval_hours: 12,    // 자동 수집 주기 (0 = 끔). TikHub 연결 시 이 간격마다 서버가 알아서 수집
  },
  endpoints: {
    // TikHub (https://api.tikhub.io) — 실제 경로는 TikHub 문서에서 확인 후 운영자 설정에서 수정
    tikhub_base: 'https://api.tikhub.io',
    tikhub_threads_search: '/api/v1/threads/web/search_top',
    tikhub_threads_search_param: 'query',
    tikhub_threads_search_fallback: '/api/v1/threads/web/search_recent', // 주 검색이 계속 실패할 때 대신 쓰는 최신글 검색
    tikhub_ig_hashtag: '/api/v1/instagram/v1/fetch_hashtag_posts',            // 인스타그램 해시태그 인기 게시물 (hashtag, end_cursor)
    tikhub_ig_hashtag_fallback: '/api/v1/instagram/v2/fetch_hashtag_posts',   // 대체 (keyword, feed_type=top, pagination_token)
    tikhub_threads_post_detail: '/api/v1/threads/web/fetch_post_detail',
    tikhub_threads_post_param: 'post_id',
    tikhub_threads_post_url_param: 'url',
    tikhub_xhs_search: '/api/v1/xiaohongshu/web/search_notes',
    tikhub_xhs_search_param: 'keyword',
    tikhub_douyin_search: '/api/v1/douyin/web/fetch_video_search_result',
    tikhub_douyin_search_param: 'keyword',
    tikhub_user_check: '/api/v1/tikhub/user/get_user_info',
    threads_graph_base: 'https://graph.threads.net/v1.0',
    instagram_graph_base: 'https://graph.instagram.com/v23.0',   // 인스타그램 (Instagram 로그인 토큰) — 게시·댓글
    facebook_graph_base: 'https://graph.facebook.com/v23.0',     // 페이스북 페이지 — 게시·댓글
    gemini_base: 'https://generativelanguage.googleapis.com/v1beta',
    fal_queue_base: 'https://queue.fal.run',
    coupang_base: 'https://api-gateway.coupang.com',
  },
  publishing: {
    link_placement: 'comment',  // comment | body
    disclosure_text: '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.',
    body_disclosure: 'none',    // none = 본문에 넣지 않음(첫 댓글에만) | short = 본문 끝에 "#광고" | full = 본문 끝에 전체 문구
    ai_label: 'none',           // none = 본문에 AI 표시 문구를 넣지 않음 | body = 본문 끝에 ai_label_text
    ai_label_text: 'AI로 연출한 이미지가 포함되어 있어요.',
    post_lines: 4,              // 쇼핑글 본문 권장 줄 수 (스레드 편한 반말 4줄 · 줄당 25자 전후 · 서버가 다듬을 때 기준)
    post_max_chars: 120,        // 쇼핑글 본문 글자 수 상한 (공백 포함, 줄바꿈 제외 · 2026-12-18 2차 스레드 4줄·80~120자)
    auto_publish_requires_pass: true,
  },
  // 상품 발굴: 검색어 없이 반응 신호(계정 추적·해외 선행·댓글)로 유니크·트렌드·니즈·관심이 높은 상품을 매일 고른다
  discovery: {
    daily_target: 10,                // 하루 추천 개수 (최소)
    watch_max: 120,                  // 자동 추적 계정 최대 수
    watch_interval_hours: 12,        // 계정마다 새 글 확인 간격
    watch_per_cycle: 15,             // 한 번 돌 때 확인하는 계정 수
    overseas_interval_hours: 12,
    cycle_minutes: 15,
    douyin_keywords: ['好物推荐', '生活好物', '家居神器', '厨房神器', '收纳神器', '宝藏好物', '实用好物', '黑科技'],
    douyin_lowfan_keywords: ['好物', '神器'],
    xhs_keywords: ['好物分享', '神器推荐', '居家好物'],
    min_likes_kr: 20, min_likes_douyin: 2000, min_likes_xhs: 500,
    coupang_per_hour: 4,             // 쿠팡 검색 API 시간당 제한을 사용자 검색과 나눠 쓰기 위해 발굴은 시간당 4번까지만
    best_categories: [1010, 1011, 1013, 1014, 1015, 1016, 1017, 1018, 1020, 1021, 1024, 1029],
    thresholds: { interest: 35, needs: 25, trend: 25, unique: 40 },
    min_recommended_price: 10000,    // 이 금액 미만 저가 상품은 예상 수수료(가격×3%)가 작아 강하게 감점·후순위 (2026-12-21)
    sweet_spot_min: 30000,           // 수익권 하한 (원): 3만~8만원대를 강하게 가점
    sweet_spot_max: 80000,           // 수익권 상한 (원): 8만~15만원은 완만한 가점
  },
  // 샤오홍슈·도우인 → 쿠팡 상품 매칭 (지시서 기본값, 실제 결과를 보고 조정)
  match: {
    frames_max: 12,                  // 영상에서 고르는 후보 장면 (1초 간격 + 장면 전환)
    search_images_max: 5,            // 식별·검색에 쓰는 상품 사진
    reverse_images_max: 3,           // 이미지 역검색에 보내는 사진 (첫 호출 1장, 못 찾으면 다른 각도로)
    web_queries_max: 5,              // 텍스트 웹 검색어
    partners_feature_queries_max: 5, // 특징 기반 쿠팡파트너스 검색어 (지시서 초기값 5)
    partners_search_per_run_max: 7,  // 상품 1건 매칭에서 쿠팡 검색 API 호출 상한 (찾은 상품 확인 2 + 특징 검색 5)
    partners_search_hourly_max: 10,  // 쿠팡 검색 API 시간당 제한 (발굴·직접 검색 포함 전체)
    judge_max: 20,                   // 사진 비교할 후보 (10개씩)
    partners_title_queries_max: 2,   // 웹 검색에서 찾은 같은 상품의 판매 상품명으로 쿠팡 검색 (특징 검색 횟수 안에서)
    similar_max: 10,                 // 유사 상품 최대 표시
    exact_observed_min: 95, exact_coverage_min: 80,     // 같은 상품 확인: 관측 일치도·확인율
    uncertain_observed_min: 85,                         // 같은 상품인지 확인 필요
    similar_observed_min: 60, similar_coverage_min: 60, // 비슷한 상품
    search_cache_hours: 6,           // 쿠팡 검색 결과 캐시
    reverse_cache_days: 14,          // 이미지 역검색 결과 캐시
  },
  member_defaults: {
    shared_credentials: true, // 회원이 운영자 공용 API 키를 사용할 수 있는지
    features: { collect: true, match: true, produce: true, publish: true },
  },
  // 무료 BGM 자동 삽입 (운영자 화면 [BGM] — 등록된 곡이 0개면 아무 것도 하지 않음)
  bgm: {
    enabled: true,             // 전체 ON/OFF
    volume: 0.3,               // 기본 볼륨 (0.05~1). 0.25~0.35가 상품 소리·내레이션을 덮지 않음
    fade_out_seconds: 1,       // 영상 끝 페이드아웃 (초)
  },
};

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = deepMerge(base[k], over[k]);
  return out;
}

/**
 * 공급자에서 없어진 모델: 저장된 설정에 켜져 있어도 쓰지 않는다 (실패할 때마다 비용 예약이 한도를 차지하고 이미지가 빠짐).
 * 그 모델을 기본·효과 이미지 모델로 정해 두었으면 비슷한 가격대의 다른 모델로 바꾼다.
 */
const RETIRED_MODELS = { 'fal-ai/gpt-image-1.5/edit': 'fal에서 모델이 없어졌어요 (2026-12, 404 Application not found)' };
const RETIRED_REPLACEMENT = 'fal-ai/flux-pro/kontext';
function retireModels(m) {
  for (const [id, why] of Object.entries(RETIRED_MODELS)) {
    for (const kind of ['image', 'video']) if (m[kind]?.[id]) m[kind][id] = { ...m[kind][id], enabled: false, retired: why };
  }
  for (const k of ['default_image_model', 'effect_image_model']) if (RETIRED_MODELS[m[k]]) m[k] = RETIRED_REPLACEMENT;
  return m;
}

function getSection(name) {
  const row = db.one('SELECT value FROM settings WHERE key = ?', name);
  const v = deepMerge(DEFAULTS[name] || {}, row ? db.J(row.value, {}) : {});
  return ['models', 'production'].includes(name) ? retireModels(v) : v;
}

function all() {
  return Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, getSection(k)]));
}

function saveSection(name, value, userId) {
  if (!(name in DEFAULTS)) throw new Error(`unknown settings section ${name}`);
  const merged = deepMerge(getSection(name), value);
  if (name === 'models') {
    if (!['auto', 'claude', 'gemini'].includes(merged.writer_provider)) merged.writer_provider = 'auto';
    if (!['low', 'medium', 'high'].includes(merged.claude_effort)) merged.claude_effort = 'low';
    merged.claude_writer_model = String(merged.claude_writer_model || 'claude-sonnet-5-5').trim();
    merged.claude_judge_model = String(merged.claude_judge_model || 'claude-haiku-5-5').trim();
  }
  if (name === 'budget') {
    // 제작비 상한은 운영자도 MAX_CAP_KRW(1000원)를 초과 설정 불가
    merged.video_cap_krw = Math.max(1, Math.min(MAX_CAP_KRW, Math.floor(Number(merged.video_cap_krw) || MAX_CAP_KRW)));
    merged.clip_cap_krw = Math.max(0, Math.min(MAX_CLIP_CAP_KRW, Math.floor(Number(merged.clip_cap_krw) || 0)));
    merged.usd_krw_rate = Math.max(1000, Math.floor(Number(merged.usd_krw_rate) || 1500));
    merged.contingency_bps = Math.max(0, Math.floor(Number(merged.contingency_bps) || 0));
    merged.fees_bps = Math.max(0, Math.floor(Number(merged.fees_bps) || 0));
  }
  if (name === 'bgm') {
    merged.enabled = merged.enabled !== false;
    merged.volume = Math.max(0.05, Math.min(1, Number(merged.volume) || 0.3));
    merged.fade_out_seconds = Math.max(0, Math.min(5, Number(merged.fade_out_seconds) || 0));
  }
  db.run(
    `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    name, db.S(merged), db.now(), userId ?? null,
  );
  return merged;
}

module.exports = { RETIRED_MODELS, MAX_CAP_KRW, MAX_CLIP_CAP_KRW, DEFAULTS, getSection, saveSection, all, deepMerge };
