'use strict';
/**
 * 문장 연결·끝맺음 (2026-12-17 사용자 요청: "각 문장의 끝부분 맺음과 다음 문장으로 넘어가는 부분이 어색하고 사람이 작성한것 같은 느낌이 안들어").
 *  - 글 쓰는 지시문(stance·story·TOP3 문체)에 "줄마다 완결 문장을 찍지 말고 앞 줄을 받아 이어 말하기" 지침이 들어간다
 *  - 예시 문장도 앞 줄에서 다음 줄로 호흡이 넘어가게 다듬었다 (뚝뚝 끊기는 독립 문장 4개 나열 금지)
 *  - 첫 댓글 첫 줄 (2026-12-17 2차): 본문과 같은 말투 강제 · "그 ○○ 여기 있어" 안내문 금지 · 후킹·어그로 결
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const hooks = require('../server/services/hooks');
const humanize = require('../server/services/humanize');
const writer = require('../server/services/writer');

/** 줄과 줄을 잇는 신호: 이어 말하는 어미로 끝나거나, 구어체 연결어로 줄을 시작 */
const CONNECT_END = /(는데|건데|더니|길래|니까|다가|면서|거든|으면|아도|어도|아서|어서|여서|자마자|보니까|봤더니)[.!?~…ㅋㅎㅠㅜ\s]*$/;
const CONNECT_START = /^(근데|그래서|막상|알고 보니|심지어|솔직히|보니까|그러다가|거기다|그랬더니)/;
const BLAND_END = /(해|돼|보여|들어와|몰라|모르겠어|것 같아|듯)[요]?[.!?~…ㅋㅎㅠㅜ\s]*$/;
const connected = (e) => {
  const ls = e.split('\n').map((l) => l.trim()).filter(Boolean);
  return ls.some((l) => CONNECT_END.test(l) || CONNECT_START.test(l));
};

test('리듬 지침: 짧고 톡 쏘는 리듬이 먼저, 이음말 때문에 문장을 늘리지 않기, 문어체 접속사·밋밋한 종결 금지', () => {
  const tips = hooks.SENTENCE_FLOW_TIPS.join('\n');
  for (const need of ['~는데', '~더니', '~길래', '근데', '막상 보니까', '알고 보니', '심지어', '솔직히']) assert.ok(tips.includes(need), need);
  assert.ok(tips.includes('문어체 접속사') && tips.includes('"그런데"') && tips.includes('따라서'), '문어체 접속사 금지');
  assert.ok(tips.includes('~해 보여요') && tips.includes('~들어와요') && tips.includes('~몰라요') && tips.includes('~모르겠어요'), '밋밋한 추측·설명형 종결 금지');
  assert.ok(tips.includes('어미를 줄마다 억지로 바꾸지 않기') && tips.includes('같은 어미가 이어져도'), '어미 돌려 막기 금지');
  // 2026-12-17 사용자 피드백: 문장 연결 강박이 길고 늘어진 설명조를 만들어 후킹·어그로를 죽였다 → 리듬이 먼저
  assert.ok(tips.includes('짧게 끊어 톡 쏘게') && tips.includes('설명을 늘어놓지 않기'), '짧고 톡 쏘는 리듬 우선');
  assert.ok(tips.includes('이음말을 넣으려고 문장을 길게 늘리지는 않기'), '이음말 때문에 길게 늘리지 않기');
  assert.ok(!hooks.SENTENCE_FLOW_TIPS.some((x) => x.includes('적극 쓰기')), '긴 연결문장을 유도하던 문구는 걷어 냄');

  // 글 쓰는 지시문(입장·인물 이야기)에 문장 연결 블록이 들어간다
  for (const p of [
    hooks.stancePrompt({ actuallyUsed: true, seed: 0 }).join('\n'),
    hooks.stancePrompt({ actuallyUsed: false, seed: 0 }).join('\n'),
    hooks.storyPrompt({ actuallyUsed: true, seed: 0 }).join('\n'),
    hooks.storyPrompt({ actuallyUsed: false, seed: 0 }).join('\n'),
  ]) {
    assert.ok(p.includes('[리듬 — 짧고 톡 쏘게, 사람이 이어 말하듯]') && p.includes('막상 보니까') && p.includes('어미를 줄마다 억지로 바꾸지 않기'), p.slice(0, 80));
  }

  // 지인 집·집들이 방문 경험담(2026-12-17 사용자 지시): 후보 1번 형식으로 4줄 공식과 예시가 들어간다
  const hv = hooks.HOUSE_VISIT_PROMPT.join('\n');
  for (const need of ['인테리어하는 친구 집들이 갔는데', 'ㅇㅇ네 집에 갔더니', '의외의 풍경', '현타·억울', '질투·궁금증·구매 충동']) assert.ok(hv.includes(need), need);
  assert.ok(hv.includes('공정위 문제 없음') && hv.includes('집들이 왔'), '목격담은 허위 체험담 아님(내 집 손님만 금지)');
  for (const e of hooks.HOUSE_VISIT_EXAMPLES) {
    assert.ok(hooks.isHouseVisit(e), `방문담 판정: ${e}`);
    assert.equal(e.split('\n').length, 4, '4줄');
    assert.ok([...e.replace(/\n/g, '')].length <= 100, `100자 이내: ${e}`);
  }
  // 우연히 같은 12자가 겹쳐 베끼기로 탈락하지 않게, 예시와 지시문 속 공식 문구를 구분한다
  for (const e of hooks.HOUSE_VISIT_EXAMPLES) assert.ok(!e.includes('인테리어하는 친구 집들이 갔'), '지시문 공식 문구를 예시로 쓰지 않음');

  // TOP 3 문체: 괄호 안 어미는 참고일 뿐, 줄마다 하나씩 골라 쓰는 목록이 아님
  assert.ok(hooks.TOP3_PROMPT.includes('줄마다 하나씩 골라 쓰는 목록이 아니에요') && hooks.TOP3_PROMPT.includes('어미를 줄마다 억지로 바꾸지 않기'), hooks.TOP3_PROMPT);
  for (const s of hooks.TOP3_STYLES) assert.ok(s.how.includes('억지로 바꾸지 않기'), s.label);
});

test('예시 문장: 4줄이 따로 노는 독립 문장이 아니라 앞 줄에서 다음 줄로 호흡이 이어진다', () => {
  const pools = [
    ['BODY', hooks.BODY_EXAMPLES],
    ['NOT_USED', hooks.NOT_USED_EXAMPLES],
    ['STORY', hooks.STORY_EXAMPLES],
    ['NOT_USED_STORY', hooks.NOT_USED_STORY_EXAMPLES],
  ];
  for (const [name, pool] of pools) {
    for (const [i, e] of pool.entries()) {
      assert.ok(connected(e), `${name}[${i}] 줄과 줄이 이어짐: ${e}`);
      const ls = e.split('\n').filter(Boolean);
      assert.ok(!ls.slice(1).some((l) => BLAND_END.test(l) && /(보여|들어와|몰라|모르겠어)/.test(l)), `${name}[${i}] 밋밋한 추측·설명형 종결 없음: ${e}`);
    }
  }
});

test('첫 댓글 첫 줄: 본문과 말투가 맞고, "그 ○○ 여기 있어" 안내문은 후보에서 빠진다 (2026-12-17 사용자 지시)', () => {
  // 본문 말투 판정 (사용자가 보낸 스크린샷 그대로)
  const banmal = '운동이 이렇게 게임 같아도 되는 거야?\n음악 나오고 불빛 켜지면 맞춰서 치는 거네\n점수까지 뜨면 지는 날엔 오기 생기겠지\n다들 이미 이러고 놀고 있었던 거 아님?';
  const haeyo = '추우면 운동 가기가 제일 먼저 귀찮아지거든요\n좋아하는 음악 틀고 불빛 따라 치면 해 볼 만해 보여요\n벽에 걸어 두는 모양이라 눈에도 확 들어와요\n이런 게 있는 걸 왜 이제야 봤나 몰라요';
  assert.equal(writer.textRegister(banmal), 'banmal');
  assert.equal(writer.textRegister(haeyo), 'haeyo');

  const codes = (t, body) => writer.screenCommentHook(t, { tone: 'AI 자동', actuallyUsed: false, bodyText: body }).issues.map((i) => i.code);
  // 반말 본문 + 해요체 댓글 → 말투 불일치
  assert.ok(codes('점수 뜨는 그 복싱머신 아래 링크에 있더라고요', banmal).includes('COMMENT_TONE_MISMATCH'));
  // 해요체 본문 + 반말 댓글 → 말투 불일치
  assert.ok(codes('불빛 따라 치는 그 샌드백 여기 있어', haeyo).includes('COMMENT_TONE_MISMATCH'));
  // 물건만 가리키는 밋밋한 안내문 → COMMENT_FLAT (후보 목록에서 빠지고 보완 단계에서 다시 씀)
  for (const t of ['그 복싱머신 여기 있어요', '지인 집 벽에 있던 그거 여기 있어']) {
    assert.ok(codes(t, banmal).includes('COMMENT_FLAT'), t);
  }
  // 본문 장면·감정을 이어받은 후킹·어그로 줄은 통과
  for (const t of ['다들 이거 몰래 사다 놓고 집에서 치고 있었나 봄', '이 가격에 이게 된다고? 진작 알았으면 안 샀지']) {
    const s = writer.screenCommentHook(t, { tone: 'AI 자동', actuallyUsed: false, bodyText: banmal });
    assert.ok(s.ok && !s.issues.some((i) => i.code === 'COMMENT_FLAT'), `${t}: ${JSON.stringify(s.issues)}`);
  }
  const h = writer.screenCommentHook('헬스장 가기 싫은 날 보자마자 찜해 둔 거예요', { tone: 'AI 자동', actuallyUsed: false, bodyText: haeyo });
  assert.ok(h.ok, JSON.stringify(h.issues));

  // 지침: 댓글도 본문 말투 그대로 + "그 ○○ 여기 있어" 금지 + 후킹·어그로 결
  const tips = hooks.COMMENT_HOOK_TIPS.join('\n');
  assert.ok(tips.includes('본문과 같은 말투로만') && tips.includes('반말(수다 반말체·감탄·반문 반말체)이면 첫 댓글도 반말') && tips.includes('해요체(친근한 해요체)면 첫 댓글도 해요체'), tips);
  assert.ok(tips.includes('"그 ○○ 여기 있어(요)"') && tips.includes('안내문 금지'), tips);
  assert.ok(tips.includes('현타·억울·궁금증·도발') && tips.includes('은닉템 도발'), tips);
});

test('첫 댓글 결 예시: 말투별 후킹·어그로 예시는 우리 검사를 통과하고, 본문 인물 예시도 안내문 틀이 아니다', () => {
  const tone = { banmal: '스레드 썰체', haeyo: '다정한 존댓말', plain: '정보체' };
  for (const [reg, list] of Object.entries(hooks.COMMENT_HOOK_EXAMPLES)) {
    for (const t of list) {
      const s = writer.screenCommentHook(t, { tone: tone[reg], actuallyUsed: false });
      assert.ok(s.ok, `${reg}: ${t} → ${JSON.stringify(s.issues)}`);
      assert.ok([...t].length <= 30, t);
    }
  }
  for (const [mode, byRegister] of Object.entries(writer.COMMENT_PAIR_EX)) {
    for (const [reg, t] of Object.entries(byRegister)) {
      const s = writer.screenCommentHook(t, { tone: tone[reg], actuallyUsed: mode === 'used' });
      assert.ok(s.ok, `${mode}/${reg}: ${t} → ${JSON.stringify(s.issues)}`);
      assert.ok(!writer.COMMENT_FLAT.test(t), `${mode}/${reg} 안내문 틀 아님: ${t}`);
    }
  }
});

test('지시문이 권하는 방문담 상투구가 예시와 12자 겹쳐 베끼기(AI_COPY)로 탈락하지 않는다', () => {
  // 2026-12-17: "인테리어하는 친구 집들이 갔는데"를 쓰라고 해 놓고 예시에 같은 문장이 있어 탈락하던 문제 방지
  const refs = [...hooks.HOUSE_VISIT_EXAMPLES, ...hooks.STORY_EXAMPLES, ...hooks.NOT_USED_STORY_EXAMPLES];
  const phrases = ['인테리어하는 친구 집들이 갔는데', 'ㅇㅇ네 집에 갔더니', '요리 잘하는 지인네 놀러 갔다가', '친구 집 갔더니',
    '옆집 사는 사람 집에 갔더니', '운동 좋아하는 지인 집에 갔더니', '벽에 이상한 게 붙어 있더라', '싱크대가 호텔처럼 텅 비어 있더라',
    '물어보니까 이거 하나로 다 해결한대서', '알고 보니 요즘 다 이걸로 갈아타고 있었음', '우리 집은 왜 아직도 이러고 사는지 모르겠네',
    '나만 빼고 다 알고 있었던 거 아님?', '이건 우리 집에도 들여야겠어'];
  for (const ph of phrases) {
    const hit = humanize.detect(ph, { refs }).issues.filter((i) => i.code === 'AI_COPY');
    assert.equal(hit.length, 0, `지시문 상투구가 예시와 겹침: ${ph} → ${JSON.stringify(hit)}`);
  }
});
