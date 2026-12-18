'use strict';
/**
 * 일상글 바이럴 로직 개편 (2026-12-18)
 * - 밋밋한 일기·감성형·양자택일 대신 소신·팩트 폭격·저장각 기준·실패 반전 등 고관여 형식
 * - 봇 티(요일·시각 읊기, "다들 어느 쪽?" 설문 끝맺음) 검사·재작성
 * - 후보 3개 한 번에 생성 → 서버 바이럴 점수로 1개 선택 → 문제 있으면 1회 다시 쓰기
 * - 최근 30일 성과(post_metrics)를 참고해 형식 선택·프롬프트에 반영
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, mockFetch, json, geminiReply } = require('./helpers');

setupEnv('daily-viral');
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const accounts = require('../server/services/accounts');
const daily = require('../server/services/daily');

const U = 631;
db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'daily-viral@x.co', 'v', 'x', 'member')", U);
const AT = Date.UTC(2026, 11, 17, 12, 0); // 2026-12-17(목) 21:00 KST

test('일상글 형식: 소신·팩트 폭격·저장각 기준·실패 반전 등 고관여 10종, 일기·감성·양자택일 제거', () => {
  assert.equal(daily.FORMATS.length, 10);
  const ids = daily.FORMATS.map((f) => f.id);
  for (const id of ['hot_take', 'fact_punch', 'save_tip', 'fail_flip', 'reality_dilemma', 'taste_callout', 'household_rule', 'work_spine', 'spend_benchmark', 'pet_peeve']) assert.ok(ids.includes(id), id);
  for (const gone of ['small_joy', 'mood_weather', 'balance_game']) assert.ok(!ids.includes(gone), gone);
  for (const f of daily.FORMATS) {
    assert.ok(f.label.length >= 4 && f.guide.length >= 30 && f.aim && f.hook, f.id);
  }
  // 소신 발언은 한쪽 편을 들라고 지시하고, 설문 끝맺음을 금지한다
  const hot = daily.FORMATS.find((f) => f.id === 'hot_take');
  assert.ok(hot.guide.includes('양쪽 다 맞다고 하지 말고'));
  const prompt = daily.composePrompt({ schedule: { persona_mode: 'auto' }, at: AT, topic: '배달비', fmt: hot }).prompt;
  assert.ok(prompt.includes('요일') && prompt.includes('시각') && prompt.includes('본문에 절대 쓰지 마세요'));
  assert.ok(prompt.includes('다들 어느 쪽이야?') && prompt.includes('뻔한 설문'));
  assert.ok(prompt.includes('한쪽 편을 들거나 살짝 편향돼도'));
  assert.ok(prompt.includes('후보 3개') && prompt.includes('post_text'));
  assert.ok(prompt.includes('(이번 글의 목표: 댓글·리포스트·팔로우)'));
});

test('봇 티 검사: 첫 줄 요일·시각·오늘/어제/요즘, 본문 속 요일·시각, 뻔한 설문 끝맺음, 반응 구걸', () => {
  // 첫 줄 일기형
  assert.ok(daily.WEAK_HOOK.test('월요일 아침 지하철 2호선인 사람만 아는'));
  assert.ok(daily.WEAK_HOOK.test('수요일 저녁 8시 50분에 진심 고민 중이다 ㅋㅋ'));
  assert.ok(daily.WEAK_HOOK.test('오늘은 회사에서 진짜 웃긴 일이 있었음'));
  assert.ok(daily.WEAK_HOOK.test('어제 편의점에서 있었던 일'));
  assert.ok(daily.WEAK_HOOK.test('요즘 퇴근하고 나면 아무것도 못 함'));
  assert.ok(!daily.WEAK_HOOK.test('배달비 3천 원 아끼는 사람만 아는 기준'));
  // 본문 어디든 요일·시각을 읊으면 걸린다
  assert.ok(daily.BOT_TELL.test('애 재우고 나오니 8시 50분이네\n커피 한 잔 마심'));
  assert.ok(daily.BOT_TELL.test('목요일 밤에 갑자기 궁금해짐\n다 쓴 물건을 다시 산다'));
  assert.ok(!daily.BOT_TELL.test('배달비 3천 원 아끼는 방법 2가지'));
  // 뻔한 설문 끝맺음
  for (const t of ['배달비 아까운 사람 은근히 있음\n다들 어느 쪽이야?', '포장이 답인 듯\n너희는 어때?', '잘 산 것 같음\n다들 이런 거 있지? 😅', '이게 맞나\n다들 어떻게 생각해?']) {
    assert.ok(daily.CLICHE_ENDING.test(t), t);
  }
  assert.ok(!daily.CLICHE_ENDING.test('배달비 아까우면 포장이 답\n내 돈은 아깝고 남의 돈은 안 아까움'));
  // inspectText가 문제를 코드로 모아 준다
  const bad = daily.inspectText('수요일 저녁 8시 50분에 진심 고민 중이다 ㅋㅋ\n다들 어느 쪽이야?');
  const codes = bad.map((i) => i.code);
  assert.ok(codes.includes('WEAK_HOOK') && codes.includes('BOT_TELL') && codes.includes('CLICHE_ENDING'), JSON.stringify(codes));
  assert.deepEqual(daily.inspectText('배달비 3천 원 아끼려고 포장하는 사람\n그 돈으로 커피 사 마심'), []);
  assert.ok(daily.inspectText('반응 좋으면\n좋아요 눌러줘').some((i) => i.code === 'BAIT'));
});

test('바이럴 점수: 첫 줄이 세고 구체적인 후보가 밋밋한 후보보다 높고, 문제 있는 후보는 밀린다', () => {
  const fmt = daily.FORMATS.find((f) => f.id === 'hot_take');
  const strong = '편의점 삼각김밥은 두 개 먹으면 좀 그렇다\n하나 먹으면 아깝고 두 개는 많다';
  const bland = '오늘은 편의점에서 삼각김밥을 먹었다\n생각보다 맛있었다';
  const weak = '오늘은 편의점에서 삼각김밥을 먹었다\n맛있어서 다들 어느 쪽이야?';
  const sStrong = daily.scoreCandidate(strong, { fmt });
  const sBland = daily.scoreCandidate(bland, { fmt });
  assert.ok(sStrong > sBland, `${sStrong} > ${sBland}`);
  const picked = daily.pickBestCandidate([
    { angle: '일기', post_text: weak, topic: '편의점' },
    { angle: '밋밋', post_text: bland, topic: '편의점' },
    { angle: '소신', post_text: strong, topic: '편의점' },
  ], { fmt });
  assert.equal(picked.post_text, strong);
  assert.equal(picked.issues.length, 0);
});

test('generatePost: 후보 3개를 한 번에 받아 서버 점수로 가장 강한 1개를 고르고(추가 호출 없음) 예산을 기록한다', async () => {
  const TK = `TH${'v'.repeat(60)}`;
  let gen = 0;
  const prompts = [];
  const mk = mockFetch([
    [/graph\.threads\.net/, (u) => { const url = new URL(u); return json(200, url.pathname.endsWith('/me') ? { id: '631', username: 'daily.viral' } : { id: 'x' }); }],
    [/generateContent/, (u, o) => {
      gen++;
      prompts.push(JSON.parse(o.body).contents[0].parts[0].text);
      return geminiReply({ candidates: [
        { angle: '일기', post_text: '오늘은 회사에서 진짜 웃긴 일이 있었음\n점심에 국물 튀었음', topic: '점심메뉴' },
        { angle: '설문', post_text: '배달비 아까운 사람 은근히 있음\n다들 어느 쪽이야?', topic: '배달비' },
        { angle: '소신', post_text: '배달비 3천 원 아끼려고 포장하는 사람\n그 돈으로 커피 사 마심', topic: '배달비' },
      ] });
    }],
  ]);
  creds.save(U, 'gemini', { api_key: 'g-test-key-0123456789' });
  try {
    const acc = await accounts.add(U, { access_token: TK });
    const s = daily.createSchedule(U, { account_id: acc.id, days: [4], times: ['21:00'], jitter_min: 0, topics: '배달비', persona_mode: 'auto' });
    const post = await daily.previewNow(U, s.id);
    assert.equal(gen, 1, '후보 3개를 한 번에 받아 추가 심사 호출 없음');
    assert.equal(post.status, 'review');
    assert.ok(post.post_text.includes('배달비 3천 원'), post.post_text);
    const fmtId = String(post.generated_by).split('|')[1];
    assert.ok(daily.FORMATS.some((f) => f.id === fmtId), fmtId);
    assert.ok(prompts[0].includes('[최근 일상글 성과') || !prompts[0].includes('최근 30일 일상글'), '성과가 없으면 성과 힌트는 빠진다');
    const led = db.all("SELECT * FROM budget_ledger WHERE owner_id = ? AND note LIKE ?", U, `%계정 #${acc.id}`);
    assert.equal(led.length, 1);
    assert.equal(led[0].provider, 'gemini');
    assert.equal(led[0].actual_krw, 2, 'gemini_call_krw 추정 2원 기록 유지');
    daily.deleteSchedule(U, s.id);
  } finally { mk.restore(); creds.remove(U, 'gemini'); }
});

test('generatePost: 후보 3개가 모두 봇 티면 1회 다시 써서 고치고, 고친 후보 중 가장 강한 것을 고른다', async () => {
  const TK = `TH${'w'.repeat(60)}`;
  let gen = 0;
  const prompts = [];
  const mk = mockFetch([
    [/graph\.threads\.net/, (u) => { const url = new URL(u); return json(200, url.pathname.endsWith('/me') ? { id: '632', username: 'daily.fix' } : { id: 'x' }); }],
    [/generateContent/, (u, o) => {
      gen++;
      const t = JSON.parse(o.body).contents[0].parts[0].text;
      prompts.push(t);
      if (!t.includes('초안의 문제를 고쳐')) {
        return geminiReply({ candidates: [
          { angle: '요일', post_text: '목요일 밤에 갑자기 궁금해짐\n다 쓴 물건을 다시 산다', topic: '충동구매' },
          { angle: '시각', post_text: '수요일 저녁 8시 50분에 진심 고민 중이다 ㅋㅋ\n사야 할까', topic: '충동구매' },
          { angle: '일기', post_text: '애 재우고 나오니 8시 50분이네\n장바구니만 채움', topic: '충동구매' },
        ] });
      }
      return geminiReply({ candidates: [
        { angle: '반전', post_text: '장바구니에 담아 두면 산 것 같은 기분임\n결제는 안 했다', topic: '충동구매' },
        { angle: '기준', post_text: '충동구매 막는 기준 하나\n장바구니에 3일 두고도 생각나면 산다', topic: '충동구매' },
      ] });
    }],
  ]);
  creds.save(U, 'gemini', { api_key: 'g-test-key-0123456789' });
  try {
    const acc = await accounts.add(U, { access_token: TK });
    const s = daily.createSchedule(U, { account_id: acc.id, days: [4], times: ['21:00'], jitter_min: 0, topics: '충동구매', persona_mode: 'auto' });
    const post = await daily.previewNow(U, s.id);
    assert.equal(gen, 2, '모두 문제라 1회 다시 씀');
    assert.ok(prompts[1].includes('초안의 문제를 고쳐') && prompts[1].includes('봇 티'), prompts[1].slice(-300));
    assert.ok(/충동구매 막는 기준|장바구니에 담아 두면/.test(post.post_text), post.post_text);
    assert.ok(!daily.BOT_TELL.test(post.post_text) && !daily.WEAK_HOOK.test(post.post_text.split('\n')[0]));
    const led = db.all("SELECT * FROM budget_ledger WHERE owner_id = ? AND note LIKE ?", U, `%계정 #${acc.id}`);
    assert.equal(led.length, 1, '두 번 호출 비용은 한 번에 합산 기록');
    assert.equal(led[0].actual_krw, 4, '2원 × 2회');
    daily.deleteSchedule(U, s.id);
  } finally { mk.restore(); creds.remove(U, 'gemini'); }
});

test('성과 피드백: post_metrics의 daily 성과를 읽어 상위 글·형식 평균을 프롬프트와 형식 선택에 반영한다', () => {
  const TK = `TH${'x'.repeat(60)}`;
  const AID = Number(db.run("INSERT INTO threads_accounts (owner_id, username, threads_user_id, status, enc_secret) VALUES (?, 'perf.daily', '633', 'connected', ?)",
    U, require('../server/security').encrypt(JSON.stringify({ access_token: TK }))).lastInsertRowid);
  const ins = (fmt, text, views, likes, replies, daysAgo) => {
    const at = new Date(Date.now() - daysAgo * 86400000).toISOString();
    const id = Number(db.run("INSERT INTO daily_posts (owner_id, account_id, run_key, topic, post_text, status, scheduled_at, published_at, generated_by) VALUES (?,?,?,?,?,'published',?,?,?)",
      U, AID, `perf:${fmt}:${text.slice(0, 6)}:${daysAgo}`, '배달비', text, at, at, `gemini-2.5-flash|${fmt}`).lastInsertRowid);
    db.run("INSERT INTO post_metrics (owner_id, kind, ref_id, account_id, views, likes, replies, reposts, shares, fetched_at) VALUES (?, 'daily', ?, ?, ?, ?, ?, 0, 0, ?)",
      U, id, AID, views, likes, replies, new Date().toISOString());
    return id;
  };
  ins('hot_take', '배달비 아끼려고 걸어 다니는 사람\n나는 그냥 집에서 해 먹음', 120, 8, 5, 2);
  ins('hot_take', '포장이 답인 이유 하나\n배달비가 음식값보다 아까움', 90, 4, 3, 5);
  ins('save_tip', '배달비 아끼는 기준 3가지\n첫째 최소주문금액', 10, 0, 0, 1);
  const rows = daily.recentPerformance(AID);
  assert.equal(rows.length, 3);
  const perf = daily.formatPerformance(rows);
  assert.equal(perf.hot_take.n, 2);
  assert.ok(perf.hot_take.avg > perf.save_tip.avg);
  const hint = daily.performanceHint(rows);
  assert.ok(hint.join('\n').includes('반응이 좋았던 일상글') && hint.join('\n').includes('배달비 아끼려고 걸어 다니는 사람'));
  const p = daily.composePrompt({ schedule: { persona_mode: 'auto' }, at: AT, topic: '배달비', fmt: daily.FORMATS[0], performance: hint }).prompt;
  assert.ok(p.includes('[최근 일상글 성과 — 참고만, 문장 복사 금지]') && p.includes('조회 120'));
  // 성과가 쌓인 형식을 우대하되 최근 3개 형식과 겹치지 않게
  assert.equal(daily.pickFormat([''], () => 0.1, perf).id, 'hot_take');
  const avoid = daily.pickFormat(['hot_take', 'save_tip', 'fact_punch'], () => 0.99, perf);
  assert.ok(!['hot_take', 'save_tip', 'fact_punch'].includes(avoid.id));
  // 반응이 모두 0이면 낮은 성과를 알려 더 세게 쓰라고 지시
  const zero = daily.performanceHint([{ views: 3, likes: 0, replies: 0, reposts: 0, shares: 0, post_text: 'x', generated_by: 'm|hot_take' }]);
  assert.ok(zero.join('\n').includes('반응이 낮아요') && zero.join('\n').includes('소신'));
});

test('rawCandidates: candidates 배열과 예전 단일 post_text 응답 모두 호환', () => {
  assert.equal(daily.rawCandidates({ post_text: '예전 형식', topic: '야식' })[0].post_text, '예전 형식');
  const list = daily.rawCandidates({ candidates: [{ angle: 'a', post_text: '하나', topic: 't' }, { angle: 'b', text: '둘' }, { post_text: '' }] });
  assert.equal(list.length, 2);
  assert.equal(list[1].post_text, '둘');
});
