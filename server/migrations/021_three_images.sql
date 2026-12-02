-- 기본 이미지 3장: 250원 안에서 ①② 고품질 유지, ③ 효과 장면 (4장은 선택)
UPDATE settings SET value = json_set(value, '$.default_image_count', 3) WHERE key = 'production' AND json_extract(value, '$.default_image_count') = 4;
