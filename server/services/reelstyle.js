'use strict';
/**
 * 릴스 나레이션 문체 단일 기준 (2026-12-18 3차 사용자 지시)
 *  - "인스타그램은 한줄 25자 전후로 줄바꿈하고는 상관없어. 그대로 이전처럼 유지하면 돼.
 *     스레드랑 페이스북만 25자 전후로 줄바꿈이야."
 *
 * 플랫폼별 기준
 *  - 스레드·페이스북(같은 본문): 지금까지의 릴스 나레이션 기조(영상 보며 설명하듯, 첫 줄 반전·해방 훅 → 상황 공감 →
 *            핵심 작동 → 가격대·구성 마무리)를 편한 반말(~더라·~거든·~잖아·~야·~네·~지)로.
 *            4줄 정도(3~5줄 허용), 한 줄 25자 전후(80~120자). "정보 올려 놓을게요" 없음.
 *  - 인스타그램: 기존 구어체 존댓말(하십시오체 + 해요체) 릴스 나레이션 풀버전 그대로.
 *            5~6줄(180~300자), 마지막 줄에 "정보 올려 놓을게요". 한 줄 25자 줄바꿈 규칙과 줄 길이 경고는 적용하지 않는다.
 *  - 이 파일이 문체의 단일 기준이다 — writer.js(스레드·페이스북)와 igcaption.js(인스타그램)가 같이 쓴다.
 */

/** 스레드 기준 예시 (편한 반말 4줄, 줄당 25자 전후) */
const THREADS_EXAMPLE_LINES = [
  '와 이거 휴대폰 케이스 하나 바꿨을 뿐인데',
  '여행 갈 때 보조 배터리 챙길 필요가 없어졌어',
  '케이스 뒤 버튼만 누르면 그 자리에서 충전되거든',
  '실리콘으로 감싸 주고 기종별로 다 있는데 3만 원대야',
];
const THREADS_EXAMPLE = THREADS_EXAMPLE_LINES.join('\n');

/** 인스타그램 기준 예시 (사용자가 준 기준 글 · 구어체 존댓말 풀버전 6줄). 받아쓰기 오타만 바로잡았다(모조→보조, 비종별→기종별). */
const INSTAGRAM_EXAMPLE_LINES = [
  '와 이거 휴대폰 케이스 하나 바꿨을 뿐인데 보조 배터리를 따로 챙길 필요가 없어졌습니다',
  '여행 가거나 장시간 외출할 때 배터리가 조금밖에 없으면 마음이 너무 조급해지잖아요',
  '근데 이건 케이스 자체에 배터리가 내장돼 있어서 뒤에 있는 버튼만 통 누르면 그 자리에서 충전이 시작됩니다',
  '주렁주렁 보조 배터리 달고 다닐 필요 없이 충전하면서 사진도 찍고 영상도 볼 수 있는 거죠',
  '실리콘이 모서리까지 보호해 주고 필요할 때만 충전하면 되니 너무 편하더라고요',
  '기종별로 싹 다 찾아왔는데 가격도 3만 원대입니다 정보 올려 놓을게요',
];
const INSTAGRAM_EXAMPLE = INSTAGRAM_EXAMPLE_LINES.join('\n');

// 예전 이름 (다른 코드·테스트 호환): 풀버전 = 인스타그램, 압축 = 스레드
const USER_EXAMPLE_LINES = INSTAGRAM_EXAMPLE_LINES;
const FULL_EXAMPLE = INSTAGRAM_EXAMPLE;
const COMPACT_EXAMPLE_LINES = THREADS_EXAMPLE_LINES;
const COMPACT_EXAMPLE = THREADS_EXAMPLE;

/** 길이 기준 (공백 포함 글자 수, 줄바꿈 제외) */
const SHAPE = {
  threads: { minLines: 3, maxLines: 5, lines: 4, min: 80, max: 120, lineMin: 18, lineMax: 32, lineTarget: 25 },
  // 인스타그램은 풀버전 5~6줄 · 180~300자. 한 줄 25자 줄바꿈은 스레드·페이스북에만 적용한다.
  instagram: { minLines: 5, maxLines: 6, lines: 6, min: 180, max: 300 },
};
// 예전 이름: compact = 스레드, full = 인스타그램
SHAPE.compact = SHAPE.threads;
SHAPE.full = SHAPE.instagram;

const normPlatform = (platform, compact) => (platform || (compact === false ? 'instagram' : 'threads'));

/**
 * 문체 지침. 스레드·페이스북은 편한 반말, 인스타그램은 구어체 존댓말 풀버전.
 */
function toneBlock({ platform, compact } = {}) {
  const p = normPlatform(platform, compact);
  if (p === 'threads') {
    const s = SHAPE.threads;
    return [
      '[문체 — 스레드용 릴스 나레이션 · 편한 반말. 이번 글은 이 문체 하나로 끝까지]',
      '- 영상(릴스)을 보면서 옆에서 제품을 설명해 주듯, 친구에게 편하게 말하듯 반말로 써요.',
      '- 지금까지의 릴스 나레이션 기조는 그대로예요: 첫 줄 작은 변화→반전 훅, 상황 공감, 핵심 작동, 가격대·구성 마무리.',
      '- 말투만 편한 반말(~더라·~거든·~잖아·~야·~네·~지·~구나)로 끝내요. 하십시오체(~습니다·~됩니다·~입니다)·해요체(~잖아요·~더라고요)·음슴체(~함·~임·~됨)는 한 줄도 쓰지 않아요. 딱딱한 문어체도 금지.',
      '- "정보 올려 놓을게요" 같은 안내 문구는 쓰지 않아요. 마지막 줄은 가격대·구성·실속이나 가벼운 여운으로 끝내요.',
      `- 스레드는 4줄 정도예요: ${s.minLines}~${s.maxLines}줄(기본 ${s.lines}줄), 한 줄은 공백 포함 ${s.lineTarget}자 전후로 줄바꿈하고 전체 ${s.min}~${s.max}자 안에 담아요.`,
      '- 제품은 "이거·이건"으로 가리키고, 화자는 겪은 일이 아니라 눈으로 본 사람이에요. 사서 며칠 써 봤다·우리 집에 두고 쓴다는 말은 쓰지 않아요(공정위).',
      '- 첫 줄은 "와 이거 ○○ 하나 바꿨을 뿐인데 ~"처럼 작은 변화 → 반전으로 시작해요. 감탄·반문으로 놀라게 하고, 인사·배경 설명·제품 이름 나열로 시작하지 않아요.',
      '- 설명서 말투("~사용할 수 있어요"·"~만들어 주는 제품이에요")는 쓰지 않아요.',
    ];
  }
  const s = SHAPE.instagram;
  return [
    '[문체 — 릴스 나레이션 구어체 존댓말. 이번 글은 이 문체 하나로 끝까지]',
    '- 영상(릴스)을 보면서 옆에서 제품을 설명해 주듯 말해요. 글을 읽는 사람이 아니라 영상을 보는 사람에게 말을 거는 톤.',
    '- 뼈대는 하십시오체(~없어졌습니다·~됩니다·~입니다)로 담백하게, 사이사이 해요체(~잖아요·~거죠·~더라고요·~거든요)를 자연스럽게 섞어요. 두 말투를 한 글 안에서 섞는 게 이 문체예요.',
    '- 반말(~더라·~거든·~잖아·~야·~네)로 끝내지 않아요. 설명서 말투("~사용할 수 있어요"·"~만들어 주는 제품이에요")도 쓰지 않아요.',
    '- 제품은 "이거·이건"으로 가리키고, 화자는 겪은 일이 아니라 눈으로 본 사람이에요. 사서 며칠 써 봤다·우리 집에 두고 쓴다는 말은 쓰지 않아요(공정위).',
    '- 첫 줄은 "와 이거 ○○ 하나 바꿨을 뿐인데 ~"처럼 작은 변화 → 반전으로 시작해요. 감탄·반문으로 놀라게 하고, 인사·배경 설명·제품 이름 나열로 시작하지 않아요.',
    `- 인스타그램은 풀버전이에요: ${s.minLines}~${s.maxLines}줄, 공백 포함 ${s.min}~${s.max}자. 줄마다 한 호흡, 문단 사이 빈 줄 없이 줄줄이 이어 써요.`,
  ];
}

/** 후보 3개의 소구(각도). 셋 다 같은 편한 반말 릴스 나레이션으로, 소구만 다르다(스레드·페이스북 공통 본문). */
const ANGLES = [
  { id: '해방·반전', how: '"와 이거 ○○ 하나 바꿨을 뿐인데 ~할 필요가 없어졌어"처럼 작은 변화 하나로 어떤 귀찮음이 사라졌는지 반전으로 먼저 던지기' },
  { id: '불편 공감·해결', how: '"~할 때 ~하면 마음이 조급해지잖아"처럼 누구나 겪는 상황·불편을 먼저 그려 놓고, 이 제품이 그걸 어떻게 없애 주는지로 잇기' },
  { id: '핵심 기능·가성비', how: '작동 방식·핵심 기능을 하나 콕 집어 설명하고, 마지막에 종류·구성·가격대로 실속을 정리하기(확인된 것만)' },
];

/** 쓰는 순서 (스레드 — 편한 반말 4줄) */
const THREADS_PLAN = [
  '[쓰는 순서 — 4줄, 한 줄 25자 전후]',
  '1줄: 반전·해방 훅(반말) — "와 이거 ○○ 하나 바꿨을 뿐인데 ~할 필요가 없어졌어" 결로. 무엇이 사라졌는지 한 줄에 담기.',
  '2줄: 상황 공감·불편 압축(반말) — "~할 때 ~하면 마음이 조급해지잖아"·"~하면 은근 신경 쓰이더라" 결로 누구나 겪는 순간.',
  '3줄: 핵심 작동·혜택(반말) — "근데 이건 ~하면 바로 ~되거든"·"~할 필요 없이 ~할 수 있지" 결로 작동 하나와 편해진 점 하나.',
  '4줄: 가격대·구성 마무리(반말) — 확인된 종류·구성·가격대를 짧게 담고 실속이나 가벼운 여운으로 끝내기("정보 올려 놓을게요" 없이).',
];

/** 쓰는 순서 (인스타그램 — 구어체 존댓말 풀버전 5~6줄, 마지막 줄에 "정보 올려 놓을게요") */
const INSTAGRAM_PLAN = [
  '[쓰는 순서 — 5~6줄]',
  '1줄: 반전·해방 훅 — "와 이거 ○○ 하나 바꿨을 뿐인데 ~할 필요가 없어졌습니다"',
  '2줄: 불편·상황 공감 — "~할 때 ~하면 마음이 조급해지잖아요"처럼 누구나 겪는 순간',
  '3줄: 작동·핵심 기능 — "근데 이건 ~해서 ~하면 바로 ~됩니다"',
  '4줄: 쓰는 모습·혜택 — "주렁주렁/번거롭게 ~할 필요 없이 ~할 수 있는 거죠"',
  '5줄: 추가 장점·편의 — "~까지 챙겨 주고 ~하니 너무 편하더라고요"',
  '6줄: 종류·가격대(상품 정보에 있을 때만) + "정보 올려 놓을게요"',
];
const COMPACT_PLAN = THREADS_PLAN;
const FULL_PLAN = INSTAGRAM_PLAN;

/** 준수사항 (플랫폼 공통) */
function guardBlock(platform = 'threads') {
  const p = normPlatform(platform);
  if (p === 'instagram') {
    return [
      '[꼭 지킬 것]',
      '- 확인된 것만: 위에 준 특징·리뷰·상품명에 나온 사실만. 확인 안 된 작동 원리·부품·수치·효능은 상상해서 쓰지 않기(모르면 그 묘사를 빼고 상황·반응만).',
      '- 안 써 봤으면 내가 사서 써 본 후기처럼 쓰지 않기("샀는데"·"써 보니"·"며칠 써 보니"·"우리 집에 두고 쓰니"). 제품 기능과 상황에 대한 생생한 1인칭 나레이션("이거 하나 바꿨을 뿐인데 ~할 필요 없어졌습니다"·"~하면 되니 너무 편하더라고요"·"정보 올려 놓을게요")은 이 문체의 기본이라 그대로 써도 돼요.',
      '- 누구나 공감하게: 기숙사·원룸·자취·신혼·육아·엄마·아빠·남편·아내·20대~60대·직장인·학생·남자·여자 같은 작성자 특징·타겟 단어 없이, "장을 보고 돌아왔을 때"처럼 누구나 겪는 상황으로(사용자가 적은 말은 예외).',
      '- 도우인·샤오홍슈·타오바오·웨이보·티몰·핀둬둬 등 해외 플랫폼 이름은 본문과 첫 댓글에 쓰지 않기.',
      '- 상품명·파는 곳·링크·해시태그는 본문에 쓰지 않기(링크는 첫 댓글에). 가격은 확인된 경우에만 "~원대"로 가볍게. 댓글 안내는 쓰지 않기("링크·정보는 댓글에" 같은 말 없이 "정보 올려 놓을게요"로만).',
      '- 문장부호·이모지 없이 담백하게(이모지 0~1개, 느낌표는 첫 줄 한 군데까지). 예시 문장은 그대로 가져오지 않기.',
    ];
  }
  return [
    '[꼭 지킬 것]',
    '- 확인된 것만: 위에 준 특징·리뷰·상품명에 나온 사실만. 확인 안 된 작동 원리·부품·수치·효능은 상상해서 쓰지 않기(모르면 그 묘사를 빼고 상황·반응만).',
    '- 안 써 봤으면 내가 사서 써 본 후기처럼 쓰지 않기("샀는데"·"써 보니"·"며칠 써 보니"·"우리 집에 두고 쓰니"). 제품 기능과 상황에 대한 생생한 1인칭 나레이션("이거 하나 바꿨을 뿐인데 ~할 필요 없어졌어"·"~하면 되니 너무 편하더라고요")은 이 문체의 기본이라 그대로 써도 돼요.',
    '- 누구나 공감하게: 기숙사·원룸·자취·신혼·육아·엄마·아빠·남편·아내·20대~60대·직장인·학생·남자·여자 같은 작성자 특징·타겟 단어 없이, "장을 보고 돌아왔을 때"처럼 누구나 겪는 상황으로(사용자가 적은 말은 예외).',
    '- 도우인·샤오홍슈·타오바오·웨이보·티몰·핀둬둬 등 해외 플랫폼 이름은 본문과 첫 댓글에 쓰지 않기.',
    '- 상품명·파는 곳·링크·해시태그는 본문에 쓰지 않기(링크는 첫 댓글에). 가격은 확인된 경우에만 "~원대"로 가볍게. 댓글 안내는 쓰지 않기("링크·정보는 댓글에" 같은 말 없이). "정보 올려 놓을게요" 같은 말도 쓰지 않기.',
    '- 문장부호·이모지 없이 담백하게(이모지 0~1개, 느낌표는 첫 줄 한 군데까지). 예시 문장은 그대로 가져오지 않기.',
  ];
}
const GUARD = guardBlock('threads');

/** 예시 블록 — 말투·호흡·구성만 보고 문장은 가져오지 않는다 */
function exampleBlock({ platform, compact } = {}) {
  const p = normPlatform(platform, compact);
  if (p === 'threads') {
    return [
      '[스레드·페이스북 예 — 편한 반말 4줄, 한 줄 25자 전후, "정보 올려 놓을게요" 없음. 말투·호흡·구성만 느끼고 문장은 절대 가져오지 않기]',
      ...THREADS_EXAMPLE_LINES.map((l) => `  ${l}`),
    ];
  }
  return [
    '[릴스 나레이션 예 — 사용자가 준 기준 글. 말투·호흡·구성이 이 글과 같아야 하고, 문장은 절대 가져오지 않기]',
    ...INSTAGRAM_EXAMPLE_LINES.map((l) => `  ${l}`),
  ];
}

/** 존댓말 끝맺음 / 반말 끝맺음 */
const POLITE_END = /(습니다|됩니다|입니다|십니다|잖아요|거죠|더라고요|거든요|해요|돼요|네요|죠|올려 놓을게요|놓을게요)[\s.,!?~…]*$/;
const BANMAL_END = /(더라|거든|잖아|구나|다더니|는데|길래|더니|야|어|지|네|래|냐|니)[\s.,!?~ㅋㅎㅠㅜ]*$/;
const bareLine = (l) => String(l || '').replace(/[\s.,!?~…"'”’)\]]+$/u, '');

/**
 * 플랫폼별 문체 검사.
 *  - threads: 편한 반말이어야 한다 — 존댓말(~습니다·~해요·~잖아요·~더라고요)로 끝나는 줄이 있으면 경고.
 *  - instagram: 구어체 존댓말이어야 한다 — 반말(~더라·~거든·~잖아·~야·~네)로 끝나는 줄이 2개 이상이면 경고.
 */
function narrationIssues(text, { platform } = {}) {
  const p = normPlatform(platform);
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (p === 'threads') {
    const polite = lines.filter((l) => { const t = bareLine(l); return t && POLITE_END.test(t); });
    return polite.length
      ? [{ code: 'NARRATION_TONE', message: `스레드는 편한 반말(~더라·~거든·~잖아·~야·~네)로 써요 — 존댓말로 끝나는 줄이 ${polite.length}개예요: ${polite.slice(0, 2).map((x) => `"${x.slice(-14)}"`).join(', ')}` }]
      : [];
  }
  const banmal = lines.filter((l) => {
    const t = bareLine(l);
    if (!t || POLITE_END.test(t)) return false;
    return BANMAL_END.test(t);
  });
  return banmal.length >= 2
    ? [{ code: 'NARRATION_TONE', message: `인스타그램 본문은 구어체 존댓말(~습니다·~잖아요·~더라고요)로 말해요 — 반말로 끝나는 줄이 ${banmal.length}개예요: ${banmal.slice(0, 2).map((x) => `"${x.slice(-14)}"`).join(', ')}` }]
    : [];
}

/** "정보 올려 놓을게요"(및 유사 표현) */
const CTA_RE = /(?:댓글에\s*)?정보\s*(?:올려|남겨|모아)\s*(?:놓|드릴)?(?:을)?\s*게요?/u;
/**
 * 정보 안내 문구 검사.
 *  - threads(스레드·페이스북 공통 본문): 쓰지 않는다 → 있으면 NARRATION_CTA (탈락)
 *  - instagram: 마지막 줄에 남긴다 → 없으면 NARRATION_CTA_MISSING
 */
function ctaIssues(text, { platform } = {}) {
  const p = normPlatform(platform);
  const t = String(text || '');
  const has = CTA_RE.test(t);
  if (p === 'instagram') return has ? [] : [{ code: 'NARRATION_CTA_MISSING', message: '인스타그램은 마지막 줄에 "정보 올려 놓을게요"를 넣어 주세요' }];
  return has ? [{ code: 'NARRATION_CTA', message: `스레드·페이스북 본문에는 "정보 올려 놓을게요"를 쓰지 않아요` }] : [];
}

/**
 * 한 줄 길이 (스레드·페이스북 전용: 줄당 25자 전후 기준보다 많이 길면 참고 경고).
 * 인스타그램은 한 줄 25자 규칙과 무관하므로 경고하지 않는다.
 */
function lineLengthIssues(text, { platform } = {}) {
  const p = normPlatform(platform);
  if (p !== 'threads') return [];
  const s = SHAPE.threads;
  const out = [];
  for (const l of String(text || '').split('\n').map((x) => x.trim()).filter(Boolean)) {
    const n = [...l].length;
    if (n > s.lineMax) out.push({ code: 'NARRATION_LINE_LEN', message: `한 줄이 ${n}자로 길어요 — 한 줄 ${s.lineTarget}자 전후로 줄바꿈해 주세요: "${l.slice(0, 16)}…"` });
  }
  return out;
}

/**
 * 너무 짧은 본문 경고 (참고).
 *  - 스레드·페이스북 공통 본문: 80자 안팎 기준 (100자 안팎이면 경고 없음)
 *  - 인스타그램: 풀버전 180자 기준
 */
function shortCompact(text, { platform } = {}) {
  const p = normPlatform(platform);
  const s = SHAPE[p] || SHAPE.threads;
  const n = [...String(text || '').split('\n').join('')].length;
  return n < s.min
    ? [{ code: 'NARRATION_SHORT', message: `${p === 'instagram' ? '인스타그램' : '스레드·페이스북'} 본문이 ${n}자로 짧아요 — ${s.min}~${s.max}자에 맞춰 상황·작동 설명을 조금 더 담아 주세요` }]
    : [];
}

const STYLE_LABEL = '릴스 나레이션체';
module.exports = {
  STYLE_LABEL, USER_EXAMPLE_LINES, FULL_EXAMPLE, COMPACT_EXAMPLE_LINES, COMPACT_EXAMPLE,
  THREADS_EXAMPLE_LINES, THREADS_EXAMPLE, INSTAGRAM_EXAMPLE_LINES, INSTAGRAM_EXAMPLE,
  SHAPE, ANGLES, THREADS_PLAN, INSTAGRAM_PLAN, COMPACT_PLAN, FULL_PLAN, GUARD, guardBlock,
  toneBlock, exampleBlock, narrationIssues, ctaIssues, lineLengthIssues, shortCompact, CTA_RE,
};
