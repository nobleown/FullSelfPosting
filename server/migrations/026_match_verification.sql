-- 샤오홍슈·도우인 → 쿠팡 매칭 고도화
--   match_class: EXACT_VERIFIED(같은 상품 확인) / EXACT_UNCERTAIN(같아 보이나 근거 부족) / SIMILAR(비슷한 상품) / REJECTED(제외)
--   match_detail: 항목별 판정(외형·구조·기능·브랜드/모델·규격), 일치도·확인율, 일치/차이/확인 불가 특징, 증거 (JSON)
--   search_path: IMAGE_REVERSE / WEB_TEXT / PARTNERS_EXACT_TITLE / PARTNERS_FEATURES / VERIFIED_DEEPLINK / MANUAL_URL
--   title_source: partners_api(쿠팡파트너스 응답) / coupang_page(쿠팡 상품 페이지) / web_page_title(역검색·웹 검색 결과 제목)
--   affiliate_status: VERIFIED(파트너스 API가 준 링크) / UNAVAILABLE / NOT_CHECKED / ERROR
ALTER TABLE coupang_candidates ADD COLUMN match_class TEXT;
ALTER TABLE coupang_candidates ADD COLUMN match_detail TEXT;
ALTER TABLE coupang_candidates ADD COLUMN search_path TEXT;
ALTER TABLE coupang_candidates ADD COLUMN title_source TEXT;
ALTER TABLE coupang_candidates ADD COLUMN affiliate_status TEXT;
ALTER TABLE coupang_candidates ADD COLUMN item_id TEXT;
ALTER TABLE coupang_candidates ADD COLUMN vendor_item_id TEXT;

-- 이미지 역검색 결과 캐시 (같은 사진을 같은 공급자로 다시 검색하지 않음)
CREATE TABLE IF NOT EXISTS reverse_search_cache (
  provider TEXT NOT NULL,
  image_hash TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (provider, image_hash)
);

-- 쿠팡파트너스 상품 검색 결과 캐시 (시간당 호출 제한 보호)
CREATE TABLE IF NOT EXISTS coupang_search_cache (
  keyword TEXT PRIMARY KEY,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
