-- 링크로 만든 상품: 쿠팡 후보를 SNS 영상·사진 속 상품과 비교한 결과 (일치도 순으로 보여주고 사용자가 고름)
--   sim_level: identical(100%에 가까운 같은 상품) / similar(비슷한 상품) / related(같은 종류) / different(다른 품목)
ALTER TABLE coupang_candidates ADD COLUMN sim_level TEXT;
ALTER TABLE coupang_candidates ADD COLUMN sim_score INTEGER;
ALTER TABLE coupang_candidates ADD COLUMN sim_reason TEXT;
ALTER TABLE coupang_candidates ADD COLUMN photo_match INTEGER NOT NULL DEFAULT 0;
