-- 영상 제작 완전 제외: 이미지 전용으로 전환 (저장된 운영자 설정도 끔)
UPDATE settings SET value = json_set(value, '$.feature_ai_video', json('false'), '$.default_ai_video', json('false'))
 WHERE key = 'production';
