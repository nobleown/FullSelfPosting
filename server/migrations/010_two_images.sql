-- 이미지 2장(후킹 + 실사용 느낌) 기본: 제작비 상한 150원 → 250원, 기본 이미지 수 2장
UPDATE settings SET value = json_set(value, '$.video_cap_krw', 250) WHERE key = 'budget' AND json_extract(value, '$.video_cap_krw') = 150;
UPDATE settings SET value = json_set(value, '$.default_image_count', 2) WHERE key = 'production' AND json_extract(value, '$.default_image_count') = 1;
