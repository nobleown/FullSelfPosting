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
  [/완벽한|최고의|혁신적|획기적|압도적|독보적/, '최상급·광고 형용사'],
  [/결론적으로|무엇보다도?|뿐만\s?아니라|그렇다면|라는\s?점에서/, '글쓰기 교과서 같은 접속 표현'],
  [/효과적으로|손쉽게\s?해결|한\s?번에\s?해결|고민\s?끝/, '정형화된 해결 문구'],
  [/만족도\s?(100|최고)|후회\s?없는\s?선택|선택이\s?아닌\s?필수/, '상투적 마무리'],
];

const EMOJI_RE = /\p{Extended_Pictographic}/gu;
const MAX_EMOJI = 2;
const MAX_EXCLAIM = 1;
const MAX_LINE = 40;

function strip(text, { remove = [] } = {}) {
  let t = String(text || '');
  for (const r of remove.filter(Boolean)) t = t.split(r).join('');
  return t.replace(/https?:\/\/\S+/g, '');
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
function detect(text, { tone = '', refs = [], remove = [], recentFirst = [] } = {}) {
  const t = strip(text, { remove });
  const issues = [];
  for (const [re, label] of BANNED) {
    const m = t.match(re);
    if (m) issues.push({ code: 'AI_PHRASE', message: `${label}: "${m[0]}"` });
  }
  const emoji = (t.match(EMOJI_RE) || []).length;
  if (emoji > MAX_EMOJI) issues.push({ code: 'AI_EMOJI', message: `이모지가 ${emoji}개예요 (최대 ${MAX_EMOJI}개).` });
  const ex = (t.match(/[!！]/g) || []).length;
  if (ex > MAX_EXCLAIM) issues.push({ code: 'AI_EXCLAIM', message: `느낌표가 ${ex}개예요 (최대 ${MAX_EXCLAIM}개).` });
  const tags = (t.match(/(^|\s)#[^\s#]+/g) || []).length;
  if (tags > 1) issues.push({ code: 'AI_HASHTAG', message: `해시태그가 ${tags}개예요 (최대 1개).` });
  if (/[—–]/.test(t)) issues.push({ code: 'AI_PUNCT', message: '긴 대시(—)는 AI 글에서 자주 보이는 문장부호예요.' });
  if (/^\s*([•▪◦]|\d+\.)\s/m.test(t)) issues.push({ code: 'AI_LIST', message: '번호·글머리표 목록은 문서처럼 보여요. 짧은 줄로 풀어 쓰세요.' });
  const long = t.split('\n').filter((l) => [...l.trim()].length > MAX_LINE);
  if (long.length) issues.push({ code: 'AI_LONG_LINE', message: `${MAX_LINE}자를 넘는 긴 줄이 ${long.length}개예요. 짧게 끊어 쓰세요.` });
  if (/반말/.test(tone) && /(습니다|합니다|입니다|됩니다)[.!]?\s*$/m.test(t)) issues.push({ code: 'AI_TONE', message: '반말 말투인데 "~습니다" 문장이 섞여 있어요.' });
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
  const copied = copiedFrom(t, refs);
  if (copied.length) issues.push({ code: 'AI_COPY', message: `참고 글과 같은 문장이 있어요: "${copied[0]}…" 새 표현으로 바꾸세요.` });
  return { ok: issues.length === 0, issues };
}

/** 재작성 후에도 남은 기계적인 문제를 서버에서 정리 (의미를 바꾸는 단어 치환은 하지 않음) */
function cleanup(text) {
  let t = String(text || '');
  let n = 0;
  t = t.replace(EMOJI_RE, (m) => (++n <= MAX_EMOJI ? m : ''));
  let e = 0;
  t = t.replace(/[!！]+/g, () => (++e <= MAX_EXCLAIM ? '!' : '.'));
  t = t.replace(/\s*[—–]\s*/g, ' ');
  t = t.replace(/^\s*여러분[,\s]*/gm, '');
  let h = 0;
  t = t.replace(/(^|\s)(#[^\s#]+)/g, (m, sp, tag) => (++h <= 1 ? `${sp}${tag}` : sp));
  return t.replace(/[ \t]{2,}/g, ' ').replace(/ +\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 프롬프트에 넣는 필수 규칙 (모든 글 공통) */
const RULES = [
  '광고처럼 시작하지 마세요("오늘 소개할", "여러분", "꿀템 공유합니다" 금지). 첫 줄은 실제 사람이 툭 던지는 혼잣말·상황·질문으로.',
  '"~해보세요!", "강력 추천", "추천드립니다", "인생템", "역대급", "놓치지 마세요", "지금 바로" 같은 상투적 홍보·재촉 표현 금지.',
  '"완벽한·최고의·혁신적" 같은 광고 형용사, "결론적으로·무엇보다·뿐만 아니라" 같은 글쓰기 교과서식 접속어 금지.',
  `이모지 ${MAX_EMOJI}개 이하, 느낌표 ${MAX_EXCLAIM}개 이하, 해시태그 1개 이하. 긴 대시(—)·번호 목록·글머리표 금지.`,
  `한 줄은 ${MAX_LINE}자 이내로 짧게 끊고, 문장 길이와 어미를 섞어 리듬을 주세요(모든 줄을 같은 어미로 끝내지 않기).`,
  '매끄러운 요약문보다 약간 투박해도 실제 사람 말투가 좋아요. 확인된 사실 안에서 구체적인 상황·숫자 하나를 넣으세요.',
  '마지막 줄은 댓글로 자연스럽게 이어지게: 경험을 묻는 공감 질문이나, "어디 거냐고 물어볼까 봐 댓글에 남겨둠"·"궁금한 사람은 댓글 봐"처럼 친구에게 말하듯 댓글을 보게 만드는 한 줄. "구매하세요"·"링크 클릭" 같은 판매 문구 금지. 매번 같은 마무리 금지.',
];

module.exports = { detect, cleanup, copiedFrom, RULES, BANNED };
