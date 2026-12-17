'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const { logError } = require('./logs');

/**
 * 최신 쇼핑 스레드 분석 (사용자 설계안 2026-12-08)
 *  - 수집기가 모은 최근 Threads 쇼핑 글(trends.pool: 24시간 → 72시간 → 7일)에서 반응 상위 40개와 하위 글을 비교해
 *    첫 문장·심리·말투·감정·유머·전개·소구·클릭 이유·요즘 표현·피할 광고투·마무리의 "원리"를 뽑는다 (Gemini 1회, 6시간마다).
 *  - 기간·글 수·글자 수 같은 숫자는 서버가 센다. 문장은 옮기지 않는다.
 *  - HOOK_TYPES: 예전에 사용자가 고른 인기 글 6개의 예시 (지금은 베끼기 검사용으로만)
 */
const HOOK_TYPES = {
  wow_reco: {
    label: '감탄 강추형',
    how: '감탄사로 반응부터 터뜨리고 "이건 꼭 챙겨" 같은 강한 한마디 → 누구나 겪는 불편 → "왜 이제 알았지"로 맺기.',
    ex: '와씨 일본 돈키호테 가면 이거 무조건 집어와;;⏎양말 빨래할 때마다 짝 잃어버리고⏎널 때도 하나씩 집는 거 귀찮았는데⏎이런 걸 왜 이제 알았냐고ㅋㅋ',
  },
  misbelief: {
    label: '착각 반전형',
    how: '"○○인 줄 알았는데" 겉모습과 실제 기능의 차이로 놀라게 하고, 구체적인 숫자 하나로 반전을 확인시킨 뒤 쓰임새로 맺기.',
    ex: '와!! 이런거 보면 참 기발하다!!⏎두툼한 매트인 줄 알았는데⏎스위치 켜면 70초만에 완성된다니..!!⏎안 쓸 땐 작게 보관할 수 있어서 더 눈이 가네.',
  },
  trend_proof: {
    label: '화제 증거형',
    how: '"요즘 이게 ○○에서 난리라던데 이유를 알겠네" 처럼 화제성으로 궁금증을 만들고, 왜 인기인지 장면으로 보여준 뒤 결심으로 맺기. [확인된 화제성 근거]가 있을 때만.',
    ex: '요즘 이게 미국에서 품절대란템이라던데⏎이유를 알겠네;;⏎운동 같은 게임이라서 더 좋네⏎우리 집 크리스마스 선물은 너로 정했다!!',
    needsProof: true,
  },
  doubt_q: {
    label: '설마 의문형',
    how: '"이게 접힌다고?"·"이런 건 어떻게 만드는 거야??" 처럼 믿기 어렵다는 짧은 의문으로 시작 → 처음 본 인상과 실제 모습 → 쓰는 장면으로 맺기.',
    ex: '이게 접힌다고?⏎처음엔 그냥 예쁜 인덕션인 줄 알았는데⏎반으로 접히는 거 보고 놀랐잖아ㅋㅋ⏎평소엔 수납장에 넣어두고 요리할 때만 펼치면 끝!!',
  },
  rank_persona: {
    label: '서열·의인화형',
    how: '"요즘 우리집 주방 서열 1위임" 처럼 물건에 순위·역할을 주고 → 구체적인 장면과 숫자 → "원래 같았으면 ~했을 텐데" 전후 대비 → 물건을 사람처럼 칭찬하며 맺기.',
    ex: '요즘 우리집 주방 서열 1위임⏎마늘 한주먹 까는데 1분도 안 걸림 ㄷㄷ⏎원래 같았으면 손 아리고 짜증나서 쌈장만 찍어 먹었을 텐데..⏎얘가 내 손가락 살려줌',
  },
  detail_wow: {
    label: '디테일 감탄형',
    how: '"히야...이런 건 어떻게 만드는 거야??" 감탄 → 가장 눈에 띄는 디테일 하나를 콕 집어 → 자꾸 손이 가는 습관으로 맺기. 디자인·귀여운 상품에 잘 맞음.',
    ex: '히야...이런건 어떻게 만드는 거야??⏎말랑 곰돌이가 숨쉬는 무드등이라니..ㅋㅋㅋ⏎핑크빛 불빛까지 귀염 치사량 아니냐??⏎밤마다 계속 꾹꾹 누르게 된다규',
  },
};
/** 예시 문장 (베끼기 검사용: 예시 문장을 그대로 쓰지 않게) */
const EXAMPLE_TEXTS = Object.values(HOOK_TYPES).map((h) => h.ex.replace(/⏎/g, '\n'));

/**
 * 최근 Threads 쇼핑·살림 인기 글의 실제 반응(댓글·리포스트·공유·좋아요) 분석으로 고른 호응 높은 문체 TOP 3 (2026-12-16).
 * AI 완전자동 글은 후보 1·2·3번을 이 순서대로 배정한다.
 */
const TOP3_STYLES = [
  { id: 'chat_banmal', rank: 1, label: '수다 반말체', sub: '친구 썰·대화체', endings: '~거든·~더라·~잖아·~야·~있어?', how: '친구에게 말 걸듯 생생하게 풀어 댓글·리포스트·공유 반응이 가장 높은 살아 있는 구어체 — 한 사람이 수다 떨 듯 앞 줄을 받아 이어 말하고, 어미를 줄마다 억지로 바꾸지 않기' },
  { id: 'friendly_haeyo', rank: 2, label: '친근한 해요체', sub: '공감·수다 존댓말', endings: '~더라고요·~거든요·~에요·~인가요?', how: '살림·가전·추천 계정에서 신뢰와 저장·댓글 전환이 높은 부드러운 구어체 존댓말. 단 "알았거든요 / 다르더라고요 / 건가요?"처럼 길게 늘어진 설명조는 금지 — "아직도 이거 모르고 돈만 쓰고 계셨어요?"·"저도 방금 알았는데요"처럼 짧은 반문·충격·공감으로 톡 쏘게(설명서투 금지, 어미를 줄마다 억지로 바꾸지 않기)' },
  { id: 'exclaim_banmal', rank: 3, label: '감탄·반문 반말체', sub: '혼잣말·리듬형', endings: '~네·~구나·~아님?·~지·~거든', how: '짧은 감탄과 반문으로 스크롤을 멈추게 하는 담백한 반말체 — 감탄은 살리되 완결 문장 4개를 세로로 쌓지 말고 앞 줄에서 다음 줄로 말하듯 넘기고, 어미를 줄마다 억지로 바꾸지 않기' },
];
const TOP3_PROMPT = '[문체 — AI 완전자동 후보별 TOP 3 순서] ' + TOP3_STYLES.map((x, i) => `후보 ${i + 1}번 ${x.rank}위 ${x.label}(${x.endings})`).join(' · ') + '. 후보마다 한 문체로 첫 줄부터 마지막 줄까지 일관되게 쓰고, 각 후보의 첫 댓글(comment)도 그 본문과 같은 문체로. 후보 사이에 문체가 달라도 정상. 괄호 안 어미는 그 문체의 결을 보여 주는 참고일 뿐, 줄마다 하나씩 골라 쓰는 목록이 아니에요 — 한 사람이 수다 떨 듯 한 톤으로 이어 말하고, 어미를 줄마다 억지로 바꾸지 않기(같은 어미가 이어져도 자연스러움). 무엇보다 짧고 톡 쏘는 리듬 — 길게 늘어진 설명문·보고서 말투 금지.';
/**
 * 문장 연결·끝맺음 지침 (2026-12-17 사용자 요청: "각 문장의 끝부분 맺음과 다음 문장으로 넘어가는 부분이 어색하고 사람이 작성한 것 같은 느낌이 안 들어").
 * 후보가 줄마다 완결된 문장을 하나씩 찍어 내고 어미만(~거야? / ~거네 / ~겠지 / ~아님?) 돌려 쓰는 문제,
 * 매 줄을 "-요"로 똑같이 끊는 설명조(~거든요 / ~보여요 / ~들어와요 / ~몰라요) 문제를 글 쓰는 단계에서 없앤다.
 * (다듬기·심사에도 같은 기준이 들어간다 — writer.polish / writer.judge)
 */
const SENTENCE_FLOW_TIPS = [
  '- 제일 중요한 건 리듬: 한 줄은 한 호흡으로 짧게 끊어 톡 쏘게. 첫 줄에서 멈추고, 마지막 줄에서 웃거나 억울해지게.',
  '- 설명을 늘어놓지 않기: "~거든요 / ~다니까 / ~더라고요"로 이어 붙여 한 문장을 길게 만드는 것보다 짧은 문장 두 개로 끊어 치는 게 스레드에서 더 세요.',
  '- 문장은 앞뒤가 이어지게: 앞 줄에서 던진 말을 다음 줄이 받으면 좋아요("~는데"·"~더니"·"~길래"·"~근데"·"~막상 보니까"·"~알고 보니"·"~심지어"·"~솔직히"). 다만 이음말을 넣으려고 문장을 길게 늘리지는 않기 — 끊어도 말이 통하면 끊기.',
  '- 문어체 접속사("그런데"·"그러므로"·"따라서"·"하지만"·"그러나"·"또한"·"즉") 금지 → 구어체("근데"·"그래서"·"그치만"·"그래서인지")로.',
  '- 밋밋한 추측·설명형 종결("~해 보여요"·"~들어와요"·"~몰라요"·"~모르겠어요"·"~것 같아요"·"~할 수 있을 것 같아요")을 줄마다 늘어놓지 않기 → 실제로 겪거나 본 반응·반문·감탄("~더라"·"~잖아"·"~아님?"·"~구나")으로.',
  '- 어미를 줄마다 억지로 바꾸지 않기: 한 사람이 수다 떨 듯 끝까지 한 톤으로. 앞 줄과 같은 어미가 이어져도 사람 말투면 자연스러워요.',
];
/** 글 쓰는 지시문에 넣는 리듬·문장 연결 블록 (stance·story 공통) */
const SENTENCE_FLOW_BLOCK = ['[리듬 — 짧고 톡 쏘게, 사람이 이어 말하듯] 4줄이 늘어진 설명문이나 따로 노는 독립 문장 4개가 되지 않게.', ...SENTENCE_FLOW_TIPS];

/**
 * 잘 되는 첫 줄 유형 (사용자가 고른 실제 첫 줄 22개, 2026-12-10).
 * 예시 문장을 그대로 쓰는 게 아니라 "왜 멈추게 되는지(why)"와 틀(tpl)을 이 상품에 맞게 바꿔 쓰고, 최신 흐름 분석과 함께 고른다.
 * id 는 humanize.HOOK_FRAMES 와 같음 → 내 계정에서 유형별 반응 집계·최근에 쓴 유형 반복 방지.
 *  - used: 써 본 경험이 들어가는 틀 → 써 보지 않았으면 alt 처럼 앞으로의 일·상상으로 (공정위 추천·보증 심사지침)
 *  - proof: 집단이 실제로 쓴다·난리 났다는 주장 → [화제성 근거]가 없으면 alt 처럼 단정하지 않기
 */
const FIRST_LINE_HOOKS = [
  { id: 'maker', label: '만든 사람 소환', why: '제품 대신 만든 사람을 탓하거나 칭찬해 광고 티 없이 감탄', tpl: '이거 만든 사람 잡아와요 ⏎ (이유) / 이거 ○○가 만든 게 분명해요', ex: ['이거 만든 사람 잡아와요 ⏎ 통장 털리게 생겼으니까!', '이거 천재가 만든게 분명해요.'] },
  { id: 'reverse_warn', label: '반어 경고', why: '말리는 척해서 궁금하게, 실은 너무 좋아하거나 상품이 대신해 줘서', tpl: '○○에게 절대 보여주지 마세요 / ○○ 절대 가지 마세요', ex: ['우리집 강아지에게 절대 보여주지마세요!', '네일샵 절대 가지 마세요'] },
  { id: 'third_party', label: '주변 사람 반응', why: '가족·집주인 같은 다른 사람의 의외의 반응으로 간접 증명', tpl: '○○가 이거 자꾸 ~래요', ex: ['집주인이 이거 자꾸 팔고 가래요.'], used: true, alt: '"집주인이 보면 팔고 가라고 할 듯"' },
  { id: 'gift', label: '선물·시즌 지정', why: '시즌이나 받을 사람을 콕 집어 선물 고민에 답', tpl: '산타할아버지 올해는 이거에요 / ○○ 좋아하는 ○○에게 최고의 선물', ex: ['산타할아버지 올해는 이거에요!!', '게임 좋아하는 남편에게 최고의 선물'] },
  { id: 'insider', label: '아는 사람들의 이유·정체', why: '직업·집사·엄마들처럼 특정 사람들만 아는 이유·정체', tpl: '○○들이 이 ○○만 찾는 이유 / ○○들 사이에서 난리 난 ○○의 정체', ex: ['승무원들이 이 우산만 공구하는 이유', '집사들 사이에서 난리 난 고양이 중독템의 정체'], proof: true, alt: '"하루 종일 서 있는 사람이라면 좋아할 이유"' },
  { id: 'mission', label: '장소 미션', why: '자주 가는 장소와 할 일을 콕 집어 나한테 하는 말처럼', tpl: '○○에서 이거 보이면 무조건 집어 오세요 / ○○ 가시는 분들 이거 꼭 보세요', ex: ['마트에서 이거 보이면 무조건 사오세요!', '주말에 코스트코 가시는 분들 이거 꼭 보세요'], note: '매장 이름은 거기서 판다는 근거가 있을 때만, 없으면 "장 보러 가기 전에"처럼 상황으로' },
  { id: 'our_way', label: '우리집 방식·정답 제시', why: '새 방식·정답을 짧게 선언해 따라 하고 싶게', tpl: '요새는 ○○ 대신 이거 / ○○는 이게 정답 / 우리 ○○은 ○○ 이렇게 해요', ex: ['우리 아이들은 책 이렇게 읽어요', '요새는 벨트 대신 이거', '좁은 집 인테리어는 이게 정답!'], used: true, alt: '"요새는 ○○ 대신 이거"·"○○는 이게 정답" 쪽으로("우리 ○○은 이렇게"는 빼기)' },
  { id: 'found', label: '왜 아무도 안 알려줬어', why: '나만 몰랐다는 억울함', tpl: '이거 왜 아무도 안 알려준 거죠?!', ex: ['이거 왜 아무도 안알려준거죠?!'] },
  { id: 'pain', label: '불편 고백', why: '누구나 겪는 아깝고 귀찮은 순간을 말줄임으로 꺼내 공감부터', tpl: '○○하는 시간이 제일 아까웠는데..', ex: ['머리 말리는 시간이 제일 아까웠는데..'] },
  { id: 'misbelief', label: '착각 반전', why: '겉모습과 정체가 달라 "응??" 하게', tpl: '응?? 이 ○○한 게 ○○라고요? / ○○인 줄 알았는데 아니었어요', ex: ['응?? 이 얇은게 자동차 키라고요?', '휴대폰인줄 알았는데 아니었어요'] },
  { id: 'replace', label: '과감한 정리·갈아타기', why: '쓰던 걸 버렸다는 과감한 선언으로 "뭐길래?"', tpl: '○○ 다 갖다 버렸어요', ex: ['보조배터리 다 갖다 버렸어요'], used: true, alt: '"보조배터리 다 갖다 버리게 생겼어요"' },
  { id: 'fantasy', label: '순간 변신·상상', why: '쓰는 순간의 기분을 과장된 상상으로 그려 웃기고 갖고 싶게', tpl: '○○하는 순간 내가 ○○가 됨', ex: ['차에서 내리는 순간 내가 디즈니 공주가 됨'], used: true, alt: '"이거면 차에서 내리는 순간 디즈니 공주 될 듯"' },
  { id: 'new_habit', label: '새로 생긴 재미·습관', why: '상품 덕에 생긴 새 재미·습관', tpl: '이 재미 때문에 ○○ 시작해요', ex: ['이 재미 때문에 지폐 모으기 시작해요'], used: true, alt: '"이 재미면 지폐 모으기 시작하게 될 듯"' },
  { id: 'simple_easy', label: '한 줄 편해짐', why: '"이거 하나로" 단순한 변화 선언', tpl: '이거 하나로 완전 편해졌어요', ex: ['이거 하나로 완전 편해졌어요'], used: true, alt: '"이거 하나면 완전 편해질 듯"' },
];
/**
 * 잘 되는 쇼핑글 본문 6개 (2026-12-16 개편: 최근 Threads 인기 글 반응 분석 기반 TOP 3 문체를 1→2→3 순서로 고르게 배치).
 * 말투: 1위 수다 반말체(~거든·~더라·~잖아·~야) / 2위 친근한 해요체(~더라고요·~거든요·~에요) / 3위 감탄·반문 반말체(~네·~구나·~지).
 * 음슴체(~함·~임·~됨) 도배는 걷어 냈다. 구성(상황 → 문제 → "이거" → 바로 보인 반응 → 한마디·질문), 리듬(짧은 줄 4개)만 참고.
 * 문장은 copyRefs 로 막고(12자 이상 그대로 옮기면 탈락), 써 보지 않은 상품은 "이거" 다음을 앞으로의 일로 바꿔 쓴다.
 */
const BODY_EXAMPLES = [
  // 1위 수다 반말체 — "~는데 → ~더니"로 앞 줄에서 다음 줄로 넘어가는 예
  '조카들 놀러 왔는데\n놀아 주느라 다 지쳐 있더라\n빨대 끝 잘라 이거 묻혀 줬더니\n꽃 도장 찍느라 조용해졌어',
  // 2위 친근한 해요체 — 같은 어미가 이어져도 한 사람이 말하듯
  '애들 양치할 때마다 실랑이죠\n입 벌리라고 하면 더 꽉 다물더라고요\n그래서 이걸 살짝 끼워 주니까\n어금니 안쪽까지 훤히 보이더라고요',
  // 3위 감탄·반문 반말체
  '선물 포장할 때 리본만 묶으면\n갑자기 초딩 작품 되잖아\n이 리본 만드는 게 이렇게 쉬웠구나\n손가락만 있으면 되네',
  // 1위 수다 반말체 — "그래서"로 앞 줄을 받아 이어 감
  '휴지가 맨날 굴러다니더라\n그래서 이거 끼워서 정리했거든\n볼 때마다 너무 귀엽잖아\n휴지 쟁여두는 재미까지 생겨',
  // 2위 친근한 해요체 — "~니까"로 끊지 않고 다음 줄에서 풀기
  '설거지 끝내고 나면 늘 아쉽죠\n수세미 둘 곳이 없잖아요\n수도꼭지에 걸어 두니까\n물받침까지 있어서 깔끔하더라고요',
  // 3위 감탄·반문 반말체
  '수세미가 늘 축축하게 젖어 있네\n싱크대 구석에 던져 두니까\n수도꼭지에 걸어 두면 끝이구나\n물받침까지 있는 건 반칙 아님?',
];
/**
 * 안 써 본 상품용 본문 예시 3개 (2026-12-16 TOP 3 문체 순서: 수다 반말체 → 친근한 해요체 → 감탄·반문 반말체).
 * 사용자 예시의 말투·리듬을 살려 "발견·고민 해결" 입장으로 바꾼 것.
 */
const NOT_USED_EXAMPLES = [
  // 1위 수다 반말체
  '친구 집 현관에서 본 게 있거든\n신발이 다 위로 올라가 있더라\n우리 집만 왜 이랬나 싶었어\n이번 주말에 찾아보려고',
  // 2위 친근한 해요체 — "~보니까"로 앞 줄을 다음 줄에 잇기
  '정리 잘하는 친구 집에 가 보니까\n선반마다 깔개가 깔려 있더라고요\n저는 3년 동안 닦기만 했거든요\n이건 하나 사 둬야겠어요',
  // 3위 감탄·반문 반말체 — "보니까 → ~더라 → ~구나"로 이어 말하기
  '같은 동네 지인이 쓰는 걸 보니까\n설거지가 금방 끝나더라\n나는 아직도 손으로 헹구구나\n이건 진짜 하나 들여야겠지?',
];
/**
 * 작성자 입장 + 본문 예시 (써 봄 → 사용자 예시 2개 / 안 써 봄 → 발견·고민 해결 입장과 그 예시 2개).
 * 한 글 안에서는 한 입장만: "넣어둠(한 일)" + "볼 듯(할 일)"처럼 섞이면 어색하다.
 */
function stancePrompt({ actuallyUsed = false, reviews = false, register = 'banmal', seed = 0 } = {}) {
  const auto = register === 'auto';
  const pool = actuallyUsed ? BODY_EXAMPLES : NOT_USED_EXAMPLES;
  const start = Math.abs(Number(seed) || 0) % pool.length;
  const pick = [pool[start], pool[(start + 1) % pool.length]];
  const ex = [
    `[${actuallyUsed ? '사용자가 고른 잘 되는 본문' : '안 써 봤을 때 잘 되는 본문'} — ${register === 'banmal' ? '말투·리듬·입장' : auto ? '리듬·문체·입장만(아래 후보별 TOP 3 문체 순서대로)' : '리듬·입장만(말투는 [작성자] 설정대로)'}만 느끼고 문장·표현은 가져오지 않기]`,
    ...pick.map((e, i) => `[예시 ${i + 1}] ${e.split('\n').join(' ⏎ ')}`),
  ];
  if (actuallyUsed) {
    return [...(auto ? [TOP3_PROMPT] : []), '[작성자가 실제로 써 봤어요] 겪은 일을 친구한테 말하듯 1인칭으로 써요(예: "~해 줬더니 ~더라"). 기간·횟수 같은 숫자는 강조 포인트에 적힌 것만. 예시 속 가족·아이 이야기는 말투만 참고하고, 이번 글은 나이·성별·주거형태·가족구성을 드러내지 않는 보편적인 상황으로 써요.', ...SENTENCE_FLOW_BLOCK, ...ex, ''];
  }
  return [
    ...(auto ? [TOP3_PROMPT] : []),
    '[작성자는 아직 안 써 봤어요 — 공정위 추천·보증 심사지침] 산 것·써 본 것처럼 쓰지 않아요("샀는데"·"써 보니"·"~해 줬더니"·"~넣어 둠" 금지). 장면에 맞는 입장 하나를 골라 한 글 안에서는 그 입장 그대로:',
    '- 발견: 내가 겪는 불편 → "이런 게 있었네"·"보자마자 찜함"',
    '- 고민 해결: 선물·준비 고민 → "이걸로 정함"·"장바구니 직행"',
    reviews ? '- 후기: "후기 보니까 ~더라"처럼 리뷰를 읽은 반응' : '',
    '- "~할 듯"·"~겠다" 같은 추측은 한 글에 한 번까지만.',
    '- 예시 속 가족·아이 이야기는 말투·리듬만 참고하고, 이번 글은 나이·성별·주거형태·가족구성을 드러내지 않는 보편적인 상황으로.',
    ...SENTENCE_FLOW_BLOCK,
    ...ex,
  ].filter(Boolean).concat(['']);
}
/**
 * 인물 에피소드 (2026-12-13 사용자 요청): 제품보다 주변 사람(친구·사촌·옆집 사는 사람·전문가 지인…)을 먼저 보여 주고,
 * 남의 일상을 엿보는 느낌으로 제품에 대한 호기심을 만드는 스토리텔링형. 모바일 스레드에서 보기 좋게 3~4줄(최대 4줄).
 * 2026-12-16 사용자 요청(보편적 공감): 작성자의 성별·나이·주거형태·직업·가족구성을 드러내는 인물(자취하는 동생·시어머니·어린이집 엄마 등)은
 * 빼고, 관계·솜씨만 말하는 보편적인 인물로 바꿨다 — "누구 집에 갔더니"가 어느 독자에게나 통하게.
 */
const CHARACTERS = [
  { id: 'designer', label: '인테리어 하는 친구', re: /인테리어/ },
  { id: 'cousin', label: '사촌', re: /사촌/ },
  { id: 'neighbor', label: '옆집 사는 사람', re: /옆집|이웃/ },
  { id: 'coworker', label: '직장 동료', re: /직장|회사|옆자리|대리님|동료/ },
  { id: 'cook', label: '요리 잘하는 지인', re: /요리/ },
  { id: 'organizer', label: '정리 잘하는 친구', re: /정리\s?(?:잘|하는|좀|를 잘)/ },
  { id: 'expert', label: '이 분야 전문가 지인', re: /전문가/ },
  { id: 'oldfriend', label: '오래된 친구', re: /오래된 친구|친구 집|친구네/ },
  { id: 'villager', label: '같은 동네 지인', re: /동네/ },
  { id: 'homemaker', label: '살림 잘하는 지인', re: /살림/ },
];
/**
 * 지인 집·집들이 방문 경험담 (2026-12-17 사용자 지시: "ㅇㅇ네 집에 갔더니" "인테리어하는 친구 집들이 갔는데"처럼
 * 경험담처럼 올리는 스타일을 분석해 후보 3개 중 꼭 하나(후보 1번)를 이 형식으로).
 * 실제 Threads 인기 글에서 자주 보이는 4줄 구조:
 *  ① 리얼 방문 상황(솜씨·관심사 + 집들이·놀러감) → ② 의외의 풍경·발견 → ③ 정체·이유 + 어그로(현타·억울·은닉템) → ④ 질투·궁금증·구매 충동.
 * 남의 집에서 본 목격담이므로 내가 사서 써 본 후기가 아니다 → 공정위 허위 체험담 아님(내 집에 손님이 왔다는 식만 금지).
 */
const HOUSE_VISIT_EXAMPLES = [
  // 1위 수다 반말체
  '집들이 초대받아 갔다가 본 건데\n벽에 뭐가 잔뜩 붙어 있더라\n비결이 이거 하나였대서 좀 억울했어\n우리 집은 언제 이렇게 되나 싶고',
  // 2위 친근한 해요체
  '친구네 집들이에 초대받아 갔는데\n싱크대 위가 휑하니 비어 있더라고요\n알고 보니 알고 보니 다 이거 하나로 정리한 거였어요\n저만 이렇게 사는 건가 싶었어요',
  // 3위 감탄·반문 반말체
  '동네 지인 집에 놀러 갔다가\n벽에 이게 달려 있네\n노래에 맞춰 치면 점수까지 뜨는 거구나\n우리 집 운동기구는 왜 저러고 있지',
];
/** 지인 집·집들이 방문담인가 (방문 + 집) — 후보 1번 의무 확인에 쓴다 */
const HOUSE_VISIT_RE = /(?:집들이|네\s?집|집)[^.\n]{0,12}(?:갔|가\s?보|놀러|다녀왔|다녀온|들렀|봤|본|열어\s?보)/u;
const isHouseVisit = (text) => HOUSE_VISIT_RE.test(String(text || '').split('\n')[0] || '');
const HOUSE_VISIT_PROMPT = [
  '[후보 1번 — 지인 집·집들이 방문 경험담 (이번 글에 반드시 1개, 후보 1번)]',
  '- 1줄: "인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"요리 잘하는 지인네 놀러 갔다가"처럼 그 사람의 솜씨·관심사 + 방문(집들이·놀러감)으로 바로 시작. 인사·배경 설명·상품 이름으로 시작하지 않기.',
  '- 2줄: 거기서 본 의외의 풍경 하나 — "벽에 이상한 게 붙어 있더라"·"싱크대가 호텔처럼 텅 비어 있더라".',
  '- 3줄: 그게 뭔지·왜 그런지 + 어그로(현타·억울·손해·반전) — "물어보니까 이거 하나로 다 해결한대서 현타 왔잖아"·"알고 보니 요즘 다 이걸로 갈아타고 있었음".',
  '- 4줄: 질투·궁금증·구매 충동 — "우리 집은 왜 아직도 이러고 사는지 모르겠네"·"나만 빼고 다 알고 있었던 거 아님?"·"이건 우리 집에도 들여야겠어".',
  '- 나이·성별·주거형태·직업을 한정하지 않는 지인으로(기숙사·원룸·자취·신혼·육아·20대~60대·직장인 금지).',
  '- 남의 집에서 본 목격담이라 내가 사서 써 본 후기가 아니에요(공정위 문제 없음). "내가 사서 써 보니"·"샀더니"만 쓰지 않으면 되고, 내 집에 손님이 왔다("집들이 왔")는 식으로 뒤집지는 않기.',
];
/**
 * 첫 댓글 첫 줄 안전 기본값 (2026-12-17): 본문은 통과했는데 짝 댓글 줄이 검사를 못 넘고 다시 써도 안 될 때
 * 그 후보를 버리지 않고 이 줄로 채운다(첫 댓글 줄이 없어 본문 후보가 사라지지 않게). 말투별로만 고른다.
 */
const COMMENT_FALLBACK = {
  banmal: ['이거 왜 아무도 안 알려줬지', '다들 이거 몰래 쓰고 있었던 거 아님?', '이거 보고 나만 몰랐나 싶었잖아'],
  haeyo: ['이거 왜 아무도 안 알려줬는지 모르겠어요', '저만 몰랐던 건가 싶어서 찜해 뒀어요', '다들 이거 쓰고 있었나 봐요'],
  plain: ['가격 대비 구성이 가장 나은 쪽', '설치 없이 바로 쓰는 쪽'],
};
/** 본문에 맞는 기본 첫 댓글 줄 (본문 글자로 골라 매번 같은 줄만 나오지 않게) */
function fallbackComment(text, { register = 'banmal' } = {}) {
  const list = COMMENT_FALLBACK[register] || COMMENT_FALLBACK.banmal;
  const s = String(text || '');
  let h = 0; for (const ch of s) h = (h * 31 + ch.codePointAt(0)) % 100000;
  return list[h % list.length];
}

/**
 * 1위 수다 반말체(~거든·~더라·~잖아·~야) / 2위 친근한 해요체(~더라고요·~거든요·~에요) / 3위 감탄·반문 반말체(~네·~구나·~지).
 * "○○집 갔더니 ~", "○○ 전문가 지인이 ~"로 그 사람의 집·사용 장면에서 시작하고, 첫 줄에 편견 깨짐·억울·손해·반전 스펙·질투·비교를 얹어 스크롤을 멈추게 한다.
 * 2026-12-16 보편적 공감: 인물도 작성자의 성별·나이·주거형태·직업을 드러내지 않는 사람으로만.
 * 4줄·한 줄 25자 이내·총 100자 이내는 검사 계약(test/pipeline.test.js).
 */
const STORY_EXAMPLES = [
  // 지인 집·집들이 방문 경험담 (2026-12-17 사용자 지시 — 후보 1번 형식)
  '친구 집들이에 초대받아 갔더니\n조명이 호텔처럼 보이더라\n그냥 전구만 바꾼 거래\n왜 나만 몰랐지 싶었어',
  '정리 잘하는 지인네 집들이에 다녀왔어요\n싱크대 위가 휑하니 비어 있더라고요\n알고 보니 이거 하나로 다 정리한 거였어요\n저는 왜 이제 알았을까요',
  '동네 지인 집에 놀러 갔다가\n벽에 이게 달려 있네\n노래에 맞춰 치면 점수까지 뜨는 거구나\n우리 집 운동기구는 왜 저러고 있지',
  // 1위 수다 반말체
  '인테리어 하는 친구 집에 갔더니\n조명이 호텔처럼 보이더라\n물어봤더니 3천 원짜리 전구거든\n왜 나만 몰랐지 싶었어',
  // 2위 친근한 해요체 — "~보니까"로 앞 줄을 잇고, 어미는 억지로 바꾸지 않음
  '사촌 집 냉장고를 열어 보니까\n선반마다 깔개가 깔려 있더라고요\n저는 3년 동안 닦기만 했거든요\n이게 반칙 아닌가요?',
  // 3위 감탄·반문 반말체
  '요리 잘하는 지인 집 갔더니\n칼이 전부 자석에 붙어 있네\n이게 원래 정리였구나\n우리 집만 뒤죽박죽인 거 아님?',
  // 1위 수다 반말체
  '정리 잘하는 친구 집 욕실에 갔더니\n선반이 하나도 안 어지럽더라\n비결이 붙이는 트레이거든\n너희 집엔 이런 거 있어?',
  // 2위 친근한 해요체 — "~보니까"로 이어 말하기
  '이 분야 전문가 지인 집에 가 보니까\n제일 많이 쓰는 게 이거더라고요\n저는 싼 것만 골랐거든요\n진작 알았어야 했나 싶어요',
  // 3위 감탄·반문 반말체
  '옆집이 이사를 왔는데\n현관에 이게 붙어 있네\n신발이 다 위로 올라갔구나\n우리 집만 발 디딜 데 없었지?',
  // 1위 수다 반말체
  '직장 동료 자리에서 본 건데\n하루 종일 앉아도 허리가 편하더라\n나도 하나 찾아봤거든\n이거 진짜 필요했어',
  // 2위 친근한 해요체
  '오래된 친구 집에 가 보니까\n벽에서 빨래 건조대가 나오더라고요\n좁은 집인데 훨씬 넓어 보이거든요\n이렇게 접히는 건 처음 알았어요',
  // 3위 감탄·반문 반말체
  '같은 동네 지인이 쓰는 걸 보니까\n설거지가 이렇게 빨리 끝나네\n나는 아직도 손으로 했구나\n이게 반칙 아니지?',
  // 1위 수다 반말체
  '살림 잘하는 지인 집 주방에 갔더니\n수납이 다 이걸로 맞춰져 있더라\n나는 넣으면 꺼내기 힘들었거든\n너희 집엔 이런 거 있어?',
];
/**
 * 안 써 본 상품용 인물 예시 6개 (2026-12-16 TOP 3 문체 순서: 수다 반말체 → 친근한 해요체 → 감탄·반문 반말체).
 * 지인 집·지인이 쓰는 장면으로 시작해도 되지만 내가 사서 써 봤다고는 쓰지 않는다.
 * 4줄·총 100자 이내. 보편적 공감: 인물·상황이 작성자의 성별·나이·주거형태·직업을 드러내지 않게.
 */
const NOT_USED_STORY_EXAMPLES = [
  // 지인 집·집들이 방문 경험담 (2026-12-17 사용자 지시 — 후보 1번 형식, TOP 3 문체 순서)
  '집들이 초대받아 갔다가 본 건데\n벽에 뭐가 잔뜩 붙어 있더라\n비결이 이거 하나였대서 좀 억울했어\n우리 집은 언제 이렇게 되나 싶고',
  '친구네 집들이에 초대받아 갔었어요\n싱크대 위가 휑하니 비어 있더라고요\n알고 보니 다 이거 하나로 정리한 거였어요\n저만 이렇게 사는 건가 싶었어요',
  '동네 지인 집에 놀러 갔다가\n벽에 이게 달려 있네\n노래에 맞춰 치면 점수까지 뜨는 거구나\n우리 집 운동기구는 왜 저러고 있지',
  // 1위 수다 반말체
  '친구 집 현관에서 이걸 봤는데\n신발이 다 위로 올라가 있더라\n우리 집엔 왜 없었을까 싶었어\n이것도 하나 챙겨야겠다',
  // 2위 친근한 해요체 — "~보니까"로 앞 줄을 잇기
  '이 분야 전문가 지인 집에 가 보니까\n제일 많이 쓰는 게 이거였어요\n저는 싼 것만 골랐거든요\n이번엔 이걸로 골라 보려고요',
  // 3위 감탄·반문 반말체
  '옆집이 이사를 왔는데\n벽에 접어 붙이는 건조대가 생겼네\n좁은 공간인데 이렇게 넓어 보이구나\n이건 사야겠지?',
  // 1위 수다 반말체
  '요리 잘하는 지인 집 부엌에 갔더니\n재료 넣고 돌리면 끝나는 채칼이 있더라\n나는 아직도 손으로 다져\n이거면 요리 시간이 반으로 줄 거야',
  // 2위 친근한 해요체
  '정리 잘하는 친구 집 욕실에 가 보니까\n선반이 하나도 안 어지럽더라고요\n비결이 붙이는 트레이였거든요\n저도 하나 붙여 볼까 싶어요',
  // 3위 감탄·반문 반말체
  '직장 동료 자리에 이게 있네\n하루 종일 앉아도 허리가 편해 보여서\n나는 아직도 쿠션만 쓰고 있구나\n이건 진짜 하나 들여야지',
];
/**
 * 마지막 줄(클로징) 후킹 (2026-12-14 사용자 요청): "우리 집 끈적한 선반이 갑자기 떠오름"처럼 감상·상황 설명으로 끝나면 후킹이 약하다.
 * 마지막 줄은 읽은 사람이 갖고 싶거나 어디서 사는지 궁금해지게 — 7가지 심리 중 상품에 맞는 하나를 짧고 강한 일상 반말로.
 * 광고성 표현·구매 강요·꾸며낸 체험담·근거 없는 과장은 금지, 앞 줄 장면과 이어지게, 매번 같은 표현·끝말 반복 금지.
 */
const CLOSING_TYPES = [
  { id: 'own', label: '소유욕', how: '나도 당장 갖고 싶다' },
  { id: 'late', label: '뒤늦은 발견', how: '왜 이제야 알았나 아쉽다' },
  { id: 'social', label: '사회적 비교', how: '다들 이미 알고 있었던 것 같다' },
  { id: 'relief', label: '불편함 해소', how: '지금 방식을 바꾸고 싶다' },
  { id: 'wow', label: '감탄과 반전', how: '예상 못 한 쓸모에 놀람' },
  { id: 'reason', label: '자기합리화', how: '살 이유가 충분하다' },
  { id: 'curious', label: '궁금증', how: '어디서 파는지 알고 싶다' },
];
/**
 * 마지막 줄 예시 10개 (2026-12-16 개편: TOP 3 문체를 1→2→3 순서로 고르게 배치, 음슴체 도배 제거).
 * 감상·설명 대신 공감 질문·양자택일·자조 개그·구매 충동 선언으로 댓글·저장·공유를 부르는 한 방(closingWeak === false 계약).
 */
const CLOSING_EXAMPLES = [
  { type: 'own', ex: '이건 우리 집에도 꼭 들여야겠어' }, // 1위 수다 반말체
  { type: 'late', ex: '이런 걸 왜 이제야 봤는지 모르겠어요' }, // 2위 친근한 해요체
  { type: 'social', ex: '살림 잘하는 집엔 다 있는 이유가 있었네' }, // 3위 감탄·반문 반말체
  { type: 'relief', ex: '이거 깔면 선반 닦는 일은 끝이야' }, // 1위 수다 반말체
  { type: 'wow', ex: '이런 걸 3천 원에 파는 게 반칙 아니에요?' }, // 2위 친근한 해요체
  { type: 'own', ex: '장바구니에 담아 두고 참는 중이지' }, // 3위 감탄·반문 반말체
  { type: 'curious', ex: '이거 대체 어디서 파는 거야?' }, // 1위 수다 반말체
  { type: 'late', ex: '저는 왜 이제야 알았을까요' }, // 2위 친근한 해요체
  { type: 'reason', ex: '한 번 덜 닦으면 그게 남는 장사지' }, // 3위 감탄·반문 반말체
  { type: 'own', ex: '다른 건 몰라도 이건 우리 집에도 깔아야겠어' }, // 1위 수다 반말체
];
/** 안 써 본 상품용: 본 적 없는 걸 본 것처럼 말하지 않고(공정위), 바람·궁금함·아쉬움으로 끝내되 댓글을 부르는 질문·자조로 — TOP 3 문체 순서 */
const NOT_USED_CLOSING_EXAMPLES = [
  { type: 'own', ex: '이건 우리 집에도 하나 들여야겠어' }, // 1위 수다 반말체
  { type: 'late', ex: '왜 이제야 이런 걸 봤는지 모르겠어요' }, // 2위 친근한 해요체
  { type: 'social', ex: '이런 건 다들 어디서 보고 아는 거지?' }, // 3위 감탄·반문 반말체
  { type: 'relief', ex: '이거면 그 귀찮은 일은 이제 끝나겠어' }, // 1위 수다 반말체
  { type: 'wow', ex: '이런 걸 보면 살림은 결국 아이디어인가요?' }, // 2위 친근한 해요체
  { type: 'reason', ex: '그 귀찮음 한 번 덜면 살 이유는 충분하지' }, // 3위 감탄·반문 반말체
  { type: 'curious', ex: '이거 어디서 파는지 아는 사람 있어?' }, // 1위 수다 반말체
];
/**
 * 마지막 줄 지시 블록. 상품마다(seed) 시작 위치를 돌려 서로 다른 심리 3가지의 예시를 보여 주고,
 * recent(최근 글 마지막 줄)와 같은 표현·끝말은 피하게 한다.
 */
function closingPrompt({ actuallyUsed = false, register = 'banmal', seed = 0, recent = [], count = 3 } = {}) {
  const pool = actuallyUsed ? CLOSING_EXAMPLES : NOT_USED_CLOSING_EXAMPLES;
  const start = (Math.abs(Number(seed) || 0) * 3) % pool.length;
  const picks = [];
  for (let i = 0; i < pool.length && picks.length < 3; i++) {
    const e = pool[(start + i) % pool.length];
    if (!picks.some((x) => x.type === e.type)) picks.push(e);
  }
  const label = (id) => CLOSING_TYPES.find((t) => t.id === id)?.label || id;
  const auto = register === 'auto';
  return [
    ...(auto ? [TOP3_PROMPT] : []),
    '[마지막 줄 = 클로징 후킹] 마지막 줄을 단순한 감상·상황 설명·제품 특징 요약으로 끝내지 않아요(나쁜 예: "~가 갑자기 떠오름"·"~가 꽤 좋네"). 읽은 사람이 갖고 싶어지거나 어디서 살 수 있는지 궁금해지고, 댓글·저장·공유를 하게 만드는 한 방 — 공감 질문·양자택일·자조 개그·구매 충동 선언 중 하나로.',
    `- 심리 7가지 중 이 상품에 가장 맞는 하나를 골라요(후보 ${count}개는 서로 다른 방식으로): ${CLOSING_TYPES.map((t) => `${t.label}(${t.how})`).join(' · ')}`,
    `- ${auto ? '짧고 강한 한 줄로(후보의 문체에 맞춰 — 1·3번은 반말, 2번은 해요체)' : '짧고 강한 일상 반말 한 줄로'}, 바로 앞 줄의 장면과 자연스럽게 이어지게. 광고성 말·구매 강요("꼭 사"·"사세요")·꾸며낸 체험담·근거 없는 과장은 쓰지 않아요${actuallyUsed ? '' : '(안 써 봤으니 "써 보니"·"샀더니" 없이 바람·궁금함·아쉬움으로)'}.`,
    register === 'banmal' || auto ? '' : '- 말투는 [작성자] 설정을 따르고, 아래 예시에서는 방식만 가져오기.',
    recent.length ? `- 최근 글 마지막 줄과 같은 표현·끝말은 반복하지 않기: ${recent.slice(0, 3).map((x) => `"${x}"`).join(' / ')}` : '',
    `[마지막 줄 예시 — 방식만 느끼고 문장·소재는 가져오지 않기] ${picks.map((e) => `(${label(e.type)}) "${e.ex}"`).join(' / ')}`,
  ].filter(Boolean).concat(['']);

}
/** 감상·상황 설명으로 끝나거나, 맥 빠진 아쉬움·가정형으로 끝나는 마지막 줄 (예: "~가 갑자기 떠오름", "~할 걸 그랬다", "~달라질 텐데") */
const CLOSING_WEAK_END = /(떠오름|떠올랐|떠오르네|떠오르더라|생각남|생각났|생각나네|생각나더라|좋더라|좋네|좋았음|좋음|괜찮네|괜찮더라|괜찮음|신기하네|신기함|신기하더라|예쁘네|이쁘네|깔끔하네|깔끔함|걸\s?그랬(?:다|어|음)?|텐데|아쉽네|아쉬움|(깔끔해|예뻐|이뻐|편해|좋아|괜찮아)\s?(보이네|보임|보이더라))[\s…~.!?ㅋㅎㅠㅜ]*$/;
/** 갖고 싶음·아쉬움·비교·궁금증·합리화 같은 후킹 신호 (있으면 약한 마무리로 보지 않음) */
const CLOSING_CUE = /(갖고\s?싶|가지고\s?싶|사고\s?싶|두고\s?싶|깔고\s?싶|싶어짐|싶어졌|싶네|싶다|싶음|당장|바로\s?(찜|장바구니|담)|장바구니|찜|야겠|살\s?이유|이유\s?충분|진작|이제야|여태|왜\s?이제|뭐냐고|뭐지|어디서|어디\s?(거|꺼)|알아오|다들|나만\s?몰|\?|궁금|구나|였네|이었네|싸움|디테일)/;
function closingLine(text) {
  const ls = String(text || '').split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return ls[ls.length - 1] || '';
}
function closingWeak(textOrLine) {
  const l = closingLine(textOrLine);
  return !!l && CLOSING_WEAK_END.test(l) && !CLOSING_CUE.test(l);
}
/** 마지막 줄 끝말 (ㅋㅋ·문장부호·이모지 뺀 마지막 3글자) — 연달아 같은 끝말을 쓰는지 볼 때 */
function closingKey(textOrLine) {
  return closingLine(textOrLine).replace(/\p{Extended_Pictographic}/gu, '').replace(/[ㅋㅎㅠㅜ\s…~.!?,"'”“]+/gu, '').slice(-3);
}

/** 최근 글 첫 줄들에서 이미 쓴 인물 (이번엔 다른 사람으로) */
function recentCharacters(lines = []) {
  const text = (Array.isArray(lines) ? lines : []).join('\n');
  return CHARACTERS.filter((c) => c.re.test(text)).map((c) => c.label);
}
/**
 * 인물 에피소드 지시 블록. 써 봤거나 직접 본 상품 → 겪은 일을 1인칭으로(사용자 예시),
 * 안 써 본 상품 → 인물은 "필요한 사람·선물 줄 사람·고민을 말해 준 사람"으로만, 쓰는 걸 봤다고 쓰지 않음.
 */
// 인물이 한 말을 "~다고 함"·"~이래"로 옮기면 전해 들은 말투로 걸려 탈락하므로(2026-12-13 점검: 3개 중 2개 탈락) 말하듯 풀어 쓰게 한다
const SPEECH_TIP = '- 인물이 한 말은 "~다고 함"·"~이래"·"~다더라"로 옮기지 말고 아는 사정을 말하듯 풀어서: "허리 아프다고 맨날 그러시거든"·"빨래 널 데가 없다고 투덜대거든"·"선물 뭐 하냐고 물어봄"';
/**
 * 어그로 강도 지침 (2026-12-17 사용자 요청 3차: "어그로 강도 풀어서 로직 수정하자").
 * 금지 규칙을 지키느라 "캠핑 가면 아쉽더라고요" 같은 밋밋한 모범생 문장이 나오는 문제를 고친다.
 * 확인된 사실(가격·용도·외형·지인 목격·리뷰) 위에서는 현타·지출 저격·반문·은닉템 도발을 세게 쓴다.
 * (사실 조작·허위 체험담·직접 구매 강요·타겟 한정 단어 금지는 그대로)
 */
const AGGRO_TIPS = [
  '- 현타·비교 자극: "집에 쌓아 둔 ○○ 갑자기 민망해졌잖아"·"몇십만 원짜리 왜 샀는지 현타 오네"·"이거 보니까 내 ○○이 창피해짐"',
  '- 지출 저격·반문 어그로: "솔직히 매일 돈 쓰는 거 아깝지 않음?"·"이 가격이면 반칙 수준 아니냐고"·"나만 이제 알았지 다들 알고 있었어?"·"이걸 왜 아무도 안 알려줬지"',
  '- 은닉템·호기심 도발: "이걸 자기들만 알고 숨겨두고 쓰고 있었음?"·"첨엔 장난감인 줄 알았는데 진짜 쓸모가 있더라"·"이게 ○○이라고? 소리부터 달라짐"',
];
const AGGRO_PROMPT = [
  '[어그로 — 세게, 단 사실 안에서] 위에서 확인된 것만 가지고 첫 줄·마지막 줄에서 도발·비교·반문·현타를 확실히 세게 써요. 밋밋한 설명조·모범생 말투("~아쉽더라고요"·"~좋더라고요"·"~고민돼요")로 시작하면 스크롤이 안 멈춰요.',
  '- 세게 쓴다고 탈락하지 않아요. 탈락하는 것은 사실이 아닌 작동 방식·스펙·수치·효과, 내가 써 본 적 없는 체험담, "꼭 사세요" 같은 직접 구매 강요뿐이에요.',
  ...AGGRO_TIPS,
  '- 지인·전문가 접점과 붙이면 더 세다: "○○집 갔더니 이걸 숨겨두고 쓰고 있었음?"·"이거 몇십만 원짜리랑 비교되는 게 웃김"',
  '- 어그로는 첫 줄과 마지막 줄 두 번까지. 세기만 하고 사실·말투 규칙은 지키기.',
];
/**
 * 첫 댓글 첫 줄 지침 (2026-12-17 사용자 지시: "댓글도 본문글과 일관성 있으면서 더 후킹과 어그로를 끌도록 수정해줘").
 * 화면 스크린샷에서 (1) 본문은 반말인데 댓글이 "~더라고요"로 말투가 어긋나고, (2) 후보가 모두 "그 ○○ 여기 있어(요)" 틀만 반복하며,
 * (3) 검사 경고 난 줄까지 후보로 보이던 문제를 고친다. 말투 일치는 judge 가 fail 로 강제한다.
 */
const COMMENT_HOOK_TIPS = [
  '- 본문과 같은 말투로만: 본문이 반말(수다 반말체·감탄·반문 반말체)이면 첫 댓글도 반말, 본문이 해요체(친근한 해요체)면 첫 댓글도 해요체. 한 줄 안에서 섞거나 본문과 다르게 쓰면 탈락해요.',
  '- "그 ○○ 여기 있어(요)"·"○○ 여기 있음"처럼 물건만 가리키는 밋밋한 안내문 금지. 스크롤을 멈춘 사람이 링크를 안 눌러 보고는 못 배기게, 본문의 인물·장면·감정(현타·억울·궁금증·도발)을 이어받아 한 줄로.',
  '- 후킹·어그로 결은 후보마다 다르게: 가격·스펙 반문, 은닉템 도발("다들 몰래 사다 놓고 ~하고 있었나 봄"), 현타·지출 저격("진작 알았으면 ~ 안 했지"), 저장·찜 고백("보자마자 찜해 둔 거").',
  '- 25자 안팎, 이모지·해시태그 없이. 링크는 서버가 아래에 붙이니 "여기"·"링크"로 가리켜도 되지만, 그 앞에 후킹이 있어야 해요.',
  '- 본문에 없는 새 인물·새 이야기를 만들지 않기(본문 장면을 이어받기).',
];
/** 첫 댓글 첫 줄 결 예시 (말투별). "그 ○○ 여기 있어" 대신 후킹·어그로가 실린 결만 */
const COMMENT_HOOK_EXAMPLES = {
  banmal: [
    '이 가격에 이게 된다고? 진작 알았으면 안 샀지',
    '다들 이거 몰래 사다 놓고 집에서 치고 있었나 봄',
    '헬스장 끊은 내가 현타 오네 링크 여기',
    '보자마자 찜해 둔 거 여기',
  ],
  haeyo: [
    '이 가격 실화인가 싶어서 저장해 둔 링크예요',
    '헬스장 가기 싫은 날 보자마자 찜해 둔 거예요',
    '다들 이거 집에 들여 놓고 조용히 치고 있었나 봐요',
    '진작 알았으면 헬스장 안 끊었을 텐데 싶어요',
  ],
  plain: ['가격 대비 구성이 가장 나은 쪽', '설치 없이 바로 쓰는 쪽'],
};

/** 첫 줄 어그로 공식 (2026-12-16 사용자 요청 2차: "3개 중 1개는 'ㅇㅇ집 갔더니'·'ㅇㅇ 전문가 친구가'로 시작"):
 * 요즘 잘 되는 쇼핑 글은 그 상품을 잘 알거나 실제로 쓰는 사람·집을 통해 접한 이야기로 시작한다.
 * 첫 줄을 지인·전문가 접점 + 편견 깨짐·억울/손해·반전 스펙·질투/비교로 꽂고, 상황만 중계하고 끝내지 않는다.
 * 예시 문장은 결만 보여 주고 상품에 맞게 바꿔 쓰게 한다.
 */
const STORY_HOOK_TIP = '- 첫 줄은 지인·전문가 접점 + 어그로: "인테리어하는 친구 집들이 갔는데"·"ㅇㅇ네 집에 갔더니"·"○○ 전문가 지인 집에 갔더니"처럼 그 사람이 쓰거나 잘 아는 장면으로 시작하고, 편견 깨짐("이게 3천 원짜리임")·억울·손해("나는 3년 동안 손으로 했음")·반전 스펙·질투·현타·지출 저격·반문 중 하나를 세게 얹기(상황만 중계하지 않기)';
function storyPrompt({ actuallyUsed = false, reviews = false, register = 'banmal', seed = 0, avoid = [], count = 3, houseVisit = false } = {}) {
  const auto = register === 'auto';
  const pool = actuallyUsed ? STORY_EXAMPLES : NOT_USED_STORY_EXAMPLES;
  const start = Math.abs(Number(seed) || 0) % pool.length;
  const pick = houseVisit ? HOUSE_VISIT_EXAMPLES.slice(0, 2) : [pool[start], pool[(start + 1) % pool.length]];
  const who = `후보 ${count}개는 서로 다른 사람으로(예: ${CHARACTERS.map((c) => c.label).join('·')} — 어울리는 다른 주변 사람도 좋아요). 나이·성별·주거형태·직업을 한정하지 않는 보편적인 사람으로(모든 사람이 공감하게).${avoid.length ? ` 최근 글에 쓴 인물(${avoid.join('·')})은 이번엔 빼기.` : ''}`;
  const ex = [
    `[${actuallyUsed ? '사용자가 고른 인물 이야기' : '안 써 봤을 때 잘 되는 인물 이야기'} — ${register === 'banmal' ? '말투·리듬·구성' : auto ? '리듬·문체·구성만(아래 후보별 TOP 3 문체 순서대로)' : '리듬·구성만(말투는 [작성자] 설정대로)'}만 느끼고 문장·인물·표현은 가져오지 않기]`,
    ...pick.map((e, i) => `[예시 ${i + 1}] ${e.split('\n').join(' ⏎ ')}`),
  ];
  if (actuallyUsed) {
    return [
      ...(auto ? [TOP3_PROMPT] : []),
      '[인물 이야기 — 작성자가 직접 써 봤거나 쓰는 걸 직접 본 상품이에요] 제품 이름보다 주변 사람을 먼저 보여 줘요.',
      `- ${who}`,
      STORY_HOOK_TIP,
      ...(houseVisit ? HOUSE_VISIT_PROMPT : []),
      '- 그 집·그 사람이 쓰는 장면을 그대로 살려도 돼요("친구 집 갔더니 ~", "전문가 지인 집에 갔더니 ~").',
      '- 흐름: 그 사람과 있었던 장면 → 눈에 띈 점 → "이거" → 마지막 줄은 클로징 후킹(아래 규칙). 남의 일상을 엿보는 느낌으로. 숫자는 강조 포인트에 적힌 것만.',
      ...SENTENCE_FLOW_BLOCK,
      SPEECH_TIP,
      ...ex, '',
    ];
  }
  return [
    ...(auto ? [TOP3_PROMPT] : []),
    '[인물 이야기 — 작성자는 아직 안 써 봤어요 — 공정위 추천·보증 심사지침] 제품보다 주변 사람 먼저. 내가 사서 써 봤다는 말("샀는데"·"써 보니"·"~해 줬더니")은 금지. 지인 집·지인이 쓰는 장면으로 시작하는 건 이 글의 형식이에요("친구 집 갔더니 ~", "전문가 지인 집에 갔더니 ~").',
    `- ${who}`,
    STORY_HOOK_TIP,
    ...(houseVisit ? HOUSE_VISIT_PROMPT : []),
    '- 인물은 이 상품이 필요한 사람·선물 줄 사람·고민을 말해 준 사람으로. 그 이야기를 하다가 내가 발견하거나 고민이 풀린 쪽으로: "이런 게 있었네"·"보자마자 찜함"·"이걸로 정함"·"장바구니 직행" — 마지막 줄은 클로징 후킹(아래 규칙)',
    reviews ? '- 후기를 넣는다면 "후기 보니까 ~더라"처럼 리뷰를 읽은 반응으로.' : '',
    '- 한 글 안에서는 한 입장만. "~할 듯"·"~겠다" 같은 추측은 한 번까지만.',
    ...SENTENCE_FLOW_BLOCK,
    SPEECH_TIP,
    ...ex,
  ].filter(Boolean).concat(['']);
}

/** 첫 줄 결 이름만 (억지로 맞추지 않게, 최근에 쓴 결은 뺌) */
function firstLineBrief({ avoid = [] } = {}) {
  const names = FIRST_LINE_HOOKS.filter((h) => !avoid.includes(h.id)).map((h) => h.label);
  return [`- 첫 줄 결은 장면에서 자연스럽게 나오는 대로. 어울릴 때만 참고: ${names.join(' · ')} (틀에 억지로 맞추지 않기)`];
}

/** 본문 예시 블록: 글마다 3개씩 돌려 가며 (seed = 상품 번호), 말투가 반말 계열이 아니면 구성·리듬만 */
function bodyExamplesPrompt({ actuallyUsed = false, register = 'banmal', seed = 0, n = 3 } = {}) {
  const k = BODY_EXAMPLES.length;
  const start = Math.abs(Number(seed) || 0) % k;
  const pick = [...new Set(Array.from({ length: Math.min(n, k) }, (_, i) => (start + i * 2) % k))].map((i) => BODY_EXAMPLES[i]);
  return [
    ...(register === 'auto' ? [TOP3_PROMPT] : []),
    '[잘 되는 본문 예시 — 사용자가 고른 실제 쇼핑글. 말투·리듬·구성만 참고하고 문장·상품 내용은 가져오지 않기]',
    ...pick.map((e, i) => `[본문 ${i + 1}] ${e.split('\n').join(' ⏎ ')}`),
    '- 구성: 상황(누가·언제) → 문제·불편 → "이거" → 바로 보인 반응·결과 → 짧은 한마디나 질문. 짧은 줄 3~4개(최대 4줄).',
    register === 'banmal'
      ? '- 음슴체(~함·~임·~됨)는 연속 2줄 이상 쓰지 않고(가급적 쓰지 않고), 살아 있는 구어체(~더라·~거든·~잖아·~더라고요·~네)로 쓴다. ㅋㅋ·ㅠㅠ는 감정이 실린 줄 끝에만.'
      : register === 'auto'
        ? '- 음슴체(~함·~임·~됨)는 연속 2줄 이상 쓰지 않고(가급적 쓰지 않고), 살아 있는 구어체(~더라·~거든·~잖아·~더라고요·~네)로 쓴다. 문체는 후보별 TOP 3 순서를 따르고, 예시에서는 구성·리듬만 가져오기.'
        : '- 말투는 [작성자] 설정을 따르고 예시에서는 구성·리듬만 가져오기.',
    actuallyUsed
      ? '- 실제로 써 봤으니 예시처럼 "이거 ~해 줬더니 ~함"으로 바로 보인 반응을 써도 돼요(기간·횟수 숫자는 강조 포인트에 적힌 것만).'
      : '- 예시는 써 본 이야기지만 이번엔 써 보지 않았어요: 상황·불편은 1인칭 공감으로 살리고, "이거" 다음은 "이거 보니까 ~할 듯"·"이거면 ~겠다"처럼 앞으로의 일로.',
    '',
  ];
}
const FIRST_LINE_EXAMPLES = FIRST_LINE_HOOKS.flatMap((h) => h.ex.map((e) => e.replace(/ ⏎ /g, '\n')));

/**
 * 본문 지시문의 첫 줄 블록: 사용자가 고른 유형 + 최신 흐름에서 이 상품에 가장 잘 맞는 것 고르기
 * avoid: 최근 연달아 쓴 유형 id (이번엔 쓰지 않음) · perfTypes: 내 계정 유형별 반응(좋은 순)
 */
function firstLinePrompt({ actuallyUsed = false, hasProof = false, avoid = [], perfTypes = null, candidates = 5 } = {}) {
  const list = FIRST_LINE_HOOKS.filter((h) => !avoid.includes(h.id));
  const good = (perfTypes || []).filter((t) => t.n >= 2 && t.good !== false && !avoid.includes(t.id) && FIRST_LINE_HOOKS.some((h) => h.id === t.id)).slice(0, 2);
  const line = (h) => {
    const conv = (h.used && !actuallyUsed) || (h.proof && !hasProof);
    return `- ${h.label}(${h.why}) 예) ${h.ex.map((e) => `"${e}"`).join(' / ')}${conv ? ` → 이번엔: ${h.alt}` : ''}${h.note ? ` · ${h.note}` : ''}`;
  };
  const many = Math.max(2, candidates - 2);
  return [
    '[잘 되는 첫 줄 유형 — 사용자가 고른 실제 첫 줄. 위 최신 흐름과 함께 이 상품에 맞는 유형을 골라 바꿔 쓰기]',
    ...list.map(line),
    good.length ? `- 내 계정에서 반응 좋았던 유형: ${good.map((t) => `${t.label}(글 ${t.n}개)`).join(', ')} → 맞으면 우선` : '',
    avoid.length ? `- 최근 글에서 쓴 유형 ${avoid.length}개는 목록에서 뺐어요(이번엔 쓰지 않기).` : '',
    `- 후보 ${candidates}개 중 ${many}개 이상은 위 유형으로(후보마다 다른 유형), 나머지는 최신 흐름에서. angle 에 유형 이름(최신 흐름이면 "최신 흐름").`,
    '- 예시 문장은 그대로 쓰지 말고 이 상품의 대상·장면·디테일로 바꿔 [작성자] 말투로. 다음 줄에서 바로 궁금증을 풀기.',
    !actuallyUsed ? '- 써 보지 않았으니 경험이 들어가는 틀은 "→ 이번엔"처럼 앞으로의 일·상상으로.' : '',
    !hasProof ? '- 근거가 없으니 특정 사람들이 실제로 쓴다·난리 났다, 특정 매장에서 판다는 단정 금지.' : '',
  ].filter(Boolean).concat(['']);
}
const typeLabel = (id) => FIRST_LINE_HOOKS.find((h) => h.id === id)?.label || null;

/** 수집한 글의 반응 점수: 댓글·리포스트·인용·공유는 좋아요보다 무겁게 */
const ENGAGE_SQL = '(COALESCE(like_count,0) + 3*COALESCE(reply_count,0) + 4*COALESCE(repost_count,0) + 4*COALESCE(quote_count,0) + 4*COALESCE(share_count,0))';
const engageOf = (r) => (r.like_count || 0) + 3 * (r.reply_count || 0) + 4 * (r.repost_count || 0) + 4 * (r.quote_count || 0) + 4 * (r.share_count || 0);
const firstLines = (t, n = 3) => String(t || '').replace(/https?:\/\/\S+/g, '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, n);

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING' },
    first_line: { type: 'ARRAY', items: { type: 'STRING' } },
    triggers: { type: 'ARRAY', items: { type: 'OBJECT', properties: { kind: { type: 'STRING' }, how: { type: 'STRING' } }, required: ['kind', 'how'] } },
    tone: { type: 'STRING' },
    emotion: { type: 'STRING' },
    humor: { type: 'ARRAY', items: { type: 'STRING' } },
    structure: { type: 'ARRAY', items: { type: 'STRING' } },
    selling: { type: 'ARRAY', items: { type: 'STRING' } },
    click_reason: { type: 'ARRAY', items: { type: 'STRING' } },
    new_expressions: { type: 'ARRAY', items: { type: 'STRING' } },
    ad_tone: { type: 'ARRAY', items: { type: 'STRING' } },
    endings: { type: 'ARRAY', items: { type: 'STRING' } },
    comment_style: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['summary', 'first_line', 'triggers', 'tone', 'emotion', 'humor', 'structure', 'selling', 'click_reason', 'new_expressions', 'ad_tone', 'endings'],
};
const TOP_N = 40; // 정밀 분석 목표 30~50개

/**
 * 최신 인기 쇼핑 글 분석 (Gemini 1회, 6시간마다): 반응 상위 글이 왜 먹히는지 "원리"를 뽑는다(문장은 옮기지 않음).
 * 기간·글 수·글자 수 같은 숫자는 서버가 센다 (모델이 숫자를 지어내지 않게).
 */
async function analyze(ownerId) {
  const trends = require('./trends');
  const pl = trends.pool(ownerId);
  const top = pl.posts.slice(0, TOP_N);
  if (top.length < 8) return null;
  const low = pl.posts.slice(-10).filter((r) => !top.some((t) => t.id === r.id));
  // 인기 쇼핑 글 작성자가 직접 단 첫 댓글 (최근 14일, 반응 순) → 첫 댓글 쓰기 흐름
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const replies = db.all(`SELECT text, author_reply, like_count, reply_count, repost_count, quote_count, share_count FROM threads_posts
    WHERE owner_id = ? AND author_reply IS NOT NULL AND author_reply != '' AND posted_at >= ? ORDER BY ${ENGAGE_SQL} DESC LIMIT 15`, ownerId, since);
  const gemini = require('../providers/gemini');
  const line = (r, i) => `[${i + 1}] 좋아요 ${r.like_count || 0} · 댓글 ${r.reply_count || 0} · 리포스트·인용 ${(r.repost_count || 0) + (r.quote_count || 0)}${r.view_count ? ` · 조회 ${r.view_count}` : ''}\n${firstLines(r.text, 5).join(' ⏎ ')}`;
  const text = [
    `아래는 ${pl.label} Threads에서 수집한 한국어 쇼핑·살림 글이에요. [반응 상위](댓글·리포스트·인용·좋아요·최신성으로 고른 글)와 [반응 하위]를 비교해, 사람들이 스크롤을 멈추고 반응하게 만든 원리를 분석하세요.`,
    '문장을 옮기지 말고 "왜 먹히는지" 원리만 쓰세요. 숫자(비율·평균)는 쓰지 마세요(서버가 셉니다). 상품 내용은 옮기지 마세요.',
    '- summary: 요즘 반응 좋은 글의 공통점 한 문장',
    '- first_line: 첫 문장이 스크롤을 멈추게 하는 요소 3~5개',
    '- triggers: 자극하는 심리 3~5개 (kind: 호기심·공감·욕구·놀라움·재미·자기 점검·아쉬움 중, how: 어떻게)',
    '- tone: 말투(반말·존댓말·혼잣말·대화체)의 특징 / emotion: 감정 강도와 표현(감탄·황당함·짜증·만족감)',
    '- humor: 유머 방식 2~4개(비유·과장·상황 묘사·반전·의인화) / structure: 전개 구조·제품을 공개하는 시점·줄바꿈 2~4개',
    '- selling: 제품 소구 방식 2~3개 / click_reason: 더 알아보고 싶게 만드는 이유 2~3개',
    '- new_expressions: 요즘 글에 자주 보이는 짧은 표현·단어 5~10개 (각 10자 이내, 상품명 제외)',
    '- ad_tone: 반응 낮은 글에 많은 광고투·상투적 표현(피할 것) 2~4개 / endings: 잘된 마무리 방식 2~3개',
    replies.length ? '- comment_style: [작성자 첫 댓글]에서 본, 링크를 누르고 싶게 만드는 첫 댓글 쓰는 방식 2~4개 (첫 줄·말투·길이·링크 앞 문구)' : '- comment_style: 빈 배열 []',
    '모두 한국어로 짧게.',
    '',
    '[반응 상위]',
    ...top.map(line),
    ...(low.length ? ['', '[반응 하위]', ...low.map((r, i) => line(r, i).replace(/^\[\d+\]/, `[하위 ${i + 1}]`))] : []),
    ...(replies.length ? ['', '[작성자 첫 댓글 — 인기 쇼핑 글 작성자가 자기 글에 직접 단 첫 댓글]', ...replies.map((r, i) => `[댓글 ${i + 1}] 본문 첫 줄: ${firstLines(r.text, 1)[0] || ''} → 첫 댓글: ${firstLines(r.author_reply, 4).join(' ⏎ ')}`)] : []),
  ].join('\n');
  const r = await gemini.generateJSON({ ownerId, parts: [{ text }], schema: SCHEMA, temperature: 0, system: '당신은 SNS 카피 분석가입니다. 데이터에서 확인되는 것만 씁니다.' });
  const j = r.json || {};
  const arr = (v, n, len) => (Array.isArray(v) ? v : []).map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, len)).filter(Boolean).slice(0, n);
  const data = {
    summary: String(j.summary || '').slice(0, 200),
    first_line: arr(j.first_line, 5, 100),
    triggers: (Array.isArray(j.triggers) ? j.triggers : []).filter((x) => x?.kind && x?.how).slice(0, 5).map((x) => ({ kind: String(x.kind).slice(0, 12), how: String(x.how).slice(0, 100) })),
    tone: String(j.tone || '').slice(0, 160), emotion: String(j.emotion || '').slice(0, 160),
    humor: arr(j.humor, 4, 100), structure: arr(j.structure, 4, 100), selling: arr(j.selling, 3, 100), click_reason: arr(j.click_reason, 3, 100),
    new_expressions: arr(j.new_expressions, 10, 16), ad_tone: arr(j.ad_tone, 4, 100), endings: arr(j.endings, 3, 80),
    comment_style: replies.length ? arr(j.comment_style, 4, 100) : [], comment_sample: replies.length,
    window: pl.window, window_label: pl.label, collected: pl.collected, sample: top.length, stats: require('./trends').shapeStats(top),
  };
  db.run(`INSERT INTO hook_insights (owner_id, data, posts, model, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(owner_id) DO UPDATE SET data = excluded.data, posts = excluded.posts, model = excluded.model, updated_at = excluded.updated_at`, ownerId, db.S(data), top.length, r.model || null, db.now());
  const cost = settings.getSection('budget').gemini_call_krw || 0;
  if (cost) require('./budget').recordSpent({ ownerId, provider: 'gemini', modelId: r.model, krw: cost, note: `최신 인기 쇼핑 글 분석 (${pl.label} ${pl.collected}개 중 상위 ${top.length}개)` });
  return { ...data, updated_at: db.now() };
}

/** 저장된 분석 (없으면 null) */
function get(ownerId) {
  const row = db.one('SELECT data, posts, updated_at FROM hook_insights WHERE owner_id = ?', ownerId);
  return row ? { ...db.J(row.data, {}), updated_at: row.updated_at } : null;
}

/**
 * 6시간 지난 분석이면 새로 (Gemini 연결·수집 글이 있을 때만, 실패하면 예전 분석 그대로).
 * freshH: 글 작성(AI로 만들기) 때는 분석 뒤 새로 모인 글이 있으면 freshH 시간만 지나도 새로 분석해 최신 흐름을 반영 (사용자 요청 2026-12-10)
 */
const FRESH_MIN_NEW = 5;
async function ensure(ownerId, { maxAgeH = 6, freshH = null } = {}) {
  const cur = get(ownerId);
  const age = cur ? Date.now() - new Date(cur.updated_at).getTime() : Infinity;
  if (cur && age < maxAgeH * 3600000) {
    if (!freshH || age < freshH * 3600000) return cur;
    const newer = db.one('SELECT COUNT(*) AS n FROM threads_posts WHERE owner_id = ? AND is_shopping = 1 AND observed_at > ?', ownerId, cur.updated_at).n;
    if (newer < FRESH_MIN_NEW) return cur;
  }
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return cur;
  try { return (await analyze(ownerId)) || cur; } catch (e) { logError(ownerId, 'hooks', e, { step: 'analyze' }); return cur; }
}

/**
 * 화제성 근거 (화제 증거형에 쓸 수 있는 확인된 사실만): 이 상품을 찾은 원본 글의 반응, 상품 발굴에서 확인한 이유
 */
function proofFacts(p) {
  const out = [];
  const post = p.source_post_id ? db.one('SELECT platform, like_count, reply_count, repost_count, save_count, share_count FROM threads_posts WHERE id = ?', p.source_post_id) : null;
  if (post) {
    // 해외 플랫폼(도우인·샤오홍슈) 이름은 프롬프트에 넣지 않는다 — 본문에 '도우인' 같은 단어가 새어 나가지 않게.
    const foreign = post.platform === 'douyin' || post.platform === 'xiaohongshu';
    const label = foreign ? '해외에서 반응 높은 상품' : ({ instagram: '인스타그램' }[post.platform] || 'Threads');
    const num = (v) => (v >= 10000 ? `${Math.round(v / 1000) / 10}만` : v >= 1000 ? `${Math.round(v / 100) / 10}천` : String(v));
    const bits = [post.like_count >= 300 && `좋아요 ${num(post.like_count)}`, post.save_count >= 100 && `저장 ${num(post.save_count)}`,
      post.share_count >= 50 && `공유 ${num(post.share_count)}`, post.reply_count >= 30 && `댓글 ${num(post.reply_count)}`].filter(Boolean);
    if (bits.length) out.push(foreign ? `${label} — ${bits.join(' · ')}` : `${label}에서 이 상품 글이 ${bits.join(' · ')}`);
  }
  const did = db.J(p.attributes, {}).discovery_id;
  if (did) {
    const d = db.one('SELECT reasons FROM discovery_products WHERE id = ?', did);
    const humanize = require('./humanize');
    let added = 0;
    for (const r of db.J(d?.reasons, [])) {
      if (added >= 3) break;
      // reasons 에 '도우인에서 먼저 유행'처럼 해외 플랫폼 이름이 있으면 '해외에서 먼저 유행'으로 바꿔 넘긴다.
      const clean = humanize.stripForeignPlatforms(String(r || '')).trim();
      if (!clean || humanize.foreignPlatformHits(clean).length || out.includes(clean)) continue;
      out.push(clean);
      added++;
    }
  }
  return out;
}

module.exports = { TOP3_STYLES, TOP3_PROMPT, SENTENCE_FLOW_TIPS, SENTENCE_FLOW_BLOCK, COMMENT_HOOK_TIPS, COMMENT_HOOK_EXAMPLES, COMMENT_FALLBACK, fallbackComment, AGGRO_TIPS, AGGRO_PROMPT, HOOK_TYPES, EXAMPLE_TEXTS, FIRST_LINE_HOOKS, FIRST_LINE_EXAMPLES, firstLinePrompt, typeLabel, BODY_EXAMPLES, bodyExamplesPrompt, NOT_USED_EXAMPLES, stancePrompt, firstLineBrief, CHARACTERS, HOUSE_VISIT_EXAMPLES, HOUSE_VISIT_PROMPT, isHouseVisit, STORY_EXAMPLES, NOT_USED_STORY_EXAMPLES, recentCharacters, storyPrompt, CLOSING_TYPES, CLOSING_EXAMPLES, NOT_USED_CLOSING_EXAMPLES, closingPrompt, closingWeak, closingKey, closingLine, ENGAGE_SQL, engageOf, analyze, get, ensure, proofFacts, TOP_N };
