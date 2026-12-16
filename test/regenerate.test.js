'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setupEnv, mockFetch, json } = require('./helpers');

/**
 * 2026-12-16 다시 만들기 중복 방지:
 * - 직전 초안의 첫 줄·장면·인물·끝맺음을 프롬프트에 넘겨 같은 글이 반복되지 않게 한다.
 * - 직전 초안과 겹치는 후보는 다듬기에서 새로 쓰게 하고, 결과에서도 뒤로 밀어 1순위로 다시 뽑히지 않게 한다.
 * - 화면은 성공 안내·최신 비용을 보여 주고, 실패해도 기존 후보 목록을 지우지 않는다.
 */
setupEnv('regenerate');
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const settings = require('../server/settings');
const writer = require('../server/services/writer');

const OWNER = 1;
const LINK = 'https://link.coupang.com/a/REGEN1';
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
settings.saveSection('budget', { gemini_cost_verified: true });

test('다시 만들기: 직전 초안의 첫 줄·장면·인물·끝맺음을 피하고 겹치는 후보는 다듬기·순위에서 뒤로', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, ?, 'write', ?, ?)", OWNER, '현관 벽 선반', JSON.stringify({ shorten_url: LINK }),
    JSON.stringify({ product_info: { summary: '현관 벽에 붙이는 선반', features: ['벽에 붙임', '수납'], target_users: ['신발 정리가 고민인 사람'] } })).lastInsertRowid);

  const prev1 = '옆집 엄마 집에 갔다가\n현관 벽에 붙인 선반을 봄\n신발이 위로 올라가서 바닥이 비었음\n이거 우리 집에도 있어야겠음';
  const prev2 = '사촌언니가 현관 정리한 거 봤음\n벽에 붙이는 선반 하나로 신발이 정리됨\n나도 찾아봄\n어디서 사는지 궁금해짐';
  const prev3 = '직장 동료가 현관이 좁다고 했음\n벽에 붙이는 선반을 추천받음\n바닥이 비면 훨씬 넓어 보임\n이거면 고민 끝날 듯';
  const prevDraft = {
    post_text: prev1, generated_text: prev1, comment_text: `[광고]\n현관 좁은 집이면 여기\n\n${LINK}`, comment_template: 1, comment_parts: { hook: '현관 좁은 집이면 여기', uses: [] },
    candidates: [
      { text: prev1, comment: '현관 좁은 집이면 여기', scene: '옆집 현관 선반 발견', angle: '인물 썰', ok: true },
      { text: prev2, comment: '신발 정리 고민이면 여기', scene: '사촌언니 집 현관 정리', angle: '발견·고민해결', ok: true },
      { text: prev3, comment: '좁은 현관이면 여기', scene: '직장 동료 집 좁은 현관', angle: '생활 공감', ok: true },
    ],
  };
  db.run('UPDATE products SET draft = ? WHERE id = ?', JSON.stringify(prevDraft), pid);

  const cand1 = prev1; // 직전 초안 그대로 → 겹침 1.0, 심사는 최고점이어도 다시 1순위가 되면 안 됨
  const cand2 = '현관에서 신발 찾느라 매일 늦는 집\n벽에 붙이는 선반 하나면 바닥이 비어\n이제 출근 준비가 훨씬 빨라질 듯\n신발 많은 집이면 궁금할 듯';
  const cand3 = '친정엄마 집 현관이 늘 복잡했음\n벽에 붙이는 선반 하나면 바닥이 비어\n신발이 위로 올라가서 훨씬 넓어 보임\n우리 집도 하나 달아야겠음';
  const cms = ['현관 좁은 집이면 여기', '신발 많은 집이면 여기', '좁은 현관 고민이면 여기'];
  const scenes = ['옆집 현관 그대로', '신발 많은 집 현관', '친정엄마 집 현관'];
  const angles = ['인물 썰', '생활 공감', '발견·고민해결'];
  const texts = [cand1, cand2, cand3];

  const reply = (obj) => json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 2000, output_tokens: 500 } });
  const calls = { write: [], polish: [], judge: [] };
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockFetch([
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
      const text = JSON.parse(o.body).messages[0].content;
      if (text.startsWith('Threads 쇼핑 게시물 본문')) {
        calls.write.push(text);
        return reply({ candidates: texts.map((t, i) => ({ scene: scenes[i], angle: angles[i], text: t, comment: cms[i] })), topic: '현관 선반' });
      }
      if (text.includes('[다듬을 후보]')) {
        calls.polish.push(text);
        const rows = [...text.split('[다듬을 후보]')[1].matchAll(/^(\d+)\) (.*) \(\d+자\)$/gm)];
        return reply({ items: rows.map((m) => ({ n: Number(m[1]), text: m[2].replace(/ ⏎ /g, '\n') })) });
      }
      if (text.includes('[본문 후보]')) {
        calls.judge.push(text);
        const block = text.split('[본문 후보]')[1].split('[첫 댓글 첫 줄 후보]');
        const posts = [...block[0].matchAll(/^(\d+)\) (.*)$/gm)].map((m) => {
          const t = m[2];
          const s = t.includes('현관에서 신발 찾느라') ? [18, 34, 14, 14, 9, 4] : t.includes('친정엄마 집 현관') ? [17, 32, 14, 13, 9, 4] : [20, 35, 15, 15, 10, 4];
          const [hook, natural, relevance, click, fresh, trend] = s;
          return { n: Number(m[1]), hook, natural, relevance, click, fresh, trend, fail: '', note: '' };
        });
        const comments = [...(block[1] || '').matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), score: 85, fail: '' }));
        return reply({ posts, comments });
      }
      return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'unexpected' } });
    }],
    [/generativelanguage\.googleapis\.com/, () => json(400, { error: { message: 'unexpected' } })],
  ]);
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  const p1 = calls.write[0];
  assert.ok(p1.includes('[방금 만든 초안 — 다시 만들기이므로 아래 표현·인물·장면·첫 줄·끝맺음과 겹치지 않게 완전히 다른 접근으로 새로 쓰기]'), '다시 만들기 회피 블록');
  assert.ok(p1.includes('옆집 엄마 집에 갔다가') && p1.includes('사촌언니가 현관 정리한 거 봤음') && p1.includes('직장 동료가 현관이 좁다고 했음'), '직전 후보 첫 줄 3개를 프롬프트에 넣음');
  assert.ok(p1.includes('옆집 현관 선반 발견') && p1.includes('사촌언니 집 현관 정리') && p1.includes('직장 동료 집 좁은 현관'), '직전 후보 장면을 프롬프트에 넣음');
  assert.ok(p1.includes('인물: 사촌·옆집 사는 사람·직장 동료'), '직전 초안 인물을 회피 목록에 넣음');
  assert.ok(p1.includes('"이거 우리 집에도 있어야겠음"') && p1.includes('"어디서 사는지 궁금해짐"') && p1.includes('"이거면 고민 끝날 듯"'), '직전 초안 마지막 줄을 프롬프트에 넣음');
  assert.ok(p1.includes("최근 글에 쓴 인물(사촌·옆집 사는 사람·직장 동료)은 '인물 썰' 각도에서 빼기"), '각도 자동 선택에서도 직전 인물 제외');
  assert.ok(p1.includes('- 최근 글 마지막 줄과 같은 표현·끝말은 반복하지 않기: "이거 우리 집에도 있어야겠음"'), '마지막 줄 지침에도 직전 끝맺음 포함');

  assert.equal(calls.polish.length, 1);
  assert.ok(calls.polish[0].includes('[다시 만들기 — 겹친 후보 새로 쓰기] 1번 후보는 방금 만든 초안과 겹쳐요'), '겹치는 후보를 다듬기 대상으로 표시');
  assert.ok(calls.polish[0].includes('직전과 완전히 다르게 새로 쓰기'), '겹친 후보는 새로 쓰게 지시');

  assert.ok(d.post_text.startsWith('현관에서 신발 찾느라 매일 늦는 집'), `직전과 겹치는 최고점 후보가 아니라 새 후보가 1순위: ${d.generated_text}`);
  const overlapCand = d.candidates.find((c) => c.text === cand1);
  assert.ok(overlapCand, '겹치는 후보도 후보 목록에는 남음');
  assert.ok(overlapCand.issues.some((m) => m.includes('방금 만든 초안과 비슷해요')), JSON.stringify(overlapCand));
  assert.ok(overlapCand.score + writer.umsPenalty(overlapCand.text) > d.candidates[0].score, '심사 점수는 더 높아도 겹침(과 음슴체 감점) 때문에 뒤로 밀림');
  assert.ok(!d.human_check.issues.some((i) => i.code === 'PREV_DRAFT_OVERLAP'), 'AI 느낌 검사 실패로 섞지 않음');
});

test('글 작성 화면: 다시 만들기 성공 안내·비용 갱신, 실패 시 기존 후보 보존', () => {
  const ui = fs.readFileSync(path.join(__dirname, '../public/js/pages/create.js'), 'utf8');
  assert.ok(ui.includes("toast('새로운 본문 후보를 만들었어요.')"), '완료 안내');
  assert.ok(ui.includes('env.reload().then(() => env.drawHead())'), '상단 이 스레드 비용 갱신');
  assert.ok(ui.includes("insertAdjacentHTML('afterbegin'") && ui.includes('data-gen-err'), '실패 안내를 후보 위에 추가');
  assert.ok(!ui.includes("catch (x) { body.querySelector('#genOut').innerHTML = errorBox(x); }"), '실패해도 기존 후보를 덮어쓰지 않음');
  assert.ok(ui.includes("toast(x.message || '본문을 만들지 못했어요.', 'bad')"), '실패 토스트');
});
