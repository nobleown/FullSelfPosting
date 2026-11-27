-- THREAD AUTOPILOT 초기 스키마 (작업지시서 제20장 권장 구조 기반)
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  features TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  ip TEXT, ua TEXT
);

CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- owner_id = 0 : 운영자가 등록한 공용 연결
CREATE TABLE IF NOT EXISTS credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL DEFAULT 0,
  provider TEXT NOT NULL,
  enc_secret TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'untested',
  last_tested_at TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(owner_id, provider)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by INTEGER
);

CREATE TABLE IF NOT EXISTS collection_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  keywords TEXT NOT NULL DEFAULT '[]',
  fetched_count INTEGER NOT NULL DEFAULT 0,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  rejection_summary TEXT NOT NULL DEFAULT '{}',
  error_code TEXT, error_message TEXT,
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS threads_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  remote_id TEXT NOT NULL,
  shortcode TEXT,
  url TEXT,
  username TEXT,
  text TEXT,
  media TEXT NOT NULL DEFAULT '[]',
  posted_at TEXT,
  observed_at TEXT NOT NULL,
  like_count INTEGER, reply_count INTEGER, repost_count INTEGER, quote_count INTEGER,
  metrics_source TEXT,
  provider TEXT NOT NULL,
  run_id INTEGER,
  is_shopping INTEGER NOT NULL DEFAULT 0,
  shopping_signals TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  reject_reasons TEXT NOT NULL DEFAULT '[]',
  hidden INTEGER NOT NULL DEFAULT 0,
  UNIQUE(owner_id, remote_id)
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  source_post_id INTEGER,
  title TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'match',
  attributes TEXT NOT NULL DEFAULT '{}',
  match_status TEXT NOT NULL DEFAULT 'none',
  matched_candidate_id INTEGER,
  affiliate TEXT NOT NULL DEFAULT '{}',
  options TEXT NOT NULL DEFAULT '{}',
  draft TEXT NOT NULL DEFAULT '{}',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS coupang_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  coupang_product_id TEXT NOT NULL,
  name TEXT NOT NULL,
  price INTEGER,
  image TEXT,
  url TEXT,
  is_rocket INTEGER,
  score INTEGER NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL DEFAULT 'unchecked',
  evidence TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(product_id, coupang_product_id)
);

CREATE TABLE IF NOT EXISTS product_analysis (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  analysis_model TEXT NOT NULL,
  analysis_version TEXT NOT NULL,
  verified_features TEXT NOT NULL DEFAULT '[]',
  unverified_features TEXT NOT NULL DEFAULT '[]',
  generation_risk_level TEXT,
  recommended_templates TEXT NOT NULL DEFAULT '[]',
  allowed_actions TEXT NOT NULL DEFAULT '[]',
  prohibited_actions TEXT NOT NULL DEFAULT '[]',
  analysis_json TEXT NOT NULL,
  cost_krw INTEGER NOT NULL DEFAULT 0,
  attributed_job_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS shooting_templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '[]',
  excluded_types TEXT NOT NULL DEFAULT '[]',
  template_version INTEGER NOT NULL DEFAULT 1,
  prompt TEXT NOT NULL,
  video_prompt TEXT NOT NULL,
  camera_config TEXT NOT NULL DEFAULT '{}',
  lighting_config TEXT NOT NULL DEFAULT '{}',
  background_config TEXT NOT NULL DEFAULT '{}',
  hands INTEGER NOT NULL DEFAULT 1,
  allowed_actions TEXT NOT NULL DEFAULT '[]',
  prohibited_actions TEXT NOT NULL DEFAULT '[]',
  default_duration INTEGER NOT NULL DEFAULT 5,
  recommended_model TEXT,
  risk_level TEXT NOT NULL DEFAULT 'low',
  prefers_real_video INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS media_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
  job_id INTEGER,
  asset_type TEXT NOT NULL CHECK (asset_type IN ('image','video')),
  kind TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_url TEXT,
  storage_key TEXT NOT NULL,
  mime TEXT,
  size_bytes INTEGER,
  file_hash TEXT NOT NULL,
  dhash TEXT,
  rights_status TEXT NOT NULL DEFAULT 'unverified',
  rights_note TEXT,
  ai_generated INTEGER NOT NULL DEFAULT 0,
  generation_model TEXT,
  width INTEGER, height INTEGER, fps REAL, duration REAL,
  source_width INTEGER, source_height INTEGER, source_fps REAL,
  quality_score INTEGER,
  validation_status TEXT NOT NULL DEFAULT 'unchecked',
  include_in_post INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_cover INTEGER NOT NULL DEFAULT 0,
  trim_start REAL, trim_end REAL,
  cost_krw INTEGER NOT NULL DEFAULT 0,
  thumb_key TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_assets_product ON media_assets(product_id, deleted_at);

CREATE TABLE IF NOT EXISTS generation_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  generation_options TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT '{}',
  job_type TEXT NOT NULL DEFAULT 'production',
  job_status TEXT NOT NULL DEFAULT 'queued',
  selected_model TEXT,
  reference_asset_id INTEGER,
  template_id TEXT,
  prompt_version TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  budget_cap_krw INTEGER NOT NULL,
  estimated_cost INTEGER NOT NULL DEFAULT 0,
  actual_cost INTEGER NOT NULL DEFAULT 0,
  billing_status TEXT NOT NULL DEFAULT 'none',
  error_code TEXT, error_message TEXT,
  outcomes TEXT NOT NULL DEFAULT '{}',
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  lock_until TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS generation_scenes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL REFERENCES generation_jobs(id) ON DELETE CASCADE,
  scene_order INTEGER NOT NULL,
  scene_type TEXT NOT NULL,
  purpose TEXT,
  template_id TEXT,
  action TEXT,
  camera TEXT,
  duration REAL NOT NULL,
  source_asset_id INTEGER,
  generated_asset_id INTEGER,
  model_id TEXT,
  generation_prompt TEXT,
  provider_request_id TEXT,
  submit_state TEXT NOT NULL DEFAULT 'none',
  scene_status TEXT NOT NULL DEFAULT 'pending',
  estimated_cost INTEGER NOT NULL DEFAULT 0,
  actual_cost INTEGER NOT NULL DEFAULT 0,
  validation_status TEXT NOT NULL DEFAULT 'unchecked',
  error_code TEXT, error_message TEXT,
  extra TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS budget_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  job_id INTEGER,
  scene_id INTEGER,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('reserve','settle','release','fixed')),
  provider TEXT NOT NULL,
  model_id TEXT,
  pricing_version TEXT,
  billing_unit TEXT,
  quantity REAL,
  usd_micros INTEGER NOT NULL DEFAULT 0,
  exchange_rate INTEGER,
  fees_krw INTEGER NOT NULL DEFAULT 0,
  reserved_krw INTEGER NOT NULL DEFAULT 0,
  actual_krw INTEGER NOT NULL DEFAULT 0,
  reconciliation_status TEXT NOT NULL DEFAULT 'open',
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_ledger_job ON budget_ledger(job_id);

CREATE TABLE IF NOT EXISTS quality_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER NOT NULL,
  review_model TEXT NOT NULL,
  review_version TEXT NOT NULL,
  identity_score INTEGER, realism_score INTEGER, consistency_score INTEGER,
  interaction_score INTEGER, camera_score INTEGER, clarity_score INTEGER,
  total_score INTEGER,
  critical_failure INTEGER NOT NULL DEFAULT 0,
  review_status TEXT NOT NULL,
  failure_reasons TEXT NOT NULL DEFAULT '[]',
  uncertain_items TEXT NOT NULL DEFAULT '[]',
  technical TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS publication_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  owner_id INTEGER NOT NULL,
  media_asset_ids TEXT NOT NULL DEFAULT '[]',
  post_text TEXT NOT NULL,
  comment_text TEXT,
  scheduled_at TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  platform_container_ids TEXT NOT NULL DEFAULT '{}',
  platform_post_id TEXT,
  permalink TEXT,
  comment_id TEXT,
  publication_status TEXT NOT NULL DEFAULT 'scheduled',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT, last_error_message TEXT,
  lock_until TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  published_at TEXT
);

CREATE TABLE IF NOT EXISTS error_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER,
  area TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS api_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER,
  provider TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  status_code INTEGER,
  ok INTEGER NOT NULL,
  error_code TEXT,
  duration_ms INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
