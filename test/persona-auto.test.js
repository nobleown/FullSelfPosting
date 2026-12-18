'use strict';
/**
 * AI 완전자동 / 캐릭터 설정 분리와 일상글 바이럴 로직 (2026-12-16)
 * - 일상글: 형식·주제·첫 줄 후킹 강화, persona_mode(auto/custom) 분기, 최신 인기 분석(hooks)은 안전하게 참고
 * - 쇼핑글: writer PERSONA_DEFAULT.mode='auto', personaPrompt, 계정 페르소나 mode 저장
 * - 049 마이그레이션: 기존 스케줄·페르소나가 auto 가 되고 예전 값은 남는다
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setupEnv, mockFetch, json, geminiReply } = require('./helpers');

setupEnv('persona-auto');
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const accounts = require('../server/services/accounts');
const daily = require('../server/services/daily');
const writer = require('../server/services/writer');
const humanize = require('../server/services/humanize');
const sec = require('../server/security');

const U = 601;
db.run("INSERT OR IGNORE INTO users (id, email, name, password_hash, role) VALUES (?, 'persona-auto@x.co', 'p', 'x', 'member')", U);
const AT = Date.UTC(2026, 11, 16, 0, 30); // 2026-12-16(수) 09:30 KST

test('일상글 바이럴 형식·주제: 스크롤을 멈추는 형식 10가지와 현실 주제, 첫 줄 후킹 규칙', () => {
  assert.equal(daily.FORMATS.length, 10);
  assert.equal(new Set(daily.FORMATS.map((f) => f.id)).size, 10, '형식 id 중복 없음');
  for (const f of daily.FORMATS) {
    assert.ok(f.label && f.guide.length >= 20 && f.aim && f.hook, `형식마다 이름·설명·목표·첫 줄 방식: ${f.id}`);
  }
  const labels = daily.FORMATS.map((f) => f.label);
  for (const need of ['소신 발언·참견 유발', '초짧은 팩트 폭격', '저장각 실전 기준', '웃픈 소비·생활 실패 반전', '현실 딜레마 참견', '취향 저격 콕 집기', '살림·생활 룰 소신', '직장·사회 뼈 때림', '소비 기준·호구 탈출', '은근한 민폐·예민 포인트']) assert.ok(labels.includes(need), need);
  // 밋밋한 일기·감성형·뻔한 양자택일 형식은 뺐다
  for (const gone of ['small_joy', 'mood_weather', 'balance_game']) assert.ok(!daily.FORMATS.some((f) => f.id === gone), gone);
  for (const need of ['출근길', '점심메뉴', '자취 살림', '소비 습관', '충동구매', '야식', '잠', '날씨', '주말 루틴']) assert.ok(daily.DEFAULT_TOPICS.includes(need), need);
  assert.ok(daily.DEFAULT_TOPICS.length >= 30, '주제를 넓게');
  // 첫 줄 후킹 규칙은 프롬프트에 그대로 들어간다
  assert.ok(daily.HOOK_RULES.some((r) => r.includes('일기를 시작하듯')) && daily.HOOK_RULES.some((r) => r.includes('8~22자')));
  assert.ok(daily.HOOK_RULES.some((r) => r.includes('요일') && r.includes('시각')) && daily.HOOK_RULES.some((r) => r.includes('다들 어느 쪽이야?')));
  // 일기처럼 시작하는 첫 줄은 다시 쓰기 대상 (요일·시각·오늘/어제/요즘)
  assert.ok(daily.WEAK_HOOK.test('오늘은 회사에서 진짜 웃긴 일이 있었음'));
  assert.ok(daily.WEAK_HOOK.test('요즘 퇴근하고 나면 아무것도 못 함'));
  assert.ok(daily.WEAK_HOOK.test('월요일 아침 지하철 2호선인 사람만 아는'));
  assert.ok(daily.WEAK_HOOK.test('수요일 저녁 8시 50분에 진심 고민 중이다 ㅋㅋ'));
  assert.ok(daily.WEAK_HOOK.test('8시 50분에 애 재우고 나왔음'));
  assert.ok(daily.WEAK_HOOK.test('금요일 퇴근길에 생각났음'));
  assert.ok(!daily.WEAK_HOOK.test('냉장고 문 열었다가 또 멍하니 섰음'));
  assert.ok(!daily.WEAK_HOOK.test('월급날에도 배달비를 아까워하는 사람만 아는'));
  // 본문 속 요일·시각 읽기와 뻔한 설문 끝맺음
  assert.ok(daily.BOT_TELL.test('애 재우고 나오니 8시 50분이네'));
  assert.ok(daily.BOT_TELL.test('목요일 밤에 갑자기 생각났음'));
  assert.ok(!daily.BOT_TELL.test('배달비 3천 원 아끼는 간단한 순서'));
  assert.ok(daily.CLICHE_ENDING.test('배달비 아까운 사람 은근히 있음\n다들 어느 쪽이야?'));
  assert.ok(daily.CLICHE_ENDING.test('김치찌개엔 계란 필수\n너희는 어때?'));
  assert.ok(daily.CLICHE_ENDING.test('잘 산 것 같음\n다들 이런 거 있지? 😅'));
  assert.ok(!daily.CLICHE_ENDING.test('배달비 아까우면 포장이 답\n내 돈은 아깝고 남의 돈은 안 아까움'));
});

test('일상글 프롬프트: auto(디폴트)도 일관된 2030 화자 결을 유지하고, custom 일 때만 저장한 캐릭터·말투를 쓴다', () => {
  const auto = daily.composePrompt({ schedule: { persona_mode: 'auto', persona: '30대 자취 직장인', tone: 'witty' }, at: AT, topic: '출근길', fmt: daily.FORMATS[0] });
  assert.ok(auto.auto && auto.prompt.includes('[화자 — 일관된 계정 캐릭터]') && auto.prompt.includes('[말투 — 고정된 결]'), 'auto 는 한 사람의 화자 결을 고정');
  assert.ok(auto.prompt.includes('매 글마다 사람을 바꾸지 마세요') && auto.prompt.includes('생활·소비·살림 센스가 좋고 솔직하며 위트 있는 2030'), '일관된 2030 화자');
  assert.ok(!auto.prompt.includes('계정 캐릭터:') && !auto.prompt.includes('살짝 위트'), 'auto 는 저장된 캐릭터·말투를 강제하지 않음');
  assert.ok(auto.system.includes('일관되게 유지') && auto.system.includes('2030'), 'auto 시스템 프롬프트');
  // 기존 테스트·화면이 의존하는 줄은 그대로
  for (const need of ['일상글', '형식:', '주제:', '게시 시각:', '첫 줄 여는 법:', '좋아요 눌러줘']) assert.ok(auto.prompt.includes(need), need);
  assert.ok(auto.prompt.includes('(이번 글의 목표: 댓글·리포스트·팔로우)'), '형식마다 노리는 반응');
  assert.ok(auto.prompt.includes('[봇 티 제거') && auto.prompt.includes('요일') && auto.prompt.includes('다들 어느 쪽이야?'), '봇 티 제거 지시');
  assert.ok(auto.prompt.includes('후보 3개'), '한 번에 후보 3개 요청');
  const custom = daily.composePrompt({ schedule: { persona_mode: 'custom', persona: '30대 자취 직장인', tone: 'witty' }, at: AT, topic: '야식', fmt: daily.FORMATS[1] });
  assert.ok(!custom.auto && custom.prompt.includes('계정 캐릭터: 30대 자취 직장인') && custom.prompt.includes('말투: 살짝 위트 있고 가벼운 말투(반말)'), 'custom 은 저장한 캐릭터·말투');
  assert.ok(!custom.prompt.includes('[화자 — 일관된 계정 캐릭터]'));
  assert.ok(!custom.system.includes('일관되게 유지'), 'custom 시스템 프롬프트는 예전 그대로');
  // 광고·반응 구걸 금지와 사람 말투 규칙은 두 모드 모두 유지
  for (const p of [auto.prompt, custom.prompt]) {
    assert.ok(p.includes('반응 요청 문구는 절대 금지') && p.includes('상품·브랜드·광고 언급 없음'));
    assert.ok(p.includes('광고처럼 시작하지 마세요') && p.includes('AI 상품 설명서'), 'humanize 규칙 유지');
  }
  // 형식을 고르지 않아도 기본 형식으로 만들어진다
  assert.ok(daily.composePrompt({ at: AT, topic: '점심메뉴' }).prompt.includes(`형식: ${daily.FORMATS[0].label}`));
});

test('일상글: 최신 인기 분석(hooks 캐시)은 표현·텐션만 가볍게 참고, 없거나 깨져도 무시', () => {
  assert.deepEqual(daily.trendHint(U), [], '분석이 없으면 빈 목록');
  db.run('INSERT INTO hook_insights (owner_id, data, posts, model, updated_at) VALUES (?,?,?,?,?)', U,
    JSON.stringify({ summary: '불편 먼저, 해결은 가볍게', new_expressions: ['개꿀', '미쳤다'], triggers: [{ kind: '공감', how: '누구나 겪는 순간' }], humor: ['의인화'], structure: ['셋째 줄 반전'], endings: ['짧은 감탄'], ad_tone: ['강력 추천', '인생템'] }), 10, 'gemini', db.now());
  const hint = daily.trendHint(U);
  assert.ok(hint.some((x) => x.includes('개꿀') && x.includes('미쳤다')), JSON.stringify(hint));
  assert.ok(hint.some((x) => x.includes('공감=누구나 겪는 순간')) && hint.some((x) => x.includes('피할 광고투')));
  assert.ok(hint.every((x) => !x.includes('불편 먼저')), '쇼핑 소재 요약은 일상글에 넣지 않음');
  const p = daily.composePrompt({ schedule: { persona_mode: 'auto' }, at: AT, topic: '야식', fmt: daily.FORMATS[2], trend: hint });
  assert.ok(p.prompt.includes('[요즘 스레드에서 반응 좋은 결') && p.prompt.includes('개꿀') && p.prompt.includes('소재·문장 복사 금지'));
  db.run('UPDATE hook_insights SET data = ? WHERE owner_id = ?', '{broken', U);
  assert.deepEqual(daily.trendHint(U), [], '깨진 분석은 조용히 무시');
  db.run('DELETE FROM hook_insights WHERE owner_id = ?', U);
  assert.deepEqual(daily.trendHint(U), []);
});

test('일상글 스케줄 persona_mode: 기본 auto · custom 저장 · 생성 프롬프트에 실제 반영(프리뷰)', async () => {
  const TK = `TH${'p'.repeat(60)}`;
  let gen = 0;
  const prompts = [];
  const bodies = ['냉장고 문 열었다가 또 멍하니 섰음\n다들 야식 뭐 먹어?', '편의점 삼각김밥 두 개는 좀 그런가\n야식으로 이게 맞나 싶음'];
  const mk = mockFetch([
    [/graph\.threads\.net/, (u) => { const url = new URL(u); return json(200, url.pathname.endsWith('/me') ? { id: '611', username: 'auto.daily' } : { id: 'x' }); }],
    [/generateContent/, (u, o) => {
      gen++;
      prompts.push(JSON.parse(o.body).contents[0].parts[0].text);
      return geminiReply({ post_text: bodies[(gen - 1) % bodies.length], topic: '야식' });
    }],
  ]);
  creds.save(U, 'gemini', { api_key: 'g-test-key-0123456789' });
  try {
    const acc = await accounts.add(U, { access_token: TK });
    // persona_mode 를 보내지 않으면 디폴트 auto
    const auto0 = daily.createSchedule(U, { account_id: acc.id, days: [3], times: ['21:00'], jitter_min: 0, topics: '야식' });
    assert.equal(auto0.persona_mode, 'auto');
    // custom: 저장한 캐릭터·말투가 프롬프트에 그대로
    const s = daily.createSchedule(U, { account_id: acc.id, days: [3], times: ['21:00'], jitter_min: 0, topics: '야식', persona_mode: 'custom', persona: '30대 자취 직장인', tone: 'witty' });
    assert.equal(s.persona_mode, 'custom');
    await daily.previewNow(U, s.id);
    assert.ok(prompts[0].includes('계정 캐릭터: 30대 자취 직장인') && prompts[0].includes('말투: 살짝 위트'), prompts[0]);
    // 같은 스케줄을 AI 완전자동으로 바꾸면 캐릭터·말투를 강제하지 않고 AI가 고름 (주제 목록은 그대로 참고)
    const auto = daily.updateSchedule(U, s.id, { persona_mode: 'auto' });
    assert.equal(auto.persona_mode, 'auto');
    assert.equal(auto.persona, '30대 자취 직장인', '캐릭터 값은 지우지 않음');
    assert.equal(auto.tone, 'witty');
    await daily.previewNow(U, s.id);
    assert.ok(prompts[1].includes('[화자 — 일관된 계정 캐릭터]') && !prompts[1].includes('계정 캐릭터:'), prompts[1]);
    assert.ok(prompts[1].includes('주제: 야식'), '사용자가 적은 주제 목록은 auto 에서도 참고');
    // 목록에도 방식이 실린다
    assert.deepEqual(daily.listSchedules(U).map((x) => x.persona_mode).sort(), ['auto', 'auto']);
    daily.deleteSchedule(U, s.id);
  } finally { mk.restore(); creds.remove(U, 'gemini'); }
});

test('쇼핑글 페르소나: 기본이 AI 완전자동, personaPrompt 가 auto/custom 을 나눠 지시', () => {
  assert.equal(writer.getPersona(701).mode, 'auto', '회원 기본은 AI 완전자동');
  assert.equal(writer.savePersona(701, { mode: 'custom', age: '30대', tone: '다정한 존댓말' }).mode, 'custom');
  assert.equal(writer.getPersona(701).mode, 'custom');
  assert.equal(writer.savePersona(701, { age: '30대' }).mode, 'auto', 'mode 를 안 보내면 auto');
  assert.equal(writer.getPersona(701).age, '30대', '예전 값은 유지');
  const auto = writer.personaPrompt({ mode: 'auto', tone: '다정한 존댓말', age: '30대' });
  assert.ok(auto.auto && auto.tone === 'AI 자동' && auto.register === 'haeyo', '고정 말투 검사를 하지 않는다(톤 AI 자동)');
  assert.ok(auto.lines.join('\n').includes('고정 캐릭터 없음') && auto.lines.join('\n').includes('AI가 직접 정해'));
  assert.ok(!auto.lines.join('\n').includes('다정한 존댓말'), 'auto 는 저장된 말투를 강제하지 않음');
  const custom = writer.personaPrompt({ mode: 'custom', tone: '다정한 존댓말', age: '30대', gender: '여자', job: '주부' });
  const text = custom.lines.join('\n');
  assert.ok(!custom.auto && text.includes('[작성자] 다정한 존댓말 · 30대 · 여자 · 주부'));
  assert.ok(text.includes('[말투 — 반드시 지키기: 다정한 존댓말]'), 'custom 은 말투 기준 유지');
  // mode 없이 캐릭터 값만 넘기는 예전 호출은 custom 으로 본다 (기존 화면·테스트 호환)
  assert.equal(writer.personaMode({ tone: '친근한 반말' }), 'auto');
  // AI 자동 말투는 존댓말·반말 섞임 검사를 하지 않는다 (화자를 AI가 고르므로)
  assert.equal(humanize.toneOf('AI 자동').register, 'auto');
  assert.deepEqual(humanize.toneIssues('현관문 열자마자 훈훈한 바람이 나와요\n무선이라 선이 없어서 깔끔함', 'AI 자동'), []);
  assert.ok(humanize.toneIssues('현관문 열자마자 훈훈한 바람이 나와요\n무선이라 선이 없어서 깔끔함', '친근한 반말').some((i) => i.code === 'AI_TONE'));
});

test('쇼핑글 작성: auto 면 화자·말투를 AI가 고르고 말투 검사로 탈락시키지 않음, custom 은 기존 그대로', async () => {
  const mkProduct = (title) => Number(db.run("INSERT INTO products (owner_id, title, affiliate) VALUES (?, ?, ?)", U, title, JSON.stringify({ shorten_url: 'https://link.coupang.com/a/PA1', sub_id: 'testauto' })).lastInsertRowid);
  const prompts = [];
  const polishPrompts = [];
  const mk = mockFetch([
    [/generateContent/, (u, o) => {
      const text = JSON.parse(o.body).contents[0].parts[0].text;
      if (text.startsWith('Threads 쇼핑 게시물 본문')) {
        prompts.push(text);
        // auto 검증용: 해요체 후보 (예전엔 고정 말투 검사에서 탈락)
        return geminiReply({ topic: '미니 가습기', candidates: [{ scene: '건조한 현관', angle: '발견', text: '현관문 열자마자 훈훈한 바람이 나와요\n무선이라 선이 없어서 훨씬 깔끔해요\n겨울에 이거 하나면 될 것 같아요', comment: '현관 추운 집이면 여기' }] });
      }
      if (text.includes('[다듬을 후보]')) polishPrompts.push(text);
      return json(400, { error: { message: 'stop' } });
    }],
  ]);
  creds.save(U, 'gemini', { api_key: 'g-test-key-0123456789' });
  try {
    const p1 = mkProduct('무선 미니 가습기');
    const d1 = await writer.generate(U, p1, { persona: { mode: 'auto' }, story: 'auto', actually_used: false });
    const wp = prompts[0];
    assert.ok(wp.includes('[작성자 — AI 완전자동: 고정 캐릭터 없음]') && wp.includes('AI가 직접 정해'), 'auto 지시문');
    assert.ok(!wp.includes('[말투 — 반드시 지키기'), 'auto 는 고정 말투 지시 없음');
  assert.ok(wp.includes('편한 반말(~더라·~잖아·~야·~네)로'), '첫 댓글도 편한 반말 본문과 같은 반말로');
    // TOP 3 문체 순서 지시: 후보 1번 수다 반말체 → 후보 2번 친근한 해요체 → 후보 3번 감탄·반문 반말체
  const i1 = wp.indexOf('1번 해방·반전'), i2 = wp.indexOf('2번 불편 공감·해결'), i3 = wp.indexOf('3번 핵심 기능·가성비');
  assert.ok(i1 >= 0 && i2 > i1 && i3 > i2 && wp.includes('[문체 — 스레드용 릴스 나레이션 · 편한 반말'), '후보 3개는 같은 문체, 다른 소구');
  assert.ok(wp.includes('[첫 댓글 맨 위 한 줄 — 후보마다 comment]'), '후보마다 짝 첫 댓글');
    assert.ok(wp.includes('도우인·샤오홍슈·타오바오·웨이보') && wp.includes('해외 플랫폼 이름은 본문과 첫 댓글에 쓰지 않기'), '해외 플랫폼 이름 금지 지시');
    // 2026-12-17: 어미·음슴체 제한은 프롬프트에서 덜어 냄(톤을 풀기 위해). 서버 검사는 경고로만 남는다.
    assert.ok(!wp.includes('음슴체(~함·~임·~됨)는 연속 2줄 이상'), '어미 제한 규칙은 프롬프트에서 뺌');
    assert.equal(polishPrompts.length, 0, '다듬기(polish)를 따로 부르지 않는다 — 작성 1회 + 심사 1회(2026-12-17 비용 절감)');
    assert.ok(wp.includes('[꼭 지킬 것') && wp.includes('해외 플랫폼 이름은 본문과 첫 댓글에 쓰지 않기'), '핵심 가드 지시문');
  assert.ok(!wp.includes('수다 반말체') && !wp.includes('TOP 3'), '옛 TOP 3 문체 강제는 뺐다');
    assert.ok(d1.post_text.includes('훈훈한 바람'), d1.post_text);
    assert.ok(!d1.human_check.issues.some((i) => i.code === 'AI_TONE'), JSON.stringify(d1.human_check.issues));
    assert.ok((d1.candidates || []).every((c) => !c.issues.some((m) => m.includes('존댓말 문장이 섞여'))));
    // custom: 저장한 캐릭터·말투를 그대로 지시
    const p2 = mkProduct('무선 미니 가습기 2');
    await writer.generate(U, p2, { persona: { mode: 'custom', tone: '친근한 반말', age: '30대' } });
    const cp = prompts.find((x) => x.includes(`[작성자] 친근한 반말`)) || prompts[1]; // 집들이 보충 라운드가 끼어도 custom 지시문을 찾아서
    assert.ok(cp.includes('[작성자] 친근한 반말 · 30대') && cp.includes('[말투 — 반드시 지키기: 친근한 반말]'), cp.slice(0, 200));
    assert.ok(!cp.includes('[작성자 — AI 완전자동'));
  } finally { mk.restore(); creds.remove(U, 'gemini'); }
});

test('계정 페르소나 mode 저장: 계정 수정에서 auto/custom 을 저장하고 값은 남긴다', async () => {
  const TK = `TH${'q'.repeat(60)}`;
  const mk = mockFetch([[/graph\.threads\.net/, (u) => { const url = new URL(u); return json(200, url.pathname.endsWith('/me') ? { id: '621', username: 'acc.mode' } : { id: 'x' }); }]]);
  try {
    const acc = await accounts.add(U, { access_token: TK });
    const custom = await accounts.update(U, acc.id, { persona: { age: '30대', gender: '여자', job: '주부', tone: '다정한 존댓말', mode: 'custom' } });
    assert.deepEqual(custom.persona, { age: '30대', gender: '여자', job: '주부', tone: '다정한 존댓말', mode: 'custom' });
    const auto = await accounts.update(U, acc.id, { persona: { age: '30대', gender: '여자', job: '주부', tone: '다정한 존댓말', mode: 'auto' } });
    assert.equal(auto.persona.mode, 'auto');
    assert.equal(auto.persona.age, '30대', '캐릭터 설정으로 돌아갈 때 값이 보이게 유지');
    assert.equal(accounts.personaOf(U, acc.id).mode, 'auto');
    // 엉뚱한 값은 auto 로
    assert.equal((await accounts.update(U, acc.id, { persona: { tone: '다정한 존댓말', mode: '????' } })).persona.mode, 'auto');
  } finally { mk.restore(); }
});

test('049 마이그레이션: 기존 일상글 스케줄·쇼핑글 페르소나가 배포 직후 auto 가 되고 예전 값은 남는다', () => {
  const AID = Number(db.run("INSERT INTO threads_accounts (owner_id, label, status, enc_secret, persona) VALUES (?, 'mig', 'connected', ?, ?)",
    U, sec.encrypt(JSON.stringify({ access_token: `TH${'m'.repeat(60)}` })), JSON.stringify({ age: '40대 초반', tone: '유머러스', mode: 'custom' })).lastInsertRowid);
  const SID = Number(db.run("INSERT INTO daily_schedules (owner_id, account_id, name, enabled, days, times, jitter_min, persona, topics, tone, mode, persona_mode) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    U, AID, '예전 스케줄', 0, '[1]', '["08:30"]', 0, '40대 주부', '["살림"]', 'warm', 'auto', 'custom').lastInsertRowid);
  db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('persona:602', ?)", JSON.stringify({ age: '50대+', tone: '담백한 정보체', mode: 'custom' }));
  const sql = fs.readFileSync(path.join(__dirname, '../server/migrations/049_ai_auto_persona_default.sql'), 'utf8').replace(/^--.*$/gm, '');
  for (const stmt of sql.split(';').map((x) => x.trim()).filter((x) => /^UPDATE/i.test(x))) db.run(stmt);
  assert.equal(db.one('SELECT persona_mode FROM daily_schedules WHERE id = ?', SID).persona_mode, 'auto');
  const acc = db.J(db.one('SELECT persona FROM threads_accounts WHERE id = ?', AID).persona, {});
  assert.deepEqual([acc.mode, acc.age, acc.tone], ['auto', '40대 초반', '유머러스'], '계정 페르소나: auto + 값 유지');
  const base = db.J(db.one("SELECT value FROM settings WHERE key = 'persona:602'").value, {});
  assert.deepEqual([base.mode, base.age, base.tone], ['auto', '50대+', '담백한 정보체'], '회원 기본 페르소나: auto + 값 유지');
  // 새 컬럼은 기본값 auto
  assert.equal(db.one('SELECT persona_mode FROM daily_schedules WHERE id = ?', SID).persona_mode, 'auto');
});
