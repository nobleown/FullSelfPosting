'use strict';
/**
 * "AI가 쓴 것 같은 느낌" 검사·보정.
 * 1) detect  : 상투적 홍보 표현·호칭·과한 이모지/느낌표·AI 특유 문장부호·긴 줄·말투 불일치·참고 글 베끼기를 찾아낸다.
 * 2) cleanup : 모델 재작성 후에도 남은 기계적인 문제(이모지·느낌표·대시 등)를 서버에서 직접 정리한다.
 * 모든 AI 생성 글에 필수 적용되며, 사용자가 직접 고친 글에는 경고로 안내한다.
 */

// [정규식, 설명] — 사람이 Threads에 잘 쓰지 않는, 광고·AI 티가 나는 표현
const BANNED = [
  [/여러분/, '"여러분" 같은 호칭'],
  [/해\s?보세요\s*[!~]|써\s?보세요\s*[!~]|확인해\s?보세요/, '"~해보세요!" 권유형'],
  [/강력\s?추천|적극\s?추천|추천\s?드립니다|추천합니다/, '"강력 추천/추천드립니다"'],
  [/인생템|역대급|미쳤다|대박템/, '과장된 유행어("인생템·역대급" 등)'],
  [/놓치지\s?마세요|서두르세요|지금\s?바로|품절\s?전에/, '구매 재촉 문구'],
  [/소개(해\s?)?(드릴|할)게|오늘\s?소개|소개합니다|공유합니다|꿀팁\s?공유|꿀템\s?공유/, '"소개/공유합니다" 광고형 시작'],
  [/완벽한|최고의(?!\s*선물)|혁신적|획기적|압도적|독보적/, '최상급·광고 형용사'], // "○○에게 최고의 선물"은 사용자가 고른 첫 줄 틀
  [/결론적으로|무엇보다도?|뿐만\s?아니라|그렇다면|라는\s?점에서/, '글쓰기 교과서 같은 접속 표현'],
  [/효과적으로|손쉽게\s?해결|한\s?번에\s?해결|고민\s?끝/, '정형화된 해결 문구'],
  [/만족도\s?(100|최고)|후회\s?없는\s?선택|선택이\s?아닌\s?필수/, '상투적 마무리'],
];

const EMOJI_RE = /\p{Extended_Pictographic}/gu;

/**
 * 본문·첫 댓글에서 완전히 막는 해외 플랫폼 이름 (2026-12-16 사용자 요청: 국내에서 쓰지 않는 '도우인' 등이 계속 새어 나감).
 * 사용자가 '강조할 포인트'에 직접 적은 말만 예외.
 */
const FOREIGN_PLATFORMS = ['도우인', '샤오홍슈', '타오바오', '웨이보', '티몰', '핀둬둬'];
/** 근거(reasons) 문구에서 거르거나 '해외'로 바꿔 넘길 해외 플랫폼 이름 (틱톡 포함) */
const FOREIGN_PLATFORM_REASONS = [...FOREIGN_PLATFORMS, '틱톡', '더우인'];
const foreignPlatformHits = (text) => {
  const t = String(text || '');
  return FOREIGN_PLATFORMS.filter((w) => t.includes(w));
};
/** reasons 문구의 해외 플랫폼 이름을 '해외'로 (예: '도우인에서 먼저 유행' → '해외에서 먼저 유행') */
const stripForeignPlatforms = (text) => String(text || '').replace(new RegExp(FOREIGN_PLATFORM_REASONS.join('|'), 'g'), '해외').replace(/해외(?:에서)?\s*해외/g, '해외').replace(/\s+/g, ' ');
const MAX_EMOJI = 2;
const MAX_EXCLAIM = 2; // 느낌표 강조는 두 군데까지 ("!!"처럼 이어 쓴 건 한 군데로 셈)
const MAX_EXCLAIM_RUN = 2; // 한 군데에 최대 "!!"
const MAX_LINE = 40;
// 릴스 나레이션(쇼핑글)은 한 줄이 길다 — 그 문체를 쓰는 글은 maxLine 을 넘겨 65자까지 허용한다
const NARRATION_MAX_LINE = 65;

function strip(text, { remove = [] } = {}) {
  let t = String(text || '');
  for (const r of remove.filter(Boolean)) t = t.split(r).join('');
  return t.replace(/https?:\/\/\S+/g, '');
}

// 같은 말끝이 연달아 반복되는지, AI 상품 설명서 말투가 섞였는지 (인스타 캡션·스레드 공통)
const SAME_ENDING = /(잖아요|거든요|있어요|해요|돼요|네요|고요)$/;
const AI_CATALOG = /(?:만들어|해|하는|있는|주는|할\s*수\s*있는)\s*제품(?:이에요|예요|입니다)|(?:사용|이용)할\s*수\s*있어요/;
const SPEECH_MSGS = {
  janha: '"~잖아요" 같은 표현이 반복돼요. 한 번 이하로 줄이고 다른 말투로 바꾸세요',
  same: '같은 말끝이 연달아 반복돼요. 문장 끝맺음을 자연스럽게 섞어 주세요',
  catalog: 'AI 설명서 같은 말투를 빼고 사람이 말하듯 자연스럽게 고치세요',
};
/**
 * 본문에서 반복되는 말끝·AI 설명서 말투 찾기.
 *  - "~잖아요"가 두 번 이상 나오면 잡는다 (글 전체에서 한 번 이하 권장)
 *  - 연속된 두 문장(줄·문단 포함)이 같은 종결어미(잖아요·거든요·있어요·해요·돼요·네요·고요)로 끝나면 잡는다
 *  - "~만들어 주는 제품이에요"·"~사용할 수 있어요" 같은 설명서·카탈로그 말투를 잡는다
 */
function speechIssues(text) {
  const raw = String(text || '').replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, '');
  const issues = [];
  if ((raw.match(/잖아요/g) || []).length >= 2) issues.push({ code: 'AI_REPEAT_ENDING', message: SPEECH_MSGS.janha });
  const units = raw.split('\n')
    .flatMap((l) => l.split(/(?<=[.!?])(?=\s|[\uAC00-\uD7A3A-Za-z])/u))
    .map((l) => l.replace(/[\s.,!?~…”"'’)\]]+$/u, '').trim()).filter(Boolean);
  let prev = '';
  for (const u of units) {
    const m = u.match(SAME_ENDING);
    const e = m ? m[1] : '';
    if (e && e === prev) { issues.push({ code: 'AI_REPEAT_ENDING', message: SPEECH_MSGS.same }); break; }
    prev = e;
  }
  if (AI_CATALOG.test(raw)) issues.push({ code: 'AI_CATALOG', message: SPEECH_MSGS.catalog });
  return issues;
}

/** 연속 12자(공백 제외) 이상 같은 문장이 참고 글에 있으면 베끼기로 본다 */
function copiedFrom(text, refs = [], n = 12) {
  const norm = (s) => String(s || '').replace(/\s+/g, '');
  const t = norm(text);
  const hits = [];
  for (const ref of refs) {
    const r = norm(ref);
    for (let i = 0; i + n <= t.length; i++) {
      const piece = t.slice(i, i + n);
      if (r.includes(piece)) { hits.push(piece); break; }
    }
  }
  return hits;
}

/**
 * @returns {{ ok:boolean, issues:{code:string,message:string}[] }}
 */
/** 자주 굳어지는 첫 줄 틀. 쓰지 말라는 목록이 아니라 최근 글과 같은 틀이 반복되는지 보는 용도 */
// id 는 hooks.FIRST_LINE_HOOKS(사용자가 고른 첫 줄 유형)와 같음 → 유형별 성과 집계·최근 유형 반복 방지에 씀
const HOOK_FRAMES = [
  { id: 'feature', label: '~ 특징', re: /(특징|국룰|공감|유형)$/ },
  { id: 'maker', label: '만든 사람 소환 (이거 만든 사람 ~)', re: /^(아니\s*)?이거?\s*(만든\s*(사람|분)|.{1,8}(가|이)\s*만든\s*(게|거))/ },
  { id: 'still', label: '아직도 ~', re: /^아직도/ },
  { id: 'found', label: '왜 아무도 안 알려줬어 / 나만 몰랐어', re: /(이런\s*게\s*있었|나만\s*몰랐|왜\s*(아무도|아무두|다들)\s*안\s*알려)/ },
  { id: 'reason', label: '~ 이유가 있었네', re: /이유가?\s*(따로\s*)?있었/ },
  { id: 'onlyme', label: '나만 ~?', re: /^나만\s/ },
  { id: 'reverse_warn', label: '반어 경고 (절대 ~하지 마세요)', re: /절대\s*.{0,10}(마(세요|요|라)?|면\s*안\s*(돼요?|됨|된다))$/ },
  { id: 'third_party', label: '주변 사람 반응 (○○가 이거 자꾸 ~래요)', re: /(가|이)\s*이거\s*(자꾸|계속|맨날)/ },
  { id: 'gift', label: '선물·시즌 지정', re: /(선물|산타\s*할아버지|크리스마스\s*(선물|에는))/ },
  { id: 'insider', label: '아는 사람들의 이유·정체', re: /((들이|들\s*사이에서|들\s*사이\s*에서).*(이유|정체)|(는|한)\s*이유|의\s*정체)$/ },
  { id: 'mission', label: '장소 미션 (○○에서 보이면 무조건)', re: /(보이면\s*(무조건|꼭|일단)|가시는\s*분들?)/ },
  { id: 'our_way', label: '우리집 방식·정답 제시', re: /(대신\s*이거|이게\s*정답|이렇게\s*(읽|써|해|먹|놀|입|자|씻|정리)[어아해]?요?)$/ },
  { id: 'pain', label: '불편 고백 (○○가 제일 아까웠는데..)', re: /(제일|너무|진짜)\s*(아까웠|귀찮았|싫었|힘들었|불편했)는데/ },
  { id: 'misbelief', label: '착각 반전 (○○인 줄 알았는데 / ○○라고요?)', re: /(인\s*줄\s*알았|라고요$|라구요$|이라고\??$)/ },
  { id: 'replace', label: '과감한 정리·갈아타기 (○○ 다 갖다 버렸어요)', re: /(다\s*(갖다\s*)?버렸|다\s*(갖다\s*)?버리게|버리게\s*생겼)/ },
  { id: 'fantasy', label: '순간 변신·상상 (○○하는 순간 내가 ○○가 됨)', re: /순간.{0,14}(됨|된다|될\s*듯|되는\s*기분|돼요)$/ },
  { id: 'new_habit', label: '새로 생긴 재미·습관', re: /(때문에|재미로|덕분에)\s*.{1,14}시작/ },
  { id: 'simple_easy', label: '한 줄 편해짐 (이거 하나로 ~)', re: /^이거\s*하나(로|면)/ },
];
function hookFrame(line) {
  const s = String(line || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const t = s.replace(/\p{Extended_Pictographic}/gu, '').replace(/[ㅋㅎㅠㅜ]+/g, '').replace(/[\s?!.,~…·"'”“]+$/u, '').trim();
  if (!t) return null;
  const f = HOOK_FRAMES.find((x) => x.re.test(t) || x.re.test(t.replace(/\s+/g, '')));
  return f ? { id: f.id, label: f.label } : null;
}

function detect(text, { tone = '', refs = [], remove = [], recentFirst = [], maxLine = MAX_LINE } = {}) {
  const t = strip(text, { remove });
  const issues = [];
  for (const [re, label] of BANNED) {
    const m = t.match(re);
    if (m) issues.push({ code: 'AI_PHRASE', message: `${label}: "${m[0]}"` });
  }
  const emoji = (t.match(EMOJI_RE) || []).length;
  if (emoji > MAX_EMOJI) issues.push({ code: 'AI_EMOJI', message: `이모지가 ${emoji}개예요 (최대 ${MAX_EMOJI}개).` });
  const ex = (t.match(/[!！]+/g) || []).length;
  if (ex > MAX_EXCLAIM) issues.push({ code: 'AI_EXCLAIM', message: `느낌표를 ${ex}군데에 썼어요 (강조는 최대 ${MAX_EXCLAIM}군데, 첫 줄 반응처럼 꼭 필요한 곳에만).` });
  const tags = (t.match(/(^|\s)#[^\s#]+/g) || []).length;
  if (tags > 1) issues.push({ code: 'AI_HASHTAG', message: `해시태그가 ${tags}개예요 (최대 1개).` });
  if (/[—–]/.test(t)) issues.push({ code: 'AI_PUNCT', message: '긴 대시(—)는 AI 글에서 자주 보이는 문장부호예요.' });
  if (/^\s*([•▪◦]|\d+\.)\s/m.test(t)) issues.push({ code: 'AI_LIST', message: '번호·글머리표 목록은 문서처럼 보여요. 짧은 줄로 풀어 쓰세요.' });
  const long = t.split('\n').filter((l) => [...l.trim()].length > maxLine);
  if (long.length) issues.push({ code: 'AI_LONG_LINE', message: `${maxLine}자를 넘는 긴 줄이 ${long.length}개예요. 짧게 끊어 쓰세요.` });
  if (tone) issues.push(...toneIssues(t, tone));
  issues.push(...speechIssues(t));
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 4) {
    const ends = lines.map((l) => l.slice(-2));
    const same = ends.filter((e) => e === ends[0]).length;
    if (same >= Math.max(4, Math.ceil(lines.length * 0.7))) issues.push({ code: 'AI_MONOTONE', message: '모든 줄이 같은 어미로 끝나 기계적으로 보여요.' });
  }
  // 계정의 최근 글과 같은 방식으로 시작하면 피로감 → 다르게
  const first = (t.split('\n').map((l) => l.trim()).find(Boolean) || '').replace(/\s+/g, '');
  if (first && recentFirst.some((r) => { const x = String(r).replace(/\s+/g, ''); return x.slice(0, 6) === first.slice(0, 6) || copiedFrom(first, [x], 8).length; })) {
    issues.push({ code: 'AI_REPEAT', message: '최근 글과 비슷하게 시작해요. 첫 줄을 다른 방식으로 바꾸세요.' });
  }
  // 시작 단어가 달라도 같은 틀("…한 집 특징", "이거 만든 사람…")을 연달아 쓰면 계정 글이 다 똑같아 보임
  const frame = hookFrame(t);
  if (frame && recentFirst.some((r) => hookFrame(r)?.id === frame.id)) {
    issues.push({ code: 'AI_REPEAT_FRAME', message: `최근 글에서 이미 쓴 첫 줄 틀("${frame.label}")이에요. 이 상품에 맞는 다른 방식으로 시작하세요.` });
  }
  const hs = hearsay(t);
  if (hs) issues.push({ code: 'AI_HEARSAY', message: `전해 들은 말투("${hs}")는 직접 보지도 않은 사람처럼 들려요. 확인된 특징은 "~나와"·"~돼"·"~있어"처럼 직접 말하듯 단정하고, 영상·사진을 본 반응은 "보니까"·"~더라"로 쓰세요.` });
  const bait = commentBait(t);
  if (bait) issues.push({ code: 'COMMENT_BAIT', message: `본문에 댓글을 보거나 달게 하는 말("${bait}")이 있어요. 링크·정보는 첫 댓글에 자동으로 달리니 본문에서는 댓글 얘기를 빼고 포맷의 한마디로 맺으세요.` });
  const copied = copiedFrom(t, refs);
  if (copied.length) issues.push({ code: 'AI_COPY', message: `참고 글과 같은 문장이 있어요: "${copied[0]}…" 새 표현으로 바꾸세요.` });
  return { ok: issues.length === 0, issues };
}

/**
 * 말투(페르소나) 기준. "요"만 붙인다고 존댓말이 아니고, 첫 줄만 반말이거나 명사 뒤에 "요"만 붙이면
 * 누가 봐도 AI 글처럼 어색하다(다정한 존댓말 사례: "고민이잖아" + "있더라고요" + "식으로요").
 * register: banmal(반말) | haeyo(해요체) | plain(정보체: ~다·명사형)
 */
const TONES = {
  // 사용자가 고른 잘 되는 쇼핑글 본문 6개의 말투 (2026-12-11 사용자 요청: 쇼핑글 본문은 이 어투·어조·형식으로, 기본 말투)
  '스레드 썰체': {
    register: 'banmal',
    guide: [
      '스레드에서 친구한테 썰 풀듯 쓰는 반말이에요. ~요·~습니다는 한 번도 쓰지 않기.',
      '살아 있는 구어체(~더라·~거든·~잖아·~야·~네)로 쓰고, 음슴체(~함·~임·~됨)는 연속 2줄 이상 쓰지 않아요(가급적 쓰지 않기).',
      '끝맺음을 억지로 바꾸지 말고 말하듯 자연스럽게. 소리 내 읽어서 어색하면 고쳐요.',
      'ㅋㅋ·ㅠㅠ는 진짜 웃기거나 울컥한 줄에만(없어도 돼요). 이모지는 0~1개.',
    ],
    example: '방학 3일 차인데 벌써 기 빨림;;\n애들 놀 거리 찾다가 이거 발견했어\n한쪽은 마커, 한쪽은 자석판이라\n둘이 한 판씩 차지하면 안 싸울 듯ㅋㅋ\n이거 왜 이제 알았지?',
  },
  // 사용자가 고른 잘 되는 첫 줄 22개의 말투 (2026-12-11 사용자 요청: 쇼핑글 본문은 이 어투·어조·형식으로)
  '발랄한 해요체': {
    register: 'haeyo',
    guide: [
      'SNS에서 친한 언니·친구가 신나서 알려 주듯 톡톡 튀는 해요체예요. 기본은 해요체(~요·~세요·~죠·~거죠?!·~네요), 반말 어미(~야·~잖아·~더라·~거든·~지)와 딱딱한 ~습니다는 쓰지 않아요.',
      '첫 줄은 감탄·말리는 척·반전·질문처럼 짧고 세게, 느낌표·물음표(!, !!, ?!)로 리듬을 줘요. 가끔 "이게 정답!"·"요새는 ○○ 대신 이거"처럼 짧게 끊는 끝맺음을 섞어도 좋아요.',
      '설명하지 말고 장면·반응으로, 한 줄은 짧게. 다음 줄에서 첫 줄의 궁금증을 바로 풀어 주세요.',
      '명사·조사 뒤에 "요"만 붙인 끝맺음(~식으로요, ~정도요, ~거요)과 전해 들은 말투(~대요, ~다더라고요)는 쓰지 않아요. ㅋㅋ·ㅠ는 쓰더라도 한 번만.',
    ],
    example: '방학마다 애들 놀 거리 찾느라 지치셨죠?!\n양면 보드라는 게 있더라고요\n한쪽은 마커, 한쪽은 자석 붙이는 판이에요\n거실 벽 낙서는 이제 안녕~',
  },
  '친근한 반말': {
    register: 'banmal',
    guide: [
      '친한 친구나 동생한테 카톡하듯 쓰는 반말이에요. 첫 줄부터 마지막 줄까지 전부 반말로(~요·~습니다를 한 번도 섞지 않기).',
      '끝맺음은 말하듯 자연스럽게(~더라·~거든·~잖아·~네·~지? 등). 음슴체(~함·~임·~됨)는 연속 2줄 이상 쓰지 않고, 소리 내 읽어 어색하면 고쳐요.',
      '설명하지 말고 말하듯이. 주어·조사를 조금 빼도 괜찮아요.',
    ],
    example: '방학 되니까 애들 놀 거리 찾는 게 일이더라\n양면 보드라는 게 있던데\n한쪽은 마커, 한쪽은 자석 붙이는 판이야\n이 정도면 한 시간은 조용하지 않을까',
  },
  '다정한 존댓말': {
    register: 'haeyo',
    guide: [
      '동네 언니나 친한 이웃이 다정하게 알려주는 해요체예요. 첫 줄부터 마지막 줄까지 전부 해요체로(반말 ~야·~잖아·~더라·~지를 한 번도 섞지 않기, 딱딱한 ~습니다도 쓰지 않기).',
      '존댓말은 끝에 "요"만 붙이는 게 아니에요. 서술어를 갖춘 문장으로 끝내세요: ~더라고요, ~거든요, ~잖아요, ~던데요, ~네요, ~죠, ~ㄹ까요?, ~해도 좋아요.',
      '명사·조사 뒤에 "요"만 붙인 끝맺음(~식으로요, ~까지요, ~정도요, ~거요)은 쓰지 마세요. 전해 들은 말투(~다고 해요, ~대요, ~다더라고요)는 쓰지 마세요.',
      '독자에게는 호칭 없이 부드럽게 공감하세요(예: ~하시죠, ~하신 분들 많으시잖아요). 높임 "-시-"는 독자의 행동에만.',
    ],
    example: '방학이면 아이랑 집에서 뭐 하고 놀지 매일 고민되시죠\n양면 보드라는 게 있더라고요\n한쪽엔 마커로 그리고, 다른 쪽엔 자석을 붙이는 거예요\n원목이라 방에 세워 둬도 깔끔해 보이네요\n아이가 제일 먼저 뭘 그릴지 궁금해지더라고요',
  },
  '담백한 정보체': {
    register: 'plain',
    guide: [
      '감탄·호들갑 없이 사실을 짧게 전하는 정보체예요. 문장 끝은 "~다" 평서문이나 명사형(~가능, ~포함, ~추천)으로 통일하고, 해요체(~요)나 대화체 반말(~야·~잖아·~더라)은 섞지 않아요.',
      '한 줄에 정보 하나. 크기·재질·용도처럼 확인된 사실을 구체적으로 쓰세요.',
      '마지막 줄은 짧은 생각이나 질문 하나로 맺어도 좋아요(예: ~할 만하다, ~어느 쪽이 더 필요할지).',
    ],
    example: '양면 보드 이젤, 한쪽은 화이트보드 한쪽은 자석판\n원목 프레임이라 거실에 둬도 튀지 않는다\n마커 그림, 자석 교구, 가베 놀이까지 한 판으로 가능\n방학 동안 거실 한쪽 자리 내줄 만하다',
  },
  '유머러스': {
    register: 'banmal',
    guide: [
      '생활 속 웃픈 상황을 살짝 과장한 혼잣말·관찰로 웃기는 반말이에요. 첫 줄부터 마지막 줄까지 반말로 통일.',
      '억지 밈·유행어를 늘어놓지 말고 상황 자체로 웃기세요. ㅋㅋ는 한 번 이하. 상품 장점은 과장 없이 사실대로.',
    ],
    example: '방학 3일 차, 벽지가 도화지가 되는 중\n그래서 찾아봤지 합법적인 낙서판\n양면이라 한쪽은 마커, 한쪽은 자석이네\n이제 우리 집 벽도 좀 쉬어도 될 듯',
  },
};
/** 예전·직접 입력 말투도 가장 가까운 기준으로 */
function toneOf(label = '') {
  const t = String(label || '');
  // AI 완전자동: 화자·말투를 AI가 글마다 고르므로 고정 말투 검사(존댓말·반말 섞임)를 하지 않는다
  if (/자동/.test(t)) return { label: t, register: 'auto', guide: [] };
  if (TONES[t]) return { label: t, ...TONES[t] };
  if (/썰/.test(t)) return { label: t, ...TONES['스레드 썰체'], label_base: '스레드 썰체' };
  if (/발랄|톡톡|후킹/.test(t)) return { label: t, ...TONES['발랄한 해요체'], label_base: '발랄한 해요체' };
  if (/존댓|존대|해요/.test(t)) return { label: t, ...TONES['다정한 존댓말'], label_base: '다정한 존댓말' };
  if (/정보|담백|차분/.test(t)) return { label: t, ...TONES['담백한 정보체'], label_base: '담백한 정보체' };
  if (/유머|위트|웃/.test(t)) return { label: t, ...TONES['유머러스'], label_base: '유머러스' };
  return { label: t || '친근한 반말', ...TONES['친근한 반말'], label_base: '친근한 반말' };
}

/** 줄·문장의 끝맺음 종류: haeyo | formal | banmal | plain | none(명사·기호로 끝남) */
function endingOf(sentence) {
  const x = String(sentence || '').replace(/https?:\/\/\S+/g, '').replace(/(^|\s)#[^\s#]+/g, '').replace(EMOJI_RE, '').replace(/[\s.,!?~…ㅋㅎ^)"'”’\]]+$/u, '').trim();
  if (!x) return 'none';
  if (/(요|죠|세요|에요|예요)$/.test(x)) return 'haeyo';
  if (/(습니다|습니까|ㅂ니다|십시오)$/.test(x)) return 'formal';
  if (/(잖아|거든|더라|던데|이야|거야|건데|는데|구나|구먼|네|지|래|대|냐|니|자|걸|게|어|아|야)$/.test(x)) return 'banmal';
  if (/(다|음|함|임|듯|됨|중|가능|포함|추천)$/.test(x)) return 'plain';
  return 'none';
}
/** 명사·조사 뒤에 "요"만 붙인 어색한 존댓말 (식으로요, 까지요, 정도요, 거요) */
const NOUN_YO = /(으로|로|까지|정도|식|거|것|만|도|에서|이랑|하고|부터|처럼|보다|이요)요$/;
/**
 * 전해 들은 말투 ("나온다더라"·"자석판이래"·"좋대"·"된다고 하더라"·"있다던데"): 직접 보거나 써 보지 않은 사람처럼 들려서 쓰지 않는다.
 * "나오더라"(본 것)·"만들래"(의지)·"사달라고 할 듯"(예상)·"자라더라"는 전언이 아님.
 */
const END = '(?=$|[\\s.,!?~…ㅋㅎ])';
const LINE_END = '(?=\\s*(?:$|\\n)|[.,!?~…ㅋㅎ])';
// 받침 ㄴ 글자 + "대" = "~ㄴ대"(나온대·난대·된대). 명사로 자주 끝나는 반대·군대·연대·현대·환대·시간대는 뺌
const NIEUN = `(?<!시)[${Array.from({ length: 399 }, (_, i) => String.fromCharCode(0xAC00 + i * 28 + 4)).filter((c) => !'반군연현환'.includes(c)).join('')}]`;
const HEARSAY = new RegExp([
  '다(?:더라|던데|던가|더군)', '(?<!자)라(?:더라|던데|던가|더군)',
  `(?:다|라)고\\s?(?:하더라|하던데|하네|하네요|해요|하더라고요|하던가|하죠|함|한다|들\\s?하)${END}`,
  `(?:다|라)네${END}`, `이래(?:요)?${END}`,
  `(?:있|없|좋|하|됐|했|싸|작)대(?:요)?${END}`,
  // ㄴ 받침 + 대 는 문장 끝(줄 끝·문장부호)에서만: "싱크대 구석"·"세면대 위" 같은 명사를 잡지 않게. 끝에 오기 쉬운 명사(세면대·계산대·운전대·수전대·안대)는 뺌
  `${NIEUN}(?<!세면|계산|운전|수전|안)대(?:요)?${LINE_END}`,
].join('|'), 'u');
const hearsay = (text) => String(text || '').match(HEARSAY)?.[0] || null;

function toneIssues(text, tone) {
  const tn = toneOf(tone);
  const units = String(text || '').split('\n').flatMap((l) => l.split(/(?<=[.?!])\s+/)).map((u) => u.trim()).filter(Boolean);
  const kinds = units.map((u) => ({ u, k: endingOf(u), bare: u.replace(EMOJI_RE, '').replace(/[\s.,!?~…ㅋㅎ]+$/u, '').trim() }));
  const pick = (k) => kinds.filter((x) => x.k === k).map((x) => x.u);
  const q = (arr) => arr.slice(0, 2).map((x) => `"${[...x].slice(-14).join('')}"`).join(', ');
  const issues = [];
  if (tn.register === 'haeyo') {
    // "~는데.."·"~니까…"처럼 말줄임으로 끝나는 이음말은 해요체 글에서도 자연스러움 (예: "머리 말리는 시간이 제일 아까웠는데..")
    const ban = kinds.filter((x) => x.k === 'banmal' && !/(는데|던데|은데|니까|라서|어서|아서)\s*(\.{2,}|…+)$/u.test(x.u)).map((x) => x.u);
    if (ban.length) issues.push({ code: 'AI_TONE', message: `${tn.label_base || tn.label}인데 반말 문장이 섞여 있어요: ${q(ban)}. 모든 문장을 해요체로 맞추세요.` });
    const formal = pick('formal');
    if (formal.length) issues.push({ code: 'AI_TONE', message: `"~습니다"는 딱딱해요: ${q(formal)}. 다정한 해요체로 바꾸세요.` });
    const nounYo = kinds.filter((x) => NOUN_YO.test(x.bare)).map((x) => x.u);
    if (nounYo.length) issues.push({ code: 'AI_TONE', message: `명사·조사 뒤에 "요"만 붙인 어색한 존댓말이 있어요: ${q(nounYo)}. 서술어를 갖춘 문장으로 끝내세요(예: ~하는 거예요, ~할 수 있어요).` });
  } else if (tn.register === 'banmal') {
    const yo = [...pick('haeyo'), ...pick('formal')];
    if (yo.length) issues.push({ code: 'AI_TONE', message: `${tn.label_base || tn.label} 말투인데 존댓말 문장이 섞여 있어요: ${q(yo)}. 모든 문장을 반말로 맞추세요.` });
  } else if (tn.register === 'plain') {
    const yo = [...pick('haeyo'), ...pick('formal')];
    if (yo.length) issues.push({ code: 'AI_TONE', message: `담백한 정보체인데 "~요/~습니다" 문장이 섞여 있어요: ${q(yo)}. "~다"나 명사형으로 맞추세요.` });
    const chat = kinds.filter((x) => x.k === 'banmal' && /(잖아|거든|더라|던데|야|지)$/.test(x.bare)).map((x) => x.u);
    if (chat.length > 1) issues.push({ code: 'AI_TONE', message: `정보체인데 대화체 반말(~잖아·~더라)이 섞여 있어요: ${q(chat)}.` });
  }
  return issues;
}

/** 글 작성 지시문에 넣는 말투 기준 (설정한 말투 그대로, 예시는 느낌만) */
function tonePrompt(tone, { example = true } = {}) {
  const tn = toneOf(tone);
  return [
    `[말투 — 반드시 지키기: ${tn.label}]`,
    ...tn.guide.map((x) => `- ${x}`),
    '- 참고 글·콘셉트 아이디어의 말투가 달라도 말투는 이 설정을 따르세요(구조·리듬만 참고).',
    ...(example ? [`- 말투 느낌 예시(다른 상품 예시라 문장은 베끼지 말 것):\n${tn.example.split('\n').map((l) => `  ${l}`).join('\n')}`] : []),
  ];
}

/** 마무리 한마디 예시를 말투에 맞게 (댓글을 보라는 문장은 쓰지 않음) */
function endingExamples(tone) {
  return {
    banmal: '"이건 좀 탐나네"·"왜 이제 나온 거냐"',
    haeyo: '"이건 좀 탐나네요"·"왜 이제야 나왔을까요"',
    plain: '"이건 좀 탐남"·"진작 나왔어야 할 물건"',
  }[toneOf(tone).register];
}

/**
 * 본문에서 댓글을 보거나 달게 하는 문장 ("댓글 봐"·"댓글에 남겨둠"·"댓글로 알려줘"·"아래 링크"·"👇" 등).
 * 링크·상품 정보는 첫 댓글에 자동으로 달리니 본문에서 댓글로 안내하지 않는다.
 */
const COMMENT_BAIT = /댓글|덧글|답글|👇|⬇|☟|아래\s*(링크|참고|확인|정보)|밑에\s*(링크|남겨|정리)|링크는?\s*(아래|밑|프로필)|프로필\s*링크/u;
/**
 * 릴스 나레이션의 마무리("댓글에 정보 올려 놓을게요") — 이 문체의 정해진 끝맺음이라 댓글 유도로 보지 않는다
 * (2026-12-18 사용자 지시: "정보 올려 놓을게요"). 이 말이 든 줄만 예외로 남긴다.
 */
const NARRATION_CTA = /(?:댓글에\s*)?정보\s*(?:올려|남겨|모아)\s*놓을게요?/u;
const commentBait = (text) => String(text || '').replace(NARRATION_CTA, '').match(COMMENT_BAIT)?.[0] || null;
/** 댓글 유도 문장이 든 줄을 뺀다 (모델 재작성 후에도 남았을 때만 쓰는 마지막 정리). 다 빠지면 원문 그대로 */
function stripCommentBait(text) {
  const lines = String(text || '').split('\n');
  const kept = lines.filter((l) => !COMMENT_BAIT.test(l.replace(NARRATION_CTA, '')));
  return kept.some((l) => l.trim()) ? kept.join('\n').replace(/\n{3,}/g, '\n\n').trim() : String(text || '');
}

/** 재작성 후에도 남은 기계적인 문제를 서버에서 정리 (의미를 바꾸는 단어 치환은 하지 않음) */
function cleanup(text) {
  let t = String(text || '');
  let n = 0;
  t = t.replace(EMOJI_RE, (m) => (++n <= MAX_EMOJI ? m : ''));
  let e = 0;
  t = t.replace(/[!！]+/g, (m) => (++e <= MAX_EXCLAIM ? '!'.repeat(Math.min(m.length, MAX_EXCLAIM_RUN)) : '.'));
  t = t.replace(/\s*[—–]\s*/g, ' ');
  t = t.replace(/^\s*여러분[,\s]*/gm, '');
  let h = 0;
  t = t.replace(/(^|\s)(#[^\s#]+)/g, (m, sp, tag) => (++h <= 1 ? `${sp}${tag}` : sp));
  return t.replace(/[ \t]{2,}/g, ' ').replace(/ +\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const HEARSAY_RULE = '전해 들은 말투("~다더라"·"~래"·"~대"·"~다고 하더라"·"~라던데") 금지. 직접 보고 말하는 사람처럼: 확인된 특징은 "~나와"·"~돼"·"~있어"처럼 단정하고, 영상·사진을 본 반응은 "보니까"·"보자마자"·"~더라"로.';
const BAIT_RULE = '"댓글 봐"·"댓글 확인"·"정보는 댓글에"·"댓글에 남겨둠"·"댓글로 알려줘"처럼 댓글을 보거나 달게 하는 문장, "아래 링크"·"👇" 같은 안내, "구매하세요"·"링크 클릭" 같은 판매 문구는 본문 어디에도 쓰지 마세요(링크·정보는 첫 댓글에 자동으로 달려요). 매번 같은 마무리 금지.';
/** 프롬프트에 넣는 필수 규칙 (모든 글 공통) */
const RULES = [
  '광고처럼 시작하지 마세요("오늘 소개할", "여러분", "꿀템 공유합니다" 금지). 첫 줄은 실제 사람이 툭 던지는 혼잣말·상황·질문으로.',
  '"~해보세요!", "강력 추천", "추천드립니다", "인생템", "역대급", "놓치지 마세요", "지금 바로" 같은 상투적 홍보·재촉 표현 금지.',
  '"완벽한·최고의·혁신적" 같은 광고 형용사, "결론적으로·무엇보다·뿐만 아니라" 같은 글쓰기 교과서식 접속어 금지.',
  `이모지 ${MAX_EMOJI}개 이하, 느낌표는 첫 줄 반응처럼 강조할 곳 ${MAX_EXCLAIM}군데까지("!!"까지), 해시태그 1개 이하. 긴 대시(—)·번호 목록·글머리표 금지.`,
  `한 줄은 ${MAX_LINE}자 이내로 짧게 끊고, 문장 길이와 어미를 섞어 리듬을 주세요(모든 줄을 같은 어미로 끝내지 않기).`,
  '"~잖아요"는 글 전체에서 한 번 이하로(두 줄 연속 금지), 앞뒤 문장·줄의 끝맺음이 같은 어미로 연달아 반복되지 않게 변주하세요. "~만들어 주는 제품이에요"·"~하는 제품이에요"·"~사용할 수 있어요" 같은 AI 상품 설명서·요약투 금지 — 사람이 말하듯 담백하게. 음슴체(~함·~임·~됨)는 연속 2줄 이상 쓰지 않고(가급적 쓰지 않고), ~더라·~거든·~잖아·~더라고요·~네 같은 살아 있는 구어체로 쓰세요.',
  '매끄러운 요약문보다 약간 투박해도 실제 사람 말투가 좋아요. 확인된 사실 안에서 구체적인 상황·숫자 하나를 넣으세요.',
  HEARSAY_RULE,
  `마지막 줄은 포맷의 반전이나 짧은 감상 한마디로 맺기(예: ${endingExamples()} 같은 결). ${BAIT_RULE}`,
];
/** 말투에 맞춘 필수 규칙 (마무리 예시를 그 말투로) */
function rulesFor(tone) {
  if (!tone) return RULES;
  return RULES.map((r, i) => (i === RULES.length - 1
    ? `마지막 줄은 포맷의 반전이나 짧은 감상 한마디로 맺기(예: ${endingExamples(tone)} 같은 결, 설정한 말투 그대로). ${BAIT_RULE}`
    : r));
}

module.exports = { FOREIGN_PLATFORMS, FOREIGN_PLATFORM_REASONS, foreignPlatformHits, stripForeignPlatforms, hearsay, HEARSAY, HOOK_FRAMES, hookFrame, detect, cleanup, copiedFrom, speechIssues, SPEECH_MSGS, SAME_ENDING, AI_CATALOG, RULES, BANNED, TONES, toneOf, endingOf, toneIssues, tonePrompt, rulesFor, endingExamples, commentBait, stripCommentBait, COMMENT_BAIT, NARRATION_CTA, MAX_LINE, NARRATION_MAX_LINE };
