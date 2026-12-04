'use strict';
const db = require('../db');
const gemini = require('../providers/gemini');
const settings = require('../settings');
const assets = require('./assets');
const products = require('./products');
const templates = require('./templates');
const { AppError } = require('../errors');

const ANALYSIS_VERSION = 'analysis-v1';
const PROMPT_VERSION = 'prompt-v1';
const RISK = ['low', 'medium', 'high', 'very_high'];

/** Gemini responseSchema (OpenAPI 부분집합) — 작업지시서 제4장 5절 필수 항목 */
const S = { type: 'STRING' };
const SA = { type: 'ARRAY', items: { type: 'STRING' } };
const ANALYSIS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    product_name: S, category: S, product_identity: S,
    verified_features: SA, unverified_features: SA,
    product_color: S, product_material: S, components: SA, usage_environment: S, visual_selling_points: SA,
    generation_risk_level: { type: 'STRING', enum: RISK },
    recommended_templates: SA, allowed_ai_actions: SA, prohibited_ai_actions: SA,
    reference_image_ids: { type: 'ARRAY', items: { type: 'INTEGER' } },
    real_video_required: { type: 'BOOLEAN' },
    recommended_scene_plan: {
      type: 'ARRAY',
      items: { type: 'OBJECT', properties: { purpose: S, template_id: S, action: S, camera: S, duration: { type: 'NUMBER' }, source: { type: 'STRING', enum: ['real_video', 'ai_video', 'image_motion'] } }, required: ['purpose', 'template_id', 'action', 'duration', 'source'] },
    },
    recommended_duration: { type: 'INTEGER' },
    recommended_video_model: S,
    estimated_cost: { type: 'NUMBER' },
    confidence_score: { type: 'NUMBER' },
    product_bbox_hint: S,
  },
  required: ['product_name', 'category', 'product_identity', 'verified_features', 'unverified_features', 'product_color', 'product_material', 'components',
    'usage_environment', 'visual_selling_points', 'generation_risk_level', 'recommended_templates', 'allowed_ai_actions', 'prohibited_ai_actions',
    'reference_image_ids', 'real_video_required', 'recommended_scene_plan', 'recommended_duration', 'recommended_video_model', 'estimated_cost', 'confidence_score'],
};

/** 서버측 JSON Schema 검증 (필수 누락·타입 오류 시 실행하지 않음) */
function validate(schema, value, pathStr = '$') {
  const errs = [];
  const t = schema.type;
  const typeOk = {
    OBJECT: (v) => v && typeof v === 'object' && !Array.isArray(v),
    ARRAY: Array.isArray,
    STRING: (v) => typeof v === 'string',
    NUMBER: (v) => typeof v === 'number' && Number.isFinite(v),
    INTEGER: (v) => Number.isInteger(v),
    BOOLEAN: (v) => typeof v === 'boolean',
  }[t];
  if (typeOk && !typeOk(value)) return [`${pathStr}: ${t} 아님`];
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${pathStr}: 허용값 아님(${value})`);
  if (t === 'OBJECT') {
    for (const k of schema.required || []) if (value[k] === undefined || value[k] === null) errs.push(`${pathStr}.${k}: 누락`);
    for (const [k, s] of Object.entries(schema.properties || {})) if (value[k] !== undefined && value[k] !== null) errs.push(...validate(s, value[k], `${pathStr}.${k}`));
  }
  if (t === 'ARRAY' && schema.items) value.forEach((v, i) => errs.push(...validate(schema.items, v, `${pathStr}[${i}]`)));
  return errs;
}

function referenceImages(productId, ownerId) {
  const rights = [...assets.USABLE_RIGHTS, 'reference_only']; // 참고용 웹 이미지는 생성 기준으로만 (게시 불가)
  return db.all(`SELECT * FROM media_assets WHERE product_id = ? AND owner_id = ? AND kind = 'original_image' AND deleted_at IS NULL AND COALESCE(source_type, '') != 'usage_ref'
                 AND rights_status IN (${rights.map(() => '?').join(',')}) ORDER BY is_cover DESC, (rights_status = 'reference_only') ASC, sort_order LIMIT 6`, productId, ownerId, ...rights);
}

/** 실제 사용 방법 사진 (판매자가 올린 상세페이지 캡처 등): 잡는 법·나오는 곳의 근거. 생성·검수 참고 전용, 게시 안 함 */
function usageRefs(productId, ownerId) {
  return db.all("SELECT * FROM media_assets WHERE product_id = ? AND owner_id = ? AND kind = 'original_image' AND source_type = 'usage_ref' AND deleted_at IS NULL ORDER BY id DESC LIMIT 3", productId, ownerId);
}

async function analyze(ownerId, productId) {
  const p = products.getOwned(productId, ownerId);
  const refs = referenceImages(productId, ownerId);
  if (!refs.length) throw new AppError('ASSETS_INSUFFICIENT');
  const attrs = db.J(p.attributes, {});
  const cand = p.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const post = p.source_post_id ? db.one('SELECT text FROM threads_posts WHERE id = ?', p.source_post_id) : null;
  const realVideos = db.one("SELECT COUNT(*) AS n FROM media_assets WHERE product_id = ? AND kind = 'original_video' AND deleted_at IS NULL", productId).n;
  const tpl = templates.list(true).map((t) => `${t.id}(${t.name}, 위험도 ${t.risk_level}${t.prefers_real_video ? ', 실제영상 우선' : ''})`).join(', ');
  const parts = [{
    text: [
      '아래 상품을 분석해 AI 실사형(UGC) 상품 콘텐츠 제작 계획을 JSON으로 작성하세요.',
      '규칙: 이미지·텍스트로 확인 가능한 사실만 verified_features에 넣고, 확인 불가한 성능·효능은 unverified_features에 넣으세요.',
      '복잡한 기계 동작·전기 작동·절삭·재봉·조립·정확한 설치 과정은 real_video_required=true 로 표시하고 AI 생성 허용 동작에서 제외하세요.',
      '각 장면은 하나의 단순 동작만 포함합니다. 포장 이미지가 없으면 언박싱형을 추천하지 마세요.',
      `사용 가능한 촬영 템플릿 ID: ${tpl}`,
      `기준 이미지 ID 목록(순서대로 첨부): ${refs.map((r) => r.id).join(', ')}`,
      `확보된 실제 상품 영상 수: ${realVideos}`,
      `상품명: ${p.title}`,
      `쿠팡 매칭 상품명: ${cand?.name || '(미매칭)'}`,
      `식별 속성: ${JSON.stringify({ brand: attrs.brand, model: attrs.model, spec: attrs.spec, color: attrs.color })}`,
      `원본 게시물 본문: ${(post?.text || '').slice(0, 1500)}`,
      ...(attrs.product_info ? [`수집된 상품 정보(${attrs.product_info.method === 'web_search' ? '웹 검색, 출처 있음' : '상세페이지 내용'}) — 출처가 있는 항목은 verified_features 로 사용 가능:`,
        `특징: ${(attrs.product_info.features || []).join(' / ')}`, `장점: ${(attrs.product_info.benefits || []).join(' / ')}`,
        `사양: ${(attrs.product_info.specs || []).map((s) => `${s.name} ${s.value}`).join(' / ')}`] : []),
      'recommended_duration 은 5~10 사이 정수, estimated_cost 는 참고용(원)입니다.',
    ].join('\n'),
  }];
  for (const r of refs) parts.push(gemini.imagePart(assets.readFile(r), r.mime));
  const res = await gemini.generateJSON({ ownerId, parts, schema: ANALYSIS_SCHEMA, system: '당신은 이커머스 상품 분석가이자 UGC 촬영 감독입니다. 허위·과장 없이 확인된 정보만 사용합니다.' });
  const json = res.json;
  const errors = validate(ANALYSIS_SCHEMA, json);
  const costKrw = settings.getSection('budget').gemini_call_krw;
  if (errors.length) {
    db.run('INSERT INTO error_logs (owner_id, area, code, message, detail) VALUES (?,?,?,?,?)', ownerId, 'analysis', 'GEMINI_SCHEMA_INVALID', '분석 스키마 오류', db.S(errors.slice(0, 20)));
    throw new AppError('GEMINI_SCHEMA_INVALID', { detail: errors.slice(0, 5).join('; ') });
  }
  // 제공하지 않은 이미지 ID는 제거, 존재하지 않는 템플릿 제거
  const refIds = new Set(refs.map((r) => r.id));
  json.reference_image_ids = json.reference_image_ids.filter((id) => refIds.has(id));
  if (!json.reference_image_ids.length) json.reference_image_ids = [refs[0].id];
  const tplIds = new Set(templates.list(true).map((t) => t.id));
  json.recommended_templates = json.recommended_templates.filter((t) => tplIds.has(t));
  json.recommended_duration = Math.min(10, Math.max(5, Math.round(json.recommended_duration)));
  const r = db.run(`INSERT INTO product_analysis (product_id, analysis_model, analysis_version, verified_features, unverified_features, generation_risk_level,
      recommended_templates, allowed_actions, prohibited_actions, analysis_json, cost_krw) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  productId, res.model, ANALYSIS_VERSION, db.S(json.verified_features), db.S(json.unverified_features), json.generation_risk_level,
  db.S(json.recommended_templates), db.S(json.allowed_ai_actions), db.S(json.prohibited_ai_actions), db.S(json), costKrw);
  return latest(productId);
}

function latest(productId) {
  const a = db.one('SELECT * FROM product_analysis WHERE product_id = ? ORDER BY id DESC LIMIT 1', productId);
  return a ? { ...a, analysis: db.J(a.analysis_json, {}) } : null;
}

// ---------------- 프롬프트 ----------------
// 앞부분(무엇을 만들지·보존할 것)과 뒷부분(촬영 느낌)으로 나눔: 지시문 앞쪽만 읽는 모델(예: 512토큰)도 상품 신분증·배치·색 규칙은 읽게
const IMAGE_HEAD = `Create a photorealistic UGC-style product photograph using the exact product shown in the reference images.
Preserve the original product identity, geometry, color, materials, proportions, branding, buttons, ports, accessories, and all visible structural components.`;
const IMAGE_STYLE = `Place the product in a natural residential environment appropriate for its verified use.
It must look like an ordinary person took it with a smartphone at home (angle, framing, light and look as in the VARIATION section below, if present): real lived-in surroundings with a few everyday objects (not a studio, not a showroom), authentic textures, believable shadows and reflections, slight natural imperfection in framing, no glossy CGI look, no over-smooth surfaces, no perfect symmetry.
Show no hands or people unless holding the product is essential. Larger items appear where they are really used, at full real size (a countertop appliance on the counter, a window or wall product on the window or wall, furniture on the floor).
If a hand is essential, show only one natural hand with accurate anatomy, realistic scale, and physically accurate contact with the product.
Do not redesign the product, invent functions, add unverified accessories, change the product color, or generate false packaging.
No promotional graphics, artificial advertising effects, unnecessary text, or exaggerated visual styling.
Camera realism: shot on a smartphone main camera (about 26mm equivalent) from a natural distance, with correct perspective and depth; the product must have its true real-world size relative to hands, people and furniture, and be used or placed the way it is physically used in real life.
The result should resemble a genuine everyday product photograph while preserving the exact identity of the reference product.`;
const IMAGE_BASE = `${IMAGE_HEAD}\n${IMAGE_STYLE}`;

const VIDEO_BASE = `Create a short, photorealistic UGC-style product showcase or product demonstration video based on the supplied reference image.
PRODUCT IDENTITY: Preserve the exact product shown in the reference image. Maintain its original geometry, color, dimensions, materials, branding, logos, buttons, ports, components, and functional structure throughout the entire video.
CAMERA: Natural smartphone photography. Close-up framing. Mostly static camera or minimal smooth camera movement. Keep the product clearly visible and centered in the safe framing area.
ENVIRONMENT: Use an ordinary residential environment with natural indoor lighting, realistic shadows, authentic textures, and a clean but believable background.
HUMAN INTERACTION: Show a hand ONLY if the SINGLE ACTION explicitly mentions a hand or holding. Otherwise show no people, no hands and no arms at all. Never show more than one hand. If a hand is shown, it must have accurate anatomy, a realistic grip, correct contact points and appropriate product scale.
ACTION: Perform only one simple product-related action that is supported by the reference image and verified product information.
Do not invent product functions, mechanisms, packaging, accessories, installation methods, or operating results.
TEMPORAL CONSISTENCY: Keep the product geometry, background, lighting, materials, and visible structural components consistent throughout the clip.
STYLE: Authentic everyday product footage rather than cinematic advertising. Natural motion, realistic appearance, no artificial visual effects.
COMPOSITION: Keep essential product details and hands within the safe area for a final 3:4 portrait social media video.
OUTPUT: No added subtitles, promotional text, voiceover, background music, watermarks, or decorative graphics.`;

const NEGATIVE = 'Product deformation, morphing, incorrect product geometry, changing logos, altered colors, additional components, missing buttons, incorrect ports, changing product size, extra fingers, unnatural hands, duplicated hands, more than one hand, hands appearing suddenly, people or hands when not requested, floating objects, impossible physical movement, incorrect contact, invented product functionality, fake demonstrations, false packaging, unstable backgrounds, sudden lighting changes, exaggerated camera movement, excessive cinematic effects, CGI appearance, excessive retouching, promotional text.';

const PRESERVATION_MARKERS = ['Preserve', 'geometry', 'color', 'branding', 'Do not'];

const USAGE_SHOT = 'IMAGE ROLE: real-use review photo. Keep the exact silhouette, parts, straps, openings and structure of the product from the reference, seen from a similar viewpoint; do not reshape or rearrange any part. Show the product being used or placed exactly as in normal daily use, like a quick photo the owner took for an honest review: ordinary real home background, casual framing, no styling, no props for decoration. If using it naturally involves a hand, show only one natural hand; otherwise no hands. No text, no faces.';

/** 사용 장면(②③④): 사용 영상의 한 장면을 캡처한 듯한 사진 — 역동적이되 AI 티가 나지 않게 */
const VIDEO_STILL = 'PHOTO STYLE: a still frame grabbed from a vertical smartphone video that a real user filmed while demonstrating the product (like a TikTok or Reels demo). First-person or over-the-hand view; the hand enters naturally from the edge of the frame and is caught mid-action using the product. Show the verified effect happening right now where it applies (water being wiped away, dust or debris blowing off, a flame lighting, steam, a press sinking in) with natural motion blur only on the moving parts. Video-frame look: slightly soft focus, mild compression, auto exposure, a little noise in shadows, imperfect slightly tilted framing, ordinary uncleaned real background (garage, sink, desk, car, floor). Never studio light, never a posed advertisement.';
const ANTI_AI = 'MUST NOT LOOK AI-GENERATED: realistic skin with pores, small wrinkles, natural nails and uneven tone on hands; exactly five fingers with correct joints; physically correct reflections and shadows; every light, glow and projection comes from a visible source in a physically possible direction; real-world clutter and wear; no glossy plastic surfaces, no waxy skin, no perfect symmetry, no oversaturated or HDR colors, no dreamy bokeh, no floating objects, no warped background lines, no gibberish text.';

/** 이미지 속 글자 금지 (모델이 "After (Puffed!)" 같은 설명 글자·라벨을 지어내는 문제) */
const NO_TEXT = 'NO ADDED TEXT ANYWHERE: no captions, titles, labels, arrows, numbers, words like "Before" or "After", stickers, speech bubbles, price tags, phone-screen UI or watermarks drawn into the image; never split the image into panels. Text, digits and lit displays that are part of the product itself in the reference (printed labels, its own screen or projected digits) stay exactly as they are; other paper, cards and screens in the scene stay blank or show only drawings.';

/**
 * 숫자·글자 화면이 있는 상품(시계·온도계·체중계·프로젝터 등): 화면 내용 고정.
 * 영상·편집 모델은 화면 숫자를 다시 그리다 틀리게 그린다(12:00 → 12:13, 획이 빠진 숫자, 투사만 다른 숫자).
 */
function displayLock(display, kind = 'video') {
  const d = display && !/[가-힣]/.test(display) ? String(display).trim() : '';
  if (!d) return '';
  return kind === 'video'
    ? `DISPLAY LOCK (the product's own built-in display, part of the product): ${d}. These exact digits and letters stay identical, fully lit, sharp and in the same place in every frame from the first to the last; the time never advances; no digit changes, flickers, blurs, morphs or loses segments, and no display or projection turns on, off or moves.`
    : `PRODUCT DISPLAY (part of the product, not added text): ${d}. Keep these exact digits and letters, lit, sharp and in the same place as in the reference image; do not turn the display or projection off, dim it, blank it or change any digit.`;
}

const EFFECT_SHOT = 'IMAGE ROLE: real-life benefit photo (shows what the product brings to daily life, like a genuine user\'s photo). For this image a real adult person MAY appear, overriding the no-people rule above: natural healthy body with realistic anatomy, at most two hands, the face out of frame, turned away or cropped below the chin (no identifiable face, no celebrity). The product must stay exactly as in the reference (shape, color, parts) and be clearly visible in the scene. No before/after comparison, no exaggerated or medical results, no text, no logos added.';

/** role: 'hook' = 첫 장(후킹 콘셉트 장면) / 'usage' = 둘째 장(상품 실사용 느낌 사진) / 'effect' = 3·4장(효과 컨셉, effectIndex 0·1) */
const PERSON_EN = { gender: { female: 'woman', male: 'man' }, age: { '20s': 'in their 20s', '30s': 'in their 30s', '40s': 'in their 40s', '50s': 'in their 50s or older' } };
/**
 * extras: { recipe(장면 설명서 조합 { b: 시연, c: 배경 } — scenebook.resolve), optics(투사·빛·분사 물리: creative.ensureOptics), source(원문 장면 분석), prevFrameIndex(③→④ 연속 장면 기준 이미지 번호), physical, operation: {orientation, grip, hand_pose, actuation, output, output_point, direction, wrong, user_note}, sceneOverride, instruction, person: {gender, age}, request, fixNotes, attempt(몇 번째 시도), look(영어 상품 신분증: name·form·colors·material·parts·setting·not·forbidden) }
 *  physical  = 실제 크기·비율·사용 방법 (원근·크기 왜곡 방지)
 *  sceneOverride = 다시 만들기에서 개선한 장면, instruction = 다시 만들 때 사용자가 쓴 의도(영문), request = 제작 옵션의 이미지 요청사항(영문)
 */
/**
 * 설치·부착·착용하는 상품이거나 탁자에 올릴 수 없을 만큼 큰 상품(커튼·블라인드·매트·가구 등)인지.
 * 이런 상품에 "탁자 위 바닥면·위에서 내려다보기·손에 든 상품" 연출을 섞으면 모델이 상품을 작은 물건으로 바꿔 그린다(예: 커튼 → 가방).
 */
const INSTALLED_RE = /\b(window|windows|wall|walls|door|doors|ceiling|mounted|wall-mounted|hang|hangs|hung|hanging|install|installed|worn|wear|wears|wearing|bed frame|floor-standing|stands on the floor|covers? (?:an? |the )?(?:entire |whole )?(?:window|wall|door|bed|floor|sofa|seat))\b/i;
function sizeCm(text) {
  let max = 0;
  for (const m of String(text || '').matchAll(/(\d+(?:\.\d+)?)\s*(mm|cm|m)\b/gi)) {
    const v = Number(m[1]) * ({ mm: 0.1, cm: 1, m: 100 }[m[2].toLowerCase()]);
    if (v > max) max = v;
  }
  return max;
}
function isPlaced(physical, operation) {
  const ph = physical || {};
  const op = operation || {};
  if (sizeCm(ph.size) >= 60) return true;
  return [ph.scale, ph.handling, op.orientation, op.direction].some((t) => t && INSTALLED_RE.test(t));
}

/** 검수 불합격 이유(한국어) → 이미지 모델에 줄 영어 고칠 점 (한국어 문장을 그대로 넣으면 모델이 읽지 못하거나 글자로 그림) */
const IMG_FIX_EN = [
  [/색상|색이|색깔|색감|황금|갈색|누런|노란|어두운 톤/, 'the product colors were wrong: keep exactly the colors, sheen and pattern of reference image 1 under neutral white light'],
  [/형태|변형|구조|모양|다른 물건|다른 상품|접힌|접어|가방|뭉개/, 'the product shape was changed: keep exactly the shape and parts of the reference product, at full size in its real place of use'],
  [/크기|비율|스케일|너무 작|너무 크/, 'the product size was wrong: true real-world size relative to the room, furniture and people'],
  [/AI 생성 티|부자연|인공|CGI|합성|광고 같/, 'it looked AI-generated: make it an ordinary real smartphone photo'],
  [/손가락|손이|손 모양|인체|해부|팔이/, 'the hands were wrong: natural hands with five fingers, or no hands at all'],
  [/글자|문구|텍스트|로고|워터마크|자막/, 'there was added text: no added text, labels or logos'],
  [/사용법|사용 방법|잘못된 사용|쓰는 법|작동 방식|설치|부착|잡는/, 'the way it is used or installed was wrong: show it exactly the way the reference images show it'],
  [/투사|프로젝션|빛 방향|빛줄기|비추는 방향|맺힌|맺혀|그림자 방향|반사 방향|물리적/, 'the projection, light, shadow or reflection was in a physically impossible place: it must land only where the emitting part actually points, in a straight line'],
  [/허위|과장|없는 기능|존재하지 않는/, 'an invented function or result was shown: show only what the reference proves'],
  [/어둡|흐릿|초점|선명|잘 안 보/, 'the product was too dark or unclear: bright, sharp, clearly visible product'],
];
/** specific: 검수 모델이 이미지를 보고 쓴 영어 고칠 점(있으면 맨 앞) */
function fixNotesEn(reasons, specific = '') {
  const list = (reasons || []).map(String);
  const sp = specific && !/[가-힣]/.test(specific) ? [String(specific).trim()] : [];
  const out = [...sp, ...new Set(list.flatMap((r) => IMG_FIX_EN.filter(([re]) => re.test(r)).map(([, t]) => t)))];
  return (out.length ? out : ['stay much closer to the reference images: same product, real size, real use']).join('; ').slice(0, 700);
}

/**
 * 영어 상품 신분증 (creative.ensureDesign 의 look). 지시문 앞쪽에 두어 모든 연출보다 우선하게 한다.
 * 없으면 예전처럼 분석 결과(한국어)로.
 */
function identityLines(a, look) {
  if (!look) return [`PRODUCT: ${a.product_name || ''} — ${a.product_identity || ''}`];
  return ['PRODUCT IDENTITY (copied from reference image 1, the option being sold; this has priority over every scene, style and variation line below):',
    ...[['what it is', look.name], ['shape and form', look.form], ['colors by part', look.colors], ['material and surface', look.material], ['visible parts', look.parts], ['it is NOT', String(look.not || '').replace(/^(it is\s+)?not\s+/i, '')]]
      .filter(([, v]) => v).map(([k, v]) => `- ${k}: ${v}`)];
}

/**
 * 투사·빛·분사 물리 (creative.ensureOptics): 나오는 부위가 향하는 쪽에만 맺히게.
 * 예) 렌즈가 앞·위를 보는 프로젝션 시계 → 시간은 천장이나 시계 앞쪽 벽에. 시계 뒤 벽에 맺히면 불가능한 사진.
 */
const OUTPUT_WORD = { projection: 'projected image', beam: 'light beam', light_pattern: 'light pattern', spray_mist: 'spray or mist', airflow: 'airflow' };
function opticsLine(o) {
  if (!o || !o.emits || !o.emitter || !o.aim || !o.lands_on) return '';
  // 시간 투사(프로젝션 시계): 이미지 모델이 그리면 렌즈 방향과 다른 벽에 그려짐 → 투사는 끈 채로 그리고 나중에 렌즈 위치에 맞춰 합성
  if (o.composite) {
    return [`PROJECTION SWITCHED OFF (overrides the scene concept, key moment and variation lines): in this photo the projection is turned off.`,
      'Draw no projected digits, text, numbers or image on any wall, ceiling or object, no light beam or ray in the air, and no glow at the projector lens; only the product\'s own display is lit.',
      'The whole product, including its projector part, looks exactly as in reference image 1: the projector part keeps the same shape, size, color and position, and its lens stays a small detail on it; it is never drawn as a cylinder, tube, camera lens or flashlight, and never enlarged, lengthened or pointed at the camera.',
      'The product stands on its usual surface close to a wall; the wall directly above and behind the product, including the area right above the projector part, is plain, flat and completely empty (no headboard, picture, shelf, lamp, window or curtain there) and fills the upper part of the frame.',
      'The room is dim, at night, lit softly by the product\'s own display and a little ambient light.'].join(' ');
  }
  const w = OUTPUT_WORD[o.kind] || 'output';
  return [`OUTPUT PHYSICS (must be physically correct; overrides the scene concept and variation lines): the ${w} comes only from ${o.emitter}, which points ${o.aim}.`,
    `It appears only on the surface that this part actually faces: ${o.lands_on}.`,
    ...(o.adjustable ? [`Adjustable: ${o.adjustable}; if the scene puts the ${w} on another surface, that part must be visibly turned to face it.`] : []),
    `The visible direction of ${o.emitter} and the place where the ${w} lands must line up in a straight line; it never appears on a surface behind or beside that part.`,
    ...(o.kind === 'projection' ? ['A real projection is softer and dimmer than the product\'s own display, slightly blurred at the edges, stretched by the angle of the surface, and faint in a bright room.'] : []),
    ...(o.framing ? [`Framing that shows both correctly: ${o.framing}.`] : []),
    ...(o.wrong ? [`Never: ${o.wrong}.`] : []),
    `If the surface it lands on is outside the frame, leave the ${w} out of the frame rather than drawing it anywhere else.`].join(' ');
}

/** 검수 즉시 탈락 조건을 이미지 모델이 알아듣는 영어 점검표로 (검수와 같은 기준) */
const FINAL_CHECK = 'FINAL CHECK (the image is rejected if any of these is true): the product shape, parts or proportions differ from reference image 1, or it looks like a different or generic product; its colors, pattern or sheen differ from reference image 1; its size is unrealistic next to the room, furniture or hands; it is installed, held or operated differently from the reference images; a projection, light, glow, spray, shadow or reflection is in a physically impossible place or direction; a function or result is shown that the references do not prove; a hand has wrong anatomy or extra hands appear; it looks AI-generated, CGI or like an advertisement; any added text, label or watermark appears; the product is small, hidden, cropped or out of focus.';

/** 불합격 뒤 다시 만들 때(연출 없이): 상품이 잘 보이는 정직한 사진 */
const PLAIN_SHOT = 'IMAGE ROLE: an honest real-use photo of this exact product in its real place of use: the whole product clearly visible and large in the frame, sharp, evenly lit by neutral daylight, an ordinary real home around it. No people unless the product is worn or must be held; no added props on or in front of the product.';

/** 투사를 코드로 그리는 상품이면 지난 검수의 투사·빛 방향 지적은 빼고 전달 (이미지 모델은 투사를 그리지 않으므로 충돌) */
function fixNotesFor(ex) {
  if (!ex.fixNotes || !ex.optics?.composite) return ex.fixNotes || '';
  return String(ex.fixNotes).split(/;\s*|(?<=\.)\s+/).map((t) => t.trim().replace(/\.$/, '')).filter((t) => t && !/project|beam|\bray|glow|light (?:lands|must|comes)|emitting part/i.test(t)).join('; ');
}

function buildImagePrompt(analysis, template, creative, role = 'hook', variety = null, effectIndex = 0, extras = {}) {
  const ex = extras || {};
  let eff = role === 'effect' ? (creative?.effect_scenes?.[effectIndex] || require('./creative').EFFECT_FALLBACK[effectIndex % 2]) : null;
  if (ex.sceneOverride && role === 'effect') eff = { ...eff, scene: ex.sceneOverride };
  if (ex.sceneOverride && role === 'hook') creative = { ...(creative || {}), scene: ex.sceneOverride };
  const ph = ex.physical;
  const placed = isPlaced(ph, ex.operation);
  const g = PERSON_EN.gender[ex.person?.gender];
  const ag = PERSON_EN.age[ex.person?.age];
  const a = analysis || {};
  const look = ex.look || null;
  const sizeLine = ph && (ph.size || ph.handling) ? [`REAL SIZE & HANDLING (must be physically correct): ${[ph.size && `size: ${ph.size}`, ph.scale && `scale: ${ph.scale}`, ph.handling && `how it is held/used: ${ph.handling}`, ph.avoid && `never depict it as: ${ph.avoid}`].filter(Boolean).join('; ')}.`] : [];
  const placeLine = placed ? [`PLACEMENT (overrides the scene concept and variation lines if they conflict): the product appears at its full real size in its real place of use, installed, hung or worn exactly as in the reference images${[ph?.scale, ex.operation?.orientation].filter(Boolean).length ? ` (${[ph?.scale, ex.operation?.orientation].filter(Boolean).join('; ')})` : ''}; never shrunk, folded, rolled up, turned into a small handheld object, or set on a table or counter.`] : [];
  // 순서 = 중요도: ① 무엇을 만들지 ② 상품 신분증 ③ 지난 불합격 고칠 점 ④ 크기·배치·색 ⑤ 장면·사용법 ⑥ 촬영 느낌 ⑦ 장소·금지 ⑧ 최종 점검
  const lines = [IMAGE_HEAD, '', ...identityLines(a, look),
    // 불합격 뒤 다시 만들 때: 고칠 점을 상품 신분증 바로 뒤에 (지시문이 길면 뒤쪽은 덜 반영됨)
    ...(fixNotesFor(ex) ? [`THE PREVIOUS ATTEMPT WAS REJECTED FOR: ${fixNotesFor(ex)}. Fix exactly these problems in this image${ex.attempt ? ` (attempt ${ex.attempt} of 3)` : ''}.`] : []),
    ...placeLine, ...sizeLine,
    ...(opticsLine(ex.optics) ? [opticsLine(ex.optics)] : []),
    // 웹에서 모은 참고 이미지에는 다른 색상 옵션이 섞일 수 있음 → 판매 옵션(기준 이미지 1)의 색을 따름
    'PRODUCT COLOR: exactly the colors and pattern of reference image 1 (the option being sold). Other reference images may show other color options of the same product; use them only for shape and details.',
    // 따뜻한 빛·어두운 연출에서 은색·흰색 상품이 금색·갈색으로 바뀌어 "판매 옵션과 다른 색상"으로 탈락하는 것을 막음
    'COLOR ACCURACY: neutral white balance on the product; its colors, sheen and pattern match reference image 1 exactly, with no warm, golden, brown, blue or dark color cast on the product, whatever the room light.',
    ...(role === 'plain' ? [PLAIN_SHOT] : role === 'effect' ? [EFFECT_SHOT, `SCENE (benefit): ${eff.scene}`, ...(creative?.effect_shared ? [`SAME SCENE FOR BOTH SEQUENCE FRAMES: ${creative.effect_shared}`] : []), ...(ex.single ? ['MOMENT: the action in progress with its visible result, the single most convincing moment of the demo video.'] : [`SEQUENCE: this is frame ${effectIndex + 1} of 2 from the same short video (${effectIndex === 0 ? 'frame 1 = the moment just before or as the action starts' : 'frame 2 = the action in progress and its visible result'}).`])] : role === 'usage' ? [USAGE_SHOT]
      : creative?.scene ? ['IMAGE ROLE: scroll-stopping hook image (first image of the post).', `SCENE CONCEPT (hook): ${creative.scene}`, `CONCEPT GUIDE: ${creative.image_guide || ''}`, 'Keep the product exactly as in the reference; create the hook only with the scene, situation, props, light and composition. No text, no logos added, no faces.'] : []),
    ...(ex.prevFrameIndex ? [`REFERENCE IMAGE ${ex.prevFrameIndex} is the previous frame of this same video: keep the exact same place, background, light, camera angle and the same hand/person; show the next moment of the action. Do not copy it unchanged.`] : []),
    ...(role === 'usage' && ex.sceneOverride ? [`SCENE: ${ex.sceneOverride}`] : []),
    // ② 사용 장면: 원문 영상에서 실제로 쓰는 과정 (다시 만들기에서 고친 장면이 우선)
    ...(role === 'usage' && !ex.sceneOverride && ex.source?.process_scene && require('./sourcescene').usable(ex.source) ? [`SCENE (how it is actually used, from the source video): ${ex.source.process_scene}`] : []),
    // 원문 영상의 실제 상황 + 마케팅 핵심 순간 + 그 상황에 필요한 예외(아이 등장·상품 빛이 핵심인 어두운 장면·눈에 보이는 변화)
    ...(role !== 'plain' && ex.source ? require('./sourcescene').promptLines(ex.source, role) : []),
    ...(ex.operation && (ex.operation.grip || ex.operation.output) ? [`HOW THIS PRODUCT IS ACTUALLY USED (any in-use scene must show exactly this, copied from the reference images): ${[
      ex.operation.orientation && `orientation while in use: ${ex.operation.orientation}`, ex.operation.grip && `the hand holds: ${ex.operation.grip}`,
      ex.operation.hand_pose && `hand pose: ${ex.operation.hand_pose}`, ex.operation.output_point && `exact output point (visible landmark): ${ex.operation.output_point}`,
      ex.operation.actuation && `it is operated by: ${ex.operation.actuation}`, ex.operation.output && `the output comes out of: ${ex.operation.output}`,
      ex.operation.direction && `output direction: ${ex.operation.direction}`].filter(Boolean).join('; ')}.`,
      ...(ex.operation.process_steps?.length > 1 && !(ex.source?.process_steps?.length && require('./sourcescene').usable(ex.source)) ? [`FULL PROCESS (in order): ${ex.operation.process_steps.join(' -> ')}${ex.operation.tools?.length ? `; everyday tools that are not part of the product: ${ex.operation.tools.join(', ')}` : ''}`] : []),
      ...(ex.operation.user_note ? [`SELLER'S CORRECTION OF HOW IT WORKS (overrides anything above): ${ex.operation.user_note}`] : []),
      ...(ex.operation.wrong ? [`DO NOT depict the common wrong version: ${ex.operation.wrong}. If you cannot show the operation exactly right, show the product resting in place or the result instead of a wrong operation.`] : [])] : []),
    ...(role !== 'plain' && (g || ag) ? [`PERSON (if a person appears): a Korean ${g || 'adult'}${ag ? ` ${ag}` : ''}, face not shown as described above.`] : []),
    ...(role !== 'plain' && ex.request ? [`ADDITIONAL REQUEST (follow it as long as the product stays exactly the same): ${ex.request}`] : []),
    ...(role !== 'plain' && ex.instruction ? [`SELLER'S REGENERATION REQUEST (highest priority after product preservation): ${ex.instruction}`] : []),
    IMAGE_STYLE,
    ...(['usage', 'effect'].includes(role) ? [VIDEO_STILL] : []),
    ...(role !== 'plain' ? [ANTI_AI, NO_TEXT] : []),
    // 장면 설명서(B 시연·C 배경, 실제 사진에서 글로 뽑은 것): 있으면 무작위 연출(배경·빛·구도) 대신 이것을 따름
    ...(role === 'plain' ? [] : require('./scenebook').promptLines(ex.recipe, { role, composite: !!ex.optics?.composite })),
    ...(role === 'plain' ? [] : require('./variety').promptLines(variety, { placed, recipe: !!ex.recipe })),
    // 상품 신분증(영어)이 있으면 한국어 특징·색 목록은 넣지 않음 (이미지 모델이 읽지 못하고 글자로 그리기도 함)
    ...(look ? [] : [`VERIFIED FEATURES: ${(a.verified_features || []).join('; ')}`, `COLOR/MATERIAL: ${a.product_color || ''} / ${a.product_material || ''}`]),
    // 템플릿 연출(예: "손에 든 상품")은 설치·대형 상품과 충돌 → 넣지 않음
    `SETTING: ${look?.setting || a.usage_environment || ''}. ${template && role === 'hook' && !placed ? template.prompt : ''}`.trim(),
    `FORBIDDEN: ${(look?.forbidden?.length ? look.forbidden : a.prohibited_ai_actions || []).join('; ')}`,
    ex.optics?.composite ? `${FINAL_CHECK} Also rejected: any projected digits, text or image on a wall or ceiling, or any visible light beam.` : FINAL_CHECK];
  const prompt = lines.join('\n');
  assertPreserved(prompt);
  return prompt;
}

function buildVideoPrompt(analysis, template, scene, supportsNegative) {
  const a = analysis || {};
  const lines = [VIDEO_BASE, '',
    `PRODUCT: ${a.product_name || ''} — ${a.product_identity || ''}. Colors: ${a.product_color || ''}. Material: ${a.product_material || ''}.`,
    `TEMPLATE: ${template?.name || ''} — ${template?.video_prompt || ''}`,
    `SCENE PURPOSE: ${scene.purpose || ''}`,
    `SINGLE ACTION (${scene.duration}s): ${scene.action || 'gentle product showcase'}`,
    `CAMERA: ${scene.camera || template?.camera_config?.movement || 'fixed'}`,
    `ENVIRONMENT: ${a.usage_environment || 'ordinary home'}`,
    `VERIFIED FEATURES ONLY: ${(a.verified_features || []).join('; ')}`,
    `PRODUCT-SPECIFIC PROHIBITIONS: ${[...(a.prohibited_ai_actions || []), ...(template?.prohibited_actions || [])].join('; ')}`];
  if (!supportsNegative) lines.push(`AVOID: ${NEGATIVE}`);
  const prompt = lines.join('\n');
  assertPreserved(prompt);
  return { prompt, negative_prompt: supportsNegative ? NEGATIVE : null };
}

/**
 * 이미지 → 5초 영상: 고른 AI 이미지를 첫 프레임으로 그대로 움직인다 (원문 영상의 움직임을 참고, 새 사람·손 추가 금지)
 */
function buildMotionPrompt(analysis, ss, motion, supportsNegative, extra = {}) {
  const pm = ss ? require('./sourcescene').permissions(ss) : {};
  return buildClipPrompt({
    action: motion || (pm.transform || pm.dark ? ss.video_motion : '') || '', change: pm.transform ? ss.transformation : '',
    result: extra.result, end: extra.end, look: extra.look, fix: extra.fix, seconds: extra.seconds || 4, display: extra.display, marks: extra.marks,
    light: pm.dark ? `keep the dim room lit only by the product's own light (${ss.function_shown}); that light changes only the way the real product does` : '',
  }, supportsNegative);
}

/**
 * 시연 영상의 시작 장면: 고른 이미지(끝 장면)를 "변화가 일어나기 직전"으로 고친다.
 * 같은 사진의 몇 초 전 모습이어야 영상이 자연스럽게 이어진다 (구도·빛·배경·손·상품 그대로, 바뀌는 것은 상태뿐).
 */
function buildBeforeFramePrompt(analysis, ss, startEn, display = '') {
  const a = analysis || {};
  const usable = ss && require('./sourcescene').usable(ss);
  const start = startEn || (usable && ss.before_state) || 'the same moment a few seconds earlier, just before the product is used and before any visible change';
  const lines = [
    'Edit reference image 1: show the SAME photo a few seconds EARLIER, as the first frame of a short demo video that ends exactly on reference image 1.',
    'KEEP IDENTICAL: camera position, angle, framing, lens, background, furniture, lighting, color grading, the hands and sleeves, and the position of every object. Only the state described below changes.',
    `START STATE (the only change): ${start}`,
    // 화면이 있는 상품은 "화면이 켜지는 변화"를 만들지 않음 (영상이 숫자를 새로 그리다 틀림)
    ...(usable && ss.has_transformation && ss.transformation && !displayLock(display) ? [`The change that will happen later in the video (it has NOT happened yet in this frame): ${ss.transformation}`] : []),
    ...(displayLock(display, 'image') ? [displayLock(display, 'image')] : []),
    ...(usable && ss.process_steps?.length ? [`HOW IT IS REALLY USED (full process, in order): ${ss.process_steps.join(' -> ')}`] : []),
    ...(usable && ss.required_props?.length ? [`TOOLS THAT MAY APPEAR (ordinary, plain, unbranded, realistic size): ${ss.required_props.join('; ')}`] : []),
    `PRODUCT IDENTITY: Preserve the exact product (${a.product_name || 'the product'}) as in the reference: same geometry, color, materials, branding and parts. Do not change its color or shape.`,
    'Do not invent product functions, accessories or results. Natural hand anatomy (five fingers), no new people, faces hidden.',
    NO_TEXT,
  ];
  const prompt = lines.join('\n');
  assertPreserved(prompt);
  return prompt;
}

/**
 * 쇼츠형 영상의 금지 목록: 부정 지시를 따로 받는 모델에만 보낸다.
 * 부정 지시를 못 받는 모델(시드댄스 등)에 "글자·로고 금지"를 본문으로 쓰면 오히려 그 단어가 그림을 부른다.
 */
/** 닿지 않았는데 생기는 변화 (그림이 저절로 그려짐 등) — 부정 지시를 받는 모델에만 */
const CLIP_NEGATIVE_CAUSE = 'marks appearing by themselves, lines drawing themselves, dots appearing where nothing touches, drawing growing faster than the hand moves, the existing drawing changing on its own, objects changing without being touched';
const CLIP_NEGATIVE = `text, letters, words, captions, subtitles, logo, watermark, user interface, app screen, phone screen overlay, icons, stickers, graphics, infographic, chart, gauge, thermometer, numbers, arrows, split screen, picture-in-picture, frame borders, new people appearing, extra hands, extra fingers, deformed hands, the product changing shape, color or pattern, morphing, flicker, cartoon, CGI look, ${CLIP_NEGATIVE_CAUSE}`;
/** 화면이 있는 상품: "글자·숫자" 금지어는 상품 화면까지 지우므로 빼고, 화면 숫자 변형을 금지 */
const CLIP_NEGATIVE_DISPLAY = `captions, subtitles, added text overlays, logo, watermark, user interface, app screen, phone screen overlay, icons, stickers, graphics, infographic, chart, arrows, split screen, picture-in-picture, frame borders, changing digits, numbers changing over time, garbled or missing display segments, display turning on or off, flickering display, moving projection, new people appearing, extra hands, extra fingers, deformed hands, the product changing shape, color or pattern, morphing, flicker, cartoon, CGI look, ${CLIP_NEGATIVE_CAUSE}`;

/**
 * 원인과 결과: 영상 모델은 손·도구와 그 결과(그림·흔적·변화)를 따로 그려서, 결과를 채우려고
 * 그림이 손보다 빨리 그려지거나 펜이 닿지 않은 곳에 점·선이 저절로 생긴다(아이 이젤 영상).
 * 모든 영상: 변화는 닿거나 향하는 곳에서, 그 순간에만. 흔적이 남는 동작: 도구 끝 아래에서만, 손 속도로, 정해진 양만.
 * 부정 지시를 못 받는 모델에도 들어가므로 "저절로 생기는 점" 같은 말 대신 지켜야 할 모습으로 쓴다.
 */
const CAUSE_LINE = 'CAUSE AND EFFECT: every visible change has its cause in the same moment: it starts exactly where a hand, a tool or the product touches or points, at the same speed as the movement, and nothing appears, moves or changes by itself.';
function contactLock(marks) {
  const ok = (v) => (v && !/[가-힣]/.test(v) ? String(v).trim() : '');
  if (!marks || !ok(marks.tool_en)) return [];
  const tool = ok(marks.tool_en);
  const surface = ok(marks.surface_en) || 'the surface';
  return [
    `MARKS: only ${tool} changes ${surface}. A new line grows continuously out of ${tool} exactly where it touches ${surface}, following its path as slowly as a real hand moves; the line is never longer than the path the tip has travelled.`,
    `AMOUNT: in the whole clip the only new marks are ${ok(marks.marks_en) || 'one short simple line'}. Every other part of ${surface} keeps exactly the marks of the first frame, unchanged, in the same place.`,
    `While ${tool} is lifted or away, ${surface} stays exactly the same. The hand keeps holding the same tool on ${surface} and the person stays in place for the whole clip.`,
  ];
}

/**
 * 쇼츠형 "동작 한 개" 영상 지시문: 짧고 구체적인 영어만 (기능 목록·한국어 없음).
 * 동작이 끝난 뒤 남는 시간은 정지 상태로 채우게 해서, 모델이 빈 시간을 그래픽으로 채우지 않게 한다.
 * c: { action, result, end, look, seconds, firstLast, people, fix, change, changeLook, marks }
 */
function buildClipPrompt(c, supportsNegative) {
  const ok = (v) => (v && !/[가-힣]/.test(v) ? String(v).trim() : '');
  const lines = [
    `Raw vertical smartphone video, one continuous ${c.seconds || 4}-second shot ${c.firstLast ? 'that starts exactly on the first frame and ends exactly on the last frame' : 'that starts exactly on the given photo'}.`,
    `ACTION: ${ok(c.action) || 'the hand already in the photo uses the product once, slowly and naturally, exactly the way it is really used'}`,
    ...(displayLock(c.display) ? [displayLock(c.display)] : []),
    // 화면이 있는 상품은 "화면이 켜지거나 숫자가 나타나는 변화"를 지시하지 않음
    ...(ok(c.change) && !displayLock(c.display) ? [`REAL CHANGE (the product's verified function, seen in a real video): it happens gradually and physically plausibly, spreading from exactly where the action is working: ${ok(c.change)}`] : []),
    ...(ok(c.changeLook) && !displayLock(c.display) ? [`THE CHANGED PARTS LOOK LIKE: ${ok(c.changeLook)}`] : []),
    ...(ok(c.result) ? [`VISIBLE RESULT: ${ok(c.result)}`] : []),
    ...contactLock(c.marks),
    CAUSE_LINE,
    `ENDING: ${ok(c.end) || 'after the action the hands rest and everything stays still until the clip ends'}. Nothing else happens until the end.`,
    `PRODUCT IDENTITY: Preserve the exact product${ok(c.look) ? ` (${ok(c.look)})` : ''}: same geometry, color, pattern, branding and parts in every frame.`,
    `PEOPLE: ${c.people || 'only the people and hands already in the photo'}; natural anatomy and natural speed; faces not shown.`,
    'CAMERA: handheld phone held steady, no cuts, no zoom.',
    ...(ok(c.light) ? [`LIGHT: ${ok(c.light)}.`] : []),
    'LOOK: plain unedited camera footage of a real room; every frame shows only the real scene.',
    ...(ok(c.fix) ? [`LAST TRY WAS REJECTED: ${ok(c.fix)}`] : []),
    'Do not invent product functions or results.',
  ];
  const prompt = lines.join('\n');
  assertPreserved(prompt);
  return { prompt, negative_prompt: supportsNegative ? (displayLock(c.display) ? CLIP_NEGATIVE_DISPLAY : CLIP_NEGATIVE) : null };
}

/**
 * 처음→끝 장면 지정 시연 영상: 시작 장면(변화 전)에서 끝 장면(고른 이미지)까지 상품의 실제 작동·변화를 한 번에 이어서 보여준다.
 * extra: { result, end, look, fix } (쇼츠 동작 계획에서)
 */
function buildDemoMotionPrompt(analysis, ss, motionEn, seconds, supportsNegative, extra = {}) {
  const usable = ss && require('./sourcescene').usable(ss);
  const change = usable && ss.has_transformation ? ss.transformation : '';
  return buildClipPrompt({
    action: motionEn || (usable && ss.video_motion) || '', change, changeLook: change ? ss.result_look : '',
    result: extra.result, end: extra.end || 'the clip ends exactly on the last frame and holds it still', look: extra.look, fix: extra.fix, display: extra.display, marks: extra.marks,
    seconds: seconds || 4, firstLast: true, people: 'only the hands already in the frames',
  }, supportsNegative);
}

/** 쇼츠형 첫 장면: 고른 이미지의 상품·방을 그대로 두고, 사람이 상품을 막 쓰려는 순간으로 새로 구성 */
function buildStartScenePrompt(analysis, startEn, look, display = '') {
  const a = analysis || {};
  const lines = [
    `Edit reference image 1 into the FIRST FRAME of a short real-life smartphone video: ${startEn || 'a person is just about to use the product, seen from behind, in the same room'}`,
    `Use the exact same product as in reference image 1${look && !/[가-힣]/.test(look) ? ` (${look})` : ''}, at its true real-world size, in the same kind of room and light.`,
    `PRODUCT IDENTITY: Preserve the exact product (${/[가-힣]/.test(a.product_name || '') ? 'the product in reference image 1' : a.product_name || 'the product'}): same geometry, color, materials, branding and parts. Do not change its color or shape.`,
    'PEOPLE: natural adult anatomy, face not shown (seen from behind or out of frame), at most two hands, five fingers each.',
    ...(displayLock(display, 'image') ? [displayLock(display, 'image')] : []),
    'Do not invent product functions, accessories or results.',
    NO_TEXT,
  ];
  const prompt = lines.join('\n');
  assertPreserved(prompt);
  return prompt;
}

/** 프롬프트 생성 이후 상품 보존 조건 누락 여부 확인 */
function assertPreserved(prompt) {
  const missing = PRESERVATION_MARKERS.filter((m) => !prompt.includes(m));
  if (missing.length) throw new AppError('GEMINI_SCHEMA_INVALID', { message: '프롬프트에 상품 보존 조건이 누락되었습니다.', detail: missing.join(',') });
}

module.exports = { contactLock, CAUSE_LINE, CLIP_NEGATIVE_CAUSE, opticsLine, displayLock, CLIP_NEGATIVE_DISPLAY, FINAL_CHECK, isPlaced, fixNotesEn, usageRefs, ANALYSIS_SCHEMA, ANALYSIS_VERSION, PROMPT_VERSION, validate, analyze, latest, referenceImages, buildImagePrompt, buildVideoPrompt, buildMotionPrompt, buildBeforeFramePrompt, buildDemoMotionPrompt, buildClipPrompt, buildStartScenePrompt, CLIP_NEGATIVE, NEGATIVE, RISK };
