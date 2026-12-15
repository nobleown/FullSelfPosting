'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { setupEnv } = require('./helpers');

const dir = setupEnv('bgm-api');
const { createApp } = require('../server/app');
const config = require('../server/config');

let base;
let server;
test.before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

function client() {
  let cookie = '';
  const call = async (method, p, body, { raw, headers = {}, csrf = true } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { ...(csrf ? { 'x-requested-with': 'thread-autopilot' } : {}), ...(raw ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}), ...headers },
      body: raw || (body ? JSON.stringify(body) : undefined),
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, headers: res.headers, body: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  return { call };
}

function mp3(name, seconds = 2) {
  const f = path.join(dir, name);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-c:a', 'libmp3lame', '-b:a', '96k', f]);
  return fs.readFileSync(f);
}

const PW = 'Str0ng!Passw0rd';

test('운영자 BGM API: 올리기 → 목록·미리듣기 → 분위기·켜기 수정 → 설정 → 삭제 (회원은 차단)', async () => {
  const admin = client();
  assert.equal((await admin.call('POST', '/api/auth/signup', { email: 'admin@x.co', name: '관리자', password: PW })).status, 200);

  // 올리기 (본문 = 파일, 파일 이름은 x-file-name)
  let r = await admin.call('POST', `/api/admin/bgm?mood=calm&filename=${encodeURIComponent('저녁 하늘.mp3')}`, null, {
    raw: mp3('a.mp3'), headers: { 'content-type': 'audio/mpeg', 'x-file-name': encodeURIComponent('저녁 하늘.mp3') },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const t = r.body.track;
  assert.equal(t.mood, 'calm');
  assert.equal(t.title, '저녁 하늘');
  assert.ok(t.duration > 1.5);
  assert.ok(fs.existsSync(path.join(config.dataDir, t.storage_key)), '/data/bgm 아래 저장');

  // 형식이 아닌 파일은 415
  r = await admin.call('POST', '/api/admin/bgm', null, { raw: Buffer.from('not audio'), headers: { 'content-type': 'application/octet-stream', 'x-file-name': 'x.mp3' } });
  assert.equal(r.status, 415);
  assert.equal(r.body.error.code, 'ASSET_UNSUPPORTED');

  // 목록 + 미리듣기(운영자만, 범위 요청 지원)
  r = await admin.call('GET', '/api/admin/bgm');
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 1);
  assert.equal(r.body.settings.volume, 0.3);
  assert.ok(r.body.moods.some((m) => m.id === 'calm'));
  const file = await admin.call('GET', `/api/admin/bgm/${t.id}/file`, null, { headers: { range: 'bytes=0-99' } });
  assert.equal(file.status, 206, '미리듣기 범위 요청');
  assert.match(file.headers.get('content-type'), /audio/);

  // 제목·분위기·켜기
  r = await admin.call('PATCH', `/api/admin/bgm/${t.id}`, { title: '잔잔한 저녁', mood: 'living', enabled: false });
  assert.equal(r.body.track.title, '잔잔한 저녁');
  assert.equal(r.body.track.mood, 'living');
  assert.equal(r.body.track.enabled, false);

  // 자동 삽입 설정 (볼륨·페이드)
  r = await admin.call('POST', '/api/admin/media/settings', { bgm: { enabled: true, volume: 0.25, fade_out_seconds: 1.5 } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.settings.bgm, { enabled: true, volume: 0.25, fade_out_seconds: 1.5 });

  // 회원은 접근 불가
  const member = client();
  assert.equal((await member.call('POST', '/api/auth/signup', { email: 'member@x.co', name: '회원', password: PW })).status, 200);
  assert.equal((await member.call('GET', '/api/admin/bgm')).status, 403);
  assert.equal((await member.call('GET', `/api/admin/bgm/${t.id}/file`)).status, 403);

  // 삭제하면 파일도 사라짐
  r = await admin.call('DELETE', `/api/admin/bgm/${t.id}`);
  assert.equal(r.status, 200);
  assert.equal(fs.existsSync(path.join(config.dataDir, t.storage_key)), false);
  assert.equal((await admin.call('GET', '/api/admin/bgm')).body.items.length, 0);
});
