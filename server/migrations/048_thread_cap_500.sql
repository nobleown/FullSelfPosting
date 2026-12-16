-- 스레드 1개 총비용 상한 최저값(thread_cap_krw)을 500원으로 올림 (2026-12-16 사용자 요청)
-- 기존에 낮게 잡혀 있던 300원 이하 값만 500원으로 바꾸고, 이미 더 높게 정한 값은 그대로 둔다.
UPDATE settings
 SET value = json_set(value, '$.thread_cap_krw', 500)
 WHERE key = 'budget'
   AND CAST(COALESCE(json_extract(value, '$.thread_cap_krw'), 0) AS INTEGER) <= 300;
