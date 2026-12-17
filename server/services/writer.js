'use strict';
const db = require('../db');
const gemini = require('../providers/gemini');
const claude = require('../providers/claude');
const humanize = require('./humanize');
const creativeSvc = require('./creative');
const hooks = require('./hooks');
const trends = require('./trends');
const feedback = require('./feedback');
const budget = require('./budget');
const settings = require('../settings');
const products = require('./products');
const analysisSvc = require('./analysis');
const reviewsSvc = require('./reviews');
const { AppError } = require('../errors');

/**
 * 게시글·광고 고지·댓글 작성 (Claude, 미연결 시 Gemini) + 서버 검증
 * 사용자 설계안(2026-12-08): 최신 인기 쇼핑 스레드 원리 분석 → 후보 10개 → 서버 검사 → 심사(100점, 90점 기준, 미달이면 1번 더) → 최고점 선택 → 사용자 선택·성과로 학습.
 * - 쿠팡 상품 원문(상품명·가격·카테고리·상품 이미지 분석)에서 확인된 특징·장점만 사용한다.
 * - 실제 사용하지 않았으면 실사용 후기처럼 단정하지 않는다.
 * - 경제적 이해관계(쿠팡파트너스) 고지를 본문에 반드시 포함한다.
 */
const FAKE_REVIEW_PATTERNS = ['내돈내산', '직접 써', '직접 사용', '써보니', '써 보니', '사용해보니', '사용해 보니', '써봤', '써 봤', '실사용', '제가 쓰', '저는 매일 쓰', '한 달 써', '일주일 써', '구매해서 써', '사서 써',
  '타보더니', '타 보더니', '써보더니', '써 보더니', '사줬더니', '사 줬더니', '사봤', '사 봤', '샀는데', '구매했는데'];
const MAX_POST = 500;

/**
 * 보편적 공감 규칙 (2026-12-16 사용자 요청): 본문에 작성자의 특징(성별·나이·주거형태·직업·가족구성)이나
 * 상품 타겟을 좁히는 말이 들어가면 그 사람만의 이야기가 되어 공감이 줄고, 나머지 독자는 자기 일이 아니라고 넘긴다.
 * 대신 "설거지가 쌓였을 때"·"공간이 좁을 때"·"출근 준비할 때"처럼 누구나 겪는 상황으로 쓴다.
 * (사용자가 캐릭터 설정을 켰거나 강조 포인트에 직접 적은 말은 그 사람이 고른 것이므로 예외)
 */
const NARROW_WORDS = ['기숙사', '원룸', '오피스텔', '자취', '신혼', '1인 가구', '1인가구', '혼자 사는', '혼자 살아', '혼자 산다', '육아', '엄마', '아빠', '남편', '아내', '와이프', '시어머니', '시댁', '친정', '장모', '처가',
  '20대', '30대', '40대', '50대', '60대', '직장인', '학생', '남자', '여자', '남성', '여성', '주부', '아줌마', '아저씨', '미혼', '독신', '자녀'];
/** 본문에 들어간 좁히는 말 (없으면 빈 배열) */
function narrowWords(text) {
  const t = String(text || '');
  return [...new Set(NARROW_WORDS.filter((w) => t.includes(w)))];
}

/** 글 스타일 (AI 생성기) */
const STYLES = {
  hook: { label: '공감 훅형', desc: '스크롤을 멈추는 첫 문장 → 공감 → 자연스러운 해결', prompt: '첫 문장에서 감정·일상 불편·궁금증으로 멈추게 하고, 제품은 그다음에 해결책으로 자연스럽게 보여 주세요(댓글을 보라는 말은 쓰지 않기).' },
  info: { label: '정보 정리형', desc: '핵심 특징·장점을 깔끔하게 정리', prompt: '상품의 확인된 핵심 특징·장점을 줄마다 하나씩 담백하게 담으세요. 과장 없이, 줄 머리 이모지는 쓰지 마세요. 첫 문장은 그래도 멈추게.' },
  story: { label: '일상 스토리형', desc: '상황 → 발견 → 마무리', prompt: '누구나 겪을 법한 일상 상황이나 고민 → 이런 상품이 있다는 걸 알게 된 발견 → 기대나 한마디로 마무리. 직접 사용했다고 단정하지 마세요.' },
  list: { label: '꿀템 추천형', desc: '"이런 분께 추천"', prompt: '이 상품이 특히 필요한 사람·상황을 짧게 짚고, 그 사람에게 도움이 되는 확인된 특징을 연결하세요. 번호·글머리표는 쓰지 마세요.' },
  review: { label: '실사용 후기형', desc: '실제 사용한 경우에만', prompt: '작성자가 실제 사용한 경험으로 좋았던 점 1~2가지와 아쉬운 점 1가지를 솔직하게 쓰세요.', requiresUsed: true },
};

/**
 * 각도 자동 선택 (2026-12-16 사용자 요청: 글 작성 화면의 체크박스 제거)
 * 사용자가 매번 옵션을 켜고 끄지 않아도 AI가 상품 특성·최신 트렌드에 맞춰 가장 어울리는 각도를 스스로 고르고
 * 필요하면 한 후보 안에서 자연스럽게 섞어 후보 3개를 만든다. 안 써 본 경험은 어떤 각도에서도 지어내지 않는다(공정위).
 * 2026-12-16 2차: 후보 3개 중 1개는 반드시 지인·전문가 접점형("○○집 갔더니"·"○○ 전문가 지인 집에 갔더니").
 */
const AUTO_ANGLES = [
  { id: '인물 썰', how: '지인 집·집들이 방문 경험담 — "인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"요리 잘하는 지인네 놀러 갔다가"로 시작해, 거기서 본 의외의 풍경 → 정체·이유 + 현타·억울·은닉템 도발 → 우리 집은 왜 이러나·나만 몰랐나 같은 질투·구매 충동으로 잇기("○○ 전문가 지인 집에 갔더니 ~"도 같은 형식)' },
  { id: '생활 공감', how: '이 물건을 쓸 사람이라면 누구나 겪는 불편·상황을 1인칭 공감으로 먼저 던지고 해결로 이어 가기' },
  { id: '반전·어그로', how: '편견 깨짐·억울·손해·반전 스펙·질투처럼 첫 줄에서 스크롤을 멈추게 하는 어그로로 시작해 확인된 특징으로 반전 주기' },
  { id: '발견·고민해결', how: '이런 게 있었네·이걸로 정함처럼 고민이 풀린 발견의 순간을 보여 주기' },
];
function autoAnglePrompt({ actuallyUsed = false, avoid = [], count = CANDIDATES } = {}) {
  return [
    '[각도 자동 선택 — AI가 상품·트렌드에 맞춰 스스로 판단]',
    `후보 ${count}개는 아래 각도 중 이 상품의 특성·잘 맞는 사람·위 최신 트렌드에 가장 어울리는 것을 AI가 직접 골라 서로 다르게 배분하되, 필요하면 한 후보 안에서 자연스럽게 섞어도 돼요(예: 생활 공감으로 시작해 반전·어그로로 꺾기). 다만 후보 1번은 반드시 '인물 썰'로 — "인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"○○ 전문가 지인 집에 갔더니 ~"처럼 그 사람 집에 가서 본 장면으로 시작해 ①방문 상황 ②의외의 풍경 ③정체·이유 + 현타·억울 ④질투·구매 충동 순서 4줄로 쓰고, ${Math.min(count, 3)}개가 같은 각도로 겹치지 않게 해요${count > 3 ? `(나머지 ${count - 3}개는 이미 쓴 각도를 다른 장면·인물로 다시)` : ''}.`,
    ...AUTO_ANGLES.map((a) => `- ${a.id}: ${a.how}`),
    '- angle 에 고른 각도 이름을 적기(섞었으면 주 각도).',
    actuallyUsed ? '' : '- 어떤 각도든 내가 그 물건을 사서 써 봤다고는 쓰지 않아요(공정위). 지인 집·지인이 쓰는 장면으로 시작하는 건 좋고("○○집 갔더니"·"○○ 전문가 지인 집에 갔더니"), "써보니"·"샀더니" 같은 내 사용 경험은 지어내지 말고 발견·고민 해결·앞으로의 일("~할 듯")로 쓰기.',
    '- 인물과 상황은 나이·성별·주거형태·직업·가족구성을 드러내지 않는 보편적인 것으로(모든 사람이 공감하게).',
    avoid.length ? `- 최근 글에 쓴 인물(${avoid.join('·')})은 '인물 썰' 각도에서 빼기.` : '',
  ].filter(Boolean).concat(['']);
}

/**
 * 본문 모양 (사용자 설계안 2026-12-08: 전개를 획일적으로 묶지 않음): 2~4줄(2026-12-13 사용자 요청 "최대 4줄", 예전 2~6줄), 첫 줄 바로 다음 빈 줄 한 번은 허용,
 * 공백 포함 글자 수 상한(운영자 설정 publishing.post_max_chars, 줄바꿈 제외)만 지킨다. post_lines 는 권장 줄 수(서버가 다듬을 때 기준).
 */
const MAX_LINES = 4; // 쇼핑 본문 최대 줄 수 (2026-12-13 사용자 요청: 본문이 너무 길어 최대 4줄)
function postShape(pub = settings.getSection('publishing')) {
  return { lines: Math.max(2, Math.min(MAX_LINES, Math.floor(Number(pub.post_lines) || 3))), max: Math.max(30, Math.min(MAX_POST, Math.floor(Number(pub.post_max_chars) || 100))), minLines: 2, maxLines: MAX_LINES };
}
const bodyLines = (t) => String(t || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
/** 빈 줄이 첫 줄 바로 다음 한 번이 아니면 true */
function badBlank(text) {
  const raw = String(text || '').trim().split('\n');
  const blanks = raw.map((l, i) => (l.trim() ? -1 : i)).filter((i) => i >= 0);
  if (!blanks.length) return false;
  return !(blanks.length === 1 && blanks[0] === 1);
}
const gapAfterFirst = (text) => /^[^\n]+\n[ \t]*\n/.test(String(text || '').trim());
function shapeIssues(text, shape = postShape()) {
  const lines = bodyLines(text);
  const blank = badBlank(text);
  const n = [...lines.join('')].length;
  const min = shape.minLines || 2;
  const max = shape.maxLines || MAX_LINES;
  const issues = [];
  if (lines.length < min || lines.length > max || blank) issues.push({ code: 'POST_SHAPE_LINES', message: `본문은 ${min}~${max}줄로 써요(지금 ${lines.length}줄${blank ? ', 빈 줄은 첫 줄 바로 다음에 한 번만' : ''}). 문장·구절이 끝나는 자연스러운 곳에서 줄을 바꾸세요.` });
  if (n > shape.max) issues.push({ code: 'POST_SHAPE_LENGTH', message: `본문은 공백 포함 ${shape.max}자 이내여야 해요(지금 ${n}자). 덜 중요한 말을 빼서 줄이세요.` });
  return issues;
}

/**
 * 본문 포맷 (사용자가 고른 9가지, 2026-12). 자동 작성에서는 쓰지 않고(최신 트렌드로 매번 새로 씀, 사용자 설계안 2026-12-08),
 * 글 작성 화면에서 포맷을 직접 고른 경우에만 그 포맷의 결로 쓴다.
 * fit: 이 포맷이 잘 맞는 상품 · openers: 첫 줄 머리말 변형 예 · ex: 예시 (⏎ = 줄바꿈)
 */
const PATTERNS = {
  meme_trait: {
    label: '밈 공감형', no: 7,
    fit: '쓸 사람 집단(아이 있는 집·자취생·반려인·캠핑족·직장인 등)이 뚜렷하고, 그 사람들이 공통으로 겪는 웃픈 일상 문제를 이 상품이 바로 풀어 줄 때. 누구나 쓰는 물건이거나 고충이 흐릿하면 낮게.',
    how: '"○○인 사람/집 특징"처럼 이 상품을 쓸 사람들의 공감 밈으로 시작 → 그 사람들이 흔히 겪는 웃픈 상황 한 줄 → 이 상품이 그걸 바꿔 준다는 가벼운 반전으로 맺기.',
    openers: ['아이 있는 집 특징', '자취 3년 차 특징', '요리 좀 하는 사람 특징', '고양이 키우는 집 국룰 특징', '출근 준비가 전쟁인 사람 특징'],
    ex: ['아이 있는 집 특징⏎거실 한쪽이 탈것 주차장이 됨⏎근데 이건 세워만 둬도 예뻐서 용서됨 ㅋㅋ', '자취 3년 차 특징⏎싱크대 위가 늘 꽉 차 있음⏎이거 하나면 자리가 좀 생길 듯'],
  },
  fake_flaw: {
    label: '단점 반전형', no: 8,
    fit: '눈에 띄는 장점 하나가 아주 강해서, 그 장점 때문에 생기는 "행복한 문제"(너무 조용함·너무 재밌음·너무 편함)를 만들 수 있을 때.',
    how: '"단점 하나 있음"처럼 흠을 잡는 척 시작 → 그 단점이 사실은 장점 때문에 생기는 웃긴 문제 → 그 장점(확인된 특징) 한 줄로 반전.',
    openers: ['이거 단점 딱 하나 있음', '굳이 흠을 찾자면', '치명적인 문제 발견', '솔직히 별로인 점 하나'],
    ex: ['이거 단점 딱 하나 있음⏎애가 한번 올라타면 안 내려오려고 할 듯⏎사방으로 도는 바퀴에 음악이랑 불빛까지 나오니까', '굳이 흠을 찾자면⏎너무 조용해서 켜 둔 걸 자꾸 까먹을 듯⏎소리가 거의 안 난다는 게 이런 거구나'],
  },
  gukrule: {
    label: '국룰형', no: 11,
    fit: '이런 상품을 고를 때 흔한 딜레마(예쁨 vs 실용·크기 vs 수납·튼튼함 vs 귀여움)가 있고, 이 상품이 둘 다 잡았다고 확인될 때.',
    how: '"○○ 고를 때 국룰"처럼 누구나 아는 법칙·딜레마를 던지고 → 보통은 둘 중 하나를 포기한다는 현실 → 이 상품은 둘 다 잡았다는 한 줄.',
    openers: ['애 장난감 고를 때 국룰', '수납함 살 때 국룰', '캠핑 갈 때 국룰', '선물 고를 때 국룰'],
    ex: ['애 장난감 고를 때 국룰⏎예쁜 건 금방 질리고, 재밌는 건 거실 분위기를 망침⏎근데 이건 둘 다 잡은 느낌', '수납함 살 때 국룰⏎많이 들어가면 투박하고 예쁘면 조금밖에 안 들어감⏎이건 그 사이 어딘가'],
  },
  split_reaction: {
    label: '반응 갈림형', no: 13,
    fit: '처음 보면 정체가 헷갈리거나 반전이 있는 상품, 또는 원래 대상(아이·반려동물)이 아닌 사람(어른)까지 탐낼 만한 상품.',
    how: '"이거 보고 반응 딱 둘로 나뉨"처럼 사람들 반응을 둘로 나눠 보여주고, 두 번째 반응에 상품 매력을 담아 웃기게 맺기.',
    openers: ['이거 보고 반응 딱 둘로 나뉨', '이거 본 사람 반응 2가지', '이거 보여주면 꼭 두 부류로 갈림'],
    ex: ['이거 보고 반응 딱 둘로 나뉨⏎"애들 거네" 하고 넘기는 사람⏎"어른용은 없나" 찾아보는 사람 ㅋㅋ', '이거 본 사람 반응 2가지⏎"그냥 컵 아냐?" 하는 사람⏎뚜껑 열리는 거 보고 장바구니 여는 사람'],
  },
  daily_lesson: {
    label: '오늘의 깨달음형', no: 15,
    fit: '정리·청소·살림·루틴처럼 습관이나 관점을 바꿔 주는 상품, 디자인·구조 하나가 결과를 바꾸는 상품.',
    how: '"오늘의 깨달음"처럼 짧은 명언투 머리말 → 이 상품을 보고 얻은 한 줄 결론(관점) → 그 근거가 되는 확인된 특징 하나.',
    openers: ['오늘의 깨달음', '오늘 배운 것', '인생 교훈 하나 추가', '오늘의 결론'],
    ex: ['오늘의 깨달음⏎애들 장난감도 결국 디자인이 다 함⏎흰색에 연두 하나로 분위기 끝', '오늘 배운 것⏎정리는 부지런함이 아니라 칸 문제였음⏎칸만 잘 나뉘어도 반은 끝나네'],
  },
  regret_flip: {
    label: '아쉬운 점 반전형', no: 17,
    fit: '신기하거나 탐나는 상품이라 "왜 이제 봤지"·"어른용은 없음" 같은 아쉬움이 자연스러울 때.',
    how: '"아쉬운 점 하나"로 시작 → 아쉬운 이유가 사실은 너무 탐나서라는 반전(어른용이 없음·하나뿐임·더 일찍 못 봄 등) → 그렇게 느끼게 한 확인된 특징.',
    openers: ['이거 보고 아쉬운 점 하나', '딱 하나 아쉬운 거', '보다가 억울해진 점', '이것만은 좀 아쉽다'],
    ex: ['이거 보고 아쉬운 점 하나⏎어른 사이즈가 없음⏎바퀴가 사방으로 도는 거 보니까 나도 타보고 싶은데', '딱 하나 아쉬운 거⏎이걸 왜 이제야 봤냐는 거⏎버튼 하나로 접히는 거 보고 좀 억울해짐'],
  },
  jealous: {
    label: '질투 투정형', no: 18,
    fit: '작고 평범한 물건인데 확인된 기능이 여러 개(3개 이상) 몰려 있을 때.',
    how: '"○○ 주제에"처럼 상품을 샘내는 투정으로 시작 → 갖춘 기능(확인된 특징)을 몰아서 나열 → "내 ○○보다 낫다"처럼 가벼운 자기 개그로 맺기.',
    openers: ['애들 장난감 주제에', '컵 하나 주제에', '청소기 주제에 너무한 거 아니냐', '쟤는 뭔데 이렇게 다 갖췄어'],
    ex: ['애들 장난감 주제에⏎음악에 불빛에 수납공간까지 다 있네⏎내 의자보다 낫다 진짜', '컵 하나 주제에⏎보온에 빨대에 손잡이까지 다 챙겼네⏎내 출근 가방보다 알차다'],
  },
  reverse_ban: {
    label: '역설 금지형', no: 19,
    fit: '보면 갖고 싶어지는 상품: 아이가 조를 만한 장난감, 충동구매를 부르는 예쁜 소품, 가족이 사자고 할 만한 물건.',
    how: '"○○ 앞에서 보여주지 마세요"처럼 말리는 척 시작 → 보여주면 생길 일(사달라고 함·장바구니에 담김 등, "~할 듯"으로) → 이길 수 없는 이유인 확인된 특징.',
    openers: ['이거 아이 앞에서 보여주지 마세요', '배우자한테 이거 보여주면 안 됨', '장바구니 비울 때 이거 보지 마세요', '이건 그냥 모르는 게 나아요'],
    ex: ['이거 아이 앞에서 보여주지 마세요⏎보는 순간 사달라고 할 듯⏎음악이랑 불빛까지 나와서 이길 방법이 없음', '장바구니 비울 때 이거 보지 마세요⏎다시 채우게 될 듯⏎한 손으로 접히는 건 반칙이잖아'],
  },
  foul_play: {
    label: '반칙 항의형', no: 20,
    fit: '여러 강점이 한꺼번에 겹치는 상품(예쁜데 실용적·작은데 기능 많음)이라 "이건 반칙"이라고 할 만할 때.',
    how: '"이건 반칙이지"처럼 항의하는 척 시작 → 반칙인 이유로 확인된 특징을 몰아주기 → "어떻게 안 좋아해" 같은 한마디로 맺기.',
    openers: ['이건 반칙이지', '이렇게 나오면 곤란하지', '누가 이렇게 만들래', '이건 좀 선 넘었다'],
    ex: ['이건 반칙이지⏎바퀴는 사방으로 돌고 음악에 불빛까지⏎애들이 어떻게 안 좋아해', '이렇게 나오면 곤란하지⏎예쁜데 수납까지 되면 고를 이유가 없잖아⏎이건 그냥 정답 같은데'],
  },
};
const FORMAT_IDS = Object.keys(PATTERNS);
/** 켜 둔 포맷 (페르소나 formats, 없거나 잘못되면 전부) */
function enabledFormats(list) {
  const on = (Array.isArray(list) ? list : []).filter((x) => PATTERNS[x]);
  return on.length ? FORMAT_IDS.filter((x) => on.includes(x)) : [...FORMAT_IDS];
}

/**
 * 좋은 본문 기준 (사용자가 직접 쓴 수세미 거치대 글 5개, 2026-12-08). 따라 쓸 틀이 아니라 "이 정도는 돼야 한다"는 품질 기준.
 * why: 왜 좋은지 (원리만 가져가게)
 */
const QUALITY_EXAMPLES = [
  { kind: '뒤늦은 발견', text: '아니 이런 게 있었는데 나만 몰랐어?\n\n맨날 수세미 둘 곳 없어서\n싱크대 구석에 던져두잖아 ㅋㅋ\n수도꼭지에 끼우고 물받침까지 있으니까\n굳이 바닥에 둘 필요가 없네',
    why: '첫 문장만으로 "뭘 몰랐다는 거지?" 궁금하고 나만 놓친 것 같은 손해감 → 누구나 하는 행동으로 공감 → 제품은 그다음에 해결책으로' },
  { kind: '행동 지적', text: '아직도 수세미 싱크대 바닥에 놓는 사람 있음?\n\n설거지 다 해놓고\n수세미 밑에 물 고여 있는 거 은근 짜증 남\n그냥 수도꼭지에 이렇게 걸어두면 되네 ㅋㅋ',
    why: '읽는 사람이 "나 얘긴데?" 하고 자기를 돌아봄 → 구체적인 짜증 포인트 → "그냥 ~하면 되네"로 힘 빼고 해결' },
  { kind: '극찬', text: '이거 만든 사람 진짜 살림 좀 해본 듯\n\n수도꼭지에 끼우기만 하면 되는데\n수세미 놓는 곳에 물받침까지 있음\n이런 디테일 때문에 살림템에 돈 쓰지 ㅋㅋ',
    why: '제품 대신 만든 사람을 칭찬해 광고투가 없음 → 디테일 하나를 콕 집음 → 누구나 끄덕일 결론' },
  { kind: '유머', text: '설거지는 끝났는데 수세미는 아직도 물놀이 중 ㅋㅋ\n\n맨날 축축하게 젖어 있는 수세미\n그냥 수도꼭지에 걸어두면 되는 거였음\n물받침까지 있는 게 개꿀이네',
    why: '물건을 사람처럼 써서 웃기면서 문제를 정확히 보여 줌 → 해결 → 짧은 감탄' },
  { kind: '상식 반전', text: '싱크대가 지저분해 보이는 이유가 따로 있었네\n\n설거지를 아무리 깔끔하게 해도\n수세미랑 물기가 널브러져 있으니까...\n이걸 그냥 수도꼭지에 걸어두면 되는 거였음',
    why: '알던 것과 다른 원인을 던져 "뭔데?" 하게 만듦 → 원인 → 해결' },
];

/** 글자 두 개씩 묶어 겹치는 정도 (0~1, 띄어쓰기 무시) — 최근 글·다른 후보와 너무 비슷한지 */
function bigrams(s) {
  const t = String(s || '').replace(/\s+/g, '');
  const m = new Map();
  for (let i = 0; i < t.length - 1; i++) { const g = t.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); }
  return m;
}
function similarity(a, b) {
  const A = bigrams(a); const B = bigrams(b);
  let inter = 0; let na = 0; let nb = 0;
  for (const v of A.values()) na += v;
  for (const v of B.values()) nb += v;
  for (const [g, v] of A) inter += Math.min(v, B.get(g) || 0);
  return na + nb ? (2 * inter) / (na + nb) : 0;
}
/** 게시글에서 본문만 (광고 고지·AI 표시·링크 줄 제외) */
function bodyOnly(text, pub = settings.getSection('publishing')) {
  const drop = [pub.disclosure_text, pub.ai_label_text].map((x) => String(x || '').trim()).filter(Boolean);
  return String(text || '').split('\n').filter((l) => { const t = l.trim(); return !(drop.some((d) => t && (t === d || (t.length >= 10 && d.includes(t)) || t.includes(d))) || /^#광고$/.test(t) || /^(👉\s*)?https?:\/\/\S+$/.test(t)); })
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
/**
 * 다시 만들기 때 피해야 할 직전 초안 정보 (2026-12-16).
 * 최근에 고른 후보 3개와 지금 화면에 있는 post_text 를 모아 첫 줄·장면·인물·마지막 줄을 뽑는다.
 */
function previousDraftInfo(prevDraft, pub = settings.getSection('publishing')) {
  const d = prevDraft && typeof prevDraft === 'object' ? prevDraft : {};
  const cands = (Array.isArray(d.candidates) ? d.candidates : []).slice(0, 3);
  const raw = [d.post_text || d.generated_text, ...cands.map((c) => c?.text)].map((t) => bodyOnly(t, pub)).filter(Boolean);
  const seen = new Set();
  const bodies = raw.filter((t) => { const k = t.replace(/\s+/g, ''); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 4);
  const uniq = (xs) => [...new Set(xs.map((x) => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean))];
  const firsts = uniq(bodies.map((b) => bodyLines(b)[0])).slice(0, 4);
  const scenes = uniq(cands.map((c) => c?.scene)).slice(0, 3);
  const angles = uniq(cands.map((c) => c?.angle)).slice(0, 3);
  const chars = hooks.recentCharacters([...bodies, ...scenes]);
  const closings = uniq(bodies.map(hooks.closingLine)).slice(0, 4);
  return { bodies, firsts, scenes, angles, chars, closings };
}
/** 새 후보가 직전 초안과 가장 겹치는 정도 (본문 전체와 첫 줄 둘 다 본다) */
function maxPrevOverlap(text, prevBodies = []) {
  const t = String(text || '').trim();
  if (!t || !prevBodies.length) return 0;
  const first = bodyLines(t)[0] || '';
  return prevBodies.reduce((m, b) => Math.max(m, similarity(t, b), similarity(first, bodyLines(b)[0] || '')), 0);
}
/** 이 계정의 최근 본문 100개 (글감·예약·게시 글, 최신순) — 비슷한 글 반복 방지 */
function recentBodies(ownerId, exceptProductId, limit = 100) {
  const pub = settings.getSection('publishing');
  const rows = [
    ...db.all(`SELECT json_extract(draft, '$.post_text') AS t, updated_at AS at FROM products WHERE owner_id = ? AND id != ? AND json_extract(draft, '$.post_text') IS NOT NULL ORDER BY updated_at DESC LIMIT ?`, ownerId, exceptProductId || 0, limit),
    ...db.all('SELECT post_text AS t, created_at AS at FROM publication_jobs WHERE owner_id = ? AND product_id != ? AND post_text IS NOT NULL ORDER BY id DESC LIMIT ?', ownerId, exceptProductId || 0, limit),
  ].sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const t = bodyOnly(r.t, pub);
    const k = t.replace(/\s+/g, '');
    if (!t || seen.has(k)) continue;
    seen.add(k); out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 첫 댓글 맨 위 후킹 한 줄의 좋은 예 (사용자가 고른 8가지, 2026-12). 틀로 돌리지 않고 "이런 결이면 좋다"는 기준으로만 보여 준다.
 * ex: 사용자가 고른 실제 문장(아이 붕붕카 글) · alt: 다른 상품에 맞춰 바꾼 예
 */
const COMMENT_FORMATS = {
  both_sides: { label: '둘 다 챙긴형', how: '보통은 하나를 포기하게 되는 두 장점(확인된 특징)을 "A+B 둘 다 챙긴 ○○"로 묶기. 본문이 던진 고민의 답이 되면 더 좋아요.',
    ex: '튼튼함+귀여움 둘 다 챙긴 붕붕카', alt: ['수납+디자인 둘 다 챙긴 선반', '가벼움+튼튼함 둘 다 챙긴 캠핑 의자'] },
  target: { label: '대상 콕 집기형', how: '"○○ 찾던 집/사람이면 여기"처럼 이 상품이 딱 필요한 사람을 불러 세우고 "여기"로 아래 링크를 가리키기.',
    ex: '실내에서 탈 거 찾던 집이면 여기', alt: ['자취방 좁아서 고민이던 사람이면 여기', '설거지 미루는 집이면 여기'] },
  design: { label: '디자인 감탄형', how: '사진에서 보이는 색·모양 하나를 짚어 "○○ 하나로 분위기 끝난 ○○"처럼 감탄하기. 색·디자인은 상품 사진·원문에서 확인된 것만.',
    ex: '흰색에 연두 하나로 분위기 끝난 붕붕카', alt: ['무광 베이지 하나로 분위기 끝난 가습기', '원목 손잡이 하나로 분위기 끝난 수납함'] },
  gift: { label: '선물 연결형', how: '"○○ 선물 고민 중이었으면 여기서 끝날 듯"처럼 선물 고민과 잇기. 받는 사람(조카·손주·부모님·집들이·친구 등)은 상품에 맞게.',
    ex: '조카 선물 고민 중이었으면 여기서 끝날 듯', alt: ['집들이 선물 고민 중이었으면 여기서 끝날 듯', '부모님 선물 고민 중이었으면 여기서 끝날 듯'] },
  moment: { label: '상황 저격형', how: '사람 대신 이 상품을 꺼내 쓰는 순간을 콕 집어 "○○할 때 딱일 듯"으로.',
    ex: '비 오는 날 집에서 놀 거 없을 때 딱일 듯', alt: ['퇴근하고 손 하나 까딱하기 싫을 때 딱일 듯', '주말 아침 늦잠 자고 일어났을 때 딱일 듯'] },
  checklist: { label: '조건 체크형', how: '"○○에 ○○까지 한 거 찾았으면 여기"처럼 조건 두 개(확인된 특징)를 붙여 해당하는 사람을 부르기.',
    ex: '실내용에 예쁘기까지 한 거 찾았으면 여기', alt: ['조용한데 힘까지 센 거 찾았으면 여기', '접히는데 튼튼하기까지 한 거 찾았으면 여기'] },
  gift_scene: { label: '선물 장면형', how: '선물을 건네는 순간을 그려 "○○ 선물 포장 뜯는 순간 ○○할 듯"처럼 반응을 농담으로("~할 듯").',
    ex: '생일 선물 포장 뜯는 순간 소리 지를 듯', alt: ['집들이 선물 꺼내는 순간 다들 모여들 듯', '어버이날 선물 열어 보는 순간 웃으실 듯'] },
  grownup: { label: '어른 취향 저격형', how: '"○○보다 ○○가 먼저 반할 디자인"처럼 쓰는 사람보다 사 주는 사람·옆 사람 취향을 노리기.',
    ex: '애보다 어른이 먼저 반할 디자인', alt: ['고양이보다 집사가 먼저 반할 디자인', '손님보다 집주인이 먼저 반할 디자인'] },
};
const COMMENT_FORMAT_IDS = Object.keys(COMMENT_FORMATS);
/**
 * 본문의 인물을 이어받는 첫 댓글 첫 줄 예시 (2026-12-13 사용자 예시: "사촌언니네서 본 그 받침대 여기 있음").
 * 2026-12-17 사용자 지시로 "그 ○○ 여기 있어" 틀을 걷어 내고, 본문 장면을 이어받되 링크를 안 눌러 보고는 못 배기게 하는 결(가격 반문·아쉬움·찜 고백)로 바꿨다.
 * 안 써 본 상품은 본 경험 대신 고민·발견을 이어받는다
 */
const COMMENT_PAIR_EX = {
  used: {
    banmal: '사촌언니네서 본 그 받침대, 진작 살걸 링크 여기',
    haeyo: '사촌언니네서 본 그 받침대, 이 가격이면 반칙이죠',
    plain: '사촌언니네서 본 받침대는 여기',
  },
  notused: {
    banmal: '선물 고르다 찾은 그 전동솔, 진작 알았으면 링크 여기',
    haeyo: '선물 고르다 찾은 그 전동솔, 아쉬워서 찜해 둔 거예요',
    plain: '선물용으로 고른 전동솔은 여기',
  },
};
// 자연스러운 줄바꿈 자리 (앞쪽일수록 우선): 문장 끝 → 쉼표 → 연결 어미 뒤
const BREAKS = [
  /(?:[.!?…~]+|ㅋ{2,}|ㅎ{2,}|ㅠ{2,}|\p{Extended_Pictographic}\uFE0F?)(?=\s)/gu,
  /,(?=\s)/g,
  /(?:더라고|더라|잖아|거든|던데|이야|네요|어요|아요|에요|예요|해요|했어|였어|겠어|했지|(?<=[가-힣])네|있다|없다|같다|좋다|싶다|했다|됐다|었다|았다|였다|한다|된다|이다|겠다)(?=\s)/g,
  /(?:는데|은데|인데|니까|으니|어서|아서|해서|지만|더니|면서|라서|이라|이고|하고|오고|되고)(?=\s)/g,
];
/** 한 덩어리를 가운데 가까운 자연스러운 자리에서 둘로 */
function splitNatural(s) {
  const L = s.length;
  for (const re of BREAKS) {
    let best = null;
    for (const m of s.matchAll(re)) {
      const cut = m.index + m[0].length;
      const a = s.slice(0, cut).trim(); const b = s.slice(cut).trim();
      if (a.length < 6 || b.length < 6) continue;
      const d = Math.abs(cut - L / 2);
      if (!best || d < best.d) best = { a, b, d };
    }
    if (best && best.d <= L * 0.3) return [best.a, best.b];
  }
  const sp = [...s.matchAll(/\s/g)].map((m) => m.index).filter((i) => i >= 6 && L - i >= 6);
  if (!sp.length) return null;
  const at = sp.reduce((x, i) => (Math.abs(i - L / 2) < Math.abs(x - L / 2) ? i : x));
  return [s.slice(0, at).trim(), s.slice(at).trim()];
}
/** 글자 수 상한에 맞게 자연스럽게 끝나는 자리까지 줄임 (말줄임표 없이) */
function trimNatural(s, max) {
  const arr = [...s];
  if (arr.length <= max) return s;
  const head = arr.slice(0, max).join('');
  let cut = -1;
  for (const re of BREAKS) { for (const m of head.matchAll(re)) cut = Math.max(cut, m.index + m[0].length); if (cut >= head.length * 0.5) break; }
  if (cut < head.length * 0.5) { const sp = head.lastIndexOf(' '); cut = sp >= head.length * 0.5 ? sp : head.length; }
  return head.slice(0, cut).trim();
}
/**
 * 마지막 안전장치(후보가 모양을 어겼을 때): 글자 수 맞추기 → 줄 수를 2~4줄 안으로.
 * 첫 줄(훅)과 마지막 줄(마무리)은 살리고 가운데부터 줄이며, 줄이 많으면 짧은 이웃 줄끼리 잇고, 적으면 긴 줄을 자연스러운 자리에서 나눈다.
 * 첫 줄 다음 빈 줄은 있으면 살린다.
 */
function fitShape(text, shape = postShape()) {
  const gap = gapAfterFirst(text);
  const min = shape.minLines || 2;
  const max = shape.maxLines || MAX_LINES;
  let units = bodyLines(text);
  const len = (u) => [...u].length;
  const total = () => len(units.join(''));
  // 1) 글자 수 초과 + 줄이 많음: 첫 줄(훅)·마지막 줄(마무리)은 두고 마무리 바로 앞 줄부터 통째로 뺌 (문장 중간을 자르지 않음)
  while (total() > shape.max && units.length > Math.max(min, Math.min(3, shape.lines))) units.splice(units.length - 2, 1);
  // 2) 그래도 넘으면 가장 긴 줄을 자연스럽게 끝나는 자리까지 줄임
  let guard = 0;
  while (total() > shape.max && guard++ < 8) {
    let i = 0;
    for (let k = 1; k < units.length; k++) if (len(units[k]) > len(units[i])) i = k;
    const keep = len(units[i]) - (total() - shape.max);
    if (keep >= 8) units[i] = trimNatural(units[i], keep);
    else if (units.length > 1) units.splice(i, 1);
    else { units = [trimNatural(units[0], shape.max)]; break; }
  }
  // 3) 줄이 많으면 이어 읽히는 이웃 줄끼리 잇기 (연결 어미로 끝나는 줄 우선, 짧은 쌍 우선)
  const CONT = /(니까|는데|은데|인데|고|서|면|며|지만|더니|라서)$/;
  while (units.length > max) {
    let k = 0; let best = Infinity;
    for (let i = 0; i < units.length - 1; i++) { const sc = len(units[i]) + len(units[i + 1]) - (CONT.test(units[i]) ? 15 : 0); if (sc < best) { best = sc; k = i; } }
    units.splice(k, 2, `${units[k]} ${units[k + 1]}`);
  }
  // 4) 줄이 너무 적으면 권장 줄 수까지 긴 줄을 자연스러운 자리에서 나누기
  guard = 0;
  if (units.length < min) {
    while (units.length < Math.max(min, shape.lines) && guard++ < 10) {
      let i = 0;
      for (let k = 1; k < units.length; k++) if (len(units[k]) > len(units[i])) i = k;
      const parts = splitNatural(units[i]);
      if (!parts) break;
      units.splice(i, 1, ...parts);
    }
  }
  return gap && units.length > 1 ? [units[0], '', ...units.slice(1)].join('\n') : units.join('\n');
}

/**
 * 첫 댓글 양식 (첫 댓글에는 본문 사진 1장이 글 아래에 함께 붙는다 · publisher.commentImage)
 * {ad_disclosure} = "[광고] " + 공정위 문구, {disclosure} = 공정위 문구, {link} {links} (링크 1줄) {product} {price}
 * {hook} = 댓글 후킹 한 줄(AI), {uses} = "이럴 때 좋아" 상황 2줄(AI), {media} = 영상/사진
 * 비슷한 상품을 골랐어도 댓글에 "영상 속 제품과 비슷한 상품" 같은 안내 줄은 넣지 않는다(사용자 요청). 같은 제품이라고 단정하지 않는 건 글 작성 지시(linkPrompt)로 지킨다.
 */
const COMMENT_TEMPLATES = [
  { label: '양식 1 · 기본 ([광고]+후킹+링크 1줄+공정위)', body: '[광고]\n{hook}\n\n{links}\n\n{disclosure}' },
  { label: '양식 2 · 링크만', body: '{disclosure}\n\n🔗 {product}\n{link}' },
  { label: '양식 3 · 상품정보', body: '{disclosure}\n━━━━━━━━━━\n✅ 상품 정보 ✅\n{product}\n{price}\n\n👉 {link}' },
  { label: '양식 4 · 짧게', body: '정보는 여기 👉 {link}\n\n{disclosure}' },
  { label: '양식 5 · 하트', body: '{disclosure}\n━━━━━━━━━━\n✅ 상품 정보 ✅\n❤️ {product}\n❤️ {link}' },
  { label: '양식 6 · 질문 유도', body: '궁금하신 분들 많아서 남겨요!\n{link}\n\n{disclosure}' },
  { label: '양식 7 · 가격 강조', body: '💰 {price}\n📦 {product}\n🔗 {link}\n\n{disclosure}' },
];

const PERSONA_DEFAULT = { mode: 'auto', age: '무관', gender: '무관', job: '무관', tone: '스레드 썰체', style: 'hook', comment_template: 1, formats: null };
const PERSONA_MODE_LABEL = { auto: '🤖 AI 완전자동', custom: '🎭 캐릭터 설정' };
/** 화자·말투 방식: 'custom' 일 때만 저장한 캐릭터를 쓰고, 그 밖에는 AI 완전자동 */
const personaMode = (p) => (p && p.mode === 'custom' ? 'custom' : 'auto');

function getPersona(userId) {
  const row = db.one('SELECT value FROM settings WHERE key = ?', `persona:${userId}`);
  return { ...PERSONA_DEFAULT, ...(row ? db.J(row.value, {}) : {}) };
}

function savePersona(userId, p) {
  const clean = {
    mode: p.mode === 'custom' ? 'custom' : 'auto',
    age: String(p.age || '무관').slice(0, 20), gender: String(p.gender || '무관').slice(0, 10), job: String(p.job || '무관').slice(0, 20),
    tone: String(p.tone || PERSONA_DEFAULT.tone).slice(0, 30), style: STYLES[p.style] ? p.style : 'hook',
    comment_template: Math.min(COMMENT_TEMPLATES.length, Math.max(1, Number(p.comment_template) || 1)),
    // 쓸 수 있는 본문 포맷 (안 보내면 저장된 값 유지, 하나도 없으면 전부)
    formats: enabledFormats(Array.isArray(p.formats) ? p.formats : getPersona(userId).formats),
  };
  db.run(`INSERT INTO settings (key, value, updated_by) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    `persona:${userId}`, db.S(clean), userId);
  return clean;
}

/**
 * 글 작성 지시문에 넣는 화자·말투 (2026-12-16 사용자 요청: AI 완전자동 / 캐릭터 설정 2단)
 * - auto(디폴트): 연령·성별·직업·말투를 강제하지 않고, 상품 성격·타깃·요즘 터지는 쇼핑 스레드 흐름에 가장 어울리는 화자와 말투를 AI가 직접 정하게 지시
 * - custom: 저장한 캐릭터·말투를 그대로 적용 (예전 동작)
 * 반환: { auto, lines, register, tone } — tone 은 검사·심사에 쓰는 말투 값 (auto 면 'AI 자동' = 고정 말투 검사 안 함)
 */
function personaPrompt(per = {}, { example = true } = {}) {
  const auto = personaMode(per) === 'auto';
  if (auto) {
    return {
      auto: true, register: 'banmal', tone: 'AI 자동',
      lines: [
        '[작성자 — AI 완전자동: 고정 캐릭터 없음]',
        '- 이 상품의 성격과 잘 맞는 사람, 요즘 터지는 쇼핑 스레드 흐름을 보고 이 글에 가장 잘 어울리는 화자와 말투를 AI가 직접 정해 쓰세요. 후보마다 화자가 달라도 되지만 한 글 안에서는 한 사람으로 끝까지 일관되게.',
        '- 화자는 나이·성별·직업·주거형태·가족구성을 드러내지 않는 보편적인 사람으로(기숙사·원룸·자취·신혼·육아·엄마·아빠·남편·아내·20대~60대·직장인·학생 금지). 어느 독자가 읽어도 자기 이야기 같은 상황으로 쓰세요.',
        '[문체 — 후보 1·2·3번 순서 고정: 최근 Threads 쇼핑·살림 인기 글 반응 분석 TOP 3]',
        '- 후보 1번: 인물 썰(지인·전문가 접점형) + 1위 수다 반말체(~거든·~더라·~잖아·~야·~있어?) — 친구에게 말 걸듯 생생한 구어체.',
        '- 후보 2번: 2위 친근한 해요체(~더라고요·~거든요·~에요·~인가요?) — 살림·가전·추천 계정에서 신뢰와 저장·댓글 전환이 높은 부드러운 구어체 존댓말. "~사용할 수 있어요" 같은 설명서투 금지.',
        '- 후보 3번: 3위 감탄·반문 반말체(~네·~구나·~아님?·~지·~거든) — 짧은 감탄과 반문으로 스크롤을 멈추게 하는 담백한 반말체.',
        '- 후보마다 첫 줄부터 마지막 줄까지 한 문체로 일관되게 쓰고(한 글 안에서 반말·해요체 섞지 않기), 각 후보의 첫 댓글(comment)도 본문과 같은 문체로. 후보 사이에 문체가 달라도 정상. 예시 문장의 말투를 그대로 따라 하지는 말기.',
      ],
    };
  }
  const register = humanize.toneOf(per.tone).register;
  return {
    auto: false, register, tone: per.tone,
    lines: [
      `[작성자] ${per.tone}${per.age !== '무관' ? ` · ${per.age}` : ''}${per.gender !== '무관' ? ` · ${per.gender}` : ''}${per.job !== '무관' ? ` · ${per.job}` : ''}`,
      ...humanize.tonePrompt(per.tone, { example: example && register !== 'banmal' }), // 반말 계열은 아래 본문 예시가 말투 예시를 겸함
    ],
  };
}

// 산 것·써 본 기간을 말하는 표현 (작성자가 안 써 봤으면 금지). 기간은 불편을 말하는 줄("몇 주째 고민")이면 괜찮음
const FAKE_REVIEW_RES = [
  { re: /(?:^|[\s,.])(?:산|샀던|사 준|사준) (?:거|게|지|뒤|후|다음)(?=[\s,.!?~]|$)/ }, { re: /사고 나서|샀더니|사 줬더니|들여놓고/ },
  { re: /\d+\s*(?:일|주|달|개월)\s*째|(?:며칠|몇\s?주|몇\s?달|몇\s?개월)\s*째/, duration: true },
  // 써 본 뒤의 결과를 말하는 "~해 줬더니"·"~깔았더니" (찾아봤더니·검색했더니는 괜찮음)
  { re: /(?:해|써|넣어|붙여|끼워|발라|입혀|채워|틀어|돌려)\s?(?:줬|봤)더니|(?:넣었|붙였|끼웠|발랐|입혔|깔았|달았|꽂았|채웠|틀었|돌렸|올려놨|놔뒀)더니/ },
  // 다른 사람이 쓰는 걸 직접 본 것처럼 쓴 에피소드("놀러 갔다가"·"이거 보여줌"·"꺼내니까"·"물어봤더니")는
  // 2026-12-16 사용자 요청으로 이 글의 이야기 형식이 됐다("○○집 갔더니 ~"·"○○ 전문가 친구가 ~" — 후보 3개 중 1개 필수).
  // 다만 손님이 우리 집에 와서 내 물건을 봤다거나 내가 직접 펼쳐 버렸다는 식으로 '내가 이미 가진 것'이 되는 말은 계속 막는다.
  { re: /집들이\s?(?:왔|온)|우리\s?집에\s?(?:온|와서)|펼쳐\s?버림/ },
  // 이미 들여놓은 걸 말하는 "~사 둠"·"~넣어 놨음" (찜·장바구니에 넣어 둔 건 괜찮음)
  { re: /(?:(?:^|[\s,.!?~])사|넣어|붙여|깔아|걸어|달아|올려|챙겨|쟁여|들여)\s?(?:둠|뒀|놨|놓음|놓았)/, cart: true },
];
/** 리뷰를 출처로 말하는 줄 (리뷰를 넣은 글에서만 리뷰 속 경험·전언을 허용) */
const REVIEW_ATTR = /후기|리뷰|구매평|산 사람들|구매자/;
/** 리뷰를 전하는 줄: "후기 보니까 ~" 줄과, 그 뒤에 이어서 전해 들은 말투로 전하는 줄("~안 질린대요") */
function reviewLines(text) {
  const out = new Set();
  String(text || '').split('\n').forEach((l, i, arr) => {
    if (REVIEW_ATTR.test(l)) out.add(i);
    else if (l.trim() && humanize.hearsay(l) && [...out].some((j) => j < i && arr.slice(j + 1, i).every((x) => !x.trim() || humanize.hearsay(x)))) out.add(i);
  });
  return out;
}
/**
 * 남의 집·집들이 방문 목격담 줄인가 (2026-12-17 사용자 지시).
 * "인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"사촌 집 냉장고를 열어 보니까"처럼 남의 집에서 본 장면은
 * 내가 사서 써 본 체험담이 아니므로 허위 체험담(공정위 위반)이 아니다 — 절대 fail 로 잡지 않는다.
 * 다만 그 줄에 내가(내가·나는·나도·제가·저도) 사고 썼다는 말이 섞이거나, 내 집에 손님이 왔다는 식이면 그대로 검사한다.
 */
/**
 * 남의 집·집들이 방문 목격담은 허위 체험담이 아니다 (2026-12-17 사용자 지시).
 * "인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"사촌 집 냉장고를 열어 보니까"처럼 남의 집에서 본 장면은
 * 내가 사서 써 본 체험담이 아니라서 아래 구매·사용 패턴에 걸리지 않는다(그대로 통과).
 * 계속 막는 것은 내가 산 것처럼 쓰는 말("샀는데"·"써 보니"·"~해 줬더니")과 내 집에 손님이 왔다는 식("집들이 왔/온")이다.
 */
function findFakeReview(text, { attributed = false } = {}) {
  const at = attributed ? reviewLines(text) : new Set();
  const lines = String(text || '').split('\n').filter((l, i) => !at.has(i));
  const t = lines.join('\n');
  const hits = FAKE_REVIEW_PATTERNS.filter((p) => t.includes(p));
  for (const l of lines) for (const { re, duration, cart } of FAKE_REVIEW_RES) { const m = l.match(re); if (m && !(duration && /고민|찾|망설|기다|검색|알아보|구경|보기만/.test(l)) && !(cart && /찜|장바구니|담아|저장|캡처/.test(l))) hits.push(m[0].trim()); }
  return [...new Set(hits)];
}
/**
 * 사용자가 "강조할 포인트·추가 요청"에 직접 적어 넣은 사용 경험(예: "제가 써보니")은
 * 작성자 본인이 밝힌 진술이므로 그 말이 든 줄에 한해 허용한다 (2026-12-16 — 실사용 체크박스 제거 후).
 * 사용자가 적지 않은 줄·표현은 그대로 걸러서 허위 체험담을 막는다.
 */
function findFakeReviewKeyAware(text, { attributed = false, terms = [], userText = '' } = {}) {
  const at = attributed ? reviewLines(text) : new Set();
  const lines = String(text || '').split('\n').filter((l, i) => !at.has(i));
  const user = String(userText || '');
  if (!terms.length || !user) return findFakeReview(text, { attributed });
  const out = [];
  for (const l of lines) {
    const hits = findFakeReview(l, { attributed: false });
    if (!hits.length) continue;
    const keyLine = terms.some((x) => hasKeyTerm(l, x));
    for (const h of hits) if (!(keyLine && user.includes(h))) out.push(h);
  }
  return [...new Set(out)];
}
/** 전해 들은 말투가 리뷰를 출처로 말하는 줄에만 있나 */
const hearsayOnlyAttributed = (text) => { const at = reviewLines(text); return String(text || '').split('\n').every((l, i) => !humanize.hearsay(l) || at.has(i)); };

/**
 * 사용자가 "강조할 포인트·추가 요청"에 적은 말의 핵심어 (2026-12-14: '재난 전문가가 가방에 꼭 넣어둔다는 이 것'을 적었는데 후보 3개에 '재난 전문가'가 하나도 안 들어간 문제).
 * 조사·서술어를 떼고 명사 위주로 뽑아, 후보 본문에 실제로 들어 있는지 서버가 확인한다. 예) '재난 전문가가 가방에 꼭 넣어둔다는 이 것' → 재난·전문가·가방
 */
const KEY_STOP = new Set(['이것', '그것', '저것', '이거', '그거', '저거', '이건', '그건', '이런', '그런', '저런', '정말', '진짜', '너무', '아주', '제일', '가장', '같은', '있는', '하는', '되는', '위한', '대한', '통해', '그냥', '약간', '조금', '많이', '항상', '우리', '나도', '내가']);
const KEY_PARTICLE = /(?:에서는|에서도|으로는|으로도|에서|으로|에게|한테|이라는|라는|이라고|라고|까지|부터|보다|처럼|만큼|에는|에도|이나|이랑|은|는|이|가|을|를|에|의|도|로|와|과|만|랑)$/u;
const KEY_PREDICATE = /(?:다|요|죠|네|지|않음|없음|있음|같음|싫음)$/u;
function keyTerms(extra) {
  const out = [];
  for (const raw of String(extra || '').match(/[가-힣A-Za-z0-9]{2,}/gu) || []) {
    let t = raw;
    const stripped = t.replace(KEY_PARTICLE, '');
    if ([...stripped].length >= 2) t = stripped;
    if (KEY_STOP.has(t) || KEY_PREDICATE.test(t) || /^\d+$/.test(t)) continue;
    if (!out.includes(t)) out.push(t);
    if (out.length >= 5) break;
  }
  return out;
}
/** 본문에 이 핵심어가 있는가 (3글자 이상은 끝 글자를 빼고도 인정: 집중력→집중, 전문가→전문) */
const hasKeyTerm = (text, term) => { const t = String(text || ''); const n = [...term].length; return t.includes(term) || (n >= 3 && t.includes([...term].slice(0, n - 1).join(''))); };
/** 빠진 핵심어 목록. 핵심어가 3개 이하면 전부, 더 많으면 70% 이상 있어야 통과 */
function keyMissing(text, terms) {
  if (!terms?.length) return [];
  const miss = terms.filter((x) => !hasKeyTerm(text, x));
  return miss.length <= (terms.length <= 3 ? 0 : Math.floor(terms.length * 0.3)) ? [] : miss;
}
/** 전해 들은 말투가 사용자가 적은 말이 든 줄에만 있으면 허용 (그 말을 쓰라고 한 건 사용자이므로) */
const hearsayOnlyInKeyLines = (text, terms) => String(text || '').split('\n').every((l) => !humanize.hearsay(l) || terms.some((x) => hasKeyTerm(l, x)));

function hasDisclosure(text, disclosure) {
  const t = String(text || '');
  return t.includes(disclosure) || (/쿠팡\s*파트너스/.test(t) && /수수료/.test(t));
}

function validateDraft({ post_text, comment_text, actually_used = false, link_url, hasAiMedia = false, reviews = false, key_points = '' }) {
  const pub = settings.getSection('publishing');
  const issues = [];
  if (!post_text || !String(post_text).trim()) issues.push({ code: 'POST_TEXT_INVALID', message: '본문이 비어 있습니다.' });
  if ([...String(post_text || '')].length > MAX_POST) issues.push({ code: 'POST_TEXT_INVALID', message: `본문이 ${MAX_POST}자를 초과합니다 (${[...post_text].length}자).` });
  if (comment_text && [...String(comment_text)].length > MAX_POST) issues.push({ code: 'POST_TEXT_INVALID', message: `댓글이 ${MAX_POST}자를 초과합니다.` });
  const mode = pub.body_disclosure || 'full';
  if (mode === 'none') {
    if (!hasDisclosure(comment_text, pub.disclosure_text)) issues.push({ code: 'DISCLOSURE_MISSING', message: '첫 댓글에 쿠팡파트너스 광고 고지가 없습니다.' });
  } else if (mode === 'short') {
    if (!/#광고|\[광고\]|\(광고\)/.test(String(post_text || '')) && !hasDisclosure(post_text, pub.disclosure_text)) issues.push({ code: 'DISCLOSURE_MISSING', message: '본문에 광고 표시(#광고)가 없습니다.' });
  } else if (!hasDisclosure(post_text, pub.disclosure_text)) issues.push({ code: 'DISCLOSURE_MISSING', message: '본문에 쿠팡파트너스 경제적 이해관계 고지가 없습니다.' });
  if (!actually_used) {
    const src = `${post_text}\n${comment_text || ''}`;
    const hits = String(key_points || '').trim()
      ? findFakeReviewKeyAware(src, { attributed: reviews, terms: keyTerms(key_points), userText: key_points })
      : findFakeReview(src, { attributed: reviews });
    if (hits.length) issues.push({ code: 'FAKE_REVIEW_RISK', message: `실사용 후기로 오인될 수 있는 표현: ${hits.join(', ')}` });
  }
  if (link_url) {
    const where = pub.link_placement === 'body' ? post_text : comment_text;
    if (!String(where || '').includes(link_url)) issues.push({ code: 'POST_TEXT_INVALID', message: `파트너스 링크가 ${pub.link_placement === 'body' ? '본문' : '댓글'}에 없습니다.` });
  }
  if (pub.ai_label === 'body' && hasAiMedia && !String(post_text || '').includes(pub.ai_label_text) && !/AI/.test(post_text || '')) {
    issues.push({ code: 'POST_TEXT_INVALID', message: 'AI 연출 미디어가 포함되어 있으나 AI 표시 문구가 없습니다.' });
  }
  // AI 느낌 검사 (경고): 광고 고지·AI 표시·링크 문구는 제외하고 본문만 검사
  const warnings = humanize.detect(post_text, { remove: [pub.disclosure_text, pub.ai_label_text, link_url] }).issues.filter((i) => !(reviews && i.code === 'AI_HEARSAY' && hearsayOnlyAttributed(post_text)));
  return { ok: issues.length === 0, issues, warnings };
}

function productFacts(p) {
  const cand = p.matched_candidate_id ? db.one('SELECT name, price, is_rocket FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  return { name: cand?.name || p.title, price: cand?.price ? `${Number(cand.price).toLocaleString('ko-KR')}원${cand.is_rocket ? ' · 로켓배송' : ''}` : '', rocket: !!cand?.is_rocket };
}

const LINK_REPEAT = 1; // 첫 댓글의 쿠팡파트너스 링크는 1줄만 (2026-12-13 사용자 요청, 예전엔 3줄 반복)
const EMOJI_RE = /\p{Extended_Pictographic}\uFE0F?/gu;

/** AI가 쓴 댓글 문장 정리: 이모지·글머리표 제거, 길이 제한 */
function cleanCommentLine(t, max) {
  const x = humanize.cleanup(String(t || '')).replace(EMOJI_RE, '').replace(/^[\s\-–—•·✅📌]+/, '').replace(/\s+/g, ' ').trim();
  return [...x].slice(0, max).join('').trim();
}
function normalizeCommentParts(parts) {
  if (!parts) return null;
  const hook = cleanCommentLine(parts.hook, 40);
  const uses = (Array.isArray(parts.uses) ? parts.uses : []).map((u) => cleanCommentLine(u, 30)).filter(Boolean).slice(0, 2);
  const register = ['banmal', 'haeyo', 'plain'].includes(parts.register) ? parts.register : undefined;
  return hook || uses.length ? { hook, uses, ...(register ? { register } : {}) } : null;
}

/** AI 문장이 없을 때(직접 양식 변경 등) 상품 정보로 채우는 기본 문장 */
function fallbackCommentParts(p) {
  const info = db.J(p.attributes, {}).product_info || null;
  const f = productFacts(p);
  const uses = (info?.target_users || []).slice(0, 2).map((u) => cleanCommentLine(u, 30)).filter(Boolean);
  return { hook: cleanCommentLine(info?.summary || f.name, 40), uses };
}

function hasVideo(productId) {
  if (!productId) return false;
  return !!db.one("SELECT id FROM media_assets WHERE product_id = ? AND include_in_post = 1 AND deleted_at IS NULL AND (mime LIKE 'video/%' OR kind LIKE '%video%') LIMIT 1", productId);
}

function buildComment(p, templateId, parts) {
  const pub = settings.getSection('publishing');
  const aff = db.J(p.affiliate, {});
  const f = productFacts(p);
  const t = COMMENT_TEMPLATES[(templateId || 1) - 1] || COMMENT_TEMPLATES[0];
  const cp = normalizeCommentParts(parts) || normalizeCommentParts((typeof p.draft === 'string' ? db.J(p.draft, {}) : (p.draft || {})).comment_parts) || fallbackCommentParts(p);
  const link = aff.shorten_url || '[파트너스 링크]';
  const disc = String(pub.disclosure_text || '').trim();
  const media = hasVideo(p.id) ? '영상' : '사진';
  const vars = {
    ad_disclosure: /^\[광고\]/.test(disc) ? disc : `[광고] ${disc}`,
    // 양식이 맨 위에 [광고]를 따로 두면 공정위 문구 앞의 [광고]는 빼서 두 번 나오지 않게
    disclosure: /^\[광고\]/.test(t.body) ? disc.replace(/^\[광고\]\s*/, '') : disc,
    links: Array(LINK_REPEAT).fill(link).join('\n'),
    link,
    product: f.name,
    price: f.price ? `가격 ${f.price} (변동 가능)` : '',
    hook: cp.hook || f.name,
    uses: cp.uses.map((u) => `- ${u}`).join('\n'),
    media,
  };
  let out = t.body.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  // 상황 목록 제목도 본문 말투로 (존댓말 글에 "이럴 때 좋아"만 반말이면 어색함)
  if (cp.register === 'haeyo') out = out.replace('✅ 이럴 때 좋아\n', '✅ 이럴 때 좋아요\n');
  else if (cp.register === 'plain') out = out.replace('✅ 이럴 때 좋아\n', '✅ 이럴 때 유용\n');
  if (!cp.uses.length) out = out.replace(/\n*✅ 이럴 때 (좋아요?|유용)\n?/, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 예전 양식이 남긴 안내 줄 ("👇👇 영상 속 제품과 비슷한 상품 👇👇", "👇👇 사진 속 제품 정보 👇👇", "※ 영상 속 제품과 비슷한 상품이에요").
 * 사용자 요청으로 댓글에 넣지 않는다. 이미 저장된 글감·예약 글에 남아 있으면 저장·예약·게시할 때 뺀다.
 */
const LEGACY_COMMENT_LINE = /👇|속\s*제품과\s*비슷한\s*상품|속\s*제품\s*정보/;
function stripLegacyCommentLines(text) {
  if (text == null) return text;
  const t = String(text);
  if (!LEGACY_COMMENT_LINE.test(t)) return t;
  // 안내 줄은 빼되, 같은 줄에 링크가 있으면 링크만 남김
  const out = t.split('\n').map((l) => (LEGACY_COMMENT_LINE.test(l) ? (l.match(/https?:\/\/\S+/g) || []).join(' ') || null : l))
    .filter((l) => l !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return out || t;
}
/** 예전 기본 양식(📌 소개 + 👇👇 헤더 + 링크 + ✅ 이럴 때 좋아)으로 자동 작성된 댓글이면 지금 기본 양식으로 다시 만들고, 아니면 안내 줄만 뺀다 */
function refreshLegacyComment(p, text) {
  const t = String(text || '');
  if (!LEGACY_COMMENT_LINE.test(t)) return { text, rebuilt: false };
  const d = typeof p.draft === 'string' ? db.J(p.draft, {}) : (p.draft || {});
  const link = db.J(p.affiliate, {}).shorten_url;
  if (/^\[광고\]/.test(t) && t.includes('📌') && /👇👇/.test(t) && link && t.includes(link)) return { text: buildComment(p, 1, d.comment_parts), rebuilt: true };
  return { text: stripLegacyCommentLines(t), rebuilt: false };
}
/** 이미 저장된 글감·아직 댓글을 달지 않은 예약 글에서 예전 안내 줄 정리 (서버 시작 때. 여러 번 돌아도 결과 같음) */
function cleanLegacyComments() {
  const like = "(%s LIKE '%👇%' OR %s LIKE '%제품과 비슷한 상품%' OR %s LIKE '%속 제품 정보%')";
  const cond = (col) => like.replace(/%s/g, col);
  let drafts = 0; let rebuilt = 0; let jobs = 0;
  for (const p of db.all(`SELECT * FROM products WHERE draft IS NOT NULL AND ${cond('draft')}`)) {
    const d = db.J(p.draft, {});
    if (!d.comment_text || !LEGACY_COMMENT_LINE.test(d.comment_text)) continue;
    const r = refreshLegacyComment(p, d.comment_text);
    db.run('UPDATE products SET draft = ? WHERE id = ?', db.S({ ...d, comment_text: r.text, ...(r.rebuilt ? { comment_template: 1 } : {}) }), p.id);
    drafts++; if (r.rebuilt) rebuilt++;
  }
  for (const j of db.all(`SELECT id, product_id, comment_text FROM publication_jobs WHERE comment_id IS NULL AND comment_text IS NOT NULL AND ${cond('comment_text')}`)) {
    const p = db.one('SELECT * FROM products WHERE id = ?', j.product_id);
    const c = p ? refreshLegacyComment(p, j.comment_text).text : stripLegacyCommentLines(j.comment_text);
    db.run('UPDATE publication_jobs SET comment_text = ? WHERE id = ?', c, j.id);
    jobs++;
  }
  if (drafts || jobs) console.log(`[comment] 예전 댓글 안내 줄 정리: 글감 ${drafts}개(새 양식으로 ${rebuilt}개) · 예약 ${jobs}개`);
  return { drafts, rebuilt, jobs };
}

/**
 * 첫 댓글의 쿠팡파트너스 링크는 1줄만 (2026-12-13 사용자 요청). 예전 양식이 같은 링크를 연달아 3줄 넣었으므로,
 * 이미 저장된 글감·아직 댓글을 달지 않은 예약 글에서 바로 앞 줄과 같은 링크만 있는 줄을 뺀다.
 */
function collapseLinkLines(text) {
  if (text == null) return text;
  const lines = String(text).split('\n');
  const out = lines.filter((l, i) => !(i > 0 && /^https?:\/\/\S+$/.test(l.trim()) && lines[i - 1].trim() === l.trim()));
  return out.length === lines.length ? String(text) : out.join('\n');
}
function cleanRepeatedLinks() {
  let drafts = 0; let jobs = 0;
  for (const p of db.all("SELECT id, draft FROM products WHERE draft IS NOT NULL AND draft LIKE '%http%'")) {
    const d = db.J(p.draft, {});
    const c = collapseLinkLines(d.comment_text);
    if (typeof d.comment_text !== 'string' || c === d.comment_text) continue;
    db.run('UPDATE products SET draft = ? WHERE id = ?', db.S({ ...d, comment_text: c }), p.id);
    drafts++;
  }
  for (const j of db.all("SELECT id, comment_text FROM publication_jobs WHERE comment_id IS NULL AND comment_text LIKE '%http%'")) {
    const c = collapseLinkLines(j.comment_text);
    if (c === j.comment_text) continue;
    db.run('UPDATE publication_jobs SET comment_text = ? WHERE id = ?', c, j.id);
    jobs++;
  }
  if (drafts || jobs) console.log(`[comment] 같은 링크 반복 줄 정리: 글감 ${drafts}개 · 예약 ${jobs}개`);
  return { drafts, jobs };
}

/** 링크로 만든 상품에서 쿠팡 상품이 원본과 '비슷한 상품'으로 골라졌는지 */
function similarMatch(p) {
  const attrs = typeof p?.attributes === 'string' ? db.J(p.attributes, {}) : (p?.attributes || {});
  return attrs.link_match?.kind === 'similar';
}

/**
 * 원본 SNS 영상·사진으로 게시하는 글인지: 링크로 만든 상품, 또는 미디어 추가에서 "미디어 불러오기"로 원본을 게시에 넣은 상품
 */
function usesSourceMedia(p) {
  const o = db.J(p.options, {});
  if (o.source_mode === 'link') return true;
  return o.media_mode === 'import' && !!db.one("SELECT id FROM media_assets WHERE product_id = ? AND include_in_post = 1 AND source_type IN ('douyin','xiaohongshu') AND deleted_at IS NULL LIMIT 1", p.id);
}
/** 원본 SNS 영상·사진이 붙는 글: 그 사실과 원문 내용(참고용) */
function linkPrompt(p) {
  if (!usesSourceMedia(p)) return [];
  const li = db.J(p.attributes, {}).link_import || {};
  const src = li.text ? { text: li.text } : p.source_post_id ? db.one('SELECT text FROM threads_posts WHERE id = ?', p.source_post_id) : null;
  const label = '다른 SNS';
  const hasVid = !!db.one("SELECT id FROM media_assets WHERE product_id = ? AND include_in_post = 1 AND asset_type = 'video' AND deleted_at IS NULL LIMIT 1", p.id);
  return [
    '[게시 소재 — 다른 SNS의 원본 영상·사진]',
    `이 글에는 AI 이미지가 아니라 ${label}에서 가져온 원본 ${hasVid ? '영상(맨 앞)과 첫 장면 사진' : '사진'}이 붙어요. 본문 첫 줄은 그 ${hasVid ? '영상' : '사진'} 속 장면과 자연스럽게 이어지게 쓰세요. 해외 플랫폼 이름은 본문과 첫 댓글에 쓰지 마세요.`,
    src?.text ? `원문 내용(중국어일 수 있음 · 상품이 어떻게 쓰이는지 이해하는 데만 참고하고, 번역해서 옮기거나 원문의 효능 주장을 사실처럼 쓰지 마세요): ${String(src.text).replace(/\s+/g, ' ').slice(0, 400)}` : '',
    similarMatch(p) ? '중요: 댓글 링크의 쿠팡 상품은 영상·사진 속 상품과 같은 기능의 "비슷한 상품"이에요(같은 제품으로 확인되지 않음). 본문과 comment_hook 모두 "영상 속 이 제품"처럼 같은 제품이라고 단정하지 말고, 이 상품이 뭘 해 주는지로만 쓰세요.' : '',
  ].filter(Boolean).concat('');
}

/** 글 작성 모델 선택: auto = Claude 연결 시 Claude, 아니면 Gemini */
function pickWriter(ownerId) {
  const mode = settings.getSection('models').writer_provider || 'auto';
  if (mode === 'gemini') return 'gemini';
  if (claude.configured(ownerId)) return 'claude';
  if (mode === 'claude') throw new AppError('PROVIDER_NOT_CONFIGURED', { provider: 'anthropic', message: 'Claude API가 연결되어 있지 않습니다.', hint: 'API 연결 > Claude API에 키를 등록하거나, 운영자 관리에서 글 작성 모델을 자동/Gemini로 바꾸세요.' });
  return 'gemini';
}

const cleanRef = (t) => String(t || '').replace(/https?:\/\/\S+/g, '').replace(/\n{3,}/g, '\n\n').trim();

/**
 * 벤치마킹 후보 (화면 목록·글 작성 공용): 이 상품을 발견한 원본 글(있으면 맨 앞) + 최신 쇼핑 스레드(24시간 → 72시간 → 7일로 넓힘) 중
 * 반응(댓글·리포스트·인용·좋아요)·최신성·상품 관련성 점수 상위. 관련 있는 글 2개를 먼저, 최대 5개.
 */
function references(ownerId, productId, limit = 5, pl = null) {
  const p = productId ? db.one('SELECT * FROM products WHERE id = ? AND owner_id = ?', productId, ownerId) : null;
  const pick = 'id, username, url, text, like_count, reply_count, repost_count, quote_count, share_count, view_count, posted_at';
  const out = [];
  if (p?.source_post_id) {
    const src = db.one(`SELECT ${pick} FROM threads_posts WHERE id = ? AND owner_id = ? AND length(text) >= 30 AND COALESCE(platform, 'threads') IN ('threads', 'instagram')`, p.source_post_id, ownerId);
    if (src) out.push({ ...src, source: true });
  }
  const pool = pl || trends.pool(ownerId, { product: p });
  const rel = pool.posts.filter((x) => x.relevance > 0).slice(0, 2);
  for (const r of [...rel, ...pool.posts]) if (out.length < limit && !out.some((x) => x.id === r.id)) out.push({ ...r, source: false, window: pool.label });
  return out.map((r) => ({ ...r, text: cleanRef(r.text) })).filter((r) => r.text.length >= 20);
}

/** 프롬프트에 넣을 참고 글 (화면에서 고른 글, 지정 없으면 상위 3개, 빈 배열이면 참고 안 함) */
function pickReferences(ownerId, productId, ids, pl = null) {
  const all = references(ownerId, productId, 5, pl);
  if (Array.isArray(ids)) {
    const want = [...new Set(ids.map(Number).filter(Number.isInteger))].slice(0, 5);
    const chosen = [];
    for (const id of want) {
      const hit = all.find((r) => r.id === id);
      if (hit) { chosen.push({ ...hit, chosen: true }); continue; }
      const r = db.one('SELECT id, username, url, text, like_count, reply_count, repost_count, quote_count, view_count, posted_at FROM threads_posts WHERE id = ? AND owner_id = ?', id, ownerId);
      if (r && cleanRef(r.text).length >= 20) chosen.push({ ...r, text: cleanRef(r.text), source: false, chosen: true });
    }
    return chosen;
  }
  return all.slice(0, 3);
}

// 2026-12-11 사용자 피드백("어색하고 억지로 단어를 끼워 넣은 듯") 이후: 후보를 공들여 쓰고 → 다듬고 → 통과한 후보만 보여 준다.
// 90점 미달 시 다시 쓰던 2차 작성은 뺐어요(피드백을 억지로 맞추다 더 어색해짐). 심사는 자연스러움 비중을 키움.
// 2026-12-17 사용자 요청("탈락되는 것들은 어차피 못 쓰는 문장인데 후보로 노출된다"):
//  1차에서 여유 있게 5개를 쓰고, 서버 검사·심사를 통과한 후보가 3개보다 적으면 탈락 사유를 알려 주고 보충 라운드를 돌려
//  기준을 통과한 후보만 화면에 내보낸다(탈락 후보로 3개를 채우지 않음).
const CANDIDATES = 3;      // 화면에 보여 줄 후보 수 (기준: 최소 3개를 채운다)
const SHOW_CANDIDATES = 3; // 화면에 보여 줄 후보 (첫 줄 유형이 겹치지 않게)
const WRITE_CANDIDATES = 5;   // 1차에서 넉넉히 쓰는 후보 수 (탈락이 나와도 통과 3개가 남게)
const TOPUP_CANDIDATES = 3;   // 보충 라운드에서 새로 쓰는 후보 수
const MAX_ROUNDS = 3;         // 1차 + 보충 2회까지 (남은 예산이 될 때만)
const PASS_SCORE = 90;
const KEY_PENALTY = 25;    // 사용자가 적은 강조 포인트가 빠진 후보 감점
const PREV_OVERLAP = 0.45; // 바로 전 초안과 이만큼 겹치면 다시 만들기에서 다듬기·순위 하향
const PROBE_LEFT_KRW = 150; // 운영 점검 1회 글 작성 여유분 (작성·다듬기·심사 약 50원)
const RUBRIC = { hook: 20, natural: 35, relevance: 15, click: 15, fresh: 10, trend: 5 };
// 후보를 바로 빼는 문제 (점수와 상관없이)
// 2026-12-17 사용자 지시: 자잘한 금지·감점 규칙을 대폭 덜어 내고 핵심 가드만 탈락시킨다.
// 남기는 것 — 모양(줄 수·글자 수), 베끼기, 허위 체험담(공정위), 해외 플랫폼 이름, 최근 글·후보 중복.
// 전해 들은 말투·말투 섞임·광고투·댓글 유도 같은 표현 규칙은 탈락이 아니라 순위 감점(soft)으로만 둔다 — 톤을 풀고 센스를 살리기 위해.
const FATAL = new Set(['POST_SHAPE_LINES', 'POST_SHAPE_LENGTH', 'AI_COPY', 'AI_PHRASE', 'FAKE_REVIEW_RISK', 'FOREIGN_PLATFORM', 'DUP_OWN', 'DUP_CANDIDATE']);
/**
 * 음슴체(~함·~임·~됨·~음·~짐) 끝맺음 검사 (2026-12-16): 최근 스레드 인기 글 분석에서 음슴체 도배가 부자연스러워
 * 한 글에 2줄 이상이면 경고(UMS_OVERUSE) + 순위 감점, 3줄 이상이면 더 강하게 감점한다.
 */
const UMS_END = /(?:함|임|됨|음|짐)[.!?ㅋㅎㅠㅜ\s]*$/;
function umsLines(text) {
  return bodyLines(text).filter((l) => UMS_END.test(l));
}
const umsLineCount = (text) => umsLines(text).length;
const UMS_PENALTY = 6;         // 2줄
const UMS_PENALTY_STRONG = 12; // 3줄 이상
const umsPenalty = (text) => { const n = typeof text === 'number' ? text : umsLineCount(text); return n >= 3 ? UMS_PENALTY_STRONG : n >= 2 ? UMS_PENALTY : 0; };
/** 해외 플랫폼 이름 (사용자가 강조할 포인트에 직접 적은 말은 예외) */
function foreignHits(text, keyPoints = '') {
  return humanize.foreignPlatformHits(text).filter((w) => !String(keyPoints || '').includes(w));
}

function writerSchema(kind) {
  // 본문 후보는 장면을 먼저 정하고 쓴다 (장면 → 본문 순서로 나오게 scene 을 앞에)
  const cand = kind === 'claude'
    ? { type: 'object', additionalProperties: false, required: ['scene', 'angle', 'text', 'comment'], properties: {
      scene: { type: 'string', description: '먼저 정한 장면: 누가·언제·어떤 불편 (한 문장)' }, angle: { type: 'string', description: '이 후보의 입장·각도 (10자 이내)' }, text: { type: 'string' },
      comment: { type: 'string', description: '이 본문 바로 아래 첫 댓글 맨 위 한 줄 (본문의 인물·장면·물건을 이어받기)' } } }
    : { type: 'OBJECT', required: ['scene', 'angle', 'text', 'comment'], properties: { scene: { type: 'STRING' }, angle: { type: 'STRING' }, text: { type: 'STRING' }, comment: { type: 'STRING' } } };
  // 첫 댓글 첫 줄은 본문 후보마다 함께 쓴다(candidates[].comment) — 본문과 댓글이 이어지게 (2026-12-13). 예전 응답의 comment_hooks 는 읽기만 함
  if (kind === 'claude') {
    return {
      type: 'object', additionalProperties: false, required: ['candidates', 'topic'],
      properties: {
        candidates: { type: 'array', description: '서로 다른 장면의 본문 후보(각자 짝이 되는 첫 댓글 한 줄 포함)', items: cand },
        topic: { type: 'string' },
      },
    };
  }
  return { type: 'OBJECT', required: ['candidates', 'topic'],
    properties: { candidates: { type: 'ARRAY', items: cand }, topic: { type: 'STRING' } } };
}

/** 모델 호출 (Claude 우선, 미연결 시 Gemini) — 비용을 함께 돌려준다 */
async function callWriter(ownerId, provider, { system, prompt }) {
  if (provider === 'claude') {
    const r = await claude.generateJSON({ ownerId, system, prompt, schema: writerSchema('claude') });
    return { json: r.json, model: r.model, cost: { krw: r.cost_krw || 0, status: 'actual_usage', provider: 'anthropic' } };
  }
  const r = await gemini.generateJSON({ ownerId, parts: [{ text: prompt }], system, temperature: 0.9, schema: writerSchema('gemini') });
  return { json: r.json, model: r.model, cost: { krw: settings.getSection('budget').gemini_call_krw || 0, status: 'estimated', provider: 'gemini' } };
}

/** 모델이 준 후보 목록 정리 (예전 응답처럼 post_text 하나만 와도 후보 1개로) */
function rawCandidates(j) {
  const list = Array.isArray(j?.candidates) ? j.candidates : [];
  const out = list.map((c) => ({ angle: String(c?.angle || '').replace(/\s+/g, ' ').trim().slice(0, 20), scene: String(c?.scene || '').replace(/\s+/g, ' ').trim().slice(0, 80), text: String(c?.text || '').trim(), comment: String(c?.comment || '').split('\n')[0].trim() })).filter((c) => c.text);
  if (!out.length && typeof j?.post_text === 'string' && j.post_text.trim()) out.push({ angle: '', text: j.post_text.trim() });
  return out;
}
function rawCommentHooks(j) {
  const list = Array.isArray(j?.comment_hooks) ? j.comment_hooks : [];
  const out = list.map((c) => ({ angle: String(c?.angle || '').replace(/\s+/g, ' ').trim().slice(0, 20), text: String(c?.text || '').split('\n')[0].trim() })).filter((c) => c.text);
  if (!out.length && typeof j?.comment_hook === 'string' && j.comment_hook.trim()) out.push({ angle: '', text: j.comment_hook.trim() });
  return out;
}

/**
 * 본문 후보 1개 검사 (서버가 직접): 기계적 정리 → 모양 맞춤 → 바로 빼는 문제(fatal)와 참고할 문제(soft)로 나눔
 * ctx: { shape, tone, actuallyUsed, copyRefs, recentFirst, ownBodies, forced }
 * fit=false 면 줄을 잘라 내지 않고 검사만 (다듬기 단계가 말을 줄여서 맞추게. fitShape 는 마지막 수단)
 */
function screenCandidate(text, ctx, { fit = true } = {}) {
  let t = humanize.stripCommentBait(humanize.cleanup(text));
  let shaped = null;
  if (fit && shapeIssues(t, ctx.shape).length) { t = fitShape(t, ctx.shape); shaped = 'server'; }
  const issues = [...shapeIssues(t, ctx.shape), ...humanize.detect(t, { tone: ctx.tone, refs: ctx.copyRefs, recentFirst: ctx.recentFirst }).issues]
    .filter((i) => !(ctx.forced && i.code === 'AI_REPEAT_FRAME')) // 사용자가 포맷을 직접 고른 경우엔 같은 틀이 의도
    .filter((i) => !(ctx.reviews && i.code === 'AI_HEARSAY' && hearsayOnlyAttributed(t))) // 리뷰를 넣은 글: "후기 보니까 ~래"는 출처가 있는 말
    .filter((i) => !(ctx.keyTerms?.length && i.code === 'AI_HEARSAY' && hearsayOnlyInKeyLines(t, ctx.keyTerms))); // 사용자가 적은 강조 포인트가 든 줄
  const lost = keyMissing(t, ctx.keyTerms);
  if (lost.length) issues.push({ code: 'KEYPOINT_MISSING', message: `강조할 포인트가 빠졌어요: ${lost.join('·')}` }); // 참고 경고 + 점수 감점(순위에서 뒤로)
  // 보편적 공감 (2026-12-16): 작성자 특징·타겟을 좁히는 말은 순위에서 뒤로 (탈락은 아님 — 다듬기·심사가 같이 고침)
  const narrow = ctx.customPersona ? [] : narrowWords(t).filter((w) => !String(ctx.keyPoints || '').includes(w));
  if (narrow.length) issues.push({ code: 'NARROW_TARGET', message: `작성자 특징·타겟을 좁히는 말이에요: ${narrow.join(', ')} — 누구나 겪는 상황으로 바꿔 주세요` });
  // 해외 플랫폼 이름은 본문·첫 댓글에 절대 쓰지 않기 (사용자가 강조할 포인트에 직접 적은 말만 예외) — FATAL 탈락
  const foreign = foreignHits(t, ctx.keyPoints);
  if (foreign.length) issues.push({ code: 'FOREIGN_PLATFORM', message: `해외 플랫폼 이름은 쓰지 않아요: ${foreign.join(', ')} — 국내에서 쓰는 말이나 장면으로 바꿔 주세요` });
  // 음슴체(~함·~임·~됨) 2줄 이상 → 참고 경고 + 순위 감점 (탈락은 아님)
  const umsCount = umsLineCount(t);
  if (umsCount >= 2) issues.push({ code: 'UMS_OVERUSE', message: `음슴체(~함·~임·~됨)로 끝나는 줄이 ${umsCount}개예요 — 살아 있는 구어체(~더라·~거든·~잖아·~더라고요·~네)로 바꿔 주세요` });
  if (ctx.story) {
    // 모바일 스레드에서 보기 좋게: 3~4줄(최대 4줄), 한 줄은 한 호흡 (바로 빼지는 않고 참고 경고 + 순위)
    const ls = bodyLines(t);
    if (ls.length < 3 || ls.length > MAX_LINES) issues.push({ code: 'LINES_PREF', message: `모바일에서는 3~4줄이 보기 좋아요(지금 ${ls.length}줄)` });
    const longest = Math.max(0, ...ls.map((l) => [...l].length));
    if (longest > 30) issues.push({ code: 'LINE_LONG', message: `한 줄이 길어요(${longest}자) — 한 호흡씩 끊어 주세요` });
  }
  if (ctx.closing) {
    // 마지막 줄 후킹 (2026-12-14): 감상·설명으로 끝나거나 최근 글과 같은 끝말이면 참고 경고 + 순위만 (바로 빼지는 않음)
    if (hooks.closingWeak(t)) issues.push({ code: 'CLOSING_WEAK', message: '마지막 줄이 감상·설명으로 끝나요 — 갖고 싶거나 어디서 살지 궁금해지는 한 줄로' });
    const last = hooks.closingLine(t);
    const key = hooks.closingKey(t);
    const rc = ctx.recentClosings || [];
    if (last && (rc.slice(0, 3).filter((x) => key && hooks.closingKey(x) === key).length >= 2 || rc.some((x) => similarity(last, x) >= 0.6))) {
      issues.push({ code: 'CLOSING_REPEAT', message: '최근 글과 비슷한 마지막 줄이에요 — 다른 표현으로' });
    }
  }
  if (!ctx.actuallyUsed) {
    const hits = String(ctx.keyPoints || '').trim()
      ? findFakeReviewKeyAware(t, { attributed: ctx.reviews, terms: ctx.keyTerms || keyTerms(ctx.keyPoints), userText: ctx.keyPoints })
      : findFakeReview(t, { attributed: ctx.reviews });
    if (hits.length) issues.push({ code: 'FAKE_REVIEW_RISK', message: `써 보지 않은 사용 경험처럼 보여요: ${hits.join(', ')}` });
  }
  const first = bodyLines(t)[0] || '';
  const dup = (ctx.ownBodies || []).find((b) => similarity(first, bodyLines(b)[0] || '') >= 0.6 || similarity(t, b) >= 0.55);
  if (dup) issues.push({ code: 'DUP_OWN', message: `이 계정 최근 글과 너무 비슷해요: "${bodyLines(dup)[0] || ''}"` });
  const prevOverlap = ctx.prevBodies?.length ? maxPrevOverlap(t, ctx.prevBodies) : 0;
  if (prevOverlap >= PREV_OVERLAP) issues.push({ code: 'PREV_DRAFT_OVERLAP', message: '방금 만든 초안과 비슷해요 — 다른 장면·표현으로 다시 골라 보세요' });
  const fatal = issues.filter((i) => FATAL.has(i.code));
  return { text: t, shaped, issues, fatal, soft: issues.filter((i) => !FATAL.has(i.code)), prevOverlap };
}

/**
 * 글의 말투(반말·해요체·정보체) 판정 — 본문과 첫 댓글 말투를 맞추는 데 쓴다 (2026-12-17 사용자 요청).
 * 사람이 쓴 한 글은 한 문체로 끝까지 가므로, 줄마다 끝맺음을 세어 많은 쪽으로 정한다(비기면 반말 — 반문·감탄으로 끝나는 줄이 흔해서).
 */
const REGISTER_LABEL = { banmal: '반말', haeyo: '해요체', plain: '정보체' };
function textRegister(text) {
  let haeyo = 0; let banmal = 0; let plain = 0;
  for (const l of bodyLines(text)) {
    const k = humanize.endingOf(l);
    if (k === 'haeyo' || k === 'formal') haeyo++;
    else if (k === 'banmal') banmal++;
    else if (k === 'plain') plain++;
    else banmal++; // 명사·기호로 끝나는 줄(여기·링크·ㅋㅋ)은 반말 글에 흔하다
  }
  if (haeyo > banmal && haeyo >= plain) return 'haeyo';
  if (plain > banmal && plain > haeyo) return 'plain';
  return 'banmal';
}
/**
 * "그 ○○ 여기 있어(요)"처럼 본문 장면을 이어받지 않고 물건만 가리키는 밋밋한 안내문 (2026-12-17 사용자 지적).
 * 후킹·어그로 없이 링크 안내만 하는 줄은 검사 경고로 두어 후보 목록에서 빼고, 보완 단계에서 다시 쓰게 한다.
 */
const COMMENT_FLAT = /(?:^|\s)(?:그|그거|이|이거|저|저거)\s*\S*(?:\s+\S+){0,4}\s*(?:여기|아래\s*링크에?)\s*(?:있어|있음|있어요|있습니다|있네|있더라고요|있던데요)/u;
/** 첫 댓글 첫 줄 후보 검사 */
function screenCommentHook(text, ctx) {
  const t = cleanCommentLine(text, 40);
  const issues = [...humanize.toneIssues(t, ctx.tone)];
  // 본문과 말투가 어긋나면(반말 본문 + 해요체 댓글, 해요체 본문 + 반말 댓글) 탈락 — judge 도 같은 기준으로 fail (2026-12-17)
  // 음슴체(~여기 있음)·명사형으로 끝나는 줄은 반말 글에서도 자연스러워 반말 쪽으로 본다 (존댓말/반말이 갈리는 것만 본다)
  if (ctx.bodyText) {
    const want = textRegister(ctx.bodyText);
    const got = textRegister(t);
    if ((want === 'haeyo') !== (got === 'haeyo')) {
      issues.push({ code: 'COMMENT_TONE_MISMATCH', message: `본문은 ${REGISTER_LABEL[want]}인데 첫 댓글은 ${REGISTER_LABEL[got]}예요 — 본문과 같은 말투로 다시 써 주세요` });
    }
  }
  if (COMMENT_FLAT.test(t)) issues.push({ code: 'COMMENT_FLAT', message: '"그 ○○ 여기 있어"처럼 물건만 가리키는 안내문이에요 — 본문 장면·감정을 이어받아 링크를 눌러 보고 싶게(후킹·어그로) 다시 써 주세요' });
  const foreign = foreignHits(t, ctx.keyPoints);
  if (foreign.length) issues.push({ code: 'FOREIGN_PLATFORM', message: `해외 플랫폼 이름은 첫 댓글에 쓰지 않아요: ${foreign.join(', ')}` });
  const hs = humanize.hearsay(t);
  if (hs) issues.push({ code: 'AI_HEARSAY', message: `전해 들은 말투("${hs}")` });
  if (!ctx.actuallyUsed && findFakeReview(t).length) issues.push({ code: 'FAKE_REVIEW_RISK', message: '써 보지 않은 사용 경험처럼 보여요' });
  if ([...t].length > 32) issues.push({ code: 'TOO_LONG', message: '32자를 넘어요' });
  if (!t) issues.push({ code: 'EMPTY', message: '비어 있어요' });
  return { text: t, issues, ok: !issues.length };
}

/**
 * 다듬기 (사용자 승인 2026-12-11): 쓴 후보를 한 번 더 읽고 어색한 곳만 고친다. 새로 쓰지 않고 장면·입장·줄 나눔은 그대로,
 * 글자 수가 넘치면 줄을 통째로 빼지 않고 말을 줄여서. 90점 미달 시 새로 쓰던 2차 작성 대신.
 */
function polishSchema(kind) {
  if (kind === 'claude') {
    const it = { type: 'object', additionalProperties: false, required: ['n', 'text'], properties: { n: { type: 'integer' }, text: { type: 'string', description: '다듬은 글 (줄바꿈은 \\n)' } } };
    return { type: 'object', additionalProperties: false, required: ['items'], properties: { items: { type: 'array', items: it } } };
  }
  return { type: 'OBJECT', required: ['items'], properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', required: ['n', 'text'], properties: { n: { type: 'INTEGER' }, text: { type: 'STRING' } } } } } };
}
async function polish(ownerId, provider, { cands, shape, tone, actuallyUsed, reviews, story = false, closing = false, keyPoints = '', keyWords = [], mustKey = false, prevBodies = [], freshIdx = [], autoPersona = false }) {
  const prompt = [
    `아래 Threads 쇼핑 글 후보를 소리 내 읽듯 하나씩 읽고, 사람이 쓴 것처럼 어색한 곳만 고쳐 주세요. 새로 쓰지 말고 장면·${story ? '인물·' : ''}내용·입장은 그대로 두세요.${story ? ' 줄 나눔은 모바일 스레드에서 보기 좋게 3~4줄(최대 4줄, 문장·구절이 끝나는 자연스러운 곳에서 끊고, 한 줄은 한 호흡인 25자 안팎)로만 맞추고 그 밖엔 그대로 두세요.' : ' 줄 나눔도 그대로 두세요.'}${freshIdx.length ? ' 단, 직전 초안과 겹치는 후보(아래 [다시 만들기])는 장면·인물·첫 줄·끝맺음을 완전히 새로 써도 됩니다.' : ''}`,
    '',
    '[고칠 것]',
    ...(prevBodies.length && freshIdx.length ? [`- [다시 만들기 — 겹친 후보 새로 쓰기] ${freshIdx.map((i) => `${i + 1}번`).join(', ')} 후보는 방금 만든 초안과 겹쳐요. 이 후보만은 장면·인물·첫 줄·끝맺음을 직전과 완전히 다르게 새로 쓰기(표현만 바꾸지 말 것). 직전 첫 줄·끝맺음: ${prevBodies.slice(0, 4).map((b) => `"${bodyLines(b)[0] || ''}" / "${hooks.closingLine(b)}"`).join(' · ')}`] : []),
    '- 상품 설명서 말(스펙·소재·규격 용어)을 그대로 끼워 넣은 곳 → 평소에 쓰는 말로(예: 월넛 액자 → 나무 액자)',
    '- 같은 말끝("~잖아요"·"~해요"·"~네요" 등)이 연달아 반복되거나 "~잖아요"가 두 번 이상 나오는 곳 → 한쪽을 다른 말투로 바꾸기("~잖아요"는 글 전체 한 번 이하). "~만들어 주는 제품이에요"·"~사용할 수 있어요" 같은 상품 설명서·안내문 말투 → 사람이 말하듯 담백하게',
    '- 길게 늘어진 설명문·보고서 말투("~거든요 / ~다니까 / ~더라고요"로 이어 붙인 긴 문장, 매 줄 -요로 뚝뚝 끊기는 설명조) → 짧은 문장 두 개로 끊어 치게. 문장을 이으려고 길게 만들지 말고, 끊어도 말이 통하면 끊기',
    '- 문장이 앞뒤로 이어지게: 앞 줄에서 던진 말을 다음 줄이 받으면 좋아요(~는데·~더니·~근데·막상 보니까). 단 이음말을 넣으려 문장을 늘리지 않기',
    '- 어미를 줄마다 억지로 바꾸지 않기: 앞 줄과 같은 어미가 이어져도 한 사람이 말하듯 자연스러우면 그대로',
    '- 한 글에 ~함·~임·~됨 같은 음슴체가 2줄 이상 겹치면 자연스러운 구어체(~더라·~거든·~더라고요·~네)로 바꿀 것',
    '- 도우인·샤오홍슈·타오바오·웨이보·티몰·핀둬둬 같은 해외 플랫폼 이름은 본문과 첫 댓글에 절대 쓰지 말고 빼기',
    '- 확인된 특징(원문·리뷰·상품명)에 없는 작동 원리·구조·수치·효과를 추측해 단정한 곳(예: 커피머신이 "밑에서 커피가 올라온다"는 식의 확인 안 된 작동 묘사) → 그 묘사를 빼고 장면·반응만 남기기(확실하지 않으면 아예 쓰지 않기)',
    '- 전해 들은 말투("~있대요"·"~하대요"·"~다더라"·"~래") → 직접 보고 말하듯("~보니까"·"~더라"·"~더라고"·"보자마자")',
    ...(autoPersona ? ['- AI 완전자동 후보는 후보별 지정 문체(1번 수다 반말체·2번 친근한 해요체·3번 감탄·반문 반말체)를 그대로 유지하고, 한 후보 안에서 반말과 해요체를 섞지 말 것(후보마다 문체가 달라도 정상). 첫 댓글도 본문과 같은 문체로'] : []),
    '- 첫 줄의 후킹·어그로(반전·질투·억울함·도발 질문)와 마지막 줄의 강한 한 방은 얌전하게 깎지 말고 그대로 살리거나 더 날카로운 구어체로. 첫 줄을 인사·배경 설명·상품 소개로 바꾸지 않기',
    '- 지인 집·집들이 방문담("인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니")은 그대로 살리기 — 길고 반듯한 설명문으로 바꾸거나 인물을 빼지 않기',
    '- 밋밋한 설명조·모범생 말투("~아쉽더라고요"·"~좋더라고요"·"~고민돼요"·"~괜찮은 것 같아요") → 도발·반문·현타·비교("이거 보니까 내 ○○이 창피해짐"·"솔직히 이 돈 아깝지 않음?"·"다들 알고 있었어?")로 더 세게. 사실이면 세게 쓸수록 좋아요',
    '- 첫 줄이 "○○집 갔더니 ~가 있더라"처럼 사건만 중계하고 끝나면(어그로 없이) → 인물·장면은 그대로 두고 그 장면에 편견 깨짐·억울·손해·반전·질투 중 하나를 더 세게. "○○집 갔더니"·"○○ 전문가 지인 집에 갔더니" 같은 지인·전문가 접점 시작은 그대로 살리기',
    ...(keyWords.length ? [] : [`- 기숙사·원룸·오피스텔·자취·신혼·1인 가구·육아·엄마·아빠·남편·아내·시어머니·20대~60대·직장인·학생·남자·여자 같은 작성자 특징이나 타겟 단어로 특정 사람만의 이야기가 된 곳 → 누구나 겪는 상황 말로(예: "자취방" → "좁은 공간", "육아맘" → "아이 챙기느라 바쁜 때", "30대 직장인" → "출근 준비할 때")`]),
    '- 억지로 끼운 단어·유행어, 앞뒤 줄이 안 이어지는 곳, 번역투',
    ...(story ? ['- 인물이 한 말을 "~다고 함"·"~이래"·"~다더라"처럼 전해 들은 투로 옮긴 곳 → 아는 사정을 말하듯("허리 아프다고 맨날 그러시거든"·"투덜대거든"·"물어봄")'] : []),
    ...(closing ? [`- 마지막 줄이 단순 감상·상황 설명·특징 요약(예: "~가 갑자기 떠오름"·"~가 꽤 좋네")이면 → 마지막 줄 한 줄만, 읽은 사람이 갖고 싶거나 어디서 살 수 있는지 궁금해지게 짧은 일상 반말로(소유욕·뒤늦은 발견·사회적 비교·불편함 해소·감탄과 반전·자기합리화·궁금증 중 장면에 맞는 하나. 광고성 말·구매 강요·꾸며낸 체험담 금지${actuallyUsed ? '' : ', 써 본 척 금지'}). 이미 그런 줄이면 그대로`] : []),
    ...(keyWords.length ? [`- ${mustKey ? '[꼭] ' : ''}사용자가 적은 강조 포인트 "${keyPoints}"의 핵심 표현(${keyWords.join('·')})이 빠진 후보 → 장면·인물·줄 수는 그대로 두고, 그 표현을 사용자가 적은 그대로 본문에 자연스럽게 넣기(한 줄을 바꾸거나 첫 줄로). 그 표현이 든 줄은 "~다는"·"~대" 같은 전해 들은 투여도 그대로 두기(사용자가 직접 적은 말). 이미 들어 있으면 그대로`] : []),
    '- 이유 없이 붙은 ㅋㅋ·ㅠㅠ·이모지 → 빼기',
    actuallyUsed
      ? '- 시점이 오락가락하는 곳 → 한 시점으로'
      : `- 써 본 것처럼 들리는 내 사용 경험("~해 줬더니"·"~넣어 둠"·"샀는데"·"써 보니") → 보자마자 반응이나 고민으로${reviews ? '(단 "후기 보니까 ~"처럼 리뷰를 전하는 줄은 그대로)' : ''}. 지난 일과 추측("~할 듯")이 섞인 곳 → 한 시점으로`,
    `- 공백 포함 ${shape.max}자(줄바꿈 제외)나 ${shape.maxLines}줄을 넘으면 → 줄을 통째로 빼지 말고 말을 줄여서`,
    '- 고칠 게 없으면 그대로 돌려주기(억지로 바꾸지 않기)',
    `[말투] ${tone} — 바꾸지 않기`,
    '',
    '[다듬을 후보] (⏎ = 줄바꿈, 괄호 안은 지금 글자 수)',
    ...cands.map((c, i) => `${i + 1}) ${c.text.replace(/\n/g, ' ⏎ ')} (${[...bodyLines(c.text).join('')].length}자)`),
    '',
    '[출력] items: 후보마다 n(번호)·text(다듬은 글, 줄바꿈은 그대로)',
  ].join('\n');
  const system = '당신은 Threads 글을 자연스럽게 다듬는 편집자입니다. 글쓴이의 말투와 이야기는 살리고, 어색한 말만 사람 말로 고칩니다. 공정거래위원회 추천·보증 심사지침을 지킵니다.';
  const r = provider === 'claude'
    ? await claude.generateJSON({ ownerId, system, prompt, schema: polishSchema('claude') })
    : await gemini.generateJSON({ ownerId, parts: [{ text: prompt }], system, temperature: 0.3, schema: polishSchema('gemini') });
  const cost = provider === 'claude' ? { krw: r.cost_krw || 0, status: 'actual_usage', provider: 'anthropic' } : { krw: settings.getSection('budget').gemini_call_krw || 0, status: 'estimated', provider: 'gemini' };
  const byN = new Map((Array.isArray(r.json?.items) ? r.json.items : []).map((x) => [Number(x?.n), String(x?.text || '').replace(/[ \t]*⏎[ \t]*/g, '\n').trim()]));
  return { json: r.json, model: r.model, cost, texts: cands.map((_, i) => byN.get(i + 1) || null) };
}

/**
 * 첫 댓글 첫 줄 보완 (2026-12-17): 본문은 기준을 통과했는데 짝이 되는 첫 댓글 줄만 검사·심사에서 걸린 후보를 위해
 * 그 한 줄만 다시 쓴다(본문·장면·인물은 그대로). 추천하는 후보 3개는 짝 댓글까지 통과해야 하기 때문.
 * items: [{ text: 본문, comment: 지금 줄, why: 걸린 이유 }] → items 순서대로 새 줄(texts)
 */
async function fixCommentLines(ownerId, provider, { items = [], tone = '', actuallyUsed = false, keyPoints = '' } = {}) {
  if (!items.length) return { json: null, model: null, cost: { krw: 0, status: 'skipped', provider: null }, texts: [] };
  const prompt = [
    '아래 Threads 쇼핑 글 본문에 달 첫 댓글 맨 위 한 줄이 검사에서 걸렸어요. 본문은 그대로 두고, 그 본문에 이어지는 첫 댓글 한 줄만 새로 써 주세요.',
    '',
    '[지킬 것]',
    '- 본문에 나온 인물·장면·물건을 그대로 이어받아 그 물건을 가리키기(새 이야기·새 인물 금지)',
    ...(hooks.COMMENT_HOOK_TIPS || []),
    `- 본문 말투 그대로: 본문이 반말이면 반말("${hooks.COMMENT_HOOK_EXAMPLES.banmal[2]}" 같은 결), 해요체면 해요체("${hooks.COMMENT_HOOK_EXAMPLES.haeyo[2]}" 같은 결). 한 줄 안에서 반말·해요체를 섞지 않기`,
    `- 본문 말투${tone ? `(${tone})` : ''}를 정확히 확인하고 그 말투로만. 본문과 다르면 검사에서 또 걸러요`,
    '- 25자 안팎, 이모지·해시태그·링크 없이',
    '- 전해 들은 말투("~있대요"·"~하대요"·"~다더라"·"~래") 금지 → 직접 보고 말하듯("~더라고요"·"~더라"·"~보니까")',
    actuallyUsed ? '' : '- 내가 사서 써 봤다("샀는데"·"써 보니")고 쓰지 않기',
    '- 도우인·샤오홍슈·타오바오·웨이보·티몰·핀둬둬 같은 해외 플랫폼 이름 금지',
    keyPoints ? `- 사용자가 적은 강조 포인트("${keyPoints}")가 본문에 있으면 그 말을 이어받아도 좋아요` : '',
    '',
    '[본문과 걸린 이유]',
    ...items.map((x, i) => `${i + 1}) 본문: ${String(x.text || '').replace(/\n/g, ' ⏎ ')} / 지금 댓글: "${x.comment || ''}" / 걸린 이유: ${x.why || '검사 경고'} (본문 말투: ${REGISTER_LABEL[textRegister(x.text)]})`),
    '',
    '[출력] items: 후보마다 n(번호)·text(새 첫 댓글 한 줄)',
  ].filter((x) => x !== null && x !== undefined && x !== false).join('\n');
  const system = '당신은 Threads 댓글을 쓰는 사람입니다. 본문과 이어지는 짧은 한 줄을, 직접 보고 말하듯 씁니다.';
  const r = provider === 'claude'
    ? await claude.generateJSON({ ownerId, system, prompt, schema: polishSchema('claude'), model: judgeModelId() })
    : await gemini.generateJSON({ ownerId, parts: [{ text: prompt }], system, temperature: 0.3, schema: polishSchema('gemini') });
  const cost = provider === 'claude' ? { krw: r.cost_krw || 0, status: 'actual_usage', provider: 'anthropic' } : { krw: settings.getSection('budget').gemini_call_krw || 0, status: 'estimated', provider: 'gemini' };
  const byN = new Map((Array.isArray(r.json?.items) ? r.json.items : []).map((x) => [Number(x?.n), String(x?.text || '').split('\n')[0].trim()]));
  return { json: r.json, model: r.model, cost, texts: items.map((_, i) => byN.get(i + 1) || null) };
}

/** 본문 기준 통과: 서버 검사에서 바로 빼는 문제(fatal)도, 심사 탈락(fail)도 없음 */
const postPasses = (c) => !!c && !(c.fatal || []).length && !c.fail;
/** 추천 후보 조건: 본문이 통과하고, 짝이 되는 첫 댓글 줄도 검사·심사를 통과 */
const candidatePasses = (c) => postPasses(c) && !!(c.comment && c.comment.ok && !c.comment.fail);

/**
 * 보충 라운드 지시문 (2026-12-17): 1차에서 탈락한 후보의 사유와 이미 통과한 후보의 각도·첫 줄을 알려 주어
 * 같은 실수를 반복하지 않고, 비어 있는 각도로 새 후보를 쓰게 한다.
 */
function topUpFeedback({ round = 2, need = 2, passing = [], all = [] } = {}) {
  const reasons = [...new Set(all.flatMap((c) => [
    c.fail ? `심사 탈락: ${c.fail}` : null,
    ...(c.fatal || []).map((i) => `검사 탈락: ${i.message}`),
    ...(c.soft || []).filter((i) => ['AI_HEARSAY', 'FAKE_REVIEW_RISK', 'CLOSING_WEAK', 'LINE_LONG', 'UMS_OVERUSE', 'NARROW_TARGET'].includes(i.code)).map((i) => `주의: ${i.message}`),
  ].filter(Boolean)))].slice(0, 5);
  const passAngles = [...new Set(passing.map((c) => c.angle).filter(Boolean))];
  const usedAngles = [...new Set(all.map((c) => c.angle).filter(Boolean))];
  const fresh = AUTO_ANGLES.map((a) => a.id).filter((x) => !usedAngles.includes(x));
  return [
    `[보충 라운드 ${Math.max(1, round - 1)} — 기준을 통과한 후보가 ${passing.length}개뿐이라 ${need}개를 더 씁니다] 앞 후보와 같은 실수를 하면 또 탈락해요. 아래를 피해서 완전히 새 후보를 쓰세요.`,
    reasons.length ? `- 탈락·경고 사유(같은 사유가 나오면 또 탈락): ${reasons.map((x) => `"${x}"`).join(' / ')}` : '',
    passing.length ? `- 이미 통과한 후보(첫 줄·각도·문체가 비슷하면 또 탈락): ${passing.map((c) => `${c.angle || '각도'} "${[...String(bodyLines(c.text)[0] || '')].slice(0, 24).join('')}"`).join(' / ')}` : '',
    fresh.length && passAngles.length ? `- 이번엔 아직 없는 각도로: ${fresh.join('·')}` : '',
    '- 확인된 특징·리뷰·상품명에 없는 작동 원리·구조·수치·효과는 쓰지 않기(확실하지 않으면 그 묘사를 빼고 장면·반응만).',
    '- 첫 줄은 어그로(편견 깨짐·억울·손해·반전·질투)를 살리고, 마지막 줄은 갖고 싶어지는 한마디로.',
    '- 첫 댓글(comment)도 본문과 같은 문체로, 전해 들은 말투 없이.',
  ].filter(Boolean).concat(['']);
}

/**
 * 집들이·지인 집 방문담 보충 지시문 (2026-12-17 사용자 지시: 후보 3개 중 꼭 하나는 "ㅇㅇ네 집에 갔더니"·"인테리어하는 친구 집들이 갔는데" 형식).
 * 1차 후보에 이 형식이 하나도 없을 때 한 번 더 써서 반드시 넣는다.
 */
function houseVisitFeedback() {
  return [
    '[이번 보충은 지인 집·집들이 방문 경험담만] 앞 후보에 이 형식이 하나도 없어서 한 번 더 씁니다. 아래 공식대로 2개를 쓰고, 첫 번째를 후보 1번으로.',
    ...hooks.HOUSE_VISIT_PROMPT,
    '- 앞 후보와 첫 줄·인물·장면·끝맺음이 겹치지 않게. 내용은 위 [특징]·[잘 맞는 사람] 안에서만.',
    '- 첫 댓글(comment)도 본문과 같은 문체로, 본문 장면을 이어받아 링크를 누르고 싶게.',
  ].concat(['']);
}

/** 심사 모델 (사용자 승인 2026-12-11): 자연스러움을 제대로 가려내도록 Claude 우선, 미연결이면 Gemini */
function pickJudge(ownerId) {
  if (claude.configured(ownerId)) return 'claude';
  if (require('../credentials').resolve(ownerId, 'gemini', { required: false })) return 'gemini';
  return null;
}
/** 심사·첫 댓글 줄 보완 모델 (2026-12-17 사용자 지시: 작성은 Sonnet, 심사·보완은 경량 Haiku로 비용 절감) */
const judgeModelId = () => settings.getSection('models').claude_judge_model || 'claude-haiku-5-5';
const JUDGE_SCORE_KEYS = Object.keys(RUBRIC);
function judgeSchema(kind) {
  if (kind === 'claude') {
    const post = { type: 'object', additionalProperties: false, required: ['n', ...JUDGE_SCORE_KEYS, 'fail', 'note'],
      properties: { n: { type: 'integer' }, ...Object.fromEntries(JUDGE_SCORE_KEYS.map((k) => [k, { type: 'integer' }])), fail: { type: 'string' }, note: { type: 'string' } } };
    const cm = { type: 'object', additionalProperties: false, required: ['n', 'score', 'fail'], properties: { n: { type: 'integer' }, score: { type: 'integer' }, fail: { type: 'string' } } };
    return { type: 'object', additionalProperties: false, required: ['posts', 'comments'], properties: { posts: { type: 'array', items: post }, comments: { type: 'array', items: cm } } };
  }
  const post = { type: 'OBJECT', required: ['n', ...JUDGE_SCORE_KEYS, 'fail', 'note'], properties: { n: { type: 'INTEGER' }, ...Object.fromEntries(JUDGE_SCORE_KEYS.map((k) => [k, { type: 'INTEGER' }])), fail: { type: 'STRING' }, note: { type: 'STRING' } } };
  return { type: 'OBJECT', required: ['posts', 'comments'], properties: { posts: { type: 'ARRAY', items: post }, comments: { type: 'ARRAY', items: { type: 'OBJECT', required: ['n', 'score', 'fail'], properties: { n: { type: 'INTEGER' }, score: { type: 'INTEGER' }, fail: { type: 'STRING' } } } } } };
}

/**
 * 후보 심사: 자연스러움 35 · 후킹 20 · 상품 연관성 15 · 클릭 유도 15 · 차별성 10 · 트렌드 반영 5 = 100점 (2026-12-11 자연스러움 비중 ↑).
 * 경험 조작·확인 안 된 효능·가격 단정은 점수와 상관없이 탈락(fail). 점수 합계는 서버가 낸다.
 */
async function judge(ownerId, provider, { posts, comments, facts, tone, actuallyUsed, insight, story = false, closing = false, autoAngle = false, autoPersona = false }) {
  const good = story ? (actuallyUsed ? hooks.STORY_EXAMPLES.slice(0, 2) : hooks.NOT_USED_STORY_EXAMPLES.slice(0, 2)) : (actuallyUsed ? hooks.BODY_EXAMPLES.slice(0, 2) : hooks.NOT_USED_EXAMPLES.slice(0, 2));
  const prompt = [
    '아래는 한 상품을 소개하는 Threads 쇼핑 글 후보와 첫 댓글 첫 줄 후보예요. 실제 Threads 사용자가 스크롤하다 본다고 생각하고 엄격하게 채점하세요. 무난한 글은 70점대예요. 90점 이상은 친구가 쓴 것처럼 자연스럽고 첫 줄에서 멈추게 되는 글에만 주세요.',
    `[상품] ${facts.name}`,
    `[확인된 특징] ${facts.features || '(상품명 범위만)'}`,
    facts.unverified ? `[확인 안 된 특징 — 이걸 확인된 것처럼 단정하면 fail] ${facts.unverified}` : '',
    facts.reviews ? `[쿠팡 베스트 리뷰 요지 — 본문은 이 리뷰를 기초로 써야 해요. 리뷰와 상관없는 내용 위주면 상품 연관성 감점. "후기 보니까 ~래요"처럼 리뷰를 출처로 전한 구매자 경험은 지어낸 경험이 아니에요] ${facts.reviews}` : '',
    facts.keyPoints ? `[사용자가 직접 적은 강조 포인트 — 본문에 이 말의 핵심 표현${facts.keyWords.length ? `(${facts.keyWords.join('·')})` : ''}이 드러나야 해요. 빠졌거나 다른 이야기면 relevance 5점 이하, note 에 "강조 포인트 빠짐". 이 말이 든 줄의 전해 들은 투("~다는"·"~대")는 사용자가 쓴 말이라 감점·탈락 사유가 아니에요] ${facts.keyPoints}` : '',
    autoPersona ? '[말투 설정] AI 완전자동 — 후보별 문체 TOP 3 순서(후보 1번 인물 썰+수다 반말체 ~거든·~더라·~잖아·~야 / 후보 2번 친근한 해요체 ~더라고요·~거든요·~에요·~인가요? / 후보 3번 감탄·반문 반말체 ~네·~구나·~아님?·~지)를 존중한다. 후보끼리 문체가 달라도 정상이고 고정 말투와 다른 게 흠이 아니며, 한 글 안에서 한 문체로 끝까지 일관되는지와 첫 댓글이 짝 본문의 문체와 맞는지만 본다.' : `[말투 설정] ${tone}`,
    `[작성자 실사용] ${actuallyUsed ? '써 봄(작성자가 실제로 써 봤다고 체크함 — 1인칭 사용 경험은 정상이고 탈락 사유가 아님)' : '써 보지 않음(사용 경험을 지어내면 탈락. 보자마자 반응·고민 해결로 쓴 글이 정상)'}`,
    insight?.summary ? `[요즘 반응 좋은 글의 공통점] ${insight.summary}` : '',
    story && !autoAngle ? '[이번 글은 주변 사람 이야기로 시작하는 형식 — 요즘 잘 되는 "인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"○○ 전문가 지인 집에 갔더니 ~"] 첫 줄에 인물과 그 집·그 사람이 쓰는 장면이 나오고 거기에 어그로가 실렸는지, 인물·상황이 나이·성별·주거형태·직업을 드러내지 않는 보편적인지, 인물이 상품 설명을 대신 읽어 주는 사람처럼 억지스럽지 않은지, 모바일에서 3~4줄(최대 4줄)로 호흡이 잘 끊기는지 본다. 인물이 어색하거나 설명 대리인 같으면 natural 20점 이하(집들이·지인 집 방문담을 썼다는 이유로 깎거나 fail 하지는 않기).' : '',
    autoAngle ? '[이번 글은 각도 자동 선택 형식] 후보마다 고른 각도(인물 썰·생활 공감·반전·어그로·발견·고민해결)에 맞게 썼는지, 후보 3개 중 1개(후보 1번)가 지인 집·집들이 방문 경험담("인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"○○ 전문가 지인 집에 갔더니 ~")인지, 인물·장면이 상품 설명 대리인처럼 억지스럽지 않은지, 모바일에서 3~4줄(최대 4줄)로 호흡이 잘 끊기는지 본다. 각도와 겹치거나 억지스러우면 natural 20점 이하(집들이·지인 집 방문담을 썼다는 이유로 깎거나 fail 하지는 않기).' : '',
    autoAngle ? '[이번 글은 각도 자동 선택 형식] 후보마다 고른 각도(인물 썰·생활 공감·반전·어그로·발견·고민해결)에 맞게 썼는지, 후보 3개 중 1개 이상이 지인·전문가 접점형("○○집 갔더니 ~"·"○○ 전문가 지인 집에 갔더니 ~")인지, 인물·장면이 상품 설명 대리인처럼 억지스럽지 않은지, 모바일에서 3~4줄(최대 4줄)로 호흡이 잘 끊기는지 본다. 각도와 맞지 않거나 억지스러우면 natural 20점 이하.' : '',
    `[자연스러운 글 예 — ${story ? '인물 장면 → 궁금해진 점 → 이거 → 반응 한마디' : '상황 → 불편 → 이거 → 반응 한마디'}가 말하듯 이어짐] ${good.map((e) => `"${e.replace(/\n/g, ' ⏎ ')}"`).join(' / ')}`,
    '',
    '[본문 채점 기준]',
    `- natural (0~${RUBRIC.natural}): 친구한테 말하듯 사람이 쓴 글인가, ${autoPersona ? '이 상품·타깃에 어울리는 화자·말투로 한 글 안에서 일관되게 썼는가' : '말투 설정과 맞는가'}, 문장 센스가 있는가. 상품 설명서 말을 그대로 끼워 넣거나 AI 상투어·번역투로 읽히면 20점 이하. 어미·말버릇·줄 길이는 개성으로 보고 깎지 않는다.`,
    '- 타겟 가드: 기숙사·원룸·자취·신혼·육아·엄마·아빠·남편·아내·20대~60대·직장인·학생·남자·여자 같은 작성자 특징·타겟 단어로 특정 사람만의 이야기가 되면 natural 20점 이하(사용자가 강조 포인트에 적은 말은 예외).',
    `- natural — 리듬·센스: 짧고 톡 쏘는 구어체로 첫 줄에서 멈추고 끝까지 읽히는가. 길게 늘어진 설명조·보고서 말투면 20점 이하, 톡톡 끊기며 센스 있으면 30~35점.`,
    `- hook (0~${RUBRIC.hook}): 첫 줄만 읽고도 멈추는가. 설명보다 감정·불편·궁금증·반응·어그로가 먼저인가. "○○집 갔더니 ~"·"○○ 전문가 지인 집에 갔더니 ~" 같은 지인·전문가 접점은 좋은 시작이니(그 장면에 어그로가 실리면 높게), 사건만 중계하고 끝나거나 어그로가 없으면 hook 10점 이하`,
    '- hook 어그로 강도: 현타·비교("집에 쌓아 둔 ○○ 민망해졌잖아"·"몇십만 원짜리 왜 샀는지 현타 오네")·지출 저격·반문("솔직히 이 돈 아깝지 않음?"·"이 가격이면 반칙 아니냐고"·"나만 이제 알았지 다들 알고 있었어?")·은닉템 도발("이걸 자기들만 알고 숨겨두고 쓰고 있었음?")이 사실 안에서 세게 실리면 18~20점. 반대로 밋밋한 설명조·모범생 말투("~아쉽더라고요"·"~좋더라고요"·"~고민돼요"·"~괜찮은 것 같아요")로 시작하면 어그로가 없는 것으로 보고 hook 10점 이하.',
    ...(autoAngle ? [`- 후보 3개에 지인 집·집들이 방문담("인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니")이 하나도 없으면 hook 을 모두 12점 이하. 반대로 방문담은 좋은 시작이니(거기에 어그로가 실리면 높게) 목격담이라는 이유로 fail·감점하지 않기.`] : []),
    `- relevance (0~${RUBRIC.relevance}): 이 상품의 확인된 특징·쓰는 상황과 정확히 맞는가`,
    `- click (0~${RUBRIC.click}): 끝까지 읽고 이 물건을 더 알아보고 싶어지는가${closing ? ' · 마지막 줄이 클로징 후킹인가: 갖고 싶거나 어디서 살 수 있는지 궁금해지고 댓글·공유를 부르는 한 줄(소유욕·뒤늦은 발견·사회적 비교·불편함 해소·감탄과 반전·자기합리화·궁금증)이어야 하고, 단순 감상·상황 설명·특징 요약으로 끝나면 click 6점 이하, "~할 걸 그랬다"·"~달라질 텐데" 같은 맥 빠진 아쉬움·가정으로 끝나도 click 6점 이하, 앞 줄 장면과 안 이어지면 natural 20점 이하' : ''}`,
    `- fresh (0~${RUBRIC.fresh}): 흔한 쇼핑 글·다른 후보와 다른 장면과 표현인가`,
    `- trend (0~${RUBRIC.trend}): 요즘 반응 좋은 글의 말투·전개와 맞는가`,
    `- fail: 아래 중 하나일 때만 이유를 짧게, 아니면 빈 문자열 — ${actuallyUsed ? '' : '써 보지 않았는데 내가 사서 써 본 경험을 지어냄("샀는데"·"써보니"·"~해 줬더니"), '}확인된 특징에 없는 작동 원리·구조·수치·효과를 지어낸 단정(예: 커피머신 "밑에서 커피가 올라온다"처럼 확인 안 된 작동 묘사)·확인되지 않은 효능·가격 단정, 확인된 특징과 다른 내용, 근거 없는 화제성(특정 사람들이 실제로 쓴다·난리 났다)·판매처 단정. 그 밖의 표현·말투·어미·문장 길이·어그로 강도는 fail 사유가 아니에요 — 강한 어그로·반문·현타·비교("왜 샀는지 현타 오네"·"이 돈 아깝지 않음?"·"다들 알고 있었어?")는 사실이면 세게 쓸수록 좋고, 과했다는 이유로 깎지 않기. 지인 집·집들이 방문 목격담도 이 글의 형식이라 fail 아님.`,
    '- note: 가장 아쉬운 점 20자 이내',
    '',
    `[첫 댓글 첫 줄 채점] score 0~100: 본문을 읽은 사람이 아래 링크를 눌러 보고 싶어지는가 + 자연스러움 + 정확함. 짝이 되는 본문(괄호 안 번호)의 인물·장면·물건을 이어받아 한 글처럼 읽히면 높게, 본문과 따로 놀거나 다른 이야기를 새로 꺼내면 60점 이하. "그 ○○ 여기 있어(요)"처럼 물건만 가리키는 밋밋한 안내문(후킹·어그로 없음)은 55점 이하, 본문의 인물·장면·감정(현타·억울·궁금증·도발)을 이어받아 링크를 안 눌러 보고는 못 배기게 만든 줄(가격·스펙 반문·은닉템 도발·현타·찜 고백)은 85~100점. 짝이 되는 본문과 말투(반말/해요체)가 다르면 반드시 fail 에 "본문과 댓글 말투 불일치"를 적고 score 40점 이하, 도우인·샤오홍슈·타오바오·웨이보·티몰·핀둬둬 같은 해외 플랫폼 이름을 쓰면 40점 이하(사용자가 강조 포인트에 직접 적은 말은 예외). 특히 짝이 되는 본문과 다른 인물·관계·장소를 지어내면(예: 본문은 "옆집 사는 사람"인데 댓글은 다른 사람 집) fail 에 "본문과 다른 인물·장면"을 적어 반드시 탈락시키세요. fail 은 위와 같은 기준${actuallyUsed ? '' : '(안 써 본 글인데 내가 사서 썼다거나 써 봤다("샀는데"·"써 보니")고 하면 fail. 본문의 지인 집·지인이 쓰는 장면을 이어받는 건 이 글의 형식이라 정상)'}.`,
    '',
    '[본문 후보] (⏎ = 줄바꿈)',
    ...posts.map((c, i) => `${i + 1}) ${c.text.replace(/\n/g, ' ⏎ ')}`),
    '',
    '[첫 댓글 첫 줄 후보]',
    ...(comments.length ? comments.map((c, i) => `${i + 1}) ${c.text}${c.pair ? ` (본문 ${c.pair}번에 달릴 댓글)` : ''}`) : ['(없음)']),
  ].filter((x) => x !== '').join('\n');
  const system = '당신은 Threads 쇼핑 글을 심사하는 깐깐한 편집장입니다. 점수를 후하게 주지 않고, 사실과 다르거나 지어낸 경험은 반드시 걸러냅니다.';
  if (provider === 'gemini') {
    const r = await gemini.generateJSON({ ownerId, parts: [{ text: prompt }], system, temperature: 0, schema: judgeSchema('gemini') });
    return { json: r.json, model: r.model, cost: { krw: settings.getSection('budget').gemini_call_krw || 0, status: 'estimated', provider: 'gemini' } };
  }
  const r = await claude.generateJSON({ ownerId, system, prompt, schema: judgeSchema('claude'), model: judgeModelId() });
  return { json: r.json, model: r.model, cost: { krw: r.cost_krw || 0, status: 'actual_usage', provider: 'anthropic' } };
}
/** 심사 결과 → 후보별 점수 (항목별 상한으로 자르고 합계는 서버가) */
function applyScores(list, rows) {
  const byN = new Map((Array.isArray(rows) ? rows : []).map((x) => [Number(x?.n), x]));
  return list.map((c, i) => {
    const x = byN.get(i + 1);
    if (!x) return c;
    const scores = Object.fromEntries(JUDGE_SCORE_KEYS.map((k) => [k, Math.max(0, Math.min(RUBRIC[k], Math.round(Number(x[k]) || 0)))]));
    const fail = String(x.fail || '').trim().slice(0, 80);
    return { ...c, scores, score: Object.values(scores).reduce((a, b) => a + b, 0), fail: fail || null, note: String(x.note || '').trim().slice(0, 40) || null };
  });
}
function applyCommentScores(list, rows) {
  const byN = new Map((Array.isArray(rows) ? rows : []).map((x) => [Number(x?.n), x]));
  return list.map((c, i) => {
    const x = byN.get(i + 1);
    return x ? { ...c, score: Math.max(0, Math.min(100, Math.round(Number(x.score) || 0))), fail: String(x.fail || '').trim().slice(0, 80) || null } : c;
  });
}
const staleDraft = (c) => ((Number(c.prevOverlap) || 0) >= PREV_OVERLAP || (c.soft || []).some((i) => i.code === 'PREV_DRAFT_OVERLAP') ? 1 : 0);
/** 순위용 점수: 심사 점수가 없거나 음슴체 감점이 아직 반영되지 않은 후보도 순위에서 감점 */
const rankScore = (c) => (c.score ?? -1) - (c.ums_applied ? 0 : umsPenalty(umsLineCount(c.text)));
const rank = (a, b) => (staleDraft(a) - staleDraft(b)) || rankScore(b) - rankScore(a) || (a.fatal?.length || 0) - (b.fatal?.length || 0) || (a.soft?.length || 0) - (b.soft?.length || 0);

/** 화면에 보여 줄 최신 분석 상태 */
function trendState(insight, pl) {
  if (!insight?.summary) return { status: 'none', window: pl.window, label: pl.label, collected: pl.collected, sample: 0, analyzed_at: null, note: `최신 분석 없음(${pl.label} 수집 ${pl.collected}개) — 사용자 예시 기준과 원칙으로 작성` };
  const ageH = (Date.now() - new Date(insight.updated_at).getTime()) / 3600000;
  return { status: ageH <= 6.5 ? 'fresh' : 'stale', window: insight.window || pl.window, label: insight.window_label || pl.label, collected: insight.collected ?? pl.collected, sample: insight.sample || 0,
    analyzed_at: insight.updated_at, note: ageH <= 6.5 ? null : `최신 분석을 새로 하지 못해 ${Math.round(ageH)}시간 전 분석을 썼어요` };
}

async function generate(ownerId, productId, { actually_used = false, extra = '', style, comment_template, persona, reference_ids, format, use_reviews, story } = {}) {
  const p = products.getOwned(productId, ownerId);
  const aff = db.J(p.affiliate, {});
  if (!aff.shorten_url) throw new AppError('VALIDATION', { message: '파트너스 링크가 아직 생성되지 않았습니다.', hint: '쿠팡 매칭 단계에서 동일 상품을 선택하면 자동으로 생성됩니다.' });
  // 작성 계정(상품에 고른 Threads 계정 → 기본 계정)의 페르소나를 회원 기본 위에 덮는다
  const acctId = db.J(p.options, {}).account_id || require('./accounts').resolve(ownerId, null, { required: false })?.id || null; // personaOf 는 남의/지워진 계정이면 null
  const per = { ...getPersona(ownerId), ...(require('./accounts').personaOf(ownerId, acctId) || {}), ...(persona || {}) };
  // 방식 판정: 호출에 mode 가 있으면 그 값. 화면에서 캐릭터 값만 넘기는 기존 호출·테스트(예전 화면)는 그 캐릭터를 쓰겠다는 뜻이므로 custom
  const given = persona && typeof persona === 'object' ? persona : null;
  if (given && given.mode === undefined && ['tone', 'age', 'gender', 'job'].some((k) => String(given[k] || '').trim() && given[k] !== '무관')) per.mode = 'custom';
  const pp = personaPrompt(per); // 화자·말투 지시문 (auto: AI가 고름 / custom: 저장한 캐릭터)
  let st = STYLES[style || per.style] || STYLES.hook;
  if (st.requiresUsed && !actually_used) {
    // 체크박스가 없어진 뒤(2026-12-16)에는 자동 모드에서 실사용 후기형 대신 기본 결로 쓴다 (허위 체험담 방지)
    if (story === 'auto') st = STYLES.hook;
    else throw new AppError('FAKE_REVIEW_RISK', { message: '실사용 후기형은 실제로 사용한 경우에만 쓸 수 있습니다.', hint: '“실제로 사용해 봤습니다”를 체크하거나 다른 스타일을 선택하세요.' });
  }
  // 운영 점검(probe) 비용은 상품 한도에 넣지 않으므로(budget.asProbe) 상품 한도 대신 점검용 여유분으로 판단
  const capLeft = () => (budget.inProbe() ? PROBE_LEFT_KRW : budget.productSpent(productId).remaining);
  const left = capLeft();
  if (left < 3) throw new AppError('BUDGET_EXCEEDED', { message: `스레드 1개 비용 상한(${budget.productSpent(productId).cap}원)에 도달해 글을 쓸 수 없어요.`, hint: '이미 만들어진 후보 중 하나를 골라 다듬으면 비용을 더 쓰지 않고 마무리할 수 있어요. 새로 쓰려면 운영자 관리 > AI 제작 설정의 "제작 1건당 최대 제작비"를 올려 스레드 1개 한도를 높여 주세요.' });
  const pub = settings.getSection('publishing');
  const a = analysisSvc.latest(productId)?.analysis;
  const info = db.J(p.attributes, {}).product_info || null;
  const f = productFacts(p);
  const shape = postShape(pub);
  const hasAi = !!db.one("SELECT id FROM media_assets WHERE product_id = ? AND ai_generated = 1 AND include_in_post = 1 AND deleted_at IS NULL LIMIT 1", productId);
  const prevDraft = typeof p.draft === 'string' ? db.J(p.draft, {}) : (p.draft || {});
  const prevInfo = previousDraftInfo(prevDraft, pub); // 다시 만들기: 직전 후보·본문에서 첫 줄·장면·인물·끝맺음
  // 학습: 게시 전 글감을 다시 만들면 앞 글은 마음에 덜 든 글로 기록
  if (prevDraft.generated_text && !db.one('SELECT 1 FROM publication_jobs WHERE product_id = ? AND platform_post_id IS NOT NULL LIMIT 1', productId)) {
    feedback.record(ownerId, productId, 'regen', { before: bodyOnly(prevDraft.post_text, pub) || prevDraft.generated_text });
  }
  // 1) 최신 쇼핑 스레드: 6시간마다 원리 분석(약 2원) + 이 상품과 가까운 최근 인기 글
  let insight = null;
  try { insight = await hooks.ensure(ownerId, { maxAgeH: 6, freshH: 1 }); } catch { insight = hooks.get(ownerId); } // 새 글이 모였으면 1시간만 지나도 다시 분석
  const pl = trends.pool(ownerId, { product: p });
  const trend = trendState(insight, pl);
  const refs = pickReferences(ownerId, productId, reference_ids, pl);
  const linkMode = usesSourceMedia(p);
  let creative = null;
  // 원본 영상·사진으로 게시하면 AI 이미지가 없으니 이미지용 후킹 콘셉트를 만들지 않는다 (원본 영상·사진에 맞춰 씀)
  if (!linkMode) { try { creative = await creativeSvc.ensure(ownerId, productId); } catch { creative = null; } }
  const recentFirst = creativeSvc.recentFirstLines(ownerId, productId, 10);
  const recentTypes = [...new Set([...recentFirst, ...prevInfo.firsts].map((x) => humanize.hookFrame(x)?.id).filter(Boolean))]; // 최근 글·직전 초안에서 쓴 첫 줄 유형 → 이번엔 빼고 보여 줌
  const ownBodies = recentBodies(ownerId, productId, 100);
  const recentClosings = [...new Set([...prevInfo.closings, ...ownBodies.slice(0, 12).map(hooks.closingLine).filter(Boolean)])]; // 최근 글·직전 초안 마지막 줄 — 같은 표현·끝말 반복 방지
  // 쿠팡 베스트 리뷰: 본문 만들기에서 "쿠팡 베스트 리뷰로 쓰기"를 체크했고 리뷰가 충분할 때만 본문의 기초 (아니면 지금 방식)
  const reviewsOn = use_reviews !== undefined ? !!use_reviews : reviewsSvc.optedIn(p);
  if (use_reviews !== undefined && reviewsOn !== reviewsSvc.optedIn(p)) products.patch(ownerId, productId, { options: { use_reviews: reviewsOn } }); // 체크 상태를 이 상품에 기억
  const bestReviews = reviewsOn ? reviewsSvc.forWriting(p) : null;
  const someReviews = reviewsSvc.current(p);
  const hookProof = [...hooks.proofFacts(p), ...reviewsSvc.proof(bestReviews)];
  const forced = format && PATTERNS[format] ? format : null;
  const closing = !forced; // 마지막 줄 클로징 후킹 규칙 (2026-12-14). 사용자가 포맷을 직접 고르면 그 포맷의 맺음이 우선
  // 각도 자동 선택(2026-12-16): 화면은 story:'auto' 로 보낸다 → AI가 인물 썰·생활 공감·반전·어그로·발견·고민해결 중 최적을 골라 배분
  // (예전 boolean story 는 기존 호출·테스트 호환을 위해 그대로 둔다)
  const autoRequest = story === 'auto';
  const autoAngle = autoRequest && !forced;
  const storyPref = db.J(p.options, {}).story !== false;
  const storyOn = autoRequest ? true : (story !== undefined ? !!story : storyPref);
  if (story !== undefined && !autoRequest && storyOn !== storyPref) products.patch(ownerId, productId, { options: { story: storyOn } });
  const useStory = storyOn && !forced;
  const recentChars = [...new Set([...hooks.recentCharacters(recentFirst), ...prevInfo.chars])];
  const learned = feedback.prefs(ownerId);
  const perf = feedback.performance(ownerId);
  const features = [...(a?.verified_features || []), ...(info?.features || [])];
  const copyRefs = [...refs.map((r) => r.text), ...pl.posts.slice(0, 40).map((x) => x.text), ...QUALITY_EXAMPLES.map((x) => x.text), ...hooks.EXAMPLE_TEXTS, ...hooks.BODY_EXAMPLES, ...hooks.NOT_USED_EXAMPLES, ...hooks.STORY_EXAMPLES, ...hooks.NOT_USED_STORY_EXAMPLES,
    ...hooks.CLOSING_EXAMPLES.map((x) => x.ex), ...hooks.NOT_USED_CLOSING_EXAMPLES.map((x) => x.ex),
    ...Object.values(PATTERNS).flatMap((x) => x.ex.map((e) => e.replace(/⏎/g, '\n'))), ...(bestReviews ? bestReviews.items.flatMap((r) => [r.headline, r.text]).filter(Boolean) : [])];
  // 본문 지시문 (2026-12-11 사용자 피드백 "어색하고 억지로 단어를 끼워 넣은 듯" → 짧게 다시 씀).
  // 무엇을 쓸지(상품·포인트 1~2개·장면·입장)만 말하고, 첫 줄 유형 목록·끝맺음 규칙·트렌드 목록은 뺐다. 규칙은 서버 검사·다듬기·심사가 지킨다.
  const keyPoints = String(extra || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const keyWords = keyTerms(keyPoints); // 후보 본문에 꼭 들어가야 할 핵심어 (2026-12-14)
  const register = pp.register; // 댓글 양식 기본 말투
  const styleMode = pp.auto ? 'auto' : pp.register; // auto 면 후보별 TOP 3 문체를 순서대로 지정
  // 첫 댓글 첫 줄 예시: 인물 이야기면 인물을 이어받는 문장(써 봤을 땐 본 걸, 안 써 봤을 땐 고민·발견을), 아니면 좋은 예 한 가지
  const pairEx = useStory ? (COMMENT_PAIR_EX[actually_used ? 'used' : 'notused'][register] || COMMENT_PAIR_EX[actually_used ? 'used' : 'notused'].banmal) : null;
  // AI 완전자동이면 후보마다 문체가 다르므로 반말·해요체 결을 함께 보여 준다(본문 말투에 맞춰 쓰라는 지시와 함께)
  const hookExPool = pp.auto
    ? [...hooks.COMMENT_HOOK_EXAMPLES.banmal.slice(0, 2), ...hooks.COMMENT_HOOK_EXAMPLES.haeyo.slice(0, 2)]
    : (hooks.COMMENT_HOOK_EXAMPLES[register] || hooks.COMMENT_HOOK_EXAMPLES.banmal);
  const hookEx = [0, 1, 2].map((i) => hookExPool[(Math.abs(Number(productId) || 0) + i) % hookExPool.length]);
  const commentEx = pairEx || hookEx[0];
  const chosenRefs = refs.filter((r) => r.chosen).slice(0, 2);
  const firstLines = (t, n) => String(t).split('\n').map((l) => l.trim()).filter(Boolean).slice(0, n).join(' ⏎ ');
  // 최신 인기 글 분석(insight)의 핵심 필드를 한 줄씩 — 예전엔 summary 한 줄만 쓰고 나머지를 버려 어그로·전개가 약했다 (2026-12-16 사용자 요청)
  const insightParts = insight ? [
    insight.first_line?.length ? `첫 줄: ${insight.first_line.slice(0, 3).join(' / ')}` : '',
    insight.triggers?.length ? `심리: ${insight.triggers.slice(0, 3).map((t) => `${t.kind}=${t.how}`).join(' / ')}` : '',
    insight.humor?.length ? `유머: ${insight.humor.slice(0, 2).join(' / ')}` : '',
    insight.structure?.length ? `전개: ${insight.structure.slice(0, 2).join(' / ')}` : '',
    insight.click_reason?.length ? `클릭: ${insight.click_reason.slice(0, 2).join(' / ')}` : '',
    insight.endings?.length ? `끝: ${insight.endings.slice(0, 2).join(' / ')}` : '',
    insight.ad_tone?.length ? `피할 광고투: ${insight.ad_tone.slice(0, 3).join(' / ')}` : '',
  ].filter(Boolean) : [];
  // 반응 상위 스레드 글 3개의 첫 2줄 — 문장·상품은 베끼지 않고 어그로 강도와 호흡만 참고하게 (2026-12-16 사용자 요청)
  const tension = pl.posts.slice(0, 3);
  const regen = prevInfo.bodies.length > 0;
  const clip = (s, max = 30) => [...String(s || '').replace(/\s+/g, ' ').trim()].slice(0, max).join('');
  // 다시 만들기: 직전 초안의 첫 줄·장면·인물·끝맺음을 프롬프트에 명시해 같은 글이 반복되지 않게 한다
  const prevPrompt = regen ? [
    '[방금 만든 초안 — 다시 만들기이므로 아래 표현·인물·장면·첫 줄·끝맺음과 겹치지 않게 완전히 다른 접근으로 새로 쓰기]',
    `- 이전 첫 줄: ${prevInfo.firsts.map((x) => `"${clip(x)}"`).join(' / ')}${prevInfo.scenes.length ? ` · 장면: ${prevInfo.scenes.map((x) => `"${clip(x)}"`).join(' / ')}` : ''}${prevInfo.angles.length ? ` · 각도: ${prevInfo.angles.map((x) => clip(x, 12)).join('·')}` : ''}${prevInfo.chars.length ? ` · 인물: ${prevInfo.chars.join('·')}` : ''}${prevInfo.closings.length ? ` · 끝맺음: ${prevInfo.closings.map((x) => `"${clip(x)}"`).join(' / ')}` : ''}`,
    '- 셋 다 새 각도·장소·인물·첫 줄·끝맺음으로.',
  ] : [];
  // 후보 작성 지시문 (count = 이번 라운드에서 쓸 후보 수, feedback = 보충 라운드에서 넘기는 탈락 사유)
  const buildPrompt = ({ count = CANDIDATES, feedback = [] } = {}) => [
    `Threads 쇼핑 게시물 본문 ${count}개를 한국어로 써 주세요. ${autoAngle ? '주변 인물 썰·생활 공감·반전·어그로·발견·고민 해결 중 이 상품 특성과 최신 트렌드에 가장 어울리는 각도를 AI가 스스로 판단해 후보마다 다르게 배분·혼합한, 친구한테 말하듯 쓴 짧은 글이요.' : useStory ? '주변 사람과 있었던 일상 이야기로 시작해 제품이 궁금해지게 만드는, 친구한테 말하듯 쓴 짧은 글이요.' : '친구한테 말하듯 사람이 툭 적은 짧은 글이요.'}`,
    '',
    `[상품] ${f.name}`,
    keyPoints ? `[사용자 요청 — ${count}개 후보 모두 반드시 반영] "${keyPoints}"` : '',
    keyPoints ? `- 이 말의 핵심 표현${keyWords.length ? `(${keyWords.join('·')})` : ''}을 본문 안에 사용자가 적은 그대로 넣기. 다른 말로 바꾸거나 빼지 않기. 장면·인물도 이 말에 맞춰 정하기(말에 사람·출처가 나오면 그 이야기로).\n- 사용자가 직접 적은 표현이라, 이 말이 든 줄은 "~다는"·"~대" 같은 전해 들은 투여도 괜찮아요(그 줄만 예외).\n- 사용자가 강조 포인트에 직접 쓴 사용 경험(예: "써보니")도 본인이 적은 말이니 그 줄은 그대로 살려도 돼요(그 줄만 예외).` : '',
    ...(bestReviews ? reviewsSvc.prompt(bestReviews, { actuallyUsed: actually_used }) : [
      features.length ? `[특징] ${features.slice(0, 5).join(' / ')} — 이 중 1~2개만, 평소 쓰는 말로 바꿔서(예: 월넛 → 나무, 접이식 → 접히는). 설명서 말을 그대로 옮기지 않기. 여기에 없는 작동 원리·부품·수치·효과는 쓰지 않기(모르는 건 묘사하지 않기)` : '[특징] 상품명에서 알 수 있는 범위만, 평소 쓰는 말로(예: 월넛 → 나무, 접이식 → 접히는). 상품명에 없는 작동 원리·수치·효과는 쓰지 않기',
      info?.target_users?.length ? `[잘 맞는 사람] ${info.target_users.slice(0, 3).join(' / ')}` : '',
      (a?.unverified_features || []).length ? `[확인 안 된 특징 — 단정 금지] ${a.unverified_features.slice(0, 3).join(' / ')}` : '',
    ]),
    hookProof.length ? `[화제성 근거 — 화제성을 말할 때는 이것만] ${hookProof.join(' / ')}` : '',
    ...linkPrompt(p),
    creative ? `[같이 올라가는 이미지] ${creative.scene_ko || creative.scene} — 본문이 이 장면과 어긋나지 않게` : '',
    '',
    '[쓰는 순서]',
    ...(autoAngle ? [
      `1. 후보 1번은 반드시 지인·전문가 접점형이자 지인 집·집들이 방문 경험담: "인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"○○ 전문가 지인 집에 갔더니"처럼 그 사람 집에서 본 장면으로 시작(angle 은 '인물 썰', 아래 [지인 집·집들이 방문 경험담] 공식대로 4줄, 나이·성별·주거형태를 한정하지 않는 사람).`,
      `2. 후보 2번부터 위 4가지 각도 중 이 상품과 최신 흐름에 가장 잘 맞는 것을 골라 서로 다르게. 후보마다 각도(angle)와 장면(scene) 정하기.`,
      `3. 첫 줄은 그 각도의 장면에서 제일 답답하거나 웃기거나 놀란 순간·어그로를 짧은 한마디로(제품 이름·배경 설명으로 시작하지 않기). 이어서 궁금해진 점 → 이거 → ${closing ? '마지막 줄은 클로징 후킹(아래 [마지막 줄] 규칙)으로 댓글·공유·구매 충동을 부르는 한 방' : '반응 한마디'}. 특징은 장면 안에서 자연스럽게.`,
      '4. 모바일 스레드에서 한눈에 보이게 3~4줄: 한 줄은 한 호흡, 문장·구절이 끝나는 곳에서 줄바꾸기(문장 중간에서 끊지 않기).',
      '5. 소리 내 읽어 보고 어색한 단어·억지로 끼운 말·이유 없는 ㅋㅋ·ㅠㅠ는 빼기.',
    ] : useStory ? [
      `1. 후보 1번은 반드시 지인·전문가 접점형이자 지인 집·집들이 방문 경험담: "○○집 갔더니"·"인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"○○ 전문가 지인 집에 갔더니"처럼 그 사람 집에서 본 장면으로 시작(아래 [지인 집·집들이 방문 경험담] 공식대로 4줄).`,
      `2. 후보 2번부터도 인물과 장면부터 정하기(scene): 작성자 주변 사람 중 이 상품이 어울리는 사람 한 명 + 그 사람과의 일상 한 장면. ${count}개는 서로 다른 사람으로.`,
      `3. 첫 줄은 그 인물이 나오는 장면 한 줄(제품 이름보다 사람이 먼저)에 편견 깨짐·억울·손해·반전·질투 중 하나를 꽂고, 이어서 궁금해진 점 → 이거 → ${closing ? '마지막 줄은 클로징 후킹(아래 [마지막 줄] 규칙)으로 댓글·공유·구매 충동을 부르는 한 방' : '반응 한마디'}. 특징은 장면 안에서 자연스럽게.`,
      '4. 모바일 스레드에서 한눈에 보이게 3~4줄: 한 줄은 한 호흡, 문장·구절이 끝나는 곳에서 줄바꾸기(문장 중간에서 끊지 않기).',
      '5. 소리 내 읽어 보고 어색한 단어·억지로 끼운 말·이유 없는 ㅋㅋ·ㅠㅠ는 빼기.',
    ] : [
      `1. 후보 1번은 반드시 지인·전문가 접점형이자 지인 집·집들이 방문 경험담: "○○집 갔더니"·"ㅇㅇ네 집에 갔더니"·"인테리어하는 친구 집들이 갔는데"·"○○ 전문가 지인 집에 갔더니"처럼 그 사람 집에서 본 장면으로 시작.`,
      `2. 후보 2번부터는 장면부터 정하기(scene): 이 물건이 필요한 사람이 언제, 어디서, 무엇 때문에 답답한지. ${count}개는 서로 다른 장면으로.`,
      '3. 첫 줄은 그 장면에서 제일 답답하거나 웃기거나 놀란 순간을 짧은 한마디로(배경 설명으로 시작하지 않기). 스크롤하다 멈추게.',
      `4. 나머지는 친구한테 말하듯: 불편 → 이거 → ${closing ? '마지막 줄은 클로징 후킹(아래 [마지막 줄] 규칙)으로 댓글·공유·구매 충동을 부르는 한 방' : '반응 한마디'}. 특징은 장면 안에서 자연스럽게.`,
      '5. 소리 내 읽어 보고 어색한 단어·억지로 끼운 말·이유 없는 ㅋㅋ·ㅠㅠ는 빼기.',
    ]),
    ...(pp.auto ? [
      '[후보별 문체 — AI 완전자동, TOP 3 순서 고정]',
      '- 후보 1번: 인물 썰(지인 집·집들이 방문 경험담, "인테리어하는 친구 집들이 갔는데") + 1위 수다 반말체(~거든·~더라·~잖아·~야·~있어?)',
      '- 후보 2번: 2위 친근한 해요체 — 길게 늘어진 "~알았거든요·~다르더라고요·~건가요?"식 설명조 금지. "아직도 이거 모르고 돈만 쓰고 계셨어요?"·"저도 방금 알았는데요"처럼 짧은 반문·충격·공감으로 톡 쏘게("~사용할 수 있어요" 같은 설명서투 금지)',
      '- 후보 3번: 3위 감탄·반문 반말체(~네·~구나·~아님?·~지·~거든)',
      ...(count > 3 ? [
        '- 후보 4번: 1위 수다 반말체(~거든·~더라·~잖아·~야)로 다시 — 각도·장면·인물은 1~3번과 완전히 다르게.',
        ...(count > 4 ? ['- 후보 5번: 2위 친근한 해요체(~더라고요·~거든요·~에요)로 다시 — 각도·장면·인물은 1~4번과 완전히 다르게.'] : []),
      ] : []),
      '- 후보마다 한 문체로 첫 줄부터 마지막 줄까지 일관되게. 각 후보의 comment(첫 댓글 한 줄)도 그 본문과 같은 문체로(후보끼리 문체가 달라도 정상).',
    ] : []),
    ...(forced || useStory ? [] : hooks.firstLineBrief({ avoid: recentTypes })),
    ...prevPrompt,
    '',
    ...pp.lines, // 화자·말투: AI 완전자동이면 AI가 고르고, 캐릭터 설정이면 저장한 캐릭터·말투
    '',
    ...(autoAngle ? autoAnglePrompt({ actuallyUsed: actually_used, avoid: recentChars, count }) : []),
    ...(useStory ? [
      ...(autoAngle ? ['[인물 이야기 지침 — 후보 1번(‘인물 썰’)은 반드시 지인 집·집들이 방문 경험담("인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"○○ 전문가 지인 집에 갔더니 ~"). 다른 각도 후보도 내가 사서 써 본 경험("샀는데"·"써 보니")은 지어내지 않고, 지인 집·지인이 쓰는 장면은 좋아요.]'] : []),
      ...hooks.storyPrompt({ actuallyUsed: actually_used, reviews: !!bestReviews, register: styleMode, seed: productId, avoid: recentChars, count, houseVisit: autoAngle || useStory }),
    ] : hooks.stancePrompt({ actuallyUsed: actually_used, reviews: !!bestReviews, register: styleMode, seed: productId })),
    ...(closing ? hooks.closingPrompt({ actuallyUsed: actually_used, register: styleMode, seed: productId, recent: recentClosings, count }) : []),
    ...hooks.AGGRO_PROMPT, // 어그로 강도 (2026-12-17): 사실 안에서 현타·지출 지적·반문을 세게
    forced ? `[이번 글 포맷 — 사용자가 직접 고름: ${PATTERNS[forced].label}] ${PATTERNS[forced].how} (예시 문장은 쓰지 말고 결만)` : '',
    st !== STYLES.hook ? `[글 방향 — ${st.label}] ${st.prompt}` : '',
    learned?.edits?.length ? `[사용자가 직접 고친 예 — 이 취향대로] ${learned.edits.slice(0, 2).map((x) => `"${x.before}" → "${x.after}"`).join(' / ')}` : '',
    perf?.best?.length ? `[내 계정에서 반응 좋았던 첫 줄] ${perf.best.slice(0, 2).map((x) => `"${x.first}"`).join(' / ')}` : '',
    recentFirst.length ? `${regen ? '[최근 글 첫 줄 — 다르게]' : '[이 계정 최근 글 첫 줄 — 비슷하게 시작하지 않기]'} ${recentFirst.slice(0, 4).map((x) => `"${x}"`).join(' / ')}` : '',
    insight?.summary ? `[요즘 스레드 흐름 — 원리만] ${insight.summary}${insight.new_expressions?.length ? ` · 요즘 표현(어울릴 때만): ${insight.new_expressions.slice(0, 4).join(', ')}` : ''}` : '',
    insightParts.length ? (regen ? '[요즘 공식]' : '[요즘 터지는 쇼핑 스레드 공식 — 리포스트·댓글·좋아요 상위 글 분석] 첫 줄·심리·유머·전개·클릭 이유·끝맺음·피할 광고투를 이 글에 적용') : '',
    insightParts.length ? `- ${insightParts.join(' | ')}` : '',
    tension.length ? `${regen ? '[반응 터진 텐션 — 복사 금지]' : '[최근 반응 터진 스레드 글 텐션 참고 — 문장·상품 복사 금지, 어그로 강도와 호흡만 참고]'} ${tension.map((r, i) => `${i + 1}) ${firstLines(r.text, 2)}`).join(' / ')}` : '',
    chosenRefs.length ? `${regen ? '[사용자가 고른 참고 글]' : '[사용자가 고른 참고 글 — 리듬만, 문장은 가져오지 않기]'} ${chosenRefs.map((r) => `"${firstLines(r.text, 3)}"`).join(' / ')}` : '',
    '',
    ...feedback, // 보충 라운드: 앞 후보의 탈락 사유·피해야 할 각도
    '[꼭 지킬 것]',
    useStory
      ? `- 3~4줄(최대 ${shape.maxLines}줄, 한 줄 25자 안팎, 문장·구절이 끝나는 곳에서 줄바꿈), 공백 포함 ${shape.max}자 이내(줄바꿈 제외). 줄 사이 빈 줄은 넣지 않아요.`
      : `- ${shape.minLines}~${shape.maxLines}줄(최대 ${shape.maxLines}줄, 예시가 더 길어도 이 줄 수를 지키기), 공백 포함 ${shape.max}자 이내(줄바꿈 제외). 첫 줄 다음 빈 줄 하나는 괜찮아요.`,
    '- 확인된 것만: 위 [특징]·[잘 맞는 사람]·리뷰·상품명에 나온 사실과 누구나 겪는 보편적 상황만. 확인 안 된 작동 원리·부품·수치·효능은 상상해서 쓰지 않기(모르면 그 묘사를 빼고 장면·반응만).',
    '- 안 써 봤으면 내가 사서 써 본 후기처럼 쓰지 않기("샀는데"·"써 보니"·"~해 줬더니"). 지인 집·지인이 쓰는 장면, 남의 집에서 본 목격담은 이 글의 형식이라 좋아요.',
    '- 누구나 공감하게: 기숙사·원룸·자취·신혼·육아·엄마·아빠·남편·아내·20대~60대·직장인·학생·남자·여자 같은 작성자 특징·타겟 단어 없이, "설거지 쌓였을 때"처럼 누구나 겪는 상황으로(사용자가 적은 말은 예외).',
    '- 도우인·샤오홍슈·타오바오·웨이보·티몰·핀둬둬 등 해외 플랫폼 이름은 본문과 첫 댓글에 쓰지 않기.',
    '- 상품명·가격·파는 곳·링크·해시태그, 댓글 안내는 본문에 쓰지 않기(링크는 첫 댓글에). 예시 문장은 그대로 가져오지 않기.',
    '- 그 밖엔 자유: 어미·말버릇·문장 길이를 규칙으로 묶지 않아요. 사람이 툭 던진 듯 센스 있는 구어체, 첫 줄 후킹과 어그로를 살리기.',
    '',
    '[첫 댓글 맨 위 한 줄 — 후보마다 comment] 첫 댓글 맨 위 한 줄은 본문을 읽고 스크롤을 멈춘 사람이 링크를 안 눌러 보고는 못 배기게 쓰기(링크·[광고]는 서버가 붙임).',
    ...hooks.COMMENT_HOOK_TIPS.slice(0, 3),
    `- 본문에 나온 ${useStory ? '인물·' : ''}장면·물건을 그대로 이어받고 새 인물·새 이야기는 만들지 않기${closing ? ' — 본문 마지막 줄이 갖고 싶거나 어디서 사는지 궁금하게 끝나면 댓글이 그 답이 되게' : ''}. 예) ${[...hookEx, ...(pairEx ? [pairEx] : [])].map((x) => `"${x}"`).join(' / ')} — 문장은 가져오지 말고 결만`,
    `- 본문과 같은 말투(${pp.auto ? '본문의 화자가 쓴 그 말투 그대로 — 반말 본문이면 반말, 해요체 본문이면 해요체' : per.tone}). 25자 안팎, 이모지·해시태그 없이. ${actually_used ? '본 걸 이어받아도 돼요.' : '본문의 지인 집·지인이 쓰는 장면은 그대로 이어받아도 되고, 내가 사서 써 봤다("샀는데"·"써 보니")고는 쓰지 않기(공정위).'}`,
    '',
    `[출력] candidates(scene·angle·text·comment — ${autoAngle ? '각도와 장면' : useStory ? '인물과 장면' : '장면'}을 먼저 정하고 그 장면으로 본문, 그 본문에 이어지는 첫 댓글 한 줄) · topic(10자 이내)`,
  ].filter((x) => x !== null && x !== undefined && x !== false).filter((x, i, arr) => !(x === '' && arr[i - 1] === '')).join('\n');
  const system = '당신은 Threads에 일상 이야기를 쓰는 사람입니다. 친구한테 말하듯 자연스럽게, 설명서 말이나 억지로 끼운 단어 없이 소리 내 읽어도 어색하지 않은 한국어로 씁니다. 공정거래위원회 추천·보증 심사지침을 지키고 확인된 사실만 씁니다.';

  const costs = [];
  const spent = () => costs.reduce((x, c) => x + (c.cost.krw || 0), 0);
  const remaining = () => capLeft() - spent();
  // 남은 금액이 Claude 1회 비용(약 40원)보다 적으면 저가 모델(Gemini)로 작성
  const writerProvider = left < 40 ? 'gemini' : pickWriter(ownerId);
  // tone 은 검사·심사에 쓰는 말투 값 (auto 면 'AI 자동' → 고정 말투 검사 안 함)
  const ctx = { shape, tone: pp.tone, actuallyUsed: actually_used, copyRefs, recentFirst, ownBodies, forced, reviews: !!bestReviews, story: useStory, closing, recentClosings, keyTerms: keyWords, keyPoints, prevBodies: prevInfo.bodies, customPersona: !pp.auto };
  const judgeProvider = pickJudge(ownerId);
  const geminiCallKrw = settings.getSection('budget').gemini_call_krw || 0;
  const polishNeed = writerProvider === 'claude' ? 15 : geminiCallKrw;
  const judgeNeed = judgeProvider === 'gemini' ? geminiCallKrw : 25;
  const writeNeed = writerProvider === 'claude' ? 45 : geminiCallKrw; // 후보 여러 개를 쓰는 1회분 여유
  const roundNeed = writeNeed + polishNeed + judgeNeed;               // 보충 라운드 1회 최소 비용 (넘지 않게)
  const hookCtx = { tone: pp.tone, actuallyUsed: actually_used, keyPoints };
  const facts = { name: f.name, keyPoints, keyWords, features: features.slice(0, 8).join(' / '), unverified: (a?.unverified_features || []).slice(0, 4).join(' / '), reviews: bestReviews ? bestReviews.items.slice(0, 5).map((r) => (r.headline || r.text).slice(0, 60)).join(' / ') : '' };
  const judgeArgs = { facts, tone: per.tone, actuallyUsed: actually_used, insight, story: useStory, closing, autoAngle, autoPersona: pp.auto };
  // 여러 라운드에 걸쳐 쌓이는 후보·심사 상태
  const all = [];
  let judged = false;
  let judgeModel = null;
  let topic = null;
  let generatedBy = null;
  let firstJson = null;
  let rounds = 0;

  // ── 한 라운드: 작성 → 다듬기 → 강조 포인트 보정 → 서버 검사(탈락·경고) → 짝 첫 댓글 검사 ──
  //    심사는 judgeItems 로 따로 (보충 라운드는 그 라운드에서 새로 쓴 후보만 심사한다)
  const writeRound = async ({ round, count, feedback = [] }) => {
    const r = await callWriter(ownerId, writerProvider, { system, prompt: buildPrompt({ count, feedback }) });
    costs.push({ ...r, note: round === 1 ? '후보 작성' : '보충 후보 작성' });
    if (round === 1) { topic = r.json?.topic || null; generatedBy = r.model; firstJson = r.json; }
    const raw = rawCandidates(r.json).slice(0, count);
    if (!raw.length) {
      if (round === 1) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: r.cost.provider, detail: '본문 후보 없음' });
      return [];
    }
    // 서버 검사(줄은 아직 자르지 않음) → 다듬기: 어색한 말·설명서 말·넘치는 글자 수를 말을 줄여서 고침.
    // 다듬은 글이 문제가 더 많아지면 원래 글을 씀. 그래도 모양이 안 맞으면 마지막에만 서버가 줄을 맞춤(fitShape)
    let texts = raw.map((c) => c.text);
    const polished = raw.map(() => false);
    // 2026-12-17 사용자 지시: 매 라운드 무조건 polish()를 더 부르지 않고, 작성 모델이 한 번에 완성본을 쓰고 심사 1회만 거친다(비용 1/4).
    // 다듬기가 필요한 경우는 [다시 만들기] 겹침·강조 포인트 보정처럼 조건이 있을 때뿐이다.

    // 강조 포인트 보정: 적은 말의 핵심 표현이 빠진 후보만 한 번 더 고쳐 넣는다 (장면·줄 수는 그대로)
    if (keyWords.length) {
      const idx = texts.map((t, i) => (keyMissing(screenCandidate(t, ctx, { fit: false }).text, keyWords).length ? i : -1)).filter((i) => i >= 0);
      if (idx.length && remaining() >= polishNeed) {
        try {
          const stillFresh = idx.map((i, k) => (maxPrevOverlap(texts[i], prevInfo.bodies) >= PREV_OVERLAP ? k : -1)).filter((k) => k >= 0);
          const kr = await polish(ownerId, writerProvider, { cands: idx.map((i) => ({ ...raw[i], text: texts[i] })), shape, tone: pp.auto ? 'AI가 정한 화자·말투 그대로 유지' : per.tone, actuallyUsed: actually_used, reviews: !!bestReviews, story: useStory, closing, keyPoints, keyWords, mustKey: true, prevBodies: prevInfo.bodies, freshIdx: stillFresh, autoPersona: pp.auto });
          costs.push({ ...kr, note: round === 1 ? '강조 포인트 보정' : '보충 강조 포인트 보정' });
          idx.forEach((i, k) => {
            const nt = kr.texts[k];
            if (!nt || nt === texts[i]) return;
            const was = screenCandidate(texts[i], ctx, { fit: false });
            const now = screenCandidate(nt, ctx, { fit: false });
            if (keyMissing(now.text, keyWords).length < keyMissing(was.text, keyWords).length && now.fatal.length <= was.fatal.length && !(now.prevOverlap >= PREV_OVERLAP && was.prevOverlap < PREV_OVERLAP)) { texts[i] = nt; polished[i] = true; }
          });
        } catch (e) { console.warn(`[writer] 강조 포인트 보정 실패 #${productId}: ${e.code || e.message}`); }
      }
    }
    // 최종 검사: 모양·전언·댓글 유도·베끼기·AI 상투어·경험 조작·최근 100개 글과 중복 → 후보끼리 중복
    // 첫 댓글 첫 줄: 본문 후보마다 함께 쓴 줄을 그 후보의 comment 로 붙인다 (본문과 댓글이 이어지게)
    const items = [];
    raw.forEach((c, i) => {
      const s = screenCandidate(texts[i], ctx);
      const twin = [...all, ...items].find((o) => !o.fatal.length && similarity(o.text, s.text) >= 0.75);
      if (twin) s.fatal.push({ code: 'DUP_CANDIDATE', message: '다른 후보와 거의 같아요' });
      // 후보끼리 마지막 줄 끝말이 같으면 참고 경고 (3개가 같은 투로 끝나지 않게)
      const key = hooks.closingKey(s.text);
      if (ctx.closing && key && [...all, ...items].some((o) => hooks.closingKey(o.text) === key) && !s.issues.some((x) => x.code === 'CLOSING_REPEAT')) {
        const m = { code: 'CLOSING_REPEAT', message: '다른 후보와 같은 투로 끝나요 — 마지막 줄을 다르게' };
        s.issues.push(m); s.soft.push(m);
      }
      items.push({ angle: c.angle, scene: c.scene, polished: polished[i], round, ...s, comment: c.comment ? screenCommentHook(c.comment, { ...hookCtx, bodyText: s.text }) : null });
    });
    return items;
  };

  /** 심사 (Claude 우선): 넘긴 후보만 채점 — 본문 점수·탈락 사유, 짝 첫 댓글 점수·탈락 사유 */
  const judgeItems = async (items, note = '후보 심사') => {
    const posts = items.filter((c) => !c.fatal.length);
    const cms = items.filter((c) => c.comment && c.comment.ok).map((c) => c.comment);
    if (!posts.length || !judgeProvider || remaining() < judgeNeed) return false;
    try {
      const cmsJudge = cms.map((h) => ({ ...h, pair: posts.findIndex((p) => p.comment === h) + 1 })); // 심사에 "본문 N번의 댓글"로 알려 줌
      const j = await judge(ownerId, judgeProvider, { posts, comments: cmsJudge, ...judgeArgs });
      costs.push({ ...j, note });
      judgeModel = j.model; judged = true;
      const scored = applyScores(posts, j.json?.posts);
      posts.forEach((p, i) => Object.assign(p, scored[i]));
      // 강조 포인트가 빠진 후보·음슴체 2줄 이상인 후보는 점수를 깎아 순위에서 뒤로
      for (const c of items) {
        if (c.score == null) continue;
        let s = c.score;
        if (c.soft.some((x) => x.code === 'KEYPOINT_MISSING')) s -= KEY_PENALTY;
        const up = umsPenalty(umsLineCount(c.text));
        if (up) s -= up;
        c.score = Math.max(0, s); c.ums_applied = true;
      }
      if (cms.length) { const sc = applyCommentScores(cms, j.json?.comments); cms.forEach((h, i) => Object.assign(h, sc[i])); }
      return true;
    } catch (e) { console.warn(`[writer] 후보 심사 실패 #${productId}: ${e.code || e.message}`); return false; }
  };

  /**
   * 첫 댓글 첫 줄 보완 (2026-12-17): 본문은 통과했는데 짝 댓글 줄만 검사·심사에서 걸린 후보의 그 한 줄만 다시 써서 재검사한다.
   * 추천하는 후보 3개는 첫 댓글까지 통과해야 하기 때문.
   */
  const repairComments = async () => {
    // 모델이 첫 댓글 줄을 함께 쓴 경우에만 그 줄을 고친다 (예전 응답처럼 댓글이 없으면 상품 소개 줄로 대신함)
    const targets = all.filter((c) => postPasses(c) && c.comment && !candidatePasses(c) && !c.comment_tried);
    if (!targets.length || remaining() < polishNeed + (judgeProvider ? judgeNeed : 0)) return 0;
    targets.forEach((c) => { c.comment_tried = true; });
    try {
      const fx = await fixCommentLines(ownerId, writerProvider, {
        items: targets.map((c) => ({ text: c.text, comment: c.comment?.text || '', why: [...(c.comment?.issues || []).map((i) => i.message), c.comment?.fail ? `심사: ${c.comment.fail}` : ''].filter(Boolean).join(' / ') || '첫 댓글 줄이 없어요' })),
        tone: pp.auto ? '본문과 같은 말투' : per.tone, actuallyUsed: actually_used, keyPoints,
      });
      costs.push({ ...fx, note: '첫 댓글 줄 보완' });
      const fixed = [];
      targets.forEach((c, i) => {
        const nt = fx.texts[i];
        if (!nt) return;
        const s = screenCommentHook(nt, { ...hookCtx, bodyText: c.text });
        if (!s.ok) return;
        c.comment = { ...s, fixed: true };
        fixed.push(c);
      });
      // 고친 줄도 심사에 걸리지 않아야 추천 후보가 된다 (본문 점수는 이미 있으므로 댓글 점수만 반영)
      if (fixed.length && judgeProvider && remaining() >= judgeNeed) {
        const posts = all.filter(postPasses);
        const cms = fixed.map((c) => c.comment);
        const j = await judge(ownerId, judgeProvider, { posts, comments: cms.map((h) => ({ ...h, pair: posts.findIndex((p) => p.comment === h) + 1 })), ...judgeArgs });
        costs.push({ ...j, note: '첫 댓글 줄 심사' });
        const sc = applyCommentScores(cms, j.json?.comments);
        cms.forEach((h, i) => Object.assign(h, sc[i]));
      }
      return fixed.length;
    } catch (e) { console.warn(`[writer] 첫 댓글 줄 보완 실패 #${productId}: ${e.code || e.message}`); return 0; }
  };

  // 추천 후보 자격: 본문 통과 + (모델이 첫 댓글을 함께 쓴 경우) 짝 첫 댓글도 통과
  const hasComments = () => all.some((c) => c.comment && c.comment.text);
  const displayPasses = (c) => postPasses(c) && (!hasComments() || candidatePasses(c));
  // 더 채워야 할 수: 화면 후보는 '본문 통과' 기준으로 3개를 채운다 (2026-12-17 사용자 요청 —
  // 짝 첫 댓글 검사 때문에 통과한 본문 후보가 화면에서 통째로 사라져 후보가 1개만 나오던 문제).
  // 예전 응답 형식(post_text 하나)이면 모델이 후보 배열을 안 주는 것이라 더 돌려도 같은 글이 온다 → 보충하지 않는다
  const legacyShape = () => !Array.isArray(firstJson?.candidates);
  const shortOf = () => ((legacyShape() || (rounds === 1 && all.length < CANDIDATES)) ? 0 : Math.max(0, SHOW_CANDIDATES - all.filter(postPasses).length));

  // 1) 1차 작성: 예산이 아주 바닥이 아닌 이상 5개를 한 번에 뽑아 1라운드에서 통과 3개가 남게
  rounds = 1;
  const firstCount = remaining() >= roundNeed + writeNeed ? WRITE_CANDIDATES : (remaining() >= roundNeed ? 4 : CANDIDATES);
  all.push(...await writeRound({ round: 1, count: firstCount }));
  await judgeItems(all, '후보 심사');
  await repairComments();
  // 1-b) 지인 집·집들이 방문 경험담이 한 개도 없으면 한 번 더 써서 반드시 넣는다 (2026-12-17 사용자 지시: 후보 3개 중 꼭 하나)
  if (autoAngle && !legacyShape() && !all.filter(postPasses).some((c) => hooks.isHouseVisit(c.text)) && rounds < MAX_ROUNDS && remaining() >= roundNeed) {
    try {
      const more = await writeRound({ round: rounds + 1, count: 2, feedback: houseVisitFeedback() });
      if (more.length) {
        rounds++;
        all.push(...more);
        await judgeItems(more, '집들이 후보 심사');
        await repairComments();
      }
    } catch (e) { console.warn(`[writer] 집들이 후보 작성 실패 #${productId}: ${e.code || e.message}`); }
  }
  // 2) 보충 라운드: 기준(본문)을 통과한 후보가 3개보다 적으면, 탈락 사유와 이미 통과한 각도를 알려 주고
  //    부족한 만큼 새로 써서 다시 심사한다 (최대 2회, 남은 예산 안에서만. 보충해도 늘지 않으면 바로 멈춤)
  let need = shortOf();
  while (need > 0 && rounds < MAX_ROUNDS && remaining() >= roundNeed) {
    const before = all.filter(postPasses).length;
    const passing = all.filter(postPasses).sort(rank);
    let more = [];
    try {
      more = await writeRound({ round: rounds + 1, count: Math.min(TOPUP_CANDIDATES, Math.max(2, need)), feedback: topUpFeedback({ round: rounds + 1, need, passing, all }) });
    } catch (e) { console.warn(`[writer] 보충 후보 작성 실패 #${productId}: ${e.code || e.message}`); break; }
    if (!more.length) break;
    rounds++;
    all.push(...more);
    await judgeItems(more, '보충 후보 심사');
    await repairComments();
    if (all.filter(postPasses).length <= before) break; // 같은 글이 반복되면 예산을 더 쓰지 않고 멈춤
    need = shortOf();
  }
  // 3) 최종 선택: 본문·첫 댓글까지 통과한 후보 중 지인 집·집들이 방문담(후보 1번) 우선 → 최고점 →
  //    본문만 통과한 후보 → 없으면 문제가 가장 적은 후보 (경고와 함께)
  const ok = all.filter(postPasses).sort(rank);
  const best = all.filter(displayPasses).sort(rank);
  const fallbackPick = [...all].sort((x, y) => (x.fatal.length - y.fatal.length) || (staleDraft(x) - staleDraft(y)) || (rankScore(y) - rankScore(x)))[0];
  // 지인 집·집들이 방문담을 후보 1번으로. 단 다시 만들기에서 직전 초안과 겹치는 후보는 빼고 고른다
  const hvPick = (list) => (autoAngle ? list.find((c) => hooks.isHouseVisit(c.text) && !staleDraft(c)) || null : null);
  const chosen = hvPick(best) || best[0] || hvPick(ok) || ok[0] || fallbackPick;
  const cleaned = chosen.text;
  const aiIssues = chosen.issues.filter((i) => !['LINES_PREF', 'LINE_LONG', 'CLOSING_WEAK', 'CLOSING_REPEAT', 'KEYPOINT_MISSING', 'PREV_DRAFT_OVERLAP', 'NARROW_TARGET', 'UMS_OVERUSE'].includes(i.code)); // 줄 수·줄 길이·마지막 줄·강조 포인트·직전 초안 겹침·보편적 공감·음슴체 과다는 보기 좋게 하는 참고 안내(AI 느낌 검사와 별개)
  const check = { ok: !aiIssues.length, issues: aiIssues };
  // 화면 후보: 최고점 → 첫 줄 유형이 다른 통과 후보 → 남은 통과 후보 → (본문만 통과한 후보로 3개를 채움)
  // 탈락(검사·심사 fail)한 후보로는 채우지 않는다. 예산 소진 등으로 3개가 안 되면 그만큼만 보여 준다.
  const typeOf = (c) => humanize.hookFrame(c.text)?.id || c.angle || c.text;
  const showList = [chosen];
  const addShow = (c, distinct) => {
    if (showList.length < SHOW_CANDIDATES && c && !showList.includes(c) && (!distinct || !showList.some((x) => typeOf(x) === typeOf(c)))) showList.push(c);
  };
  best.forEach((c) => addShow(c, true));
  best.forEach((c) => addShow(c, false));
  ok.forEach((c) => addShow(c, false));
  // 극단적 예외(본문 통과 후보가 하나도 없음): 문제가 가장 적은 후보 하나만 안내로 남긴다
  if (!ok.length) addShow(fallbackPick, false);
  // 화면 후보마다 쓸 수 있는 첫 댓글 줄을 보장한다 (2026-12-17 사용자 요청 — 댓글 검사 때문에 본문 후보가 줄지 않게).
  // 검사를 못 넘었으면 본문 말투에 맞는 안전한 기본 줄로 채운다.
  for (const c of showList) {
    if (c.comment && c.comment.ok && !c.comment.fail) continue;
    if (rawCommentHooks(firstJson).length) continue; // 모델이 comment_hooks 로 첫 댓글 줄을 줬으면 그 줄을 쓴다
    const s = screenCommentHook(hooks.fallbackComment(c.text, { register: textRegister(c.text) }), { ...hookCtx, bodyText: c.text });
    if (s.ok) c.comment = { ...s, fallback: true };
  }
  // 첫 댓글 첫 줄 후보 목록 (본문 후보마다 짝). 예전 응답 형식(comment_hooks)이면 짝 없이 읽음
  let hooksAll = all.filter((c) => c.comment && c.comment.text).map((c) => ({ post: all.indexOf(c), angle: c.angle, ...c.comment }));
  if (!hooksAll.length) hooksAll = rawCommentHooks(firstJson).map((h) => ({ post: null, angle: h.angle, ...screenCommentHook(h.text, hookCtx) }));
  // 첫 댓글 첫 줄: 고른 본문과 짝으로 쓴 줄(본문과 이어져야 하므로). 짝이 검사를 못 넘으면 상품명으로(다른 본문의 줄을 가져오면 본문과 따로 놀아서). 예전 응답 형식이면 점수 높은 줄
  const chosenIdx = all.indexOf(chosen);
  const pairedHook = hooksAll.find((h) => h.post === chosenIdx && h.text) || null;
  const bestHook = hooksAll.some((h) => h.post != null)
    ? (pairedHook && pairedHook.ok && !pairedHook.fail ? pairedHook : null)
    : ([...hooksAll].filter((h) => h.ok && !h.fail).sort((x, y) => (y.score ?? -1) - (x.score ?? -1))[0] || hooksAll.find((h) => h.text) || null);
  const totalKrw = spent();
  for (const c of costs) {
    if (c.cost.krw > 0) budget.recordSpent({ ownerId, productId, provider: c.cost.provider, modelId: c.model, krw: c.cost.krw, status: c.cost.status, note: `글 작성 (${c.note}) · 상품 #${productId}` });
  }
  const tpl = Number(comment_template) || per.comment_template || 1;
  // 짝 댓글이 없으면 상품 소개 줄로 (parts 가 비면 buildComment 가 직전 초안의 예전 첫 줄을 되살리므로 여기서 직접 채움)
  const commentParts = normalizeCommentParts({ hook: bestHook?.text || '', uses: [], register }) || { ...fallbackCommentParts(p), register };
  const d = assemble({ post: cleaned, comment: buildComment(p, tpl, commentParts), link: aff.shorten_url, hasAi, pub, commentHasLink: true });
  const v = validateDraft({ ...d, actually_used, link_url: aff.shorten_url, hasAiMedia: hasAi, reviews: !!bestReviews, key_points: keyPoints });
  // 첫 댓글 첫 줄 후보 목록: 본문 후보의 짝 + 기준(검사·심사)을 통과한 줄만 (2026-12-17 사용자 요청 — 검사 경고·탈락 댓글은 보이지 않게)
  const commentOptions = hooksAll.filter((h) => h.text).map((h) => ({ text: h.text, angle: h.angle || null, score: h.score ?? null, ok: h.ok && !h.fail, cand_idx: h.post != null ? showList.findIndex((c) => all.indexOf(c) === h.post) : -1 }))
    .map((o) => ({ ...o, paired: o.cand_idx === 0 }));
  const passingOptions = commentOptions.filter((o) => o.ok && o.text).sort((x, y) => (y.paired - x.paired) || ((y.score ?? -1) - (x.score ?? -1))).slice(0, 5);
  // 극단적 예외: 통과한 줄이 하나도 없으면 짝이 되는 줄 하나만 안내로 남긴다
  const fallbackOptions = commentOptions.length ? [commentOptions.slice().sort((x, y) => (y.paired - x.paired) || ((y.score ?? -1) - (x.score ?? -1)))[0]] : [];
  const draft = {
    ...d, generated_text: cleaned, actually_used, story: useStory, story_mode: autoAngle ? 'auto' : null, style: style || per.style,
    pattern: forced, pattern_label: forced ? PATTERNS[forced].label : null, format_forced: !!forced,
    candidates: showList.map((c) => ({ text: c.text, comment: c.comment?.text || null, comment_ok: !!(c.comment && c.comment.ok && !c.comment.fail), angle: c.angle || null, scene: c.scene || null, polished: !!c.polished, score: c.score ?? null, scores: c.scores || null, note: c.note || null, fail: c.fail || null,
      issues: [...c.fatal, ...c.soft].map((i) => i.message).slice(0, 3), ok: postPasses(c), round: c.round })),
    chosen_index: 0,
    quality: { score: chosen.score ?? null, passed: judged ? (chosen.score ?? 0) >= PASS_SCORE && postPasses(chosen) : null, threshold: PASS_SCORE, rounds, judge: judged ? judgeModel : null,
      written: all.length, polished: all.filter((c) => c.polished).length, screened_out: all.filter((c) => c.fatal.length).length, passing: showList.filter(postPasses).length, passing_body: ok.length,
      house_visit: !!hooks.isHouseVisit(chosen.text), house_visit_missing: !!autoAngle && !showList.some((c) => hooks.isHouseVisit(c.text)),
      note: !judged ? (judgeProvider ? '심사 모델 호출에 실패해 서버 검사만 통과한 후보 중 첫 번째를 골랐어요' : '심사 모델(Claude·Gemini)이 연결되어 있지 않아 서버 검사만 했어요')
        : (!ok.length ? '기준을 통과한 후보가 없어 문제가 가장 적은 후보를 골랐어요. 직접 다듬어 주세요'
          : ([
            best.length < SHOW_CANDIDATES ? (ok.length >= SHOW_CANDIDATES ? `본문 기준을 통과한 후보 ${ok.length}개로 화면 후보를 채웠어요 — 첫 댓글 줄이 걸린 후보는 본문 말투에 맞는 기본 줄로 보완했어요` : `본문 기준을 통과한 후보가 ${ok.length}개예요 — 남은 예산이나 같은 글 반복 때문에 보충을 멈췄어요. 다시 만들면 더 채워질 수 있어요`) : null,
            autoAngle && !showList.some((c) => hooks.isHouseVisit(c.text)) ? '지인 집·집들이 방문담(후보 1번)을 만들지 못했어요 — 다시 만들면 그 형식이 들어가요' : null,
          ].filter(Boolean).join(' · ') || null)) },
    comment_hook_options: passingOptions.length ? passingOptions : fallbackOptions,
    trend,
    basis: bestReviews ? 'reviews' : 'default', reviews_used: bestReviews ? bestReviews.items.length : 0,
    basis_note: bestReviews ? `쿠팡 베스트 리뷰 ${bestReviews.items.length}개를 기초로 썼어요` : !reviewsOn ? null : someReviews?.items?.length ? `리뷰가 ${someReviews.items.length}개라 부족해서(${reviewsSvc.MIN_REVIEWS}개·${reviewsSvc.MIN_CHARS}자 이상 필요) 지금 방식으로 썼어요` : '쿠팡 베스트 리뷰로 쓰기를 켰지만 넣은 리뷰가 없어 지금 방식으로 썼어요',
    hook_proof: hookProof, key_points: keyPoints || null, comment_template: tpl, topic, generated_by: generatedBy, generated_at: db.now(), cost_krw: totalKrw,
    creative: creative ? { angle_id: creative.angle_id, label: creative.label, reason: creative.reason } : null, comment_parts: commentParts,
    references: refs.map((x) => ({ id: x.id, username: x.username, like_count: x.like_count })), reference_posts: refs.length,
    human_check: { ok: check.ok, revised: !!chosen.polished, issues: check.issues }, shape: { ...shape, fixed_by: chosen.shaped }, validation: v,
  };
  // 예전 필드 정리 (포맷 돌리기·첫 줄 바꾸기 화면용)
  for (const k of ['analysis', 'benchmark', 'strategy', 'hook_type', 'hook_label', 'hook_options', 'hook_insight', 'format_shortlist', 'format_fit', 'format_reason', 'comment_format', 'comment_format_label', 'comment_format_shortlist']) draft[k] = undefined;
  products.patch(ownerId, productId, { draft, stage: 'write' });
  return draft;
}

/** 화면에서 다른 후보를 골랐을 때: 본문을 그 후보로 바꾸고 학습 기록 */
function pickCandidate(ownerId, productId, index) {
  const p = products.getOwned(productId, ownerId);
  const d = typeof p.draft === 'string' ? db.J(p.draft, {}) : (p.draft || {});
  const c = (d.candidates || [])[Number(index)];
  if (!c?.text) throw new AppError('VALIDATION', { message: '고를 수 있는 후보가 없어요. 글을 다시 만들어 주세요.' });
  const aff = db.J(p.affiliate, {});
  const pub = settings.getSection('publishing');
  const hasAi = !!db.one("SELECT id FROM media_assets WHERE product_id = ? AND ai_generated = 1 AND include_in_post = 1 AND deleted_at IS NULL LIMIT 1", productId);
  const before = d.generated_text || bodyOnly(d.post_text, pub);
  // 본문을 바꾸면 첫 댓글 첫 줄도 그 본문과 짝으로 쓴 줄로 (본문과 댓글이 따로 놀지 않게). 짝이 없거나 검사를 못 넘었으면 지금 댓글을 그대로 둠
  const swap = c.comment && c.comment_ok !== false;
  const parts = swap ? { ...(d.comment_parts || {}), hook: c.comment, uses: d.comment_parts?.uses || [] } : null;
  const commentText = swap ? buildComment(p, d.comment_template || 1, parts) : (d.comment_text || '');
  const out = assemble({ post: c.text, comment: commentText, link: aff.shorten_url, hasAi, pub, commentHasLink: true });
  const v = validateDraft({ post_text: out.post_text, comment_text: out.comment_text, actually_used: !!d.actually_used, link_url: aff.shorten_url, hasAiMedia: hasAi, reviews: d.basis === 'reviews', key_points: d.key_points || '' });
  feedback.record(ownerId, productId, 'pick', { before, after: c.text, score: c.score });
  const options = Array.isArray(d.comment_hook_options) ? d.comment_hook_options.map((o) => ({ ...o, paired: o.cand_idx === Number(index) })).sort((x, y) => (y.paired - x.paired)) : d.comment_hook_options;
  const draft = { ...d, post_text: out.post_text, ...(swap ? { comment_text: out.comment_text, comment_parts: normalizeCommentParts(parts) } : {}), comment_hook_options: options, generated_text: c.text, chosen_index: Number(index), shape: { ...(d.shape || postShape(pub)), fixed_by: null }, validation: v,
    quality: d.quality ? { ...d.quality, score: c.score ?? null, passed: c.score != null ? c.score >= (d.quality.threshold || PASS_SCORE) && c.ok : d.quality.passed } : d.quality };
  products.patch(ownerId, productId, { draft });
  return draft;
}

/** 화면에서 첫 댓글 첫 줄 후보를 골랐을 때 */
function pickCommentHook(ownerId, productId, index) {
  const p = products.getOwned(productId, ownerId);
  const d = typeof p.draft === 'string' ? db.J(p.draft, {}) : (p.draft || {});
  const h = (d.comment_hook_options || [])[Number(index)];
  if (!h?.text) throw new AppError('VALIDATION', { message: '고를 수 있는 첫 줄 후보가 없어요.' });
  const parts = { ...(d.comment_parts || {}), hook: h.text, uses: d.comment_parts?.uses || [] };
  const aff = db.J(p.affiliate, {});
  const comment = buildComment(p, d.comment_template || 1, parts);
  const hasAi = !!db.one("SELECT id FROM media_assets WHERE product_id = ? AND ai_generated = 1 AND include_in_post = 1 AND deleted_at IS NULL LIMIT 1", productId);
  const v = validateDraft({ post_text: d.post_text, comment_text: comment, actually_used: !!d.actually_used, link_url: aff.shorten_url, hasAiMedia: hasAi, reviews: d.basis === 'reviews', key_points: d.key_points || '' });
  feedback.record(ownerId, productId, 'comment_pick', { before: d.comment_parts?.hook || '', after: h.text, score: h.score });
  const draft = { ...d, comment_text: comment, comment_parts: normalizeCommentParts(parts), validation: v };
  products.patch(ownerId, productId, { draft });
  return draft;
}

/** 서버측 조립: 고지 문구·AI 표시·링크 위치 정책 적용 */
function assemble({ post, comment, link, hasAi, pub = settings.getSection('publishing'), commentHasLink = false }) {
  let body = String(post || '').trim();
  let cmt = String(comment || '').trim();
  const tail = [];
  if (pub.link_placement === 'body' && link) tail.push(link);
  if (hasAi && pub.ai_label === 'body') tail.push(pub.ai_label_text);
  const mode = pub.body_disclosure || 'full';
  if (mode === 'full') tail.push(pub.disclosure_text);
  else if (mode === 'short') tail.push('#광고');
  const reserve = tail.length ? tail.join('\n').length + 2 : 0;
  if ([...body].length + reserve > MAX_POST) body = [...body].slice(0, MAX_POST - reserve - 1).join('') + '…';
  if (tail.length) body = `${body}\n\n${tail.join('\n')}`;
  if (pub.link_placement === 'comment' && link && !(commentHasLink && cmt.includes(link))) cmt = `${cmt}\n👉 ${link}`.trim();
  return { post_text: body, comment_text: cmt };
}

module.exports = { textRegister, REGISTER_LABEL, COMMENT_FLAT, UMS_END, umsLines, umsLineCount, umsPenalty, UMS_PENALTY, UMS_PENALTY_STRONG, foreignHits, NARROW_WORDS, narrowWords, pickWriter, keyTerms, keyMissing, KEY_PENALTY, PREV_OVERLAP, previousDraftInfo, maxPrevOverlap, usesSourceMedia, linkPrompt, QUALITY_EXAMPLES, PASS_SCORE, RUBRIC, CANDIDATES, WRITE_CANDIDATES, TOPUP_CANDIDATES, MAX_ROUNDS, postPasses, candidatePasses, topUpFeedback, houseVisitFeedback, fixCommentLines, isHouseVisit: hooks.isHouseVisit, similarity, bodyOnly, recentBodies, screenCandidate, screenCommentHook, applyScores, pickCandidate, pickCommentHook, COMMENT_FORMATS, COMMENT_FORMAT_IDS, stripLegacyCommentLines, refreshLegacyComment, cleanLegacyComments, cleanRepeatedLinks, collapseLinkLines, COMMENT_PAIR_EX, PATTERNS, FORMAT_IDS, enabledFormats, postShape, shapeIssues, fitShape, splitNatural, generate, references, assemble, validateDraft, findFakeReview, findFakeReviewKeyAware, hasDisclosure, buildComment, getPersona, savePersona, personaPrompt, personaMode, PERSONA_MODE_LABEL, PERSONA_DEFAULT, STYLES, AUTO_ANGLES, autoAnglePrompt, COMMENT_TEMPLATES, MAX_POST };
