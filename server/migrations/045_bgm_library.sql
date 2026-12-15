-- 무료 BGM 보관함 (2026-12-16 사용자 요청)
-- 운영자가 올린 무료 상업용 BGM 파일은 Render 영구 디스크(/data/bgm/)에 두고, 여기에는 정보만 남긴다.
-- 이 표에 켜진(enabled=1) 곡이 1개 이상 있을 때만 영상에 BGM을 넣는다 (0곡이면 지금처럼 무음 영상).
CREATE TABLE IF NOT EXISTS bgm_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL DEFAULT 0,          -- 0 = 운영자 공용 (모든 예약이 함께 씀)
  title TEXT NOT NULL DEFAULT '',
  mood TEXT NOT NULL DEFAULT 'bright',          -- bright | calm | living | tech | trendy
  filename TEXT NOT NULL DEFAULT '',            -- 올린 파일 이름 (표시·다시 받기용)
  storage_key TEXT NOT NULL UNIQUE,             -- 데이터 폴더 기준 경로: bgm/<해시>.<확장자>
  duration REAL,                                -- 초 (ffprobe)
  size_bytes INTEGER,
  mime TEXT,
  tags TEXT NOT NULL DEFAULT '[]',              -- 곡 특징 낱말 (AI 선택 참고)
  license_note TEXT,                            -- 출처·라이선스 메모 (무료 상업용 확인용)
  enabled INTEGER NOT NULL DEFAULT 1,           -- 0 = 이 곡은 자동 선택에서 뺌
  used_count INTEGER NOT NULL DEFAULT 0,        -- 영상에 들어간 횟수
  last_used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS idx_bgm_enabled ON bgm_tracks(enabled, mood);

-- 예약마다 고른 곡을 기억한다 (NULL = 아직 안 골랐거나 자동).
-- 한 번 고른 곡은 다시 만들 때도 그대로 써서, 미리보기와 실제 게시 영상의 BGM이 달라지지 않게 한다.
ALTER TABLE publication_jobs ADD COLUMN bgm_track_id INTEGER;
