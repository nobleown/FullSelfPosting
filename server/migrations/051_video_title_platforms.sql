-- 플랫폼별 영상 타이틀 ON/OFF (2026-12-18 사용자 요청)
-- 예약마다 스레드·인스타그램·페이스북에 영상 타이틀 글자를 넣을지 따로 정한다.
--   JSON {"threads":true,"instagram":true,"facebook":true}
--   NULL = 예전 예약 (세 플랫폼 모두 넣음) → 기존 동작 그대로
-- 타이틀을 끈 플랫폼은 타이틀 없이 BGM 만 입힌 사본(또는 BGM 도 없으면 원본 영상)으로 게시한다.
ALTER TABLE publication_jobs ADD COLUMN video_title_platforms TEXT;
