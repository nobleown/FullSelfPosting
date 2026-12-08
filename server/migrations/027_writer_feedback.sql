-- 본문 작성 학습 데이터: 사용자가 고른 후보(pick)·직접 고친 본문(edit)·다시 만들기로 넘긴 본문(regen)
CREATE TABLE IF NOT EXISTS writer_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  product_id INTEGER,
  kind TEXT NOT NULL,            -- pick | edit | regen
  before_text TEXT,
  after_text TEXT,
  score INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_writer_feedback_owner ON writer_feedback(owner_id, created_at);
