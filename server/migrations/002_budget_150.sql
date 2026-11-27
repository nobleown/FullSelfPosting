-- 기본 제작비 상한 100원 → 150원, 기본 화질 720p (기존에 저장된 기본값만 갱신)
UPDATE settings SET value = json_set(value, '$.video_cap_krw', 150)
 WHERE key = 'budget' AND json_extract(value, '$.video_cap_krw') = 100;
UPDATE settings SET value = json_set(value, '$.default_quality', '720p')
 WHERE key = 'production' AND json_extract(value, '$.default_quality') = 'auto';
