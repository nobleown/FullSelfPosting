'use strict';
/**
 * 테스트 전용 헬퍼. 외부 API는 테스트 안에서만 fetch 를 가로채 모의 응답을 사용한다.
 * (실사용 코드에는 모의 데이터가 존재하지 않는다)
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function setupEnv(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ta-test-${name}-`));
  process.env.DB_FILE = path.join(dir, 'db.sqlite');
  process.env.STORAGE_DIR = path.join(dir, 'storage');
  process.env.APP_SECRET = 'test-secret-0123456789abcdef0123456789';
  process.env.DISABLE_WORKER = '1';
  process.env.PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL ?? '';
  return dir;
}

function makeImage(dir, name, color = 'red', size = '600x800') {
  const f = path.join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=${size},drawbox=x=150:y=200:w=300:h=400:color=white@1:t=fill`, '-frames:v', '1', f]);
  return fs.readFileSync(f);
}

function makeVideo(dir, name, { size = '720x960', seconds = 8, fps = 30 } = {}) {
  const f = path.join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=${fps}:duration=${seconds}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f]);
  return fs.readFileSync(f);
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const bin = (buf, type = 'application/octet-stream') => new Response(buf, { status: 200, headers: { 'content-type': type } });

/** routes: [[RegExp|fn, handler(url, opts) => Response]] */
function mockFetch(routes) {
  const calls = [];
  const orig = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, method: opts.method || 'GET', body: opts.body });
    for (const [m, h] of routes) {
      if (typeof m === 'function' ? m(u, opts) : m.test(u)) return h(u, opts);
    }
    throw new TypeError(`unmocked fetch ${u}`);
  };
  return { calls, restore: () => { global.fetch = orig; } };
}

function geminiReply(obj) {
  return json(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] }, finishReason: 'STOP' }] });
}

module.exports = { setupEnv, makeImage, makeVideo, mockFetch, json, bin, geminiReply };
