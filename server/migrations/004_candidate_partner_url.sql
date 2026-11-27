-- 후보 상품별 쿠팡파트너스 단축 링크 캐시 ("쿠팡 ↗" 버튼이 파트너스 링크로 열리도록)
ALTER TABLE coupang_candidates ADD COLUMN partner_url TEXT;
