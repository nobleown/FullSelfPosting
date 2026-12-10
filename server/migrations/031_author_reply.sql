-- 인기 쇼핑 글 작성자가 직접 단 첫 댓글 (발굴 단계에서 이미 받아 오는 댓글에서 골라 둠, 추가 호출 없음) → 첫 댓글 쓰기 흐름 학습
ALTER TABLE threads_posts ADD COLUMN author_reply TEXT;
