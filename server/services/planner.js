'use strict';
const imageModel = require('./imageModel');
const db = require('../db');
const settings = require('../settings');
const assets = require('./assets');
const analysisSvc = require('./analysis');
const templates = require('./templates');
const budget = require('./budget');
const { AppError } = require('../errors');

/**
 * 제작 전략 결정 + 장면 구성 + 비용 산정 (작업지시서 제3·6·11·12장)
 * 사용자가 선택한 옵션이 자동 추천보다 우선하며, 선택하지 않은 옵션은 실행·과금하지 않는다.
 */
const STRATEGY_LABEL = {
  IMG: '이미지 게시물 (영상 없음)',
  A: '전략 A · 기존 상품 영상 중심',
  B: '전략 B · AI 영상 중심',
  C: '전략 C · 실제 영상 + AI 영상 혼합',
  D: '전략 D · AI 영상 + 이미지 모션 혼합',
};

function normalizeOptions(raw = {}, prod = settings.getSection('production')) {
  const dur = raw.duration === 'auto' || raw.duration == null ? 'auto' : Number(raw.duration);
  if (dur !== 'auto' && ![5, 7, 10].includes(dur)) throw new AppError('VALIDATION', { message: '영상 길이는 5/7/10초 또는 자동만 선택할 수 있습니다.' });
  const quality = ['auto', '480p', '720p'].includes(raw.quality) ? raw.quality : prod.default_quality;
  const o = {
    use_real_video: !!raw.use_real_video && prod.feature_ai_video,
    ai_image: !!raw.ai_image && prod.feature_ai_image,
    ai_video: !!raw.ai_video && prod.feature_ai_video,
    image_count: Math.max(1, Math.min(prod.max_image_count, Number(raw.image_count) || prod.default_image_count)),
    duration: dur,
    quality,
    template: raw.template || 'auto',
    mix_mode: raw.mix_mode === 'separate' ? 'separate' : 'mixed',
    include_original_images: raw.include_original_images !== false,
    auto_optimize: !!raw.auto_optimize,
    video_family: raw.video_family || 'auto',
    image_model: typeof raw.image_model === 'string' && raw.image_model ? raw.image_model : null,
    // 이미지 속 인물·요청사항 (선택)
    person_gender: ['female', 'male'].includes(raw.person_gender) ? raw.person_gender : 'auto',
    person_age: ['20s', '30s', '40s', '50s'].includes(raw.person_age) ? raw.person_age : 'auto',
    image_request: String(raw.image_request || '').trim().slice(0, 300),
  };
  if (!o.ai_image) o.image_count = 0;
  return o;
}

function usableAssets(productId, ownerId, kind) {
  return db.all(`SELECT * FROM media_assets WHERE product_id = ? AND owner_id = ? AND kind = ? AND deleted_at IS NULL
                 AND rights_status IN (${assets.USABLE_RIGHTS.map(() => '?').join(',')}) ORDER BY is_cover DESC, sort_order, id`, productId, ownerId, kind, ...assets.USABLE_RIGHTS);
}

function chooseTemplate(o, analysis, forAi, warnings) {
  const enabled = templates.list(true);
  const byId = new Map(enabled.map((t) => [t.id, t]));
  const recs = (analysis.recommended_templates || []).filter((id) => byId.has(id));
  if (o.template !== 'auto') {
    const t = byId.get(o.template);
    if (!t) throw new AppError('VALIDATION', { message: '선택한 촬영 스타일을 사용할 수 없습니다.' });
    const risky = forAi && (t.prefers_real_video || ['high', 'very_high'].includes(t.risk_level)) && ['high', 'very_high'].includes(analysis.generation_risk_level);
    if (risky) {
      const alt = recs.map((id) => byId.get(id)).find((x) => !x.prefers_real_video) || byId.get('hand_showcase');
      warnings.push({ code: 'TEMPLATE_RISK', message: `“${t.name}”은(는) 이 상품의 AI 생성 위험도(${analysis.generation_risk_level})에 부적합합니다. 추천: ${alt?.name || '핸드 쇼케이스형'}` });
    }
    return t;
  }
  const pick = forAi
    ? recs.map((id) => byId.get(id)).find((t) => !t.prefers_real_video && t.risk_level !== 'very_high') || byId.get('hand_showcase') || enabled[0]
    : byId.get(recs[0]) || enabled[0];
  return pick;
}

function videoModelCandidates(o) {
  const m = settings.getSection('models');
  const fams = (o.video_family !== 'auto' ? [o.video_family] : [m.primary_video_family, m.fallback_video_family]).filter(Boolean);
  const out = [];
  for (const fam of fams) {
    const res = o.quality === '480p' ? ['480p'] : o.quality === '720p' ? ['720p'] : ['720p', '480p'];
    for (const r of res) {
      for (const [id, cfg] of Object.entries(m.video)) {
        if (cfg.family === fam && cfg.resolution === r && cfg.enabled) out.push({ id, cfg });
      }
    }
  }
  return out;
}

/**
 * @returns plan 객체 (blockers 가 있으면 실행 불가)
 */
function build({ ownerId, productId, rawOptions, analysisRow, alreadySpentKrw = 0, capKrw = null, _noAlt = false }) {
  const prod = settings.getSection('production');
  const m = settings.getSection('models');
  const o = normalizeOptions(rawOptions, prod);
  const warnings = [];
  const blockers = [];
  const analysis = analysisRow?.analysis;
  if ((o.ai_image || o.ai_video) && !analysis) throw new AppError('ANALYSIS_REQUIRED');
  const a = analysis || { recommended_templates: [], recommended_duration: 7, generation_risk_level: 'medium', reference_image_ids: [] };

  const originals = usableAssets(productId, ownerId, 'original_image');
  const realVideos = usableAssets(productId, ownerId, 'original_video');
  // 쿠팡 상품 사진이 상자·포장 모습이면 제작하지 않는다 (상품의 실제 모습을 알 수 없음)
  const mcId = db.one('SELECT matched_candidate_id FROM products WHERE id = ?', productId)?.matched_candidate_id;
  const mcView = mcId ? db.one('SELECT image_view FROM coupang_candidates WHERE id = ?', mcId)?.image_view : null;
  if (['packaging', 'unclear', 'no_image'].includes(mcView)) {
    blockers.push({ code: 'COUPANG_NO_PRODUCT_VIEW', message: require('./matching').VIEW_BLOCK[mcView], alternatives: ['2단계(쿠팡 매칭)로 돌아가 상품 실물 사진이 있는 다른 후보를 고르세요.'] });
  }
  if (!originals.length) blockers.push({ code: 'ASSETS_INSUFFICIENT', message: '권리가 확인된 원본 상품 이미지가 없습니다.', alternatives: ['콘텐츠 수집에서 이미지를 확보하고 권리 상태를 확인하세요.'] });

  const T = o.duration === 'auto' ? Math.min(10, Math.max(5, a.recommended_duration || 7)) : o.duration;
  const wantsVideo = o.use_real_video || o.ai_video;
  if (o.use_real_video && !realVideos.length) {
    blockers.push({ code: 'REAL_VIDEO_MISSING', message: '현재 상품의 실제 사용 영상이 확보되지 않았습니다.',
      alternatives: ['AI 외관 소개 영상으로 제작(“기존 상품 영상 활용” 해제 후 “AI 실사 영상” 선택)', '기존 이미지 기반 게시', '콘텐츠 수집 단계에서 권리 확인된 실제 영상 추가'] });
  }
  // 직접 올린 생활 사진(쿠팡 흰 배경 원문이 아닌 것)이 있으면 그 사진으로 영상 가능
  const lifestyleOriginal = originals.some((x) => x.source_type !== 'coupang');
  if (o.ai_video && imageModel.falExhausted()) {
    blockers.push({ code: 'PROVIDER_PAYMENT_REQUIRED', message: 'fal.ai 크레딧이 소진되어 AI 영상은 만들 수 없어요. (AI 이미지는 Gemini로 자동 전환되어 계속 만들 수 있어요)',
      alternatives: ['“AI 실사 영상”을 끄고 이미지로 진행하세요.', 'fal.ai를 충전한 뒤 운영자 관리에서 “fal.ai 다시 사용”을 누르세요.'] });
  }
  if (o.ai_video && !o.ai_image && !lifestyleOriginal) {
    blockers.push({ code: 'AI_IMAGE_REQUIRED', message: 'AI 영상은 AI 실사 이미지(생활 공간 사진)에서 시작해요. 흰 배경 상품 사진으로 만들면 배경이 갑자기 바뀌고 부자연스러워요.',
      alternatives: ['“AI 실사 이미지”도 함께 선택하세요.'] });
  }
  if (o.ai_video && a.real_video_required && !o.use_real_video) {
    warnings.push({ code: 'REAL_VIDEO_RECOMMENDED', message: '이 상품은 실제 작동 영상이 필요한 상품입니다. AI 영상은 외관 소개 장면으로만 제작되며 기능 시연은 생성하지 않습니다.' });
  }

  // 기준 이미지: AI 이미지 선택 + 검수 통과 시 AI 이미지 우선(실행 시 결정), 아니면 분석 추천 원본
  const refId = (a.reference_image_ids || []).find((id) => originals.some((x) => x.id === id)) || originals[0]?.id || null;

  let strategy = 'IMG';
  if (o.use_real_video && o.ai_video) strategy = 'C';
  else if (o.use_real_video) strategy = 'A';
  else if (o.ai_video) strategy = 'B';

  const aiTemplate = (o.ai_video || o.ai_image) ? chooseTemplate(o, a, true, warnings) : null;
  const realTemplate = templates.get(a.recommended_templates?.find((id) => ['demonstration', 'installation', 'interaction'].includes(id)) || 'demonstration');

  // ---- 모델 선택 + 장면 구성 + 비용 ----
  // 작업마다 이미지 모델 선택 가능 (활성 모델만), 없으면 기본(fal 소진 시 Gemini)
  const imgModel = o.image_model && m.image[o.image_model]?.enabled ? o.image_model : imageModel.effectiveImageModel();
  // ③④ 효과 컨셉은 가성비 모델(사람·장면 표현, 제작 1건 상한 안). fal 소진·비활성이면 기본 모델과 같게
  const effCfgId = prod.effect_image_model;
  const effModel = effCfgId && imageModel.usableModel(effCfgId) ? effCfgId : imgModel;
  const effDown = effCfgId && imageModel.isDown(effCfgId);
  if (o.ai_image && o.image_count > 2 && effDown) warnings.push({ code: 'MODEL_DOWN', message: `③④용 가성비 이미지 모델(${m.image[effCfgId]?.label || effCfgId})이 지금 공급자 쪽 오류로 일시 제외됐어요. 남은 한도 안에서 다른 모델로 만들고, 모자라면 장수를 줄여요.` });
  const aiImages = [];
  for (let i = 0; i < o.image_count; i++) {
    const tid = a.recommended_templates?.[i % Math.max(1, a.recommended_templates.length)] || aiTemplate?.id || 'hand_showcase';
    aiImages.push({ order: i + 1, model_id: i >= 2 ? effModel : imgModel, role: i === 0 ? 'hook' : i === 1 ? 'usage' : 'effect', template_id: templates.get(tid)?.prefers_real_video ? (aiTemplate?.id || 'hand_showcase') : tid,
      purpose: i === 0 ? '후킹 이미지' : i === 1 ? '실사용 느낌 사진' : `효과 컨셉 ${i - 1}` });
  }
  if (o.ai_image && !m.image[imgModel]?.enabled) blockers.push({ code: 'MODEL_DISABLED', message: '기본 이미지 생성 모델이 비활성화되어 있습니다.', alternatives: ['운영자 설정에서 이미지 모델을 활성화하세요.'] });

  const realVideo = realVideos[0];
  function scenesFor(aiOpt, finalKey) {
    // finalKey: main | real | ai
    const scenes = [];
    const realLen = realVideo?.duration ? Math.max(0, (realVideo.trim_end ?? realVideo.duration) - (realVideo.trim_start ?? Math.min(0.5, realVideo.duration * 0.05))) : 0;
    const realStart = realVideo ? (realVideo.trim_start ?? Math.min(0.5, (realVideo.duration || 0) * 0.05)) : 0;
    const addReal = (dur, purpose) => {
      let remaining = dur;
      let start = realStart;
      const src = realVideos.slice();
      while (remaining > 0.05 && src.length) {
        const v = src.shift();
        const vs = v === realVideo ? start : (v.trim_start ?? 0);
        const avail = Math.max(0, (v.trim_end ?? v.duration ?? 0) - vs);
        const take = Math.min(avail, remaining);
        if (take >= 1) {
          scenes.push({ type: 'real_video', duration: round(take), source_asset_id: v.id, start: round(vs), purpose, template_id: realTemplate?.id, action: '실제 상품 기능·사용 장면' });
          remaining -= take;
        }
        start = 0;
      }
      return round(dur - remaining);
    };
    const addMotion = (dur, motionIdx = 0) => {
      const pool = originals.filter((x) => x.id !== refId);
      const img = pool[motionIdx % Math.max(1, pool.length)] || originals[0];
      const motions = ['zoom_in', 'pan_lr', 'zoom_out', 'pan_ud'];
      scenes.push({ type: 'image_motion', duration: round(dur), source_asset_id: img?.id, motion: motions[motionIdx % motions.length], purpose: '상품 디테일 강조(이미지 모션 · 실제 작동 아님)' });
    };
    const addAi = (dur) => {
      // 저가 영상 모델은 손 표현이 불안정: 작동 영상이 필요한 상품은 손 없이 제품만, 나머지도 한 손 동작 하나만
      const noHands = a.real_video_required || /버튼|뚜껑|손잡이|시연|설치/.test(aiTemplate?.allowed_actions?.[0] || '');
      const action = noHands ? 'No people and no hands. The product rests naturally in its real use place; the camera slowly and smoothly pushes in toward the product. No operation or function is shown.'
        : (aiTemplate?.allowed_actions?.[0] ? `${aiTemplate.allowed_actions[0]} (one hand only)` : 'One hand gently picks up and shows the product (one hand only)');
      scenes.push({ type: 'ai_video', duration: round(dur), purpose: '상품 외관·분위기 소개', template_id: aiTemplate?.id, action, camera: noHands ? 'slow push-in' : (aiTemplate?.camera_config?.movement || 'fixed'), shared: true });
    };

    if (finalKey === 'real' || strategy === 'A') {
      const got = addReal(T, '핵심 기능·사용법');
      if (got < 5) {
        if (got > 0 && originals.length) {
          addMotion(5 - got);
          warnings.push({ code: 'REAL_VIDEO_SHORT', message: `실제 영상 길이(${got}초)가 5초 미만이어서 이미지 모션 ${round(5 - got)}초로 보완합니다.` });
        } else if (!blockers.some((x) => x.code === 'REAL_VIDEO_MISSING')) {
          blockers.push({ code: 'REAL_VIDEO_MISSING', message: '사용 가능한 실제 영상 길이가 부족합니다.', alternatives: ['더 긴 실제 영상을 추가하세요.'] });
        }
      }
      return scenes;
    }
    const gen = aiOpt?.gen_seconds || 0;
    if (strategy === 'C' && finalKey === 'main') {
      let aiUse = Math.min(gen, T - 2);
      let realUse = Math.max(T - aiUse, Math.ceil(T / 2));
      aiUse = T - realUse;
      if (aiUse < 2) { aiUse = 2; realUse = T - 2; }
      addAi(aiUse);
      const got = addReal(realUse, '핵심 기능·사용법');
      if (got < realUse - 0.05) {
        addMotion(realUse - got);
        warnings.push({ code: 'REAL_VIDEO_SHORT', message: `실제 영상이 ${got}초뿐이어서 남은 ${round(realUse - got)}초는 이미지 모션으로 채웁니다.` });
      }
      return scenes;
    }
    // AI 중심 (B / D, 또는 개별 제작의 AI 영상)
    const aiUse = Math.min(gen, T);
    addAi(aiUse);
    let rest = round(T - aiUse);
    let idx = 0;
    while (rest > 0.4 && originals.length) {
      const d = Math.min(rest, 5);
      addMotion(d, idx++);
      rest = round(rest - d);
    }
    return scenes;
  }

  let chosen = null;
  const tried = [];
  const geminiFor = (finals, aiOpt, landscape) => (o.ai_image ? o.image_count : 0) + finals + (landscape && aiOpt ? 1 : 0);
  const assemble = (vm) => {
    const aiOpt = vm ? budget.pickVideoOption(vm.cfg, strategy === 'C' ? Math.max(2, T - Math.ceil(T / 2)) : T) : null;
    const finals = [];
    if (wantsVideo) {
      if (strategy === 'C' && o.mix_mode === 'separate') {
        finals.push({ key: 'real', label: '기존 상품 영상', target_seconds: T, scenes: scenesFor(aiOpt, 'real') });
        finals.push({ key: 'ai', label: 'AI 실사 영상', target_seconds: T, scenes: scenesFor(aiOpt, 'ai') });
      } else {
        finals.push({ key: 'main', label: strategy === 'C' ? '혼합 편집 영상' : strategy === 'A' ? '기존 상품 영상' : 'AI 실사 영상', target_seconds: T, scenes: scenesFor(aiOpt, 'main') });
      }
    }
    const hasMotion = finals.some((f) => f.scenes.some((s) => s.type === 'image_motion'));
    const st = strategy === 'B' && hasMotion ? 'D' : strategy;
    const landscape = vm?.cfg.orientation === 'landscape';
    const est = budget.estimate({
      aiImages: aiImages.map((x) => ({ model_id: x.model_id })),
      aiVideos: vm && aiOpt ? [{ model_id: vm.id, option: aiOpt }] : [],
      geminiCalls: (o.ai_image || o.ai_video) ? geminiFor(finals.filter((f) => f.scenes.some((s) => s.type === 'ai_video')).length, aiOpt, landscape) : 0,
      needsFfmpeg: finals.length > 0,
      alreadySpentKrw,
      capKrw,
    });
    return { vm, aiOpt, finals, strategy: st, estimate: est };
  };

  if (o.ai_video) {
    const cands = videoModelCandidates(o);
    if (!cands.length) blockers.push({ code: 'MODEL_DISABLED', message: '사용 가능한 AI 영상 모델이 없습니다.', alternatives: ['운영자 설정에서 모델을 활성화하세요.'] });
    for (const vm of cands) {
      const r = assemble(vm);
      tried.push({ model_id: vm.id, label: vm.cfg.label, total_krw: r.estimate.total_krw, within_cap: r.estimate.within_cap });
      if (r.estimate.within_cap) { chosen = r; break; }
    }
    if (!chosen && o.quality === '720p' && o.auto_optimize) {
      const r480 = videoModelCandidates({ ...o, quality: '480p' }).map(assemble).find((r) => r.estimate.within_cap);
      if (r480) {
        chosen = r480;
        warnings.push({ code: 'AUTO_OPTIMIZED', message: '사전 허용한 비용 최적화에 따라 720p → 480p 로 변경했습니다.' });
      }
    }
    if (!chosen && cands.length) {
      chosen = assemble(cands[cands.length - 1]);
      blockers.push({ code: 'BUDGET_EXCEEDED', message: `예상 제작비 ${chosen.estimate.total_krw}원이 상한 ${chosen.estimate.cap_krw}원을 초과합니다.`, alternatives: _noAlt ? [] : alternatives(o, rawOptions, { ownerId, productId, analysisRow, alreadySpentKrw, capKrw }) });
    }
  } else {
    chosen = assemble(null);
    // 처음 만드는 장면의 비용은 제작 1건 상한(video_cap_krw) 안이 필수 (검수 불합격 재생성은 스레드 한도 안에서 따로). 사람 손이 나오는 ②의 사실감을 지키려고 먼저 장수를 줄인다:
    // ④ 빼기(효과 장면 1장) → ② 가성비 모델로 → ③ 빼기 (① 후킹은 고른 모델 유지)
    if (!chosen.estimate.within_cap && o.ai_image) {
      const steps = [
        () => (aiImages.length > 3 ? (aiImages.pop(), '효과 장면을 1장으로 줄였어요(②의 고품질 유지)') : null),
        () => (aiImages[1] && aiImages[1].model_id !== effModel ? ((aiImages[1] = { ...aiImages[1], model_id: effModel }), '② 실사용 사진을 가성비 모델로 바꿨어요') : null),
        () => (aiImages.length > 2 ? (aiImages.pop(), '효과 장면을 뺐어요') : null),
      ];
      for (const step of steps) {
        const label = step();
        if (!label) continue;
        o.image_count = aiImages.length;
        chosen = assemble(null);
        warnings.push({ code: 'AUTO_OPTIMIZED', message: `제작 1건 비용 상한(${chosen.estimate.cap_krw}원)에 맞추려고 ${label}.` });
        if (chosen.estimate.within_cap) break;
      }
    }
    if (!chosen.estimate.within_cap) blockers.push({ code: 'BUDGET_EXCEEDED', message: `예상 제작비 ${chosen.estimate.total_krw}원이 상한을 초과합니다.`, alternatives: _noAlt ? [] : alternatives(o, rawOptions, { ownerId, productId, analysisRow, alreadySpentKrw, capKrw }) });
  }
  if (chosen?.estimate.pricing_unverified.length && (o.ai_image || o.ai_video)) {
    blockers.push({ code: 'PRICING_UNVERIFIED', message: `가격 미확인: ${chosen.estimate.pricing_unverified.join(', ')}`, alternatives: ['운영자 관리 > AI 제작 설정에서 현재 공식 단가를 확인 후 “가격 확인됨”으로 저장하세요.'] });
  }

  const vmCfg = chosen?.vm?.cfg;
  return {
    version: 'plan-v1',
    options: o,
    target_seconds: wantsVideo ? T : null,
    strategy: chosen.strategy,
    strategy_label: STRATEGY_LABEL[chosen.strategy],
    template_id: aiTemplate?.id || null,
    template_name: aiTemplate?.name || null,
    reference_asset_id: refId,
    reference_policy: o.ai_image && o.ai_video ? 'AI 이미지가 동일성 검수를 통과하면 영상 기준 이미지로 우선 사용, 아니면 원본 기준 이미지' : '원본 기준 이미지',
    ai_images: aiImages,
    ai_video: chosen?.vm ? { model_id: chosen.vm.id, label: vmCfg.label, resolution: vmCfg.resolution, orientation: vmCfg.orientation, gen_seconds: round(chosen.aiOpt.gen_seconds), billed_seconds: round(chosen.aiOpt.billed_seconds), input: chosen.aiOpt.input, source_fps: vmCfg.fps } : null,
    finals: chosen.finals,
    output: { width: prod.output_width, height: prod.output_height, fps: prod.output_fps },
    estimate: chosen.estimate,
    models_tried: tried,
    warnings,
    blockers,
    composition_summary: summary(chosen.finals),
  };
}

function summary(finals) {
  return finals.map((f) => {
    const sum = (t) => round(f.scenes.filter((s) => s.type === t).reduce((x, s) => x + s.duration, 0));
    const parts = [];
    if (sum('real_video')) parts.push(`실제 영상 ${sum('real_video')}초`);
    if (sum('ai_video')) parts.push(`AI 영상 ${sum('ai_video')}초`);
    if (sum('image_motion')) parts.push(`이미지 모션 ${sum('image_motion')}초`);
    return `${f.label}: ${parts.join(' + ')} = 최종 ${round(f.scenes.reduce((x, s) => x + s.duration, 0))}초`;
  });
}

/** 예산 초과 시 대안 (비용 포함) */
function alternatives(o, raw, ctx) {
  const tries = [];
  if (o.ai_video && o.quality !== '480p') tries.push({ label: 'AI 영상 480p로 변경', patch: { quality: '480p' } });
  if (o.ai_image && o.image_count > 1) tries.push({ label: `AI 이미지 ${o.image_count - 1}장으로 감소`, patch: { image_count: o.image_count - 1 } });
  if (o.ai_image && o.ai_video) tries.push({ label: 'AI 이미지 생성 제외', patch: { ai_image: false } });
  if (o.ai_video && !o.use_real_video) tries.push({ label: '기존 영상과 AI 영상 혼합', patch: { use_real_video: true } });
  if (o.ai_video) tries.push({ label: '기존 이미지 + 이미지 모션만 사용(AI 영상 제외)', patch: { ai_video: false } });
  const out = [];
  for (const t of tries) {
    try {
      const p = build({ ...ctx, rawOptions: { ...raw, ...t.patch, auto_optimize: false }, _noAlt: true });
      out.push({ label: t.label, patch: t.patch, total_krw: p.estimate.total_krw, feasible: p.estimate.within_cap });
    } catch { /* 계산 불가 대안 생략 */ }
  }
  return out;
}

const round = (x) => Math.round(x * 100) / 100;

module.exports = { build, normalizeOptions, STRATEGY_LABEL, usableAssets };
