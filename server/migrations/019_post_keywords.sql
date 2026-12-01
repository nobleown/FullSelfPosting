-- 게시물이 소개하는 상품 키워드 (AI 분류 때 함께 추출, 예: ["오일스프레이","주방용품"]) — 트렌드 키워드 집계용
ALTER TABLE threads_posts ADD COLUMN keywords TEXT;
