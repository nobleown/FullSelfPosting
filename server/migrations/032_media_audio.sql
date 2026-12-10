-- 영상 소리 상태: 'silent' = 무음 소리 트랙으로 바꿈, 'kept' = AI 공급자 원본이라 그대로 둠(소리 트랙 없음), 'failed' = 일괄 변환 실패(게시 때 다시 시도)
ALTER TABLE media_assets ADD COLUMN audio TEXT;
