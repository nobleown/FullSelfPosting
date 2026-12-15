-- 인포크(프로필링크) 목록 제목: 사람들이 찾기 쉬운 제품 특징 제목 (2026-12-15)
-- link_title_source: ai(자동으로 지음) · name(상품명으로 대신) · user(직접 고침)
ALTER TABLE platform_posts ADD COLUMN link_title TEXT;
ALTER TABLE platform_posts ADD COLUMN link_title_source TEXT;
