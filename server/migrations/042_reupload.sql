-- 삭제 후 다시 올리기 (2026-12-15)
-- replaced: 예전 게시물 기록 JSON 배열 [{ at, post_id, comment_id, permalink, published_at, deleted_at, deleted_by, prev }]
--   마지막 항목의 deleted_at 이 비어 있으면 "새 글을 올리기 전에 지울 예전 게시물"
-- platform_posts.media_asset_ids / post_text / scheduled_at: 인스타그램·페이스북만 다시 올릴 때 쓰는 값 (NULL = Threads 예약 값)
ALTER TABLE publication_jobs ADD COLUMN replaced TEXT;
ALTER TABLE platform_posts ADD COLUMN replaced TEXT;
ALTER TABLE platform_posts ADD COLUMN media_asset_ids TEXT;
ALTER TABLE platform_posts ADD COLUMN post_text TEXT;
ALTER TABLE platform_posts ADD COLUMN scheduled_at TEXT;
