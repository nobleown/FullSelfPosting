-- 인기 글 사진에 상품 실물이 보이는지 (visible / packaging / unclear / no_image / unavailable, NULL = 아직 확인 전)
-- 상자·포장만 보여 상품 모습을 알 수 없는 글은 핫 TOP5·인기 탭 추천에서 제외한다.
ALTER TABLE threads_posts ADD COLUMN product_view TEXT;
UPDATE threads_posts SET product_view = 'no_image' WHERE media IS NULL OR media = '[]';
CREATE INDEX IF NOT EXISTS idx_threads_posts_view ON threads_posts(owner_id, product_view);
