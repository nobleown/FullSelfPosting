'use strict';
const db = require('../db');
const creds = require('../credentials');
const products = require('./products');
const analysisSvc = require('./analysis');
const assets = require('./assets');
const { logError } = require('./logs');

/**
 * 후킹 콘셉트(크리에이티브 앵글) 엔진
 * - 상품의 특징·장점·가격·추천 대상·시즌·트렌드 키워드를 보고 이번 글의 "후킹 콘셉트"를 고른다.
 * - 같은 콘셉트가 반복되지 않도록 계정의 최근 콘셉트는 피한다(피로감 방지).
 * - 고른 콘셉트로 AI 이미지 장면과 본문 후킹을 함께 만들어 이미지와 글이 한 이야기가 되게 한다.
 * - 상품 원래 모습은 그대로 두고, 장면·상황·소품·구도로만 후킹을 만든다(허위 기능·과장 금지).
 */
const ANGLES = [
  { id: 'wow_moment', label: '신기한 순간', image: 'The single most surprising moment of using the product, happening right now, large and centered: the visible change or result the product really causes, so a viewer gets it in one second.', text: '“이게 된다고?” 싶은 핵심 순간을 첫 줄에 던지고, 어떻게 되는지 짧게 풀기' },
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
  { id: 'question', label: '질문·공감', image: 'An ordinary relatable home spot where the product is used, framed casually like a quick phone snapshot.', text: '누구나 겪어 본 상황을 묻는 질문으로 시작해 공감 끌어내기 ("댓글로 알려줘" 같은 댓글 유도는 쓰지 않기)' },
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
function ruleBased(f, avoid, exclude, src = null) {
  // '신기한 순간'은 원문 영상에서 그 순간이 확인됐을 때만 (근거 없이 고르면 지어낸 장면이 됨)
  const ok = ANGLES.filter((x) => !avoid.includes(x.id) && x.id !== exclude && (!x.needsPrice || f.price) && (x.id !== 'wow_moment' || src));
  const pick = ok[Math.floor(Math.random() * ok.length)] || BY_ID.problem_solution;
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
  // 학습: 내가 올린 글의 실제 성과(조회·반응·쿠팡 클릭)로 잘 된 콘셉트는 우선, 안 된 콘셉트는 피한다
  let hints = null;
  try { hints = require('./metrics').angleHints(ownerId); } catch { hints = null; }
  let trendWords = [];
  try { trendWords = require('./collector').trends(ownerId, { days: 14, limit: 8 }).map((t) => t.word); } catch { /* 트렌드 없음 */ }
  let brief;
  // 원문 영상의 실제 상황(장소·조명·인물·핵심 순간)이 있으면 그걸 첫 장의 장면으로 쓴다 (새 장소·인물·구도로 다시 연출)
  const ss = require('./sourcescene').get(productId);
  const src = require('./sourcescene').usable(ss) && ss.hook_scene ? ss : null;
  // 원문에서 눈에 보이는 변화(그림이 부풀어 오름 등)가 확인됐으면 그 순간이 곧 후킹 → '신기한 순간'으로 고정
  const forceWow = !!(src?.has_transformation && exclude !== 'wow_moment');
  if (creds.resolve(ownerId, 'gemini', { required: false })) {
    try {
      const gemini = require('../providers/gemini');
      const allowed = forceWow ? [BY_ID.wow_moment] : ANGLES.filter((x) => x.id !== exclude && (!x.needsPrice || f.price) && (x.id !== 'wow_moment' || src));
      const r = await gemini.generateJSON({
        ownerId, temperature: 0.9,
        system: '당신은 Threads 쇼핑 콘텐츠 크리에이티브 디렉터입니다. 상품의 원래 모습은 바꾸지 않고, 장면·상황·소품·구도로 스크롤을 멈추게 하는 후킹 콘셉트를 고릅니다. 허위 기능·과장·타 브랜드 비방은 하지 않습니다.',
        parts: [{ text: [
          `상품: ${f.name}`, f.price ? `가격: ${Number(f.price).toLocaleString('ko-KR')}원` : '가격: 정보 없음',
          `확인된 특징: ${f.features.join(' / ') || '없음'}`, `장점: ${f.benefits.join(' / ') || '없음'}`,
          `추천 대상: ${f.targets.join(' / ') || '없음'}`, `사용 환경: ${f.environment || '일반 가정'}`,
          `지금 시즌: ${currentSeason()}`, `요즘 인기 쇼핑 글 트렌드 키워드: ${trendWords.join(', ') || '없음'}`,
          // 사진을 못 보는 단계라 상품 종류 이름만으로 흔한 모양을 상상함(예: 창에 붙이는 단열 패널 → "커튼봉에 걸린 커튼") → 분석된 실제 모양·쓰는 법을 준다
          ...(a?.product_identity || a?.product_color ? [`실제 상품 모양(사진 분석): ${[a.product_identity, a.product_color, a.product_material].filter(Boolean).join(' / ')}`] : []),
          ...(attrs.creative?.physical?.size || attrs.creative?.physical?.handling ? [`실제 크기·쓰는 법: ${[attrs.creative.physical.size, attrs.creative.physical.scale, attrs.creative.physical.handling].filter(Boolean).join(' / ')}`] : []),
          ...(attrs.creative?.operation?.orientation ? [`설치·사용 상태: ${[attrs.creative.operation.orientation, attrs.creative.operation.direction].filter(Boolean).join(' / ')}`] : []),
          ...(attrs.optics?.emits ? [`빛·투사·분사 물리(사진 분석, 반드시 지킬 것): ${attrs.optics.summary_ko || ''} / 나오는 부위: ${attrs.optics.emitter} / 향하는 방향: ${attrs.optics.aim} / 실제로 맺히는 곳: ${attrs.optics.lands_on}${attrs.optics.adjustable ? ` / 조절: ${attrs.optics.adjustable}` : ''}`] : []),
          `이 계정이 최근에 쓴 콘셉트(가능하면 피하기): ${avoid.map((id) => BY_ID[id]?.label || id).join(', ') || '없음'}`,
          ...(hints ? [`내 글 실제 성과(최근 60일): 반응이 좋았던 콘셉트 ${hints.best.map((x) => `${x.label}(평균 조회 ${x.avg_views}${x.ctr != null ? `, 클릭률 ${x.ctr}%` : ''})`).join(', ')} / 약했던 콘셉트 ${hints.worst.map((x) => x.label).join(', ')}. 상품에 맞으면 잘 된 콘셉트를 우선 고려하세요.`] : []),
          // 장면 설명서: 같은 기능 상품의 실제 사용 사진에서 본 장소·빛 (글로만, 실제 사진처럼 보이게)
          ...((() => { const bg = require('./scenebook').get(productId)?.items?.filter((i) => i.usable && i.background_ko).slice(0, 3).map((i) => i.background_ko) || []; return bg.length ? [`같은 기능 상품의 실제 사용 사진에서 본 장소·빛(참고만, 그대로 베끼지 말 것): ${bg.join(' / ')}`] : []; })()),
          ...(src ? ['', `원문 영상 장면(가장 중요한 근거): ${src.summary_ko} / 사람들이 반응한 이유: ${src.selling_point_ko || src.key_moment_ko} / 핵심 순간: ${src.key_moment_ko}. 이 순간이 이 상품의 매력이에요. 콘셉트와 첫 줄은 이 순간과 한 이야기가 되게 고르세요.`] : []),
          '', '아래 콘셉트 중 이 상품의 특성·장점·시즌·트렌드에 가장 잘 맞고 클릭을 부를 하나를 고르세요:',
          ...allowed.map((x) => `- ${x.id}: ${x.label} — ${x.text}`),
          '', 'scene: 이미지 생성 모델에 줄 영어 장면 설명(2~3문장). 장소·소품·빛·구도. 상품 자체는 바꾸지 말 것. 글자·로고·사람 얼굴 없이. 손은 꼭 필요할 때 한 손만.',
          ...(attrs.optics?.emits ? [attrs.optics.composite ? COMPOSITE_SCENE_KO : `   scene 에서 투사·빛·분사는 나오는 부위가 실제로 향하는 면에만 맺히게 쓰고(예: 렌즈가 앞·위를 보는 프로젝션 시계 → 천장이나 시계 앞쪽 벽, 시계 뒤 벽 아님), 상품과 그 면이 함께 보이는 구도로 쓰세요${attrs.optics.framing ? ` (예: ${attrs.optics.framing})` : ''}.`] : []),
          '   scene 에서 상품은 위 "실제 상품 모양·설치 상태" 그대로 묘사하세요(같은 종류의 흔한 다른 모양으로 바꾸지 말 것. 예: 창틀에 평평하게 붙이는 퀼팅 단열 패널을 "커튼봉에 걸린 커튼"으로 쓰지 않음). 빛은 상품 본래 색이 그대로 보이는 밝은 자연광으로(노을·전구색·어두운 조명으로 상품 색을 바꾸지 않음).',
          'scene_ko: 그 장면을 한국어로 한 줄 요약. hook_idea: 본문 첫 줄 아이디어(25자 이내, 구어체. 말투는 글을 쓸 때 계정 설정에 맞춰 바꿔요). structure: 본문 전개 방식 한 줄. reason: 이 콘셉트를 고른 이유 한 줄.',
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
  if (!brief) brief = forceWow ? { angle_id: 'wow_moment', reason: '원문 영상에서 사람들이 반응한 핵심 순간이 확인됐어요.', scene: '', scene_ko: '', hook_idea: '', structure: BY_ID.wow_moment.text, by: 'rule' } : ruleBased(f, avoid, exclude, src);
  if (forceWow && brief.angle_id !== 'wow_moment') brief = { ...brief, angle_id: 'wow_moment' };
  if (src) brief = { ...brief, scene: src.hook_scene, scene_ko: src.hook_scene_ko || src.key_moment_ko || brief.scene_ko, from_source: true };
  const angle = BY_ID[brief.angle_id];
  // 실제 크기·사용법은 상품 고유 정보라 콘셉트를 다시 골라도 유지 (효과 장면은 새 콘셉트에 맞게 다시)
  const creative = { ...brief, physical: attrs.creative?.physical || null, effect_scenes: null, label: angle.label, text_guide: angle.text,
    image_guide: src ? 'Recreate the SOURCE SITUATION below as a fresh, real-life moment.' : angle.image, source_key: src?.key || null, season: currentSeason(), trend_words: trendWords.slice(0, 5), created_at: db.now() };
  products.patch(ownerId, productId, { attributes: { creative } });
  return creative;
}

/** 저장된 콘셉트가 있으면 사용, 없으면 생성 */
async function ensure(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  const c = attrs.creative;
  const ss = attrs.source_scene;
  const srcKey = require('./sourcescene').usable(ss) && ss.hook_scene ? ss.key : null;
  // 원문 장면이 새로 분석됐거나, 원문이 쿠팡 상품과 달라 더는 쓸 수 없으면 콘셉트를 다시 정함
  if (c?.angle_id && BY_ID[c.angle_id] && (c.source_key || null) === (srcKey || null)) return c;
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
/** 영어 상품 신분증 정리: 한국어가 섞였거나 비어 있으면 그 항목은 버림 (이미지 모델은 한국어를 읽지 못함) */
function lookOf(l) {
  if (!l || typeof l !== 'object') return null;
  const en = (v, n) => { const t = String(v || '').replace(/\s+/g, ' ').trim().slice(0, n); return t && !/[가-힣]/.test(t) ? t : ''; };
  const out = { name: en(l.name, 80), form: en(l.form, 260), colors: en(l.colors, 260), material: en(l.material, 200), parts: en(l.parts, 260), setting: en(l.setting, 200), not: en(l.not, 260),
    forbidden: (Array.isArray(l.forbidden) ? l.forbidden : []).map((x) => en(x, 80)).filter(Boolean).slice(0, 6) };
  return out.form || out.colors ? out : null;
}

const LOOK_SCHEMA = { type: 'OBJECT', required: ['name', 'form', 'colors', 'material', 'parts', 'setting', 'not', 'forbidden'], properties: {
  name: { type: 'STRING' }, form: { type: 'STRING' }, colors: { type: 'STRING' }, material: { type: 'STRING' }, parts: { type: 'STRING' }, setting: { type: 'STRING' }, not: { type: 'STRING' },
  forbidden: { type: 'ARRAY', items: { type: 'STRING' } } } };
/**
 * 상품 신분증(look)을 판매 상품 사진만 보고 따로 만든다.
 * 왜: 설계 호출에는 원문 영상 장면·사용 사진도 함께 들어가는데, 원문 영상 속 상품이 비슷한 다른 모델이면 그 모습이 섞인다.
 *   (#33 프로젝션 시계: 판매 사진은 무지개색 숫자·네모난 투사부인데 신분증에 "흰색 숫자·원통형 투사부" → 흰 숫자·원통으로 그려져 탈락)
 */
async function lookFromPhotos(ownerId, productId, refImgs, name) {
  const gemini = require('../providers/gemini');
  const r = await gemini.generateJSON({ ownerId, temperature: 0, schema: LOOK_SCHEMA,
    system: '당신은 판매 상품 사진에서 보이는 모습만 정확히 적는 상품 감수자입니다.',
    parts: [...refImgs.flatMap((im, i) => [{ text: `[상품 사진 ${i + 1}]${i === 0 ? ' · 판매하는 옵션' : ' · 같은 상품의 다른 각도·옵션일 수 있음'}` }, gemini.imagePart(assets.readFile(im), im.mime)]),
      { text: [
        `상품: ${name || ''}`,
        '이미지 생성 모델에 그대로 넣는 영어 "상품 신분증"을 만드세요. [상품 사진 1]에서 직접 보이는 것만, 짧고 구체적인 영어로(각 1~2문장). 브랜드명·광고 문구·효능은 쓰지 마세요.',
        '사진 위에 떠 있는 광고 그래픽·로고·글자·설명 그림(예: 공중에 떠 있는 투사된 시간 그림, 화살표, 확대 원)은 상품이 아니에요. 상품 본체만 적으세요.',
        '상품 자체 화면이나 불빛의 색(예: 무지개색 숫자)도 사진 1 그대로 적으세요. 비슷한 다른 제품의 흔한 모습으로 바꾸지 마세요.',
        'name: 일반 명사로 무엇인지. form: 전체 모양·윤곽·비율과 각 부위의 모양(예: a small rectangular box-shaped projector block at the right end). colors: 면·부위별 색과 광택을 위치와 함께.',
        'material: 재질·질감. parts: 눈에 보이는 부품과 위치·개수, 없는 부품도. setting: 실제로 쓰는 장소와 위치. not: 이미지 모델이 흔히 바꿔 그리는 잘못된 모습. forbidden: 절대 나오면 안 되는 것 3~5개(짧은 영어 구).',
      ].join('\n') }] });
  const cost = require('../settings').getSection('budget').gemini_call_krw || 0;
  if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `상품 신분증(판매 사진 기준) · 상품 #${productId}` });
  return lookOf(r.json);
}

/** 상품 실제 크기·비율·사용 방법 + 효과 장면 2개를 한 번에 설계 (Gemini 1회). 이미 있으면 그대로 */
const DESIGN_VERSION = 7; // v7: 원문 영상·사용 사진이 함께 들어가면 상품 신분증은 판매 사진만 보고 따로 (다른 모델 모습이 섞이지 않게) // v6: 이미지 모델용 영어 상품 신분증(look: 형태·부위별 색·재질·부품·실제 사용 장소·흔한 오해·금지) // +1: 여러 단계 사용 과정·상품에 없는 도구(드라이기 등) // v4: ③④ = 같은 사용 영상의 연속 두 장면(공통 장면 + 시작/작동·결과) // v3: 사용 사진 근거(판매자 업로드·원본 게시물) + 손 모양·나오는 지점(눈에 보이는 기준점)
async function ensureDesign(ownerId, productId, { effects = true } = {}) {
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  const c = attrs.creative || {};
  const haveFx = Array.isArray(c.effect_scenes) && c.effect_scenes.length >= 2;
  // 사용 방법 사진이 새로 올라오면(또는 예전 설계면) 다시 분석한다
  const usage = analysisSvc.usageRefs(productId, ownerId).slice(0, 2);
  const ss = attrs.source_scene?.status === 'ok' ? attrs.source_scene : null;
  // 장면 설명서의 시연(B): 같은 기능 상품의 실제 시연을 효과 장면 설계에 글로 참고 (바뀌면 다시 설계)
  const sbNote = require('./scenebook').designNote(require('./scenebook').get(productId));
  const usageKey = usage.map((u) => u.id).join(',') + (ss?.key ? `|${ss.key}` : '') + (sbNote.key ? `|sb:${sbNote.key}` : '');
  if (c.physical && c.operation && c.design_version >= DESIGN_VERSION && (c.usage_key || '') === usageKey && (!effects || haveFx)) return { physical: c.physical, operation: c.operation, look: c.look || null, effect_scenes: c.effect_scenes || null, effect_shared: c.effect_shared || null };
  const a = analysisSvc.latest(productId)?.analysis || null;
  const info = attrs.product_info || null;
  const f = facts(p, a, info);
  const specs = (info?.specs || []).map((x) => `${x.name}: ${x.value}`).join(' / ');
  const refImgs = analysisSvc.referenceImages(productId, ownerId).slice(0, 2); // 쿠팡 대표 + 상품 참고 이미지 (부품 위치 확인)
  // 원본 게시물(스레드·인스타) 사진: 실제로 쓰는 장면이 담긴 경우가 많아 작동 방식의 근거로 (분석용, 저장·게시 안 함)
  // 원문 영상에서 뽑아 둔 장면이 있으면 그걸(움직임이 보이는 여러 장면), 없으면 원본 게시물 사진·영상 표지
  const srcFrames = require('./sourcescene').storedFrames(productId, 4).map((f) => ({ buf: f.buffer, mime: f.mime }));
  const post = !srcFrames.length && p.source_post_id ? db.one('SELECT media FROM threads_posts WHERE id = ?', p.source_post_id) : null;
  const postUrls = post ? db.J(post.media, []).map((m) => (m?.type === 'video' ? m.thumb : m?.url)).filter(Boolean).slice(0, 2) : [];
  const postImgs = srcFrames.length ? srcFrames : (await Promise.all(postUrls.map((u) => require('./visual').fetchSmall(ownerId, u).catch(() => null)))).filter(Boolean);
  let out = null;
  if (creds.resolve(ownerId, 'gemini', { required: false })) {
    try {
      const gemini = require('../providers/gemini');
      const r = await gemini.generateJSON({
        ownerId, temperature: 0.7,
        system: '당신은 쇼핑 콘텐츠 사진 디렉터입니다. 상품의 실제 크기와 실제 사용 방법을 정확히 파악하고, 상품이 생활에 가져오는 효과를 사용기 사진처럼 보여주는 장면을 설계합니다. 허위 효능·과장·비포애프터 대비는 하지 않습니다.',
        parts: [
          ...refImgs.flatMap((r, i) => [{ text: `[상품 사진 ${i + 1}]` }, require('../providers/gemini').imagePart(assets.readFile(r), r.mime)]),
          ...usage.flatMap((r, i) => [{ text: `[실제 사용 사진 ${i + 1} · 판매자 제공 · 가장 믿을 만한 근거]` }, require('../providers/gemini').imagePart(assets.readFile(r), r.mime)]),
          ...postImgs.flatMap((im, i) => [{ text: srcFrames.length ? `[원본 게시물 영상 장면 ${i + 1} · 실제로 쓰는 모습의 근거]` : `[원본 게시물 사진 ${i + 1} · 사용 장면이 있으면 근거로]` }, require('../providers/gemini').imagePart(im.buf, im.mime)]),
          { text: [
          '위 이미지는 판매 상품의 실제 사진입니다. 부품의 위치(손잡이·레버·버튼·노즐·뚜껑 등)를 사진에서 직접 확인하세요.',
          '작동 방식은 반드시 "실제 사용 사진" → "원본 게시물 사진" 순서로 근거를 찾으세요. 사용 장면 사진에서 손이 어디를 감싸고, 어느 부위를 누르고, 내용물이 정확히 어느 지점에서 어느 방향·모양으로 나오는지 그대로 옮기세요.',
          '사용 장면 근거가 없으면 상품 설명 문구(예: 하향 분사)와 상품 사진의 구조로 추론하고 confidence 를 낮게 주세요. 흔한 비슷한 제품의 방식으로 추측하지 마세요.',
          '사용이 여러 단계이거나 상품에 들어 있지 않은 도구가 필요하면(예: 워터브러시로 칠한 뒤 드라이기로 말리면 부풀어 오름 / 전자레인지에 돌림 / 물을 부음) 근거들을 합쳐 전체 과정을 순서대로 operation.process_steps 에, 필요한 도구를 operation.tools 에 적으세요. 근거마다 다른 단계가 보이면 한쪽을 버리지 말고 합치세요.',
          ...(ss?.process_ko ? [`원문 영상에서 확인한 사용 과정: ${ss.process_ko}${ss.required_props?.length ? ` / 필요한 도구: ${ss.required_props.join(', ')}` : ''}`] : []),
          ...(sbNote.lines.length ? ['실제 사진에서 글로 뽑은 시연 장면(효과 장면 구성에 참고. 상품의 생김새는 위 상품 사진, 작동 방식은 이 상품의 근거가 우선):', ...sbNote.lines] : []),
          `상품: ${f.name}`, `사양: ${specs || '정보 없음'}`, `상품 설명: ${info?.summary || ''} ${(info?.features || []).join(' / ')}`, `확인된 특징: ${f.features.join(' / ') || '없음'}`, `장점: ${f.benefits.join(' / ') || '없음'}`,
          `추천 대상: ${f.targets.join(' / ') || '없음'}`, `사용 환경: ${f.environment || '일반 가정'}`, `생김새: ${a?.product_identity || ''}`,
          '', '1) physical (영어): 사진에서 크기·비율·원근이 현실과 똑같도록 이 상품의 실제 크기와 쓰는 방법을 적으세요.',
          '   size: 실제 치수(사양에 있으면 그대로, 없으면 상품 종류의 일반적인 범위). scale: 사람 몸·가구와 비교한 크기(예: longer than an adult is tall).',
          '   handling: 실제로 들고·놓고·쓰는 방법(예: both ends held at waist height while the middle is anchored on the floor 3 m away). avoid: 흔한 잘못된 묘사(예: a short bar, a coiled garden hose).',
          '2) operation (영어): 사진과 상품 설명으로 확인한 실제 작동 방식. 이미지 모델이 흔한 비슷한 제품처럼 잘못 그리지 않도록 아주 구체적으로(부품 색·위치 포함).',
          '   orientation: 쓸 때 상품 방향(예: kept upright, held in the air above the pan). grip: 손으로 잡는 부위(예: the hand wraps around the white lower body; the glass bottle stays above the hand and is not held).',
          '   hand_pose: 손가락 하나하나의 위치까지(예: four fingers curl over the grey pill-shaped lever on the front and squeeze it toward the body, thumb on the back).',
          '   output_point: 내용물이 나오는 정확한 지점을 사진에서 보이는 기준점으로(예: the flat bottom face of the white base, below the Kitensil logo — the lowest point of the product; nothing comes out of the lever or the top cap).',
          '   actuation: 작동시키는 동작(예: squeezing the grey side lever). output: 내용물·결과가 나오는 곳(예: a nozzle on the bottom of the base). direction: 나오는 방향(예: a fine mist straight down onto the pan).',
          '   wrong: 이미지 모델이 흔히 잘못 그리는 모습(예: spraying from the top cap, a sideways spray, a hand holding the glass bottle). 작동 부위가 없는 상품(가구 등)은 놓는 방법을 쓰세요.',
          '   summary_ko: 위 작동 방식을 판매자가 확인할 수 있게 한국어 한 문장으로(예: 흰 본체를 감싸 쥐고 앞쪽 레버를 손가락으로 누르면 맨 아래 바닥면에서 원뿔 모양으로 아래로 분사).',
          '   evidence: usage_photo(판매자 사용 사진) / post_photo(원본 게시물 사용 장면) / product_photo_only(사용 장면 없음). confidence: 0~1.',
          '4) look (영어): 이미지 생성 모델에 그대로 넣는 "상품 신분증". 이미지 모델은 한국어를 못 읽고, 흔한 비슷한 제품으로 바꿔 그리는 실수를 가장 많이 해요.',
          '   [상품 사진 1]이 판매하는 옵션이에요. 사진에서 직접 보이는 것만, 짧고 구체적인 영어로(각 1~2문장). 브랜드명·광고 문구·효능은 쓰지 마세요.',
          '   name: 일반 명사로 무엇인지(예: insulating window cover panel). form: 전체 모양·윤곽·두께·펼친/접힌 상태(예: one flat rectangular quilted panel about 2 cm thick, laid flat over the window glass).',
          '   colors: 면·부위별 색과 광택을 위치와 함께(예: front: bright silver metallic with diamond quilting; back: plain white; edge binding: light grey). 사진 1의 색 그대로.',
          '   material: 재질·질감(예: aluminum-coated foil fabric over soft padding, slightly crinkled, reflective). parts: 눈에 보이는 부품과 위치·개수, 없는 부품도(예: four white suction cups at the corners; no rings, no rod pocket).',
          '   setting: 실제로 쓰는 장소와 위치(예: pressed against the inside of an apartment bedroom window). not: 이미지 모델이 흔히 바꿔 그리는 잘못된 모습(예: not a fabric curtain hanging from a rod, not a roller blind, not a small folded mat).',
          '   forbidden: 이 상품 이미지에 절대 나오면 안 되는 것 3~5개(짧은 영어 구, 예: pleats, curtain rod, a person holding it like a bag).',
          ...(effects ? ['', '3) scenes: 이 상품을 실제로 쓰는 짧은 사용 영상(틱톡·릴스 시연)의 연속 두 장면. shared: 두 장면 공통 장소·사람·빛(영어). scenes[0]: 손이 상품을 잡고 막 쓰기 시작하는 순간(또는 쓰기 직전 문제 상황). scenes[1]: 작동 중이고 효과가 눈에 보이는 순간(물기 닦임·먼지 날림·불꽃·거품·눌림 등 확인된 효과만). 위 physical·operation 과 맞게.',
            '예) 운동기구: 땀이 맺힌 채 이 기구로 운동하는 탄탄한 몸 / 이 기구를 든 날씬하고 근육 있는 사람. 수납 가구: 깔끔하게 정리된 수납공간. 조리도구: 이 도구로 요리하는 모습.',
            '사용 장면은 위 operation 과 정확히 같게(잡는 곳·누르는 곳·나오는 곳과 방향). 작동이 복잡하면 한 장은 결과 위주 장면으로.',
            '사람이 나오면 얼굴은 화면 밖·뒷모습·턱 아래로 잘린 구도. 확인되지 않은 효과·비포애프터·극단적 몸 변화 금지. scene: 영어 2~3문장, scene_ko: 한국어 한 줄.'] : []),
        ].join('\n') }],
        schema: { type: 'OBJECT', required: ['physical', 'operation', 'look', 'scenes', 'shared'], properties: {
          shared: { type: 'STRING' },
          look: { type: 'OBJECT', required: ['name', 'form', 'colors', 'material', 'parts', 'setting', 'not', 'forbidden'], properties: {
            name: { type: 'STRING' }, form: { type: 'STRING' }, colors: { type: 'STRING' }, material: { type: 'STRING' }, parts: { type: 'STRING' }, setting: { type: 'STRING' }, not: { type: 'STRING' },
            forbidden: { type: 'ARRAY', items: { type: 'STRING' } } } },
          physical: { type: 'OBJECT', required: ['size', 'scale', 'handling', 'avoid'], properties: { size: { type: 'STRING' }, scale: { type: 'STRING' }, handling: { type: 'STRING' }, avoid: { type: 'STRING' } } },
          operation: { type: 'OBJECT', required: ['orientation', 'grip', 'hand_pose', 'actuation', 'output', 'output_point', 'direction', 'wrong', 'summary_ko', 'evidence', 'confidence', 'process_steps', 'tools'], properties: {
            process_steps: { type: 'ARRAY', items: { type: 'STRING' } }, tools: { type: 'ARRAY', items: { type: 'STRING' } },
            orientation: { type: 'STRING' }, grip: { type: 'STRING' }, hand_pose: { type: 'STRING' }, actuation: { type: 'STRING' }, output: { type: 'STRING' }, output_point: { type: 'STRING' },
            direction: { type: 'STRING' }, wrong: { type: 'STRING' }, summary_ko: { type: 'STRING' }, evidence: { type: 'STRING', enum: ['usage_photo', 'post_photo', 'product_photo_only'] }, confidence: { type: 'NUMBER' } } },
          scenes: { type: 'ARRAY', items: { type: 'OBJECT', required: ['scene', 'scene_ko'], properties: { scene: { type: 'STRING' }, scene_ko: { type: 'STRING' } } } } } },
      });
      const j = r.json || {};
      const clip = (v, n) => String(v || '').slice(0, n);
      out = {
        physical: j.physical ? { size: clip(j.physical.size, 200), scale: clip(j.physical.scale, 200), handling: clip(j.physical.handling, 300), avoid: clip(j.physical.avoid, 200) } : null,
        operation: j.operation ? { ...Object.fromEntries(['orientation', 'grip', 'hand_pose', 'actuation', 'output', 'output_point', 'direction', 'wrong', 'summary_ko', 'evidence'].map((k) => [k, clip(j.operation[k], 300)])),
          process_steps: (j.operation.process_steps || []).map((x) => clip(x, 200)).filter(Boolean).slice(0, 5), tools: (j.operation.tools || []).map((x) => clip(x, 100)).filter(Boolean).slice(0, 3),
          confidence: Math.max(0, Math.min(1, Number(j.operation.confidence) || 0)) } : null,
        look: lookOf(j.look),
        effect_scenes: (j.scenes || []).filter((x) => x.scene && x.scene_ko).slice(0, 2).map((x) => ({ scene: clip(x.scene, 600), scene_ko: clip(x.scene_ko, 60) })),
        effect_shared: clip(j.shared, 400) || null,
      };
      const cost = require('../settings').getSection('budget').gemini_call_krw || 0;
      if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `실제 크기·효과 장면 설계 · 상품 #${productId}` });
    } catch (e) { logError(ownerId, 'creative', e, { product_id: productId, step: 'design' }); }
    // 다른 사진·영상 장면이 함께 들어갔으면 상품 신분증은 판매 사진만 보고 다시
    if (out && refImgs.length && (postImgs.length || usage.length)) {
      try { out.look = (await lookFromPhotos(ownerId, productId, refImgs, a?.product_name || p.title)) || out.look; } catch (e) { logError(ownerId, 'creative', e, { product_id: productId, step: 'look' }); }
    }
  }
  const physical = out?.physical || c.physical || (specs ? { size: specs.slice(0, 200), scale: '', handling: '', avoid: '' } : null);
  const operation = out?.operation ? { ...out.operation, ...(c.operation?.user_note ? { user_note: c.operation.user_note, user_note_ko: c.operation.user_note_ko } : {}) } : (c.operation || null);
  // 작동 방식이 바뀌면 효과 장면도 새로 (예전 장면에 잘못된 사용법이 있을 수 있음)
  let effectScenes = out?.effect_scenes?.length === 2 ? out.effect_scenes : haveFx ? c.effect_scenes : effects ? EFFECT_FALLBACK.map((x) => ({ ...x })) : null;
  let effectShared = out?.effect_scenes?.length === 2 ? (out.effect_shared || null) : (c.effect_shared || null);
  // 원문 영상에 실제 사용 장면이 있으면 ③④는 그 상황을 새로 연출한 연속 두 장면
  if (require('./sourcescene').usable(ss) && ss.usage_scenes?.length === 2) { effectScenes = ss.usage_scenes.map((x) => ({ ...x, from_source: true })); effectShared = ss.shared || effectShared; }
  const look = out?.look || c.look || null;
  products.patch(ownerId, productId, { attributes: { creative: { ...c, physical, operation, look, effect_scenes: effectScenes, effect_shared: effectShared, design_version: out ? DESIGN_VERSION : (c.design_version || 1), usage_key: out ? usageKey : (c.usage_key || '') } } });
  return { physical, operation, look, effect_scenes: effectScenes, effect_shared: effectShared };
}
async function ensureEffects(ownerId, productId) {
  return (await ensureDesign(ownerId, productId, { effects: true })).effect_scenes;
}

/** 판매자가 작동 방식을 직접 바로잡기 (한국어 → 영어 지시문). 비우면 수정 메모 삭제 */
async function setOperationNote(ownerId, productId, noteKo) {
  const p = products.getOwned(productId, ownerId);
  const c = db.J(p.attributes, {}).creative || {};
  const ko = String(noteKo || '').trim().slice(0, 300);
  const en = ko ? await toEnglish(ownerId, productId, ko) : '';
  const operation = { ...(c.operation || {}), user_note: en || null, user_note_ko: ko || null };
  products.patch(ownerId, productId, { attributes: { creative: { ...c, operation } } });
  return operation;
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
async function improveScene(ownerId, productId, { role, prevPrompt, issues = [], instruction = '', physical = null, operation = null, optics = null }) {
  const fallback = { scene: '', instruction_en: '', summary_ko: instruction ? `요청 반영: ${instruction.slice(0, 40)}` : '더 실제 사용기처럼 다시' };
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return { ...fallback, instruction_en: instruction };
  try {
    const r = await require('../providers/gemini').generateJSON({ ownerId, temperature: 0.8,
      system: '당신은 쇼핑 사용기 사진 디렉터입니다. 상품 모양은 바꾸지 않고, 실제 휴대폰으로 찍은 리뷰 사진처럼 보이는 장면을 설계합니다.',
      parts: [{ text: [
        `이미지 역할: ${({ hook: '첫 장 후킹 이미지', usage: '실사용 느낌 사진', effect: '상품 효과 장면(사람 가능, 얼굴 비노출)' })[role] || role}`,
        physical ? `상품 실제 크기·사용법: ${[physical.size, physical.scale, physical.handling].filter(Boolean).join(' / ')}` : '',
        operation ? `실제 작동 방식(반드시 이대로): 잡는 곳 ${operation.grip} / 작동 ${operation.actuation} / 나오는 곳 ${operation.output} / 방향 ${operation.direction} / 금지: ${operation.wrong}` : '',
        optics?.emits ? (optics.composite ? COMPOSITE_SCENE_KO.trim() : `빛·투사·분사 물리(반드시 지킬 것): ${optics.summary_ko || ''} / 나오는 부위 ${optics.emitter} / 향하는 방향 ${optics.aim} / 실제로 맺히는 곳 ${optics.lands_on}${optics.adjustable ? ` / 조절: ${optics.adjustable}` : ''}. scene 에서 투사·빛·분사는 그 부위가 실제로 향하는 면에만 맺히게 쓰고, 그 면과 상품이 함께 보이는 구도를 고르세요${optics.framing ? `(예: ${optics.framing})` : ''}.`) : '',
        ...(() => { const ss = require('./sourcescene').get(productId); return require('./sourcescene').usable(ss) ? [`원문 영상의 실제 상황(이 상황과 분위기를 유지하되 새 장소·인물·구도로): ${ss.summary_ko} / 핵심 순간: ${ss.key_moment_ko}`] : []; })(),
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

/**
 * 투사·빛·분사의 물리 (상품마다 처음 한 번, attributes.optics 에 저장 — 콘셉트를 다시 골라도 유지).
 * 이미지 모델은 "시간이 벽에 비친 프로젝션 시계"를 그릴 때 렌즈가 어느 쪽을 보는지와 상관없이
 * 아무 벽(대개 상품 뒤 벽)에 투사를 그린다 → 렌즈는 앞·위를 보는데 시간은 뒤 벽에 맺힌, 실제로는 불가능한 사진.
 * 나오는 부위·향하는 방향·실제로 맺히는 면·그걸 함께 담는 구도를 사진 근거로 정해 생성·검수에 같이 쓴다.
 */
/** 시간 투사 상품(합성 대상)의 장면 쓰기 규칙: 투사된 시간은 나중에 렌즈 바로 위 빈 벽에 그려 넣으므로, 그 자리를 비운 구도로 */
const COMPOSITE_SCENE_KO = '   투사된 시간은 나중에 렌즈 위치에 맞춰 그려 넣어요. scene 은 밤의 어두운 방, 벽 가까이 놓인 상품과 그 바로 위의 아무것도 없는 빈 벽이 함께 보이는 구도로 쓰고(상품 모양·투사부는 기준 사진 그대로), 투사된 숫자·빛줄기는 scene 에 쓰지 마세요.';
const OPTICS_VERSION = 2; // 2: 투사 내용(시간)·색 → 시간 투사는 코드로 합성
const OPTICS_HINT_RE = /프로젝션|프로젝터|투사|투영|빔|레이저|무드등|조명|램프|라이트|전등|랜턴|별빛|오로라|선셋|노을등|LED|led|미스트|분사|분무|스프레이|가습|디퓨저|선풍기|서큘레이터|드라이기|노즐|\b(?:projection|projector|beam|laser|lamp|light|lantern|glow|mist|spray|humidifier|diffuser|fan|nozzle)s?\b/i;
const OPTICS_SCHEMA = { type: 'OBJECT', required: ['emits', 'kind', 'emitter', 'aim', 'adjustable', 'lands_on', 'framing', 'wrong', 'summary_ko', 'evidence'], properties: {
  emits: { type: 'BOOLEAN' }, kind: { type: 'STRING', enum: ['projection', 'beam', 'light_pattern', 'spray_mist', 'airflow', 'none'] },
  emitter: { type: 'STRING' }, aim: { type: 'STRING' }, adjustable: { type: 'STRING' }, lands_on: { type: 'STRING' }, framing: { type: 'STRING' }, wrong: { type: 'STRING' },
  summary_ko: { type: 'STRING' }, evidence: { type: 'STRING', enum: ['usage_photo', 'post_photo', 'product_photo_only'] },
  output_text: { type: 'STRING' }, output_color: { type: 'STRING' } } };

function opticsOf(j) {
  const en = (v, n) => { const t = String(v || '').replace(/\s+/g, ' ').trim().slice(0, n); return t && !/[가-힣]/.test(t) ? t : ''; };
  if (!j || !j.emits || j.kind === 'none') return { emits: false };
  const o = { emits: true, kind: j.kind || 'projection', emitter: en(j.emitter, 200), aim: en(j.aim, 240), adjustable: en(j.adjustable, 200), lands_on: en(j.lands_on, 260),
    framing: en(j.framing, 260), wrong: en(j.wrong, 240), summary_ko: String(j.summary_ko || '').slice(0, 160), evidence: j.evidence || 'product_photo_only' };
  // 시간을 투사하는 상품: 이미지 모델은 투사를 끈 방만 그리고, 투사는 코드가 렌즈 위치에 맞춰 그림 (projection.js)
  const proj = require('./projection');
  const t = o.kind === 'projection' ? proj.timeOf(j.output_text) : null;
  if (t) Object.assign(o, { output_text: `${t.ampm ? `${t.ampm} ` : ''}${t.time}`, output_color: en(j.output_color, 20).toLowerCase() || 'red', composite: true });
  return o.emitter && o.aim && o.lands_on ? o : { emits: false };
}

async function ensureOptics(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  const usage = analysisSvc.usageRefs(productId, ownerId).slice(0, 2);
  const ss = attrs.source_scene?.status === 'ok' ? attrs.source_scene : null;
  const key = `${OPTICS_VERSION}|${usage.map((u) => u.id).join(',')}|${ss?.key || ''}`;
  if (attrs.optics && attrs.optics.key === key) return attrs.optics;
  const a = analysisSvc.latest(productId)?.analysis || null;
  const info = attrs.product_info || null;
  const c = attrs.creative || {};
  const text = [p.title, a?.product_name, a?.product_identity, ...(a?.verified_features || []), ...(info?.features || []), c.operation?.output, c.operation?.direction, c.look?.name, c.look?.parts].filter(Boolean).join(' ');
  let out = { emits: false };
  // 빛·투사·분사와 관계없는 상품은 호출하지 않음 (비용 0)
  if (OPTICS_HINT_RE.test(text) && creds.resolve(ownerId, 'gemini', { required: false })) {
    try {
      const gemini = require('../providers/gemini');
      const refImgs = analysisSvc.referenceImages(productId, ownerId).slice(0, 2);
      const srcFrames = require('./sourcescene').storedFrames(productId, 3);
      const r = await gemini.generateJSON({ ownerId, temperature: 0,
        system: '당신은 제품 사진의 물리(빛·투사·분사 방향) 감수자입니다. 사진에서 직접 보이는 것과 상품 설명만 근거로 씁니다.',
        parts: [
          ...refImgs.flatMap((r, i) => [{ text: `[상품 사진 ${i + 1}]` }, gemini.imagePart(assets.readFile(r), r.mime)]),
          ...usage.flatMap((r, i) => [{ text: `[실제 사용 사진 ${i + 1} · 가장 믿을 만한 근거]` }, gemini.imagePart(assets.readFile(r), r.mime)]),
          ...srcFrames.flatMap((f, i) => [{ text: `[원본 영상 장면 ${i + 1} · 실제 사용 모습]` }, gemini.imagePart(f.buffer, f.mime)]),
          { text: [
            `상품: ${p.title}`, `생김새: ${a?.product_identity || ''}`, `상품 설명: ${info?.summary || ''} ${(info?.features || []).join(' / ')}`,
            ...(c.operation?.output ? [`작동 방식(분석): ${[c.operation.output, c.operation.direction].filter(Boolean).join(' / ')}`] : []),
            '',
            '이 상품이 투사(시간·그림·별빛)·빛줄기·빛 무늬·분사·미스트·바람처럼 상품 밖의 다른 면이나 공간에 닿는 것을 내보내는지 판단하세요. 상품 자체 화면이 켜지는 것만 있으면 emits=false, kind=none.',
            '이미지 생성 모델은 이런 상품을 그릴 때 나오는 부위가 어느 쪽을 보는지와 상관없이 아무 벽에 투사·빛을 그려요(예: 렌즈가 앞·위를 보는 프로젝션 시계인데 시간이 시계 뒤쪽 벽에 맺힘). 그걸 막기 위한 정보예요. 모든 값은 짧고 구체적인 영어(summary_ko 만 한국어).',
            'emitter: 나오는 부위를 사진에서 보이는 기준점으로(예: the round lens on top of the black projector arm at the right end).',
            'aim: [상품 사진 1] 기준으로 그 부위가 향하는 방향을, 상품의 앞면(주 화면·정면이 보이는 쪽)에 대해 상대적으로(예: up and slightly toward the front, the same side as the main display; it does not face backward). 사진에서 렌즈·노즐 면이 보이는 방향을 근거로.',
            'adjustable: 상품 설명이나 사진으로 확인된 경우에만 방향 조절 범위(예: the projector arm rotates 180 degrees, so it can be turned to face the wall behind the clock). 확인 안 되면 빈 문자열.',
            'lands_on: 평소 쓰는 자리에서 그 방향대로 나가면 실제로 맺히는·닿는 면(예: the ceiling above the bed, or a wall that the front of the clock faces; never the wall behind the clock unless the arm is visibly turned toward it).',
            'framing: 상품과 그 결과(투사·빛·분사)를 함께 물리적으로 맞게 담는 휴대폰 구도 하나(예: from the bed pillow looking up at an angle: the clock on the nightstand at the bottom of the frame and the projected time on the ceiling above it).',
            'wrong: 이미지 모델이 흔히 잘못 그리는 모습(예: the projected time on the wall behind the clock while the lens faces forward; a light beam coming from the display face).',
            'summary_ko: 판매자가 확인할 수 있게 한 문장(예: 렌즈가 위·앞쪽을 향해 시간은 천장이나 시계 앞쪽 벽에 맺혀요. 뒤 벽에 비추려면 투사부를 뒤로 돌려야 해요).',
            'evidence: usage_photo / post_photo(원본 영상 장면 포함) / product_photo_only.',
            'output_text: 시간을 투사하는 상품이면 사진에 투사된 시간 그대로(예: PM 12:00). 시간이 아닌 그림·별빛·무늬를 투사하거나 투사가 아니면 빈 문자열.',
            'output_color: 투사된 빛의 색 한 단어 영어(red / orange / blue / green / white / cyan / purple / pink / yellow). 모르면 빈 문자열.',
          ].join('\n') }],
        schema: OPTICS_SCHEMA });
      out = opticsOf(r.json);
      const cost = require('../settings').getSection('budget').gemini_call_krw || 0;
      if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `빛·투사 방향 분석 · 상품 #${productId}` });
    } catch (e) { logError(ownerId, 'creative', e, { product_id: productId, step: 'optics' }); return attrs.optics || null; } // 실패는 저장하지 않음 (다음에 다시)
  }
  const optics = { ...out, key, at: db.now() };
  products.patch(ownerId, productId, { attributes: { optics } });
  return optics;
}

module.exports = { ensureOptics, opticsOf, OPTICS_HINT_RE, DESIGN_VERSION, lookOf, setOperationNote, ensureDesign, toEnglish, improveScene, ensureEffects, EFFECT_FALLBACK, ANGLES, generate, ensure, get, recentAngles, recentFirstLines, recentLastLines, currentSeason };
