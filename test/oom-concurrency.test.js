'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { setupEnv, makeImage, makeVideo, mockFetch, json } = require('./helpers');

/**
 * 2026-12-16 Render 512MB OOM(매 5분 502) 대응:
 * 1) ffmpeg.prependFrame · reeltitle.apply 의 스레드·필터 스레드 1 · 짧은 x264 미리보기
 * 2) videotitle.prepare 의 thumblead(썸네일 앞프레임) 사전 준비
 * 3) crosspost.tick · publisher.tick · worker.publishTick 병렬 실행
 */
// ffmpeg 실행 인자를 확인하려고 spawn 을 감싼다 (실제 실행은 그대로).
// ffmpeg.js 는 로드할 때 spawn 을 꺼내 쓰므로 다른 서버 모듈보다 먼저 감싸 둔다.
const spawnCalls = [];
let recordSpawn = false;
const realSpawn = cp.spawn;
cp.spawn = function (bin, args, opts) {
  if (recordSpawn) spawnCalls.push({ bin: String(bin), args: Array.isArray(args) ? args.slice() : [] });
  return realSpawn.call(cp, bin, args, opts);
};

const dir = setupEnv('oom-concurrency');
process.env.PUBLIC_BASE_URL = 'https://autopilot.example.com';
const db = require('../server/db');
db.open();
const settings = require('../server/settings');
const creds = require('../server/credentials');
const assets = require('../server/services/assets');
const ffmpeg = require('../server/services/ffmpeg');
const reeltitle = require('../server/services/reeltitle');
const videotitle = require('../server/services/videotitle');
const thumblead = require('../server/services/thumblead');
const publisher = require('../server/services/publisher');
const crosspost = require('../server/services/crosspost');
const social = require('../server/services/social');
const igcaption = require('../server/services/igcaption');

const OWNER = 1;
const LINK = 'https://link.coupang.com/a/OOMTEST1';
const DISC = settings.getSection('publishing').disclosure_text;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
creds.save(OWNER, 'threads', { access_token: 'THAAtesttoken0123456789abcdefghijklmnopqrstuvwxyz', user_id: '777' });
settings.saveSection('budget', { gemini_cost_verified: true });

const flagValues = (args, flag) => args.map((a, i) => (a === flag ? args[i + 1] : null)).filter((v) => v != null);
/** 공통: 512MB 서버용 스레드·필터 스레드 1 설정 */
function assertLowThreads(args, label) {
  const threads = flagValues(args, '-threads');
  assert.ok(threads.length >= 1, `${label}: -threads 있음`);
  assert.deepEqual([...new Set(threads)], ['1'], `${label}: -threads 모두 1 (${threads.join(',')})`);
  assert.deepEqual(flagValues(args, '-filter_threads'), ['1'], `${label}: -filter_threads 1`);
  assert.deepEqual(flagValues(args, '-filter_complex_threads'), ['1'], `${label}: -filter_complex_threads 1`);
}
function assertLowX264(args, label) {
  const i = args.indexOf('-c:v');
  assert.ok(i >= 0 && args[i + 1] === 'libx264', `${label}: libx264`);
  assert.ok(flagValues(args, '-x264-params').includes('rc-lookahead=5:mbtree=0:sync-lookahead=0'), `${label}: x264 짧은 미리보기`);
  const tail = args.slice(i);
  assert.ok(flagValues(tail, '-threads').every((v) => v === '1') && flagValues(tail, '-threads').length >= 1, `${label}: 인코더 -threads 1`);
}

/** 동시에 n 개가 도착해야 풀리는 장벽 (순서대로 실행되면 시간 초과로 실패) */
function barrier(n, ms = 1500) {
  let count = 0; let resolve; let reject; let timer;
  const p = new Promise((res, rej) => {
    resolve = res; reject = rej;
    timer = setTimeout(() => rej(new Error(`병렬 실행 아님 (${count}/${n} 만 도착)`)), ms);
  });
  p.catch(() => {});
  return {
    hit() { count += 1; if (count >= n) { clearTimeout(timer); resolve(); } return p; },
    get count() { return count; },
  };
}

function product(title) {
  return Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, ?, 'write', ?, ?)", OWNER, title, JSON.stringify({ shorten_url: LINK }),
    JSON.stringify({ product_info: { summary: '요약', features: ['특징'], target_users: ['사용자'] } })).lastInsertRowid);
}

test('512MB 메모리 제한: prependFrame·reeltitle.apply 가 스레드 1 · 필터 1 · 짧은 x264 미리보기로 인코딩한다', async () => {
  makeVideo(dir, 'oom-src.mp4', { size: '360x640', seconds: 3 });
  const src = path.join(dir, 'oom-src.mp4');
  const out = path.join(dir, 'oom-lead.mp4');

  // 1) prependFrame: 프레임 추출 + 본 인코딩 둘 다 제한
  spawnCalls.length = 0; recordSpawn = true;
  const made = await ffmpeg.prependFrame(src, out, { atSec: 2, hold: 0.12 });
  recordSpawn = false;
  assert.equal(made.at, 2);
  const ffCalls = spawnCalls.filter((c) => /ffmpeg$/.test(c.bin) || c.args.includes('-hide_banner'));
  const extract = ffCalls.find((c) => c.args.includes('-frames:v') && c.args.includes('-i') && !c.args.includes('-filter_complex'));
  const encode = ffCalls.find((c) => c.args.includes('-filter_complex'));
  assert.ok(extract, '프레임 추출 호출');
  assert.ok(encode, '본 인코딩 호출');
  assertLowThreads(extract.args, 'prependFrame 프레임 추출');
  assertLowThreads(encode.args, 'prependFrame 본 인코딩');
  assertLowX264(encode.args, 'prependFrame 본 인코딩');
  assert.ok(!encode.args.includes('-threads') || flagValues(encode.args.slice(encode.args.indexOf('-c:v')), '-threads').every((v) => v === '1'), '인코더 스레드 2 없음');
  const leadInfo = await ffmpeg.probe(out);
  assert.ok(leadInfo.duration > 3.08 && leadInfo.duration < 3.3, `앞프레임 사본 길이 ${leadInfo.duration}`);

  // 2) reeltitle.apply: 같은 제한
  const outTitle = path.join(dir, 'oom-title.mp4');
  spawnCalls.length = 0; recordSpawn = true;
  const info = await reeltitle.apply(src, outTitle, '콘센트 위 자투리 공간', { pos: 'center', color: 'white', font: 'round' }, { hold: true });
  recordSpawn = false;
  assert.equal(info.hold, true);
  const applyCall = spawnCalls.find((c) => c.args.includes('-filter_complex') && c.args.includes('-map') && c.args.includes('[v]'));
  assert.ok(applyCall, 'reeltitle.apply 인코딩 호출');
  assertLowThreads(applyCall.args, 'reeltitle.apply');
  assertLowX264(applyCall.args, 'reeltitle.apply');
  assert.ok(fs.existsSync(outTitle));
});

test('게시 전 사전 준비: videotitle.prepare 가 타이틀·BGM 뒤 썸네일 앞프레임 사본까지 미리 만든다', async () => {
  const pid = product('주방 살림 접이식 수납함');
  const v = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, 'prep-src.mp4', { size: '360x640', seconds: 3 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' });
  await assets.setThumbSec(OWNER, v.id, 2.0);
  const job = Number(db.run("INSERT INTO publication_jobs (product_id, owner_id, media_asset_ids, post_text, scheduled_at, dedupe_key, video_title) VALUES (?,?,?,?,?,?,?)",
    pid, OWNER, db.S([v.id]), '본문', new Date(Date.now() + 3600000).toISOString(), `oom-prep-${Date.now()}`, '주방 살림 꿀템').lastInsertRowid);

  const made = await videotitle.prepare({ hours: 6, limit: 1 });
  assert.equal(made, 1, '타이틀 사본 + 앞프레임 사본을 만든 것으로 셈');
  const titleCopy = db.one("SELECT * FROM media_assets WHERE product_id = ? AND rights_note LIKE '%공통 영상 타이틀%' AND deleted_at IS NULL", pid);
  assert.ok(titleCopy, '타이틀 사본');
  const lead = db.one("SELECT * FROM media_assets WHERE product_id = ? AND rights_note LIKE '%공통 영상 썸네일 앞프레임%' AND deleted_at IS NULL", pid);
  assert.ok(lead, '게시 전에 미리 만든 썸네일 앞프레임 사본');
  assert.match(lead.rights_note, new RegExp(`소재 #${titleCopy.id}\\(`), '타이틀 사본 위에 앞프레임을 붙임');
  assert.ok(Number(lead.duration) > Number(titleCopy.duration) + 0.08, `앞프레임만큼 길어짐 (${titleCopy.duration} → ${lead.duration})`);

  // 게시 정각에 쓰는 것과 같은 사본 (추가 인코딩 없음)
  const src = db.one('SELECT * FROM media_assets WHERE id = ?', v.id);
  assert.equal(await thumblead.ensure(job, titleCopy.id, src), lead.id, '게시 때 같은 앞프레임 사본 재사용');
  assert.equal(await videotitle.prepare({ hours: 6, limit: 1 }), 0, '이미 다 있으면 다시 만들지 않음');

  // 타이틀 사본이 이미 있어도 앞프레임 사본만 없으면 그것만 미리 만들어 count
  db.run('DELETE FROM media_assets WHERE id = ?', lead.id);
  assert.equal(await videotitle.prepare({ hours: 6, limit: 1 }), 1, '없는 앞프레임 사본만 새로 만들어 count');
  assert.ok(db.one("SELECT id FROM media_assets WHERE product_id = ? AND rights_note LIKE '%공통 영상 썸네일 앞프레임%' AND deleted_at IS NULL", pid));
  db.run('UPDATE publication_jobs SET publication_status = ? WHERE id = ?', 'cancelled', job);
});

test('동시 업로드: crosspost.tick 이 인스타그램·페이스북을 병렬로, publisher.tick 이 여러 예약을 병렬로 처리한다', async () => {
  // 계정 2개 (인스타그램·페이스북 페이지)
  const IG_TOKEN = 'IGAAtest0123456789abcdefghijklmnopqrstuvwxyz0123456789';
  const FB_USER = 'EAAuser0123456789abcdefghijklmnopqrstuvwxyz0123456789';
  const FB_PAGE = 'EAApage0123456789abcdefghijklmnopqrstuvwxyz0123456789';
  let m = mockFetch([[/graph\.instagram\.com\/v[\d.]+\/me\?fields=user_id/, () => json(200, { user_id: '17841400000000001', id: '9001', username: 'headbuyer.zip', name: '헤드바이어', account_type: 'BUSINESS' })]]);
  const { account: ig } = await social.addInstagram(OWNER, { access_token: IG_TOKEN });
  m.restore();
  m = mockFetch([
    [/oauth\/access_token\?grant_type=fb_exchange_token/, () => json(200, { access_token: `${FB_USER}LONG`, expires_in: 5184000 })],
    [/graph\.facebook\.com\/v[\d.]+\/me\/accounts/, () => json(200, { data: [{ id: '5550001', name: '살림 페이지', access_token: FB_PAGE, tasks: ['CREATE_CONTENT', 'MODERATE'] }] })],
  ]);
  const { account: fb } = await social.addFacebook(OWNER, { access_token: FB_USER, page_id: '5550001', app_id: '1234567890', app_secret: 'secret0123456789abcdef' });
  m.restore();

  // ── crosspost.tick: 같은 예약의 인스타그램·페이스북이 동시에 시작 ──
  const pid = product('동시 업로드 상품');
  const img = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 'oom.png', 'green', '1080x1350'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const caption = igcaption.assemble({ hook: '현관 정리가 이렇게 쉬워졌어요', empathy: '공감', intro: '소개', features: ['특징 하나', '특징 둘'], checklist: ['하나', '둘', '셋'], closing: '마무리', hashtags: ['현관정리'] }, ig.settings, { disclosure: DISC });
  const job = publisher.schedule(OWNER, pid, { scheduled_at: new Date(Date.now() - 1000).toISOString(), media_asset_ids: [img.id], post_text: '동시 업로드 본문',
    comment_text: `여기 있어요 👉 ${LINK}\n\n${DISC}`, targets: { instagram: { account_id: ig.id, caption }, facebook: { account_id: fb.id } } });

  const C0 = { ...crosspost.COMMENT };
  Object.assign(crosspost.COMMENT, { waitMs: 0, checkMs: 0 });
  const both = barrier(2);
  let igSeen = false; let fbSeen = false;
  m = mockFetch([
    [(u, o) => /graph\.instagram\.com.*\/me\/media\?/.test(u) && o.method === 'POST', async () => { igSeen = true; await both.hit(); return json(200, { id: 'IGC1' }); }],
    [/graph\.instagram\.com.*\/IGC1\?fields=status_code/, () => json(200, { status_code: 'FINISHED' })],
    [/graph\.instagram\.com.*\/me\/media_publish/, () => json(200, { id: 'IG18001' })],
    [/graph\.instagram\.com.*\/IG18001\?fields=id%2Cpermalink/, () => json(200, { id: 'IG18001', permalink: 'https://www.instagram.com/p/OOM/' })],
    [/graph\.instagram\.com.*\/IG18001\/comments/, () => json(200, { id: 'IGC1C' })],
    [/graph\.facebook\.com.*\/5550001\/photos/, async () => { fbSeen = true; await both.hit(); return json(200, { id: 'PH1', post_id: '5550001_777' }); }],
    [/graph\.facebook\.com.*\/5550001_777\?fields=permalink_url/, () => json(200, { permalink_url: 'https://www.facebook.com/5550001/posts/777' })],
    [/graph\.facebook\.com.*\/5550001_777\/comments/, () => json(200, { id: 'FBC1' })],
  ]);
  try {
    await crosspost.tick();
    assert.equal(both.count, 2, '인스타그램·페이스북 업로드가 서로를 기다리지 않고 동시에 시작');
    assert.ok(igSeen && fbSeen);
    for (let i = 0; i < 4; i++) await crosspost.tick();
  } finally {
    Object.assign(crosspost.COMMENT, C0);
    m.restore();
  }
  const kids = crosspost.childrenOf([job.id]).get(job.id);
  for (const k of kids) assert.equal(k.status, 'published', `${k.platform}: ${k.last_error_message}`);
  publisher.cancel(OWNER, job.id); // 스레드 본문은 이 테스트에서 안 올림 (뒤의 publisher.tick 에 끼지 않게)

  // ── publisher.tick: 여러 Threads 예약이 동시에 시작 ──
  const pidA = product('동시 예약 상품 A');
  const pidB = product('동시 예약 상품 B');
  const cmt = `[광고] ${DISC}\n👉 ${LINK}`;
  const jobA = publisher.schedule(OWNER, pidA, { media_asset_ids: [], post_text: '텍스트 예약 A', comment_text: cmt, scheduled_at: new Date(Date.now() - 2000).toISOString() });
  const jobB = publisher.schedule(OWNER, pidB, { media_asset_ids: [], post_text: '텍스트 예약 B', comment_text: cmt, scheduled_at: new Date(Date.now() - 2000).toISOString() });
  const P0 = { ...publisher.COMMENT };
  Object.assign(publisher.COMMENT, { waitMs: 0, checkMs: 0 });
  const bothThreads = barrier(2);
  let cid = 0; let rid = 0; const hitParams = [];
  m = mockFetch([
    [(u, o) => /graph\.threads\.net\/v1\.0\/777\/threads\?/.test(u) && o.method === 'POST', async (u) => {
      const q = new URL(u).searchParams;
      hitParams.push(q.toString());
      if (q.get('reply_to_id')) return json(200, { id: `r${++rid}` });
      await bothThreads.hit();
      return json(200, { id: `c${++cid}` });
    }],
    [/graph\.threads\.net\/v1\.0\/[cr]\d+\?fields=id%2Cstatus/, () => json(200, { status: 'FINISHED' })],
    [/threads_publish\?creation_id=c(\d+)/, (u) => json(200, { id: `p${u.match(/creation_id=c(\d+)/)[1]}` })],
    [/threads_publish\?creation_id=r\d+/, () => json(200, { id: 'pr1' })],
    [/graph\.threads\.net\/v1\.0\/p\d+\?fields=id%2Cpermalink/, () => json(200, { id: 'p1', permalink: 'https://www.threads.net/@x/post/oom' })],
  ]);
  try {
    await publisher.tick();
    assert.equal(bothThreads.count, 2, `예약 A·B 가 서로를 기다리지 않고 동시에 시작 (${hitParams.join(' | ')})`);
    for (let i = 0; i < 4; i++) await publisher.tick();
  } finally {
    Object.assign(publisher.COMMENT, P0);
    m.restore();
  }
  for (const id of [jobA.id, jobB.id]) {
    const p = publisher.getOwned(OWNER, id);
    assert.equal(p.publication_status, 'published', `예약 #${id}: ${p.last_error_message}`);
  }
});

test('publishTick: publisher·crosspost·daily 를 병렬 실행하고 실패는 구간별로 기록한다', async () => {
  const worker = require('../server/worker');
  const daily = require('../server/services/daily');
  const orig = { p: publisher.tick, c: crosspost.tick, d: daily.publishDue };
  try {
    // 세 루프가 모두 시작해야 풀리는 장벽 → 순차 실행이면 시간 초과
    const all = barrier(3);
    publisher.tick = async () => { await all.hit(); };
    crosspost.tick = async () => { await all.hit(); };
    daily.publishDue = async () => { await all.hit(); };
    await worker.publishTick();
    assert.equal(all.count, 3, 'publishTick 이 세 루프를 동시에 실행');

    // 한 구간이 실패해도 나머지 둘은 그대로 실행되고, 실패는 part 별로 기록
    let dailyRan = false; let crossRan = false;
    publisher.tick = async () => { throw new Error('oom-test-boom'); };
    crosspost.tick = async () => { crossRan = true; };
    daily.publishDue = async () => { dailyRan = true; };
    await worker.publishTick();
    assert.ok(crossRan && dailyRan, '실패한 구간이 있어도 나머지 구간 실행');
    const row = db.all("SELECT * FROM error_logs WHERE area = 'worker' ORDER BY id DESC LIMIT 5").find((r) => r.message.includes('oom-test-boom'));
    assert.ok(row, 'worker 오류 기록');
    assert.equal(JSON.parse(row.detail).part, 'publisher', '실패한 구간 이름');
  } finally {
    publisher.tick = orig.p; crosspost.tick = orig.c; daily.publishDue = orig.d;
  }
});
