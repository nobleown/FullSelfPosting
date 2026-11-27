-- 게시물이 실제 "상품"을 소개하는지 분류 (product / service / education / other / service_hint)
-- service_hint = 키워드로 1차 추정, AI 분류로 최종 확정
ALTER TABLE threads_posts ADD COLUMN item_type TEXT;
