-- 기본 이미지 모델을 FLUX.2 [pro] Edit(밸런스)로 변경
UPDATE settings SET value = json_set(value, '$.default_image_model', 'fal-ai/flux-2-pro/edit')
 WHERE key = 'models';
