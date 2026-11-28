-- 쿠팡 후보 대표 사진에 상품 실물이 보이는지 (visible / packaging / unclear / no_image / unavailable, NULL = 확인 전)
-- 상자 모습이면 그 상품은 선택할 수 없고 다음 단계로 넘어가지 않는다.
ALTER TABLE coupang_candidates ADD COLUMN image_view TEXT;
