-- 인기 쇼핑 게시물 출처: threads | instagram
ALTER TABLE threads_posts ADD COLUMN platform TEXT NOT NULL DEFAULT 'threads';
ALTER TABLE threads_posts ADD COLUMN view_count INTEGER;
CREATE INDEX IF NOT EXISTS idx_threads_posts_platform ON threads_posts(owner_id, platform);
