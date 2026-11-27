-- 제작 진행률·남은 시간 계산용: 장면별 시작·완료 시각
ALTER TABLE generation_scenes ADD COLUMN started_at TEXT;
ALTER TABLE generation_scenes ADD COLUMN finished_at TEXT;
