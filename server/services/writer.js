'use strict';
const db = require('../db');
const gemini = require('../providers/gemini');
const claude = require('../providers/claude');
const humanize = require('./humanize');
const creativeSvc = require('./creative');
const budget = require('./budget');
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
  hook: { label: '공감 훅형', desc: '첫 줄 강한 공감 → 짧은 해결 제시 (3~6줄)', prompt: '첫 줄은 독자가 "내 얘기다" 싶은 생활 속 불편을 설정한 말투의 구어체로 짧게 던지고, 이어서 이 상품이 어떤 점에서 도움이 되는지 2~4줄로 보여주세요. 마지막 줄은 궁금증을 남기세요.' },
  info: { label: '정보 정리형', desc: '핵심 특징·장점을 깔끔하게 정리', prompt: '상품의 확인된 특징과 장점을 3~5개 짧은 줄로 정리하세요. 이모지는 줄 머리에 1개 이하. 과장 없이 담백하게.' },
  story: { label: '일상 스토리형', desc: '상황 → 고민 → 발견의 짧은 이야기', prompt: '누구나 겪을 법한 일상 상황 하나로 시작해 고민을 보여주고, 이런 상품이 있다는 걸 알게 된 흐름으로 4~7줄 이야기처럼 쓰세요. 직접 사용했다고 단정하지 마세요.' },
  list: { label: '꿀템 추천형', desc: '"이런 분께 추천" 리스트', prompt: '"이런 분께 추천" 형식으로 대상 3가지를 짧게 나열하고, 각 대상에게 도움이 되는 확인된 특징을 연결하세요.' },
  review: { label: '실사용 후기형', desc: '실제 사용한 경우에만', prompt: '작성자가 실제 사용한 경험을 바탕으로 좋았던 점 2~3가지와 아쉬운 점 1가지를 솔직하게 쓰세요.', requiresUsed: true },
};

/**
 * 첫 댓글 양식
 * {ad_disclosure} = "[광고] " + 공정위 문구, {disclosure} = 공정위 문구, {link} {links} (링크 3줄) {product} {price}
 * {hook} = 상품 한 줄 소개(AI), {uses} = "이럴 때 좋아" 상황 2줄(AI), {media} = 영상/사진
 */
const COMMENT_TEMPLATES = [
  { label: '양식 1 · 기본 (소개+상황)', body: '{ad_disclosure}\n\n📌 {hook}\n\n👇👇 {media} 속 제품 정보 👇👇\n{links}\n\n✅ 이럴 때 좋아\n{uses}' },
  { label: '양식 2 · 링크만', body: '{disclosure}\n\n🔗 {product}\n{link}' },
  { label: '양식 3 · 상품정보', body: '{disclosure}\n━━━━━━━━━━\n✅ 상품 정보 ✅\n{product}\n{price}\n\n👉 {link}' },
  { label: '양식 4 · 짧게', body: '정보는 여기 👉 {link}\n\n{disclosure}' },
  { label: '양식 5 · 하트', body: '{disclosure}\n━━━━━━━━━━\n✅ 상품 정보 ✅\n❤️ {product}\n❤️ {link}' },
  { label: '양식 6 · 질문 유도', body: '궁금하신 분들 많아서 남겨요!\n{link}\n\n{disclosure}' },
  { label: '양식 7 · 가격 강조', body: '💰 {price}\n📦 {product}\n🔗 {link}\n\n{disclosure}' },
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
  const mode = pub.body_disclosure || 'full';
  if (mode === 'none') {
    if (!hasDisclosure(comment_text, pub.disclosure_text)) issues.push({ code: 'DISCLOSURE_MISSING', message: '첫 댓글에 쿠팡파트너스 광고 고지가 없습니다.' });
  } else if (mode === 'short') {
    if (!/#광고|\[광고\]|\(광고\)/.test(String(post_text || '')) && !hasDisclosure(post_text, pub.disclosure_text)) issues.push({ code: 'DISCLOSURE_MISSING', message: '본문에 광고 표시(#광고)가 없습니다.' });
  } else if (!hasDisclosure(post_text, pub.disclosure_text)) issues.push({ code: 'DISCLOSURE_MISSING', message: '본문에 쿠팡파트너스 경제적 이해관계 고지가 없습니다.' });
  if (!actually_used) {
    const hits = findFakeReview(`${post_text}\n${comment_text || ''}`);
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
  const warnings = humanize.detect(post_text, { remove: [pub.disclosure_text, pub.ai_label_text, link_url] }).issues;
  return { ok: issues.length === 0, issues, warnings };
}

function productFacts(p) {
  const cand = p.matched_candidate_id ? db.one('SELECT name, price, is_rocket FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  return { name: cand?.name || p.title, price: cand?.price ? `${Number(cand.price).toLocaleString('ko-KR')}원${cand.is_rocket ? ' · 로켓배송' : ''}` : '', rocket: !!cand?.is_rocket };
}

const LINK_REPEAT = 3;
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
  const vars = {
    ad_disclosure: /^\[광고\]/.test(disc) ? disc : `[광고] ${disc}`,
    disclosure: disc,
    links: Array(LINK_REPEAT).fill(link).join('\n'),
    link,
    product: f.name,
    price: f.price ? `가격 ${f.price} (변동 가능)` : '',
    hook: cp.hook || f.name,
    uses: cp.uses.map((u) => `- ${u}`).join('\n'),
    media: hasVideo(p.id) ? '영상' : '사진',
  };
  let out = t.body.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  // 상황 목록 제목도 본문 말투로 (존댓말 글에 "이럴 때 좋아"만 반말이면 어색함)
  if (cp.register === 'haeyo') out = out.replace('✅ 이럴 때 좋아\n', '✅ 이럴 때 좋아요\n');
  else if (cp.register === 'plain') out = out.replace('✅ 이럴 때 좋아\n', '✅ 이럴 때 유용\n');
  if (!cp.uses.length) out = out.replace(/\n*✅ 이럴 때 (좋아요?|유용)\n?/, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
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
 * 벤치마킹 후보: 이 상품을 발견한 원본 인기 글(있으면 맨 앞) + 최근 30일 좋아요가 많은 쇼핑 글, 최대 5개
 */
function references(ownerId, productId, limit = 5) {
  const p = productId ? db.one('SELECT source_post_id FROM products WHERE id = ? AND owner_id = ?', productId, ownerId) : null;
  const pick = 'id, username, url, text, like_count, reply_count, repost_count, posted_at';
  const out = [];
  if (p?.source_post_id) {
    const src = db.one(`SELECT ${pick} FROM threads_posts WHERE id = ? AND owner_id = ? AND length(text) >= 30`, p.source_post_id, ownerId);
    if (src) out.push({ ...src, source: true });
  }
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  const rows = db.all(`SELECT ${pick} FROM threads_posts WHERE owner_id = ? AND hidden = 0 AND is_shopping = 1 AND (item_type IS NULL OR item_type = 'product')
      AND COALESCE(reject_reasons, '') NOT LIKE '%EXCLUDED_TERM%' AND length(text) BETWEEN 40 AND 500 AND posted_at >= ?
      ORDER BY like_count DESC NULLS LAST, id DESC LIMIT ?`, ownerId, since, limit + 1);
  for (const r of rows) if (out.length < limit && !out.some((x) => x.id === r.id)) out.push({ ...r, source: false });
  return out.map((r) => ({ ...r, text: cleanRef(r.text) })).filter((r) => r.text.length >= 30);
}

/** 선택한 참고 글 (지정 없으면 상위 3개, 빈 배열이면 참고 안 함) */
function pickReferences(ownerId, productId, ids) {
  const all = references(ownerId, productId, 5);
  if (Array.isArray(ids)) {
    const want = [...new Set(ids.map(Number).filter(Number.isInteger))].slice(0, 5);
    const chosen = [];
    for (const id of want) {
      const hit = all.find((r) => r.id === id);
      if (hit) { chosen.push(hit); continue; }
      const r = db.one('SELECT id, username, url, text, like_count, reply_count, repost_count, posted_at FROM threads_posts WHERE id = ? AND owner_id = ?', id, ownerId);
      if (r && cleanRef(r.text).length >= 30) chosen.push({ ...r, text: cleanRef(r.text), source: false });
    }
    return chosen;
  }
  return all.slice(0, 3);
}

const BENCHMARK_FIELDS = { hook: '참고 글들의 첫 줄 훅 방식', structure: '줄 수·호흡·전개 구조', tone: '말투·어휘 특징', ending: '마무리 방식' };

/** 모델 호출 (Claude 우선, 미연결 시 Gemini) — 비용을 함께 돌려준다 */
async function callWriter(ownerId, provider, { system, prompt }) {
  if (provider === 'claude') {
    const r = await claude.generateJSON({
      ownerId, system, prompt,
      schema: {
        type: 'object', additionalProperties: false, required: ['benchmark', 'post_text', 'topic', 'comment_hook', 'comment_uses'],
        properties: {
          benchmark: { type: 'object', additionalProperties: false, required: Object.keys(BENCHMARK_FIELDS), properties: Object.fromEntries(Object.entries(BENCHMARK_FIELDS).map(([k, d]) => [k, { type: 'string', description: d }])) },
          post_text: { type: 'string' }, topic: { type: 'string' },
          comment_hook: { type: 'string', description: '이 상품이 뭘 하는 물건인지 한 줄 (25자 이내, 본문과 같은 말투, 이모지 없이)' },
          comment_uses: { type: 'array', items: { type: 'string' }, description: '이 상품이 특히 좋은 구체적 상황 2개 (각 20자 이내, "~때"로 끝나게)' },
        },
      },
    });
    return { json: r.json, model: r.model, cost: { krw: r.cost_krw || 0, status: 'actual_usage', provider: 'anthropic' } };
  }
  const r = await gemini.generateJSON({
    ownerId, parts: [{ text: prompt }], system, temperature: 0.8,
    schema: {
      type: 'OBJECT', required: ['benchmark', 'post_text', 'topic', 'comment_hook', 'comment_uses'],
      properties: {
        benchmark: { type: 'OBJECT', required: Object.keys(BENCHMARK_FIELDS), properties: Object.fromEntries(Object.keys(BENCHMARK_FIELDS).map((k) => [k, { type: 'STRING' }])) },
        post_text: { type: 'STRING' }, topic: { type: 'STRING' },
        comment_hook: { type: 'STRING' }, comment_uses: { type: 'ARRAY', items: { type: 'STRING' } },
      },
    },
  });
  return { json: r.json, model: r.model, cost: { krw: settings.getSection('budget').gemini_call_krw || 0, status: 'estimated', provider: 'gemini' } };
}

async function generate(ownerId, productId, { actually_used = false, extra = '', style, comment_template, persona, reference_ids } = {}) {
  const p = products.getOwned(productId, ownerId);
  const aff = db.J(p.affiliate, {});
  if (!aff.shorten_url) throw new AppError('VALIDATION', { message: '파트너스 링크가 아직 생성되지 않았습니다.', hint: '쿠팡 매칭 단계에서 동일 상품을 선택하면 자동으로 생성됩니다.' });
  // 작성 계정(상품에 고른 Threads 계정 → 기본 계정)의 페르소나를 회원 기본 위에 덮는다
  const acctId = db.J(p.options, {}).account_id || require('./accounts').resolve(ownerId, null, { required: false })?.id || null; // personaOf 는 남의/지워진 계정이면 null
  const per = { ...getPersona(ownerId), ...(require('./accounts').personaOf(ownerId, acctId) || {}), ...(persona || {}) };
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
      ...humanize.tonePrompt(per.tone),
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
  const refs = pickReferences(ownerId, productId, reference_ids);
  let creative = null;
  try { creative = await creativeSvc.ensure(ownerId, productId); } catch { creative = null; }
  const recentFirst = creativeSvc.recentFirstLines(ownerId, productId, 10);
  const recentLast = creativeSvc.recentLastLines(ownerId, productId, 8);
  const refTexts = refs.map((r) => r.text);
  const prompt = [
    parts[0].text,
    '',
    ...(creative ? [
      '[이번 글의 후킹 콘셉트 — 이미지와 같은 이야기]',
      `콘셉트: ${creative.label} — ${creative.text_guide}`,
      `이미지 장면: ${creative.scene_ko || creative.scene}`,
      creative.hook_idea ? `첫 줄 아이디어(그대로 쓰지 말고 더 자연스럽게, 말투는 위 설정으로 바꿔서): ${creative.hook_idea}` : '',
      creative.structure ? `전개: ${creative.structure}` : '',
      `시즌: ${creative.season}${creative.trend_words?.length ? ` · 요즘 키워드: ${creative.trend_words.join(', ')}` : ''} (자연스러울 때만 활용)`,
      `게시 이미지: ① 위 후킹 장면 ② 상품을 실제로 쓰는 느낌의 사진${creative?.effect_scenes?.length ? ` ③④ 상품이 가져오는 효과 장면(${creative.effect_scenes.map((x) => x.scene_ko).join(' / ')})` : ''}.`,
      '본문은 이 콘셉트와 이미지에 어울리게 쓰세요(첫 줄은 ①과 연결, 중간에 실제 쓰는 모습 ②와 연결). 상품의 확인된 특징·장점이 콘셉트 안에서 드러나야 해요.',
      '',
    ].filter(Boolean) : []),
    ...(recentFirst.length ? ['[이 계정 최근 글의 첫 줄 — 시작 방식·단어·리듬을 겹치지 않게 다르게 쓰세요]', ...recentFirst.map((x) => `- ${x}`), ''] : []),
    ...(recentLast.length ? ['[이 계정 최근 글의 마무리 — 같은 마무리를 반복하지 마세요]', ...recentLast.map((x) => `- ${x}`), ''] : []),
    '[필수 규칙 — AI가 쓴 티가 나지 않게]',
    ...humanize.rulesFor(per.tone).map((x) => `- ${x}`),
    ...(refs.length ? [
      '',
      '[벤치마킹 — 아래는 Threads에서 실제로 반응이 좋았던 쇼핑 글입니다]',
      ...refs.map((r, i) => `[참고 글 ${i + 1}] (좋아요 ${r.like_count ?? '?'} · 댓글 ${r.reply_count ?? '?'})\n${r.text}`),
      '',
      '작성 순서:',
      '1단계) 참고 글들이 왜 반응이 좋았는지 분석해 benchmark 에 적으세요: 첫 줄 훅 방식(hook), 줄 수·호흡·전개(structure), 말투·어휘(tone), 마무리 방식(ending). 참고 글의 말투가 설정과 달라도 이 글의 말투는 설정을 따릅니다.',
      '2단계) 그 패턴을 이 상품에 맞게 적용해 완전히 새로운 글을 쓰세요. 구조와 리듬은 따라 하되 문장·표현은 베끼지 말고(같은 문장 12자 이상 금지), 참고 글의 상품 내용은 절대 섞지 마세요.',
    ] : [
      '',
      '참고할 인기 글이 없으니 benchmark 에는 이 글에 적용한 훅·구조·말투·마무리 전략을 적으세요.',
    ]),
    '',
    'post_text 에는 게시물 본문만, topic 에는 이 글의 주제를 10자 이내로 넣으세요.',
    '',
    '[첫 댓글용 문장 — 링크·광고 문구는 서버가 넣어요]',
    `- comment_hook: 이 상품이 뭘 하는 물건인지 한 줄. 25자 이내, 본문과 같은 말투(${per.tone}), 이모지 없이. 예) ${{ banmal: '"방충망 구석에 낀 묵은 때 밀어내는 솔이야"', haeyo: '"방충망 구석에 낀 묵은 때를 밀어내는 솔이에요"', plain: '"방충망 구석 묵은 때 제거용 솔"' }[humanize.toneOf(per.tone).register]}`,
    '- comment_uses: 이 상품이 특히 좋은 구체적인 상황 2개. 각 20자 이내, "~때"로 끝나게, 확인된 특징 범위 안에서. 예) "베란다 방충망에 먼지 쌓였을 때"',
    '- 본문과 같은 표현을 반복하지 말고, AI 느낌 방지 규칙을 똑같이 지키세요.',
  ].join('\n');
  const system = '당신은 Threads에서 반응이 좋은 쇼핑 글을 쓰는 카피라이터입니다. 잘된 실제 글을 분석해 그 구조와 리듬을 새 글에 적용하고, 실제 사람이 쓴 것 같은 자연스러운 한국어 구어체로 씁니다. 공정거래위원회 추천·보증 심사지침을 준수하고, 확인된 사실만 서술합니다.';
  const left = budget.productSpent(productId).remaining;
  if (left < 3) throw new AppError('BUDGET_EXCEEDED', { message: `스레드 1개 비용 상한(${budget.productSpent(productId).cap}원)에 도달해 글을 쓸 수 없어요.` });
  // 남은 금액이 Claude 1회 비용(약 30원)보다 적으면 저가 모델(Gemini)로 작성
  const writerProvider = left < 30 ? 'gemini' : pickWriter(ownerId);
  const costs = [];
  let r = await callWriter(ownerId, writerProvider, { system, prompt });
  costs.push(r);
  if (!r.json?.post_text || typeof r.json.post_text !== 'string') throw new AppError('PROVIDER_BAD_RESPONSE', { provider: r.cost.provider, detail: '본문 없음' });
  // AI 느낌 검사 → 문제가 있으면 고칠 점을 알려 주고 1회 재작성
  const humanOpts = { tone: per.tone, refs: refTexts, recentFirst };
  // 첫 댓글 소개 문장도 본문과 같은 말투인지 함께 확인
  const hookTone = (j) => humanize.toneIssues(j?.comment_hook || '', per.tone).map((i) => ({ ...i, message: `첫 댓글 소개 문장(comment_hook): ${i.message}` }));
  let check = humanize.detect(r.json.post_text, humanOpts);
  const hookIssues = hookTone(r.json);
  if (hookIssues.length) check = { ok: false, issues: [...check.issues, ...hookIssues] };
  let revised = false;
  const leftAfter = budget.productSpent(productId).remaining - (costs[0].cost.krw || 0);
  if (!check.ok && leftAfter >= (costs[0].cost.krw || 30)) {
    const fix = await callWriter(ownerId, writerProvider, {
      system,
      prompt: `${prompt}\n\n[1차 작성본]\n${r.json.post_text}\n\n[고칠 점 — AI가 쓴 티가 나는 부분]\n${check.issues.map((i) => `- ${i.message}`).join('\n')}\n\n위 문제를 모두 고쳐 같은 상품으로 다시 쓰세요. 좋은 부분(훅·구조)은 살리세요.`,
    }).catch(() => null);
    if (fix?.json?.post_text) { costs.push(fix); r = { ...fix, json: { ...fix.json, benchmark: fix.json.benchmark || r.json.benchmark } }; revised = true; }
  }
  // 남은 기계적 문제(이모지·느낌표·대시 등)는 서버에서 정리
  const cleaned = humanize.cleanup(r.json.post_text);
  check = humanize.detect(cleaned, humanOpts);
  const totalKrw = costs.reduce((acc, c) => acc + (c.cost.krw || 0), 0);
  costs.forEach((c, i) => {
    if (c.cost.krw > 0) {
      budget.recordSpent({ ownerId, productId, provider: c.cost.provider, modelId: c.model, krw: c.cost.krw, status: c.cost.status, note: `글 작성${i ? ' (AI 느낌 보정)' : ''} · 상품 #${productId}` });
    }
  });
  r.json.post_text = cleaned;
  const tpl = Number(comment_template) || per.comment_template || 1;
  const commentParts = normalizeCommentParts({ hook: r.json.comment_hook, uses: r.json.comment_uses, register: humanize.toneOf(per.tone).register });
  const d = assemble({ post: r.json.post_text, comment: buildComment(p, tpl, commentParts), link: aff.shorten_url, hasAi, pub, commentHasLink: true });
  const v = validateDraft({ ...d, actually_used, link_url: aff.shorten_url, hasAiMedia: hasAi });
  const draft = { ...d, actually_used, style: style || per.style, comment_template: tpl, topic: r.json.topic, generated_by: r.model, generated_at: db.now(), cost_krw: totalKrw, benchmark: r.json.benchmark || null, creative: creative ? { angle_id: creative.angle_id, label: creative.label, reason: creative.reason } : null, comment_parts: commentParts,
    references: refs.map((x) => ({ id: x.id, username: x.username, like_count: x.like_count })), reference_posts: refs.length,
    human_check: { ok: check.ok, revised, issues: check.issues }, validation: v };
  products.patch(ownerId, productId, { draft, stage: 'write' });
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

module.exports = { generate, references, assemble, validateDraft, findFakeReview, hasDisclosure, buildComment, getPersona, savePersona, STYLES, COMMENT_TEMPLATES, MAX_POST };
