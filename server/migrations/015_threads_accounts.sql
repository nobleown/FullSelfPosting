-- 로그인 1개에서 Threads 계정 여러 개 관리 + 자동 일상글
CREATE TABLE IF NOT EXISTS threads_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  label TEXT,
  username TEXT,
  threads_user_id TEXT,
  enc_secret TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'untested',
  last_error_code TEXT,
  last_error_message TEXT,
  last_tested_at TEXT,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_threads_accounts_owner ON threads_accounts(owner_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_threads_accounts_user ON threads_accounts(owner_id, threads_user_id) WHERE threads_user_id IS NOT NULL;

-- 기존에 연결한 Threads 토큰을 첫 번째(기본) 계정으로 옮김
INSERT INTO threads_accounts (owner_id, username, threads_user_id, enc_secret, meta, status, last_tested_at, is_default)
  SELECT owner_id, json_extract(meta, '$.username'), json_extract(meta, '$.threads_user_id'), enc_secret, meta, status, last_tested_at, 1
  FROM credentials WHERE provider = 'threads' AND owner_id > 0;
-- 운영자 공용(owner 0)으로 저장된 토큰은 본인 토큰이 없는 운영자 계정으로
INSERT INTO threads_accounts (owner_id, username, threads_user_id, enc_secret, meta, status, last_tested_at, is_default)
  SELECT u.id, json_extract(c.meta, '$.username'), json_extract(c.meta, '$.threads_user_id'), c.enc_secret, c.meta, c.status, c.last_tested_at, 1
  FROM credentials c JOIN users u ON u.role = 'admin'
  WHERE c.provider = 'threads' AND c.owner_id = 0 AND NOT EXISTS (SELECT 1 FROM threads_accounts t WHERE t.owner_id = u.id);

ALTER TABLE publication_jobs ADD COLUMN account_id INTEGER;
UPDATE publication_jobs SET account_id = (SELECT t.id FROM threads_accounts t WHERE t.owner_id = publication_jobs.owner_id AND t.is_default = 1 LIMIT 1);

-- 자동 일상글: 계정별 요일·시간 스케줄
CREATE TABLE IF NOT EXISTS daily_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  name TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  days TEXT NOT NULL DEFAULT '[1,2,3,4,5]',      -- 0=일 ~ 6=토 (KST)
  times TEXT NOT NULL DEFAULT '["12:30"]',       -- KST HH:MM, 여러 개 가능
  jitter_min INTEGER NOT NULL DEFAULT 15,        -- 매번 같은 분에 올라가지 않게 ±분
  persona TEXT,                                  -- 계정 캐릭터 (예: 30대 직장인 자취러)
  topics TEXT NOT NULL DEFAULT '[]',             -- 주제 풀
  tone TEXT NOT NULL DEFAULT 'casual',
  mode TEXT NOT NULL DEFAULT 'auto',             -- auto = 바로 발행 / review = 승인 후 발행
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS daily_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  schedule_id INTEGER,
  account_id INTEGER NOT NULL,
  run_key TEXT UNIQUE,                           -- 스케줄·날짜·시간 슬롯 (중복 생성 방지)
  topic TEXT,
  post_text TEXT,
  status TEXT NOT NULL DEFAULT 'pending',        -- pending/generating/review/scheduled/publishing/published/failed/verify_needed/skipped/cancelled
  scheduled_at TEXT NOT NULL,
  container_id TEXT,
  platform_post_id TEXT,
  permalink TEXT,
  published_at TEXT,
  generated_by TEXT,
  cost_krw INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  lock_until TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_daily_posts_due ON daily_posts(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_daily_posts_owner ON daily_posts(owner_id, account_id, created_at);
