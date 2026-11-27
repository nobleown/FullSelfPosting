'use strict';
const db = require('../db');
const gemini = require('../providers/gemini');
const claude = require('../providers/claude');
const settings = require('../settings');
const products = require('./products');
const analysisSvc = require('./analysis');
const { AppError } = require('../errors');

/**
 * 게시글·광고 고지·댓글 작성 (Claude Sonnet 5.5, 미연결 시 Gemini) + 서버 검증
 * - 쿠팡 상품 원문(상품명·가격·카테고리·상품 이미지 분석)에서 확인된 특징·장점만 사용한다.
 * - 실제 사용하지 않았으면 실사용 후기처럼 단정하지 않는다.
 * - 경제적 이해관계(쿠팡파트너스) 고지를 본문에 반드시 포함한다.
 */
const FAKE_REVIEW_PATTERNS = ['내돈내산', '직접 써', '직접 사용', '써보니', '써 보니', '사용해보니', '사용해 보니', '써봤', '써 봤', '실사용', '제가 쓰', '저는 매일 쓰', '한 달 써', '일주일 써', '구매해서 써', '사서 써'];
const MAX_POST = 500;

/** 글 스타일 (AI 생성기) */
const STYLES = {
  hook: { label: '공감 훅형', desc: '첫 줄 강한 공감 → 짧은 해결 제시 (3~6줄)', prompt: '첫 줄은 독자가 "내 얘기다" 싶은 생활 속 불편을 반말 구어체로 짧게 던지고, 이어서 이 상품이 어떤 점에서 도움이 되는지 2~4줄로 보여주세요. 마지막 줄은 궁금증을 남기세요.' },
  info: { label: '정보 정리형', desc: '핵심 특징·장점을 깔끔하게 정리', prompt: '상품의 확인된 특징과 장점을 3~5개 짧은 줄로 정리하세요. 이모지는 줄 머리에 1개 이하. 과장 없이 담백하게.' },
  story: { label: '일상 스토리형', desc: '상황 → 고민 → 발견의 짧은 이야기', prompt: '누구나 겪을 법한 일상 상황 하나로 시작해 고민을 보여주고, 이런 상품이 있다는 걸 알게 된 흐름으로 4~7줄 이야기처럼 쓰세요. 직접 사용했다고 단정하지 마세요.' },
  list: { label: '꿀템 추천형', desc: '"이런 분께 추천" 리스트', prompt: '"이런 분께 추천" 형식으로 대상 3가지를 짧게 나열하고, 각 대상에게 도움이 되는 확인된 특징을 연결하세요.' },
  review: { label: '실사용 후기형', desc: '실제 사용한 경우에만', prompt: '작성자가 실제 사용한 경험을 바탕으로 좋았던 점 2~3가지와 아쉬운 점 1가지를 솔직하게 쓰세요.', requiresUsed: true },
};

/** 첫 댓글 양식 ({disclosure} {link} {product} {price}) */
const COMMENT_TEMPLATES = [
  { label: '양식 1 · 기본', body: '{disclosure}\n\n🔗 {product}\n{link}' },
  { label: '양식 2 · 상품정보', body: '{disclosure}\n━━━━━━━━━━\n✅ 상품 정보 ✅\n{product}\n{price}\n\n👉 {link}' },
  { label: '양식 3 · 짧게', body: '정보는 여기 👉 {link}\n\n{disclosure}' },
  { label: '양식 4 · 하트', body: '{disclosure}\n━━━━━━━━━━\n✅ 상품 정보 ✅\n❤️ {product}\n❤️ {link}' },
  { label: '양식 5 · 질문 유도', body: '궁금하신 분들 많아서 남겨요!\n{link}\n\n{disclosure}' },
  { label: '양식 6 · 가격 강조', body: '💰 {price}\n📦 {product}\n🔗 {link}\n\n{disclosure}' },
];

const PERSONA_DEFAULT = { age: '무관', gender: '무관', job: '무관', tone: '친근한 반말', style: 'hook', comment_template: 1 };

function getPersona(userId) {
  const row = db.one('SELECT value FROM settings WHERE key = ?', `persona:${userId}`);
  return { ...PERSONA_DEFAULT, ...(row ? db.J(row.value, {}) : {}) };
}

function savePersona(userId, p) {
  const clean = {
    age: String(p.age || '무관').slice(0, 20), gender: String(p.gender || '무관').slice(0, 10), job: String(p.job || '무관').slice(0, 20),
    tone: String(p.tone || PERSONA_DEFAULT.tone).slice(0, 30), style: STYLES[p.style] ? p.style : 'hook',
    comment_template: Math.min(COMMENT_TEMPLATES.length, Math.max(1, Number(p.comment_template) || 1)),
  };
  db.run(`INSERT INTO settings (key, value, updated_by) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    `persona:${userId}`, db.S(clean), userId);
  return clean;
}

function findFakeReview(text) {
  const t = String(text || '');
  return FAKE_REVIEW_PATTERNS.filter((p) => t.includes(p));
}

function hasDisclosure(text, disclosure) {
  const t = String(text || '');
  return t.includes(disclosure) || (/쿠팡\s*파트너스/.test(t) && /수수료/.test(t));
}

function validateDraft({ post_text, comment_text, actually_used = false, link_url, hasAiMedia = false }) {
  const pub = settings.getSection('publishing');
  const issues = [];
  if (!post_text || !String(post_text).trim()) issues.push({ code: 'POST_TEXT_INVALID', message: '본문이 비어 있습니다.' });
  if ([...String(post_text || '')].length > MAX_POST) issues.push({ code: 'POST_TEXT_INVALID', message: `본문이 ${MAX_POST}자를 초과합니다 (${[...post_text].length}자).` });
  if (comment_text && [...String(comment_text)].length > MAX_POST) issues.push({ code: 'POST_TEXT_INVALID', message: `댓글이 ${MAX_POST}자를 초과합니다.` });
  if (!hasDisclosure(post_text, pub.disclosure_text)) issues.push({ code: 'DISCLOSURE_MISSING', message: '본문에 쿠팡파트너스 경제적 이해관계 고지가 없습니다.' });
  if (!actually_used) {
    const hits = findFakeReview(`${post_text}\n${comment_text || ''}`);
    if (hits.length) issues.push({ code: 'FAKE_REVIEW_RISK', message: `실사용 후기로 오인될 수 있는 표현: ${hits.join(', ')}` });
  }
  if (link_url) {
    const where = pub.link_placement === 'body' ? post_text : comment_text;
    if (!String(where || '').includes(link_url)) issues.push({ code: 'POST_TEXT_INVALID', message: `파트너스 링크가 ${pub.link_placement === 'body' ? '본문' : '댓글'}에 없습니다.` });
  }
  if (hasAiMedia && !String(post_text || '').includes(pub.ai_label_text) && !/AI/.test(post_text || '')) {
    issues.push({ code: 'POST_TEXT_INVALID', message: 'AI 연출 미디어가 포함되어 있으나 AI 표시 문구가 없습니다.' });
  }
  return { ok: issues.length === 0, issues };
}

function productFacts(p) {
  const cand = p.matched_candidate_id ? db.one('SELECT name, price, is_rocket FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  return { name: cand?.name || p.title, price: cand?.price ? `${Number(cand.price).toLocaleString('ko-KR')}원${cand.is_rocket ? ' · 로켓배송' : ''}` : '', rocket: !!cand?.is_rocket };
}

function buildComment(p, templateId) {
  const pub = settings.getSection('publishing');
  const aff = db.J(p.affiliate, {});
  const f = productFacts(p);
  const t = COMMENT_TEMPLATES[(templateId || 1) - 1] || COMMENT_TEMPLATES[0];
  return t.body.replace('{disclosure}', pub.disclosure_text).replace('{link}', aff.shorten_url || '[파트너스 링크]')
    .replace('{product}', f.name).replace('{price}', f.price ? `가격 ${f.price} (변동 가능)` : '').replace(/\n{3,}/g, '\n\n').trim();
}

/** 글 작성 모델 선택: auto = Claude 연결 시 Claude, 아니면 Gemini */
function pickWriter(ownerId) {
  const mode = settings.getSection('models').writer_provider || 'auto';
  if (mode === 'gemini') return 'gemini';
  if (claude.configured(ownerId)) return 'claude';
  if (mode === 'claude') throw new AppError('PROVIDER_NOT_CONFIGURED', { provider: 'anthropic', message: 'Claude API가 연결되어 있지 않습니다.', hint: 'API 연결 > Claude API에 키를 등록하거나, 운영자 관리에서 글 작성 모델을 자동/Gemini로 바꾸세요.' });
  return 'gemini';
}

/** 실제 반응이 좋았던 수집 쇼핑 글 (말투·리듬 참고용, 링크 제거) */
function referencePosts(ownerId, limit = 3) {
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  return db.all(`SELECT text, like_count FROM threads_posts WHERE owner_id = ? AND hidden = 0 AND is_shopping = 1
      AND COALESCE(reject_reasons, '') NOT LIKE '%EXCLUDED_TERM%' AND length(text) BETWEEN 40 AND 500 AND posted_at >= ?
      ORDER BY like_count DESC NULLS LAST, id DESC LIMIT ?`, ownerId, since, limit)
    .map((r) => String(r.text).replace(/https?:\/\/\S+/g, '').replace(/\n{3,}/g, '\n\n').trim()).filter((t) => t.length >= 30);
}

/** 사람이 쓴 것 같은 글을 위한 금지·권장 규칙 */
const HUMAN_RULES = [
  '광고 문구처럼 시작하지 마세요("오늘 소개할 제품은", "여러분~", "꿀템 공유합니다" 등 금지).',
  '"강력 추천", "인생템", "놓치지 마세요", "~해보세요!" 같은 상투적 홍보 표현을 쓰지 마세요.',
  '이모지는 0~2개, 느낌표는 1개 이하. 해시태그는 1개 이하.',
  '매끄러운 요약문 대신 실제 사람이 툭 던지듯 짧은 줄로 쓰세요. 한 줄은 대체로 25자 이내.',
  '확인된 사실 범위 안에서 구체적인 상황·숫자 하나를 넣어 생생하게 쓰세요.',
  '마지막 줄은 댓글을 부르는 짧은 말(질문·공감)로 끝내되 "링크는 댓글에" 같은 문구는 쓰지 마세요(서버가 처리).',
];

async function generate(ownerId, productId, { actually_used = false, extra = '', style, comment_template, persona } = {}) {
  const p = products.getOwned(productId, ownerId);
  const aff = db.J(p.affiliate, {});
  if (!aff.shorten_url) throw new AppError('VALIDATION', { message: '파트너스 링크가 아직 생성되지 않았습니다.', hint: '쿠팡 매칭 단계에서 동일 상품을 선택하면 자동으로 생성됩니다.' });
  const per = { ...getPersona(ownerId), ...(persona || {}) };
  const st = STYLES[style || per.style] || STYLES.hook;
  if (st.requiresUsed && !actually_used) throw new AppError('FAKE_REVIEW_RISK', { message: '실사용 후기형은 실제로 사용한 경우에만 쓸 수 있습니다.', hint: '“실제로 사용해 봤습니다”를 체크하거나 다른 스타일을 선택하세요.' });
  const pub = settings.getSection('publishing');
  const a = analysisSvc.latest(productId)?.analysis;
  const info = db.J(p.attributes, {}).product_info || null;
  const f = productFacts(p);
  const hasAi = !!db.one("SELECT id FROM media_assets WHERE product_id = ? AND ai_generated = 1 AND include_in_post = 1 AND deleted_at IS NULL LIMIT 1", productId);
  const parts = [{
    text: [
      'Threads 쇼핑 게시물 본문을 한국어로 작성하세요. Threads 특유의 짧은 줄바꿈, 구어체, 스크롤을 멈추게 하는 첫 줄이 중요합니다.',
      `작성자 페르소나: 연령 ${per.age}, 성별 ${per.gender}, 직업 ${per.job}, 말투 ${per.tone}. (무관이면 중립)`,
      `글 스타일: ${st.label} — ${st.prompt}`,
      `쿠팡 상품명(원문): ${f.name}`,
      f.price ? `가격: ${f.price}` : '',
      `상품 원문·이미지 분석에서 확인된 특징(이것만 사실로 서술): ${(a?.verified_features || []).join(' / ') || '(분석 없음 — 상품명에서 알 수 있는 범위만)'}`,
      `확인된 장점·매력 포인트: ${(a?.visual_selling_points || []).join(' / ')}`,
      ...(info ? [`수집한 상품 정보(${info.method === 'web_search' ? '웹 검색 출처 확인' : '상세페이지 내용'}): 요약 ${info.summary}`, `특징: ${info.features.join(' / ')}`, `장점: ${info.benefits.join(' / ')}`,
        `사양: ${info.specs.map((s) => `${s.name} ${s.value}`).join(' / ')}`, `추천 대상: ${info.target_users.join(' / ')}`] : []),
      `확인되지 않은 특징(단정 금지): ${(a?.unverified_features || []).join(' / ')}`,
      a?.usage_environment ? `사용 환경: ${a.usage_environment}` : '',
      actually_used ? '작성자는 실제로 사용해 봤습니다.' : '작성자는 이 상품을 직접 사용하지 않았습니다. "써보니", "내돈내산", "직접 사용" 등 실사용 후기 표현을 절대 쓰지 마세요.',
      '과장·허위 효능·최상급 단정·가격 단정 금지. 본문은 300자 이내. 해시태그는 1개 이하. 링크와 광고 고지는 넣지 마세요(서버가 삽입).',
      extra ? `추가 요청: ${extra}` : '',
    ].filter(Boolean).join('\n'),
  }];
  const refs = referencePosts(ownerId);
  const prompt = [
    parts[0].text,
    '사람이 쓴 것 같은 자연스러운 글을 위한 규칙:',
    ...HUMAN_RULES.map((x) => `- ${x}`),
    ...(refs.length ? ['', '아래는 Threads에서 실제로 반응이 좋았던 쇼핑 글입니다. 말투·줄바꿈·리듬만 참고하고, 문장이나 표현을 그대로 베끼지 마세요. 다른 상품의 내용은 절대 섞지 마세요.',
      ...refs.map((t, i) => `[참고 글 ${i + 1}]\n${t}`)] : []),
    '',
    'post_text 에는 게시물 본문만, topic 에는 이 글의 주제를 10자 이내로 넣으세요.',
  ].join('\n');
  const system = '당신은 Threads에서 반응이 좋은 쇼핑 글을 쓰는 카피라이터입니다. 실제 사람이 쓴 것 같은 자연스러운 한국어 구어체로 씁니다. 공정거래위원회 추천·보증 심사지침을 준수하고, 확인된 사실만 서술합니다.';
  const writerProvider = pickWriter(ownerId);
  let r;
  let cost;
  if (writerProvider === 'claude') {
    r = await claude.generateJSON({
      ownerId, system, prompt,
      schema: { type: 'object', properties: { post_text: { type: 'string' }, topic: { type: 'string' } }, required: ['post_text', 'topic'], additionalProperties: false },
    });
    cost = { krw: r.cost_krw, status: 'actual_usage', provider: 'anthropic' };
  } else {
    r = await gemini.generateJSON({
      ownerId, parts: [{ text: prompt }],
      schema: { type: 'OBJECT', properties: { post_text: { type: 'STRING' }, topic: { type: 'STRING' } }, required: ['post_text', 'topic'] },
      system, temperature: 0.8,
    });
    cost = { krw: settings.getSection('budget').gemini_call_krw, status: 'estimated', provider: 'gemini' };
  }
  if (!r.json?.post_text || typeof r.json.post_text !== 'string') throw new AppError('PROVIDER_BAD_RESPONSE', { provider: cost.provider, detail: '본문 없음' });
  if (cost.krw > 0) {
    db.run(`INSERT INTO budget_ledger (owner_id, job_id, transaction_type, provider, model_id, billing_unit, quantity, actual_krw, reconciliation_status, note)
            VALUES (?, NULL, 'settle', ?, ?, 'call', 1, ?, ?, ?)`, ownerId, cost.provider, r.model, cost.krw, cost.status, `글 작성 · 상품 #${productId}`);
  }
  const tpl = Number(comment_template) || per.comment_template || 1;
  const d = assemble({ post: r.json.post_text, comment: buildComment(p, tpl), link: aff.shorten_url, hasAi, pub, commentHasLink: true });
  const v = validateDraft({ ...d, actually_used, link_url: aff.shorten_url, hasAiMedia: hasAi });
  const draft = { ...d, actually_used, style: style || per.style, comment_template: tpl, topic: r.json.topic, generated_by: r.model, generated_at: db.now(), cost_krw: cost.krw ?? null, reference_posts: refs.length, validation: v };
  products.patch(ownerId, productId, { draft, stage: 'write' });
  return draft;
}

/** 서버측 조립: 고지 문구·AI 표시·링크 위치 정책 적용 */
function assemble({ post, comment, link, hasAi, pub = settings.getSection('publishing'), commentHasLink = false }) {
  let body = String(post || '').trim();
  let cmt = String(comment || '').trim();
  const tail = [];
  if (pub.link_placement === 'body' && link) tail.push(link);
  if (hasAi) tail.push(pub.ai_label_text);
  tail.push(pub.disclosure_text);
  const reserve = tail.join('\n').length + 2;
  if ([...body].length + reserve > MAX_POST) body = [...body].slice(0, MAX_POST - reserve - 1).join('') + '…';
  body = `${body}\n\n${tail.join('\n')}`;
  if (pub.link_placement === 'comment' && link && !(commentHasLink && cmt.includes(link))) cmt = `${cmt}\n👉 ${link}`.trim();
  return { post_text: body, comment_text: cmt };
}

module.exports = { generate, assemble, validateDraft, findFakeReview, hasDisclosure, buildComment, getPersona, savePersona, STYLES, COMMENT_TEMPLATES, MAX_POST };
