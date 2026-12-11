-- 쇼핑글 본문 기본 말투: 예전 기본값 "친근한 반말" → 사용자가 고른 잘 되는 본문 말투 "스레드 썰체" (2026-12-11 사용자 요청)
-- 다른 말투(다정한 존댓말·담백한 정보체·유머러스)를 직접 고른 설정은 그대로 둔다.
UPDATE settings SET value = json_set(value, '$.tone', '스레드 썰체')
 WHERE key LIKE 'persona:%' AND json_valid(value) AND json_extract(value, '$.tone') = '친근한 반말';
UPDATE threads_accounts SET persona = json_set(persona, '$.tone', '스레드 썰체')
 WHERE persona IS NOT NULL AND json_valid(persona) AND json_extract(persona, '$.tone') = '친근한 반말';
