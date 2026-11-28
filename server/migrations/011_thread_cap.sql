-- 스레드(상품) 1개당 총비용 상한 250원: 장부에 상품 번호 기록
ALTER TABLE budget_ledger ADD COLUMN product_id INTEGER;
UPDATE budget_ledger SET product_id = (SELECT product_id FROM generation_jobs WHERE generation_jobs.id = budget_ledger.job_id) WHERE job_id IS NOT NULL;
UPDATE budget_ledger SET product_id = CAST(substr(note, instr(note, '상품 #') + 4) AS INTEGER) WHERE product_id IS NULL AND note LIKE '%상품 #%';
CREATE INDEX IF NOT EXISTS idx_ledger_product ON budget_ledger(product_id);
-- FLUX.2 [pro] Edit 실제 단가(세로 0.79MP 출력 + 참고 이미지 1MP 이하 = $0.03 + $0.015)
UPDATE settings SET value = json_set(value, '$.image."fal-ai/flux-2-pro/edit".usd_per_unit_micros', 45000)
 WHERE key = 'models' AND json_extract(value, '$.image."fal-ai/flux-2-pro/edit".usd_per_unit_micros') = 60000;
