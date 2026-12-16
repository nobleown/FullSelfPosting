-- 제작 1건당 최대 제작비(video_cap_krw) 기본·운영 한도를 500원으로 올림 (2026-12-16 사용자 요청)
-- 기존에 낮게 잡혀 있던 300원 이하 값만 500원으로 바꾸고, 이미 더 높게 정한 값은 그대로 둔다.
UPDATE settings
 SET value = json_set(value, '$.video_cap_krw', 500)
 WHERE key = 'budget'
   AND CAST(COALESCE(json_extract(value, '$.video_cap_krw'), 0) AS INTEGER) <= 300;
