'use strict';
const db = require('../db');
const creds = require('../credentials');
const settings = require('../settings');

/**
 * 쇼츠형 "동작 한 개" 영상 계획.
 * 고른 이미지 + 상품 정보 + (있으면) 참고 영상·캡처 장면을 보고, 3~5초 안에 끝나는 실제 동작 하나와
 * 카메라에 보이는 결과, 동작이 끝난 뒤의 정지 상태를 정한다.
 * - 영상 모델은 할 일이 없으면 남는 시간을 광고 그래픽·가짜 화면·글자로 채운다 → 동작 길이에 영상 길이를 맞추고 끝 상태를 정해 준다.
 * - 단열·방풍·보온·향·소음처럼 눈에 안 보이는 효과는 그래픽이 아니라 보이는 결과(빛이 막힘 등)로만 표현한다.
 * 이미지마다 한 번 만들어 상품 속성(clip_plans)에 저장하고 재사용한다 (Gemini 1회, 약 2원).
 */
const PLAN_VERSION = 6; // 6: 그리기·쓰기·닦기처럼 흔적이 남는 동작은 도구 끝이 닿는 곳에서만, 손 속도로, 3초에 그릴 만큼만 (그림이 저절로 생기는 오류 방지) // 5: 숫자·글자 화면이 있는 상품은 화면 내용을 그대로 고정(시계 12:00 → 12:13 변형 방지) // 4: 이 장면 움직이기 5초 고정 / 2: 판매 옵션 사진으로 색 기준, 쇼츠 첫 장면에 상품 필수 / 3: 쇼츠 동작은 손 동작 하나, 가리는 상품은 빛이 비치지 않게
const KEEP = 6; // 상품마다 최근 이미지 몇 장의 계획만 보관

const S = { type: 'STRING' };
const SCHEMA = {
  type: 'OBJECT',
  required: ['product_look_en', 'action_en', 'action_ko', 'result_en', 'end_en', 'seconds', 'before_en', 'before_ko', 'shorts_start_en', 'shorts_start_ko', 'shorts_action_en', 'shorts_action_ko', 'invisible_benefit', 'has_display', 'display_text_en'],
  properties: {
    has_display: { type: 'BOOLEAN' }, display_text_en: S,
    product_look_en: S, action_en: S, action_ko: S, result_en: S, result_ko: S, end_en: S, seconds: { type: 'INTEGER' },
    before_en: S, before_ko: S, shorts_start_en: S, shorts_start_ko: S, shorts_action_en: S, shorts_action_ko: S,
    invisible_benefit: { type: 'BOOLEAN' },
    leaves_marks: { type: 'BOOLEAN' }, tool_en: S, surface_en: S, marks_en: S,
  },
};

const HANGUL = /[가-힣]/;
/** 영상 지시문에 들어갈 영어 문장만 (한국어가 섞이면 모델이 글자처럼 그리므로 버림) */
const en = (v, n = 320) => { const t = String(v || '').replace(/\s+/g, ' ').trim().slice(0, n); return t && !HANGUL.test(t) ? t : ''; };
const ko = (v, n = 200) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);

function clean(j) {
  if (!j) return null;
  const out = {
    version: PLAN_VERSION,
    product_look_en: en(j.product_look_en, 200), action_en: en(j.action_en), action_ko: ko(j.action_ko), result_en: en(j.result_en), result_ko: ko(j.result_ko),
    end_en: en(j.end_en, 200), seconds: Math.max(3, Math.min(5, Math.round(Number(j.seconds) || 4))),
    before_en: en(j.before_en), before_ko: ko(j.before_ko), shorts_start_en: en(j.shorts_start_en), shorts_start_ko: ko(j.shorts_start_ko),
    shorts_action_en: en(j.shorts_action_en), shorts_action_ko: ko(j.shorts_action_ko), invisible_benefit: !!j.invisible_benefit,
    display_text_en: j.has_display ? en(j.display_text_en, 200) : '',
    // 흔적이 남는 동작(그리기·쓰기·칠하기·닦기·자르기·바르기 등): 도구 끝·닿는 면·이 영상에서 새로 생기는 흔적의 양
    marks: j.leaves_marks && en(j.tool_en, 80) ? { tool_en: en(j.tool_en, 80), surface_en: en(j.surface_en, 80) || 'the surface', marks_en: en(j.marks_en, 160) || 'one short simple line' } : null,
    created_at: db.now(),
  };
  out.has_display = !!out.display_text_en;
  return out.action_en ? out : null;
}

/** 계획이 없거나 예전 계획이어도 그리기·쓰기처럼 흔적이 남는 동작이면 기본 흔적 규칙을 쓴다 */
const MARK_WORDS = /\b(draw|draws|drawing|write|writes|writing|paint|paints|painting|colou?ring|sketch\w*|scribbl\w*|doodl\w*|stamp\w*|eras(e|es|ing|er)|crayons?|markers?|chalk)\b|그리|그림|낙서|필기|색칠|칠하|지우|드로잉|스케치|크레파스|크레용|마커|분필|화이트보드|칠판|이젤/i;
function guessMarks(texts = []) {
  return texts.some((t) => MARK_WORDS.test(String(t || ''))) ? { tool_en: 'the tip of the tool in the hand', surface_en: 'the surface it touches', marks_en: 'only the small stroke the tip actually travels during the clip', guessed: true } : null;
}

function get(productId, assetId) {
  const p = db.one('SELECT attributes FROM products WHERE id = ?', productId);
  const plan = db.J(p?.attributes, {}).clip_plans?.[String(assetId)];
  return plan?.version === PLAN_VERSION ? plan : null;
}

function save(ownerId, productId, assetId, plan) {
  const p = db.one('SELECT attributes FROM products WHERE id = ?', productId);
  const attrs = db.J(p?.attributes, {});
  const all = { ...(attrs.clip_plans || {}), [String(assetId)]: plan };
  const keys = Object.keys(all).sort((a, b) => String(all[b].created_at || '').localeCompare(String(all[a].created_at || ''))).slice(0, KEEP);
  require('./products').patch(ownerId, productId, { attributes: { clip_plans: Object.fromEntries(keys.map((k) => [k, all[k]])) } });
}

/** 계획이 없으면 만든다. Gemini 가 연결되어 있지 않거나 실패하면 null (원문 분석 문구로 대신) */
async function ensure(ownerId, asset) {
  const have = get(asset.product_id, asset.id);
  if (have) return have;
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return null;
  const assets = require('./assets');
  const gemini = require('../providers/gemini');
  const SS = require('./sourcescene');
  const p = db.one('SELECT * FROM products WHERE id = ?', asset.product_id);
  const attrs = db.J(p?.attributes, {});
  const cand = p?.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const a = require('./analysis').latest(asset.product_id)?.analysis || {};
  const op = attrs.creative?.operation;
  const physical = attrs.creative?.physical;
  const ss = SS.get(asset.product_id);
  const srcOk = SS.usable(ss);
  // 참고 영상·캡처(판매자가 올린 쇼츠 장면 포함): 동작과 구도만 참고
  const refFrames = srcOk || ss?.source?.kind === 'upload' ? SS.storedFrames(asset.product_id, 4) : [];
  // 판매하는 옵션의 상품 사진: 색·무늬의 정답 (고른 이미지는 조명 때문에 색이 달라 보일 수 있음)
  const sold = require('./analysis').referenceImages(asset.product_id, ownerId)[0];
  let soldPart = null;
  try { if (sold) soldPart = gemini.imagePart(assets.readFile(sold), sold.mime); } catch { soldPart = null; }
  const parts = [
    { text: '[고른 이미지] 이 사진에서 바로 이어지는 영상을 만듭니다.' }, gemini.imagePart(assets.readFile(asset), asset.mime),
    ...(soldPart ? [{ text: '[판매 옵션 사진] 판매하는 상품의 실제 색·무늬·재질 기준입니다(색은 이 사진이 정답).' }, soldPart] : []),
    ...refFrames.flatMap((f, i) => [{ text: `[참고 영상 장면 ${i + 1}] 동작·구도만 참고(베끼지 않음, 글자·자막·로고는 무시)` }, gemini.imagePart(f.buffer, f.mime)]),
    { text: [
      `상품: ${cand?.name || p?.title || ''}`,
      `상품 설명: ${[a.product_name, a.product_identity].filter(Boolean).join(' — ')}`,
      ...(physical?.size || physical?.handling ? [`실제 크기·쓰는 법: ${[physical.size, physical.handling].filter(Boolean).join(' / ')}`] : []),
      ...(op?.summary_ko ? [`확인된 사용법: ${op.summary_ko}`] : []),
      ...(op?.user_note_ko || op?.user_note ? [`판매자가 바로잡은 사용법(가장 정확): ${op.user_note_ko || op.user_note}`] : []),
      ...(srcOk && ss.video_motion ? [`참고 영상 속 움직임: ${ss.video_motion}`] : []),
      ...(srcOk && ss.process_steps?.length ? [`실제 사용 과정: ${ss.process_steps.join(' -> ')}`] : []),
      `확인된 특징(이해용, 영상에 글자로 쓰지 않음): ${(a.verified_features || []).slice(0, 6).join(' / ')}`,
      '',
      '이 사진으로 3~5초짜리 쇼츠 영상을 만듭니다. 실제 사람이 휴대폰으로 찍은 생활 영상처럼, 동작은 딱 하나입니다.',
      '1) product_look_en: 상품의 생김새(모양·색·무늬·테두리 등)를 영어 25단어 이내로. 상품 이름·브랜드 대신 생김새로. 색·광택·재질은 [판매 옵션 사진] 기준으로 정확히 쓰세요(예: 은색 광택 면이면 shiny silver metallic, 대충 grey 라고 쓰지 않음). 면마다 색이 다르면 고른 이미지에서 카메라 쪽 면의 색을 쓰세요.',
      '2) action_en: 이 사진 상태에서 바로 이어지는 실제 동작 하나(영어, 현재형, 40단어 이내). 사진에 이미 있는 사람·손만 움직입니다. 상품을 실제로 쓰는 방식 그대로. 이 영상은 항상 5초입니다: 동작은 자연스러운 속도로 3~4초 걸리고, 끝나면 마지막까지 멈춰 있습니다. 예: the hand presses the lifted corner of the curtain back flat against the window frame and smooths the edge with the palm. action_ko: 판매자가 읽는 한국어 한 줄.',
      '3) result_en: 그 동작으로 카메라에 실제로 보이는 변화만(영어 한 문장). 단열·방풍·보온·향·소음·위생처럼 눈에 안 보이는 효과는 온도계·숫자·그래픽·글자로 표현하지 말고, 그 효과를 짐작하게 하는 보이는 결과만 쓰세요(예: the bright light leaking around the corner disappears and the room becomes slightly dimmer). 눈에 안 보이는 효과가 핵심인 상품이면 invisible_benefit=true. result_ko: 한국어 한 줄.',
      '4) end_en: 동작이 끝난 뒤 영상 끝까지 남는 정지 상태(영어, 예: the hand moves out of frame and the curtain stays flat and still). 빛·바람·물을 막거나 가리는 상품이면 덮인 부분으로 빛이 비쳐 보이지 않는다는 점을 함께 쓰세요(예: no light shows through the fabric).',
      '5) seconds: 7번 쇼츠 동작 + 0.5초 멈춤에 맞는 길이(3, 4, 5 중 하나). 짧을수록 좋습니다.',
      '6) before_en: 같은 사진의 몇 초 전, 동작을 시작하기 직전 모습(영어 한 문장). before_ko: 한국어 한 줄.',
      '7) shorts_start_en: 쇼츠 광고처럼 사람이 상품을 막 쓰려는 순간의 첫 장면(영어 1~2문장). 같은 상품·비슷한 방, 얼굴은 보이지 않게(뒷모습이나 손만). 상품이 첫 장면에 반드시 크고 또렷하게 보여야 합니다(사람이 손에 들고 있거나 막 대려는 상태, product_look_en 의 생김새 그대로). 상품이 없는 장면, 동작 중에 상품이 갑자기 나타나는 구성은 안 됩니다. 예: a woman seen from behind stands at the window holding the curtain up by its two lower corners, not attached yet, daylight still coming in. shorts_start_ko: 한국어 한 줄.',
      '   shorts_action_en: 첫 장면에서 이미 들고 있는 그 상품으로 하는 작은 손 동작 하나(영어, 30단어 이내). 상품의 한 부분(한쪽 모서리·한 변)만 손으로 누르거나 펴는 정도로, 팔을 크게 들거나 상품 전체를 옮기거나 몸을 크게 움직이지 않습니다(큰 동작은 영상에서 상품 모양이 뭉개짐). 갑자기·순식간에 같은 표현 금지. shorts_action_ko: 한국어 한 줄.',
      '8) has_display / display_text_en: 상품 자체에 숫자·글자를 보여주는 화면·LED·투사(프로젝션)가 있으면(시계·온도계·체중계·타이머·프로젝터 등) has_display=true, display_text_en 에 [고른 이미지]에서 보이는 숫자·글자를 위치와 함께 보이는 그대로 영어로(예: front LED display: 12:00 with a small PM; projection on the wall: PM 12:00). 없으면 false 와 빈 문자열.',
      '   화면이 있는 상품: 영상 모델은 화면 숫자를 프레임마다 다시 그리다 틀리게 그려요(12:00 → 12:13, 획이 빠진 숫자, 투사만 다른 숫자). 그래서 action_en·result_en·end_en·before_en·shorts_start_en·shorts_action_en 모두에서 화면과 투사는 처음부터 끝까지 [고른 이미지]와 똑같이 켜진 채, 같은 숫자·같은 위치로 둡니다.',
      '   숫자가 바뀌거나, 화면·투사가 켜지거나 꺼지거나, 투사 위치·초점이 바뀌는 동작은 쓰지 마세요. 대신 숫자와 상관없는 변화로 장점을 보여주세요(예: the room light slowly dims and the projected time on the wall looks brighter and clearer / a hand reaches in, lightly rests next to the clock and moves away).',
      '9) leaves_marks / tool_en / surface_en / marks_en: 동작이 면에 흔적을 남기거나 지우면(그리기·쓰기·색칠·도장·스티커 붙이기·닦기·지우기·자르기·바르기·뿌리기 등) leaves_marks=true. tool_en 은 흔적을 만드는 끝 부분(예: the tip of the marker), surface_en 은 닿는 면(예: the paper on the easel), marks_en 은 이 영상에서 새로 생기는(또는 지워지는) 흔적 전부(영어, 예: one small curved line about a palm wide next to the face). 아니면 false 와 빈 문자열.',
      '   영상 모델은 손과 그림을 따로 그려서, 결과를 채우려고 그림이 손보다 빨리 그려지거나 펜이 닿지 않은 곳에 점·선이 저절로 생겨요. 그래서 흔적이 남는 동작은:',
      '   - 새 흔적은 실제 손 속도로 3초 안에 그릴 수 있는 만큼만(선 하나·동그라미 하나·짧은 글자 획 몇 개). 큰 그림·얼굴 전체·문장을 완성하지 않습니다. 이미 사진에 있는 그림은 그대로 둡니다.',
      '   - action_en 은 도구 끝을 면에 댄 채 그 흔적을 천천히 긋는 동작 하나. 중간에 도구를 내려놓거나, 다른 물건을 집거나, 몸을 숙이거나 자리를 뜨지 않습니다.',
      '   - result_en 은 marks_en 만큼만(그 밖의 그림은 변하지 않음). end_en 은 도구를 면에서 떼고 멈춘 상태(새 흔적 없음). before_en 은 marks_en 이 아직 없는 같은 그림.',
      '모든 _en 문장(display_text_en 제외)에는 글자·자막·로고·앱·아이콘·그래픽에 관한 단어와 숫자를 쓰지 마세요. 상품 자체 화면은 the display, the projected time 처럼만 부르세요. 사진에 없는 효과·과장·비교 연출도 쓰지 마세요.',
    ].join('\n') },
  ];
  const system = '당신은 짧은 상품 시연 영상(쇼츠) 감독입니다. 실제로 찍을 수 있는 단순한 동작 하나로 상품의 쓸모를 보여줍니다.';
  const cost = settings.getSection('budget').gemini_call_krw || 0;
  try {
    let r;
    try {
      r = await gemini.generateJSON({ ownerId, parts, schema: SCHEMA, temperature: 0.4, system });
    } catch (e) {
      // Gemini 가 답을 막거나(RECITATION) 시간이 넘으면: 참고 영상 장면을 빼고 한 번 더 (계획이 없으면 원문 영상의 여러 동작 문장으로 만들게 됨)
      if (!/RECITATION|SAFETY|응답 없음/.test(`${e.detail || ''}${e.message || ''}`) && e.code !== 'PROVIDER_TIMEOUT') throw e;
      require('./logs').logError(ownerId, 'clip_plan', e, { asset_id: asset.id, retry: true });
      if (cost) require('./budget').recordSpent({ ownerId, productId: asset.product_id, provider: 'gemini', modelId: 'retry', krw: cost, note: `시연 영상 동작 설계(재시도 전 1회) · 상품 #${asset.product_id}` });
      const lite = parts.filter((x, i) => !(x.text && x.text.startsWith('[참고 영상 장면')) && !(i > 0 && parts[i - 1].text?.startsWith('[참고 영상 장면')));
      r = await gemini.generateJSON({ ownerId, parts: lite, schema: SCHEMA, temperature: 0.8, timeoutMs: 120000, system });
    }
    const plan = clean(r.json);
    if (cost) require('./budget').recordSpent({ ownerId, productId: asset.product_id, provider: 'gemini', modelId: r.model, krw: cost, note: `시연 영상 동작 설계 · 상품 #${asset.product_id}` });
    if (plan) save(ownerId, asset.product_id, asset.id, plan);
    return plan;
  } catch (e) {
    require('./logs').logError(ownerId, 'clip_plan', e, { asset_id: asset.id });
    return null;
  }
}

module.exports = { PLAN_VERSION, SCHEMA, ensure, get, clean, en, guessMarks, MARK_WORDS };
