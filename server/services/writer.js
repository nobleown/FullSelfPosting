'use strict';
const db = require('../db');
const gemini = require('../providers/gemini');
const settings = require('../settings');
const products = require('./products');
const analysisSvc = require('./analysis');
const { AppError } = require('../errors');

/**
 * 게시글·광고 고지·댓글 작성 (Gemini) + 서버 검증
 * - 실제 사용하지 않았으면 실사용 후기처럼 단정하지 않는다.
 * - 경제적 이해관계(쿠팡파트너스) 고지를 본문에 반드시 포함한다.
 */
const FAKE_REVIEW_PATTERNS = ['내돈내산', '직접 써', '직접 사용', '써보니', '써 보니', '사용해보니', '사용해 보니', '써봤', '써 봤', '실사용', '제가 쓰', '저는 매일 쓰', '한 달 써', '일주일 써', '구매해서 써', '사서 써'];
const MAX_POST = 500;

function findFakeReview(text) {
  const t = String(text || '');
  return FAKE_REVIEW_PATTERNS.filter((p) => t.includes(p));
}

function hasDisclosure(text, disclosure) {
  const t = String(text || '');
  return t.includes(disclosure) || /쿠팡\s*파트너스/.test(t) && /수수료/.test(t);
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

async function generate(ownerId, productId, { tone = '친근한', actually_used = false, extra = '' } = {}) {
  const p = products.getOwned(productId, ownerId);
  const aff = db.J(p.affiliate, {});
  if (!aff.shorten_url) throw new AppError('VALIDATION', { message: '파트너스 링크가 아직 생성되지 않았습니다.', hint: '상품 매칭 단계에서 동일 상품 확인 후 링크를 생성하세요.' });
  const pub = settings.getSection('publishing');
  const a = analysisSvc.latest(productId)?.analysis;
  const cand = p.matched_candidate_id ? db.one('SELECT name, price FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const hasAi = !!db.one("SELECT id FROM media_assets WHERE product_id = ? AND ai_generated = 1 AND include_in_post = 1 AND deleted_at IS NULL LIMIT 1", productId);
  const parts = [{
    text: [
      `Threads 쇼핑 게시물 본문과 첫 댓글을 한국어로 작성하세요. 어조: ${tone}.`,
      `상품: ${cand?.name || p.title}`,
      `확인된 특징(이것만 사실로 서술): ${(a?.verified_features || []).join(' / ') || '(분석 없음 — 상품명 범위 내에서만 서술)'}`,
      `확인되지 않은 특징(서술 금지 또는 '~라고 소개됨' 수준): ${(a?.unverified_features || []).join(' / ')}`,
      actually_used ? '작성자는 실제로 사용해 봤습니다.' : '작성자는 이 상품을 직접 사용하지 않았습니다. "써보니", "내돈내산", "직접 사용" 등 실사용 후기 표현을 절대 쓰지 마세요. 정보 소개·추천 톤으로 작성하세요.',
      '과장·허위 효능·최상급 단정 금지. 본문은 350자 이내, 줄바꿈 활용, 해시태그는 1개 이하.',
      '본문에는 링크를 넣지 마세요(서버가 정책에 따라 삽입). 댓글은 구매 안내 한두 문장.',
      extra ? `추가 요청: ${extra}` : '',
    ].filter(Boolean).join('\n'),
  }];
  const r = await gemini.generateJSON({
    ownerId, parts,
    schema: { type: 'OBJECT', properties: { post_text: { type: 'STRING' }, comment_text: { type: 'STRING' }, cta: { type: 'STRING' } }, required: ['post_text', 'comment_text', 'cta'] },
    system: '당신은 신뢰를 중시하는 커머스 카피라이터입니다. 공정거래위원회 추천·보증 심사지침을 준수합니다.', temperature: 0.6,
  });
  const d = assemble({ post: r.json.post_text, comment: r.json.comment_text, link: aff.shorten_url, hasAi, pub });
  const v = validateDraft({ ...d, actually_used, link_url: aff.shorten_url, hasAiMedia: hasAi });
  const draft = { ...d, actually_used, tone, generated_by: r.model, generated_at: db.now(), validation: v };
  products.patch(ownerId, productId, { draft, stage: 'write' });
  return draft;
}

/** 서버측 조립: 고지 문구·AI 표시·링크 위치 정책 적용 */
function assemble({ post, comment, link, hasAi, pub = settings.getSection('publishing') }) {
  let body = String(post || '').trim();
  let cmt = String(comment || '').trim();
  const tail = [];
  if (pub.link_placement === 'body' && link) tail.push(link);
  if (hasAi) tail.push(pub.ai_label_text);
  tail.push(pub.disclosure_text);
  const reserve = tail.join('\n').length + 2;
  if ([...body].length + reserve > MAX_POST) body = [...body].slice(0, MAX_POST - reserve - 1).join('') + '…';
  body = `${body}\n\n${tail.join('\n')}`;
  if (pub.link_placement === 'comment' && link) cmt = `${cmt}\n👉 ${link}`.trim();
  return { post_text: body, comment_text: cmt };
}

module.exports = { generate, assemble, validateDraft, findFakeReview, hasDisclosure, MAX_POST };
