-- 영상 타이틀: 스레드·페이스북·인스타그램 공통, 영상 내내 (2026-12-16 사용자 요청)
-- 예약(publication_jobs)에 직접 쓴 타이틀·스타일. 인스타그램 예약 줄(platform_posts.video_title, 041·043)은 그 플랫폼만의 직접 지정으로 남는다.
-- video_title: NULL = 자동(AI가 지은 후킹 타이틀 → 인스타그램 본문 첫 줄 → 상품명), '' = 넣지 않음
ALTER TABLE publication_jobs ADD COLUMN video_title TEXT;
-- video_title_style: JSON { pos: top|center|bottom, color: white|black|blue|yellow|red|sky, font: round|bold }
-- NULL = 인스타그램 계정에 마지막으로 쓴 스타일 → 기본 (중앙·흰 글씨 검은 윤곽·둥근체)
ALTER TABLE publication_jobs ADD COLUMN video_title_style TEXT;
