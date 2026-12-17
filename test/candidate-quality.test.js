'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, mockFetch, json } = require('./helpers');

/**
 * 2026-12-17 사용자 요청: "탈락되는 것들은 어차피 사용할 수 없는 문장인데 후보로 노출되고 있어. 기준을 통과한 본문만 추천해."
 * 검사(서버)나 심사에서 탈락한 후보는 화면 후보 목록에 올리지 않고,
 * 통과 후보가 3개보다 적으면 탈락 사유를 알려 주고 보충 라운드로 다시 써서 3개를 채운다.
 * 추천 후보의 짝 첫 댓글 줄도 검사·심사를 통과해야 한다.
 */
setupEnv('candidate-quality');
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const settings = require('../server/settings');
const writer = require('../server/services/writer');
const hooks = require('../server/services/hooks');

const OWNER = 1;
const LINK = 'https://link.coupang.com/a/CQ1';
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
settings.saveSection('budget', { gemini_cost_verified: true });

function newProduct(title = '캡슐 커피머신') {
  return Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, ?, 'write', ?, ?)", OWNER, title, JSON.stringify({ shorten_url: LINK }),
    JSON.stringify({ product_info: { summary: '캡슐만 넣으면 끝나는 커피머신', features: ['캡슐 방식', '자동 추출'], target_users: ['아침에 커피가 급한 사람'] } })).lastInsertRowid);
}

const reply = (obj) => json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 2000, output_tokens: 500 } });
// 앞 테스트가 만든 본문이 '최근 글과 비슷함(DUP_OWN)'으로 걸리지 않게 비운다
const resetDrafts = () => db.run("UPDATE products SET draft = '{}' WHERE owner_id = ?", OWNER);

/**
 * mock: writeRounds = [[{text, comment, score, fail}]] 라운드별 후보
 * fixLine = 첫 댓글 줄 보완 응답(본문 첫 줄 → 새 댓글 줄)
 */
function mockClaude({ writeRounds, fixLine = null }) {
  const calls = { write: [], polish: [], judge: [], fix: [] };
  const mk = mockFetch([
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
      const text = JSON.parse(o.body).messages[0].content;
      if (text.startsWith('Threads 쇼핑 게시물 본문')) {
        calls.write.push(text);
        const round = calls.write.length - 1;
        const cands = (writeRounds[round] || []).map((c, i) => ({ scene: `장면 ${round}-${i}`, angle: c.angle || `각도${i}`, text: c.text, comment: c.comment }));
        return reply({ candidates: cands, topic: '커피' });
      }
      if (text.includes('[다듬을 후보]')) {
        calls.polish.push(text);
        const rows = [...text.split('[다듬을 후보]')[1].matchAll(/^(\d+)\) (.*) \(\d+자\)$/gm)];
        return reply({ items: rows.map((m) => ({ n: Number(m[1]), text: m[2].replace(/ ⏎ /g, '\n') })) });
      }
      if (text.includes('[본문과 걸린 이유]')) {
        calls.fix.push(text);
        const rows = [...text.split('[본문과 걸린 이유]')[1].matchAll(/^(\d+)\) 본문: (.*?) \/ 지금 댓글:/gm)];
        return reply({ items: rows.map((m) => ({ n: Number(m[1]), text: fixLine ? fixLine(m[2].replace(/ ⏎ /g, '\n')) : '커피머신 여기 있음' })) });
      }
      if (text.includes('[본문 후보]')) {
        calls.judge.push(text);
        const block = text.split('[본문 후보]')[1].split('[첫 댓글 첫 줄 후보]');
        const all = (writeRounds || []).flat();
        const posts = [...block[0].matchAll(/^(\d+)\) (.*)$/gm)].map((m) => {
          const src = all.find((c) => c.text.replace(/\n/g, ' ⏎ ') === m[2]) || {};
          const s = src.scores || [16, 30, 13, 10, 5, 4];
          const [hook, natural, relevance, click, fresh, trend] = s;
          return { n: Number(m[1]), hook, natural, relevance, click, fresh, trend, fail: src.fail || '', note: '' };
        });
        const comments = [...(block[1] || '').matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), score: 86, fail: '' }));
        return reply({ posts, comments });
      }
      return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'unexpected' } });
    }],
    [/generativelanguage\.googleapis\.com/, () => json(400, { error: { message: 'unexpected' } })],
  ]);
  return { calls, restore: mk.restore };
}

test('탈락한 후보는 후보 목록에 없고, 통과 후보가 모자라면 탈락 사유를 주고 보충 라운드로 3개를 채운다', async () => {
  const pid = newProduct();
  const A = '바리스타 지인이 쓰는 걸 보니까\n커피가 밑에서 올라오더라\n이런 방식은 처음 봤거든\n우리 집에도 하나 들일까 싶어';
  const B = '아침에 커피 한 잔이 급할 때\n캡슐 넣고 버튼만 누르면 되니까\n이건 진짜 편할 듯\n설거지도 컵 하나면 끝이잖아';
  const C = '도우인에서 본 캡슐 커피머신인데\n설거지가 거의 없다고 있대요\n컵만 씻으면 끝이라더라고\n이건 좀 부럽네'; // 해외 플랫폼 이름 → 핵심 가드 탈락
  const D = '옆집 사는 사람 집에 갔더니\n주방에 작은 커피머신이 있더라\n나는 아직도 캡슐을 손으로 뜯고 있구나\n이건 하나 들여야겠지?';
  const E = '주말 아침에 커피 내리느라\n설거지까지 하는 게 귀찮았거든\n이건 캡슐만 넣으면 끝이라\n주말이 좀 나아질 듯';
  const F = '커피 한 잔 때문에\n매일 아침 5분을 쓰고 있었네\n이걸 보니까 좀 억울해지네\n내일 바로 알아볼까';
  const round1 = [
    { text: A, comment: '바리스타 지인 커피머신 여기', angle: '인물 썰', scores: [17, 31, 13, 12, 6, 4], fail: "확인되지 않은 '밑에서 커피가 올라온다' 단정" },
    { text: B, comment: '아침 커피 급할 때 딱일 듯', angle: '생활 공감', scores: [18, 32, 13, 11, 5, 3] },
    { text: C, comment: '캡슐 커피머신 여기', angle: '반전·어그로', scores: [15, 28, 12, 10, 5, 3] },
    { text: D, comment: '옆집 커피머신 여기 있음', angle: '발견·고민해결', scores: [16, 30, 13, 10, 5, 4] },
  ];
  const round2 = [
    { text: E, comment: '주말 커피 고민이면 여기', angle: '생활 공감', scores: [17, 31, 13, 11, 5, 3] },
    { text: F, comment: '커피 5분 아까운 집이면 여기', angle: '반전·어그로', scores: [15, 29, 13, 10, 5, 4] },
  ];
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockClaude({ writeRounds: [round1, round2] });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  // 1차 프롬프트: 여유 후보 5개 + 확인된 것만·남의 집 목격담 허용
  const p1 = mk.calls.write[0];
  assert.ok(p1.startsWith('Threads 쇼핑 게시물 본문 5개'), '1차는 여유 후보 5개를 쓴다');
  assert.ok(p1.includes('확인된 것만') && p1.includes('확인 안 된 작동 원리·부품·수치·효능은 상상해서 쓰지 않기'), '확인된 특징에 없는 작동 묘사 금지 지침');
  assert.ok(!p1.includes('전해 들은 말투("~있대요"'), '전언·어미 규칙은 프롬프트에서 덜어 냄(톤을 풀기 위해)');
  assert.ok(p1.includes('후보 1번은 반드시 지인·전문가 접점형'), '후보 1번 지인·전문가 접점형 필수 유지');
  // 어그로 강도 (2026-12-17 사용자 요청): 사실은 지키고 표현은 세게 — 밋밋한 모범생 문장 금지
  assert.ok(p1.includes('[어그로 — 세게, 단 사실 안에서]') && p1.includes('현타·비교 자극') && p1.includes('지출 저격·반문 어그로'), '어그로 지침·예시');
  assert.ok(p1.includes('밋밋한 설명조·모범생 말투') && p1.includes('세게 쓴다고 탈락하지 않아요'), '세게 쓴다고 탈락 아님을 명시');
  // 2026-12-17 사용자 지시: 매 라운드 polish()를 더 부르지 않고 작성 1회 + 심사 1회로 끝낸다(비용 절감)
  assert.equal(mk.calls.polish.length, 0, '다듬기(polish)를 따로 부르지 않는다');
  assert.ok(mk.calls.judge[0].includes('지어낸 단정'), '심사: 지어낸 작동 묘사는 fail');
  assert.ok(mk.calls.judge[0].includes('hook 어그로 강도') && mk.calls.judge[0].includes('18~20점') && mk.calls.judge[0].includes('hook 10점 이하'), '심사: 센 어그로는 높게, 밋밋하면 낮게');
  assert.ok(mk.calls.judge[0].includes('fail 사유가 아니에요'), '심사: 표현·어미·어그로 강도는 fail 아님(톤을 풀기 위해)');
  assert.ok(mk.calls.judge[0].includes('natural — 리듬·센스') && mk.calls.judge[0].includes('길게 늘어진 설명조') && mk.calls.judge[0].includes('natural 20점 이하'), '심사: 늘어진 설명조는 크게 감점');
  assert.ok(mk.calls.judge[0].includes('지인 집·집들이 방문담') && mk.calls.judge[0].includes('목격담도 이 글의 형식이라 fail 아님'), '심사: 방문담은 fail 아님');
  // 첫 댓글: 본문과 말투 불일치는 fail, "그 ○○ 여기 있어" 안내문은 낮게
  assert.ok(mk.calls.judge[0].includes('본문과 댓글 말투 불일치') && mk.calls.judge[0].includes('score 40점 이하'), '심사: 본문·댓글 말투 불일치 fail');
  assert.ok(mk.calls.judge[0].includes('그 ○○ 여기 있어(요)') && mk.calls.judge[0].includes('55점 이하') && mk.calls.judge[0].includes('85~100점'), '심사: 밋밋한 안내문은 낮게, 후킹·어그로 줄은 높게');

  // 보충 라운드: 탈락 사유와 이미 통과한 후보를 알려 주고 다시 쓴다
  assert.equal(mk.calls.write.length, 2, '1차 + 보충 1회');
  const p2 = mk.calls.write[1];
  assert.ok(p2.includes('[보충 라운드 1') && p2.includes('기준을 통과한 후보가 2개뿐'), `보충 라운드 안내: ${p2.slice(0, 200)}`);
  assert.ok(p2.includes('확인되지 않은'), '탈락 사유를 그대로 넘겨 같은 실수를 피하게');
  assert.ok(p2.includes('이미 통과한 후보'), '통과 후보와 겹치지 않게');
  // 화면 후보: 기준을 통과한 3개만
  assert.equal(d.candidates.length, 3, JSON.stringify(d.candidates.map((c) => [c.text, c.ok, c.comment_ok])));
  assert.ok(d.candidates.every((c) => c.ok && c.comment_ok), '후보는 모두 통과 + 짝 첫 댓글도 통과');
  assert.ok(!d.candidates.some((c) => c.text === A || c.text === C || c.text.includes('밑에서 올라와') || c.text.includes('있대요')), '탈락 후보는 목록에 없음');
  assert.equal(d.generated_text, D, '통과 후보 중 지인 집 방문담(후보 1번)이 기본 본문');
  assert.deepEqual([d.quality.rounds, d.quality.written, d.quality.passing, d.quality.passing_body], [2, 6, 3, 4]);
  assert.equal(d.candidates.some((c) => c.round === 2), true, '보충 라운드 후보 표시');
});

test('본문은 통과했는데 첫 댓글 줄만 검사에서 걸리면 그 줄만 다시 써서 통과시킨다', async () => {
  resetDrafts();
  const pid = newProduct();
  const A = '아침에 커피 한 잔이 급할 때\n캡슐 넣고 버튼만 누르면 되니까\n이건 진짜 편할 듯\n설거지도 컵 하나면 끝이잖아';
  const B = '옆집 사는 사람 집에 갔더니\n주방에 작은 커피머신이 있더라\n나는 아직도 캡슐을 손으로 뜯고 있구나\n이건 하나 들여야겠지?';
  const C = '주말 아침에 커피 내리느라\n설거지까지 하는 게 귀찮았거든\n이건 캡슐만 넣으면 끝이라\n주말이 좀 나아질 듯';
  const round1 = [
    { text: A, comment: '커피머신 고민이면 여기', scores: [18, 32, 13, 11, 5, 3] },
    { text: B, comment: '옆집 커피머신은 여기 있대요', scores: [16, 30, 13, 10, 5, 4] }, // 전해 들은 말투 → 검사 경고
    { text: C, comment: '주말 커피 고민이면 여기', scores: [17, 31, 13, 11, 5, 3] },
  ];
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockClaude({ writeRounds: [round1], fixLine: () => '옆집 커피머신 여기 있음' });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(mk.calls.write.length, 1, '본문은 이미 3개 통과 — 보충 라운드 없음');
  assert.equal(mk.calls.fix.length, 1, '걸린 첫 댓글 줄만 다시 씀');
  const fixed = d.candidates.find((c) => c.text === B);
  assert.ok(fixed, '본문은 그대로 후보로');
  assert.equal(fixed.comment, '옆집 커피머신 여기 있음', '고친 첫 댓글 줄');
  assert.equal(fixed.comment_ok, true);
  assert.ok(d.candidates.every((c) => c.comment_ok), '추천 후보 3개의 첫 댓글 줄 모두 통과');
  assert.equal(d.candidates.length, 3);
  assert.ok(mk.calls.fix[0].includes('전해 들은 말투("~있대요"'), '걸린 이유를 알려 주고 다시 씀');
  assert.ok(mk.calls.fix[0].includes('(본문 말투: 반말)') && mk.calls.fix[0].includes('그 ○○ 여기 있어(요)') && mk.calls.fix[0].includes('은닉템 도발'), '고칠 때 본문 말투를 정확히 알려 주고 후킹·어그로 결로 다시 씀');
});

test('기준을 통과한 후보가 하나도 없으면 문제가 가장 적은 후보 하나만 안내로 남긴다', async () => {
  resetDrafts();
  const pid = newProduct();
  const A = '아침에 커피 한 잔이 급할 때\n캡슐 넣고 버튼만 누르면 되니까\n이건 진짜 편할 듯\n설거지도 컵 하나면 끝이잖아';
  const B = '옆집 사는 사람 집에 갔더니\n주방에 작은 커피머신이 있더라\n나는 아직도 캡슐을 손으로 뜯고 있구나\n이건 하나 들여야겠지?';
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockClaude({ writeRounds: [[
    { text: A, comment: '커피머신 고민이면 여기', scores: [10, 20, 10, 8, 3, 2], fail: '확인되지 않은 효능 단정' },
    { text: B, comment: '옆집 커피머신 여기 있음', scores: [12, 22, 10, 8, 3, 2], fail: '확인된 특징과 다른 내용' },
  ], []] });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(d.candidates.length, 1, '탈락 후보로 3개를 채우지 않음');
  assert.equal(d.candidates[0].ok, false, '탈락 표시는 남긴다');
  assert.match(d.quality.note, /기준을 통과한 후보가 없어/);
  assert.equal(d.quality.passing, 0);
});

test('남은 예산이 보충 라운드에 못 미치면 통과 3개가 안 돼도 탈락 후보를 끼워 넣지 않고 보충하지 않는다', async () => {
  resetDrafts();
  const pid = newProduct();
  db.run("INSERT INTO budget_ledger (owner_id, provider, model_id, transaction_type, actual_krw, note, product_id) VALUES (?, 'anthropic', 'claude-sonnet-5-5', 'settle', 430, '테스트 소진', ?)", OWNER, pid);
  const A = '아침에 커피 한 잔이 급할 때\n캡슐 넣고 버튼만 누르면 되니까\n이건 진짜 편할 듯\n설거지도 컵 하나면 끝이잖아';
  const B = '옆집 사는 사람 집에 갔더니\n주방에 작은 커피머신이 있더라\n나는 아직도 캡슐을 손으로 뜯고 있구나\n이건 하나 들여야겠지?';
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockClaude({ writeRounds: [[
    { text: A, comment: '커피머신 고민이면 여기', scores: [18, 32, 13, 11, 5, 3] },
    { text: B, comment: '옆집 커피머신 여기 있음', scores: [12, 22, 10, 8, 3, 2], fail: '확인되지 않은 효능 단정' },
  ]] });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(mk.calls.write.length, 1, '예산이 모자라면 보충 라운드를 돌리지 않음');
  assert.equal(d.candidates.length, 1, '통과한 후보만');
  assert.equal(d.candidates[0].text, A);
  assert.equal(d.quality.rounds, 1);
});


test('본문은 통과했는데 첫 댓글 줄이 재작성으로도 안 되면, 본문 후보를 버리지 않고 기본 줄로 채워 3개를 보여 준다', async () => {
  // 2026-12-17 사용자 피드백: "후보도 3개 뽑아줘야 하는데 1개밖에 안 나와."
  // 원인은 짝 첫 댓글 줄이 검사에 걸렸다는 이유로 통과한 본문 후보까지 화면에서 빠지던 것.
  resetDrafts();
  const pid = newProduct();
  const A = '인테리어하는 친구 집들이 갔더니\n주방에 작은 커피머신이 있더라\n나는 아직도 캡슐을 손으로 뜯고 있었어\n이건 하나 들여야겠지?';
  const B = '아침에 커피 한 잔이 급할 때\n캡슐 넣고 버튼만 누르면 되니까\n이건 진짜 편할 듯\n설거지도 컵 하나면 끝이잖아';
  const C = '주말 아침에 커피 내리느라\n설거지까지 하는 게 귀찮았거든\n이건 캡슐만 넣으면 끝이라\n주말이 좀 나아질 듯';
  const round1 = [
    { text: A, comment: '지인 집 커피머신 여기', scores: [17, 31, 13, 11, 5, 3] },
    { text: B, comment: '커피머신 좋대요 여기', scores: [18, 32, 13, 11, 5, 3] }, // 전해 들은 말투 → 검사 경고
    { text: C, comment: '주말 커피 고민이면 여기 있대요', scores: [16, 30, 13, 10, 5, 3] }, // 전해 들은 말투 → 검사 경고
  ];
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  // 다시 써도 계속 전해 들은 말투 → 보완 실패 → 기본 줄로 채운다
  const mk = mockClaude({ writeRounds: [round1], fixLine: () => '커피머신 있대요 여기' });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(mk.calls.write.length, 1, '본문 3개가 통과했으니 보충 라운드는 없다');
  assert.equal(d.candidates.length, 3, `본문 통과 후보 3개를 화면에: ${JSON.stringify(d.candidates.map((c) => [c.text, c.ok, c.comment_ok]))}`);
  assert.ok(d.candidates.every((c) => c.ok), '화면 후보는 모두 본문 기준 통과');
  assert.ok(d.candidates.every((c) => c.comment_ok), '첫 댓글 줄도 모두 쓸 수 있는 줄');
  const fbLines = Object.values(hooks.COMMENT_FALLBACK).flat();
  assert.ok(d.candidates.some((c) => fbLines.includes(c.comment)), `검사를 못 넘은 줄은 기본 줄로 보완: ${JSON.stringify(d.candidates.map((c) => c.comment))}`);
  assert.match(d.quality.note, /기본 줄로 보완/);
  assert.equal(d.quality.passing_body, 3, '본문 통과 3개');
});

test('후보에 지인 집·집들이 방문담이 없으면 한 번 더 써서 후보 1번으로 넣는다', async () => {
  // 2026-12-17 사용자 지시: "ㅇㅇ네 집에 갔더니" "인테리어하는 친구 집들이 갔는데" 스타일이 후보 3개 중 꼭 하나
  resetDrafts();
  const pid = newProduct();
  const A = '아침에 커피 한 잔이 급할 때\n캡슐 넣고 버튼만 누르면 되니까\n이건 진짜 편할 듯\n설거지도 컵 하나면 끝이잖아';
  const B = '주말 아침에 커피 내리느라\n설거지까지 하는 게 귀찮았거든\n이건 캡슐만 넣으면 끝이라\n주말이 좀 나아질 듯';
  const C = '커피 한 잔 때문에\n매일 아침 5분을 쓰고 있었네\n이걸 보니까 좀 억울해지네\n내일 바로 알아볼까';
  const HV = '인테리어하는 친구 집들이 갔더니\n주방에 캡슐 커피머신이 있더라\n이거 하나로 아침이 다 해결된대서\n현타 왔잖아 우리 집은 왜 이러고 사는지';
  const round1 = [
    { text: A, comment: '아침 커피 급할 때 딱일 듯', scores: [18, 32, 13, 12, 5, 4] },
    { text: B, comment: '주말 커피 고민이면 여기', scores: [17, 31, 13, 11, 5, 3] },
    { text: C, comment: '커피 5분 아까운 집이면 여기', scores: [16, 30, 13, 10, 5, 4] },
  ];
  const round2 = [
    { text: HV, comment: '지인 집에서 본 그 커피머신, 진작 살걸', angle: '인물 썰', scores: [14, 27, 13, 10, 6, 3] }, // 점수는 낮아도 후보 1번
    { text: '요리 잘하는 지인네 집들이에 갔더니\n싱크대 위가 텅 비어 있더라고요\n이거 하나로 다 정리한 거였어요\n저만 몰랐던 걸까요', comment: '저만 몰랐던 건가 싶어서 찜해 뒀어요', angle: '인물 썰', scores: [13, 26, 12, 9, 6, 3] },
  ];
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockClaude({ writeRounds: [round1, round2] });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(mk.calls.write.length, 2, '1차 + 집들이 보충 1회');
  const p2 = mk.calls.write[1];
  assert.ok(p2.includes('[이번 보충은 지인 집·집들이 방문 경험담만]') && p2.includes('인테리어하는 친구 집들이 갔는데'), '집들이 보충 지시문');
  assert.ok(p2.includes('싱크대가 호텔처럼 텅 비어 있더라') && p2.includes('나만 빼고 다 알고 있었던 거 아님?'), '4줄 공식 예시');
  assert.equal(d.candidates.length, 3);
  assert.equal(d.candidates[0].text, HV, '방문담이 점수는 낮아도 후보 1번(기본 본문)');
  assert.equal(d.generated_text, HV);
  assert.equal(d.quality.house_visit, true);
  assert.equal(d.quality.house_visit_missing, false);
  assert.equal(d.candidates[1].text, A, '나머지는 점수 높은 순');
});

test('지인 집·집들이 방문 목격담은 허위 체험담이 아니고, 내 집 손님·내 구매는 그대로 막는다', () => {
  for (const t of hooks.HOUSE_VISIT_EXAMPLES) {
    assert.deepEqual(writer.findFakeReview(t), [], `목격담은 통과: ${t}`);
  }
  // 목격담 자체(집에서 본 장면)는 걸리지 않는다
  assert.deepEqual(writer.findFakeReview('인테리어하는 친구 집들이 갔더니 벽에 이게 붙어 있더라'), []);
  // 내가 산 것은 그대로 막는다
  assert.ok(writer.findFakeReview('친구 집에 갔더니 나는 이거 샀더니 좋더라').length, '내 구매는 그대로 걸러냄');
  assert.ok(writer.findFakeReview('친구 집에 갔더니 내가 써 보니 좋더라').length, '내 사용 경험은 그대로 걸러냄');
  // 내 집에 손님이 왔다는 식은 계속 막는다
  assert.ok(writer.findFakeReview('집들이 왔는데 다들 이거 써보니 좋대').length, '내 집들이 손님은 막음');
  // 본문 검사에서도 방문담은 탈락 사유가 아니다
  for (const t of hooks.HOUSE_VISIT_EXAMPLES) {
    const s = writer.screenCandidate(t, { shape: { lines: 3, max: 100, minLines: 2, maxLines: 4 }, tone: 'AI 자동', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [], story: true, closing: true, recentClosings: [] });
    assert.deepEqual(s.fatal, [], `방문담 검사 탈락 없음: ${t} → ${JSON.stringify(s.fatal)}`);
  }
  assert.equal(writer.isHouseVisit('인테리어하는 친구 집들이 갔는데\n벽에 뭐가 있더라'), true);
  assert.equal(writer.isHouseVisit('옆집 사는 사람 집에 갔더니'), true);
  assert.equal(writer.isHouseVisit('아침에 커피 한 잔이 급할 때\n캡슐만 넣으면 끝'), false);
});

test('첫 댓글 기본 줄은 말투별 검사를 통과하고, 고르는 본문에 따라 달라진다', () => {
  for (const [reg, list] of Object.entries(hooks.COMMENT_FALLBACK)) {
    for (const t of list) {
      const s = writer.screenCommentHook(t, { tone: 'AI 자동', actuallyUsed: false });
      assert.ok(s.ok, `${reg}: ${t} → ${JSON.stringify(s.issues)}`);
      assert.ok(!writer.COMMENT_FLAT.test(t), `안내문 틀 아님: ${t}`);
    }
  }
  const a = hooks.fallbackComment('첫 번째 본문입니다', { register: 'banmal' });
  const b = hooks.fallbackComment('완전히 다른 두 번째 본문', { register: 'banmal' });
  assert.ok(hooks.COMMENT_FALLBACK.banmal.includes(a) && hooks.COMMENT_FALLBACK.banmal.includes(b));
});

test('후보 수·라운드 상수와 판정 도우미', () => {
  assert.equal(writer.CANDIDATES, 3);
  assert.equal(writer.WRITE_CANDIDATES, 5);
  assert.equal(writer.MAX_ROUNDS, 3);
  assert.equal(writer.postPasses({ fatal: [], fail: null }), true);
  assert.equal(writer.postPasses({ fatal: [], fail: '탈락' }), false);
  assert.equal(writer.postPasses({ fatal: [{ code: 'X' }] }), false);
  assert.equal(writer.candidatePasses({ fatal: [], fail: null, comment: { ok: true, fail: null } }), true);
  assert.equal(writer.candidatePasses({ fatal: [], fail: null, comment: { ok: true, fail: '본문과 다른 인물' } }), false);
  assert.equal(writer.candidatePasses({ fatal: [], fail: null }), false, '짝 첫 댓글이 없으면 추천 후보가 아님');
  const fb = writer.topUpFeedback({ round: 2, need: 2, passing: [{ angle: '생활 공감', text: '아침에 커피가 급할 때\n둘째 줄' }], all: [{ angle: '인물 썰', fatal: [], soft: [], text: 'a' }, { angle: '생활 공감', fatal: [], soft: [], fail: '확인되지 않은 단정', text: 'b' }] }).join('\n');
  assert.ok(fb.includes('보충 라운드 1') && fb.includes('심사 탈락: 확인되지 않은 단정') && fb.includes('이미 통과한 후보'), fb);
});
