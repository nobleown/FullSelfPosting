-- 본문에 "AI로 연출한 이미지가 포함되어 있어요." 문구를 넣지 않음 (기본 none)
UPDATE settings SET value = json_set(value, '$.ai_label', 'none') WHERE key = 'publishing';
-- 이미 만든 초안·예약 게시글에서도 문구 제거
UPDATE products SET draft = json_set(draft, '$.post_text',
    rtrim(replace(json_extract(draft, '$.post_text'), 'AI로 연출한 이미지가 포함되어 있어요.', ''), char(10) || ' '))
  WHERE draft LIKE '%AI로 연출한 이미지가 포함되어 있어요.%';
UPDATE publication_jobs SET post_text = rtrim(replace(post_text, 'AI로 연출한 이미지가 포함되어 있어요.', ''), char(10) || ' ')
  WHERE post_text LIKE '%AI로 연출한 이미지가 포함되어 있어요.%' AND platform_post_id IS NULL;
