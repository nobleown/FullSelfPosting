-- 영상 무음 선택 (2026-12-19 사용자 요청)
-- 기존 무음 기본값 폐기: 영상은 기본적으로 원래 소리를 유지하고,
-- 예약마다 '무음'을 체크했을 때만 무음 사본으로 게시한다 (BGM 도 넣지 않음).
--   mute = 0 (기본) 원래 소리 유지 · 1 무음으로 게시
ALTER TABLE publication_jobs ADD COLUMN mute INTEGER NOT NULL DEFAULT 0;
