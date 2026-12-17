'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, makeImage } = require('./helpers');

/**
 * 인포크 등록할 것 사진: 게시물 첨부 사진이 아니라 쿠팡 상품 대표 사진을 보여 주고 저장한다 (2026-12-17).
 * 쿠팡 사진은 다른 사이트 주소라 브라우저에서 바로 저장이 막히므로 /api/inpock/:id/image 가 서버에서 대신 받아 넘긴다.
 */
const dir = setupEnv('inpock-image');
const { createApp } = require('../server/app');
const db = require('../server/db');
const assets = require('../server/services/assets');
const crosspost = require('../server/services/crosspost');

const PW = 'Str0ng!Passw0rd';
const CP_IMG = 'https://thumbnail.coupangcdn.com/thumbnails/remote/492x492ex/image/retail/images/123.jpg';

let base;
let server;
let owner;
let ownerCookie;
let pid;
let candId;
let postImg;
let ppId;

async function call(method, path, { body, cookie, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(method === 'GET' ? {} : { 'x-requested-with': 'thread-autopilot' }),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const sc = res.headers.get('set-cookie');
  return { res, cookie: sc ? sc.split(';')[0] : null };
}

test.before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;

  const signup = await call('POST', '/api/auth/signup', { body: { email: 'owner@x.co', name: '운영자', password: PW } });
  assert.equal(signup.res.status, 200);
  owner = (await signup.res.json()).user.id;
  ownerCookie = signup.cookie;

  pid = Number(db.run("INSERT INTO products (owner_id, title, stage) VALUES (?, '접이식 선반', 'write')", owner).lastInsertRowid);
  candId = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, image, url, score, verdict) VALUES (?, '4242', '접이식 선반', ?, 'https://www.coupang.com/vp/products/4242', 95, 'same')", pid, CP_IMG).lastInsertRowid);
  db.run("UPDATE products SET matched_candidate_id = ?, match_status = 'matched' WHERE id = ?", candId, pid);

  postImg = await assets.saveBuffer({ ownerId: owner, productId: pid, buffer: makeImage(dir, 'post.png', 'blue', '600x800'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const acctId = Number(db.run("INSERT INTO social_accounts (owner_id, platform, external_id, username, enc_secret, settings) VALUES (?, 'instagram', '17841400000000001', 'headbuyer.zip', 'x', '{}')", owner).lastInsertRowid);
  const jobId = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key) VALUES (?,?,?,?,?,?,?)",
    pid, owner, JSON.stringify([postImg.id]), '본문', '댓글', new Date().toISOString(), `inpock-image-${pid}`).lastInsertRowid);
  ppId = Number(db.run("INSERT INTO platform_posts (owner_id, publication_id, product_id, platform, account_id, caption, comment_text, link_no, status, inpock_status) VALUES (?,?,?,'instagram',?,?,?,25,'scheduled','todo')",
    owner, jobId, pid, acctId, '본문', '댓글').lastInsertRowid);
});

test.after(() => server && server.close());

test('인포크 사진: 게시물 첨부 사진보다 쿠팡 상품 대표 사진을 먼저 쓰고, 없을 때만 순서대로 폴백한다', async () => {
  // 1) 연결한 쿠팡 후보의 대표 사진
  let item = crosspost.inpockList(owner).find((x) => x.id === ppId);
  assert.ok(item, '인포크 등록할 것에 있음');
  assert.equal(item.link_no_text, '025');
  assert.equal(item.image.source, 'coupang');
  assert.equal(item.image.url, `/api/inpock/${ppId}/image?preview=1`, '미리보기도 프록시 라우트(같은 출처)');
  assert.equal(item.image.file_url, `/api/inpock/${ppId}/image`, '저장도 서버가 대신 받아 파일로 넘김');
  assert.equal(item.image.file_name, '025.jpg');
  assert.notEqual(item.image.asset_id, postImg.id, '게시물 첨부 사진이 아님');

  // 2) 후보 사진이 비어 있으면 저장해 둔 쿠팡 검색 결과의 대표 사진
  db.run('UPDATE coupang_candidates SET image = NULL WHERE id = ?', candId);
  db.run("INSERT INTO coupang_search_cache (keyword, result, created_at) VALUES ('k', ?, ?)",
    JSON.stringify([{ coupang_product_id: '4242', name: '접이식 선반', image: 'https://img1a.coupangcdn.com/image/retail/images/abc.png' }]), db.now());
  item = crosspost.inpockList(owner).find((x) => x.id === ppId);
  assert.equal(item.image.source, 'coupang');
  assert.equal(item.image.file_name, '025.png');
  assert.equal(item.image.file_url, `/api/inpock/${ppId}/image`);
  db.run('DELETE FROM coupang_search_cache');

  // 3) 그래도 없으면 상품 발굴(discovery_products)에서 확인한 쿠팡 사진
  const did = Number(db.run("INSERT INTO discovery_products (owner_id, name, name_key, product_id, coupang) VALUES (?, '접이식 선반', '접이식선반', ?, ?)",
    owner, pid, JSON.stringify({ image: 'https://img1a.coupangcdn.com/image/discovery.jpg' })).lastInsertRowid);
  item = crosspost.inpockList(owner).find((x) => x.id === ppId);
  assert.equal(item.image.source, 'coupang');
  assert.equal(item.image.file_name, '025.jpg');
  db.run('UPDATE discovery_products SET coupang = NULL WHERE id = ?', did);

  // 4) 매칭 때 내려받아 둔 쿠팡 상품 사진 자산(source_type='coupang')
  const cpAsset = await assets.saveBuffer({ ownerId: owner, productId: pid, buffer: makeImage(dir, 'cp.png', 'red', '500x500'), kind: 'original_image', sourceType: 'coupang', rights: 'supplier' });
  item = crosspost.inpockList(owner).find((x) => x.id === ppId);
  assert.equal(item.image.source, 'coupang');
  assert.equal(item.image.asset_id, cpAsset.id);
  assert.equal(item.image.file_url, `/api/assets/${cpAsset.id}/file`);
  assert.equal(item.image.file_name, '025.png');

  // 5) 쿠팡 사진이 하나도 없을 때만 기존 게시물 첨부 사진으로
  db.run('UPDATE media_assets SET deleted_at = ? WHERE id = ?', db.now(), cpAsset.id);
  item = crosspost.inpockList(owner).find((x) => x.id === ppId);
  assert.equal(item.image.source, 'post');
  assert.equal(item.image.asset_id, postImg.id);
  assert.equal(item.image.file_url, `/api/assets/${postImg.id}/file`);

  // 라우트 시험을 위해 후보 사진 복구
  db.run('UPDATE coupang_candidates SET image = ? WHERE id = ?', CP_IMG, candId);
  assert.equal(crosspost.inpockList(owner).find((x) => x.id === ppId).image.source, 'coupang');
});

test('GET /api/inpock/:id/image: 쿠팡 상품 사진을 서버가 받아 번호 파일명(025.jpg)으로 내려준다 · 미리보기 inline · 남의 것은 404', async () => {
  const cpImg = makeImage(dir, 'cp-route.png', 'green', '400x400');
  const origFetch = global.fetch;
  let hits = [];
  let upstream = () => new Response(cpImg, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  global.fetch = async (u, o = {}) => {
    if (String(u) === CP_IMG) { hits.push(String(u)); return upstream(); }
    return origFetch(u, o);
  };
  try {
    // 로그인 없으면 401
    assert.equal((await fetch(`${base}/api/inpock/${ppId}/image`)).status, 401);

    // 사진 저장: attachment + 번호에 맞춘 파일 이름
    let res = await fetch(`${base}/api/inpock/${ppId}/image`, { headers: { cookie: ownerCookie } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /^image\/jpeg/);
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="025.jpg"; filename*=UTF-8\'\'025.jpg');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), cpImg);
    assert.deepEqual(hits, [CP_IMG], '서버가 쿠팡 사진 주소를 대신 불러옴');

    // 미리보기: inline
    res = await fetch(`${base}/api/inpock/${ppId}/image?preview=1`, { headers: { cookie: ownerCookie } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition') || '', /^inline; filename="025\.jpg"/);
    await res.arrayBuffer();

    // 다른 사용자는 404
    const other = await call('POST', '/api/auth/signup', { body: { email: 'other@x.co', name: '다른 사람', password: PW } });
    assert.equal(other.res.status, 200);
    const oc = other.cookie || (await call('POST', '/api/auth/login', { body: { email: 'other@x.co', password: PW } })).cookie;
    res = await fetch(`${base}/api/inpock/${ppId}/image`, { headers: { cookie: oc } });
    assert.equal(res.status, 404);
    await res.arrayBuffer();

    // 쿠팡 응답이 이미지가 아니면 실패
    upstream = () => new Response('<html>blocked</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    res = await fetch(`${base}/api/inpock/${ppId}/image`, { headers: { cookie: ownerCookie } });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error.code, 'IMAGE_URL_FETCH_FAILED');

    // 쿠팡 사진이 없으면 게시물 사진으로 폴백해 같은 라우트로 내려준다
    db.run('UPDATE coupang_candidates SET image = NULL WHERE id = ?', candId);
    res = await fetch(`${base}/api/inpock/${ppId}/image`, { headers: { cookie: ownerCookie } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition') || '', /^attachment; filename="025\.png"/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), assets.readFile(postImg));
    db.run('UPDATE coupang_candidates SET image = ? WHERE id = ?', CP_IMG, candId);
  } finally {
    global.fetch = origFetch;
  }
});
