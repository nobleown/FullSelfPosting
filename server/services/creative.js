'use strict';
const db = require('../db');
const creds = require('../credentials');
const products = require('./products');
const analysisSvc = require('./analysis');
const { logError } = require('./logs');

/**
 * 후킹 콘셉트(크리에이티브 앵글) 엔진
 * - 상품의 특징·장점·가격·추천 대상·시즌·트렌드 키워드를 보고 이번 글의 "후킹 콘셉트"를 고른다.
 * - 같은 콘셉트가 반복되지 않도록 계정의 최근 콘셉트는 피한다(피로감 방지).
 * - 고른 콘셉트로 AI 이미지 장면과 본문 후킹을 함께 만들어 이미지와 글이 한 이야기가 되게 한다.
 * - 상품 원래 모습은 그대로 두고, 장면·상황·소품·구도로만 후킹을 만든다(허위 기능·과장 금지).
 */
const ANGLES = [
  { id: 'problem_solution', label: '문제 해결', image: 'The product sits exactly where the everyday problem usually happens, and the scene shows that spot already tidy, clean or solved thanks to the product.', text: '누구나 겪는 불편을 첫 줄에 던지고, 이 상품이 그걸 어떻게 끝내는지 보여주기' },
  { id: 'price_shock', label: '가격 반전', image: 'The product looks premium and well-made in a nice but realistic home setting, emphasizing material quality and finish.', text: '보이는 것보다 가격이 놀랍다는 반전 (가격 정보가 있을 때만, 정확한 가격 단정 금지)', needsPrice: true },
  { id: 'after_state', label: '정리 후 변화', image: 'An "after" moment: the area around the product is neatly organized and calm, clearly showing the result of using it, with natural lived-in details.', text: '쓰기 전과 후의 차이를 짧게 대비하기' },
  { id: 'scale_detail', label: '크기·디테일', image: 'A close, eye-level handheld shot showing real size next to a familiar everyday object (mug, phone, hand-sized item) and visible material texture.', text: '사진만으로는 모르는 실제 크기·재질·디테일 포인트 짚기' },
  { id: 'daily_scene', label: '일상 장면', image: 'A candid everyday moment in a lived-in home (morning light, coffee mug, everyday items slightly out of place) with the product naturally part of the routine.', text: '짧은 일상 이야기 속에 상품이 자연스럽게 등장하기' },
  { id: 'who_for', label: '이런 분께', image: 'A setting that matches the main target user (small studio apartment, family home with kids items, camping site, office desk) with the product in use place.', text: '"이런 사람한테 딱" 식으로 추천 대상을 콕 집기' },
  { id: 'hack_tip', label: '활용 꿀팁', image: 'The product used in a clever but realistic and verified way or location in the home, making the viewer think "oh, good idea".', text: '의외의 활용법·꿀팁처럼 알려주기 (확인된 용도 안에서만)' },
  { id: 'comparison', label: '비교', image: 'The product shown next to a plain, unbranded "usual" alternative so the difference in design or convenience is obvious at a glance.', text: '늘 쓰던 방식과 비교해서 차이를 보여주기 (타 브랜드 비방 금지)' },
  { id: 'seasonal', label: '시즌·트렌드', image: 'A seasonal context that fits right now (winter blanket and warm light, rainy window, moving-in boxes, holiday table) with the product naturally placed.', text: '지금 시기·유행과 연결해서 "지금 필요한 이유" 만들기' },
  { id: 'mood', label: '감성 무드', image: 'A softly styled but natural vignette in daylight, calm colors, a few real props, authentic smartphone look (not a studio ad).', text: '짧고 감성적인 문장으로 분위기 전달하기' },
  { id: 'question', label: '질문·공감', image: 'An ordinary relatable home spot where the product is used, framed casually like a quick phone snapshot.', text: '질문으로 시작해 댓글로 공감·경험을 끌어내기' },
  { id: 'gift', label: '선물 추천', image: 'The product on a table with a subtle gift context (simple ribbon or handwritten card, no fake branded packaging) in warm natural light.', text: '누구에게 선물하면 좋은지로 풀기' },
];
const BY_ID = Object.fromEntries(ANGLES.map((a) => [a.id, a]));

function currentSeason(d = new Date()) {
  const m = (d.getUTCMonth() + (d.getUTCHours() >= 15 ? 1 : 0)) % 12 + 1; // 대략 한국 시간
  return m <= 2 || m === 12 ? '겨울' : m <= 5 ? '봄' : m <= 8 ? '여름' : '가을';
}

/** 계정의 최근 콘셉트 (반복 방지) */
function recentAngles(ownerId, exceptProductId, limit = 4) {
  return db.all(`SELECT json_extract(attributes, '$.creative.angle_id') AS a FROM products
      WHERE owner_id = ? AND id != ? AND json_extract(attributes, '$.creative.angle_id') IS NOT NULL ORDER BY updated_at DESC LIMIT ?`, ownerId, exceptProductId || 0, limit)
    .map((r) => r.a).filter(Boolean);
}

/** 최근 글의 첫 줄 (본문 시작 반복 방지) */
function recentFirstLines(ownerId, exceptProductId, limit = 10) {
  return db.all(`SELECT json_extract(draft, '$.post_text') AS t FROM products
      WHERE owner_id = ? AND id != ? AND json_extract(draft, '$.post_text') IS NOT NULL ORDER BY updated_at DESC LIMIT ?`, ownerId, exceptProductId || 0, limit)
    .map((r) => String(r.t || '').split('\n').map((x) => x.trim()).find(Boolean)).filter(Boolean);
}

/** 최근 글의 마무리 줄 (광고·AI 표시 줄 제외) */
function recentLastLines(ownerId, exceptProductId, limit = 8) {
  return db.all(`SELECT json_extract(draft, '$.post_text') AS t FROM products
      WHERE owner_id = ? AND id != ? AND json_extract(draft, '$.post_text') IS NOT NULL ORDER BY updated_at DESC LIMIT ?`, ownerId, exceptProductId || 0, limit)
    .map((r) => String(r.t || '').split('\n').map((x) => x.trim()).filter((x) => x && !/파트너스 활동|^#광고$|AI로 연출/.test(x)).pop()).filter(Boolean);
}

function facts(p, a, info) {
  const cand = p.matched_candidate_id ? db.one('SELECT name, price FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  return {
    name: cand?.name || p.title,
    price: cand?.price || null,
    features: [...(a?.verified_features || []), ...(info?.features || [])].slice(0, 8),
    benefits: [...(a?.visual_selling_points || []), ...(info?.benefits || [])].slice(0, 6),
    targets: (info?.target_users || []).slice(0, 4),
    environment: a?.usage_environment || '',
  };
}

/** Gemini 없이도 동작하는 규칙 기반 선택 (최근 콘셉트·가격 유무 고려) */
function ruleBased(f, avoid, exclude) {
  const ok = ANGLES.filter((x) => !avoid.includes(x.id) && x.id !== exclude && (!x.needsPrice || f.price));
  const pick = ok[Math.floor(Math.random() * ok.length)] || ANGLES[0];
  return { angle_id: pick.id, reason: '최근에 쓰지 않은 콘셉트 중에서 골랐어요.', scene: pick.image, scene_ko: pick.label, hook_idea: '', structure: pick.text, by: 'rule' };
}

/**
 * 콘셉트 생성 (Gemini 저가 모델). exclude: 지금 콘셉트를 빼고 다시 고를 때
 */
async function generate(ownerId, productId, { exclude } = {}) {
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  const a = analysisSvc.latest(productId)?.analysis || null;
  const info = attrs.product_info || null;
  const f = facts(p, a, info);
  const avoid = recentAngles(ownerId, productId);
  let trendWords = [];
  try { trendWords = require('./collector').trends(ownerId, { days: 14, limit: 8 }).map((t) => t.word); } catch { /* 트렌드 없음 */ }
  let brief;
  if (creds.resolve(ownerId, 'gemini', { required: false })) {
    try {
      const gemini = require('../providers/gemini');
      const allowed = ANGLES.filter((x) => x.id !== exclude && (!x.needsPrice || f.price));
      const r = await gemini.generateJSON({
        ownerId, temperature: 0.9,
        system: '당신은 Threads 쇼핑 콘텐츠 크리에이티브 디렉터입니다. 상품의 원래 모습은 바꾸지 않고, 장면·상황·소품·구도로 스크롤을 멈추게 하는 후킹 콘셉트를 고릅니다. 허위 기능·과장·타 브랜드 비방은 하지 않습니다.',
        parts: [{ text: [
          `상품: ${f.name}`, f.price ? `가격: ${Number(f.price).toLocaleString('ko-KR')}원` : '가격: 정보 없음',
          `확인된 특징: ${f.features.join(' / ') || '없음'}`, `장점: ${f.benefits.join(' / ') || '없음'}`,
          `추천 대상: ${f.targets.join(' / ') || '없음'}`, `사용 환경: ${f.environment || '일반 가정'}`,
          `지금 시즌: ${currentSeason()}`, `요즘 인기 쇼핑 글 트렌드 키워드: ${trendWords.join(', ') || '없음'}`,
          `이 계정이 최근에 쓴 콘셉트(가능하면 피하기): ${avoid.map((id) => BY_ID[id]?.label || id).join(', ') || '없음'}`,
          '', '아래 콘셉트 중 이 상품의 특성·장점·시즌·트렌드에 가장 잘 맞고 클릭을 부를 하나를 고르세요:',
          ...allowed.map((x) => `- ${x.id}: ${x.label} — ${x.text}`),
          '', 'scene: 이미지 생성 모델에 줄 영어 장면 설명(2~3문장). 장소·소품·빛·구도. 상품 자체는 바꾸지 말 것. 글자·로고·사람 얼굴 없이. 손은 꼭 필요할 때 한 손만.',
          'scene_ko: 그 장면을 한국어로 한 줄 요약. hook_idea: 본문 첫 줄 아이디어(25자 이내, 반말 구어체). structure: 본문 전개 방식 한 줄. reason: 이 콘셉트를 고른 이유 한 줄.',
        ].join('\n') }],
        schema: { type: 'OBJECT', required: ['angle_id', 'reason', 'scene', 'scene_ko', 'hook_idea', 'structure'], properties: {
          angle_id: { type: 'STRING', enum: allowed.map((x) => x.id) }, reason: { type: 'STRING' }, scene: { type: 'STRING' },
          scene_ko: { type: 'STRING' }, hook_idea: { type: 'STRING' }, structure: { type: 'STRING' } } },
      });
      const j = r.json || {};
      if (BY_ID[j.angle_id] && j.angle_id !== exclude) brief = { ...j, by: r.model };
      const cost = require('../settings').getSection('budget').gemini_call_krw || 0;
      if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `후킹 콘셉트 · 상품 #${productId}` });
    } catch (e) { logError(ownerId, 'creative', e, { product_id: productId }); }
  }
  if (!brief) brief = ruleBased(f, avoid, exclude);
  const angle = BY_ID[brief.angle_id];
  // 실제 크기·사용법은 상품 고유 정보라 콘셉트를 다시 골라도 유지 (효과 장면은 새 콘셉트에 맞게 다시)
  const creative = { ...brief, physical: attrs.creative?.physical || null, effect_scenes: null, label: angle.label, text_guide: angle.text, image_guide: angle.image, season: currentSeason(), trend_words: trendWords.slice(0, 5), created_at: db.now() };
  products.patch(ownerId, productId, { attributes: { creative } });
  return creative;
}

/** 저장된 콘셉트가 있으면 사용, 없으면 생성 */
async function ensure(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const c = db.J(p.attributes, {}).creative;
  if (c?.angle_id && BY_ID[c.angle_id]) return c;
  return generate(ownerId, productId);
}

/**
 * 효과 컨셉 장면 2개: 상품이 가져오는 효과·변화를 실제 사용기처럼 보여주는 장면 (3·4번째 이미지)
 * 예) 운동기구 → 땀 흘리며 운동하는 탄탄한 몸 / 운동기구를 든 날씬하고 탄탄한 사람
 *     수납 가구 → 깔끔하게 정리된 수납공간 / 조리도구 → 그 도구로 요리하는 모습
 * 사람이 나올 수 있지만 얼굴은 화면 밖·뒷모습·턱 아래로 잘린 구도. 비포·애프터 대비, 과장된 효과 금지.
 */
const EFFECT_FALLBACK = [
  { scene: 'A person actually using the product for its normal purpose in a realistic home, captured mid-use; the person\'s face is out of frame or turned away; the product is clearly visible and unchanged.', scene_ko: '실제로 사용하는 장면' },
  { scene: 'The pleasant result of using the product in daily life (a tidy, comfortable, finished scene) with the product naturally placed in it; no people or only hands.', scene_ko: '사용 후 달라진 모습' },
];
/** 상품 실제 크기·비율·사용 방법 + 효과 장면 2개를 한 번에 설계 (Gemini 1회). 이미 있으면 그대로 */
async function ensureDesign(ownerId, productId, { effects = true } = {}) {
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  const c = attrs.creative || {};
  const haveFx = Array.isArray(c.effect_scenes) && c.effect_scenes.length >= 2;
  if (c.physical && (!effects || haveFx)) return { physical: c.physical, effect_scenes: c.effect_scenes || null };
  const a = analysisSvc.latest(productId)?.analysis || null;
  const info = attrs.product_info || null;
  const f = facts(p, a, info);
  const specs = (info?.specs || []).map((x) => `${x.name}: ${x.value}`).join(' / ');
  let out = null;
  if (creds.resolve(ownerId, 'gemini', { required: false })) {
    try {
      const gemini = require('../providers/gemini');
      const r = await gemini.generateJSON({
        ownerId, temperature: 0.7,
        system: '당신은 쇼핑 콘텐츠 사진 디렉터입니다. 상품의 실제 크기와 실제 사용 방법을 정확히 파악하고, 상품이 생활에 가져오는 효과를 사용기 사진처럼 보여주는 장면을 설계합니다. 허위 효능·과장·비포애프터 대비는 하지 않습니다.',
        parts: [{ text: [
          `상품: ${f.name}`, `사양: ${specs || '정보 없음'}`, `확인된 특징: ${f.features.join(' / ') || '없음'}`, `장점: ${f.benefits.join(' / ') || '없음'}`,
          `추천 대상: ${f.targets.join(' / ') || '없음'}`, `사용 환경: ${f.environment || '일반 가정'}`, `생김새: ${a?.product_identity || ''}`,
          '', '1) physical (영어): 사진에서 크기·비율·원근이 현실과 똑같도록 이 상품의 실제 크기와 쓰는 방법을 적으세요.',
          '   size: 실제 치수(사양에 있으면 그대로, 없으면 상품 종류의 일반적인 범위). scale: 사람 몸·가구와 비교한 크기(예: longer than an adult is tall).',
          '   handling: 실제로 들고·놓고·쓰는 방법(예: both ends held at waist height while the middle is anchored on the floor 3 m away). avoid: 흔한 잘못된 묘사(예: a short bar, a coiled garden hose).',
          ...(effects ? ['', '2) scenes: 이 상품을 써서 생기는 효과·기대감을 보여주는 실사 장면 2개(서로 다르게). 위 physical 과 맞게 실제 사용 방식으로.',
            '예) 운동기구: 땀이 맺힌 채 이 기구로 운동하는 탄탄한 몸 / 이 기구를 든 날씬하고 근육 있는 사람. 수납 가구: 깔끔하게 정리된 수납공간. 조리도구: 이 도구로 요리하는 모습.',
            '사람이 나오면 얼굴은 화면 밖·뒷모습·턱 아래로 잘린 구도. 확인되지 않은 효과·비포애프터·극단적 몸 변화 금지. scene: 영어 2~3문장, scene_ko: 한국어 한 줄.'] : []),
        ].join('\n') }],
        schema: { type: 'OBJECT', required: ['physical', 'scenes'], properties: {
          physical: { type: 'OBJECT', required: ['size', 'scale', 'handling', 'avoid'], properties: { size: { type: 'STRING' }, scale: { type: 'STRING' }, handling: { type: 'STRING' }, avoid: { type: 'STRING' } } },
          scenes: { type: 'ARRAY', items: { type: 'OBJECT', required: ['scene', 'scene_ko'], properties: { scene: { type: 'STRING' }, scene_ko: { type: 'STRING' } } } } } },
      });
      const j = r.json || {};
      const clip = (v, n) => String(v || '').slice(0, n);
      out = {
        physical: j.physical ? { size: clip(j.physical.size, 200), scale: clip(j.physical.scale, 200), handling: clip(j.physical.handling, 300), avoid: clip(j.physical.avoid, 200) } : null,
        effect_scenes: (j.scenes || []).filter((x) => x.scene && x.scene_ko).slice(0, 2).map((x) => ({ scene: clip(x.scene, 600), scene_ko: clip(x.scene_ko, 60) })),
      };
      const cost = require('../settings').getSection('budget').gemini_call_krw || 0;
      if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `실제 크기·효과 장면 설계 · 상품 #${productId}` });
    } catch (e) { logError(ownerId, 'creative', e, { product_id: productId, step: 'design' }); }
  }
  const physical = out?.physical || c.physical || (specs ? { size: specs.slice(0, 200), scale: '', handling: '', avoid: '' } : null);
  const effectScenes = out?.effect_scenes?.length === 2 ? out.effect_scenes : haveFx ? c.effect_scenes : effects ? EFFECT_FALLBACK.map((x) => ({ ...x })) : null;
  products.patch(ownerId, productId, { attributes: { creative: { ...c, physical, effect_scenes: effectScenes } } });
  return { physical, effect_scenes: effectScenes };
}
async function ensureEffects(ownerId, productId) {
  return (await ensureDesign(ownerId, productId, { effects: true })).effect_scenes;
}

/** 한국어 요청을 이미지 모델용 영어로 (비용 기록) */
async function toEnglish(ownerId, productId, text) {
  const t = String(text || '').trim().slice(0, 300);
  if (!t) return '';
  if (!/[가-힣]/.test(t) || !creds.resolve(ownerId, 'gemini', { required: false })) return t;
  try {
    const r = await require('../providers/gemini').generateJSON({ ownerId, temperature: 0,
      system: 'Translate the Korean photo-direction request into one concise English instruction for an image generation model. Keep every concrete detail. Do not add anything.',
      parts: [{ text: t }], schema: { type: 'OBJECT', required: ['en'], properties: { en: { type: 'STRING' } } } });
    const cost = require('../settings').getSection('budget').gemini_call_krw || 0;
    if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `이미지 요청 번역 · 상품 #${productId}` });
    return String(r.json?.en || t).slice(0, 400);
  } catch { return t; }
}

/**
 * 다시 만들기: 이전 장면·검수 지적·사용자 의도(선택)로 더 나은 장면을 설계한다.
 * 의도가 없으면 검수에서 지적된 문제(비율·모양·어색함)를 고치고 더 실제 사용기다운 장면으로.
 */
async function improveScene(ownerId, productId, { role, prevPrompt, issues = [], instruction = '', physical = null }) {
  const fallback = { scene: '', instruction_en: '', summary_ko: instruction ? `요청 반영: ${instruction.slice(0, 40)}` : '더 실제 사용기처럼 다시' };
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return { ...fallback, instruction_en: instruction };
  try {
    const r = await require('../providers/gemini').generateJSON({ ownerId, temperature: 0.8,
      system: '당신은 쇼핑 사용기 사진 디렉터입니다. 상품 모양은 바꾸지 않고, 실제 휴대폰으로 찍은 리뷰 사진처럼 보이는 장면을 설계합니다.',
      parts: [{ text: [
        `이미지 역할: ${({ hook: '첫 장 후킹 이미지', usage: '실사용 느낌 사진', effect: '상품 효과 장면(사람 가능, 얼굴 비노출)' })[role] || role}`,
        physical ? `상품 실제 크기·사용법: ${[physical.size, physical.scale, physical.handling].filter(Boolean).join(' / ')}` : '',
        `이전 이미지 지시문(일부): ${String(prevPrompt || '').slice(0, 1500)}`,
        issues.length ? `이전 이미지의 문제(검수): ${issues.slice(0, 6).join(' / ')}` : '',
        instruction ? `판매자 요청(최우선): ${instruction}` : '판매자 요청 없음: 이전보다 더 사실적이고 실제 사용기다운, 상품 장점이 잘 드러나는 장면으로 개선하세요.',
        'scene: 이미지 모델에 줄 영어 장면 설명 2~3문장(장소·사람·행동·빛·구도). 실제 크기와 사용 방법을 지킬 것.',
        'instruction_en: 판매자 요청을 영어 한 문장으로(없으면 빈 문자열). summary_ko: 바뀐 점 한국어 한 줄.',
      ].filter(Boolean).join('\n') }],
      schema: { type: 'OBJECT', required: ['scene', 'instruction_en', 'summary_ko'], properties: { scene: { type: 'STRING' }, instruction_en: { type: 'STRING' }, summary_ko: { type: 'STRING' } } } });
    const cost = require('../settings').getSection('budget').gemini_call_krw || 0;
    if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `다시 만들기 장면 개선 · 상품 #${productId}` });
    const j = r.json || {};
    return { scene: String(j.scene || '').slice(0, 700), instruction_en: String(j.instruction_en || '').slice(0, 400), summary_ko: String(j.summary_ko || fallback.summary_ko).slice(0, 80) };
  } catch (e) { logError(ownerId, 'creative', e, { product_id: productId, step: 'improve' }); return { ...fallback, instruction_en: instruction }; }
}

function get(ownerId, productId) {
  return db.J(products.getOwned(productId, ownerId).attributes, {}).creative || null;
}

module.exports = { ensureDesign, toEnglish, improveScene, ensureEffects, EFFECT_FALLBACK, ANGLES, generate, ensure, get, recentAngles, recentFirstLines, recentLastLines, currentSeason };
