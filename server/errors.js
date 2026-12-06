'use strict';
/**
 * 오류 카탈로그 (작업지시서 제22장).
 * 모든 오류는 코드 + 한국어 원인 + 해결 방법을 함께 전달한다.
 * 공급자 오류를 성공 또는 0건으로 위장하지 않는다.
 */
const CATALOG = {
  // 공통 / 인증
  UNAUTHENTICATED: [401, '로그인이 필요합니다.', '다시 로그인해 주세요.'],
  FORBIDDEN: [403, '이 작업을 수행할 권한이 없습니다.', '운영자에게 권한을 요청하세요.'],
  NOT_FOUND: [404, '요청한 항목을 찾을 수 없습니다.', '목록을 새로고침한 뒤 다시 시도하세요.'],
  VALIDATION: [400, '입력값을 확인해 주세요.', '표시된 항목을 수정한 뒤 다시 시도하세요.'],
  CONFLICT: [409, '이미 처리 중이거나 중복된 요청입니다.', '기존 작업의 진행 상태를 확인하세요.'],
  RATE_LIMITED_LOCAL: [429, '요청이 너무 많습니다.', '잠시 후 다시 시도하세요.'],
  WEAK_PASSWORD: [400, '비밀번호는 12자 이상이며 대문자·소문자·숫자·특수문자를 모두 포함해야 합니다.', '조건에 맞는 비밀번호를 입력하세요.'],
  EMAIL_TAKEN: [409, '이미 가입된 이메일입니다.', '로그인하거나 비밀번호 찾기를 이용하세요.'],
  INVALID_LOGIN: [401, '이메일 또는 비밀번호가 올바르지 않습니다.', '입력값을 확인하거나 비밀번호 찾기를 이용하세요.'],
  ACCOUNT_SUSPENDED: [403, '이용이 중지된 계정입니다.', '운영자에게 문의하세요.'],
  RESET_TOKEN_INVALID: [400, '비밀번호 재설정 링크가 만료되었거나 이미 사용되었습니다.', '비밀번호 찾기를 다시 요청하세요.'],
  FEATURE_DISABLED: [403, '운영자가 이 기능을 아직 활성화하지 않았습니다.', '운영자 관리 > 회원 관리에서 기능을 활성화해야 합니다.'],
  SERVER_MISCONFIGURED: [500, '서버 필수 설정이 누락되었습니다.', '운영자가 환경변수(APP_SECRET 등)를 확인해야 합니다.'],

  // 외부 API 공통 (HTTP 응답 코드별로 분리)
  PROVIDER_NOT_CONFIGURED: [400, '해당 API가 연결되어 있지 않습니다.', 'API 연결 메뉴에서 키를 등록하고 연결 테스트를 실행하세요.'],
  PROVIDER_AUTH_FAILED: [502, 'API 인증에 실패했습니다(401). 키 또는 토큰이 잘못되었거나 만료되었습니다.', 'API 연결 메뉴에서 새 키/토큰으로 교체한 뒤 연결 테스트를 실행하세요.'],
  PROVIDER_PAYMENT_REQUIRED: [502, 'API 잔액이 부족하거나 구독이 필요합니다.', '공급자 대시보드에서 잔액 충전·요금제 상태를 확인하세요. 해당 엔드포인트가 유료 플랜 전용인지도 확인하세요.'],
  PROVIDER_BAD_REQUEST: [502, 'API가 요청 형식을 거부했습니다(400).', '공급자 응답 메시지를 확인하세요. 엔드포인트 경로·필수 파라미터가 현재 API 문서와 일치하는지 운영자 설정에서 점검하세요.'],
  PROVIDER_FORBIDDEN: [502, 'API 권한이 없습니다(403).', '앱 권한(scope) 승인 상태 또는 해당 모델/엔드포인트 접근 권한을 확인하세요.'],
  PROVIDER_ENDPOINT_NOT_FOUND: [502, 'API 엔드포인트를 찾을 수 없습니다(404).', '운영자 설정에서 엔드포인트 경로를 최신 문서 기준으로 수정하세요. 모델이 종료되었을 수도 있습니다.'],
  PROVIDER_RATE_LIMITED: [502, 'API 사용 한도를 초과했습니다(429).', '잠시 후 다시 시도하거나 요금제 한도를 확인하세요.'],
  PROVIDER_UNAVAILABLE: [502, 'API 제공업체 서버 오류입니다(5xx).', '공급자 상태 페이지를 확인하고 잠시 후 다시 시도하세요. 제출된 작업은 상태 조회를 우선합니다.'],
  PROVIDER_NETWORK: [502, 'API 서버에 연결할 수 없습니다(네트워크 오류).', '서버의 외부 네트워크 허용 목록·프록시·DNS 설정을 확인하세요.'],
  PROVIDER_TIMEOUT: [504, 'API 응답 시간이 초과되었습니다.', '잠시 후 다시 시도하세요. 유료 작업은 자동 재전송하지 않고 상태를 먼저 조회합니다.'],
  PROVIDER_BAD_RESPONSE: [502, 'API 응답 형식이 예상과 다릅니다.', '공급자 API 변경 여부를 확인하세요. 원시 응답은 운영자 오류 로그에 기록됩니다.'],

  // 수집
  COLLECT_NO_PROVIDER: [400, '인기 게시물을 수집할 데이터 공급자가 연결되어 있지 않습니다.', 'API 연결에서 TikHub 또는 Threads(키워드 검색 권한 포함)를 연결하세요.'],
  COLLECT_ALREADY_RUNNING: [409, '이미 수집이 진행 중입니다.', '진행 중인 수집이 끝난 뒤 다시 시도하세요.'],
  POST_URL_INVALID: [400, 'Threads 게시물 주소 형식이 아닙니다.', 'https://www.threads.com/@계정/post/코드 형식의 주소를 입력하세요.'],

  // 쿠팡
  COUPANG_NO_RESULT: [404, '쿠팡에서 검색 결과가 없습니다.', '브랜드·모델명 중심으로 검색어를 수정하세요.'],
  COUPANG_NO_PRODUCT_VIEW: [400, '쿠팡 상품 사진에 상품의 실제 모습이 보이지 않아요.', '상자·포장 사진만 있는 상품은 진행할 수 없어요. 다른 후보를 고르거나 다른 검색어로 찾아 보세요.'],
  MATCH_NOT_SAME: [400, '동일 상품으로 확인되지 않은 후보입니다.', '브랜드·모델·규격·색상이 모두 일치하는 후보를 선택하세요. 유사 상품은 연결할 수 없습니다.'],
  COUPANG_LINK_REFUSED: [422, '쿠팡이 이 상품의 파트너스 링크 변환을 거부했어요(url convert failed).', '판매 중지·품절이거나 파트너스 홍보가 막힌 상품일 수 있어요. 쿠팡 매칭에서 다시 검색해 같은 상품의 다른 판매 상품을 고르세요.'],
  AFFILIATE_LINK_MISMATCH: [502, '생성된 파트너스 링크가 선택한 상품으로 연결되지 않습니다.', '상품을 다시 선택하거나 쿠팡 상품 URL을 확인하세요.'],

  // 소재
  ASSET_TOO_LARGE: [413, '파일 용량이 너무 큽니다.', '200MB 이하의 파일을 업로드하세요.'],
  ASSET_UNSUPPORTED: [415, '지원하지 않는 파일 형식입니다.', 'JPG/PNG/WEBP 이미지 또는 MP4/MOV/WEBM 영상을 사용하세요.'],
  ASSET_DUPLICATE: [409, '이미 등록된 동일 파일입니다.', '기존 소재를 사용하세요.'],
  IMAGE_CONVERT_FAILED: [500, '사진을 Threads용 JPEG로 바꾸지 못했습니다.', '원본 다시 가져오기를 눌러 보거나, 사진을 저장해 직접 올려 주세요.'],
  IMAGE_URL_FETCH_FAILED: [502, '이미지/영상 URL에 접근할 수 없습니다.', 'URL이 공개되어 있는지 확인하거나 파일을 직접 업로드하세요.'],
  ASSETS_INSUFFICIENT: [400, '상품 이미지가 부족합니다.', '상품 전체 외형이 보이는 이미지를 1장 이상 확보하고 사용 권한을 확인하세요.'],
  RIGHTS_UNVERIFIED: [400, '사용 권한이 확인되지 않은 소재가 포함되어 있습니다.', '소재 수집 단계에서 권리 상태를 확인한 소재만 사용할 수 있습니다.'],

  // 제작
  GEMINI_SCHEMA_INVALID: [502, 'Gemini 분석 결과가 필수 구조를 충족하지 않아 실행하지 않았습니다.', '분석을 다시 실행하세요. 반복되면 분석 모델 설정을 확인하세요.'],
  ANALYSIS_REQUIRED: [400, '촬영 분석이 끝나야 AI 콘텐츠를 만들 수 있어요.', '위 “자동 준비”의 촬영 분석이 완료될 때까지 기다리거나, 자세히 보기에서 “원문 분석하기”를 눌러 주세요. (Gemini 연결과 원문 이미지가 필요해요)'],
  PRICING_UNVERIFIED: [400, '모델 가격 정보가 확인되지 않아 유료 호출을 승인할 수 없습니다.', '운영자 관리 > AI 제작 설정에서 현재 공식 단가를 확인·저장하세요.'],
  MODEL_DISABLED: [400, '선택한 모델이 비활성화되어 있습니다.', '운영자 설정에서 모델을 활성화하거나 다른 모델을 선택하세요.'],
  UNSUPPORTED_SPEC: [400, '모델이 지원하지 않는 영상 규격입니다.', '지원되는 길이·해상도로 변경하세요.'],
  BUDGET_EXCEEDED: [400, '예상 제작비가 제작 1건당 상한을 초과합니다.', '480p 또는 더 짧은 AI 생성 구간, 기존 영상·이미지 모션 혼합, AI 이미지 수량 감소를 선택하세요.'],
  REAL_VIDEO_MISSING: [400, '현재 상품의 실제 사용 영상이 확보되지 않았습니다.', 'AI 외관 소개 영상으로 제작하거나 기존 이미지를 활용할 수 있습니다. 콘텐츠 수집 단계에서 영상을 추가할 수도 있습니다.'],
  NO_OPTION_RESULT: [400, '선택한 제작 방식으로 결과를 만들 수 없습니다.', '표시된 대체 방안을 선택하세요.'],
  JOB_NOT_RETRYABLE: [400, '재생성할 수 없는 작업 상태입니다.', '실패한 장면이 있고 남은 예산이 충분할 때만 재생성할 수 있습니다.'],
  SUBMIT_UNKNOWN: [502, '유료 요청 제출 결과를 확인할 수 없습니다.', '중복 과금을 막기 위해 자동 재전송하지 않았습니다. 공급자 대시보드에서 요청을 확인한 뒤 운영자가 정산하세요.'],
  GENERATION_FAILED: [502, 'AI 생성 작업이 실패했습니다.', '오류 원인을 확인하고 남은 예산 내에서 재생성하거나 기존 소재를 활용하세요.'],
  DOWNLOAD_FAILED: [502, '생성 결과물 다운로드에 실패했습니다.', '결과물 URL이 만료되기 전에 다시 시도하세요. 재생성하지 않고 다운로드만 재시도합니다.'],
  FFMPEG_MISSING: [500, '서버에서 FFmpeg를 실행할 수 없습니다.', '서버에 FFmpeg를 설치하거나 FFMPEG_PATH 환경변수를 설정하세요.'],
  ENCODE_FAILED: [500, '영상 생성은 완료되었지만 편집 처리 중 오류가 발생했습니다.', '기존 생성 영상으로 편집을 다시 시도할 수 있습니다(재생성 비용 없음).'],
  FILE_CORRUPT: [500, '영상 파일이 손상되었습니다.', '편집을 다시 실행하거나 해당 소재를 제외하세요.'],
  QA_FAILED: [400, '품질 검수에서 게시 불가로 판정되었습니다.', '불합격 사유를 확인하고 재생성·기존 소재 사용·제외 중 선택하세요.'],

  // 게시
  MEDIA_URL_NOT_PUBLIC: [400, 'Threads 서버가 접근할 수 있는 공개 HTTPS 미디어 주소가 설정되어 있지 않습니다.', '운영자가 PUBLIC_BASE_URL 환경변수에 https 주소를 설정해야 합니다.'],
  POST_TEXT_INVALID: [400, '게시글 형식이 올바르지 않습니다.', '본문 500자 이하, 광고 고지 포함 여부를 확인하세요.'],
  DISCLOSURE_MISSING: [400, '경제적 이해관계(광고) 고지 문구가 없습니다.', '본문 또는 댓글에 쿠팡파트너스 고지 문구를 포함하세요.'],
  FAKE_REVIEW_RISK: [400, '실제 사용하지 않은 상품을 직접 사용한 후기처럼 표현한 문구가 있습니다.', '표시된 문구를 수정하거나, 실제 사용한 경우 “실사용 확인”을 체크하세요.'],
  PUBLISH_FAILED: [502, 'Threads 게시에 실패했습니다.', '실패 원인을 확인한 뒤 재시도하세요. 이미 만든 컨테이너를 재사용하여 중복 게시를 막습니다.'],
  CAROUSEL_LIMIT: [400, '캐러셀은 2~20개의 미디어만 지원합니다.', '게시 포함 소재 수를 조정하세요.'],
  ALREADY_PUBLISHED: [409, '이미 게시된 콘텐츠입니다.', '중복 게시는 허용되지 않습니다.'],
};

class AppError extends Error {
  constructor(code, opts = {}) {
    const def = CATALOG[code] || [500, '알 수 없는 오류가 발생했습니다.', '운영자 오류 로그를 확인하세요.'];
    super(opts.message || def[1]);
    this.code = code;
    this.status = opts.status || def[0];
    this.hint = opts.hint || def[2];
    this.detail = opts.detail; // 공급자 원시 메시지 (비밀값 제거 후)
    this.provider = opts.provider;
    this.fields = opts.fields;
    this.alternatives = opts.alternatives;
  }
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      hint: this.hint,
      detail: this.detail,
      provider: this.provider,
      fields: this.fields,
      alternatives: this.alternatives,
    };
  }
}

/** 비밀값으로 보이는 문자열 제거 */
function scrub(s) {
  if (s == null) return s;
  return String(s)
    .replace(/(key|token|secret|authorization|access_token)(["'\s:=]+)([A-Za-z0-9._\-]{8,})/gi, '$1$2***')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer ***')
    .slice(0, 1000);
}

module.exports = { AppError, CATALOG, scrub };
