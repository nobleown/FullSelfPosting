-- 영상 첫 썸네일(커버) 시점 (2026-12-16 사용자 요청)
-- NULL = 기본(영상 앞부분 자동 추출, 0초부터 재생)
-- 값(초) = 그 시점의 정지 화면이 첫 썸네일로 보이고, 재생은 0초부터
ALTER TABLE media_assets ADD COLUMN thumb_sec REAL;
