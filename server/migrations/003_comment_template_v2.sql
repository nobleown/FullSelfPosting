-- 새 기본 댓글 양식(소개+상황)을 1번으로 추가하면서 기존 양식 번호가 하나씩 밀림 → 저장된 페르소나 번호 보정
UPDATE settings SET value = json_set(value, '$.comment_template', json_extract(value, '$.comment_template') + 1)
 WHERE key LIKE 'persona:%' AND CAST(json_extract(value, '$.comment_template') AS INTEGER) >= 2;
