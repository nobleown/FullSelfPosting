-- 인스타그램 릴스 첫 1초 타이틀 (2026-12-15 사용자 요청): NULL = 자동(AI가 지은 타이틀 → 본문 첫 줄 → 상품명), '' = 넣지 않음
ALTER TABLE platform_posts ADD COLUMN video_title TEXT;
