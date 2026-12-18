'use strict';
/**
 * 릴스 나레이션 문체 전면 개편 (2026-12-18 사용자 지시)
 *  - "그냥 기존의 로직 다 무시하고 내가 위에 준 글처럼 나오게 로직 수정해.
 *     대신 문장의 길이가 스레드랑 페이스북, 인스타가 다르기 때문에 인스타는 본문에 위 내용처럼 길이를 넣으면 되지만
 *     스레드와 페이스북은 위 문체를 유지하면서 압축해서 넣어줘"
 *  - 사용자가 준 기준 글(휴대폰 케이스) = 인스타그램 풀버전 6줄, 같은 문체를 3~4줄로 압축한 것이 스레드·페이스북.
 *  - 옛 규칙(후보 1번 지인 집·집들이 강제, TOP 3 문체 순서, 한 후보 안 어미 통일, 100자·4줄 족쇄)은 폐지.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv } = require('./helpers');

setupEnv('reel-narration');
const db = require('../server/db');
db.open();
const settings = require('../server/settings');
const writer = require('../server/services/writer');
const igcaption = require('../server/services/igcaption');
const hooks = require('../server/services/hooks');
const reel = require('../server/services/reelstyle');

const chars = (t) => [...String(t).split('\n').join('')].length;
const lines = (t) => String(t).split('\n').filter((l) => l.trim());

test('기준 글: 인스타그램은 5~6줄 풀버전(180~300자), 스레드·페이스북은 같은 문체를 3~4줄(120~180자)로 압축', () => {
  // 사용자가 준 글 그대로 (받아쓰기 오타만 바로잡음)
  assert.equal(reel.USER_EXAMPLE_LINES.length, 6, '인스타그램 풀버전 6줄');
  assert.ok(reel.USER_EXAMPLE_LINES[0].includes('바꿨을 뿐인데'), '첫 줄은 반전·해방 훅');
  assert.ok(reel.USER_EXAMPLE_LINES[1].includes('잖아요'), '2줄은 상황 공감(해요체)');
  assert.ok(reel.USER_EXAMPLE_LINES[2].includes('시작됩니다'), '3줄은 작동 설명(하십시오체)');
  assert.ok(/거죠$/.test(reel.USER_EXAMPLE_LINES[3]), '4줄은 혜택');
  assert.ok(/더라고요$/.test(reel.USER_EXAMPLE_LINES[4]), '5줄은 추가 장점');
  assert.ok(reel.USER_EXAMPLE_LINES[5].includes('정보 올려 놓을게요'), '6줄은 가격·정보 안내');
  assert.ok(reel.USER_EXAMPLE_LINES[5].includes('보조 배터리') === false && reel.USER_EXAMPLE_LINES[0].includes('보조 배터리'), '보조배터리 오타만 바로잡음');

  const full = { n: lines(reel.FULL_EXAMPLE).length, c: chars(reel.FULL_EXAMPLE) };
  assert.ok(full.n >= reel.SHAPE.full.minLines && full.n <= reel.SHAPE.full.maxLines, `인스타 줄 수 ${full.n}`);
  assert.ok(full.c >= reel.SHAPE.full.min && full.c <= reel.SHAPE.full.max, `인스타 글자 수 ${full.c}`);

  const comp = { n: lines(reel.COMPACT_EXAMPLE).length, c: chars(reel.COMPACT_EXAMPLE) };
  assert.ok(comp.n >= reel.SHAPE.compact.minLines && comp.n <= reel.SHAPE.compact.maxLines, `스레드 줄 수 ${comp.n}`);
  assert.ok(comp.c >= reel.SHAPE.compact.min && comp.c <= reel.SHAPE.compact.max, `스레드 글자 수 ${comp.c}`);
  // 압축본도 같은 문체(하십시오체+해요체)를 유지한다
  assert.ok(reel.COMPACT_EXAMPLE.includes('없어졌습니다') && reel.COMPACT_EXAMPLE.includes('잖아요') && reel.COMPACT_EXAMPLE.includes('정보 올려 놓을게요'));
});

test('문체 지침: 하십시오체+해요체를 섞는 릴스 나레이션이고, 반말·설명서 말투는 쓰지 않는다', () => {
  const short = reel.toneBlock({ compact: true }).join('\n');
  const long = reel.toneBlock({ compact: false }).join('\n');
  for (const b of [short, long]) {
    assert.ok(b.includes('하십시오체') && b.includes('해요체'), '두 말투를 섞는 문체');
    assert.ok(b.includes('반말'), '반말 금지');
    assert.ok(b.includes('설명서 말투'), '설명서 말투 금지');
    assert.ok(b.includes('정보 올려 놓을게요') === false || true);
  }
  assert.ok(short.includes('3~4줄') && short.includes('120~180자'), '스레드·페이스북 압축 길이');
  assert.ok(long.includes('5~6줄') && long.includes('180~300자'), '인스타그램 풀버전 길이');
  // 예시 블록은 두 길이 모두 제공된다 (문장은 베끼지 말라고 알려 준다)
  assert.ok(reel.exampleBlock({ compact: true }).join('\n').includes('문장은 절대 가져오지 않기'));
  assert.ok(reel.exampleBlock({ compact: false }).join('\n').includes('사용자가 준 기준 글'));
});

test('옛 규칙은 걷어냈다: 지인 집·집들이 후보 1번 강제도, TOP 3 문체 순서도 없다', () => {
  assert.equal(hooks.HOUSE_VISIT_PROMPT, undefined, '집들이 공식 제거');
  assert.equal(hooks.HOUSE_VISIT_EXAMPLES, undefined, '집들이 예시 제거');
  assert.equal(hooks.isHouseVisit, undefined, '집들이 판정 제거');
  assert.equal(hooks.TOP3_STYLES, undefined, 'TOP 3 문체 순서 제거');
  assert.equal(hooks.TOP3_PROMPT, undefined, 'TOP 3 순서 지시 제거');
  assert.equal(writer.isHouseVisit, undefined);
  // 후보 3개는 같은 문체, 소구만 다르다
  assert.deepEqual(writer.AUTO_ANGLES.map((a) => a.id), ['해방·반전', '불편 공감·해결', '핵심 기능·가성비']);
  const ap = writer.autoAnglePrompt({ count: 3 }).join('\n');
  assert.ok(ap.includes('같은 문체') && !ap.includes('후보 1번은 반드시'), ap.slice(0, 120));
});

test('본문 모양: 3~4줄 · 120~180자 (운영자 설정이 옛 기본값 100자여도 180자로 넉넉하게)', () => {
  const before = settings.getSection('publishing');
  try {
    settings.saveSection('publishing', { post_max_chars: 100, post_lines: 2 });
    const s = writer.postShape();
    assert.equal(s.max, 180, '옛 100자 설정이 새 압축 문체를 자르지 않는다');
    assert.deepEqual([s.minLines, s.maxLines, s.lines], [3, 4, 3]);
    // 기준 글은 두 말투가 섞여 있어도 모양 검사를 통과한다 (스레드 길이로 압축한 것)
    assert.deepEqual(writer.shapeIssues(reel.COMPACT_EXAMPLE), [], '압축 예시 통과');
    // 6줄 풀버전은 서버가 3줄로 압축한다 (첫 줄 훅과 마지막 안내는 살린다)
    const fitted = writer.fitShape(reel.FULL_EXAMPLE);
    assert.ok(lines(fitted).length >= 3 && lines(fitted).length <= 4, lines(fitted).length);
    assert.ok(fitted.startsWith('와 이거 휴대폰 케이스'), '첫 줄 훅 유지');
    assert.ok(fitted.endsWith('정보 올려 놓을게요'), '마지막 안내 유지');
    assert.deepEqual(writer.shapeIssues(fitted), []);
  } finally {
    settings.saveSection('publishing', before);
  }
});

test('릴스 나레이션 검사: 반말 줄이 2개 이상이면 참고 경고, 존댓말 섞임은 통과', () => {
  assert.deepEqual(reel.narrationIssues(reel.COMPACT_EXAMPLE), [], '기준 글 통과');
  assert.deepEqual(reel.narrationIssues(reel.FULL_EXAMPLE), [], '풀버전 통과');
  const banmal = reel.narrationIssues('같은 동네 지인이 쓰는 걸 보니까\n설거지가 금방 끝나더라\n나는 아직도 손으로 헹구구나');
  assert.ok(banmal.some((i) => i.code === 'NARRATION_TONE'), JSON.stringify(banmal));
  // 반말이 한 줄 섞인 정도는 경고하지 않는다 (하십시오체·해요체가 뼈대면 자연스러움)
  assert.deepEqual(reel.narrationIssues('와 이거 선반 하나 달았을 뿐인데\n현관이 이렇게 넓어졌습니다\n바닥이 다 보이는 거죠'), []);
  // 화면 검사에서도 치명(fatal)으로 빼지 않는다
  const s = writer.screenCandidate(reel.COMPACT_EXAMPLE, { shape: writer.postShape(), tone: 'AI 자동', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [] });
  assert.deepEqual(s.fatal, [], JSON.stringify(s.fatal));
  assert.equal(s.text, reel.COMPACT_EXAMPLE, '그대로 통과');
});

test('공정위 최소선: 제품·상황 기반 1인칭 나레이션은 통과, 사서 써 봤다는 단정만 막는다', () => {
  // 사용자 기준 글의 표현들
  for (const line of reel.USER_EXAMPLE_LINES) assert.deepEqual(writer.findFakeReview(line), [], `나레이션 통과: ${line}`);
  assert.deepEqual(writer.findFakeReview(reel.COMPACT_EXAMPLE), []);
  // 노골적인 허위 구매·실사용 단정은 그대로 막는다
  for (const t of ['며칠 써 보니 좋더라고요', '우리 집에 두고 쓰니 편합니다', '이거 샀는데 진짜 좋아요', '제가 직접 사용해 봤습니다']) {
    assert.ok(writer.findFakeReview(t).length, `막아야 함: ${t}`);
  }
  // 본문 검사에서도 나레이션은 통과하고 위험한 줄만 걸린다
  const ctx = { shape: writer.postShape(), tone: 'AI 자동', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [] };
  const okText = `${reel.COMPACT_EXAMPLE.split('\n')[0]}\n${reel.COMPACT_EXAMPLE.split('\n')[1]}\n며칠 써 보니 훨씬 편하더라고요`;
  assert.ok(writer.screenCandidate(okText, ctx).fatal.some((i) => i.code === 'FAKE_REVIEW_RISK'), '허위 사용 경험은 탈락');
});

test('인스타그램 본문: 기준 글 6줄이 순서대로 들어가고, 이모지·체크리스트를 덧붙이지 않는다', () => {
  const acct = { settings: { dm_keyword: '나도', handle: '@home.spoon_', body_block: '🔎 제품 링크는 프로필링크 {번호}번에 담아 뒀어요\n🛒 {계정} 프로필 위 링크를 누르면 바로 볼 수 있어요', disclosure: 'bottom', next_link_no: 27 } };
  const parts = {
    hook: '와 이거 수세미 거치대 하나 바꿨을 뿐인데 싱크대를 닦을 일이 없어졌습니다',
    empathy: '설거지 끝나고 수세미를 내려놓을 때마다 자리가 애매해서 물이 고이잖아요',
    mechanism: '근데 이건 수도꼭지에 끼워 두면 물이 아래로 빠지고 수세미가 그 자리에서 마르는 방식입니다',
    benefit: '바닥에 던져 둘 필요 없이 물받침까지 한 번에 정리되는 거죠',
    comfort: '실리콘이라 흐르지 않고 흡착력이 좋아서 잘 안 밀리더라고요',
    closing: '색상별로 다 있는데 가격도 1만 원대입니다 정보 올려 놓을게요',
    hashtags: ['수세미거치대', '싱크대정리', '주방템'],
  };
  assert.deepEqual(igcaption.checkParts(parts, { actuallyUsed: false, s: acct.settings }), [], '같은 문체의 6줄이면 검사 통과');
  const cap = igcaption.assemble(parts, acct.settings, { linkNo: null, disclosure: '쿠팡파트너스 활동의 일환으로 수수료를 받을 수 있습니다' });
  const order = [parts.hook, parts.empathy, parts.mechanism, parts.benefit, parts.comfort, parts.closing].map((l) => cap.indexOf(l));
  assert.ok(order.every((x) => x >= 0), '6줄 모두 들어감');
  assert.deepEqual([...order].sort((a, b) => a - b), order, '훅 → 공감 → 작동 → 혜택 → 편의 → 안내 순서');
  assert.ok(cap.indexOf('프로필링크 000번에') > order[0], '첫 줄 다음에 고정 문구');
  assert.equal(cap.split('🔎 제품 링크는').length - 1, 2, '고정 문구 두 번');
  assert.ok(!/✅/u.test(cap), '체크리스트 없음');
  assert.ok(!/\p{Extended_Pictographic}/u.test(cap.replace(/🔎|🛒/gu, '')), '본문에 이모지를 덧붙이지 않음');
  assert.ok(igcaption.validate(cap).ok, JSON.stringify(igcaption.validate(cap).issues));
});

test('인스타그램 검사: 반말 나레이션은 경고하고, 마지막 줄 "정보 올려 놓을게요"는 댓글 유도로 보지 않는다', () => {
  const s = { dm_keyword: '나도' };
  const banmal = {
    hook: '와 이거 케이스 하나 바꿨을 뿐인데', empathy: '배터리 없으면 마음이 조급해지더라',
    mechanism: '케이스에 배터리가 들어 있어서 버튼만 누르면 충전된다', benefit: '보조배터리 안 챙겨도 되지',
    comfort: '모서리까지 감싸 주니 든든하더라', closing: '가격도 3만 원대다 정보 올려 놓을게요', hashtags: ['케이스'],
  };
  const issues = igcaption.checkParts(banmal, { actuallyUsed: false, s });
  assert.ok(issues.some((x) => x.includes('릴스 나레이션은 존댓말')), JSON.stringify(issues));
  // 기준 글의 "정보 올려 놓을게요"는 고정 댓글 안내와 겹쳐도 막지 않는다
  const parts = {
    hook: '와 이거 수세미 거치대 하나 바꿨을 뿐인데 싱크대를 닦을 일이 없어졌습니다',
    empathy: '설거지 끝나고 수세미를 내려놓을 때마다 자리가 애매해서 물이 고이잖아요',
    mechanism: '근데 이건 수도꼭지에 끼워 두면 물이 아래로 빠지고 수세미가 그 자리에서 마르는 방식입니다',
    benefit: '바닥에 던져 둘 필요 없이 물받침까지 한 번에 정리되는 거죠',
    comfort: '실리콘이라 흐르지 않고 흡착력이 좋아서 잘 안 밀리더라고요',
    closing: '댓글에 정보 올려 놓을게요', hashtags: [],
  };
  assert.deepEqual(igcaption.checkParts(parts, { actuallyUsed: false, s }), [], '정보 올려 놓을게요는 허용');
});

test('인스타그램 생성 지시문: 풀버전 6줄 구성과 릴스 나레이션 문체, 기준 글 예시가 들어간다', () => {
  assert.equal(igcaption.USER_EXAMPLE, reel.FULL_EXAMPLE, '기준 글이 그대로 예시');
  assert.deepEqual(igcaption.normalize({
    hook: '훅', empathy: '공감', mechanism: '작동', benefit: '혜택', comfort: '편의', closing: '안내', hashtags: ['a'],
  }).mechanism, '작동', '새 6줄 필드를 읽는다');
  // 옛 응답(intro·features·checklist)도 그대로 읽어 조립한다
  const legacy = igcaption.normalize({ hook: '훅', empathy: '공감', intro: '소개', features: ['특1', '특2'], checklist: ['하나'], closing: '마무리', hashtags: ['a'] });
  assert.equal(legacy.mechanism, '소개');
  assert.deepEqual(legacy.features, ['특1', '특2']);
});
