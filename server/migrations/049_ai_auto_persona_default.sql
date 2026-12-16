-- 글쓰기 페르소나를 'AI 완전자동'(디폴트) / '캐릭터 설정' 두 가지로 나눔 (2026-12-16 사용자 요청)
-- 배포 직후 쇼핑글·일상글 모두 기본 상태가 'AI 완전자동'이 되게 하고,
-- 예전에 저장해 둔 연령·성별·직업·말투 값은 지우지 않고 그대로 남겨 '캐릭터 설정'을 누르면 그대로 보이게 한다.
ALTER TABLE daily_schedules ADD COLUMN persona_mode TEXT NOT NULL DEFAULT 'auto';

-- 일상글 스케줄: 모두 AI 완전자동
UPDATE daily_schedules SET persona_mode = 'auto';

-- 쇼핑글 회원 기본 페르소나(settings.persona:<회원>)와 계정별 페르소나(threads_accounts.persona): mode 만 'auto' 로 (기존 값 유지)
UPDATE settings
 SET value = json_set(value, '$.mode', 'auto')
 WHERE key LIKE 'persona:%'
   AND json_valid(value);

UPDATE threads_accounts
 SET persona = json_set(persona, '$.mode', 'auto')
 WHERE persona IS NOT NULL
   AND json_valid(persona);
