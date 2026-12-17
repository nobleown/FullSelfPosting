'use strict';
const db = require('../db');
const settings = require('../settings');
const products = require('./products');
const reeltitle = require('./reeltitle');
const { AppError } = require('../errors');

/**
 * 영상 타이틀 문구: 상품명 나열 대신 상품으로 후킹(어그로)하는 짧은 한 줄 (사용자 요청 2026-12-15:
 * "무선 리모컨 전동 접이식 소파베드" 처럼 짓지 말고 후킹+어그로식으로) + 끝에 어울리는 이모지 하나.
 * 유형은 사용자가 고른 Threads 첫 줄 후킹(hooks.FIRST_LINE_HOOKS)을 영상 위 짧은 한 줄로 줄인 것.
 * 같이 영상에 넣을 배경음악 분위기(bgm.MOODS)도 고른다 (따로 부르지 않고 같은 호출에서).
 * 예시는 다른 상품으로만 보여 주고(베끼기 방지), 확인된 특징에 없는 기능·숫자·화제성은 쓰지 않는다.
 */
const TITLE_HOOKS = [
  { id: 'misbelief', label: '착각 반전', tpl: '이게 ○○라고요? / ○○인 줄 알았는데', ex: ['이게 자동차 키라고요?', '휴지 케이스인 줄 알았는데'] },
  { id: 'transform', label: '순간 변신', tpl: '○○ 하나로 ○○가 ○○로 / 누르면 ○○ 됨', ex: ['버튼 하나로 선반이 식탁', '펼치면 바로 캠핑 의자'] },
  { id: 'reverse_warn', label: '반어 경고', tpl: '○○ 사기 전에 멈추세요 / ○○한테 보여주지 마세요', ex: ['수납장 사기 전에 멈추세요', '강아지한테 보여주지 마세요'] },
  { id: 'found', label: '왜 아무도 안 알려줌', tpl: '이거 왜 아무도 안 알려줌? / ○○ 이제 알았음', ex: ['이거 왜 아무도 안 알려줌?', '콘센트 위 공간 이제 알았음'] },
  { id: 'our_way', label: '정답 선언', tpl: '좁은 ○○은 이게 정답 / 요즘은 ○○ 대신 이거', ex: ['좁은 욕실은 이게 정답', '요즘은 빨래 건조대 대신 이거'] },
  { id: 'maker', label: '만든 사람 소환', tpl: '이거 만든 사람 천재 / 만든 사람 상 줘야 함', ex: ['이거 만든 사람 천재', '만든 사람 상 줘야 함'] },
  { id: 'target', label: '대상 저격', tpl: '○○ 사는 사람 필독 / ○○ 고민이면 이거', ex: ['원룸 사는 사람 필독', '설거지 쌓이는 집 주목'] },
  { id: 'pain', label: '불편 저격', tpl: '아직도 ○○ 하세요? / ○○가 제일 귀찮았는데', ex: ['아직도 손으로 짜세요?', '이불 개는 게 제일 귀찮았는데'] },
  { id: 'replace', label: '갈아타기', tpl: '○○ 다 버리게 생김 / 이제 ○○ 필요 없음', ex: ['빨래집게 다 버리게 생김', '이제 수납장 필요 없음'] },
];
const TYPE_IDS = TITLE_HOOKS.map((h) => h.id);
const typeLabel = (id) => TITLE_HOOKS.find((h) => h.id === id)?.label || '';
const MAX_CHARS = 20; // 한눈에 읽히게 (영상에는 2줄·24자까지 들어가지만 후킹 타이틀은 짧게). 끝 이모지는 세지 않음
// 근거 없는 과장·화제성 (공정위 표시광고 · 사용자가 정한 쇼핑글 규칙과 같은 결)
const HYPE = /최저가|1위|무조건|100\s*%|완벽|역대급|품절|대란|난리|전부\s*해결|평생/;

/** 상품명·스펙을 늘어놓은 것인지 (예: "무선 리모컨 전동 접이식 소파베드") — 상품명 단어가 2개 이상이고 60% 이상 */
function nameLike(title, name) {
  const norm = (s) => String(s || '').replace(/\[[^\]]*\]|\([^)]*\)|【[^】]*】/g, ' ').toLowerCase();
  const words = (s) => norm(s).split(/[^0-9a-z가-힣]+/).filter(Boolean);
  const nameWords = new Set(words(name).filter((w) => w.length >= 2));
  const ws = words(title);
  if (!ws.length || !nameWords.size) return false;
  const hit = ws.filter((w) => nameWords.has(w)).length;
  return hit >= 2 && hit / ws.length >= 0.6;
}

/** 후보 하나 검사: 문제 목록 (비면 통과) */
function titleIssues(text, { name = '', actuallyUsed = false } = {}) {
  const t = reeltitle.textOf(text).replace(/\n/g, ' ');
  const out = [];
  if (!t.trim()) return ['비어 있어요'];
  if ([...t].length > MAX_CHARS) out.push(`${MAX_CHARS}자 넘음`);
  if (nameLike(t, name)) out.push('상품명 나열');
  if (HYPE.test(t)) out.push('근거 없는 과장');
  if ((t.match(/[?!]/g) || []).length > 1) out.push('물음표·느낌표 2개 이상');
  if (!actuallyUsed && require('./writer').findFakeReview(t).length) out.push('써 본 것처럼 보이는 표현');
  return out;
}

/** 프롬프트에 넣을 규칙 (인스타그램 본문을 쓸 때와 따로 추천받을 때 같이 씀) */
function rulesPrompt({ n = 3, actuallyUsed = false } = {}) {
  return [
    `[영상 타이틀 — 영상 위에 처음부터 끝까지 크게 떠 있는 한 줄, 서로 다른 유형으로 ${n}개, 스크롤을 가장 세게 멈출 것을 맨 앞에]`,
    '- 상품명·스펙을 늘어놓지 않기 (✗ "무선 리모컨 전동 접이식 소파베드", ✗ "실리콘 냉장고 선반 매트"). 무엇인지 짐작되는 쉬운 말(소파·침대·선반 등)은 1개까지만.',
    '- 상품으로 후킹: 반전·경고·변신·궁금증으로 "뭔데?" 하고 영상을 끝까지 보게. 단, 영상·상품과 맞는 말만 (낚시 금지).',
    `- text: 띄어쓰기 포함 8~16자 (최대 ${MAX_CHARS}자), 한눈에 읽히게. 이모지·따옴표·해시태그 없이, 물음표·느낌표는 1개까지.`,
    `- emoji: 타이틀 끝에 붙일, 문구·상품과 어울리는 이모지 1개 (이 중에서만: ${reeltitle.EMOJIS.join(' ')})`,
    '- 확인된 특징에 없는 기능·숫자·효과, "최저가·1위·무조건·100%·완벽·역대급·품절·난리" 같은 근거 없는 과장·화제성 금지.',
    actuallyUsed ? '- 작성자가 써 본 상품이라 경험담 말투도 괜찮아요.' : '- 작성자는 안 써 봤어요: "써 보니·샀는데·인생템·내돈내산" 같은 경험 표현 금지 (공정위 추천·보증 심사지침).',
    '[유형 — 사용자가 고른 후킹 첫 줄을 1초용으로 줄인 것. 예시는 다른 상품이라 문장을 가져오지 말고 결만 참고]',
    ...TITLE_HOOKS.map((h) => `- ${h.id} (${h.label}): ${h.tpl} · 예) ${h.ex.join(' / ')}`),
  ].join('\n');
}

/** 모델 응답 → 통과한 후보 [{ text, type, type_label }] (겹치는 것·문제 있는 것 빼기) */
function pick(list, { name = '', actuallyUsed = false } = {}) {
  const seen = new Set();
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const raw = typeof x === 'string' ? x : x?.text;
    const text = reeltitle.clean(raw);
    const key = reeltitle.textOf(text).replace(/\s+/g, '');
    if (!text || seen.has(key) || titleIssues(text, { name, actuallyUsed }).length) continue;
    seen.add(key);
    const type = TYPE_IDS.includes(x?.type) ? x.type : '';
    // 끝 이모지: 모델이 고른 것(목록에 있는 것) → 문구 끝에 쓴 것 → 문구·상품에 맞춰 자동
    const body = reeltitle.textOf(text);
    const emoji = reeltitle.emojiOf(x?.emoji) || reeltitle.parse(text).emoji || reeltitle.pickEmoji(body, name);
    out.push({ text: `${body} ${emoji}`, type, type_label: typeLabel(type), emoji });
  }
  return out;
}

const MOODS = () => require('./bgm').MOOD_IDS;
const SCHEMA = {
  claude: { type: 'object', additionalProperties: false, required: ['titles', 'mood'], properties: { titles: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'type', 'emoji'], properties: { text: { type: 'string' }, type: { type: 'string', enum: TYPE_IDS }, emoji: { type: 'string' } } } }, mood: { type: 'string', enum: MOODS() } } },
  gemini: { type: 'OBJECT', required: ['titles', 'mood'], properties: { titles: { type: 'ARRAY', items: { type: 'OBJECT', required: ['text', 'type', 'emoji'], properties: { text: { type: 'STRING' }, type: { type: 'STRING', enum: TYPE_IDS }, emoji: { type: 'STRING' } } } }, mood: { type: 'STRING', enum: MOODS() } } },
};
async function callModel(ownerId, provider, { system, prompt }) {
  if (provider === 'claude') {
    const r = await require('../providers/claude').generateJSON({ ownerId, system, prompt, schema: SCHEMA.claude });
    return { json: r.json, model: r.model, krw: r.cost_krw || 0, provider: 'anthropic', status: 'actual_usage' };
  }
  const r = await require('../providers/gemini').generateJSON({ ownerId, system, parts: [{ text: prompt }], temperature: 0.9, schema: SCHEMA.gemini });
  return { json: r.json, model: r.model, krw: settings.getSection('budget').gemini_call_krw || 0, provider: 'gemini', status: 'estimated' };
}

/** 상품 정보 (인스타그램 본문 쓰기와 같은 근거) */
function facts(p) {
  const info = db.J(p.attributes, {}).product_info || null;
  const a = require('./analysis').latest(p.id)?.analysis;
  const cand = p.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const draft = db.J(p.draft, {});
  return {
    name: cand?.name || p.title || '',
    summary: info?.summary || '',
    features: [...new Set([...(a?.verified_features || []), ...(info?.features || [])].map((x) => String(x).trim()).filter(Boolean))].slice(0, 10),
    targets: (info?.target_users || []).slice(0, 4),
    keyPoints: String(draft.key_points || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    threadsPost: String(draft.post_text || '').trim(),
    igHook: String(draft.ig?.parts?.hook || '').trim(),
  };
}

/**
 * 후킹 타이틀 추천 { titles: [{ text, type, type_label }], reel_title, model }
 * 고른 첫 후보를 상품 초안(draft.ig.reel_title)에 저장 → 타이틀을 비워 둔 예약은 이 문구로 들어간다.
 */
async function suggest(ownerId, productId, { n = 5, actually_used = false, avoid = [] } = {}) {
  const p = products.getOwned(productId, ownerId);
  const budget = require('./budget');
  const left = budget.inProbe() ? 50 : budget.productSpent(productId).remaining;
  if (left < 1) throw new AppError('BUDGET_EXCEEDED', { message: `스레드 1개 비용 상한(${budget.productSpent(productId).cap}원)에 도달해 타이틀을 추천받을 수 없어요.` });
  const f = facts(p);
  const used = !!actually_used;
  const skip = (Array.isArray(avoid) ? avoid : []).map((x) => reeltitle.textOf(x)).filter(Boolean).slice(0, 10);
  const provider = require('./writer').pickWriter(ownerId);
  const system = '당신은 한국 쇼핑 숏폼(인스타그램 릴스·Threads·페이스북) 계정 운영자입니다. 영상 위에 떠서 스크롤을 멈추게 하는 짧은 타이틀을 짓습니다. 과장·거짓 없이, 상품으로 궁금하게 만듭니다.';
  const moods = require('./bgm').MOODS;
  const prompt = [
    `영상 타이틀 후보 ${n}개를 한국어로 지어 주세요. titles 는 [{ text, type, emoji }] (type 은 아래 유형 id).`,
    `mood: 이 상품 영상에 어울리는 배경음악 분위기 하나 (${Object.entries(moods).map(([k, v]) => `${k}=${v.label}`).join(', ')})`,
    '',
    `[상품] ${f.name}`,
    f.summary ? `[요약] ${f.summary}` : '',
    f.features.length ? `[확인된 특징] ${f.features.join(' / ')}` : '',
    f.targets.length ? `[잘 맞는 사람] ${f.targets.join(' / ')}` : '',
    f.keyPoints ? `[꼭 강조할 포인트] ${f.keyPoints}` : '',
    f.threadsPost ? `[같은 상품 Threads 글 — 장면만 참고] ${f.threadsPost.split('\n').join(' ⏎ ')}` : '',
    f.igHook ? `[인스타그램 본문 첫 줄 — 그대로 쓰지 말고 다른 말로] ${f.igHook}` : '',
    skip.length ? `[이미 본 후보 — 다른 걸로] ${skip.join(' / ')}` : '',
    '',
    rulesPrompt({ n, actuallyUsed: used }),
  ].filter((x) => x !== '').join('\n');
  let r = await callModel(ownerId, provider, { system, prompt });
  let cost = r.krw;
  const keep = (list) => pick(list, { name: f.name, actuallyUsed: used }).filter((x) => !skip.includes(reeltitle.textOf(x.text)));
  let titles = keep(r.json?.titles);
  if (titles.length < 2) {
    const bad = (Array.isArray(r.json?.titles) ? r.json.titles : []).map((x) => `${reeltitle.clean(x?.text || x)} (${titleIssues(reeltitle.clean(x?.text || x), { name: f.name, actuallyUsed: used }).join('·') || '겹침'})`);
    const r2 = await callModel(ownerId, provider, { system, prompt: `${prompt}\n\n아래 후보는 규칙에 안 맞아 뺐어요. 다시 지어 주세요: ${bad.join(' / ')}` });
    cost += r2.krw;
    const more = keep(r2.json?.titles);
    titles = [...titles, ...more.filter((x) => !titles.some((y) => reeltitle.textOf(y.text) === reeltitle.textOf(x.text)))];
    r = { ...r2, json: { ...r2.json, mood: r2.json?.mood || r.json?.mood } };
  }
  if (cost) budget.recordSpent({ ownerId, productId, provider: r.provider, modelId: r.model, krw: cost, note: '릴스 타이틀 추천', status: r.status });
  if (!titles.length) throw new AppError('GENERATION_FAILED', { message: '규칙에 맞는 타이틀을 만들지 못했어요. 다시 눌러 주세요.' });
  titles = titles.slice(0, n);
  const mood = require('./bgm').MOOD_IDS.includes(r.json?.mood) ? r.json.mood : null;
  remember(ownerId, productId, titles, mood);
  return { titles, reel_title: titles[0].text, mood, model: r.model };
}

/** 추천 결과를 상품 초안에 (draft.ig 는 본문·고정 댓글도 있어 합쳐서 저장) */
function remember(ownerId, productId, titles, mood = null) {
  const p = db.one('SELECT draft FROM products WHERE id = ?', productId);
  const d = db.J(p?.draft, {});
  products.patch(ownerId, productId, { draft: { ig: { ...(d.ig || {}), reel_title: titles[0]?.text || '', reel_titles: titles, reel_title_kind: 'hook', ...(mood ? { bgm_mood: mood } : {}) } } });
}

/** 초안의 자동 타이틀이 후킹형인지 (예전 규칙으로 지었거나 상품명 같으면 false → 다시 추천) */
function draftHasHook(d, name) {
  const t = reeltitle.clean(d?.ig?.reel_title || d?.ig?.parts?.reel_title || '');
  return !!t && d?.ig?.reel_title_kind === 'hook' && !nameLike(t, name);
}

/**
 * 게시 전 (작업 루프·게시 직전): 타이틀을 비워 둔 인스타그램 예약인데 후킹 타이틀이 아직 없으면 한 번 추천받아 둔다.
 * 실패해도 게시는 그대로 (본문 첫 줄 → 상품명으로).
 */
async function ensureFor(post) {
  if (typeof post.video_title === 'string' || !post.product_id) return false;
  const p = db.one('SELECT id, owner_id, title, draft, matched_candidate_id FROM products WHERE id = ?', post.product_id);
  if (!p) return false;
  const d = db.J(p.draft, {});
  const cand = p.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  if (draftHasHook(d, cand?.name || p.title) || d.ig?.reel_title_tried_at) return false;
  // 같은 상품으로 계속 다시 부르지 않게 (실패해도 한 번만)
  products.patch(p.owner_id, p.id, { draft: { ig: { ...(d.ig || {}), reel_title_tried_at: db.now() } } });
  await suggest(p.owner_id, p.id, { n: 3, actually_used: !!d.actually_used });
  return true;
}

module.exports = { TITLE_HOOKS, TYPE_IDS, MAX_CHARS, nameLike, titleIssues, rulesPrompt, pick, suggest, remember, draftHasHook, ensureFor, typeLabel };
