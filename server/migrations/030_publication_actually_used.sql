-- 예약한 글을 나중에 고칠 때도 같은 기준(실제로 써 봤는지)으로 검사하려고 예약 때 값을 남긴다. 예전 예약은 NULL → 상품 초안 값으로
ALTER TABLE publication_jobs ADD COLUMN actually_used INTEGER;
