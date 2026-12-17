-- 영상 꾸미기 (2026-12-15): Threads·인스타그램·페이스북에 같은 미디어로 (인스타그램 방식 — 영상이 있으면 첫 영상 하나, 없으면 사진 최대 10장)
-- video_opts: JSON { title: string|null ('' = 넣지 않음, null = 자동), style: {pos,color,font,emoji}, bgm: { on: bool, track_id, mood } }
-- NULL = 예전 예약 (인스타그램 줄의 video_title·video_title_style 로)
ALTER TABLE publication_jobs ADD COLUMN video_opts TEXT;

-- 무료 배경음악 (상업적 이용 가능·저작자 표시 없이: CC0·퍼블릭 도메인, Openverse 검색)
CREATE TABLE IF NOT EXISTS bgm_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL DEFAULT 'openverse',
  ext_id TEXT NOT NULL,
  mood TEXT,
  title TEXT,
  creator TEXT,
  license TEXT,
  license_version TEXT,
  license_url TEXT,
  landing_url TEXT,
  provider TEXT,
  url TEXT NOT NULL,
  filetype TEXT,
  duration_ms INTEGER,
  tags TEXT,
  storage_key TEXT,
  status TEXT NOT NULL DEFAULT 'new',   -- new(내려받기 전) | ready | bad
  error TEXT,
  uses INTEGER NOT NULL DEFAULT 0,
  used_at TEXT,
  found_at TEXT NOT NULL,
  UNIQUE (source, ext_id)
);
CREATE INDEX IF NOT EXISTS idx_bgm_tracks_mood ON bgm_tracks(mood, status);
-- 분위기별 검색 기록 (같은 검색을 자주 하지 않게)
CREATE TABLE IF NOT EXISTS bgm_searches (
  mood TEXT NOT NULL,
  query TEXT NOT NULL,
  found INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  searched_at TEXT NOT NULL,
  PRIMARY KEY (mood, query)
);
