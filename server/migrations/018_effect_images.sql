-- 기본 이미지 4장: ① 후킹 ② 실사용 ③④ 효과 컨셉
UPDATE settings SET value = json_set(value, '$.default_image_count', 4) WHERE key = 'production' AND json_extract(value, '$.default_image_count') = 2;
