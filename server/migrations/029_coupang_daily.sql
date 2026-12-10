-- 쿠팡파트너스 리포트를 날짜·채널 아이디(subId)·상품별로 저장 → 글별 클릭·주문 (쿠팡은 글 단위로 알려주지 않아 상품 + 게시 날짜로 나눈다)
-- product_key: 상품 링크면 쿠팡 상품 번호(클릭 리포트 ctag, 주문 리포트 productId), 아니면 ctag 원문(예: HOME) 또는 ''
CREATE TABLE IF NOT EXISTS coupang_daily (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL,
  sub_id TEXT NOT NULL DEFAULT '',
  product_key TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL,
  clicks INTEGER NOT NULL DEFAULT 0,
  orders INTEGER NOT NULL DEFAULT 0,
  gmv INTEGER NOT NULL DEFAULT 0,
  commission INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT NOT NULL,
  UNIQUE(owner_id, sub_id, product_key, date)
);
CREATE INDEX IF NOT EXISTS idx_coupang_daily_owner_key ON coupang_daily(owner_id, product_key, date);

-- 회원별 마지막 쿠팡 리포트 수신 (받은 적이 있어야 클릭 0 과 '모름'을 구분할 수 있다)
CREATE TABLE IF NOT EXISTS coupang_sync (
  owner_id INTEGER PRIMARY KEY,
  period TEXT,
  click_rows INTEGER NOT NULL DEFAULT 0,
  product_keys INTEGER NOT NULL DEFAULT 0,
  fetched_at TEXT NOT NULL
);
