-- 스레드(상품) 1개 한도를 사용자가 직접 올린 금액. 이 상품에만 더해지고 다른 상품은 그대로
ALTER TABLE products ADD COLUMN cap_extra_krw INTEGER NOT NULL DEFAULT 0;
