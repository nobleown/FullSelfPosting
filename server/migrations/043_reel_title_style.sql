-- 릴스 첫 1초 타이틀 스타일 (2026-12-15): JSON { pos: top|center|bottom, color: white|yellow|black|red|blue, font: round|bold }
-- NULL = 인스타그램 계정에 마지막으로 쓴 스타일(settings.reel_title_style) → 기본 (중앙·흰 글씨 검은 윤곽·둥근체)
ALTER TABLE platform_posts ADD COLUMN video_title_style TEXT;
