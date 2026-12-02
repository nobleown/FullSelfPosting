-- 상품 발굴: 큐레이터 계정 추적 + 해외(도우인·샤오홍슈) 선행 신호 + 상품 단위 점수(유니크·트렌드·니즈·관심)
CREATE TABLE IF NOT EXISTS watch_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  platform TEXT NOT NULL,                 -- threads | instagram
  username TEXT NOT NULL,
  user_id TEXT,                           -- 플랫폼 사용자 ID (Threads 글 조회에 필요)
  follower_count INTEGER,
  follower_checked_at TEXT,
  source TEXT NOT NULL DEFAULT 'auto',    -- auto(자동 추가) | manual(직접 추가)
  active INTEGER NOT NULL DEFAULT 1,
  hits INTEGER NOT NULL DEFAULT 0,        -- 발굴 상품의 근거가 된 글 수
  median_eng REAL,                        -- 이 계정 평소 반응 (기준선)
  last_fetched_at TEXT,
  last_error TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(owner_id, platform, username)
);

ALTER TABLE threads_posts ADD COLUMN origin TEXT;               -- search | watch | overseas
ALTER TABLE threads_posts ADD COLUMN follower_count INTEGER;
ALTER TABLE threads_posts ADD COLUMN save_count INTEGER;        -- 저장·찜 (도우인 收藏)
ALTER TABLE threads_posts ADD COLUMN share_count INTEGER;
ALTER TABLE threads_posts ADD COLUMN intent_count INTEGER;      -- 구매 의도 댓글 수
ALTER TABLE threads_posts ADD COLUMN comments_checked INTEGER;  -- 확인한 댓글 수
ALTER TABLE threads_posts ADD COLUMN comments_checked_at TEXT;
ALTER TABLE threads_posts ADD COLUMN intent_samples TEXT;
ALTER TABLE threads_posts ADD COLUMN discovery_id INTEGER;
ALTER TABLE threads_posts ADD COLUMN identified_at TEXT;
CREATE INDEX IF NOT EXISTS idx_threads_posts_discovery ON threads_posts(owner_id, discovery_id);
CREATE INDEX IF NOT EXISTS idx_threads_posts_ident ON threads_posts(owner_id, identified_at);

CREATE TABLE IF NOT EXISTS discovery_products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  category TEXT,
  brand TEXT,
  model TEXT,
  feature TEXT,
  novelty INTEGER,
  novelty_reason TEXT,
  commodity INTEGER NOT NULL DEFAULT 0,
  image_url TEXT,
  search_query TEXT,
  first_seen_at TEXT,
  last_seen_at TEXT,
  metrics TEXT NOT NULL DEFAULT '{}',
  scores TEXT NOT NULL DEFAULT '{}',
  total_score REAL NOT NULL DEFAULT 0,
  qualified INTEGER NOT NULL DEFAULT 0,
  stage TEXT,
  reasons TEXT NOT NULL DEFAULT '[]',
  coupang_status TEXT NOT NULL DEFAULT 'unchecked',
  coupang TEXT,
  coupang_checked_at TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  product_id INTEGER,
  recommended_on TEXT,
  scored_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(owner_id, name_key)
);
CREATE INDEX IF NOT EXISTS idx_discovery_rank ON discovery_products(owner_id, status, total_score);
CREATE INDEX IF NOT EXISTS idx_discovery_day ON discovery_products(owner_id, recommended_on);

CREATE TABLE IF NOT EXISTS discovery_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  trigger TEXT NOT NULL DEFAULT 'schedule',
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT,
  stats TEXT NOT NULL DEFAULT '{}',
  errors TEXT NOT NULL DEFAULT '[]'
);
