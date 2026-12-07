-- 첫 줄 후킹 분석 캐시: 최근 수집한 Threads 인기 쇼핑 글(좋아요·댓글·리포스트·인용·공유 가중)의 후킹 유형·기법 (회원별, 하루 1번 갱신)
CREATE TABLE IF NOT EXISTS hook_insights (
  owner_id INTEGER PRIMARY KEY,
  data TEXT NOT NULL DEFAULT '{}',
  posts INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  updated_at TEXT NOT NULL
);
