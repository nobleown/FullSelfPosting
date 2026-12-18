'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const products = require('./products');
const social = require('./social');
const { AppError } = require('../errors');
const { logError } = require('./logs');
const reel = require('./reelstyle');

/**
 * 인스타그램 쇼핑 게시물 본문 (2026-12-18 2차 릴스 나레이션 기준)
 *  - 고정 문구(프로필링크 번호 안내 · 계정)는 서버가 넣고, 나머지 글만 AI가 쓴다. 댓글 DM 안내는 넣지 않는다 (사용자 요청).
 *  - 본문은 기존 구어체 존댓말 릴스 나레이션 기조 그대로, 4줄 정도·한 줄 25자 전후(80~120자)로 압축한다.
 *    마지막 줄에 "정보 올려 놓을게요"를 남긴다. 스레드·페이스북은 같은 기조를 편한 반말 4줄로 쓴다 (writer.js).
 *  - 써 보지 않은 상품은 써 본 것처럼 쓰지 않는다 (공정위 추천·보증 심사지침), 링크·가격 단정·최고/1위 표현 금지.
 */
const USER_EXAMPLE = reel.INSTAGRAM_EXAMPLE; // 기준 글 (구어체 존댓말 4줄 · 한 줄 25자 전후 · 마지막 줄에 정보 올려 놓을게요)
const EXAMPLE_SENTENCES = USER_EXAMPLE.split('\n').map((l) => l.replace(/\p{Extended_Pictographic}️?/gu, '').trim()).filter((l) => l.length >= 12 && !l.startsWith('[') && !l.startsWith('#'));

const MAX_CAPTION = 2200; // 인스타그램 캡션 한도
const CHECK = '✅'; // 체크리스트 기호
const MAX_TAGS = 5;

// ── 첫 줄(hook) 끝 이모지 1개 (2026-12-16) — 지금은 조립에 쓰지 않는다. 릴스 나레이션은 이모지 없이 담백하게 쓴다.
const EMOJI_END = /[\p{Extended_Pictographic}\uFE0F\u200D\u{1F3FB}-\u{1F3FF}]+$/u;
const EMOJI_ONE = /\p{Extended_Pictographic}\uFE0F?(?:\u200D\p{Extended_Pictographic}\uFE0F?)*/gu;
const PUNCT_END = /[.!?~…,，、]+$/u;
/** 문맥 단어 → 이모지 (앞에 있는 것부터. 너무 특별하지 않은 것은 뒤로) */
const EMOJI_HINTS = [
  { emoji: '🔌', words: ['충전', '케이블', '콘센트', 'usb', '전원', '멀티탭', '어댑터'] },
  { emoji: '🧊', words: ['냉장고', '냉동', '식품 보관'] },
  { emoji: '🧼', words: ['욕실', '샤워', '배수', '청소', '곰팡이', '변기', '수전', '거품'] },
  { emoji: '🍳', words: ['주방', '조리', '프라이팬', '냄비', '설거지', '식기', '도마', '수세미'] },
  { emoji: '👕', words: ['빨래', '세탁', '건조', '빨래집게', '실내화', '슬리퍼', '양말'] },
  { emoji: '🛋️', words: ['소파', '소파베드', '침대', '이불', '매트', '쿠션', '거실'] },
  { emoji: '🐾', words: ['강아지', '고양이', '반려', '펫', '털'] },
  { emoji: '⛺', words: ['캠핑', '텐트', '차박', '야외'] },
  { emoji: '💡', words: ['조명', '램프', '무드등', '밝기'] },
  { emoji: '🧴', words: ['각질', '피부', '세정', '글러브', '보습', '화장'] },
  { emoji: '👶', words: ['아기', '유아', '육아', '아이 방'] },
  { emoji: '🔦', words: ['랜턴', '라디오', '비상', '손전등'] },
  { emoji: '🪛', words: ['드라이버', '나사', '조립', '설치'] },
  { emoji: '🌿', words: ['화분', '식물', '정원', '베란다'] },
  { emoji: '🥤', words: ['텀블러', '물병', '음료', '컵'] },
  { emoji: '🖥️', words: ['모니터', '노트북', '책상', '데스크'] },
  { emoji: '🚗', words: ['차량', '자동차', '세차', '운전'] },
  { emoji: '🧺', words: ['선반', '수납', '정리', '거치', '바구니', '행거', '서랍'] },
];
/** 문맥(상품명·특징·해시태그 등)에 어울리는 이모지 1개. 모르면 ✨ */
function pickEmoji(context) {
  const t = String(context || '').toLowerCase();
  for (const h of EMOJI_HINTS) if (h.words.some((w) => t.includes(w))) return h.emoji;
  return '✨';
}
/**
 * 첫 줄(hook) 끝에 이모지 1개: 이미 있으면 그대로(중복금지, 여러 개면 첫 하나만), 없으면 문맥에 맞는 것 1개.
 * 영상 타이틀(videotitle)은 이모지를 빼고 그리므로 영상과 본문이 같이 자연스럽다.
 */
function withHookEmoji(hook, context = '') {
  const t = String(hook ?? '').replace(/\s+$/u, '');
  if (!t) return '';
  const tail = t.match(PUNCT_END)?.[0] || '';
  const end = tail ? t.slice(0, t.length - tail.length) : t;
  const m = end.match(EMOJI_END);
  if (m) {
    const one = m[0].match(EMOJI_ONE) || [];
    if (one.length <= 1) return t; // 이미 이모지 1개 → 그대로
    return `${end.slice(0, end.length - m[0].length)}${one[0]}${tail}`; // 여러 개 → 첫 하나만
  }
  return `${t} ${pickEmoji(context || t)}`;
}

// ── 최근 인스타그램 쇼핑 글 흐름 (수집한 글에서, 12시간마다) ──
const IG_ENGAGE_SQL = '(COALESCE(like_count,0) + 3*COALESCE(reply_count,0) + 4*COALESCE(share_count,0) + 2*COALESCE(save_count,0))';
const BRIEF_MIN = 6;
const BRIEF_SCHEMA = {
  type: 'OBJECT', required: ['summary', 'hooks', 'structure', 'dm_triggers', 'tone', 'avoid', 'hashtags'],
  properties: {
    summary: { type: 'STRING' }, hooks: { type: 'ARRAY', items: { type: 'STRING' } }, structure: { type: 'ARRAY', items: { type: 'STRING' } },
    dm_triggers: { type: 'ARRAY', items: { type: 'STRING' } }, tone: { type: 'STRING' }, avoid: { type: 'ARRAY', items: { type: 'STRING' } }, hashtags: { type: 'STRING' },
  },
};
const lines = (t, n) => String(t || '').replace(/https?:\/\/\S+/g, '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, n);

function getBrief(ownerId) {
  const r = db.one('SELECT brief, sample_count, updated_at FROM ig_caption_briefs WHERE owner_id = ?', ownerId);
  return r ? { ...db.J(r.brief, {}), sample: r.sample_count, updated_at: r.updated_at } : null;
}

async function analyzeBrief(ownerId) {
  const since = new Date(Date.now() - 21 * 86400000).toISOString();
  const top = db.all(`SELECT text, like_count, reply_count, share_count, save_count FROM threads_posts WHERE owner_id = ? AND platform = 'instagram' AND hidden = 0 AND is_shopping = 1
      AND text IS NOT NULL AND LENGTH(text) >= 60 AND posted_at >= ? ORDER BY ${IG_ENGAGE_SQL} DESC LIMIT 25`, ownerId, since);
  if (top.length < BRIEF_MIN) return null;
  const text = [
    `아래는 최근 3주 안에 수집한 한국 인스타그램 쇼핑 게시물 중 반응(댓글·공유·저장·좋아요)이 큰 글 ${top.length}개의 본문 앞부분이에요.`,
    '"댓글 키워드를 남기면 DM으로 제품 링크를 보내 준다"·"프로필 링크에서 확인" 방식의 쇼핑 글이 많아요.',
    '사람들이 댓글(DM 요청)을 남기거나 프로필 링크를 누르게 만든 원리를 분석하세요. 문장을 옮기지 말고 원리만, 상품 내용은 빼고, 한국어로 짧게.',
    '- summary: 요즘 반응 좋은 쇼핑 인스타 글의 공통점 한 문장',
    '- hooks: 첫 줄(더보기 전에 보이는 1~2줄)이 멈추게 하는 방식 3~5개',
    '- structure: 본문 전개·줄바꿈·체크리스트·이모지 쓰는 방식 3~5개',
    '- dm_triggers: 댓글로 DM을 요청하게 만드는 요소 2~4개 (궁금증 남기기·혜택·간편함 등)',
    '- tone: 말투의 특징 한 문장',
    '- avoid: 반응이 약해 보이는 광고투·과장 표현 2~4개',
    '- hashtags: 해시태그 쓰는 방식 한 문장',
    '',
    ...top.map((r, i) => `[${i + 1}] 좋아요 ${r.like_count || 0} · 댓글 ${r.reply_count || 0}${r.save_count ? ` · 저장 ${r.save_count}` : ''}${r.share_count ? ` · 공유 ${r.share_count}` : ''}\n${lines(r.text, 10).join(' ⏎ ')}`),
  ].join('\n');
  const r = await require('../providers/gemini').generateJSON({ ownerId, parts: [{ text }], schema: BRIEF_SCHEMA, temperature: 0, system: '당신은 인스타그램 쇼핑 카피 분석가입니다. 데이터에서 확인되는 것만 씁니다.' });
  const j = r.json || {};
  const arr = (v, n, len) => (Array.isArray(v) ? v : []).map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, len)).filter(Boolean).slice(0, n);
  const brief = { summary: String(j.summary || '').slice(0, 200), hooks: arr(j.hooks, 5, 100), structure: arr(j.structure, 5, 100), dm_triggers: arr(j.dm_triggers, 4, 100),
    tone: String(j.tone || '').slice(0, 160), avoid: arr(j.avoid, 4, 100), hashtags: String(j.hashtags || '').slice(0, 160) };
  db.run(`INSERT INTO ig_caption_briefs (owner_id, brief, sample_count, model, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(owner_id) DO UPDATE SET brief = excluded.brief, sample_count = excluded.sample_count, model = excluded.model, updated_at = excluded.updated_at`, ownerId, db.S(brief), top.length, r.model || null, db.now());
  const cost = settings.getSection('budget').gemini_call_krw || 0;
  if (cost) require('./budget').recordSpent({ ownerId, provider: 'gemini', modelId: r.model, krw: cost, note: `최근 인스타그램 쇼핑 글 흐름 분석 (반응 상위 ${top.length}개)` });
  return { ...brief, sample: top.length, updated_at: db.now() };
}

/** 12시간 지난 분석이면 새로 (Gemini 연결·수집 글이 있을 때만, 실패하면 예전 분석 그대로) */
async function ensureBrief(ownerId, { maxAgeH = 12 } = {}) {
  const cur = getBrief(ownerId);
  if (cur && Date.now() - Date.parse(cur.updated_at) < maxAgeH * 3600000) return cur;
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return cur;
  try { return (await analyzeBrief(ownerId)) || cur; } catch (e) { logError(ownerId, 'igcaption', e, { step: 'brief' }); return cur; }
}

// ── 조립 ──
/** 고정 문구 채우기: {키워드} {번호} {계정} */
/** 프로필링크 번호 표기: 인포크 목록처럼 세 자리 (25 → "025", 1234 → "1234") */
function linkNoText(no) {
  return no == null || no === '' ? '' : String(no).padStart(3, '0');
}
function fill(tpl, s, no) {
  return String(tpl || '').split('{키워드}').join(s.dm_keyword).split('{번호}').join(no == null ? '000' : linkNoText(no)).split('{계정}').join(s.handle || '').replace(/[ \t]+$/gm, '').trim();
}
/** 본문의 프로필링크 번호를 예약 때 받은 번호로 바꾼다 ("프로필링크 000" · "프로필링크 181" · "{번호}") */
function setLinkNo(caption, no) {
  const t = linkNoText(no);
  return String(caption || '').replace(/(프로필\s*링크\s*)(\d{1,5}|0{3}|\{번호\})/g, `$1${t}`).split('{번호}').join(t);
}
const tag = (t) => `#${String(t || '').replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '')}`;

/**
 * 인스타그램 본문 조립 (사용자 예시 순서):
 * 첫 줄 후킹 → 고정 문구 → 공감 → 소개 → 특징 문단 → ✅ 체크리스트 → 마무리 → 고정 문구 → (광고 표시) → 해시태그
 */
/**
 * 인스타그램 본문 조립 (2026-12-18 릴스 나레이션 개편):
 * 첫 줄 훅 → 고정 문구 → 상황 공감 → 작동·기능 → 쓰는 모습·혜택 → 추가 장점·편의 → (옛 features·checklist 가 남아 있으면) → 마무리 → 고정 문구 → (광고 표시) → 해시태그
 * 사용자 기준 예시처럼 이모지·체크리스트 없이 줄줄이 이어 쓰는 것이 기본이다.
 */
function assemble(parts, s, { linkNo = null, disclosure = '', aiLabel = '' } = {}) {
  const block = fill(s.body_block, s, linkNo);
  const tags = [...new Set((parts.hashtags || []).map(tag).filter((x) => x.length > 1))].slice(0, MAX_TAGS);
  const notice = [disclosure, aiLabel].filter(Boolean).join('\n');
  const hook = String(parts.hook || '');
  // 릴스 나레이션 4줄은 빈 줄 없이 줄줄이 이어 쓴다 (사용자 기준 글과 같은 호흡). 고정 문구·체크리스트 앞뒤로만 빈 줄
  const narration = [parts.empathy, parts.mechanism || parts.intro, parts.benefit, parts.comfort, parts.closing]
    .map((x) => String(x || '').trim()).filter(Boolean).join('\n');
  const out = [
    s.disclosure === 'top' && notice ? notice : '',
    hook,
    block,
    narration,
    ...(parts.features || []),
    (parts.checklist || []).length ? parts.checklist.map((x) => `${CHECK} ${String(x).replace(/^[✔️✅☑️\s-]+/u, '')}`).join('\n') : '',
    block,
    s.disclosure !== 'top' && notice ? notice : '',
    tags.join(' '),
  ].map((x) => String(x || '').trim()).filter(Boolean);
  return out.join('\n\n');
}

function commentText(s, no = s.next_link_no) { return fill(s.comment_block, s, no); }

/**
 * 예전 기본 고정 문구로 만든 글을 지금 문구로 바꾼다 — 줄 단위로, 번호·계정은 그대로. 직접 고친 다른 줄은 건드리지 않는다.
 *  - 댓글 DM 안내 줄(📌·‼️ 처음 문구, 💬·🔔 두 번째 문구)은 뺀다 (프로필링크로만 안내)
 *  - 프로필링크 줄 · 계정 줄은 지금 문구로
 */
const DM_LINES = [
  /^📌 댓글에 "[^"\n]{1,20}" 남겨주시면 제품 정보 DM으로 보내드릴게요!(?:\n|$)/gm,
  /^‼️ 팔로우 후 댓글 남겨주셔야 오류 없이 도착해요(?:\n|$)/gm,
  /^💬 "[^"\n]{1,20}" 댓글 하나면 제품 링크가 DM으로 쏙 도착해요(?:\n|$)/gm,
  /^🔔 팔로우 먼저 해 두시면 DM이 놓치지 않고 도착해요(?:\n|$)/gm,
];
const linkLine = (a, n) => `🔎 제품 링크는 ${a}${n}번에 담아 뒀어요`;
const handleLine = (h) => `🛒 ${h} 프로필 위 링크를 누르면 바로 볼 수 있어요`;
const OLD_LINES = [
  [/^📌 또는 (프로필\s*링크\s*)(\d{1,5}|\{번호\})에서 바로 확인 가능해요$/gm, (m, a, n) => linkLine(a, n)],
  [/^🔎 (프로필\s*링크\s*)(\d{1,5}|\{번호\})번을 누르면 바로 볼 수 있어요$/gm, (m, a, n) => linkLine(a, n)],
  [/^👉 바로가기 : (.*)$/gm, (m, h) => handleLine(h)],
  [/^🛒 모아보기 : (.*)$/gm, (m, h) => handleLine(h)],
  [/^✔️ /gm, () => `${CHECK} `],
];
function upgradeOldBlocks(text) {
  const src = String(text ?? '');
  let t = src;
  for (const re of DM_LINES) t = t.replace(re, '');
  for (const [re, fn] of OLD_LINES) t = t.replace(re, fn);
  return t === src ? src : t.replace(/\n{3,}/g, '\n\n').trim();
}
/** 서버가 켜질 때 한 번: 아직 올라가지 않은 인스타그램 예약과 만들어 둔 인스타그램 본문 초안 */
function upgradeStoredBlocks() {
  let n = 0;
  // DM 안내 줄만 있던 고정 댓글은 비게 되므로 지금 설정의 고정 댓글로 (번호는 받은 번호)
  const freshComment = (accountId, no) => {
    const a = db.one('SELECT * FROM social_accounts WHERE id = ?', accountId);
    if (!a) return '';
    const s = social.igSettings(a);
    return no == null ? commentText(s) : commentText(s, no);
  };
  const upComment = (old, accountId, no) => {
    const k = upgradeOldBlocks(old);
    return !k.trim() && String(old ?? '').trim() ? freshComment(accountId, no) : k;
  };
  for (const r of db.all("SELECT id, account_id, link_no, caption, comment_text FROM platform_posts WHERE platform = 'instagram' AND platform_post_id IS NULL AND status IN ('scheduled','failed','waiting_media')")) {
    const c = upgradeOldBlocks(r.caption); const k = upComment(r.comment_text, r.account_id, r.link_no);
    if (c !== String(r.caption ?? '') || k !== String(r.comment_text ?? '')) { db.run('UPDATE platform_posts SET caption = ?, comment_text = ?, updated_at = ? WHERE id = ?', c, k, db.now(), r.id); n++; }
  }
  for (const r of db.all(`SELECT id, draft FROM products WHERE draft LIKE '%"ig":%'`)) {
    const d = db.J(r.draft, {});
    if (!d.ig) continue;
    const c = upgradeOldBlocks(d.ig.caption); const k = upComment(d.ig.comment_text, d.ig.account_id, undefined);
    if (c !== String(d.ig.caption ?? '') || k !== String(d.ig.comment_text ?? '')) { d.ig = { ...d.ig, caption: c, comment_text: k }; db.run('UPDATE products SET draft = ? WHERE id = ?', db.S(d), r.id); n++; }
  }
  return n;
}

// ── 쓰기 ──
const PARTS = ['hook', 'empathy', 'mechanism', 'closing', 'hashtags', 'reel_titles'];
function schemaFor(provider) {
  if (provider === 'claude') {
    const str = { type: 'string' };
    const list = { type: 'array', items: { type: 'string' } };
    const titles = { type: 'array', items: { type: 'object', additionalProperties: false, required: ['text', 'type'], properties: { text: str, type: { type: 'string', enum: require('./reelhook').TYPE_IDS } } } };
    return { type: 'object', additionalProperties: false, required: PARTS, properties: { hook: str, empathy: str, mechanism: str, closing: str, hashtags: list, reel_titles: titles } };
  }
  const str = { type: 'STRING' };
  const list = { type: 'ARRAY', items: { type: 'STRING' } };
  const titles = { type: 'ARRAY', items: { type: 'OBJECT', required: ['text', 'type'], properties: { text: str, type: { type: 'STRING', enum: require('./reelhook').TYPE_IDS } } } };
  return { type: 'OBJECT', required: PARTS, properties: { hook: str, empathy: str, mechanism: str, closing: str, hashtags: list, reel_titles: titles } };
}

async function callModel(ownerId, provider, { system, prompt }) {
  if (provider === 'claude') {
    const r = await require('../providers/claude').generateJSON({ ownerId, system, prompt, schema: schemaFor('claude') });
    return { json: r.json, model: r.model, krw: r.cost_krw || 0, provider: 'anthropic', status: 'actual_usage' };
  }
  const r = await require('../providers/gemini').generateJSON({ ownerId, system, parts: [{ text: prompt }], temperature: 0.8, schema: schemaFor('gemini') });
  return { json: r.json, model: r.model, krw: settings.getSection('budget').gemini_call_krw || 0, provider: 'gemini', status: 'estimated' };
}

const clean = (t, max) => [...String(t || '').replace(/https?:\/\/\S+/g, '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()].slice(0, max).join('').trim();
function normalize(j) {
  const arr = (v, n, max) => (Array.isArray(v) ? v : []).map((x) => clean(x, max)).filter(Boolean).slice(0, n);
  const one = (v, max) => clean(v, max);
  return {
    hook: one(j?.hook, 120), empathy: one(j?.empathy, 200),
    mechanism: one(j?.mechanism || j?.intro, 220), benefit: one(j?.benefit, 220), comfort: one(j?.comfort, 180),
    closing: one(j?.closing, 160), hashtags: arr(j?.hashtags, MAX_TAGS, 30).map((x) => x.replace(/\s+/g, '')),
    // 옛 응답(한 문단 소개 + 특징 묶음 + 체크리스트)도 그대로 읽어 조립한다 (예전 글·테스트 호환)
    intro: one(j?.intro, 220), features: arr(j?.features, 4, 200), checklist: arr(j?.checklist, 5, 40).map((x) => x.replace(/^[✔️✅☑️\s-]+/u, '')),
    // 영상 타이틀: 후킹형 후보 (상품명 나열·과장은 generate 에서 reelhook.pick 으로 걸름)
    reel_titles: (Array.isArray(j?.reel_titles) ? j.reel_titles : []).map((x) => ({ text: require('./reeltitle').clean(typeof x === 'string' ? x : x?.text), type: x?.type || '' })).filter((x) => x.text).slice(0, 5),
    reel_title: require('./reeltitle').clean(j?.reel_title || (Array.isArray(j?.reel_titles) ? (typeof j.reel_titles[0] === 'string' ? j.reel_titles[0] : j.reel_titles[0]?.text) : '')),
  };
}

/** 지켜야 할 것 검사: 고정 문구와 겹치는 DM·댓글 유도 중복, 링크, 써 보지 않은 경험, 예시 문장 베끼기, 과장 */
/**
 * 지켜야 할 것 검사: 고정 문구와 겹치는 DM·댓글 유도 중복, 링크, 써 보지 않은 경험, 예시 문장 베끼기, 과장.
 * 2026-12-18 릴스 나레이션 개편: 체크리스트·이모지는 더 이상 필수가 아니다(사용자 기준 글에 없다).
 * 대신 존댓말 4줄 정도(3~5줄)·한 줄 25자 전후·80~120자인지, 구어체 존댓말 나레이션인지, 마지막 줄에 "정보 올려 놓을게요"가 있는지를 본다.
 */
function checkParts(parts, { actuallyUsed, s }) {
  const writer = require('./writer');
  const humanize = require('./humanize');
  const legacy = [...(parts.features || []), ...(parts.checklist || [])];
  const narration = [parts.hook, parts.empathy, parts.mechanism || parts.intro, parts.benefit, parts.comfort, parts.closing].filter(Boolean);
  const body = [...narration, ...legacy, parts.reel_title || ''].join('\n');
  const spoken = narration.join('\n');
  const issues = [];
  if (!parts.hook) issues.push('첫 줄이 비어 있어요');
  // 4줄 나레이션(3~5줄 허용) · 한 줄 25자 전후 · 80~120자 · 구어체 존댓말 · 마지막 줄에 "정보 올려 놓을게요"
  const S = reel.SHAPE.instagram;
  const lineCount = spoken.split('\n').map((l) => l.trim()).filter(Boolean).length;
  if (narration.length && (lineCount < S.minLines || lineCount > S.maxLines)) issues.push(`인스타그램 본문은 ${S.minLines}~${S.maxLines}줄(기본 ${S.lines}줄)이에요(지금 ${lineCount}줄) — 4줄로 압축해 주세요`);
  const chars = [...spoken.split('\n').join('')].length;
  if (narration.length && chars < S.min - 5) issues.push(`본문이 ${chars}자로 짧아요 — ${S.min}~${S.max}자에 맞춰 상황·작동을 조금 더 담아 주세요`);
  if (chars > S.max + 20) issues.push(`본문이 ${chars}자로 길어요 — ${S.max}자 안쪽으로 줄여 주세요`);
  for (const it of reel.lineLengthIssues(spoken, { platform: 'instagram' })) issues.push(it.message);
  const tone = reel.narrationIssues(spoken, { platform: 'instagram' });
  for (const it of tone) issues.push(it.message);
  for (const it of reel.ctaIssues(spoken, { platform: 'instagram' })) issues.push(it.message);
  if (/https?:\/\/|www\./i.test(body)) issues.push('링크를 넣지 마세요');
  if (new RegExp(`댓글|DM|디엠|프로필\\s*링크|${s.dm_keyword}`).test(body.replace(humanize.NARRATION_CTA, ''))) issues.push('댓글·DM·프로필링크 안내는 고정 문구에만 (본문에서 다시 쓰지 않기)');
  if (/최저가|업계\s*1위|무조건|100%|완벽|전부\s*해결/.test(body)) issues.push('과장 표현(최저가·1위·무조건·100%·완벽)을 빼 주세요');
  if (!actuallyUsed) {
    const hits = writer.findFakeReview(body);
    if (hits.length) issues.push(`써 본 것처럼 보이는 표현: ${hits.join(', ')}`);
  }
  const copied = EXAMPLE_SENTENCES.filter((x) => body.includes(x));
  if (copied.length) issues.push('예시 문장을 그대로 쓰지 마세요');
  for (const it of humanize.speechIssues(spoken)) issues.push(it.message);
  return [...new Set(issues)];
}

/**
 * 인스타그램 본문 만들기. { caption (프로필링크 번호는 다음에 받을 번호로 미리보기), comment_text, parts, model }
 * account_id: 올릴 인스타그램 계정 (고정 문구·키워드·바로가기 계정·번호 설정)
 */
async function generate(ownerId, productId, { account_id, actually_used = false, extra = '' } = {}) {
  const p = products.getOwned(productId, ownerId);
  const acct = social.getOwned(ownerId, Number(account_id));
  if (acct.platform !== 'instagram') throw new AppError('VALIDATION', { message: '인스타그램 계정을 골라 주세요.' });
  const s = acct.settings;
  const writer = require('./writer');
  const budget = require('./budget');
  const left = budget.inProbe() ? 50 : budget.productSpent(productId).remaining;
  if (left < 3) throw new AppError('BUDGET_EXCEEDED', { message: `스레드 1개 비용 상한(${budget.productSpent(productId).cap}원)에 도달해 인스타그램 글을 쓸 수 없어요.`, hint: '이미 만든 스레드 글을 고쳐 쓰거나, 운영자 관리 > AI 제작 설정의 "제작 1건당 최대 제작비"를 올려 스레드 1개 한도를 높여 주세요.' });
  const info = db.J(p.attributes, {}).product_info || null;
  const a = require('./analysis').latest(productId)?.analysis;
  const facts = (() => {
    const cand = p.matched_candidate_id ? db.one('SELECT name, price, is_rocket FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
    return { name: cand?.name || p.title, rocket: !!cand?.is_rocket };
  })();
  const features = [...new Set([...(a?.verified_features || []), ...(info?.features || [])].map((x) => String(x).trim()).filter(Boolean))].slice(0, 10);
  const draft = db.J(p.draft, {});
  const keyPoints = String(extra || draft.key_points || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const threadsPost = String(draft.post_text || '').trim();
  const hasAi = !!db.one('SELECT id FROM media_assets WHERE product_id = ? AND ai_generated = 1 AND include_in_post = 1 AND deleted_at IS NULL LIMIT 1', productId);
  let brief = null;
  try { brief = await ensureBrief(ownerId); } catch { brief = getBrief(ownerId); }
  const provider = writer.pickWriter(ownerId);
  const system = '당신은 인스타그램 릴스·쇼핑 숏폼의 나레이션을 쓰는 사람입니다. 영상을 보는 사람에게 제품을 옆에서 설명해 주듯, 존댓말 구어체로 담담하게 씁니다. 공정거래위원회 추천·보증 심사지침을 지키고 확인된 사실만 씁니다.';
  const prompt = [
    '인스타그램 쇼핑 게시물 본문의 각 부분을 한국어로 쓰세요. 프로필링크 번호 안내·계정 같은 고정 문구는 서버가 넣으니 쓰지 마세요.',
    '',
    `[상품] ${facts.name}`,
    info?.summary ? `[요약] ${info.summary}` : '',
    features.length ? `[확인된 특징] ${features.join(' / ')}` : '',
    (info?.target_users || []).length ? `[잘 맞는 사람] ${info.target_users.slice(0, 4).join(' / ')}` : '',
    keyPoints ? `[꼭 강조할 포인트] ${keyPoints} — 첫 줄이나 특징 문단에 반드시 자연스럽게 넣기` : '',
    threadsPost ? `[같은 상품으로 Threads에 올릴 글 — 장면·포인트만 참고, 문장은 새로] ${threadsPost.split('\n').join(' ⏎ ')}` : '',
    '',
    ...reel.toneBlock({ platform: 'instagram' }),
    '',
    ...reel.exampleBlock({ platform: 'instagram' }),
    '',
    ...reel.INSTAGRAM_PLAN,
    '- 위 4줄을 hook·empathy·mechanism·closing 에 한 줄씩 담아 주세요(줄바꿈 없이 한 줄에 한 문장, 한 줄 25자 전후). benefit·comfort 는 비워 둬요.',
    '- closing 은 "가격도 ○○원대입니다 정보 올려 놓을게요"처럼 끝내기(가격을 모르면 종류·구성만). "정보 올려 놓을게요"는 인스타그램에만 쓴다.',
    `- hashtags: 상품·쓰임새 해시태그 ${MAX_TAGS}개 이하 (# 없이 단어만, 띄어쓰기 없이).`,
    '- reel_titles: 영상 위에 계속 띄울 타이틀 후보 3개 [{ text, type }] — 아래 [영상 타이틀] 규칙대로, hook 문장을 그대로 쓰지 않기.',
    '',
    '[사람이 쓴 것처럼 자연스럽게]',
    '- "~잖아요"는 글 전체에서 두 번 이상 쓰지 않기.',
    '- "~만들어 주는 제품이에요"·"~하는 제품이에요"·"~사용할 수 있어요" 같은 AI 상품 설명서·요약투 금지. 영상 보며 말하듯 담백하게.',
    '',
    actually_used ? '[작성자가 실제로 써 봤어요] 겪은 일을 1인칭으로 써도 돼요. 기간·횟수 같은 숫자는 [꼭 강조할 포인트]에 적힌 것만.'
      : '[작성자는 아직 안 써 봤어요 — 공정위 추천·보증 심사지침] "써 보니"·"샀는데"·"사용해 보니"·"우리 집에 두니" 처럼 써 본 경험으로 쓰지 말고, 상품 설명·쓰임새 소개로만.',
    '- 링크·할인·"최저가"·"1위"·"무조건"·"100%" 금지. 가격은 확인된 경우에만 "~원대"로 가볍게, 확인된 특징에 없는 기능·숫자는 지어내지 않기.',
    '- 댓글·DM·프로필링크 안내 문장은 쓰지 않기 (고정 문구와 겹침).',
    '',
    require('./reelhook').rulesPrompt({ n: 3, actuallyUsed: !!actually_used }),
    brief ? [
      '',
      `[최근 인스타그램 쇼핑 글 흐름 — 반응 상위 ${brief.sample}개 분석, 원리만 참고]`,
      brief.summary ? `- 공통점: ${brief.summary}` : '',
      brief.hooks?.length ? `- 첫 줄: ${brief.hooks.join(' / ')}` : '',
      brief.structure?.length ? `- 구성: ${brief.structure.join(' / ')}` : '',
      brief.dm_triggers?.length ? `- 링크를 눌러 보고 싶게 만드는 요소(본문 내용으로 궁금증·필요를 만들 때 참고, 댓글·DM 요청은 하지 않기): ${brief.dm_triggers.join(' / ')}` : '',
      brief.tone ? `- 말투: ${brief.tone}` : '',
      brief.avoid?.length ? `- 피할 것: ${brief.avoid.join(' / ')}` : '',
    ].filter(Boolean).join('\n') : '',
  ].filter((x) => x !== '').join('\n');
  let r = await callModel(ownerId, provider, { system, prompt });
  let cost = r.krw;
  const hookTitles = (pt) => { const t = require('./reelhook').pick(pt.reel_titles.length ? pt.reel_titles : [pt.reel_title], { name: facts.name, actuallyUsed: !!actually_used }); return { ...pt, reel_titles: t, reel_title: t[0]?.text || '' }; };
  // 릴스 나레이션은 이모지 없이 담백하게 쓴다 (사용자 기준 글에 이모지가 없다) — 첫 줄에 모델이 넣은 이모지만 그대로 둔다
  const withEmoji = (pt) => pt;
  let parts = withEmoji(hookTitles(normalize(r.json)));
  let issues = checkParts(parts, { actuallyUsed: !!actually_used, s });
  if (issues.length) {
    const r2 = await callModel(ownerId, provider, { system, prompt: `${prompt}\n\n아래 초안의 문제를 고쳐 다시 쓰세요: ${issues.join(' / ')}\n초안: ${JSON.stringify(parts)}` });
    cost += r2.krw;
    const parts2 = withEmoji(hookTitles(normalize(r2.json)));
    const issues2 = checkParts(parts2, { actuallyUsed: !!actually_used, s });
    if (issues2.length <= issues.length) { parts = parts2; issues = issues2; r = r2; }
  }
  if (cost) budget.recordSpent({ ownerId, productId, provider: r.provider, modelId: r.model, krw: cost, note: '인스타그램 본문 작성', status: r.status });
  const caption = build(parts, acct, { hasAi });
  products.patch(ownerId, productId, { draft: { ig: { account_id: acct.id, parts, caption, comment_text: commentText(s), reel_title: parts.reel_title || '', reel_titles: parts.reel_titles, reel_title_kind: parts.reel_title ? 'hook' : undefined, issues, made_at: db.now() } } });
  return { caption, comment_text: commentText(s), reel_title: parts.reel_title || '', reel_titles: parts.reel_titles, parts, issues, next_link_no: s.next_link_no, model: r.model, brief: brief ? { sample: brief.sample, updated_at: brief.updated_at } : null };
}

/** 본문 조립 (광고 표시·AI 표시 포함, 번호는 다음 번호로 미리보기) */
function build(parts, acct, { hasAi = false } = {}) {
  const pub = settings.getSection('publishing');
  return assemble(parts, acct.settings, { linkNo: acct.settings.next_link_no, disclosure: pub.disclosure_text, aiLabel: hasAi ? pub.ai_label_text : '' });
}

/** 예약 때 검사: 길이, 링크, 광고 표시, 써 보지 않은 경험 */
function validate(caption, { actuallyUsed = false, hasAi = false } = {}) {
  const pub = settings.getSection('publishing');
  const writer = require('./writer');
  const t = String(caption || '').trim();
  const issues = [];
  if (!t) issues.push({ code: 'POST_TEXT_INVALID', message: '인스타그램 본문이 비어 있어요.' });
  if ([...t].length > MAX_CAPTION) issues.push({ code: 'POST_TEXT_INVALID', message: `인스타그램 본문이 ${MAX_CAPTION}자를 넘어요 (${[...t].length}자).` });
  if (/https?:\/\//i.test(t)) issues.push({ code: 'POST_TEXT_INVALID', message: '인스타그램 본문의 링크는 눌리지 않아요. 링크는 빼 주세요 (프로필링크로 안내).' });
  if (!writer.hasDisclosure(t, pub.disclosure_text)) issues.push({ code: 'DISCLOSURE_MISSING', message: '인스타그램 본문에 쿠팡파트너스 경제적 이해관계 표시가 없어요.' });
  if ((t.match(/(^|\s)#[^\s#]+/g) || []).length > MAX_TAGS) issues.push({ code: 'POST_TEXT_INVALID', message: `해시태그는 ${MAX_TAGS}개까지만 넣어 주세요.` });
  if (!actuallyUsed) {
    const hits = writer.findFakeReview(t);
    if (hits.length) issues.push({ code: 'FAKE_REVIEW_RISK', message: `실사용 후기로 오인될 수 있는 표현: ${hits.join(', ')}` });
  }
  if (hasAi && pub.ai_label_text && !t.includes(pub.ai_label_text) && !/AI/.test(t)) issues.push({ code: 'POST_TEXT_INVALID', message: 'AI로 만든 사진·영상이 있어 AI 표시 문구가 필요해요.' });
  return { ok: !issues.length, issues };
}

// ── 인포크(프로필링크) 목록 제목 ──
// 사용자가 인포크에 직접 붙여 온 제목 (특징·용도 + 제품 종류, 브랜드·수량 없이)
const TITLE_EXAMPLES = ['실리콘 냉장고 선반 매트', '재난 비상용품 태양열 휴대용 랜턴 라디오', '욕실 배수구 머리카락 청소 집게', '탈부착 자유 조절 가능한 물 빠짐 수도꼭지 선반',
  '휴대용 핸디 미니 재봉틀', '모찌 발자국 고양이 털 슬리퍼 커플 실내화', '저자극 부드러운 각질관리 샤워글러브', '자동+충전식 둘 다 챙긴 손세정기'];
const TITLE_MAX = 30;
/** 제목 다듬기: 앞 번호·따옴표·괄호·이모지 빼고 30자 안에서 단어 단위로 자르기 */
function cleanLinkTitle(t) {
  const s = String(t || '').replace(/\r?\n/g, ' ')
    .replace(/^\s*(프로필\s*링크\s*)?\d{1,5}\s*[.)·:\-]\s*/, '')
    .replace(/[\[\]【】「」『』<>"“”'‘’#]/g, ' ')
    .replace(/\p{Extended_Pictographic}|\uFE0F/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  if ([...s].length <= TITLE_MAX) return s;
  const out = [];
  for (const w of s.split(' ')) { if ([...[...out, w].join(' ')].length > TITLE_MAX) break; out.push(w); }
  return out.join(' ') || [...s].slice(0, TITLE_MAX).join('');
}
/** AI 없이: 쿠팡 상품명에서 광고 문구·수량·괄호를 뺀 앞부분 */
function titleFromName(name) {
  return cleanLinkTitle(require('./coupangmatch').titleQuery(name) || name);
}
const TITLE_SCHEMA = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] };
/**
 * 인포크 목록 제목 짓기: 프로필 링크에서 제품을 찾기 쉽게 [특징·용도] + [제품 종류]. 번호("025. ")는 붙이지 않음.
 * Gemini가 없거나 실패하면 상품명으로 대신. { title, source: 'ai'|'name', model }
 */
async function linkTitle(ownerId, productId, { caption = '' } = {}) {
  const p = db.one('SELECT * FROM products WHERE id = ?', productId);
  if (!p) throw new AppError('NOT_FOUND');
  const cand = p.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const name = String(cand?.name || p.title || '').replace(/\s+/g, ' ').trim();
  const fallback = { title: titleFromName(name), source: 'name', model: null };
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return fallback;
  const budget = require('./budget');
  const cost = settings.getSection('budget').gemini_call_krw || 0;
  if (!budget.inProbe() && budget.productSpent(productId).remaining < cost) return fallback;
  const info = db.J(p.attributes, {}).product_info || null;
  const a = require('./analysis').latest(productId)?.analysis;
  const features = [...new Set([...(a?.verified_features || []), ...(info?.features || [])].map((x) => String(x).trim()).filter(Boolean))].slice(0, 8);
  const keyPoints = String(db.J(p.draft, {}).key_points || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const prompt = [
    '인스타그램 프로필 링크(인포크) 목록에 올릴 제품 제목을 하나 지으세요. 사람들이 목록을 훑거나 검색해서 이 제품을 바로 찾을 수 있어야 해요.',
    '',
    `[쿠팡 상품명] ${name}`,
    info?.summary ? `[요약] ${info.summary}` : '',
    features.length ? `[확인된 특징] ${features.join(' / ')}` : '',
    keyPoints ? `[강조 포인트] ${keyPoints}` : '',
    caption ? `[인스타그램 본문 앞부분] ${lines(caption, 8).join(' ⏎ ').slice(0, 500)}` : '',
    '',
    '[규칙]',
    '- 구성: 이 제품만의 특징·용도 1~3개 + 맨 끝에 사람들이 검색하는 제품 종류 이름 (예: 선반, 매트, 집게, 랜턴 라디오)',
    `- ${TITLE_MAX}자 이내, 띄어쓰기는 자연스럽게, 해요체 문장이 아닌 명사형 제목`,
    '- 브랜드·모델명·수량·용량 숫자·가격·할인, "최고·역대급·필수템·추천" 같은 과장, 이모지·따옴표·괄호는 넣지 않기 (+ 기호는 괜찮아요)',
    '- 앞에 번호를 붙이지 않기',
    '- 확인된 특징에 없는 기능을 지어내지 않기',
    '',
    '[이 계정에서 쓰는 제목 예시 — 형식만 참고]',
    ...TITLE_EXAMPLES.map((x) => `- ${x}`),
  ].filter((x) => x !== '').join('\n');
  try {
    const r = await require('../providers/gemini').generateJSON({ ownerId, parts: [{ text: prompt }], schema: TITLE_SCHEMA, temperature: 0.4, system: '당신은 한국 쇼핑 큐레이션 계정의 상품 목록 편집자입니다. 짧고 찾기 쉬운 상품 제목을 씁니다.' });
    if (cost) budget.recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: '인포크 목록 제목 짓기' });
    const t = cleanLinkTitle(r.json?.title);
    return [...t].length >= 4 ? { title: t, source: 'ai', model: r.model || null } : fallback;
  } catch (e) {
    logError(ownerId, 'igcaption', e, { step: 'link_title', product_id: productId });
    return fallback;
  }
}

module.exports = { USER_EXAMPLE, MAX_CAPTION, MAX_TAGS, TITLE_MAX, getBrief, ensureBrief, analyzeBrief, fill, linkNoText, setLinkNo, upgradeOldBlocks, upgradeStoredBlocks, cleanLinkTitle, titleFromName, linkTitle, assemble, commentText, generate, build, validate, checkParts, normalize, withHookEmoji, pickEmoji, EMOJI_HINTS };
