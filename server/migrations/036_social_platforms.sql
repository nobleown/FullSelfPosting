-- 인스타그램·페이스북 동시 게시 (2026-12-15)
-- 계정: 인스타그램 프로페셔널 계정(Instagram 로그인 토큰) · 페이스북 페이지(페이지 토큰). 토큰은 암호화 저장.
CREATE TABLE IF NOT EXISTS social_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  platform TEXT NOT NULL,                 -- instagram | facebook
  external_id TEXT NOT NULL,              -- 인스타그램 사용자 ID · 페이스북 페이지 ID
  username TEXT,                          -- 인스타그램 아이디 (페이스북은 없음)
  name TEXT,                              -- 표시 이름 · 페이지 이름
  label TEXT,
  enc_secret TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  settings TEXT NOT NULL DEFAULT '{}',    -- 인스타그램: DM 키워드·바로가기 계정·다음 프로필링크 번호·고정 문구
  status TEXT NOT NULL DEFAULT 'connected',
  is_default INTEGER NOT NULL DEFAULT 0,
  last_tested_at TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_social_accounts ON social_accounts(owner_id, platform, external_id);

-- Threads 예약과 같은 미디어·같은 시간에 함께 올리는 인스타그램·페이스북 게시
CREATE TABLE IF NOT EXISTS platform_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  publication_id INTEGER NOT NULL,        -- 함께 올리는 Threads 예약 (미디어·예약 시간·쿠팡 링크를 그대로 씀)
  product_id INTEGER NOT NULL,
  platform TEXT NOT NULL,                 -- instagram | facebook
  account_id INTEGER NOT NULL,            -- social_accounts.id
  caption TEXT,                           -- 인스타그램 본문 (페이스북은 Threads 본문을 그대로 씀)
  comment_text TEXT,                      -- 인스타그램 고정 댓글 (페이스북은 Threads 댓글을 그대로 씀)
  link_no INTEGER,                        -- 인스타그램 프로필링크(인포크) 번호
  status TEXT NOT NULL DEFAULT 'scheduled', -- scheduled | publishing | waiting_media | published | comment_failed | failed | verify_needed | cancelled
  containers TEXT NOT NULL DEFAULT '{}',
  platform_post_id TEXT,
  permalink TEXT,
  comment_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lock_until TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  published_at TEXT,
  inpock_status TEXT,                     -- 인스타그램 프로필링크(인포크) 등록: todo | done | cancelled
  inpock_done_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(publication_id, platform)
);
CREATE INDEX IF NOT EXISTS idx_platform_posts_status ON platform_posts(status);
CREATE INDEX IF NOT EXISTS idx_platform_posts_owner ON platform_posts(owner_id, publication_id);

-- 인스타그램 쇼핑 게시물 본문 트렌드 분석 (회원마다 1개, 12시간마다 새로)
CREATE TABLE IF NOT EXISTS ig_caption_briefs (
  owner_id INTEGER PRIMARY KEY,
  brief TEXT NOT NULL,
  sample_count INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  updated_at TEXT NOT NULL
);
