-- 구매건수(주문 리포트 행 수, 취소 행 제외)를 수량(orders)과 별도로 저장 (2026-12-21 사용자 요청)
ALTER TABLE coupang_daily ADD COLUMN purchases INTEGER NOT NULL DEFAULT 0;
