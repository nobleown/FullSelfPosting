'use strict';
/**
 * 릴스 나레이션 문체 (2026-12-18 3차 사용자 지시)
 *  - "인스타그램은 한줄 25자 전후로 줄바꿈하고는 상관없어. 그대로 이전처럼 유지하면 돼.
 *     스레드랑 페이스북만 25자 전후로 줄바꿈이야."
 *  - 스레드·페이스북(같은 본문): 편한 반말 릴스 나레이션, 4줄 정도, 한 줄 25자 전후(80~120자), "정보 올려 놓을게요" 없음.
 *  - 인스타그램: 기존 구어체 존댓말(하십시오체+해요체) 릴스 나레이션 풀버전 5~6줄(180~300자), 마지막 줄에 "정보 올려 놓을게요".
 *    한 줄 25자 규칙·줄 길이 경고는 스레드·페이스북에만 적용한다.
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

test('기준 글: 스레드·페이스북은 편한 반말 4줄(25자 전후), 인스타그램은 존댓말 6줄 풀버전(180~300자)', () => {
  const th = { n: lines(reel.THREADS_EXAMPLE).length, c: chars(reel.THREADS_EXAMPLE) };
  assert.equal(th.n, 4, '스레드 4줄');
  assert.ok(th.c >= 80 && th.c <= 120, `스레드 글자 수 ${th.c}`);
  assert.ok(lines(reel.THREADS_EXAMPLE).every((l) => [...l].length >= 18 && [...l].length <= 32), '한 줄 25자 전후');
  for (const l of reel.THREADS_EXAMPLE_LINES) assert.ok(!/(습니다|입니다|됩니다|해요|잖아요|더라고요|거든요|정보 올려 놓을게요)[\s.,!?~]*$/.test(l), `존댓말 끝맺음 없음: ${l}`);
  assert.ok(/(어|거든|야|지|네|구나|더라|잖아|인데)[\s.,!?~]*$/.test(lines(reel.THREADS_EXAMPLE).at(-1)), '마지막 줄은 반말');
  assert.ok(!/습니다|해요|잖아요|더라고요|정보 올려 놓을게요/.test(reel.THREADS_EXAMPLE), '존댓말·정보 안내 없음');
  assert.deepEqual(reel.narrationIssues(reel.THREADS_EXAMPLE, { platform: 'threads' }), []);
  assert.deepEqual(reel.ctaIssues(reel.THREADS_EXAMPLE, { platform: 'threads' }), []);

  const ig = { n: lines(reel.INSTAGRAM_EXAMPLE).length, c: chars(reel.INSTAGRAM_EXAMPLE) };
  assert.equal(ig.n, 6, '인스타그램 풀버전 6줄');
  assert.ok(ig.c >= 180 && ig.c <= 300, `인스타그램 글자 수 ${ig.c}`);
  assert.ok(lines(reel.INSTAGRAM_EXAMPLE).every((l) => [...l].length > 32), '인스타그램은 한 줄이 길어도 된다(25자 규칙 없음)');
  assert.ok(reel.INSTAGRAM_EXAMPLE.includes('잖아요') && reel.INSTAGRAM_EXAMPLE.includes('됩니다'), '구어체 존댓말(하십시오체+해요체)');
  assert.ok(/정보 올려 놓을게요$/.test(lines(reel.INSTAGRAM_EXAMPLE).at(-1)), '마지막 줄에 정보 올려 놓을게요');
  assert.deepEqual(reel.narrationIssues(reel.INSTAGRAM_EXAMPLE, { platform: 'instagram' }), []);
  assert.deepEqual(reel.ctaIssues(reel.INSTAGRAM_EXAMPLE, { platform: 'instagram' }), []);
  assert.deepEqual(reel.lineLengthIssues(reel.INSTAGRAM_EXAMPLE, { platform: 'instagram' }), [], '인스타그램은 줄 길이 경고 없음');

  assert.equal(reel.SHAPE.full, reel.SHAPE.instagram);
  assert.equal(reel.SHAPE.instagram.minLines, 5);
  assert.equal(reel.SHAPE.instagram.maxLines, 6);
  assert.equal(reel.SHAPE.instagram.min, 180);
  assert.equal(reel.SHAPE.instagram.max, 300);
  assert.equal(reel.SHAPE.threads.minLines, 3);
  assert.equal(reel.SHAPE.threads.maxLines, 5);
  assert.equal(reel.SHAPE.threads.max, 120);
});

test('문체 지침: 스레드·페이스북만 반말 4줄·25자, 인스타그램은 존댓말 5~6줄 풀버전', () => {
  const th = reel.toneBlock({ platform: 'threads' }).join('\n');
  const ig = reel.toneBlock({ platform: 'instagram' }).join('\n');
  assert.ok(th.includes('편한 반말') && th.includes('4줄') && th.includes('25자 전후') && th.includes('80~120자'));
  assert.ok(th.includes('"정보 올려 놓을게요" 같은 안내 문구는 쓰지 않아요'));
  assert.ok(th.includes('하십시오체') && th.includes('한 줄도 쓰지 않아요'), '스레드에서 존댓말 금지');
  assert.ok(ig.includes('구어체 존댓말') && ig.includes('하십시오체') && ig.includes('해요체'));
  assert.ok(ig.includes('5~6줄') && ig.includes('180~300자') && ig.includes('정보 올려 놓을게요') === false, '인스타그램은 풀버전 길이 안내');
  assert.ok(!ig.includes('25자') && !ig.includes('4줄'), '인스타그램에는 25자 줄바꿈·4줄 규칙이 없다');
  assert.ok(reel.THREADS_PLAN.join('\n').includes('4줄') && reel.THREADS_PLAN.join('\n').includes('25자 전후'));
  assert.ok(reel.INSTAGRAM_PLAN.join('\n').includes('5~6줄') && reel.INSTAGRAM_PLAN.join('\n').includes('정보 올려 놓을게요'));
  assert.ok(reel.INSTAGRAM_PLAN.join('\n').includes('benefit') === false);
  assert.ok(reel.exampleBlock({ platform: 'threads' }).join('\n').includes('문장은 절대 가져오지 않기'));
  assert.ok(reel.exampleBlock({ platform: 'threads' }).join('\n').includes('스레드·페이스북 예'));
  assert.ok(reel.exampleBlock({ platform: 'instagram' }).join('\n').includes('릴스 나레이션 예'));
  assert.ok(reel.exampleBlock({ platform: 'instagram' }).join('\n').includes('와 이거 휴대폰 케이스 하나 바꿨을 뿐인데 보조 배터리를'), '인스타그램 기준 글 예시');
  // 예전 이름 호환
  assert.equal(reel.toneBlock({ compact: false }).join('\n'), ig);
  assert.equal(reel.toneBlock({ compact: true }).join('\n'), th);
});

test('옛 규칙은 걷어냈다: 지인 집·집들이 후보 1번 강제도, TOP 3 문체 순서도 없다', () => {
  assert.equal(hooks.HOUSE_VISIT_PROMPT, undefined, '집들이 공식 제거');
  assert.equal(hooks.HOUSE_VISIT_EXAMPLES, undefined, '집들이 예시 제거');
  assert.equal(hooks.isHouseVisit, undefined, '집들이 판정 제거');
  assert.equal(hooks.TOP3_STYLES, undefined, 'TOP 3 문체 순서 제거');
  assert.equal(hooks.TOP3_PROMPT, undefined, 'TOP 3 순서 지시 제거');
  assert.equal(writer.isHouseVisit, undefined);
  assert.deepEqual(writer.AUTO_ANGLES.map((a) => a.id), ['해방·반전', '불편 공감·해결', '핵심 기능·가성비']);
  const ap = writer.autoAnglePrompt({ count: 3 }).join('\n');
  assert.ok(ap.includes('편한 반말') && ap.includes('스레드·페이스북 공통') && !ap.includes('후보 1번은 반드시'), ap.slice(0, 160));
});

test('본문 모양: 스레드·페이스북은 편한 반말 3~5줄(기본 4줄) · 120자 상한 — 옛 설정값이 있어도 새 기준', () => {
  const before = settings.getSection('publishing');
  try {
    settings.saveSection('publishing', { post_max_chars: 100, post_lines: 2 });
    const s = writer.postShape();
    assert.equal(s.max, 120, '옛 100자 설정이 새 문체를 자르지 않는다');
    assert.equal(s.maxLines, 5);
    assert.equal(s.minLines, 3);
    assert.deepEqual(writer.shapeIssues(reel.THREADS_EXAMPLE), [], '기준 글 통과');
    // 6줄·긴 글은 서버가 최대 5줄·120자로 다듬는다 (첫 줄 훅 유지)
    const long = '와 이거 현관 선반 하나 붙였을 뿐인데 바닥에 신발이 다 사라졌어\n신발이 늘 널브러져 있어서 들어올 때마다 발 디딜 곳이 없었거든\n이건 벽에 붙이는 선반이라 신발을 위로 올려 둘 수 있어\n높이도 원하는 대로 맞춰서 붙일 수 있더라\n문 닫을 때 안 부딪히는지 재 보면 좋아\n가격도 2만 원대라 부담 없어';
    const fitted = writer.fitShape(long);
    assert.ok(lines(fitted).length >= 3 && lines(fitted).length <= 5, lines(fitted).length);
    assert.ok(chars(fitted) <= 120, chars(fitted));
    assert.ok(fitted.startsWith('와 이거 현관 선반'), '첫 줄 훅 유지');
    assert.deepEqual(writer.shapeIssues(fitted), []);
  } finally {
    settings.saveSection('publishing', before);
  }
});

test('문체 검사: 스레드는 존댓말이 남으면 경고, 인스타그램은 반말이 섞이면 경고. 줄 길이 경고는 스레드·페이스북만', () => {
  assert.deepEqual(reel.narrationIssues(reel.THREADS_EXAMPLE, { platform: 'threads' }), []);
  assert.deepEqual(reel.narrationIssues(reel.INSTAGRAM_EXAMPLE, { platform: 'instagram' }), []);
  // 스레드에 존댓말이 남으면 경고
  const mixed = reel.narrationIssues('와 이거 선반 하나 달았을 뿐인데\n현관이 이렇게 넓어졌습니다\n바닥이 다 보이는 거죠', { platform: 'threads' });
  assert.ok(mixed.some((i) => i.code === 'NARRATION_TONE'), JSON.stringify(mixed));
  // 인스타그램(존댓말)에 반말이 2줄 이상이면 경고
  const ban = reel.narrationIssues('케이스 하나 바꿨을 뿐인데\n배터리 걱정이 사라졌어\n케이스 뒤 버튼만 누르면 충전되거든\n가격도 3만 원대야', { platform: 'instagram' });
  assert.ok(ban.some((i) => i.code === 'NARRATION_TONE'), JSON.stringify(ban));
  // 1줄 섞인 정도는 자연스러워 경고하지 않는다 (인스타그램)
  assert.deepEqual(reel.narrationIssues('와 이거 선반 하나 달았을 뿐인데\n현관이 이렇게 넓어졌습니다\n바닥이 다 보이는 거죠', { platform: 'instagram' }), []);
  // 스레드·페이스북 공통 본문에는 "정보 올려 놓을게요" — 탈락
  const cta = reel.ctaIssues('와 이거 케이스 하나 바꿨을 뿐인데\n가격도 3만 원대야 정보 올려 놓을게요', { platform: 'threads' });
  assert.ok(cta.some((i) => i.code === 'NARRATION_CTA'), JSON.stringify(cta));
  // 인스타그램은 있어야 하고 없으면 알림
  assert.deepEqual(reel.ctaIssues(reel.INSTAGRAM_EXAMPLE, { platform: 'instagram' }), []);
  assert.ok(reel.ctaIssues(reel.INSTAGRAM_EXAMPLE.replace(' 정보 올려 놓을게요', ''), { platform: 'instagram' }).some((i) => i.code === 'NARRATION_CTA_MISSING'));
  // 한 줄 25자 규칙: 스레드·페이스북만 경고, 인스타그램은 경고 없음
  const longLine = '와 이거 현관 선반 하나 붙였을 뿐인데 바닥에 신발이 다 사라졌어\n신발이 늘 널브러져 있어서 들어올 때마다 발 디딜 곳이 없었거든\n이건 벽에 붙이는 선반이라 신발을 위로 올려 둘 수 있어\n가격도 2만 원대라 부담 없어';
  assert.ok(reel.lineLengthIssues(longLine, { platform: 'threads' }).some((i) => i.code === 'NARRATION_LINE_LEN'), '스레드 한 줄 길이 경고');
  assert.deepEqual(reel.lineLengthIssues(reel.INSTAGRAM_EXAMPLE, { platform: 'instagram' }), [], '인스타그램 줄 길이 경고 없음');
});

test('후보 검사: 100자 안팎 스레드 반말 본문은 경고 없이 통과, "정보 올려 놓을게요"가 들어가면 탈락', () => {
  const ctx = { shape: writer.postShape(), tone: 'AI 자동', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [] };
  const s = writer.screenCandidate(reel.THREADS_EXAMPLE, ctx);
  assert.deepEqual(s.fatal, [], JSON.stringify(s.fatal));
  assert.deepEqual(s.issues.map((i) => i.code), [], '기준 글은 경고도 없다');
  assert.equal(s.text, reel.THREADS_EXAMPLE, '그대로 통과');
  assert.ok(!s.issues.some((i) => i.code === 'NARRATION_SHORT'), '100자 안팎에 NARRATION_SHORT 경고 없음');

  const withCta = `${reel.THREADS_EXAMPLE}\n정보 올려 놓을게요`;
  const sc = writer.screenCandidate(withCta, ctx);
  assert.ok(sc.fatal.some((i) => i.code === 'NARRATION_CTA'), '스레드·페이스북 본문의 정보 안내는 탈락');

  const polite = '와 이거 선반 하나 달았을 뿐인데\n현관이 이렇게 넓어졌습니다\n바닥이 다 보이는 거죠\n가격도 2만 원대입니다';
  const sp = writer.screenCandidate(polite, ctx);
  assert.ok(sp.issues.some((i) => i.code === 'NARRATION_TONE'), '스레드에 존댓말이 남으면 경고');
  assert.ok(!sp.fatal.some((i) => i.code === 'NARRATION_TONE'), '경고로 남기고 바로 빼지는 않는다');

  const longLine = '와 이거 현관 선반 하나 붙였을 뿐인데 바닥에 신발이 다 사라졌어\n신발이 늘 널브러져 있어서 들어올 때마다 발 디딜 곳이 없었거든\n이건 벽에 붙이는 선반이라 신발을 위로 올려 둘 수 있어\n가격도 2만 원대라 부담 없어';
  const sl = writer.screenCandidate(longLine, ctx);
  assert.ok(sl.issues.some((i) => i.code === 'LINE_LONG'), '한 줄이 32자를 넘으면 25자 전후로 끊으라고 경고');
});

test('공정위 최소선: 제품·상황 기반 1인칭 나레이션은 통과, 사서 써 봤다는 단정만 막는다', () => {
  for (const line of reel.THREADS_EXAMPLE_LINES) assert.deepEqual(writer.findFakeReview(line), [], `나레이션 통과: ${line}`);
  for (const line of reel.INSTAGRAM_EXAMPLE_LINES) assert.deepEqual(writer.findFakeReview(line), [], `나레이션 통과: ${line}`);
  for (const t of ['며칠 써 보니 좋더라고요', '우리 집에 두고 쓰니 편합니다', '이거 샀는데 진짜 좋아요', '제가 직접 사용해 봤습니다']) {
    assert.ok(writer.findFakeReview(t).length, `막아야 함: ${t}`);
  }
  const ctx = { shape: writer.postShape(), tone: 'AI 자동', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [] };
  const okText = `${reel.THREADS_EXAMPLE.split('\n')[0]}\n${reel.THREADS_EXAMPLE.split('\n')[1]}\n며칠 써 보니 훨씬 편하더라고요`;
  assert.ok(writer.screenCandidate(okText, ctx).fatal.some((i) => i.code === 'FAKE_REVIEW_RISK'), '허위 사용 경험은 탈락');
});

test('인스타그램 본문: 존댓말 6줄 풀버전이 순서대로 들어가고, 이모지·체크리스트를 덧붙이지 않는다', () => {
  const acct = { settings: { dm_keyword: '나도', handle: '@home.spoon_', body_block: '🔎 제품 링크는 프로필링크 {번호}번에 담아 뒀어요\n🛒 {계정} 프로필 위 링크를 누르면 바로 볼 수 있어요', disclosure: 'bottom', next_link_no: 27 } };
  const parts = {
    hook: '와 이거 식기세척기 하나 들였을 뿐인데 설거지 걱정이 사라졌습니다',
    empathy: '매일 쌓이는 설거지를 손으로 하려면 저녁 시간이 너무 아깝잖아요',
    mechanism: '그릇을 넣고 버튼만 누르면 세척부터 건조까지 알아서 끝납니다',
    benefit: '호스나 설치 공구 없이 조리대 위에 올려 두고 바로 쓸 수 있는 거죠',
    comfort: '그릇이 한 번에 넉넉히 들어가니 설거지 양이 확 줄더라고요',
    closing: '자리도 덜 차지하고 3만 원대입니다 정보 올려 놓을게요',
    hashtags: ['식기세척기', '설거지', '주방템'],
  };
  assert.deepEqual(igcaption.checkParts(parts, { actuallyUsed: false, s: acct.settings }), [], '존댓말 6줄이면 검사 통과 (긴 줄도 경고 없음)');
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

test('인스타그램 검사: 반말 나레이션·4줄 구조를 잡고, 한 줄 길이(25자)는 문제 삼지 않는다', () => {
  const s = { dm_keyword: '나도' };
  const banmal = {
    hook: '식기세척기 하나 들였을 뿐인데 설거지 걱정이 사라졌어', empathy: '설거지는 매일 쌓이는데 늘 부담이잖아',
    mechanism: '그릇을 넣고 버튼만 누르면 알아서 씻고 건조까지 되거든', closing: '자리도 덜 차지하고 3만 원대야 정보 올려 놓을게요', hashtags: ['식기세척기'],
  };
  const issues = igcaption.checkParts(banmal, { actuallyUsed: false, s });
  assert.ok(issues.some((x) => x.includes('구어체 존댓말')), JSON.stringify(issues));
  // 4파트(4줄)로 압축하면 5~6줄 풀버전으로 풀어 쓰라고 알림 (PR #23의 4줄 제한 제거 확인)
  const four = {
    hook: '식기세척기 하나 들였을 뿐인데 설거지 걱정이 사라졌습니다',
    empathy: '설거지는 매일 쌓이는데 식기세척기는 없어서 늘 부담이잖아요',
    mechanism: '그릇을 넣고 버튼만 누르면 알아서 씻고 건조까지 됩니다',
    closing: '자리도 덜 차지하고 3만 원대입니다 정보 올려 놓을게요', hashtags: [],
  };
  const fourIssues = igcaption.checkParts(four, { actuallyUsed: false, s });
  assert.ok(fourIssues.some((x) => x.includes('5~6줄')), JSON.stringify(fourIssues));
  assert.ok(!fourIssues.some((x) => /한 줄이 .*자로 길어요/.test(x)), '인스타그램은 줄 길이 경고 없음');
  // 6줄이면 긴 줄이어도 통과
  const full = {
    hook: '와 이거 식기세척기 하나 들였을 뿐인데 설거지 걱정이 사라졌습니다',
    empathy: '매일 쌓이는 설거지를 손으로 하려면 저녁 시간이 너무 아깝잖아요',
    mechanism: '그릇을 넣고 버튼만 누르면 세척부터 건조까지 알아서 끝납니다',
    benefit: '호스나 설치 공구 없이 조리대 위에 올려 두고 바로 쓸 수 있는 거죠',
    comfort: '그릇이 한 번에 넉넉히 들어가니 설거지 양이 확 줄더라고요',
    closing: '자리도 덜 차지하고 3만 원대입니다 정보 올려 놓을게요', hashtags: [],
  };
  assert.deepEqual(igcaption.checkParts(full, { actuallyUsed: false, s }), []);
});

test('인스타그램 생성 지시문: 존댓말 6줄(5~6줄) 구성과 기준 글 예시가 들어간다', () => {
  assert.equal(igcaption.USER_EXAMPLE, reel.INSTAGRAM_EXAMPLE, '인스타그램 기준 글이 그대로 예시');
  assert.equal(igcaption.USER_EXAMPLE, reel.FULL_EXAMPLE);
  const n = igcaption.normalize({
    hook: '훅', empathy: '공감', mechanism: '작동', benefit: '혜택', comfort: '편의', closing: '안내', hashtags: ['a'],
  });
  assert.deepEqual([n.mechanism, n.benefit, n.comfort, n.closing], ['작동', '혜택', '편의', '안내'], '6줄 필드를 읽는다');
  // 옛 응답(intro·benefit·comfort·features·checklist)도 그대로 읽어 조립한다
  const legacy = igcaption.normalize({ hook: '훅', empathy: '공감', intro: '소개', features: ['특1', '특2'], checklist: ['하나'], closing: '마무리', hashtags: ['a'] });
  assert.equal(legacy.mechanism, '소개');
  assert.deepEqual(legacy.features, ['특1', '특2']);
});
