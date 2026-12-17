-- 영상 BGM 직접 고르기 (2026-12-17 사용자 요청)
-- 예약마다 이 영상의 BGM 을 어떻게 할지 남긴다.
--   auto = AI 가 상품·영상 분위기에 맞는 곡을 자동 선택 (기본값, 예전과 같음)
--   pick = 사용자가 직접 고른 곡 (bgm_track_id)
--   none = 이 영상에는 BGM 을 넣지 않음
ALTER TABLE publication_jobs ADD COLUMN bgm_mode TEXT NOT NULL DEFAULT 'auto';
