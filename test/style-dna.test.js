'use strict';
/**
 * 사용자 선호 문체 스타일 DNA (2026-12-19 · 사용자 예시 10건)
 *  - 훅 패턴을 한 가지 틀에 고정하지 않고 상품에 맞게 고른다: 지인·방문 목격 / 가격 반전 / 불편 공감 질문 /
 *    호기심·국민템 / 핵심 제약 선제 해소 / 위트 있는 별명.
 *  - 살아 있는 의성어·의태어·구어 강조 어휘, 숫자·스펙은 혜택·상황에 녹인다.
 *  - 톤은 "아는 언니·친구가 흥분해서 알려 주는 발견담".
 *  - 플랫폼 규칙(스레드·페북 편한 반말 4줄·25자, 인스타 존댓말 5~6줄 풀버전)은 그대로 둔다.
 *  - 10개 예시 전문을 붙이지 않고 핵심 DNA + 짧은 톤 스니펫만 넣어 프롬프트 비용을 억제한다.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv, mockFetch, json } = require('./helpers');

setupEnv('style-dna');
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const settings = require('../server/settings');
const writer = require('../server/services/writer');
const igcaption = require('../server/services/igcaption');
const social = require('../server/services/social');
const humanize = require('../server/services/humanize');
const reel = require('../server/services/reelstyle');

test('문체 DNA 블록: 다양한 훅 패턴·살아 있는 어휘·숫자 녹이기·발견담 톤, 플랫폼 말투에 맞게', () => {
  const th = reel.styleBlock({ platform: 'threads' }).join('\n');
  const ig = reel.styleBlock({ platform: 'instagram' }).join('\n');
  for (const [label, b] of [['threads', th], ['instagram', ig]]) {
    assert.ok(b.includes('사용자 선호 스타일 10건') && b.includes('아는 언니·친구가 흥분해서 알려 주는 발견담'), `${label} 발견담 톤`);
    for (const hid of ['지인·방문 목격', '가격 반전', '불편 공감 질문', '호기심·국민템', '핵심 제약 선제 해소', '위트 있는 별명']) assert.ok(b.includes(hid), `${label} 훅 패턴 ${hid}`);
    for (const w of ['쓱', '톡', '쏙', '싹', '착착', '팍팍', '뿜뿜', '스르륵', '1초 컷', '1도 필요 없는', '끄떡없이', '몽땅', '요물', '기가 막힌 템', '신세계', '국민템', '완전 대박', '쇼룸처럼', '사악해서', '제로']) assert.ok(b.includes(w), `${label} 어휘 ${w}`);
    for (const n of ['2만원대', '2500W', '80도 고온', '1200ml', '180도', '1080P', '15분 쾌속']) assert.ok(b.includes(n), `${label} 수치 예 ${n}`);
    assert.ok(b.includes('확인된 수치만') && b.includes('없는 작동 원리·수치·효능은 지어내지 않기'), `${label} 사실 가드`);
    assert.ok(b.includes('안 써 봤으면 사서 쓴 후기처럼만 아니면 돼요'), `${label} 공정위 가드`);
    assert.ok(b.includes('문장은 그대로 가져오지 않기'), `${label} 베끼기 금지`);
    // 사용자 예시 원문의 받아쓰기 오타·상투어를 따라 쓰지 않는다
    for (const bad of ['아크랄', '3전원', '불 채울', '완벽한', '품절 전에', '무조건', '대박템', '인생템', '역대급']) assert.ok(!b.includes(bad), `${label} 금지 표현/오타 없음: ${bad}`);
    // 10개 예시 전문을 그대로 붙이지 않는다 (정제된 요약 + 짧은 스니펫)
    for (const full of ['명품 매장 일하는 친구가 비싼 백', '화장실 물때, 주방 기름때', '아일랜드 식탁 로망은 있지만', '인스타에서 보던 감성 넘치는 일본 자취방']) assert.ok(!b.includes(full), `${label} 예시 전문 복붙 없음: ${full}`);
  }
  assert.ok(th.includes('편한 반말') && th.includes('후보 3개는 서로 다른 훅') && !th.includes('존댓말 끝맺음'), '스레드·페이스북은 편한 반말, 후보마다 다른 훅');
  assert.ok(ig.includes('존댓말 끝맺음') && ig.includes('~잖아요·~거든요·~더라고요') && !ig.includes('후보 3개'), '인스타그램은 존댓말 끝맺음 섞기');
  assert.ok(!ig.includes('25자') && !ig.includes('4줄'), '인스타그램에는 25자·4줄 규칙이 없다');
  assert.equal(reel.styleBlock({ compact: true }).join('\n'), th, '옛 이름 호환(compact=true → 스레드)');
  assert.equal(reel.styleBlock({ compact: false }).join('\n'), ig, '옛 이름 호환(compact=false → 인스타그램)');
  assert.ok(th.length < 1200 && ig.length < 1200, `정제 블록 크기 (threads ${th.length}, instagram ${ig.length}) — 10개 예시 전문보다 짧게`);
});

test('톤 스니펫은 플랫폼 말투 규칙을 지키고, 상투어·AI_COPY 검사와 충돌하지 않는다', () => {
  const refs = [...reel.USER_EXAMPLE_LINES, ...reel.COMPACT_EXAMPLE_LINES]; // writer copyRefs 와 같은 기준 예시
  for (const p of ['polite', 'banmal']) {
    for (const l of reel.STYLE_SNIPPETS[p]) {
      const d = humanize.detect(l, { refs, maxLine: 40 });
      assert.ok(!d.issues.some((i) => ['AI_COPY', 'AI_PHRASE', 'AI_HEARSAY'].includes(i.code)), `스니펫 검사 충돌: ${l} → ${JSON.stringify(d.issues)}`);
    }
  }
  // 스니펫은 copyRefs 기준 예시와 분리돼 있다 (좋은 표현을 썼다고 AI_COPY 로 걸리지 않게)
  assert.notEqual(reel.STYLE_SNIPPETS.polite, reel.USER_EXAMPLE_LINES);
  assert.notEqual(reel.STYLE_SNIPPETS.banmal, reel.COMPACT_EXAMPLE_LINES);
  assert.ok(!reel.USER_EXAMPLE_LINES.includes(reel.STYLE_SNIPPETS.polite[0]));
  assert.ok(!reel.COMPACT_EXAMPLE_LINES.includes(reel.STYLE_SNIPPETS.banmal[0]));
  assert.deepEqual(reel.narrationIssues(reel.STYLE_SNIPPETS.banmal.join('\n'), { platform: 'threads' }), [], '반말 스니펫은 스레드 말투');
  assert.deepEqual(reel.narrationIssues(reel.STYLE_SNIPPETS.polite.join('\n'), { platform: 'instagram' }), [], '존댓말 스니펫은 인스타 말투');
  assert.ok(!/최저가|업계\s*1위|무조건|100%|완벽|전부\s*해결/.test(reel.STYLE_SNIPPETS.polite.join('\n')), '인스타 금지 과장 표현 없음');
});

test('새 스타일 어휘로 쓴 본문도 서버 검사(반말 4줄·25자·공정위 가드)를 그대로 통과한다', () => {
  const ctx = { shape: writer.postShape(), tone: 'AI 자동', actuallyUsed: false, copyRefs: [...reel.USER_EXAMPLE_LINES, ...reel.COMPACT_EXAMPLE_LINES], recentFirst: [], ownBodies: [] };
  const posts = [
    '와.. 이게 5만원대라고?\n설거지할 때 수세미에 기름때 묻는 거 진짜 귀찮잖아\n버튼만 톡 누르면 세제가 뿜뿜 나오거든\n가격도 착해서 1초 컷으로 주방이 정리돼',
    '친구 집 갔다가 깜짝 놀랐잖아\n현관 바닥이 왜 이렇게 비어 있나 했더니\n문 닫힐 때까지 착착 붙는 선반이더라\n무거운 것도 끄떡없이 버티는데 2만원대야',
  ];
  for (const t of posts) {
    const s = writer.screenCandidate(t, ctx);
    assert.deepEqual(s.fatal, [], `하드 탈락 없음: ${JSON.stringify(s.fatal)}`);
    assert.deepEqual(s.issues.map((i) => i.code), [], `경고 없음: ${JSON.stringify(s.issues)}`);
    assert.equal(s.text, t, '문구 그대로 통과');
  }
  // 인스타그램도 새 스타일 6줄이 검사·조립을 그대로 통과한다
  const parts = {
    hook: '와.. 이게 2만원대라고요?',
    empathy: '조리대가 좁아서 설거지할 때마다 발 디딜 틈이 없어 귀찮잖아요?',
    mechanism: '이 선반은 벽에 붙여 두고 안 쓸 때는 위로 접어 둘 수 있습니다',
    benefit: '필요할 때만 쓱 펼쳐 쓰면 조리대가 두 배로 넓어지는 거죠',
    comfort: '접이식이라 안 쓸 때는 위로 착착 접혀서 걸리적거리지 않더라고요',
    closing: '조리대가 좁아 고민이었다면 2만원대입니다 정보 올려 놓을게요',
    hashtags: ['주방선반', '접이식선반'],
  };
  assert.deepEqual(igcaption.checkParts(parts, { actuallyUsed: false, s: { dm_keyword: '나도' } }), [], '인스타 검사 통과');
});

test('ANGLES·쓰는 순서는 기존 3소구와 길이 규칙을 유지하면서 다양한 훅을 가리킨다', () => {
  assert.deepEqual(writer.AUTO_ANGLES.map((a) => a.id), ['해방·반전', '불편 공감·해결', '핵심 기능·가성비'], '후보 3소구 유지');
  const how = writer.AUTO_ANGLES.map((a) => a.how).join('\n');
  for (const kw of ['가격', '귀찮잖아', '질문', '국민템', '별명', '지인·방문']) assert.ok(how.includes(kw), `소구 설명에 새 훅 ${kw}`);
  const tp = reel.THREADS_PLAN.join('\n');
  const ip = reel.INSTAGRAM_PLAN.join('\n');
  for (const kw of ['4줄', '25자 전후', '반전·해방 훅', '가격 반전', '불편 공감 질문', '지인·방문 목격', '국민템', '제약 선제 해소', '별명']) assert.ok(tp.includes(kw), `스레드 쓰는 순서: ${kw}`);
  for (const kw of ['5~6줄', '반전·해방 훅', '가격 반전', '불편 공감 질문', '지인·방문 목격', '국민템', '제약 선제 해소', '별명', '정보 올려 놓을게요']) assert.ok(ip.includes(kw), `인스타 쓰는 순서: ${kw}`);
  assert.ok(!ip.includes('benefit'), '옛 필드명 없음');
  // 플랫폼 길이·말투 기준은 그대로
  assert.equal(reel.SHAPE.threads.max, 120);
  assert.equal(reel.SHAPE.threads.lineMax, 32);
  assert.equal(reel.SHAPE.instagram.min, 180);
  assert.equal(reel.SHAPE.instagram.max, 300);
  assert.deepEqual(reel.narrationIssues(reel.THREADS_EXAMPLE, { platform: 'threads' }), []);
  assert.deepEqual(reel.ctaIssues(reel.THREADS_EXAMPLE, { platform: 'threads' }), []);
  assert.ok(reel.ctaIssues(`${reel.THREADS_EXAMPLE}\n정보 올려 놓을게요`, { platform: 'threads' }).some((i) => i.code === 'NARRATION_CTA'), '스레드 CTA 금지 유지');
});

test('작성·인스타그램 지시문에 문체 DNA 블록이 들어가고 플랫폼 규칙은 그대로 유지된다', async () => {
  const OWNER = 1;
  const LINK = 'https://link.coupang.com/a/DNA1';
  db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
  settings.saveSection('budget', { gemini_cost_verified: true });
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, '접이식 주방 선반', 'write', ?, ?)", OWNER,
    JSON.stringify({ shorten_url: LINK }), JSON.stringify({ product_info: { summary: '쓰지 않을 때 접어 두는 주방 선반', features: ['접이식', '벽 부착'], target_users: ['조리대가 좁은 주방'] } })).lastInsertRowid);

  const reply = (obj) => json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 2000, output_tokens: 500 } });
  const THREADS_TEXT = '와.. 이게 2만원대라고?\n조리대가 좁아서 설거지할 때마다 진짜 불편했잖아\n접이식이라 안 쓸 때는 위로 착착 접히거든\n2만원대라 부담 없이 들이기 좋더라';
  const COMMENT = '조리대 좁았던 집이면 여기';
  const IG_DRAFT = {
    hook: '와.. 이게 2만원대라고요?',
    empathy: '조리대가 좁아서 설거지할 때마다 발 디딜 틈이 없어 귀찮잖아요?',
    mechanism: '이 선반은 벽에 붙여 두고 안 쓸 때는 위로 접어 둘 수 있습니다',
    benefit: '필요할 때만 쓱 펼쳐 쓰면 조리대가 두 배로 넓어지는 거죠',
    comfort: '접이식이라 안 쓸 때는 위로 착착 접혀서 걸리적거리지 않더라고요',
    closing: '조리대가 좁아 고민이었다면 2만원대입니다 정보 올려 놓을게요',
    hashtags: ['주방선반', '접이식선반'],
  };
  const seen = { threads: '', ig: '' };

  // 인스타그램 계정 연결 (모의)
  let igAccount;
  const mkAdd = mockFetch([[/graph\.instagram\.com\/v[\d.]+\/me\?fields=user_id/, () => json(200, { user_id: '17841400000000001', id: '9001', username: 'headbuyer.zip', name: '헤드바이어', account_type: 'BUSINESS' })]]);
  try { igAccount = (await social.addInstagram(OWNER, { access_token: 'IGAAtest0123456789abcdefghijklmnopqrstuvwxyz0123456789' })).account; } finally { mkAdd.restore(); }

  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const mk = mockFetch([
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
      const text = JSON.parse(o.body).messages[0].content;
      if (text.startsWith('Threads 쇼핑 게시물 본문')) {
        seen.threads = text;
        return reply({ candidates: [{ scene: '조리대가 좁아 늘 불편했던 사람', angle: '해방·반전', text: THREADS_TEXT, comment: COMMENT }], topic: '주방 선반' });
      }
      if (text.includes('[본문 후보]')) {
        return reply({ posts: [{ n: 1, hook: 18, natural: 33, relevance: 14, click: 13, fresh: 9, trend: 4, fail: '', note: '' }], comments: [{ n: 1, score: 90, fail: '' }] });
      }
      if (text.startsWith('인스타그램 쇼핑 게시물 본문의 각 부분')) { seen.ig = text; return reply(IG_DRAFT); }
      return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'unexpected' } });
    }],
    [/generativelanguage\.googleapis\.com/, () => json(400, { error: { message: 'unexpected' } })],
  ]);
  let d; let igResult;
  try {
    d = await writer.generate(OWNER, pid, { persona: { mode: 'auto' }, story: 'auto', actually_used: false });
    igResult = await igcaption.generate(OWNER, pid, { account_id: igAccount.id, actually_used: false });
  } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  const p = seen.threads;
  assert.ok(p.includes('[문체 DNA — 사용자 선호 스타일 10건의 결(2026-12-19)') && p.includes('아는 언니·친구가 흥분해서 알려 주는 발견담'), '스레드 작성 지시문에 DNA 블록');
  for (const s of ['지인·방문 목격', '가격 반전', '불편 공감 질문', '호기심·국민템', '핵심 제약 선제 해소', '위트 있는 별명', '쓱·톡·쏙·싹·착착', '1초 컷', '2500W', '15분 쾌속', '톤 스니펫 — 반말', '후보 3개는 서로 다른 훅', '와.. 이게 5만원대라고?']) assert.ok(p.includes(s), `스레드 지시문 DNA: ${s}`);
  for (const s of ['[쓰는 순서 — 4줄, 한 줄 25자 전후]', '편한 반말 4줄(한 줄 25자 전후, 80~120자)', '"정보 올려 놓을게요" 같은 안내 문구는 쓰지 않아요', '[꼭 지킬 것]', '확인된 것만']) assert.ok(p.includes(s), `스레드 플랫폼 규칙 유지: ${s}`);
  for (const full of ['명품 매장 일하는 친구가 비싼 백', '화장실 물때, 주방 기름때']) assert.ok(!p.includes(full), `예시 전문 복붙 없음: ${full}`);
  assert.ok(p.length < 7000, `스레드 지시문 길이 ${p.length}자 (정제 블록)`);
  assert.ok(d.validation.ok, JSON.stringify(d.validation.issues));
  assert.ok(d.post_text.startsWith(THREADS_TEXT));

  const q = seen.ig;
  assert.ok(q.includes('[문체 DNA — 사용자 선호 스타일 10건의 결(2026-12-19)') && q.includes('존댓말 끝맺음') && q.includes('톤 스니펫 — 존댓말'), '인스타그램 지시문에 DNA 블록');
  for (const s of ['지인·방문 목격', '가격 반전', '불편 공감 질문', '호기심·국민템', '핵심 제약 선제 해소', '위트 있는 별명', '와.. 이게 5만원대라고요?', '~잖아요·~거든요·~더라고요']) assert.ok(q.includes(s), `인스타 지시문 DNA: ${s}`);
  for (const s of ['[쓰는 순서 — 5~6줄]', '릴스 나레이션 예', '정보 올려 놓을게요', '5~6줄', '180~300자']) assert.ok(q.includes(s), `인스타그램 플랫폼 규칙 유지: ${s}`);
  assert.ok(!q.includes('후보 3개는 서로 다른 훅'), '인스타그램(단일 글)에는 후보 3개 지시를 넣지 않는다');
  assert.ok(q.length < 7000, `인스타그램 지시문 길이 ${q.length}자 (정제 블록)`);
  assert.deepEqual(igResult.issues, [], JSON.stringify(igResult.issues));
  assert.ok(igResult.caption.includes(IG_DRAFT.hook) && igResult.caption.includes('정보 올려 놓을게요'));
});
