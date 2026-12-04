'use strict';
const db = require('../db');
const gemini = require('../providers/gemini');
const settings = require('../settings');
const assets = require('./assets');
const ffmpeg = require('./ffmpeg');

/**
 * Gemini 기반 품질 검수 (작업지시서 제14장)
 * 배점: 동일성 35 / 자연스러움 25 / 형태 안정성 15 / 손 상호작용 10 / 구도·카메라 10 / 선명도 5
 * 손이 없으면 상호작용 배점을 다른 항목에 비례 배분. 즉시 탈락 조건은 점수와 무관하게 FAIL.
 */
const REVIEW_VERSION = 'review-v1';
const WEIGHTS = { identity: 35, realism: 25, consistency: 15, interaction: 10, camera: 10, clarity: 5 };
const CRITICAL = ['다른 상품 등장', '상품 형태 심각한 변형', '버튼·주요 구조 변경', '브랜드·로고 왜곡', '판매 옵션과 다른 색상', '존재하지 않는 기능 표현', '실제와 다른 설치 방법', '허위 작동·시연', '심각한 손가락·인체 왜곡', '동일 상품 확인 불가',
  '잘못된 사용 방법(잡는 위치·작동 부위·나오는 위치나 방향)', '크기·비율 비현실적', 'AI 생성 티가 뚜렷함', '첫 장 핵심 장면 누락', '화면 숫자·글자 변형',
  '빛·투사·분사 방향이 물리적으로 불가능'];

const SCORE = { type: 'INTEGER' };
const REVIEW_SCHEMA = {
  type: 'OBJECT',
  properties: {
    identity: SCORE, realism: SCORE, consistency: SCORE, interaction: SCORE, camera: SCORE, clarity: SCORE,
    hands_present: { type: 'BOOLEAN' },
    critical_failures: { type: 'ARRAY', items: { type: 'STRING', enum: CRITICAL } },
    failure_reasons: { type: 'ARRAY', items: { type: 'STRING' } },
    uncertain_items: { type: 'ARRAY', items: { type: 'STRING' } },
    // 작동 방식: 사용 장면이면 잡는 위치·누르는 부위·나오는 위치와 방향이 실제와 같은지 (사용 장면이 아니면 true)
    operation_correct: { type: 'BOOLEAN' },
    operation_issue: { type: 'STRING' },
    // 첫 장: 상품의 핵심 순간(예: 드라이기 바람에 그림이 부풀어 오름)이 분명히 보이는지 (첫 장이 아니면 true)
    key_moment_visible: { type: 'BOOLEAN' },
    // 물리: 투사·빛·분사가 나오는 부위가 실제로 향하는 면에만 맺히는지, 그림자·반사가 광원과 맞는지 (해당 없으면 true)
    physics_correct: { type: 'BOOLEAN' },
    physics_issue: { type: 'STRING' },
    // 불합격일 때 다음 생성에서 고칠 점 (이미지 모델에 그대로 넣는 영어 한 문장)
    fix_en: { type: 'STRING' },
  },
  required: ['identity', 'realism', 'consistency', 'interaction', 'camera', 'clarity', 'hands_present', 'critical_failures', 'failure_reasons', 'uncertain_items'],
};

function computeScore(s) {
  const w = { ...WEIGHTS };
  if (!s.hands_present) {
    const extra = w.interaction;
    delete w.interaction;
    const rest = Object.values(w).reduce((a, b) => a + b, 0);
    for (const k of Object.keys(w)) w[k] = w[k] + (extra * w[k]) / rest;
  }
  let total = 0;
  for (const [k, wt] of Object.entries(w)) total += (Math.max(0, Math.min(100, Number(s[k]) || 0)) / 100) * wt;
  return Math.round(total);
}

function classify(total, critical, passScore) {
  if (critical) return 'FAIL';
  if (total >= passScore) return 'PASS';
  if (total >= passScore - 15) return 'REVIEW';
  return 'FAIL';
}

function store(assetId, model, s, total, status, technical = {}) {
  db.run(`INSERT INTO quality_reviews (asset_id, review_model, review_version, identity_score, realism_score, consistency_score, interaction_score, camera_score,
            clarity_score, total_score, critical_failure, review_status, failure_reasons, uncertain_items, technical) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  assetId, model, REVIEW_VERSION, s.identity ?? null, s.realism ?? null, s.consistency ?? null, s.hands_present ? s.interaction : null, s.camera ?? null, s.clarity ?? null,
  total, (s.critical_failures || []).length ? 1 : 0, status,
  db.S([...(s.critical_failures || []).map((c) => `[즉시 탈락] ${c}`), ...(s.failure_reasons || [])]), db.S(s.uncertain_items || []), db.S(technical));
  db.run('UPDATE media_assets SET quality_score = ?, validation_status = ? WHERE id = ?', total, status.toLowerCase(), assetId);
  return { asset_id: assetId, total, status, failure_reasons: s.failure_reasons, critical: s.critical_failures, fix_en: technical.fix_en || null };
}

async function gem(ownerId, intro, refs, targets) {
  const parts = [{ text: intro }];
  for (const r of refs) parts.push(gemini.imagePart(assets.readFile(r), r.mime));
  parts.push({ text: '--- 검수 대상 ---' });
  for (const t of targets) parts.push(gemini.imagePart(t.buffer, t.mime));
  return gemini.generateJSON({ ownerId, parts, schema: REVIEW_SCHEMA, system: '당신은 엄격한 커머스 콘텐츠 품질 검수자입니다. 불확실하면 uncertain_items 에 기록하고 높은 점수를 주지 마세요.' });
}

const INTRO = (what) => `처음 이미지들은 실제 판매 상품의 기준 이미지입니다. 이후 ${what}이(가) 같은 상품을 정확히 재현하는지 0~100점으로 평가하세요.
항목: identity(실제 상품과의 동일성: 형태·색상·재질·비율·버튼·로고·단자·구성품), realism(실제 스마트폰 촬영 같은 자연스러움), consistency(상품 형태 안정성),
interaction(손과 상품의 자연스러운 접촉; 손이 없으면 hands_present=false), camera(구도·카메라 움직임), clarity(해상도·선명도).
realism 에는 실제 크기·비율·원근이 현실과 맞는지, 상품을 실제 사용하는 방식대로 쓰고 있는지가 포함됩니다.
실제 휴대폰으로 찍은 사용기·영상 캡처처럼 보여야 합니다. 매끈한 플라스틱 같은 피부, 과한 보정·광택, 비현실적인 빛, 손가락 개수·관절 이상, 휘어진 배경 선, 떠 있는 물체처럼 AI로 만든 티가 나면 realism 을 낮게 주고, 한눈에 AI 같다면 critical_failures 에 'AI 생성 티가 뚜렷함'을 넣으세요.
상품의 크기·비율이 현실과 크게 다르거나(예: 긴 로프가 짧은 막대처럼, 큰 가구가 손바닥만 하게), 실제와 다른 방식으로 쓰이거나, 사람 손·몸이 부자연스러우면 critical_failures 에 기록하세요.
즉시 탈락 조건에 해당하면 critical_failures 에 기록하세요.
색상은 첫 번째 기준 이미지(판매하는 옵션)와 비교하세요. 다른 기준 이미지는 같은 상품의 다른 색상 옵션일 수 있어요. 첫 번째 기준 이미지와 색·무늬가 다를 때만 '판매 옵션과 다른 색상'입니다.`;

/**
 * 빛·투사·분사 물리 검사 문구. 예) 렌즈가 앞·위를 보는 프로젝션 시계인데 시간이 시계 뒤 벽에 맺힘 → 실제로는 불가능한 사진.
 * optics(creative.ensureOptics) 가 있으면 그 상품의 기준을, 없어도 일반 규칙은 항상 본다.
 */
function physicsNote(optics) {
  return ['\n물리 점검(physics_correct): 사진 속 투사된 글자·그림, 빛줄기·빛 무늬, 분사·미스트, 그림자, 반사가 실제로 가능한 위치·방향인지 보세요.',
    '투사·빛·분사는 나오는 부위(렌즈·노즐 등)가 보이는 방향으로 곧게 나가 그쪽 면에만 맺혀야 해요. 렌즈가 앞이나 위를 보는데 투사가 상품 뒤 벽에 맺히거나, 빛이 나오는 부위가 아닌 곳에서 나오거나, 그림자·반사가 광원과 반대쪽이면 physics_correct=false 이고 physics_issue 에 한국어 한 줄로(예: 렌즈는 앞·위를 향하는데 시간이 시계 뒤 벽에 비침).',
    ...(optics?.emits ? [`이 상품의 기준: 나오는 부위 ${optics.emitter} / 향하는 방향 ${optics.aim} / 실제로 맺히는 곳 ${optics.lands_on}${optics.adjustable ? ` / 조절 가능: ${optics.adjustable} (조절했다면 그 부위가 사진에서 그 면을 향해 보여야 함)` : ''}${optics.summary_ko ? ` / 요약: ${optics.summary_ko}` : ''}`] : []),
    '해당하는 것이 없으면 true.'].join('\n');
}

/**
 * 투사·빛줄기·빛 무늬가 있는 상품의 물리 검사 (따로 1회).
 * 긴 종합 검수 속 질문 하나로는 가벼운 검수 모델이 "렌즈는 앞을 보는데 시간이 뒤 벽에 맺힌" 사진을 통과시켰다.
 * 그래서 모델에는 보이는 사실(맺힌 면, 렌즈가 향하는 쪽)만 묻고, 가능한지는 코드가 판정한다.
 */
const SURFACES = ['ceiling', 'wall_behind_product', 'side_wall', 'wall_toward_camera', 'floor', 'table', 'none'];
const FACES = ['toward_camera', 'up_toward_camera', 'up', 'up_away_from_camera', 'away_from_camera', 'left', 'right', 'down', 'unclear'];
const PHYSICS_SCHEMA = { type: 'OBJECT', required: ['output_visible', 'output_surface', 'emitter_visible', 'emitter_faces', 'note'], properties: {
  output_visible: { type: 'BOOLEAN' }, output_surface: { type: 'STRING', enum: SURFACES }, emitter_visible: { type: 'BOOLEAN' },
  emitter_faces: { type: 'STRING', enum: FACES }, note: { type: 'STRING' } } };
const FACE_KO = { toward_camera: '카메라 쪽(앞)', up_toward_camera: '위·앞쪽', up: '위쪽', up_away_from_camera: '위·뒤쪽', away_from_camera: '뒤쪽', left: '왼쪽', right: '오른쪽', down: '아래쪽', unclear: '어느 쪽인지 알 수 없는 방향' };
const SURFACE_KO = { ceiling: '천장', wall_behind_product: '상품 뒤 벽', side_wall: '옆 벽', wall_toward_camera: '카메라 쪽 벽', floor: '바닥', table: '탁자' };
/** 보이는 사실 → 물리적으로 가능한지 (순수 함수) */
function judgePhysics(read, optics) {
  if (!read || !read.output_visible || !read.output_surface || read.output_surface === 'none') return { ok: true };
  const f = read.emitter_faces || 'unclear';
  const away = ['away_from_camera', 'up_away_from_camera'];
  const bad = (read.output_surface === 'wall_behind_product' && !away.includes(f))
    || (read.output_surface === 'wall_toward_camera' && away.includes(f))
    || (read.output_surface === 'ceiling' && f === 'down')
    || (read.output_surface === 'floor' && ['up', 'up_toward_camera', 'up_away_from_camera'].includes(f));
  if (!bad) return { ok: true };
  const what = optics?.kind === 'projection' ? '투사된 화면' : '빛';
  return { ok: false, issue: `${what}이 나오는 부위는 ${FACE_KO[f]}을 향하는데 ${what}이 ${SURFACE_KO[read.output_surface] || read.output_surface}에 맺혀 있어요`,
    fix_en: `the ${optics?.kind === 'projection' ? 'projected image' : 'light'} must land where ${optics?.emitter || 'the emitting part'} points (${optics?.aim || 'its real direction'}): ${optics?.lands_on || 'the surface it faces'}${optics?.adjustable ? '; to show it on the wall behind the product, that part must be visibly turned to face that wall' : '; not on the wall behind the product'}` };
}
async function physicsCheck(ownerId, asset, refs, optics) {
  const parts = [{ text: [
    `처음 사진은 판매 상품의 기준 사진이에요. 이 상품은 ${optics.emitter} 에서 ${optics.kind === 'projection' ? '시간·그림을 다른 면에 투사' : '빛을 내보냄'}해요.`,
    '마지막 사진(검사 대상)을 보고 보이는 사실만 적으세요. 가능·불가능은 판단하지 마세요.',
    `output_visible: 상품 밖의 면에 ${optics.kind === 'projection' ? '투사된 숫자·글자·그림' : '빛줄기·빛 무늬'}이 보이면 true (상품 자체 화면이 켜진 것은 제외).`,
    'output_surface: 그것이 맺힌 면. ceiling(천장) / wall_behind_product(카메라에서 볼 때 상품 너머 뒤쪽 벽) / side_wall(옆 벽) / wall_toward_camera(카메라 쪽 벽) / floor / table / none.',
    `emitter_visible: ${optics.emitter} 가 보이면 true.`,
    'emitter_faces: 그 렌즈(나오는 면)가 향하는 방향, 카메라 기준. 렌즈의 동그란 유리면이 카메라에 보이면 toward_camera 또는 up_toward_camera, 렌즈면이 안 보이고 뒤를 향하면 away_from_camera, 똑바로 위면 up. 판단이 어려우면 unclear.',
    'note: 본 것을 한국어 한 줄로.',
  ].join('\n') }];
  for (const r of refs.slice(0, 1)) parts.push(gemini.imagePart(assets.readFile(r), r.mime));
  parts.push({ text: '--- 검사 대상 ---' });
  parts.push(gemini.imagePart(assets.readFile(asset), asset.mime));
  const r = await gemini.generateJSON({ ownerId, parts, schema: PHYSICS_SCHEMA, temperature: 0, system: '당신은 사진 속 빛과 투사의 방향을 정확히 관찰하는 검수자입니다.' });
  return { read: r.json, ...judgePhysics(r.json, optics), model: r.model };
}

/** dry: 결과만 돌려주고 저장하지 않음 (운영 점검용 — 이미 만든 이미지의 상태를 바꾸지 않게) */
/** 투사를 코드로 그려 넣은 이미지: 방향·위치는 렌즈에 맞춰 그렸으니, 합성 티와 화면 숫자 일치만 본다 */
function compositeNote(info) {
  return [`\n물리 점검(physics_correct): 이 사진의 투사된 시간과 렌즈 불빛${info.beam ? '·옅은 빛줄기' : ''}는 렌즈 위치에서 곧게 이어지도록 나중에 그려 넣은 것이에요. 투사 방향·위치는 맞는 것으로 보고 physics_correct=true 로 두세요(그 밖의 그림자·반사는 평소처럼).`,
    `대신 투사가 벽에 비친 빛처럼 자연스러운지 보세요. 오려 붙인 글자처럼 떠 보이거나, 벽보다 앞에 있는 것처럼 보이거나, 상품 화면 숫자(${info.time})와 다른 시간이면 realism 을 낮게 주고 failure_reasons 에 쓰세요.`].join('\n');
}

async function reviewImage(ownerId, asset, refs, { physical, operation, optics = null, projection = null, usageRefs = [], sceneNote = '', mustShow = '', copyOf = null, dry = false } = {}) {
  const composited = !!projection?.applied;
  const passScore = settings.getSection('production').qa_pass_score;
  const sizeNote = physical && (physical.size || physical.handling) ? `\n상품의 실제 크기·사용 방법: ${[physical.size, physical.scale, physical.handling].filter(Boolean).join(' / ')}` : '';
  const opNote = operation && (operation.grip || operation.output) ? [
    '\n상품의 실제 작동 방식(사용 장면이면 반드시 이대로여야 함):',
    `- 사용할 때 방향: ${operation.orientation || '-'}`, `- 손으로 잡는 곳: ${operation.grip || '-'}`, `- 손 모양: ${operation.hand_pose || '-'}`, `- 작동시키는 방법: ${operation.actuation || '-'}`,
    `- 나오는 정확한 지점: ${operation.output_point || '-'}`,
    `- 나오는 곳·방향: ${operation.output || '-'} / ${operation.direction || '-'}`, `- 흔한 잘못된 묘사: ${operation.wrong || '-'}`,
    ...(operation.user_note_ko ? [`- 판매자가 바로잡은 작동 방식(최우선): ${operation.user_note_ko}`] : []),
    '이미지에 상품을 쓰는 장면이 있으면 위와 비교해 operation_correct 를 판정하세요. 다른 곳을 잡거나, 다른 부위를 누르거나, 다른 곳·다른 방향으로 나오면 false 이고 operation_issue 에 무엇이 틀렸는지 한 줄로 쓰세요. 사용 장면이 없으면 true.',
  ].join('\n') : '';
  const useNote = usageRefs.length ? `\n기준 이미지 중 마지막 ${usageRefs.length}장은 이 상품을 실제로 사용하는 사진입니다. 검수 대상의 잡는 법·누르는 부위·나오는 지점과 방향이 이 사진과 같은지 비교하세요(동일성 점수는 상품 사진 기준).` : '';
  const momentNote = mustShow ? `\n이 이미지는 글의 첫 장입니다. 이 상품의 핵심 순간이 한눈에 분명히 보여야 합니다: ${mustShow}\n분명히 보이면 key_moment_visible=true, 빠졌거나(예: 결과물만 있고 그 변화를 일으키는 도구·동작이 없음) 알아보기 어려우면 false 로 하고 failure_reasons 에 무엇이 빠졌는지 쓰세요.` : '';
  const fixNote = '\n문제가 있으면 fix_en 에 다음에 다시 만들 때 고칠 점을 영어 한 문장으로 쓰세요(기준 이미지의 실제 모양·색·크기·설치·사용 방법 기준으로 무엇을 어떻게 바꿀지. 예: show the silver quilted panel flat over the whole window in neutral daylight, not hanging from a rod). 글자·로고·자막이라는 단어는 쓰지 마세요. 문제가 없으면 빈 문자열.';
  const r = await gem(ownerId, INTRO('AI 생성 이미지') + sizeNote + opNote + (composited ? compositeNote(projection) : physicsNote(optics)) + useNote + (sceneNote || '') + momentNote + fixNote, [...refs, ...usageRefs], [{ buffer: assets.readFile(asset), mime: asset.mime }]);
  const s = r.json;
  if (s && mustShow && s.key_moment_visible === false) s.critical_failures = [...new Set([...(s.critical_failures || []), '첫 장 핵심 장면 누락'])];
  // 장면 참고 사진(다른 상품 사진 포함)과 거의 같은 이미지: 남의 사진을 베낀 것으로 보고 탈락 (참고 사진은 글로만 쓰므로 정상이라면 생기지 않음)
  if (s && copyOf) {
    s.critical_failures = [...new Set([...(s.critical_failures || []), '참고 사진과 거의 같은 이미지(복제 의심)'])];
    s.failure_reasons = [...(s.failure_reasons || []), `장면 참고 사진(${copyOf.src === 'web' ? '검색' : copyOf.src === 'upload' ? '직접 올린 사진' : '사용 사진'})과 거의 같아요 (차이 ${copyOf.distance}/256)`];
    if (!s.fix_en) s.fix_en = 'make a new original photo with a different room, camera position and arrangement; do not copy any existing photo';
  }
  // 작동 방식이 틀리면 점수와 관계없이 탈락 (예: 하향 분사 제품이 위로 분사, 레버가 아닌 용기를 잡음)
  if (s && s.operation_correct === false) {
    s.critical_failures = [...new Set([...(s.critical_failures || []), '잘못된 사용 방법(잡는 위치·작동 부위·나오는 위치나 방향)'])];
    if (s.operation_issue) s.failure_reasons = [...(s.failure_reasons || []), `작동 방식 오류: ${s.operation_issue}`];
  }
  // 투사·빛줄기·빛 무늬 상품은 따로 관찰 → 코드가 판정
  let phys = null;
  if (s && !composited && optics?.emits && ['projection', 'beam', 'light_pattern'].includes(optics.kind)) {
    try { phys = await physicsCheck(ownerId, asset, refs, optics); } catch { phys = null; }
    if (phys && !phys.ok) { s.physics_correct = false; s.physics_issue = phys.issue; if (!s.fix_en) s.fix_en = phys.fix_en; else s.fix_en = `${phys.fix_en}; ${s.fix_en}`; }
  }
  // 투사·빛이 나오는 부위가 향하지 않는 곳에 맺히면 실제 사용 사진일 수 없음 → 점수와 관계없이 탈락
  if (s && s.physics_correct === false) {
    s.critical_failures = [...new Set([...(s.critical_failures || []), '빛·투사·분사 방향이 물리적으로 불가능'])];
    if (s.physics_issue) s.failure_reasons = [...(s.failure_reasons || []), `물리 오류: ${s.physics_issue}`];
  }
  const total = computeScore(s);
  const st = classify(total, (s.critical_failures || []).length > 0, passScore);
  const fixEn = String(s.fix_en || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (dry) return { asset_id: asset.id, total, status: st, critical: s.critical_failures, failure_reasons: s.failure_reasons, physics_correct: s.physics_correct, physics_issue: s.physics_issue, physics_read: phys?.read || null, fix_en: fixEn, model: r.model };
  const brief = composited ? (({ read, ...rest }) => ({ ...rest, note: read?.note || '' }))(projection) : null;
  const out = store(asset.id, r.model, s, total, st, { ...(fixEn && !/[가-힣]/.test(fixEn) && st !== 'PASS' ? { fix_en: fixEn } : {}), ...(phys ? { physics: { read: phys.read, ok: phys.ok } } : {}), ...(brief ? { projection: brief } : {}), ...(copyOf ? { copy_of: copyOf } : {}) });
  return { ...out, extra_calls: phys ? 1 : 0 };
}

/** 이미 합격한 이미지로만 만든 영상(사진 움직임): 새로 그린 프레임이 없어 다시 검수하지 않고 합격으로 기록 */
function storeDerived(assetId, technical = {}) {
  const s = { identity: 100, realism: 100, consistency: 100, interaction: 100, camera: 100, clarity: 100, hands_present: false, critical_failures: [], failure_reasons: [], uncertain_items: ['합격한 이미지로만 만든 사진 움직임 영상 (새로 그린 장면 없음)'] };
  return store(assetId, 'photo-motion', s, 100, 'PASS', { ...technical, derived: 'photo_motion' });
}

async function reviewVideo(ownerId, asset, refs, { sceneNote = '', display = '', marks = null, watermark = null } = {}) {
  const passScore = settings.getSection('production').qa_pass_score;
  const file = assets.absPath(asset.storage_key);
  const info = await ffmpeg.probe(file);
  const clipJob = asset.job_id ? db.J(db.one('SELECT plan FROM generation_jobs WHERE id = ?', asset.job_id)?.plan, {}) : {};
  const tech = ffmpeg.validateOutputSpec(info, { minSeconds: clipJob.clip_mode ? 2.9 : 4.9 }); // 시연 영상은 3~6초
  if (!tech.ok) {
    const s = { identity: 0, realism: 0, consistency: 0, interaction: 0, camera: 0, clarity: 0, hands_present: false, critical_failures: [], failure_reasons: tech.issues.map((i) => `[규격] ${i}`), uncertain_items: [] };
    return store(asset.id, 'ffprobe', s, 0, 'FAIL', { ...tech, info });
  }
  if (!asset.ai_generated && !hasAiScene(asset)) {
    // 실제 영상만으로 편집된 영상: 규격 검증 통과 시 PASS (권리 확인 소재)
    const s = { identity: 100, realism: 100, consistency: 100, interaction: 100, camera: 100, clarity: 100, hands_present: true, critical_failures: [], failure_reasons: [], uncertain_items: [] };
    return store(asset.id, 'ffprobe', s, 100, 'PASS', { ...tech, info, note: '실제 영상 편집본: 규격 검증만 수행' });
  }
  const frames = await ffmpeg.extractFrames(file, info.duration);
  const r = await gem(ownerId, `${INTRO('영상의 시작·25%·50%·75%·마지막 프레임')}\n시간에 따라 상품 형태가 변하면 consistency 를 낮게 주세요. 이미지 모션 구간은 실제 작동처럼 보이면 안 됩니다.${sceneNote || ''}${display ? `\n상품 자체 화면·투사된 숫자·글자(기준: ${display})는 모든 프레임에서 같아야 합니다. 숫자가 바뀌거나, 화면과 투사의 숫자가 다르거나, 획이 빠지거나 뭉개지면 consistency 를 낮게 주고 critical_failures 에 '화면 숫자·글자 변형'을 넣으세요.` : ''}${marks?.tool_en ? `\n흔적이 남는 동작(도구 끝: ${marks.tool_en})이에요. 도구 끝이 닿지 않은 곳에 선·점이 저절로 생기거나, 손 움직임보다 그림이 빨리 늘어나면 실제로 불가능한 장면이니 critical_failures 에 '허위 작동·시연'을 넣고 failure_reasons 에 "펜이 닿지 않은 곳에 그림이 저절로 생김"처럼 쓰세요.` : ''}${require('./watermark').reviewNote(watermark)}`, refs, frames);
  const s = r.json;
  const total = computeScore(s);
  const st = classify(total, (s.critical_failures || []).length > 0, passScore);
  return store(asset.id, r.model, s, total, st, { ...tech, info, frames: frames.map((f) => f.at) });
}

/**
 * AI 영상이 끝까지 "실제 휴대폰 원본 영상"인지 0.5초마다 확인한다.
 * 영상 모델은 할 일이 없어지면 남는 시간을 가짜 앱 화면·계기판·깨진 글자로 채우는 경우가 있다 (커튼 영상: 1.5초 이후).
 * 앞부분이 3초 이상 깨끗하면 그 앞까지만 잘라 살리고, 아니면 불합격 (전체 검수 비용 절약).
 */
const OVERLAY_SCHEMA = {
  type: 'OBJECT', required: ['frames'],
  properties: {
    frames: { type: 'ARRAY', items: { type: 'OBJECT', required: ['index', 'clean'], properties: { index: { type: 'INTEGER' }, clean: { type: 'BOOLEAN' }, issue: { type: 'STRING' }, display_read: { type: 'STRING' }, marks_seen: { type: 'STRING' }, tool_at: { type: 'STRING' } } } },
    // 흔적이 남는 동작: 첫 장면에 없던 흔적 장부 (도구 끝이 닿는 모습이 한 번도 없었던 흔적 = 저절로 생긴 그림)
    new_marks: { type: 'ARRAY', items: { type: 'OBJECT', required: ['where', 'first_seen', 'touched'], properties: { where: { type: 'STRING' }, first_seen: { type: 'INTEGER' }, touched: { type: 'BOOLEAN' } } } },
  },
};
/**
 * 숫자·글자 화면이 있는 상품(시계·온도계·체중계·프로젝터 등)의 검사 기준.
 * 영상 모델은 화면 숫자를 프레임마다 다시 그리다 틀리게 그린다(12:00 → 12:13, 획이 빠진 숫자, 투사만 다른 숫자).
 */
function displayRule(display) {
  if (!display) return '';
  return [
    `이 상품에는 자체 화면(숫자·글자 표시·투사)이 있어요. 기준: ${display}`,
    '각 장면에서 상품 화면과 투사된 숫자·글자를 읽어 display_read 에 그대로 적으세요.',
    '기준과 다른 숫자·글자가 보이거나(예: 12:00 → 12:13), 화면과 투사의 숫자가 서로 다르거나, 획이 빠지거나 뭉개져 제대로 읽을 수 없거나, 켜져 있던 화면·투사가 꺼지거나 사라지면 clean=false 이고 issue 에 "상품 화면 숫자가 바뀜(12:00 → 12:13)"처럼 쓰세요.',
    '손이 화면을 잠깐 가린 것은 괜찮아요.',
  ].join('\n');
}
/**
 * 원인과 결과 검사: 영상 모델은 결과(그림·흔적)를 손과 따로 그려서, 펜이 닿지 않은 곳에 점이 저절로 생기거나
 * 손보다 빨리 그림이 그려진다(아이 이젤 영상). 연속 장면을 서로 비교해 원인 없는 변화를 찾는다.
 */
function causeRule(marks) {
  const lines = [
    '원인과 결과: 앞 장면과 비교해 새로 생기거나 바뀐 것은 그 순간 손·도구·상품이 닿거나 향하는 곳에서만 생겨야 합니다. 아무것도 닿지 않았는데 물건·자국이 저절로 생기거나, 움직이거나, 사라지면 clean=false 이고 issue 에 "닿지 않은 곳이 저절로 바뀜"처럼 쓰세요.',
  ];
  if (marks?.tool_en) {
    lines.push(
      `이 영상은 흔적이 남는 동작이에요(도구 끝: ${marks.tool_en}, 닿는 면: ${marks.surface_en || '면'}, 이번에 새로 생길 흔적: ${marks.marks_en || '짧은 선 하나'}).`,
      '각 장면을 바로 앞 장면과 비교하세요. 새 선·점·얼룩은 도구 끝이 면에 닿아 있는 바로 그 자리에서, 도구 끝이 지나간 길만큼만 생겨야 합니다.',
      '다음이면 clean=false: 도구 끝이 닿지 않은 곳에 새 점·선이 생김("펜이 닿지 않은 곳에 그림이 저절로 생김"), 0.5초 사이에 손이 그을 수 있는 것보다 그림이 훨씬 많이 생김("손보다 빠르게 그림이 그려짐"), 손이 면에서 떨어져 있는데 그림이 늘거나 바뀜, 이미 있던 그림이 움직이거나 모양이 바뀜.',
      '각 장면에서 marks_seen 에 면에 보이는 흔적을 위치와 함께 짧게(예: 가운데 타원, 그 안 점 2개, 왼쪽 위 점 1개), tool_at 에 도구 끝이 면에 닿아 있으면 그 위치, 아니면 "떨어짐"을 적으세요.',
      'new_marks: 첫 장면에는 없고 뒤 장면에 보이는 흔적을 하나씩 모두 적으세요. where=위치, first_seen=처음 보인 장면 번호, touched=그 장면이나 그 전 장면에서 도구 끝이 바로 그 자리에 닿는 모습이 보였는지. 사람·손에 가려져 있다가 드러난 흔적도 그 자리에 도구가 닿는 모습이 없었으면 touched=false.',
    );
  }
  return lines.join('\n');
}
async function overlayCheck(ownerId, file, duration, { display = '', marks = null } = {}) {
  const times = [];
  // 흔적이 남는 동작은 첫 장면(0초)부터 비교해야 새 흔적을 셀 수 있음
  for (let t = marks?.tool_en ? 0 : 0.25; t < duration - 0.05 && times.length < 12; t += 0.5) times.push(t);
  if (!times.length) times.push(Math.max(0, duration / 2));
  // 작은 점도 보이게 흔적 영상은 크게
  const frames = await ffmpeg.extractFrames(file, duration, times.map((t) => t / duration), { width: marks?.tool_en ? 720 : 480 });
  const parts = [{ text: [
    '아래는 AI로 만든 짧은 상품 영상에서 0.5초마다 뽑은 장면들입니다(순서대로).',
    '각 장면이 "실제 휴대폰으로 찍은 원본 영상의 한 장면"으로 보이는지 판정하세요.',
    'clean=false: 화면 위에 덧씌운 글자·자막·로고·앱 화면·아이콘·스티커·그래픽·계기판·숫자·화살표·말풍선이 있음, 화면이 분할되거나 작은 화면이 겹침, 갑자기 다른 장면으로 바뀜, 새 사람이 나타남, 상품이 다른 물건으로 바뀜.',
    'clean=true: 상품 자체에 원래 인쇄된 글자, 방에 원래 있는 물건(책 표지·콘센트 등)은 괜찮습니다.',
    'issue 는 clean=false 일 때 무엇이 보이는지 한국어 짧게(예: 화면 위에 앱 화면·글자가 겹침).',
    ...(display ? [displayRule(display)] : []),
    causeRule(marks),
  ].join('\n') }];
  frames.forEach((f, i) => { parts.push({ text: `[장면 ${i + 1} · ${f.at}초]` }); parts.push(gemini.imagePart(f.buffer, f.mime)); });
  const r = await gemini.generateJSON({ ownerId, parts, schema: OVERLAY_SCHEMA, temperature: 0, system: '당신은 엄격한 영상 품질 검수자입니다.' });
  let bad = (r.json?.frames || []).filter((x) => x && x.clean === false && frames[x.index - 1]).sort((a, b) => a.index - b.index)[0];
  // 도구 끝이 닿는 모습 없이 생긴 흔적: 처음 보인 장면부터 불량
  const ghost = marks?.tool_en ? (r.json?.new_marks || []).filter((m) => m && m.touched === false && frames[Number(m.first_seen) - 1]).sort((a, b) => a.first_seen - b.first_seen)[0] : null;
  if (ghost && (!bad || ghost.first_seen < bad.index)) bad = { index: Number(ghost.first_seen), issue: `펜이 닿지 않은 곳에 그림이 저절로 생김(${String(ghost.where || '').slice(0, 30)})` };
  if (!bad) return { checked: frames.length, bad_at: null, model: r.model };
  const i = bad.index - 1;
  const prevAt = i > 0 ? frames[i - 1].at : 0;
  return { checked: frames.length, bad_at: frames[i].at, issue: String(bad.issue || '').slice(0, 80) || '실제 영상이 아닌 화면', clean_seconds: i > 0 ? Math.round((prevAt + 0.2) * 100) / 100 : 0, model: r.model };
}

/** 프레임 검사에서 쓸 수 있는 앞부분이 3초가 안 되면 전체 검수 없이 불합격으로 기록 */
function storeOverlayFail(assetId, ov) {
  const s = { identity: 0, realism: 0, consistency: 0, interaction: 0, camera: 0, clarity: 0, hands_present: false, critical_failures: [],
    failure_reasons: [`${ov.bad_at}초부터 ${ov.issue || '실제 영상이 아닌 화면'}이(가) 나타나요. 깨끗한 앞부분이 3초가 안 돼 잘라 쓸 수 없어요.`], uncertain_items: [] };
  return store(assetId, ov.model || 'overlay-check', s, 0, 'FAIL', { overlay: ov });
}

function hasAiScene(asset) {
  if (!asset.job_id) return false;
  const job = db.one('SELECT plan FROM generation_jobs WHERE id = ?', asset.job_id);
  const plan = db.J(job?.plan, {});
  return (plan.finals || []).some((f) => f.scenes.some((s) => s.type === 'ai_video'));
}

/** 가로형 AI 영상 → 3:4 변환 전 상품·손 영역 탐지 */
async function framingBox(ownerId, file, duration) {
  const [frame] = await ffmpeg.extractFrames(file, duration, [0.5]);
  const r = await gemini.generateJSON({
    ownerId,
    parts: [{ text: '이 프레임에서 상품과 손이 모두 포함되는 최소 영역을 0~1 비율 좌표(x1,y1,x2,y2)로 반환하세요.' }, gemini.imagePart(frame.buffer, frame.mime)],
    schema: { type: 'OBJECT', properties: { x1: { type: 'NUMBER' }, y1: { type: 'NUMBER' }, x2: { type: 'NUMBER' }, y2: { type: 'NUMBER' } }, required: ['x1', 'y1', 'x2', 'y2'] },
  });
  const b = r.json;
  if (![b.x1, b.x2].every((v) => v >= 0 && v <= 1) || b.x2 <= b.x1) return null;
  return b;
}

module.exports = { causeRule, storeDerived, physicsNote, compositeNote, judgePhysics, physicsCheck, displayRule, overlayCheck, storeOverlayFail, computeScore, classify, reviewImage, reviewVideo, framingBox, WEIGHTS, CRITICAL, REVIEW_SCHEMA };
