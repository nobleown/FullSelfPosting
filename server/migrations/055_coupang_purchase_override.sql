-- 쿠팡파트너스 사이트에서 확인한 정확한 구매건수 보정값 (2026-12-21 사용자 요청)
-- 리포트 API에는 주문번호가 없어 행 기준 추정이 사이트 구매건수와 다를 수 있다.
CREATE TABLE IF NOT EXISTS coupang_purchase_overrides (
  owner_id INTEGER NOT NULL,
  days INTEGER NOT NULL,
  purchases INTEGER NOT NULL,
  period_start TEXT,
  period_end TEXT,
  source TEXT NOT NULL DEFAULT '쿠팡파트너스 사이트',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, days)
);
