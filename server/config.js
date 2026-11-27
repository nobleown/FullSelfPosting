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

module.exports = {
  root,
  port: Number(env.PORT || 8080),
  nodeEnv: env.NODE_ENV || 'development',
  dbFile: env.DB_FILE || path.join(root, 'data', 'autopilot.db'),
  storageDir: env.STORAGE_DIR || path.join(root, 'data', 'storage'),
  // 비밀값 암호화 키 (32바이트 이상 임의 문자열). 운영에서는 반드시 설정.
  appSecret: env.APP_SECRET || '',
  // Meta(Threads) 서버가 미디어를 가져갈 수 있는 공개 HTTPS 주소
  publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
  // Threads 로그인 콜백 주소(Meta 앱에 등록하는 단 하나의 주소). 어느 도메인에서 시작해도 이 주소로 돌아온다.
  threadsRedirectBase: (env.THREADS_REDIRECT_BASE || 'https://fullselfposting.onrender.com').replace(/\/$/, ''),
  adminEmail: env.ADMIN_EMAIL || '',
  adminPassword: env.ADMIN_PASSWORD || '',
  ffmpegPath: env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath: env.FFPROBE_PATH || 'ffprobe',
  workerIntervalMs: Number(env.WORKER_INTERVAL_MS || 5000),
  disableWorker: env.DISABLE_WORKER === '1',
  secureCookies: env.SECURE_COOKIES === '1' || (env.PUBLIC_BASE_URL || '').startsWith('https://'),
  timezone: 'Asia/Seoul',
};
