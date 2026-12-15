-- SerpApi Google Lens: 무료 요금제(월 250회)로 쓰므로 1회 추정 비용을 0원으로 (운영자 승인)
UPDATE settings
   SET value = json_set(value, '$.reverse_serpapi_krw', 0)
 WHERE key = 'budget'
   AND json_extract(value, '$.reverse_serpapi_krw') IS NOT NULL;
