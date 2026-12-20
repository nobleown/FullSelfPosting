'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, mockFetch, json } = require('./helpers');

/**
 * 인스타그램 통합 로그인 토큰 (2026-12-20): Meta 통합 로그인으로 바뀐 앱의 "토큰 생성"은 EAA… 토큰을 준다.
 * graph.instagram.com 은 이 토큰을 "Cannot parse access token"으로 거부하고 graph.facebook.com 에서만 읽힌다.
 * 계정 확인·게시·댓글·한도·삭제가 모두 graph.facebook.com 의 /{인스타그램 계정 ID} 로 가는지 (외부 API는 모의 응답).
 */
setupEnv('igmeta');
const db = require('../server/db');
db.open();
const social = require('../server/services/social');
const ig = require('../server/providers/instagram');

const OWNER = 1;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
const EAA = 'EAAPZtest0123456789abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
const IGID = '17841429477293240';
const fbHost = /^https:\/\/graph\.facebook\.com\/v[\d.]+\//;
const noIgHost = (calls) => assert.ok(!calls.some((c) => /graph\.instagram\.com/.test(c.url)), 'EAA 토큰은 graph.instagram.com 으로 보내지 않음');
const userErr = () => json(400, { error: { message: '(#100) Tried accessing nonexisting field (user_id) on node type (ShadowIGUser)', type: 'OAuthException', code: 100 } });

test('EAA… 토큰으로 인스타그램 계정 추가: /me → 계정 확인, 만료 없음, 화면에 토큰 원문 없음', async () => {
  const m = mockFetch([
    [/graph\.facebook\.com\/v[\d.]+\/me\?fields=user_id/, () => userErr()],
    [/graph\.facebook\.com\/v[\d.]+\/me\?fields=id%2Cusername/, () => json(200, { id: IGID, username: 'deuktem.fairy', name: '득템요정', profile_picture_url: 'https://cdn.example/p.jpg' })],
    [/graph\.facebook\.com\/v[\d.]+\/debug_token\?/, () => json(200, { data: { is_valid: true, expires_at: 0, scopes: ['instagram_basic', 'instagram_content_publish'] } })],
  ]);
  const { account } = await social.addInstagram(OWNER, { access_token: ` "${EAA}" ` });
  m.restore();
  noIgHost(m.calls);
  assert.ok(m.calls.every((c) => fbHost.test(c.url)));
  assert.equal(account.external_id, IGID);
  assert.equal(account.display, '@deuktem.fairy');
  assert.equal(account.token_kind, 'meta');
  assert.equal(account.token_expires_at, null, 'debug_token expires_at 0 = 만료 없음');
  assert.equal(account.picture, 'https://cdn.example/p.jpg');
  assert.ok(!JSON.stringify(account).includes(EAA));
  assert.equal(social.resolve(OWNER, account.id).access_token, EAA);

  // 갱신은 건너뜀 (EAA 토큰엔 ig_refresh_token 이 없음) — 자동 갱신 대상이어도 요청을 보내지 않음
  db.run('UPDATE social_accounts SET meta = ? WHERE id = ?', JSON.stringify({ token_expires_at: new Date(Date.now() + 3 * 86400000).toISOString(), token_set_at: new Date(Date.now() - 50 * 86400000).toISOString() }), account.id);
  const m2 = mockFetch([]);
  assert.deepEqual(await social.refresh(account.id), { ok: true, skipped: true });
  let logged = null;
  await social.refreshDue((...a) => { logged = a; });
  m2.restore();
  assert.equal(m2.calls.length, 0);
  assert.equal(logged, null);
  assert.equal(social.getOwned(OWNER, account.id).token_expires_at.slice(0, 4), String(new Date(Date.now() + 3 * 86400000).getUTCFullYear()), '만료일은 그대로');
});

test('EAA… 토큰 게시 경로: 컨테이너·상태·게시·주소·댓글·한도·삭제 모두 graph.facebook.com /{계정 ID}', async () => {
  const acct = { access_token: EAA, external_id: IGID };
  const form = (o) => new URLSearchParams(o.body || '');
  const seen = {};
  const m = mockFetch([
    [(u, o) => u.includes(`/${IGID}/media?`) && o.method === 'POST', (u, o) => { seen.media = Object.fromEntries(form(o)); assert.equal(new URL(u).searchParams.get('access_token'), EAA); return json(200, { id: 'C1' }); }],
    [/\/C1\?fields=status_code/, () => json(200, { status_code: 'FINISHED' })],
    [(u, o) => u.includes(`/${IGID}/media_publish?`) && o.method === 'POST', (u, o) => { seen.publish = form(o).get('creation_id'); return json(200, { id: '18000000000000009' }); }],
    [/\/18000000000000009\?fields=id%2Cpermalink/, () => json(200, { id: '18000000000000009', permalink: 'https://www.instagram.com/reel/XYZ/' })],
    [(u, o) => /\/18000000000000009\/comments/.test(u) && o.method === 'POST', (u, o) => { seen.comment = form(o).get('message'); return json(200, { id: 'CM1' }); }],
    [new RegExp(`/${IGID}/content_publishing_limit`), () => json(200, { data: [{ quota_usage: 3, config: { quota_total: 100 } }] })],
    [(u, o) => /\/18000000000000009\?/.test(u) && o.method === 'DELETE', () => json(200, { success: true })],
  ]);
  const c = await ig.createContainer(OWNER, acct, { media_type: 'REELS', video_url: 'https://x.example/v.mp4', caption: '본문' });
  assert.equal(c, 'C1');
  assert.equal(seen.media.media_type, 'REELS');
  assert.equal(seen.media.caption, '본문');
  assert.equal((await ig.containerStatus(OWNER, acct, 'C1')).status, 'FINISHED');
  assert.equal(await ig.publish(OWNER, acct, 'C1'), '18000000000000009');
  assert.equal(seen.publish, 'C1');
  assert.equal((await ig.getMedia(OWNER, acct, '18000000000000009')).permalink, 'https://www.instagram.com/reel/XYZ/');
  assert.equal(await ig.comment(OWNER, acct, '18000000000000009', '🔗 프로필링크 1번'), 'CM1');
  assert.equal(seen.comment, '🔗 프로필링크 1번');
  assert.deepEqual(await ig.publishingLimit(OWNER, acct), { used: 3, total: 100 });
  assert.equal(await ig.deleteMedia(OWNER, acct, '18000000000000009'), true);
  m.restore();
  noIgHost(m.calls);
  assert.ok(m.calls.every((c2) => fbHost.test(c2.url)));
  assert.ok(!m.calls.some((c2) => /\/me\//.test(c2.url)), 'EAA 토큰은 /me/media 가 아니라 /{계정 ID}/media');
  // 사용량 기록에 토큰·계정 ID 원문이 남지 않음
  assert.ok(!JSON.stringify(db.all('SELECT endpoint FROM api_usage')).includes(EAA));
  assert.ok(db.one("SELECT id FROM api_usage WHERE endpoint = 'instagram(fb) POST /:id/media_publish'"));

  // IGAA 토큰은 예전처럼 graph.instagram.com /me
  const m2 = mockFetch([[(u, o) => /graph\.instagram\.com\/v[\d.]+\/me\/media\?/.test(u) && o.method === 'POST', () => json(200, { id: 'C2' })]]);
  assert.equal(await ig.createContainer(OWNER, { access_token: 'IGAAtest0123456789abcdefghijklmnopqrstuvwxyz', external_id: IGID }, { image_url: 'https://x.example/a.jpg' }), 'C2');
  m2.restore();
});

test('EAA… 토큰: 페이지에 연결된 계정 찾기 · 여러 개면 고르기 · 계정 ID 직접 입력 · 틀린 토큰·못 찾음 안내', async () => {
  const meErr = [/graph\.facebook\.com\/v[\d.]+\/me\?fields=/, () => json(400, { error: { message: '(#100) Tried accessing nonexisting field (username) on node type (User)', type: 'OAuthException', code: 100 } })];
  const TOK2 = `${EAA}page`;
  // 페이스북 사용자 토큰처럼 /me 가 사람이면 관리하는 페이지의 인스타그램 계정 → 2개면 고르게
  let m = mockFetch([
    meErr,
    [/\/me\/accounts\?/, () => json(200, { data: [
      { id: '5551', name: '페이지1', instagram_business_account: { id: '17841400000000011', username: 'shop.one', name: '하나' } },
      { id: '5552', name: '페이지2', instagram_business_account: { id: '17841400000000012', username: 'shop.two' } },
      { id: '5553', name: '페이지3' },
    ] })],
  ]);
  const out = await social.addInstagram(OWNER, { access_token: TOK2 });
  m.restore();
  assert.deepEqual(out.choose.map((x) => [x.id, x.username]), [['17841400000000011', 'shop.one'], ['17841400000000012', 'shop.two']]);
  assert.equal(social.list(OWNER, 'instagram').length, 1, '고르기 전에는 저장 안 함');

  // 고른 계정 ID 로 다시 → 그 계정만 확인해서 저장 (만료 시각이 있으면 저장)
  const exp = Math.floor(Date.now() / 1000) + 50 * 86400;
  m = mockFetch([
    [/graph\.facebook\.com\/v[\d.]+\/17841400000000012\?fields=id%2Cusername/, () => json(200, { id: '17841400000000012', username: 'shop.two' })],
    [/\/debug_token\?/, () => json(200, { data: { expires_at: exp } })],
  ]);
  const { account } = await social.addInstagram(OWNER, { access_token: TOK2, ig_user_id: ' 17841400000000012 ' });
  m.restore();
  assert.equal(account.username, 'shop.two');
  assert.equal(Date.parse(account.token_expires_at), exp * 1000);

  // 시스템 사용자 토큰처럼 맡겨진 인스타그램 계정으로 찾음
  m = mockFetch([
    meErr,
    [/\/me\/accounts\?/, () => json(200, { data: [] })],
    [/\/me\/assigned_instagram_accounts\?/, () => json(200, { data: [{ id: '17841400000000014', username: 'shop.four' }] })],
  ]);
  assert.equal((await social.addInstagram(OWNER, { access_token: `${EAA}four` })).account.username, 'shop.four');
  m.restore();

  // debug_token 이 허용 계정 ID 를 알려주면 그걸로 찾음
  const noAssigned = [/\/me\/assigned_instagram_accounts\?/, () => json(400, { error: { message: '(#100) Tried accessing nonexisting field (assigned_instagram_accounts)', type: 'OAuthException', code: 100 } })];
  m = mockFetch([
    meErr,
    [/\/me\/accounts\?/, () => json(200, { data: [] })],
    noAssigned,
    [/\/debug_token\?/, () => json(200, { data: { expires_at: 0, granular_scopes: [{ scope: 'pages_show_list', target_ids: ['5551'] }, { scope: 'instagram_basic', target_ids: ['17841400000000013'] }] } })],
    [/\/17841400000000013\?fields=/, () => json(200, { id: '17841400000000013', username: 'shop.three' })],
  ]);
  assert.equal((await social.addInstagram(OWNER, { access_token: `${EAA}three` })).account.username, 'shop.three');
  m.restore();

  // 아무 데서도 못 찾으면 계정 ID 칸을 안내 + 단계별 결과(토큰 없음)를 "상세"에
  m = mockFetch([meErr, [/\/me\/accounts\?/, () => json(200, { data: [] })], noAssigned, [/\/debug_token\?/, () => json(200, { data: {} })]]);
  await assert.rejects(social.addInstagram(OWNER, { access_token: `${EAA}none` }), (e) => e.code === 'VALIDATION' && /찾지 못했어요/.test(e.message) && /1784/.test(e.hint) && /토큰 칸 바로 아래/.test(e.hint) && e.fields.includes('ig_user_id')
    && /\/me\(user_id\): PROVIDER_BAD_REQUEST/.test(e.detail) && /\/me\/accounts: ok n=0/.test(e.detail) && /\/debug_token: ok n=0/.test(e.detail) && !e.detail.includes(EAA));
  m.restore();
  await assert.rejects(social.addInstagram(OWNER, { access_token: `${EAA}none`, ig_user_id: 'deuktem.fairy' }), (e) => e.code === 'VALIDATION' && /숫자/.test(e.message));

  // 틀린 토큰: 바로 토큰 오류 (다른 방법을 계속 시도하지 않음), 토큰 원문은 메시지에 없음
  m = mockFetch([[/graph\.facebook\.com/, () => json(400, { error: { message: 'Invalid OAuth access token - Cannot parse access token', type: 'OAuthException', code: 190 } })]]);
  await assert.rejects(social.addInstagram(OWNER, { access_token: `${EAA}bad` }), (e) => e.code === 'PROVIDER_AUTH_FAILED' && /유효하지 않아요/.test(e.message) && /EAA/.test(e.hint) && !e.message.includes(EAA));
  assert.equal(m.calls.length, 1);
  m.restore();
  // 계정 ID 를 이 토큰으로 못 읽음
  m = mockFetch([[/\/17841400000000099\?/, () => json(400, { error: { message: 'Unsupported get request. Object with ID does not exist', type: 'GraphMethodException', code: 100 } })]]);
  await assert.rejects(social.addInstagram(OWNER, { access_token: `${EAA}x`, ig_user_id: '17841400000000099' }), (e) => /17841400000000099/.test(e.message) && /읽지 못했어요/.test(e.message));
  m.restore();
  // 네트워크 오류는 "못 찾음"으로 바꾸지 않음
  m = mockFetch([]);
  await assert.rejects(social.addInstagram(OWNER, { access_token: `${EAA}net` }), (e) => e.code === 'PROVIDER_NETWORK');
  m.restore();
});

test('EAA… 계정: 연결 테스트·토큰 교체는 저장된 계정 ID 로 확인 · IGAA 계정을 EAA 토큰으로 교체', async () => {
  const a = social.list(OWNER, 'instagram').find((x) => x.username === 'deuktem.fairy');
  let m = mockFetch([
    [new RegExp(`graph\\.facebook\\.com/v[\\d.]+/${IGID}\\?fields=id%2Cusername`), () => json(200, { id: IGID, username: 'deuktem.fairy', profile_picture_url: 'https://cdn.example/p2.jpg' })],
    [new RegExp(`/${IGID}/content_publishing_limit`), () => json(200, { data: [{ quota_usage: 1, config: { quota_total: 100 } }] })],
  ]);
  const t = await social.test(OWNER, a.id);
  m.restore();
  noIgHost(m.calls);
  assert.equal(t.status, 'connected');
  assert.equal(t.picture, 'https://cdn.example/p2.jpg');

  // IGAA 로 연결했던 계정에 같은 계정의 EAA 토큰을 넣으면 교체 (계정 ID 가 같아야)
  const IGAA = 'IGAAtest0123456789abcdefghijklmnopqrstuvwxyz0123456789';
  m = mockFetch([[/graph\.instagram\.com\/v[\d.]+\/me\?fields=user_id/, () => json(200, { user_id: '17841400000000077', id: '9001', username: 'old.igaa', account_type: 'BUSINESS' })]]);
  const { account: old } = await social.addInstagram(OWNER, { access_token: IGAA });
  m.restore();
  assert.equal(old.token_kind, 'instagram');
  assert.ok(old.token_expires_at, 'IGAA 토큰은 60일');
  m = mockFetch([
    [/graph\.facebook\.com\/v[\d.]+\/17841400000000077\?fields=/, () => json(200, { id: '17841400000000077', username: 'old.igaa' })],
    [/\/debug_token\?/, () => json(200, { data: { expires_at: 0 } })],
  ]);
  const up = await social.update(OWNER, old.id, { access_token: `${EAA}swap` });
  m.restore();
  assert.equal(up.token_kind, 'meta');
  assert.equal(up.token_expires_at, null);
  assert.equal(social.resolve(OWNER, old.id).access_token, `${EAA}swap`);
  // 다른 계정의 토큰이면 거부
  m = mockFetch([[/graph\.facebook\.com\/v[\d.]+\/17841400000000077\?fields=/, () => json(200, { id: '17841400000000088', username: 'other' })]]);
  await assert.rejects(social.update(OWNER, old.id, { access_token: `${EAA}other` }), (e) => /다른 계정/.test(e.message));
  m.restore();
});
