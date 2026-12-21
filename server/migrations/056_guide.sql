-- 제작 가이드: 운영자가 수정 가능한 단일 문서 (말랑이·찰떡이가 작업 전 공통으로 읽는 최신 규칙)
CREATE TABLE IF NOT EXISTS guide_docs (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by INTEGER
);
