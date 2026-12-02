-- 성과 측정: 내가 올린 글의 Threads 반응(조회·좋아요·댓글·리포스트·인용·공유) + 쿠팡 클릭·주문(상품별 subId)
CREATE TABLE IF NOT EXISTS post_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                  -- shop(쇼핑글) | daily(일상글)
  ref_id INTEGER NOT NULL,             -- publication_jobs.id | daily_posts.id
  account_id INTEGER,
  platform_post_id TEXT,
  views INTEGER, likes INTEGER, replies INTEGER, reposts INTEGER, quotes INTEGER, shares INTEGER,
  error TEXT,
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(kind, ref_id)
);
CREATE TABLE IF NOT EXISTS coupang_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  sub_id TEXT NOT NULL,
  product_id INTEGER,
  clicks INTEGER NOT NULL DEFAULT 0,
  orders INTEGER NOT NULL DEFAULT 0,
  gmv INTEGER NOT NULL DEFAULT 0,
  commission INTEGER NOT NULL DEFAULT 0,
  period TEXT,
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(owner_id, sub_id)
);
