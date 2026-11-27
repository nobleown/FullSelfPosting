-- Mischief(가로형)·Meta Muse·Gemini 이미지 편집 모델 제거 (저장된 운영자 설정에서도 삭제)
UPDATE settings SET value = json_remove(value,
    '$.video."tbc/mischief-1/image-to-video:480p"',
    '$.video."tbc/mischief-1/image-to-video:720p"',
    '$.image."meta/muse-image/edit"',
    '$.image."gemini-2.5-flash-image"')
 WHERE key = 'models';
UPDATE settings SET value = json_set(value, '$.default_image_model', 'fal-ai/gpt-image-1.5/edit')
 WHERE key = 'models' AND json_extract(value, '$.default_image_model') IN ('meta/muse-image/edit', 'gemini-2.5-flash-image');
UPDATE settings SET value = json_set(value, '$.fallback_video_family', '')
 WHERE key = 'models' AND json_extract(value, '$.fallback_video_family') = 'mischief';
UPDATE settings SET value = json_set(value, '$.primary_video_family', 'longcat')
 WHERE key = 'models' AND json_extract(value, '$.primary_video_family') = 'mischief';
