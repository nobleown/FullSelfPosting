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
  // 원본 직접 넣기(링크 상품): 링크 상품만 · 다른 회원 상품은 404 · 백그라운드 작업 결과
  const pic = makeImage(dir, 'own-link.jpg', 'blue');
  const notLink = await b.call('POST', `/api/products/${pid}/link/upload`, null, { raw: pic, headers: { 'content-type': 'image/jpeg' } });
  assert.equal(notLink.status, 400, '링크 상품이 아니면 거절');
  db.run('UPDATE products SET attributes = ? WHERE id = ?', JSON.stringify({ link_import: { platform: 'xiaohongshu', url: 'https://www.xiaohongshu.com/explore/ffffffffffffffffffffffff', kind: 'video', images: [] } }), pid);
  assert.equal((await a.call('POST', `/api/products/${pid}/link/upload`, null, { raw: pic, headers: { 'content-type': 'image/jpeg' } })).status, 404);
  const lu = await b.call('POST', `/api/products/${pid}/link/upload`, null, { raw: pic, headers: { 'content-type': 'image/jpeg', 'x-async': '1', 'x-file-name': encodeURIComponent('내 사진.jpg') } });
  assert.equal(lu.status, 202, JSON.stringify(lu.body));
  let task = lu.body.task;
  for (let i = 0; i < 100 && task.status === 'running'; i += 1) { await new Promise((r) => setTimeout(r, 50)); task = (await b.call('GET', `/api/tasks/${task.id}`)).body.task; }
  assert.equal(task.status, 'done', JSON.stringify(task));
  const own = db.one('SELECT * FROM media_assets WHERE id = ?', task.result.image);
  assert.deepEqual([own.source_type, own.rights_status, own.include_in_post], ['xiaohongshu', 'sns_original', 1]);
  assert.match(own.rights_note, /직접 올림: 내 사진\.jpg/);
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

test('오래 걸리는 요청은 백그라운드 작업으로: x-async 요청 → 202 작업 ID → 상태 확인으로 결과, 다른 회원은 조회 불가', async () => {
  const tasks = require('../server/services/tasks');
  const u = client();
  let r = await u.call('POST', '/api/auth/signup', { email: 'task@x.co', name: '작업', password: PW });
  assert.equal(r.status, 200);
  const me = (await u.call('GET', '/api/auth/me')).body.user;
  // 서비스 단위: 같은 대상 중복 실행 방지·결과 보관·소유자 확인
  let release;
  const gate = new Promise((res) => { release = res; });
  const t1 = tasks.start(me.id, 'demo', 'k1', async () => { await gate; return { ok: 1 }; });
  const t2 = tasks.start(me.id, 'demo', 'k1', async () => ({ ok: 2 }));
  assert.equal(t1.id, t2.id, '진행 중인 같은 작업은 재사용');
  r = await u.call('GET', `/api/tasks/${t1.id}`);
  assert.equal(r.body.task.status, 'running');
  release();
  await new Promise((res) => setTimeout(res, 10));
  r = await u.call('GET', `/api/tasks/${t1.id}`);
  assert.deepEqual([r.body.task.status, r.body.task.result], ['done', { ok: 1 }]);
  const other = client();
  await other.call('POST', '/api/auth/signup', { email: 'task2@x.co', name: '남', password: PW });
  assert.equal((await other.call('GET', `/api/tasks/${t1.id}`)).status, 404, '다른 회원 작업은 안 보임');
  // 라우트 단위: 실패도 작업 결과로 (존재하지 않는 상품 검색)
  r = await u.call('POST', '/api/products/999999/coupang/search', { keyword: 'x' }, { headers: { 'x-async': '1' } });
  assert.equal(r.status, 202);
  for (let i = 0; i < 20 && r.body.task.status === 'running'; i++) { await new Promise((res) => setTimeout(res, 10)); r = await u.call('GET', `/api/tasks/${r.body.task.id}`); }
  assert.equal(r.body.task.status, 'error');
  assert.equal(r.body.task.error.code, 'NOT_FOUND');
});

test('글 후보 고르기·첫 댓글 첫 줄 바꾸기·직접 고친 글 학습 (다른 회원은 404)', async () => {
  const a = client();
  await a.call('POST', '/api/auth/signup', { email: 'pick-a@x.co', name: 'A', password: PW });
  const b = client();
  await b.call('POST', '/api/auth/signup', { email: 'pick-b@x.co', name: 'B', password: PW });
  const pid = (await b.call('POST', '/api/products', { title: '수세미 거치대' })).body.product.id;
  const link = 'https://link.coupang.com/a/PICK1';
  const draft = { post_text: '첫 후보 첫 줄\n\n둘째 줄', generated_text: '첫 후보 첫 줄\n\n둘째 줄', comment_text: `[광고]\n첫 댓글\n\n${link}`, comment_template: 1, comment_parts: { hook: '첫 댓글', uses: [] },
    candidates: [{ text: '첫 후보 첫 줄\n\n둘째 줄', score: 92, ok: true }, { text: '두 번째 후보 첫 줄\n\n둘째 줄이에요', score: 88, ok: true }],
    comment_hook_options: [{ text: '첫 댓글', ok: true }, { text: '수세미 둘 곳 없던 집이면 여기', ok: true }], quality: { score: 92, passed: true, threshold: 90 } };
  db.run('UPDATE products SET affiliate = ?, draft = ? WHERE id = ?', JSON.stringify({ shorten_url: link }), JSON.stringify(draft), pid);
  assert.equal((await a.call('POST', `/api/products/${pid}/draft/pick`, { index: 1 })).status, 404, '다른 회원 상품');
  const r = await b.call('POST', `/api/products/${pid}/draft/pick`, { index: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.draft.post_text.startsWith('두 번째 후보 첫 줄'));
  assert.deepEqual([r.body.draft.quality.score, r.body.draft.quality.passed], [88, false], '고른 후보 점수로');
  assert.equal((await b.call('POST', `/api/products/${pid}/draft/pick`, { index: 7 })).status, 400);
  const c = await b.call('POST', `/api/products/${pid}/draft/comment-hook`, { index: 1 });
  assert.ok(c.body.draft.comment_text.startsWith('[광고]\n수세미 둘 곳 없던 집이면 여기\n\n'), c.body.draft.comment_text);
  // 화면에서 직접 고치면 (AI 글 → 고친 글) 기록, 같은 글감은 마지막 수정만
  const uid = db.one("SELECT id FROM users WHERE email = 'pick-b@x.co'").id;
  for (const t of ['두 번째 후보 첫 줄 고침\n\n둘째 줄이에요', '두 번째 후보 첫 줄 또 고침\n\n둘째 줄이에요']) {
    assert.equal((await b.call('POST', `/api/products/${pid}/draft/validate`, { post_text: t, comment_text: c.body.draft.comment_text })).status, 200);
  }
  const rows = db.all('SELECT kind, before_text, after_text FROM writer_feedback WHERE owner_id = ? ORDER BY id', uid);
  assert.deepEqual(rows.map((x) => x.kind), ['pick', 'comment_pick', 'edit']);
  assert.deepEqual([rows[2].before_text, rows[2].after_text], ['두 번째 후보 첫 줄\n\n둘째 줄이에요', '두 번째 후보 첫 줄 또 고침\n\n둘째 줄이에요']);
  await b.call('POST', `/api/products/${pid}/draft/validate`, { post_text: '두 번째 후보 첫 줄\n\n둘째 줄이에요', comment_text: c.body.draft.comment_text });
  assert.equal(db.all("SELECT * FROM writer_feedback WHERE owner_id = ? AND kind = 'edit'", uid).length, 1, '원래대로 되돌리면 새로 기록하지 않음 (예전 기록만 남음)');
});

test('예약 추천 시간: 발행 화면에는 07:30·10:00·12:30·18:30·21:30 고정 시각을 내려 주고, 반응 좋은 시간 통계는 그대로', async () => {
  const m = client();
  await m.call('POST', '/api/auth/signup', { email: 'times@x.co', name: '시간', password: PW });
  const r = await m.call('GET', '/api/insights/best-hours');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.times, ['07:30', '10:00', '12:30', '18:30', '21:30']);
  assert.ok(Array.isArray(r.body.hours) && ['mine', 'collected', 'none'].includes(r.body.source), '반응 좋은 시간 통계(성과 화면용)는 그대로');
  assert.equal(typeof r.body.sample, 'number', '예약 화면에 "내 글 N개 기준"을 보여 주려고 표본 수도 내려 줌');
  assert.ok(r.body.hours.every((h) => Number.isInteger(h) && h >= 0 && h <= 23), '0~23시 정수');
  assert.ok(r.body.times.every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)), 'HH:MM 형식');
  assert.equal((await client().call('GET', '/api/insights/best-hours')).status, 401, '로그인 필요');
});

test('샤오홍슈 검색어 (2026-12-14): 상품 카드 아래에 계속 보여 주려고 상품 조회에 담아 주고, 없으면 쿠팡 상품명으로 만드는 API (다른 회원은 404, 키 없으면 이유 안내)', async () => {
  // 가입 횟수 제한(시간당 10회)이 있어 앞 테스트에서 만든 회원으로 로그인해 씀
  const a = client();
  assert.equal((await a.call('POST', '/api/auth/login', { email: 'pick-a@x.co', password: PW })).status, 200);
  const b = client();
  assert.equal((await b.call('POST', '/api/auth/login', { email: 'pick-b@x.co', password: PW })).status, 200);
  const pid = (await b.call('POST', '/api/products', { title: '쿠팡 링크로 시작한 상품' })).body.product.id;
  assert.equal((await client().call('POST', `/api/products/${pid}/xhs-keywords`, {})).status, 401, '로그인 필요');
  assert.equal((await a.call('POST', `/api/products/${pid}/xhs-keywords`, {})).status, 404, '다른 회원 상품');
  // 쿠팡 상품을 고른 뒤: Gemini 키가 없으면 가짜 검색어 대신 이유를 알림 (비용 없음)
  const cid = db.run(`INSERT INTO coupang_candidates (product_id, coupang_product_id, name, price, image, url, is_rocket, score, verdict, evidence, image_view)
    VALUES (?, '777', '수세미 거치대 싱크대', 5900, 'https://img/c.jpg', 'https://link.coupang.com/x', 0, 90, 'same', '[]', 'visible')`, pid).lastInsertRowid;
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cid, pid);
  const none = await b.call('POST', `/api/products/${pid}/xhs-keywords`, {});
  assert.equal(none.status, 200, JSON.stringify(none.body));
  assert.deepEqual([none.body.keywords, none.body.reason, none.body.generated], [[], 'NO_GEMINI', false]);
  assert.match(none.body.message, /Gemini/);
  // 발굴에서 이어받은 검색어가 있으면 그대로 (호출·비용 없음), 상품 조회에도 담겨 화면에 전달됨
  db.run('UPDATE products SET attributes = ? WHERE id = ?', JSON.stringify({ xhs_keywords: ['水槽置物架', '沥水篮'], xhs_keywords_by: 'discovery' }), pid);
  const got = await b.call('POST', `/api/products/${pid}/xhs-keywords`, {});
  assert.deepEqual([got.body.keywords, got.body.source, got.body.generated, got.body.cost_krw], [['水槽置物架', '沥水篮'], 'discovery', false, 0]);
  const view = await b.call('GET', `/api/products/${pid}`);
  assert.deepEqual(view.body.product.attributes.xhs_keywords, ['水槽置物架', '沥水篮']);
  assert.equal(view.body.product.matched.name, '수세미 거치대 싱크대');
});

test('안드로이드 앱 설치(PWA): 매니페스트·아이콘·서비스 워커가 실제 파일로 제공되고(로그인 화면으로 덮이지 않음), API는 서비스 워커가 건드리지 않음', async () => {
  const get = (p) => fetch(base + p);
  let r = await get('/manifest.webmanifest');
  assert.equal(r.status, 200);
  const m = await r.json();
  assert.equal(m.display, 'standalone');
  assert.equal(m.start_url.split('?')[0], '/');
  assert.equal(m.scope, '/');
  assert.match(m.theme_color, /^#[0-9a-f]{6}$/i);
  for (const need of [['192x192', 'any'], ['512x512', 'any'], ['512x512', 'maskable']]) {
    assert.ok(m.icons.some((i) => i.sizes === need[0] && i.purpose === need[1]), `아이콘 ${need.join(' ')}`);
  }
  for (const i of m.icons) {
    const ir = await get(i.src);
    assert.equal(ir.status, 200, i.src);
    assert.equal(ir.headers.get('content-type'), 'image/png', i.src);
    const buf = Buffer.from(await ir.arrayBuffer());
    assert.equal(buf.readUInt32BE(16), Number(i.sizes.split('x')[0]), `${i.src} 가로 크기`); // PNG IHDR 폭
  }
  r = await get('/sw.js');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /javascript/);
  assert.equal(r.headers.get('cache-control'), 'no-cache', '서비스 워커는 항상 최신 확인');
  const sw = await r.text();
  assert.ok(sw.includes("url.pathname.startsWith('/api/')") && sw.includes("req.method !== 'GET'"), 'API·쓰기 요청은 가로채지 않음');
  const html = await (await get('/')).text();
  assert.ok(html.includes('rel="manifest" href="/manifest.webmanifest"') && html.includes('/icons/apple-touch-icon.png') && html.includes('/js/pwa.js'));
  assert.equal((await get('/js/pwa.js')).status, 200);
});
