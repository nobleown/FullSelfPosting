'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, makeImage, mockFetch, json } = require('./helpers');

/**
 * 쿠팡파트너스 채널 아이디 3개 분리 (2026-12-19)
 *  - 스레드 buyerthread · 인스타그램 buyerinsta (인포크 프로필링크) · 페이스북 buyerfacebook
 *  - 기존 단일 channel_id(headbuyer)와 그 링크는 레거시로 보존·폴백
 */
const dir = setupEnv('coupang-channel-ids');
process.env.PUBLIC_BASE_URL = 'https://autopilot.example.com';
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const settings = require('../server/settings');
const sec = require('../server/security');
const assets = require('../server/services/assets');
const matching = require('../server/services/matching');
const channelLinks = require('../server/services/channel-links');
const crosspost = require('../server/services/crosspost');
const publisher = require('../server/services/publisher');
const metrics = require('../server/services/metrics');
const coupang = require('../server/providers/coupang');

const ADMIN = 1;
const MEMBER = 2;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '운영자', 'x', 'admin')");
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (2, 'member@x.co', '회원', 'x', 'member')");
const KEYS = { access_key: 'ak-123456789', secret_key: 'sk-123456789' };

/** 쿠팡 딥링크 모의: 보낸 subId 별로 다른 단축 주소를 돌려준다 */
function deeplinkMock(sent) {
  return [/deeplink/, (u, o) => {
    const body = JSON.parse(o.body);
    const sub = body.subId || 'none';
    sent.push(body);
    const pid = body.coupangUrls[0].match(/products\/(\d+)/)?.[1] || '0';
    return json(200, { rCode: '0', data: [{ originalUrl: body.coupangUrls[0], shortenUrl: `https://link.coupang.com/a/${sub}_${pid}`, landingUrl: `https://link.coupang.com/re/AFFSDP?lptag=AF1&pageKey=${pid}&subid=${sub}` }] });
  }];
}

test('채널 아이디 결정: 운영 기본 매핑(buyerthread·buyerinsta·buyerfacebook)과 저장값·레거시 headbuyer 호환', () => {
  // 운영자 + 기존 channel_id headbuyer → 플랫폼별 기본 매핑
  creds.save(ADMIN, 'coupang', { ...KEYS, channel_id: 'headbuyer' });
  assert.equal(coupang.channelId(ADMIN), 'headbuyer', '기존 단일 채널 아이디는 레거시로 보존');
  assert.deepEqual(['threads', 'instagram', 'facebook'].map((p) => coupang.channelIdFor(ADMIN, p)), ['buyerthread', 'buyerinsta', 'buyerfacebook']);
  assert.deepEqual(coupang.channelDefaults(ADMIN), { threads: 'buyerthread', instagram: 'buyerinsta', facebook: 'buyerfacebook' });
  assert.equal(coupang.channelIdFor(ADMIN), 'headbuyer', '플랫폼을 안 주면 기존 channelId 와 같음');

  // 플랫폼별 저장값이 있으면 그것이 우선 (저장·검증·화면 노출)
  creds.save(ADMIN, 'coupang', { channel_id: 'headbuyer', channel_id_threads: ' mythread ', channel_id_instagram: 'myinsta' });
  const masked = creds.list(ADMIN).find((x) => x.provider === 'coupang').masked;
  assert.equal(masked.channel_id_threads, 'mythread');
  assert.equal(masked.channel_id_instagram, 'myinsta');
  assert.equal(masked.channel_id_facebook, null);
  assert.equal(coupang.channelIdFor(ADMIN, 'threads'), 'mythread');
  assert.equal(coupang.channelIdFor(ADMIN, 'instagram'), 'myinsta');
  assert.equal(coupang.channelIdFor(ADMIN, 'facebook'), 'buyerfacebook', '저장 안 한 플랫폼은 기본값');
  assert.deepEqual(coupang.channelDefaults(ADMIN), { threads: 'mythread', instagram: 'myinsta', facebook: 'buyerfacebook' });
  assert.throws(() => creds.save(ADMIN, 'coupang', { ...KEYS, channel_id: 'headbuyer', channel_id_threads: 'bad id' }), (e) => e.code === 'VALIDATION' && e.message.includes('채널 아이디'));

  // 운영자가 아닌 회원, 또는 다른 channel_id 를 쓰는 계정에는 운영 채널 기본값을 넣지 않는다
  creds.save(MEMBER, 'coupang', { ...KEYS, channel_id: 'headbuyer' });
  assert.equal(coupang.channelIdFor(MEMBER, 'threads'), 'headbuyer');
  assert.equal(coupang.channelDefaults(MEMBER), null);
  creds.save(MEMBER, 'coupang', KEYS);
  assert.equal(coupang.channelIdFor(MEMBER, 'threads'), null);
  creds.save(ADMIN, 'coupang', { ...KEYS, channel_id: 'threads01' });
  assert.deepEqual(['threads', 'instagram', 'facebook'].map((p) => coupang.channelIdFor(ADMIN, p)), ['threads01', 'threads01', 'threads01']);
  assert.equal(coupang.channelDefaults(ADMIN), null);
  creds.remove(MEMBER, 'coupang');
  creds.save(ADMIN, 'coupang', { ...KEYS, channel_id: 'headbuyer' });
});

test('상품 링크 생성: 같은 쿠팡 상품에 스레드·인스타그램·페이스북 3개 채널 링크를 각각 만들어 저장한다', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, matched_candidate_id) VALUES (?, '채널 분리 상품', NULL)", ADMIN).lastInsertRowid);
  const cid = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, verdict, score, image_view) VALUES (?, '555', '후보', 'same', 90, 'visible')", pid).lastInsertRowid);
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cid, pid);
  const sent = [];
  const mk = mockFetch([deeplinkMock(sent)]);
  const p = await matching.createAffiliateLink(ADMIN, pid);
  mk.restore();
  assert.deepEqual(sent.map((b) => b.subId).sort(), ['buyerfacebook', 'buyerinsta', 'buyerthread'], '채널별로 다른 subId 로 딥링크 호출');
  assert.equal(sent.length, 3);
  assert.equal(p.affiliate.sub_id, 'buyerthread', '대표(스레드) 링크');
  assert.equal(p.affiliate.shorten_url, 'https://link.coupang.com/a/buyerthread_555');
  assert.deepEqual(Object.fromEntries(Object.entries(p.affiliate.channels).map(([k, v]) => [k, [v.sub_id, v.shorten_url]])), {
    threads: ['buyerthread', 'https://link.coupang.com/a/buyerthread_555'],
    instagram: ['buyerinsta', 'https://link.coupang.com/a/buyerinsta_555'],
    facebook: ['buyerfacebook', 'https://link.coupang.com/a/buyerfacebook_555'],
  });
  // 채널별 링크 바꾸기: 알려진 링크만 바꾸고, 사용자가 직접 바꾼 다른 링크는 건드리지 않는다
  const aff = p.affiliate;
  assert.equal(channelLinks.swapLink(`댓글 👉 ${aff.shorten_url}`, aff, 'facebook'), '댓글 👉 https://link.coupang.com/a/buyerfacebook_555');
  assert.equal(channelLinks.swapLink(`댓글 👉 ${aff.channels.facebook.shorten_url}`, aff, 'threads'), '댓글 👉 https://link.coupang.com/a/buyerthread_555');
  assert.equal(channelLinks.swapLink('직접 링크 👉 https://link.coupang.com/a/CUSTOM', aff, 'threads'), '직접 링크 👉 https://link.coupang.com/a/CUSTOM');

  // 기존 채널 아이디만 있고 플랫폼별 저장값이 없으면(단일 값) 딥링크를 한 번만 불러 세 플랫폼이 같은 링크
  creds.save(ADMIN, 'coupang', { ...KEYS, channel_id: 'threads01' });
  db.run("UPDATE products SET affiliate = '{}' WHERE id = ?", pid);
  const sent2 = [];
  const mk2 = mockFetch([deeplinkMock(sent2)]);
  const p2 = await matching.createAffiliateLink(ADMIN, pid);
  mk2.restore();
  assert.equal(sent2.length, 1);
  assert.equal(sent2[0].subId, 'threads01');
  assert.equal(p2.affiliate.channels.instagram.shorten_url, p2.affiliate.shorten_url);
  creds.save(ADMIN, 'coupang', { ...KEYS, channel_id: 'headbuyer' });
});

test('기존 상품 호환: 채널별 링크가 없는 상품은 온디맨드로 만들고 대표 링크는 남겨 폴백한다', async () => {
  const LEGACY = 'https://link.coupang.com/a/OLDHEAD';
  const pid = Number(db.run("INSERT INTO products (owner_id, title, matched_candidate_id, affiliate) VALUES (?, '기존 상품', NULL, ?)",
    ADMIN, JSON.stringify({ shorten_url: LEGACY, sub_id: 'headbuyer', coupang_product_id: '777', via: 'deeplink', original_url: 'https://www.coupang.com/vp/products/777' })).lastInsertRowid);
  const cid = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, verdict, score, image_view) VALUES (?, '777', '기존 후보', 'same', 90, 'visible')", pid).lastInsertRowid);
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', cid, pid);
  // 아직 채널별 링크가 없으면 기존 링크로 안전하게 폴백
  let aff = db.J(db.one('SELECT affiliate FROM products WHERE id = ?', pid).affiliate, {});
  assert.equal(channelLinks.linkFor(aff, 'facebook'), LEGACY);
  assert.equal(channelLinks.swapLink(`댓글 ${LEGACY}`, aff, 'facebook'), `댓글 ${LEGACY}`);
  // 온디맨드 생성: 3개 채널 링크를 만들어 채우되 대표 링크(옛 headbuyer 링크)는 그대로 둔다
  const sent = [];
  const mk = mockFetch([deeplinkMock(sent)]);
  const next = await matching.ensureChannelLinks(ADMIN, pid);
  mk.restore();
  assert.deepEqual(sent.map((b) => b.subId).sort(), ['buyerfacebook', 'buyerinsta', 'buyerthread']);
  assert.equal(next.shorten_url, LEGACY, '대표 링크는 보존');
  assert.equal(next.channels.threads.shorten_url, 'https://link.coupang.com/a/buyerthread_777');
  assert.equal(next.channels.instagram.shorten_url, 'https://link.coupang.com/a/buyerinsta_777');
  assert.equal(next.channels.facebook.shorten_url, 'https://link.coupang.com/a/buyerfacebook_777');
  aff = db.J(db.one('SELECT affiliate FROM products WHERE id = ?', pid).affiliate, {});
  assert.equal(channelLinks.linkFor(aff, 'threads'), 'https://link.coupang.com/a/buyerthread_777');
  assert.equal(channelLinks.swapLink(`댓글 👉 ${LEGACY}\n광고`, aff, 'threads'), '댓글 👉 https://link.coupang.com/a/buyerthread_777\n광고', '옛 headbuyer 링크를 스레드 채널 링크로');
  assert.equal(channelLinks.swapLink(`댓글 👉 ${LEGACY}\n광고`, aff, 'facebook'), '댓글 👉 https://link.coupang.com/a/buyerfacebook_777\n광고');
  // 예약할 때도 스레드 본문·댓글은 스레드 채널 링크로 바뀌어 저장된다
  const disc = settings.getSection('publishing').disclosure_text;
  const job = publisher.schedule(ADMIN, pid, { media_asset_ids: [], post_text: '간단한 본문이에요', comment_text: `여기 있어요 👉 ${LEGACY}\n\n${disc}` });
  assert.equal(job.comment_text, `여기 있어요 👉 https://link.coupang.com/a/buyerthread_777\n\n${disc}`);
  publisher.cancel(ADMIN, job.id);
  // 이미 채워진 상품은 다시 호출하지 않는다
  const again = [];
  const mk2 = mockFetch([[/deeplink/, () => { again.push(1); throw new Error('호출되면 안 됨'); }]]);
  await matching.ensureChannelLinks(ADMIN, pid);
  mk2.restore();
  assert.equal(again.length, 0);
});

test('발행·인포크 매핑: 페이스북 본문·댓글은 buyerfacebook 링크, 인포크 목록은 buyerinsta 링크', async () => {
  const U = 41;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'fbmap@x.co', 'f', 'x', 'member')", U);
  creds.save(U, 'coupang', { ...KEYS, channel_id_instagram: 'buyerinsta' });
  const BTH = 'https://link.coupang.com/a/BTHREAD';
  const BIN = 'https://link.coupang.com/a/BINSTA';
  const BFB = 'https://link.coupang.com/a/BFACE';
  const aff = {
    via: 'deeplink', shorten_url: BTH, sub_id: 'buyerthread', coupang_product_id: '555', original_url: 'https://www.coupang.com/vp/products/555',
    channels: {
      threads: { sub_id: 'buyerthread', shorten_url: BTH, via: 'deeplink' },
      instagram: { sub_id: 'buyerinsta', shorten_url: BIN, via: 'deeplink' },
      facebook: { sub_id: 'buyerfacebook', shorten_url: BFB, via: 'deeplink' },
    },
  };
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate) VALUES (?, '채널 매핑 상품', 'write', ?)", U, JSON.stringify(aff)).lastInsertRowid);
  const img = await assets.saveBuffer({ ownerId: U, productId: pid, buffer: makeImage(dir, 'ch.png', 'green', '600x800'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const FB_TOKEN = 'EAApage0123456789abcdefghijklmnopqrstuvwxyz0123456789';
  const fbId = Number(db.run("INSERT INTO social_accounts (owner_id, platform, external_id, name, enc_secret, status, is_default) VALUES (?, 'facebook', '5550001', '살림 페이지', ?, 'connected', 1)",
    U, sec.encrypt(JSON.stringify({ access_token: FB_TOKEN }))).lastInsertRowid);
  const igId = Number(db.run("INSERT INTO social_accounts (owner_id, platform, external_id, username, name, enc_secret, status, is_default) VALUES (?, 'instagram', '17841400000000009', 'ch.test', '채널', ?, 'connected', 1)",
    U, sec.encrypt(JSON.stringify({ access_token: 'IGAA0123456789abcdefghijklmnopqrstuvwxyz0123456789' }))).lastInsertRowid);
  const jobId = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key, publication_status) VALUES (?,?,?,?,?,?,?, 'scheduled')",
    pid, U, JSON.stringify([img.id]), '본문에는 링크 없음', `여기 있어요 👉 ${BTH}\n\n${settings.getSection('publishing').disclosure_text}`, new Date(Date.now() - 1000).toISOString(), `ch-${pid}`).lastInsertRowid);
  const ppId = Number(db.run(`INSERT INTO platform_posts (owner_id, publication_id, product_id, platform, account_id, caption, comment_text, link_no, status, inpock_status)
    VALUES (?,?,?, 'facebook', ?, NULL, NULL, NULL, 'scheduled', NULL)`, U, jobId, pid, fbId).lastInsertRowid);
  const igPpId = Number(db.run(`INSERT INTO platform_posts (owner_id, publication_id, product_id, platform, account_id, caption, comment_text, link_no, status, inpock_status)
    VALUES (?,?,?, 'instagram', ?, '인스타 본문', '인스타 고정 댓글', 25, 'scheduled', 'todo')`, U, jobId, pid, igId).lastInsertRowid);

  const C = { ...crosspost.COMMENT };
  Object.assign(crosspost.COMMENT, { waitMs: 0, checkMs: 0 });
  let fbCaption = null; let fbComment = null;
  const form = (o) => new URLSearchParams(o.body || '');
  const mk = mockFetch([
    [/graph\.facebook\.com.*\/5550001\/photos/, (u, o) => { fbCaption = form(o).get('caption'); return json(200, { id: 'PH1', post_id: '5550001_777' }); }],
    [/graph\.facebook\.com.*\/5550001_777\?fields=permalink_url/, () => json(200, { permalink_url: 'https://www.facebook.com/5550001/posts/777' })],
    [/graph\.facebook\.com.*\/5550001_777\/comments/, (u, o) => { fbComment = form(o).get('message'); return json(200, { id: 'FBC1' }); }],
  ]);
  for (let i = 0; i < 3; i++) await crosspost.tick();
  mk.restore();
  Object.assign(crosspost.COMMENT, C);
  const fbRow = crosspost.getOwned(U, ppId);
  assert.equal(fbRow.status, 'published', fbRow.last_error_message);
  assert.equal(fbCaption, '본문에는 링크 없음');
  assert.equal(fbComment, `여기 있어요 👉 ${BFB}\n\n${settings.getSection('publishing').disclosure_text}`, '페이스북 첫 댓글은 buyerfacebook 링크');

  // 인포크 등록할 것 목록의 쿠팡 링크 = 인스타그램 채널 링크(buyerinsta)
  const items = crosspost.inpockList(U);
  const it = items.find((x) => x.id === igPpId);
  assert.ok(it, '인포크 목록에 있음');
  assert.equal(it.link, BIN);
  assert.ok(it.dm_text.includes(BIN));

  // 채널별 링크가 없는 기존 상품: 목록을 보여 주기 전에 인스타그램 채널 링크를 만들어 채운다
  const legacyPid = Number(db.run("INSERT INTO products (owner_id, title, stage, matched_candidate_id, affiliate) VALUES (?, '기존 인포크 상품', 'write', NULL, ?)",
    U, JSON.stringify({ shorten_url: BTH, sub_id: 'buyerthread', coupang_product_id: '888', original_url: 'https://www.coupang.com/vp/products/888' })).lastInsertRowid);
  const lc = Number(db.run("INSERT INTO coupang_candidates (product_id, coupang_product_id, name, verdict, score, image_view) VALUES (?, '888', '기존 인포크 후보', 'same', 90, 'visible')", legacyPid).lastInsertRowid);
  db.run('UPDATE products SET matched_candidate_id = ? WHERE id = ?', lc, legacyPid);
  const job2 = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, comment_text, scheduled_at, dedupe_key, publication_status) VALUES (?,?,?,?,?,?,?, 'scheduled')",
    legacyPid, U, JSON.stringify([img.id]), '본문', `링크 ${BTH}`, new Date().toISOString(), `ch-legacy-${legacyPid}`).lastInsertRowid);
  const legacyPpId = Number(db.run(`INSERT INTO platform_posts (owner_id, publication_id, product_id, platform, account_id, caption, comment_text, link_no, status, inpock_status)
    VALUES (?,?,?, 'instagram', ?, '인스타 본문', '고정 댓글', 26, 'scheduled', 'todo')`, U, job2, legacyPid, igId).lastInsertRowid);
  const sent = [];
  const mk2 = mockFetch([deeplinkMock(sent)]);
  await crosspost.ensureInpockLinks(U);
  mk2.restore();
  assert.deepEqual(sent.map((b) => b.subId), ['buyerinsta'], '인포크에 필요한 인스타그램 채널 링크만 온디맨드 생성');
  const it2 = crosspost.inpockList(U).find((x) => x.id === legacyPpId);
  assert.equal(it2.link, 'https://link.coupang.com/a/buyerinsta_888');
  const aff2 = db.J(db.one('SELECT affiliate FROM products WHERE id = ?', legacyPid).affiliate, {});
  assert.equal(aff2.shorten_url, BTH, '대표 링크는 그대로');
});

test('성과 집계: coupang_daily 를 채널별(buyerthread·buyerinsta·buyerfacebook·기존 headbuyer)로 요약하고 어제(KST)·최근 7일·글별 breakdown 을 내려준다', () => {
  const U = 42;
  db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'chmet@x.co', 'm', 'x', 'member')", U);
  const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
  const DAY = 86400000;
  const d0 = ymd(Date.now()); const d1 = ymd(Date.now() - DAY); const d2 = ymd(Date.now() - 2 * DAY);
  const ins = (date, sub, key, clicks, orders = 0, gmv = 0, commission = 0, purchases = 0) => db.run(
    "INSERT INTO coupang_daily (owner_id, sub_id, product_key, date, clicks, orders, gmv, commission, purchases, fetched_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    U, sub, key, date, clicks, orders, gmv, commission, purchases, db.now());
  // 어제: 세 채널 + 기존 headbuyer
  ins(d1, 'buyerthread', '555', 10, 1, 30000, 900, 1);
  ins(d1, 'buyerthread', '777', 0, 3, 0, 0, 1); // 같은 날 같은 채널 별도 구매 행 → 구매건수 2건으로 각각 센다 (수량 3 아님)
  ins(d1, 'buyerinsta', '555', 4);
  ins(d1, 'buyerfacebook', '555', 3);
  ins(d1, 'headbuyer', '555', 7, 1, 10000, 300, 1);
  // 오늘: 스레드
  ins(d0, 'buyerthread', '555', 5);
  // 그저께: 페북 + 모르는 채널
  ins(d2, 'buyerfacebook', '666', 2);
  ins(d2, 'someother', '666', 1);
  db.run('INSERT INTO coupang_sync (owner_id, fetched_at) VALUES (?, ?)', U, db.now());

  const aff = { sub_id: 'buyerthread', shorten_url: 'https://link.coupang.com/a/BTHREAD', coupang_product_id: '555',
    channels: { threads: { sub_id: 'buyerthread', shorten_url: 'https://link.coupang.com/a/BTHREAD', platform: 'threads' },
      instagram: { sub_id: 'buyerinsta', shorten_url: 'https://link.coupang.com/a/BINSTA', platform: 'instagram' },
      facebook: { sub_id: 'buyerfacebook', shorten_url: 'https://link.coupang.com/a/BFACE', platform: 'facebook' } } };
  const pid = Number(db.run("INSERT INTO products (owner_id, title, affiliate) VALUES (?, '채널 성과 상품', ?)", U, JSON.stringify(aff)).lastInsertRowid);
  db.run("INSERT INTO publication_jobs (product_id, owner_id, post_text, scheduled_at, dedupe_key, publication_status, platform_post_id, published_at) VALUES (?,?,?,?,?, 'published', 'CHPOST1', ?)",
    pid, U, '글', db.now(), `chmet-${U}`, new Date(Date.now() - DAY).toISOString());

  const s = metrics.summary(U, { days: 30 });
  const by = Object.fromEntries(s.by_channel.map((x) => [x.sub_id, x]));
  assert.deepEqual(['buyerthread', 'buyerinsta', 'buyerfacebook', 'headbuyer'].map((k) => by[k] && [by[k].platform, by[k].clicks, by[k].orders, by[k].gmv, by[k].commission]), [
    ['threads', 15, 4, 30000, 900],
    ['instagram', 4, 0, 0, 0],
    ['facebook', 5, 0, 0, 0],
    ['legacy', 7, 1, 10000, 300],
  ]);
  assert.ok(by.someother && by.someother.platform === 'other' && by.someother.clicks === 1, '모르는 채널은 기타로');
  assert.deepEqual(s.by_channel.slice(0, 4).map((x) => x.sub_id), ['buyerthread', 'buyerinsta', 'buyerfacebook', 'headbuyer'], '정해진 순서');

  // 어제 (KST)
  assert.equal(s.yesterday.ymd, d1);
  assert.equal(s.yesterday.date, `${d1.slice(0, 4)}-${d1.slice(4, 6)}-${d1.slice(6, 8)}`);
  const yb = Object.fromEntries(s.yesterday.by_channel.map((x) => [x.sub_id, x]));
  assert.deepEqual([yb.buyerthread.clicks, yb.buyerinsta.clicks, yb.buyerfacebook.clicks, yb.headbuyer.clicks], [10, 4, 3, 7]);
  assert.deepEqual(s.yesterday.totals, { clicks: 24, orders: 5, purchases: 3, gmv: 40000, commission: 1200 });
  // 상단 합계는 글 연결분이 아니라 세 채널 + 기존 headbuyer 통합 (구매건수는 저장된 행 단위 purchases 합계)
  assert.deepEqual([s.totals.clicks, s.totals.purchases, s.totals.gmv, s.totals.commission], [32, 3, 40000, 1200], '통합 합계');
  const home = metrics.homeStats(U);
  assert.deepEqual([home.days, home.clicks, home.purchases, home.gmv, home.commission], [30, 32, 3, 40000, 1200], '홈 지표 최근 30일 통합');
  // 사이트 기준 구매건수 보정: 입력하면 홈·성과가 그 값을 쓰고 추정값·출처를 남긴다
  const ov = metrics.setPurchaseOverride(U, { days: 30, purchases: 2, period_start: '20261122', period_end: '20261221' });
  assert.deepEqual([ov.purchases, ov.period_start, ov.period_end], [2, '2026-11-22', '2026-12-21']);
  const s2 = metrics.summary(U, { days: 30 });
  assert.deepEqual([s2.totals.purchases, s2.totals.purchases_estimated, s2.totals.purchases_source], [2, 3, 'site'], '성과 구매건수 사이트 기준');
  const home2 = metrics.homeStats(U);
  assert.deepEqual([home2.purchases, home2.purchases_estimated, home2.purchases_source], [2, 3, 'site'], '홈 구매건수 사이트 기준');
  assert.equal(metrics.summary(U, { days: 90 }).totals.purchases_source, 'estimate', '보정 없는 기간은 추정 유지');
  metrics.clearPurchaseOverride(U, 30);
  assert.equal(metrics.homeStats(U).purchases, 3, '보정 해제하면 추정으로 복귀');

  // 최근 7일 추이: 7개 날짜, 오래된 날 → 오늘, 마지막이 오늘
  assert.equal(s.channel_daily.length, 7);
  assert.equal(s.channel_daily[6].ymd, d0);
  assert.equal(s.channel_daily[6].totals.clicks, 5);
  assert.equal(s.channel_daily[5].ymd, d1);
  assert.equal(s.channel_daily[5].totals.clicks, 24);
  const yDay = s.channel_daily[5].by_channel.find((x) => x.sub_id === 'buyerinsta');
  assert.equal(yDay.clicks, 4);

  // 글별 채널 breakdown (같은 상품·같은 기간을 채널별로)
  const post = s.posts.find((x) => x.product_id === pid);
  assert.equal(post.clicks, 15, '기존 글별 클릭은 그 글의 링크 채널(buyerthread) 기준 — 올린 날(어제)부터 오늘 클릭까지');
  const ps = Object.fromEntries((post.channel_stats || []).map((x) => [x.sub_id, x]));
  assert.deepEqual([ps.buyerthread.clicks, ps.buyerinsta.clicks, ps.buyerfacebook.clicks], [15, 4, 3]);
  assert.equal(ps.buyerinsta.label, '인스타그램');
});
