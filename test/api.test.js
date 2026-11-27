'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, makeImage } = require('./helpers');

const dir = setupEnv('api');
const { createApp } = require('../server/app');
const db = require('../server/db');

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
  const call = async (method, path, body, { raw, headers = {}, csrf = true } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(csrf ? { 'x-requested-with': 'thread-autopilot' } : {}), ...(raw ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}), ...headers },
      body: raw || (body ? JSON.stringify(body) : undefined),
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, body: ct.includes('json') ? await res.json() : await res.arrayBuffer() };
  };
  return { call, get cookie() { return cookie; } };
}

const PW = 'Str0ng!Passw0rd';

test('T04 회원가입·로그인·로그아웃·비밀번호 재설정(일회용·만료)', async () => {
  const admin = client();
  let r = await admin.call('POST', '/api/auth/signup', { email: 'admin@x.co', name: '관리자', password: PW });
  assert.equal(r.status, 200);
  assert.equal(r.body.user.role, 'admin', '첫 가입자는 운영자');
  const weak = await client().call('POST', '/api/auth/signup', { email: 'w@x.co', name: 'w', password: 'short1!' });
  assert.equal(weak.body.error.code, 'WEAK_PASSWORD');
  const m = client();
  r = await m.call('POST', '/api/auth/signup', { email: 'member@x.co', name: '회원A', password: PW });
  assert.equal(r.body.user.role, 'member');
  r = await m.call('POST', '/api/auth/logout');
  r = await m.call('GET', '/api/dashboard');
  assert.equal(r.status, 401);
  r = await m.call('POST', '/api/auth/login', { email: 'member@x.co', password: 'wrong' + PW });
  assert.equal(r.body.error.code, 'INVALID_LOGIN');
  r = await m.call('POST', '/api/auth/login', { email: 'member@x.co', password: PW, admin: true });
  assert.equal(r.status, 403, '운영자 전용 로그인 차단');
  r = await m.call('POST', '/api/auth/login', { email: 'MEMBER@x.co', password: PW });
  assert.equal(r.status, 200);
  // 아이디 찾기 (마스킹)
  r = await client().call('POST', '/api/auth/find-id', { name: '회원A' });
  assert.deepEqual(r.body.emails, ['me****@x.co']);
  // 재설정: 요청 → 운영자가 링크 확인 → 1회 사용
  r = await client().call('POST', '/api/auth/password-reset/request', { email: 'member@x.co' });
  assert.equal(r.status, 200);
  const nobody = await client().call('POST', '/api/auth/password-reset/request', { email: 'none@x.co' });
  assert.equal(nobody.body.message, r.body.message, '계정 존재 여부 비노출');
  const list = await admin.call('GET', '/api/admin/password-resets');
  const link = await admin.call('POST', `/api/admin/password-resets/${list.body.items[0].id}/link`);
  const token = decodeURIComponent(link.body.link.split('token=')[1]);
  const NEW = 'N3w!Passw0rd!';
  r = await client().call('POST', '/api/auth/password-reset/confirm', { token, password: NEW });
  assert.equal(r.status, 200);
  r = await client().call('POST', '/api/auth/password-reset/confirm', { token, password: NEW });
  assert.equal(r.body.error.code, 'RESET_TOKEN_INVALID', '일회용');
  r = await m.call('GET', '/api/dashboard');
  assert.equal(r.status, 401, '재설정 후 기존 세션 만료');
  db.run("UPDATE password_resets SET expires_at = '2000-01-01T00:00:00Z'");
});

test('CSRF: 커스텀 헤더 없는 상태 변경 요청 거부', async () => {
  const c = client();
  const r = await c.call('POST', '/api/auth/login', { email: 'admin@x.co', password: PW }, { csrf: false });
  assert.equal(r.status, 403);
});

test('T05 접근 제어: 회원 A 는 회원 B 의 상품·소재에 접근 불가, 비밀값은 마스킹', async () => {
  const a = client();
  await a.call('POST', '/api/auth/signup', { email: 'a@x.co', name: 'A', password: PW });
  const b = client();
  await b.call('POST', '/api/auth/signup', { email: 'b@x.co', name: 'B', password: PW });
  const prod = await b.call('POST', '/api/products', { title: 'B의 상품' });
  const pid = prod.body.product.id;
  const up = await b.call('POST', `/api/products/${pid}/assets/upload?rights=owned`, null, { raw: makeImage(dir, 'b.jpg'), headers: { 'content-type': 'application/octet-stream' } });
  assert.equal(up.status, 200, JSON.stringify(up.body));
  const aid = up.body.asset.id;
  assert.equal((await a.call('GET', `/api/products/${pid}`)).status, 404);
  assert.equal((await a.call('GET', `/api/assets/${aid}/file`)).status, 404);
  assert.equal((await a.call('PATCH', `/api/assets/${aid}`, { include_in_post: false })).status, 404);
  assert.equal((await a.call('POST', '/api/media/plan', { product_id: pid, options: {} })).status, 404);
  assert.equal((await a.call('GET', '/api/admin/members')).status, 403, '회원은 운영자 API 불가');
  assert.equal((await b.call('GET', `/api/assets/${aid}/file`)).status, 200);
  // 비밀값 마스킹
  await a.call('PUT', '/api/connections/gemini', { secret: { api_key: 'AIzaSyD-very-secret-key-1234' } });
  const list = await a.call('GET', '/api/connections');
  const g = list.body.items.find((x) => x.provider === 'gemini');
  assert.equal(g.masked.api_key, 'AIza••••1234');
  assert.ok(!JSON.stringify(list.body).includes('very-secret'));
  const row = db.one("SELECT enc_secret FROM credentials WHERE provider = 'gemini'");
  assert.ok(!row.enc_secret.includes('very-secret'), 'DB 저장값 암호화');
  // 공용 키는 운영자만 등록 가능 (회원이 scope=shared 요청 → 본인 키로 저장)
  await a.call('PUT', '/api/connections/fal', { scope: 'shared', secret: { api_key: 'fal-member-key-9999' } });
  assert.equal(db.one("SELECT owner_id FROM credentials WHERE provider = 'fal'").owner_id !== 0, true);
});

test('공개 미디어 URL: 서명 없거나 위조된 토큰 거부', async () => {
  const r = await fetch(`${base}/m/1.9999999999.forged`);
  assert.equal(r.status, 404);
});

test('API 미연결 시 가짜 데이터 대신 원인·해결 방법 반환', async () => {
  const c = client();
  await c.call('POST', '/api/auth/login', { email: 'a@x.co', password: PW });
  const r = await c.call('POST', '/api/threads/collect', {});
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'COLLECT_NO_PROVIDER');
  assert.ok(r.body.error.hint);
  const posts = await c.call('GET', '/api/threads/posts');
  assert.deepEqual(posts.body.items, []);
});

test('Threads OAuth: 콜백 주소 1개 고정, 쿠키 없는 콜백도 state로 처리 후 시작 도메인으로 복귀', async () => {
  const admin = client();
  await admin.call('POST', '/api/auth/login', { email: 'admin@x.co', password: PW });
  let r = await admin.call('PUT', '/api/connections/threads/app', { app_id: '1234567890', app_secret: 'app-secret-abcdef' });
  assert.equal(r.status, 200);
  r = await admin.call('GET', '/api/connections/threads/app');
  assert.equal(r.body.callback_url, 'https://fullselfposting.onrender.com/api/connections/threads/oauth/callback');
  r = await admin.call('GET', '/api/connections/threads/oauth/start', null, { headers: { 'x-forwarded-proto': 'https' } });
  const auth = new URL(r.body.url);
  assert.equal(auth.searchParams.get('redirect_uri'), 'https://fullselfposting.onrender.com/api/connections/threads/oauth/callback');
  const state = auth.searchParams.get('state');
  // 다른 도메인(쿠키 없음)으로 돌아오는 콜백: 사용자가 거부한 경우
  let res = await fetch(`${base}/api/connections/threads/oauth/callback?state=${state}&error=access_denied`, { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.ok(res.headers.get('location').startsWith(`${base.replace('http:', 'https:')}/#/connections?threads=error`), res.headers.get('location'));
  // state는 1회용
  res = await fetch(`${base}/api/connections/threads/oauth/callback?state=${state}&code=x`, { redirect: 'manual' });
  assert.ok(res.headers.get('location').startsWith('/#/connections?threads=error'));
});

test('Threads 앱 제거·삭제 콜백: 서명 검증 후 해당 사용자 연결 삭제, 확인 코드 반환', async () => {
  const crypto = require('node:crypto');
  const creds = require('../server/credentials');
  const admin = client();
  await admin.call('POST', '/api/auth/login', { email: 'admin@x.co', password: PW });
  const r0 = await admin.call('GET', '/api/connections/threads/app');
  assert.equal(r0.body.delete_url, 'https://fullselfposting.onrender.com/api/connections/threads/meta/delete');
  const uid = db.one("SELECT id FROM users WHERE email = 'admin@x.co'").id;
  const mk = () => { creds.save(uid, 'threads', { access_token: 'THAA' + 'x'.repeat(60) }); creds.updateMeta(creds.resolve(uid, 'threads')._row.id, { threads_user_id: '555' }); };
  const sign = (obj, secret = 'app-secret-abcdef') => {
    const payload = Buffer.from(JSON.stringify(obj)).toString('base64url');
    return `${crypto.createHmac('sha256', secret).update(payload).digest('base64url')}.${payload}`;
  };
  const post = (path, sr) => fetch(`${base}/api/connections/threads/meta/${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ signed_request: sr }) });
  mk();
  let res = await post('uninstall', sign({ algorithm: 'HMAC-SHA256', user_id: '555' }, 'wrong-secret'));
  assert.equal(res.status, 400, '위조 서명 거부');
  assert.ok(creds.resolve(uid, 'threads', { required: false }));
  res = await post('uninstall', sign({ algorithm: 'HMAC-SHA256', user_id: '555' }));
  assert.equal(res.status, 200);
  assert.equal(creds.resolve(uid, 'threads', { required: false }), null);
  mk();
  res = await post('delete', sign({ algorithm: 'HMAC-SHA256', user_id: '555' }));
  const body = await res.json();
  assert.ok(body.confirmation_code && body.url.includes(body.confirmation_code));
  assert.equal(creds.resolve(uid, 'threads', { required: false }), null);
  const page = await fetch(`${base}/api/connections/threads/meta/status?code=${body.confirmation_code}`);
  assert.ok((await page.text()).includes('삭제 완료'));
});
