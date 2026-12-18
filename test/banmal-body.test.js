'use strict';
/**
 * 2026-12-18 2차: 스레드·페이스북 공통 본문 = 편한 반말 4줄(한 줄 25자 전후, 80~120자), "정보 올려 놓을게요" 없음.
 * 추가 호출 없이 같은 작성 응답에서 본문·첫 댓글을 받고, 페이스북은 스레드 본문을 그대로 쓴다(별도 본문 필드 없음).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, mockFetch, json } = require('./helpers');

setupEnv('banmal-body');
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const settings = require('../server/settings');
const writer = require('../server/services/writer');
const reel = require('../server/services/reelstyle');

const OWNER = 1;
const LINK = 'https://link.coupang.com/a/BB1';
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
settings.saveSection('budget', { gemini_cost_verified: true });

const reply = (obj) => json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 2000, output_tokens: 500 } });

test('작성 응답에서 편한 반말 4줄 본문과 반말 첫 댓글을 받고, 페이스북용 별도 본문 필드는 없다', async () => {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, '접이식 주방 선반', 'write', ?, ?)", OWNER, JSON.stringify({ shorten_url: LINK }),
    JSON.stringify({ product_info: { summary: '쓰지 않을 때 접어 두는 주방 선반', features: ['접이식', '벽 부착'], target_users: ['조리대가 좁은 주방'] } })).lastInsertRowid);
  const TEXT = '와 이거 주방 선반 하나 붙였을 뿐인데\n조리대가 두 배로 넓어진 느낌이 들더라\n접이식이라 안 쓸 때는 위로 접히거든\n2만 원대라 부담 없이 들이기 좋아';
  const COMMENT = '조리대 좁았던 집이면 여기';
  const calls = { write: [], judge: [] };
  const mk = mockFetch([
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
      const text = JSON.parse(o.body).messages[0].content;
      if (text.startsWith('Threads 쇼핑 게시물 본문')) {
        calls.write.push(text);
        return reply({ candidates: [{ scene: '조리대가 좁아 고민인 사람', angle: '해방·반전', text: TEXT, comment: COMMENT }], topic: '주방 선반' });
      }
      if (text.includes('[본문 후보]')) {
        calls.judge.push(text);
        const block = text.split('[본문 후보]')[1].split('[첫 댓글 첫 줄 후보]');
        const posts = [...block[0].matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), hook: 18, natural: 33, relevance: 14, click: 13, fresh: 9, trend: 4, fail: '', note: '' }));
        const comments = [...(block[1] || '').matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), score: 90, fail: '' }));
        return reply({ posts, comments });
      }
      return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'unexpected' } });
    }],
    [/generativelanguage\.googleapis\.com/, () => json(400, { error: { message: 'unexpected' } })],
  ]);
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { mode: 'auto' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  const p = calls.write[0];
  assert.ok(p.includes('[문체 — 스레드용 릴스 나레이션 · 편한 반말') && p.includes('편한 반말 4줄'), '스레드·페이스북 공통 편한 반말 4줄 지시');
  assert.ok(p.includes('이 본문은 스레드와 페이스북에 같은 글로 올라가요'), '페이스북은 같은 본문');
  assert.ok(p.includes('"정보 올려 놓을게요" 같은 안내 문구는 쓰지 않아요'), '정보 안내 없이');
  assert.ok(!p.includes('fb_comment') && !p.includes('페이스북 본문(facebook)'), '별도 페이스북 본문·댓글을 요구하지 않는다');
  assert.ok(calls.judge[0].includes('[본문 후보]') && calls.judge[0].includes('[첫 댓글 첫 줄 후보]'));
  assert.ok(!calls.judge[0].includes('[페이스북 본문 후보'), '심사에도 페이스북 별도 본문 없음');

  assert.ok(d.post_text.startsWith(TEXT), d.post_text);
  assert.equal(d.fb_post_text, undefined, '별도 페이스북 본문 필드 없음');
  assert.equal(d.fb_comment_text, undefined, '별도 페이스북 댓글 필드 없음');
  assert.ok(!d.post_text.includes('정보 올려 놓을게요'), '스레드·페이스북 본문에 정보 안내 없음');
  assert.ok(d.comment_text.startsWith(`[광고]\n${COMMENT}\n\n`), d.comment_text);
  assert.equal(d.comment_parts.hook, COMMENT, '첫 댓글 맨 위 한 줄도 반말');
  assert.ok(d.validation.ok, JSON.stringify(d.validation.issues));
  assert.equal(d.candidates[0].comment_ok, true);
  assert.ok(!(d.candidates[0].issues || []).some((m) => m.includes('정보 올려 놓을게요')), '통과 후보에 정보 안내 경고 없음');
  assert.ok(d.quality.passed, JSON.stringify(d.quality));
  // 이 본문은 스레드와 페이스북이 그대로 같이 쓴다 (공정위 문구만 아래에 붙음)
  assert.ok(d.post_text.includes(TEXT));
});

test('스레드·페이스북 본문에 "정보 올려 놓을게요"가 남으면 검사에서 걸린다', () => {
  const t = `${reel.THREADS_EXAMPLE}\n정보 올려 놓을게요`;
  const ctx = { shape: writer.postShape(), tone: 'AI 자동', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [] };
  const s = writer.screenCandidate(t, ctx);
  assert.ok(s.fatal.some((i) => i.code === 'NARRATION_CTA'), '후보 검사 탈락');
  const v = writer.validateDraft({ post_text: t, comment_text: `[광고]\n${'좋아보이네'}\n\n👉 ${LINK}\n\n쿠팡파트너스 활동의 일환으로 수수료를 받을 수 있습니다` });
  assert.ok(v.warnings.some((i) => i.code === 'NARRATION_CTA'), '직접 고친 본문도 경고');
});
