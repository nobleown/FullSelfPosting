'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, mockFetch, json } = require('./helpers');

/**
 * 2026-12-18 3차 사용자 요청: "점수 미달로 후보를 숨기지 말고, 서버가 내부에서 검토해 가장 적합한 3개를 항상 후보로 보여 줘."
 *  - 심사 점수·fail 사유는 순위를 매기는 내부 신호로만 쓰고, 화면 후보(candidates)는 하드 가드를 통과한 후보로 3개를 채운다.
 *  - 하드 가드(탈락): 공정위 위반(허위 구매·실사용 단정), 확인되지 않은 작동 원리·수치·효능 단정, 해외 플랫폼 이름,
 *    타겟·작성자 특징 단어, 예시 베끼기, 모양 미달(fitShape 로 맞출 수 있는 것은 복구), 최근 글·후보 중복, 스레드 본문의 정보 안내 문구.
 *  - 후보가 3개보다 적으면 하드 탈락·중복·각도 겹침만 피해 보충 라운드(예산 가드 유지).
 *  - 첫 댓글 후보(comment_hook_options)는 화면 후보 3개에 짝으로 맞춰 내려오고, 말투 일치·후킹 검사는 유지한다.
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
 * mock: writeRounds = [[{text, comment, scores, fail}]] 라운드별 후보
 * fixLine = 첫 댓글 줄 보완 응답(본문 → 새 댓글 줄)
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

const TEXT = {
  A: '아침에 커피 한 잔이 급할 때\n캡슐 넣고 버튼만 누르면 되니까\n이건 진짜 편할 듯\n설거지도 컵 하나면 끝이잖아',
  B: '옆집 사는 사람 집에 갔더니\n주방에 작은 커피머신이 있더라\n나는 아직도 캡슐을 손으로 뜯고 있구나\n이건 하나 들여야겠지?',
  C: '주말 아침에 커피 내리느라\n설거지까지 하는 게 귀찮았거든\n이건 캡슐만 넣으면 끝이라\n주말이 좀 나아질 듯',
  D: '커피 한 잔 때문에\n매일 아침 5분을 쓰고 있었네\n이걸 보니까 좀 억울해지네\n내일 바로 알아볼까',
  E: '출근 준비하다 커피를 자주 식혀 버려서\n아침마다 다시 데우느라 손이 가더라\n이건 캡슐만 넣으면 바로 나오니까\n아침 시간이 좀 여유로워지겠네',
  F: '찬 바람 불면 따뜻한 커피가 땡기는데\n집에서 만들려면 설거지가 따라오잖아\n이건 컵 하나만 씻으면 완성이래\n겨울 아침에 딱 좋겠다',
  G: '커피를 하루에 두 잔씩 마시는데\n매번 원두를 재는 것도 일이더라\n캡슐 방식이라 버튼 하나면 되니까\n복잡한 거 싫어하는 나에게 맞겠네',
};
const COMMENT = {
  A: '아침 커피 급할 때 딱일 듯',
  B: '옆집 커피머신 여기 있음',
  C: '주말 커피 고민이면 여기',
  D: '커피 5분 아까운 집이면 여기',
  E: '아침이 여유로워지는 커피머신 여기',
  F: '겨울 아침 커피 여기서 끝',
  G: '버튼 하나면 되는 커피머신 여기',
};

test('점수 미달·스타일 감점이어도 하드 탈락이 아니면 후보 3개를 그대로 채워 보여 준다 (점수는 참고·순위용)', async () => {
  resetDrafts();
  const pid = newProduct();
  const round1 = [
    { text: TEXT.A, comment: COMMENT.A, scores: [8, 18, 8, 6, 4, 2] }, // 46점 — 점수 미달
    { text: TEXT.B, comment: COMMENT.B, scores: [7, 16, 7, 5, 4, 2], fail: '본문이 살짝 어색해요' }, // 스타일 감점(soft fail)
    { text: TEXT.C, comment: COMMENT.C, scores: [10, 22, 10, 8, 5, 3] }, // 58점 — 점수 미달
  ];
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockClaude({ writeRounds: [round1] });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(mk.calls.write.length, 1, '점수 미달로 보충 라운드를 돌지 않는다');
  assert.equal(d.candidates.length, 3, `후보 3개: ${JSON.stringify(d.candidates.map((c) => [c.text.slice(0, 8), c.ok, c.score]))}`);
  assert.ok(d.candidates.every((c) => c.ok), '하드 가드를 통과한 후보는 모두 후보로');
  assert.ok(d.candidates.every((c) => c.comment_ok), '첫 댓글 줄도 모두 쓸 수 있는 줄');
  assert.equal(d.quality.passing, 3);
  assert.equal(d.quality.passed, false, '추천 점수(90) 미달은 참고 값일 뿐 후보를 숨기지 않는다');
  assert.equal(d.quality.threshold, 90);
  assert.equal(d.candidates.find((c) => c.text === TEXT.B).fail, null, '스타일 fail 은 탈락 표시로 남기지 않는다');
  // 첫 댓글 첫 줄 후보도 화면 후보 3개에 짝으로 맞춰 내려온다
  assert.equal(d.comment_hook_options.length, 3);
  assert.ok(d.comment_hook_options.every((o) => o.ok && o.cand_idx >= 0));
  assert.equal(d.comment_hook_options[0].paired, true, '고른 본문의 짝이 맨 앞');
  for (const o of d.comment_hook_options) assert.equal(d.candidates[o.cand_idx].comment, o.text, '댓글 후보가 후보 카드와 짝');
  assert.equal(d.generated_text, TEXT.C, '점수 순으로 가장 높은 후보가 기본 본문');
});

test('하드 가드(확인 안 된 단정·해외 플랫폼·타겟 단어)에 걸린 후보는 빼고, 부족하면 하드 사유만 주고 보충해 3개를 채운다', async () => {
  resetDrafts();
  const pid = newProduct();
  const unverified = '바리스타 지인이 쓰는 걸 보니까\n커피가 밑에서 올라오더라\n이런 방식은 처음 봤거든\n우리 집에도 하나 들일까 싶어';
  const foreign = '도우인에서 본 캡슐 커피머신인데\n설거지가 거의 없다고 있대요\n컵만 씻으면 끝이라더라고\n이건 좀 부럽네';
  const narrow = '자취하는 사람 집에 갔더니\n주방에 작은 커피머신이 있더라\n캡슐만 넣으면 끝이라 하더라\n이건 하나 들여야겠지?';
  const round1 = [
    { text: unverified, comment: '바리스타 지인 커피머신 여기', scores: [17, 31, 13, 12, 6, 4], fail: "확인되지 않은 '밑에서 커피가 올라온다' 단정" },
    { text: foreign, comment: '캡슐 커피머신 여기', scores: [15, 28, 12, 10, 5, 3] }, // 해외 플랫폼 이름 → 하드 탈락
    { text: narrow, comment: '자취 커피머신 여기', scores: [16, 30, 13, 10, 5, 4] }, // 타겟 단어 → 하드 탈락
    { text: TEXT.D, comment: COMMENT.D, scores: [18, 32, 13, 11, 5, 3] },
    { text: TEXT.E, comment: COMMENT.E, scores: [9, 20, 9, 7, 4, 2], fail: '본문이 살짝 어색해요' }, // 스타일 감점은 하드 아님 → 후보 유지
  ];
  const round2 = [
    { text: TEXT.F, comment: COMMENT.F, scores: [17, 31, 13, 11, 5, 3] },
    { text: TEXT.G, comment: COMMENT.G, scores: [16, 30, 13, 10, 5, 4] },
  ];
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockClaude({ writeRounds: [round1, round2] });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { mode: 'auto' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(mk.calls.write.length, 2, '하드 탈락으로 2개만 남아 보충 1회');
  const p2 = mk.calls.write[1];
  assert.ok(p2.includes('[보충 라운드 1') && p2.includes('추천할 후보가 2개뿐'), `보충 라운드 안내: ${p2.slice(0, 200)}`);
  assert.ok(p2.includes('확인되지 않은') && p2.includes('해외 플랫폼 이름') && p2.includes('타겟을 좁히는 말'), '하드 탈락 사유를 그대로 넘겨 같은 실수를 피하게');
  assert.ok(!p2.includes('어색해요'), '스타일 감점은 보충 사유로 넘기지 않는다');
  assert.ok(!/점수|미달/.test(p2.slice(p2.indexOf('[보충 라운드'), p2.indexOf('[꼭 지킬 것'))), '점수 미달은 탈락 사유로 넘기지 않는다');
  assert.ok(p2.includes('이미 뽑힌 후보'), '이미 뽑힌 후보와 겹치지 않게');

  assert.equal(d.candidates.length, 3, JSON.stringify(d.candidates.map((c) => [c.text.slice(0, 10), c.ok, c.comment_ok])));
  assert.ok(d.candidates.every((c) => c.ok && c.comment_ok), '보여 주는 후보는 모두 하드 가드 통과 + 짝 첫 댓글 통과');
  assert.ok(!d.candidates.some((c) => c.text === unverified || c.text === foreign || c.text === narrow || c.text.includes('밑에서 올라와') || c.text.includes('도우인') || c.text.includes('자취')), '하드 탈락 후보는 목록에 없음');
  assert.equal(d.quality.passing_body, 4, '스타일 감점(E)은 하드 탈락이 아니라 추천 가능 후보 4개에 포함');
  assert.equal(d.generated_text, TEXT.D, '추천 가능 후보 중 점수 최고(D)가 기본 본문');
  assert.equal(d.candidates.some((c) => c.round === 2), true, '보충 라운드 후보 표시');
  assert.deepEqual([d.quality.rounds, d.quality.passed === false || d.quality.passed === true], [2, true], '보충 1회 + 심사 참고 점수 있음');
  assert.equal(d.quality.screened_out, 3, '하드 탈락(서버 2 + 심사 1)');
  assert.ok(d.candidates.some((c) => c.text === TEXT.D), '하드 통과 후보 유지');
});

test('첫 댓글 후보 3개는 화면 후보와 짝이 맞고, 말투 일치·후킹 검사는 유지한다 (걸리면 보완, 안 되면 기본 줄)', async () => {
  resetDrafts();
  const pid = newProduct();
  const round1 = [
    { text: TEXT.A, comment: COMMENT.A, scores: [18, 32, 13, 11, 5, 3] },
    { text: TEXT.B, comment: '옆집 커피머신은 여기 있어요', scores: [16, 30, 13, 10, 5, 4] }, // 반말 본문에 해요체 → 말투 불일치
    { text: TEXT.C, comment: '그 커피머신 여기 있어', scores: [17, 31, 13, 11, 5, 3] }, // 밋밋한 안내문 → COMMENT_FLAT
  ];
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  // B 는 고쳐서 통과, C 는 또 안내문 → 기본 줄로 보완
  const mk = mockClaude({ writeRounds: [round1], fixLine: (body) => (body.includes('옆집') ? '옆집 커피머신 여기 있음' : '그 커피머신 여기 있어') });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(mk.calls.fix.length >= 1, true, '걸린 첫 댓글 줄은 보완 단계를 거친다');
  assert.equal(d.candidates.length, 3);
  assert.ok(d.candidates.every((c) => c.comment_ok), '후보 3개 모두 쓸 수 있는 첫 댓글 줄');
  const fixed = d.candidates.find((c) => c.text === TEXT.B);
  assert.equal(fixed.comment, '옆집 커피머신 여기 있음', '말투 불일치 줄을 보완');
  const fb = Object.values(hooks.COMMENT_FALLBACK).flat();
  const flatOne = d.candidates.find((c) => c.text === TEXT.C);
  assert.ok(fb.includes(flatOne.comment), `밋밋한 안내문은 기본 줄로 보완: ${flatOne.comment}`);
  assert.equal(d.comment_hook_options.length, 3, '첫 댓글 후보도 3개');
  assert.ok(d.comment_hook_options.every((o) => o.ok && o.cand_idx >= 0 && d.candidates[o.cand_idx].comment === o.text), '댓글 후보가 화면 후보 3개와 짝');
  assert.equal(d.comment_hook_options[0].paired, true);
  assert.equal(d.comment_hook_options[1].paired, false);
  // 말투 일치·후킹 검사는 그대로 동작한다
  const mismatch = writer.screenCommentHook('현관 정리 선반이에요', { tone: '친근한 반말', actuallyUsed: false, bodyText: TEXT.A });
  assert.ok(mismatch.issues.some((i) => i.code === 'COMMENT_TONE_MISMATCH'), JSON.stringify(mismatch.issues));
  const flat = writer.screenCommentHook('그 커피머신 여기 있어', { tone: 'AI 자동', actuallyUsed: false, bodyText: TEXT.A });
  assert.ok(flat.issues.some((i) => i.code === 'COMMENT_FLAT'), JSON.stringify(flat.issues));
});

test('하드 가드를 통과한 후보가 하나도 없으면 문제가 가장 적은 후보 하나만 안내로 남긴다', async () => {
  resetDrafts();
  const pid = newProduct();
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockClaude({ writeRounds: [[
    { text: TEXT.A, comment: COMMENT.A, scores: [10, 20, 10, 8, 3, 2], fail: '확인되지 않은 효능 단정' },
    { text: TEXT.B, comment: COMMENT.B, scores: [12, 22, 10, 8, 3, 2], fail: '확인된 특징과 다른 내용' },
  ], []] });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(d.candidates.length, 1, '하드 탈락 후보로 3개를 채우지 않음');
  assert.equal(d.candidates[0].ok, false, '탈락 표시는 남긴다');
  assert.match(d.quality.note, /하드 기준에 걸린 후보뿐/);
  assert.equal(d.quality.passing, 0);
});

test('남은 예산이 보충 라운드에 못 미치면 하드 통과 후보가 3개가 안 돼도 하드 탈락 후보를 끼워 넣지 않는다', async () => {
  resetDrafts();
  const pid = newProduct();
  db.run("INSERT INTO budget_ledger (owner_id, provider, model_id, transaction_type, actual_krw, note, product_id) VALUES (?, 'anthropic', 'claude-sonnet-5-5', 'settle', 430, '테스트 소진', ?)", OWNER, pid);
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockClaude({ writeRounds: [[
    { text: TEXT.A, comment: COMMENT.A, scores: [18, 32, 13, 11, 5, 3] },
    { text: TEXT.B, comment: COMMENT.B, scores: [12, 22, 10, 8, 3, 2], fail: '확인되지 않은 효능 단정' },
  ]] });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  assert.equal(mk.calls.write.length, 1, '예산이 모자라면 보충 라운드를 돌리지 않음');
  assert.equal(d.candidates.length, 1, '하드 통과 후보만');
  assert.equal(d.candidates[0].text, TEXT.A);
  assert.equal(d.quality.rounds, 1);
  assert.match(d.quality.note, /추천할 후보가 1개/);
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

test('후보 수·라운드 상수와 하드 가드 판정 도우미', () => {
  assert.equal(writer.CANDIDATES, 3);
  assert.equal(writer.WRITE_CANDIDATES, 5);
  assert.equal(writer.MAX_ROUNDS, 3);
  assert.equal(writer.postPasses({ fatal: [], fail: null }), true);
  assert.equal(writer.postPasses({ fatal: [], fail: '확인되지 않은 효능 단정' }), false, '사실·공정위 하드 탈락');
  assert.equal(writer.postPasses({ fatal: [], fail: '본문이 살짝 어색해요' }), true, '스타일 fail 은 탈락 아님');
  assert.equal(writer.postPasses({ fatal: [], fail: '본문과 댓글 말투 불일치' }), true, '말투 fail 은 참고');
  assert.equal(writer.postPasses({ fatal: [{ code: 'X' }], fail: null }), false);
  assert.equal(writer.isHardFail('확인되지 않은 작동 원리 단정'), true);
  assert.equal(writer.isHardFail('본문에 존댓말이 남음'), false);
  assert.equal(writer.isHardFail(''), false);
  assert.equal(writer.candidatePasses({ fatal: [], fail: null, comment: { ok: true, fail: null } }), true);
  assert.equal(writer.candidatePasses({ fatal: [], fail: null, comment: { ok: true, fail: '본문과 다른 인물' } }), false);
  assert.equal(writer.candidatePasses({ fatal: [], fail: null }), false, '짝 첫 댓글이 없으면 추천 후보가 아님');
  const fb = writer.topUpFeedback({ round: 2, need: 2, passing: [{ angle: '생활 공감', text: '아침에 커피가 급할 때\n둘째 줄' }], all: [{ angle: '인물 썰', fatal: [], soft: [], fail: '본문이 살짝 어색해요', text: 'a' }, { angle: '생활 공감', fatal: [], soft: [], fail: '확인되지 않은 단정', text: 'b' }] }).join('\n');
  assert.ok(fb.includes('보충 라운드 1') && fb.includes('심사 탈락: 확인되지 않은 단정') && fb.includes('이미 뽑힌 후보'), fb);
  assert.ok(!fb.includes('어색해요'), '스타일 감점은 보충 사유로 넘기지 않는다');
});
