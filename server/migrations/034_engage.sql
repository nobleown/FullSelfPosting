-- 잠재고객 소통 (2026-12-14): 계정별 설정 + 찾은 게시물·맞춤 댓글 목록
CREATE TABLE IF NOT EXISTS engage_settings (
  account_id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'review',          -- review = 승인한 댓글만 등록, auto = 검사를 통과한 댓글을 자동 등록
  daily_comments INTEGER NOT NULL DEFAULT 12,   -- 24시간 안에 등록할 댓글 수 (상한: 공식 한도의 70%)
  start_hour INTEGER NOT NULL DEFAULT 9,        -- 활동 시간(KST)
  end_hour INTEGER NOT NULL DEFAULT 23,
  keywords TEXT NOT NULL DEFAULT '[]',          -- 찾을 관심사(비우면 기본 목록)
  tone TEXT NOT NULL DEFAULT 'polite',
  paused_until TEXT,                            -- 오류·한도 신호가 있으면 잠시 멈춤
  pause_reason TEXT,
  fail_streak INTEGER NOT NULL DEFAULT 0,
  finds_day TEXT,                               -- 오늘(KST) 탐색 횟수 (유료 검색 보호)
  finds_today INTEGER NOT NULL DEFAULT 0,
  last_find_at TEXT,
  last_post_at TEXT,
  next_post_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS engage_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  source TEXT NOT NULL DEFAULT 'tikhub',        -- threads(공식 검색: 바로 댓글 등록 가능) | tikhub(찾기만 · 직접 등록)
  remote_id TEXT NOT NULL,
  graph_id TEXT,                                -- 공식 API 게시물 ID (있어야 댓글을 API로 등록)
  url TEXT,
  username TEXT,
  text TEXT,
  post_time TEXT,
  like_count INTEGER,
  reply_count INTEGER,
  fit INTEGER,                                  -- 구매 관심도·대화 적합도 0~100
  category TEXT,
  reason TEXT,
  comment_text TEXT,
  comment_by TEXT,
  status TEXT NOT NULL DEFAULT 'new',           -- new | drafted | approved | posted | skipped | failed
  container_id TEXT,
  reply_id TEXT,
  manual INTEGER NOT NULL DEFAULT 0,            -- 사용자가 직접 등록했다고 표시
  sent_at TEXT,
  tries INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, remote_id)
);
CREATE INDEX IF NOT EXISTS idx_engage_items_acc ON engage_items(account_id, status);
CREATE INDEX IF NOT EXISTS idx_engage_items_sent ON engage_items(account_id, sent_at);
CREATE INDEX IF NOT EXISTS idx_engage_items_user ON engage_items(account_id, username, created_at);
