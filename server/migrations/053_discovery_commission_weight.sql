-- 상품 발굴 예상 수수료 가중치 (2026-12-21 사용자 지시)
-- 쿠팡파트너스 기본 수수료는 결제금액의 약 3%라 저가 상품은 건당 수수료가 작다.
-- 수익권을 3만~8만원대로 바꾸고, 1만원 미만을 강하게 감점한다.
-- 설정이 DB에 저장돼 있으면 기본값 변경만으로는 반영되지 않으므로 저장된 값도 함께 바꾼다.
UPDATE settings
 SET value = json_set(value,
   '$.min_recommended_price', 10000,
   '$.sweet_spot_min', 30000,
   '$.sweet_spot_max', 80000)
 WHERE key = 'discovery';
