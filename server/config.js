'use strict';
const path = require('node:path');
const fs = require('node:fs');

// .env 파일 (선택) 로드 — 외부 패키지 없이 KEY=VALUE 형식만 지원
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const root = path.join(__dirname, '..');
const env = process.env;
// 데이터 폴더: 운영(Render)에서는 DB_FILE=/data/autopilot.db 라서 /data, 개발에서는 ./data
const dataDir = env.DATA_DIR || (env.DB_FILE ? path.dirname(env.DB_FILE) : path.join(root, 'data'));

module.exports = {
  root,
  port: Number(env.PORT || 8080),
  nodeEnv: env.NODE_ENV || 'development',
  dataDir,
  dbFile: env.DB_FILE || path.join(dataDir, 'autopilot.db'),
  storageDir: env.STORAGE_DIR || path.join(root, 'data', 'storage'),
  // 무료 BGM 보관함 — 영구 디스크의 /data/bgm (운영)
  bgmDir: env.BGM_DIR || path.join(dataDir, 'bgm'),
  // 비밀값 암호화 키 (32바이트 이상 임의 문자열). 운영에서는 반드시 설정.
  appSecret: env.APP_SECRET || '',
  // Meta(Threads) 서버가 미디어를 가져갈 수 있는 공개 HTTPS 주소
  publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
  adminEmail: env.ADMIN_EMAIL || '',
  adminPassword: env.ADMIN_PASSWORD || '',
  ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath: env.FFPROBE_PATH || 'ffprobe',
  workerIntervalMs: Number(env.WORKER_INTERVAL_MS || 5000),
  disableWorker: env.DISABLE_WORKER === '1',
  secureCookies: env.SECURE_COOKIES === '1' || (env.PUBLIC_BASE_URL || '').startsWith('https://'),
  timezone: 'Asia/Seoul',
};
