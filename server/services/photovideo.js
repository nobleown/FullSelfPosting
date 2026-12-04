'use strict';
/**
 * 사진 움직임 영상: 이미 합격(또는 직접 승인)한 이미지만 이어 붙이고 카메라 움직임(확대·이동)과 부드러운 전환만 준다.
 *
 * 왜: AI 영상 모델은 매 프레임 상품을 다시 그려서 모양·색·화면 숫자가 바뀌고 손이 틀어진다(12:00 → 12:13 등).
 * 검수를 아무리 엄격히 해도 불합격 → 재시도가 반복되면 발행까지 가지 못한다.
 * 이 영상은 새로 그리는 장면이 하나도 없어서 이미지 검수를 통과한 내용 그대로이고, 비용 0원·몇 초면 끝난다.
 * AI 영상이 불합격하면 자동으로 이 영상을 대신 만들어, 어떤 경우에도 발행할 영상이 남게 한다.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../db');
const assets = require('./assets');
const ffmpeg = require('./ffmpeg');
const settings = require('../settings');
const products = require('./products');
const { AppError } = require('../errors');
const { logError } = require('./logs');

const MAX_IMAGES = 4;
const FADE = 0.4;
const MOTIONS = ['zoom_in', 'pan_lr', 'zoom_out', 'pan_ud'];
/** 장당 길이: 전체 약 6~9초 (스레드 영상으로 지루하지 않은 길이) */
const PER = { 1: 6, 2: 3.8, 3: 3.2, 4: 2.7 };

/** 영상에 쓸 수 있는 이미지인지: AI 이미지는 검수 합격·직접 승인만, 원본은 게시 가능한 권리만 (참고용 사진 제외) */
function usable(a) {
  if (!a || a.deleted_at || a.asset_type !== 'image') return false;
  if (a.kind === 'ai_image') return ['pass', 'approved'].includes(a.validation_status);
  if (a.kind === 'original_image') return assets.USABLE_RIGHTS.includes(a.rights_status) && a.source_type !== 'usage_ref' && a.validation_status !== 'fail';
  return false;
}

/** 기본 순서: 게시에 넣은 이미지(순서대로) → 없으면 합격한 AI 이미지 최신순 */
function pickImages(ownerId, productId, assetIds = null) {
  const all = db.all("SELECT * FROM media_assets WHERE product_id = ? AND owner_id = ? AND asset_type = 'image' AND deleted_at IS NULL ORDER BY sort_order, id", productId, ownerId);
  if (assetIds?.length) {
    const byId = new Map(all.map((a) => [a.id, a]));
    const picked = assetIds.map(Number).map((id) => byId.get(id)).filter(Boolean);
    const bad = picked.filter((a) => !usable(a));
    if (bad.length) throw new AppError('QA_FAILED', { message: `검수를 통과하지 않은 이미지(#${bad.map((a) => a.id).join(', #')})는 영상에 넣을 수 없어요.`, hint: '합격했거나 직접 승인한 이미지만 골라 주세요.' });
    return picked.slice(0, MAX_IMAGES);
  }
  const inPost = all.filter((a) => a.include_in_post && usable(a));
  const list = inPost.length ? inPost : all.filter((a) => a.kind === 'ai_image' && usable(a)).reverse();
  return list.slice(0, MAX_IMAGES);
}

/** 여러 클립을 부드럽게(페이드) 이어 붙인다. durations: 각 클립 길이(초) */
async function xfadeConcat(clips, out, durations, fade = FADE) {
  if (clips.length === 1) { fs.copyFileSync(clips[0], out); return out; }
  const parts = [];
  let offset = 0;
  let prev = '[0:v]';
  for (let i = 1; i < clips.length; i++) {
    offset += durations[i - 1] - fade;
    const tag = i === clips.length - 1 ? '[v]' : `[x${i}]`;
    parts.push(`${prev}[${i}:v]xfade=transition=fade:duration=${fade}:offset=${offset.toFixed(3)}${tag}`);
    prev = tag;
  }
  await ffmpeg.ff([...clips.flatMap((c) => ['-i', c]), '-filter_complex', `${parts.join(';')};[v]format=yuv420p[o]`, '-map', '[o]', ...ffmpeg.ENC, out]);
  return out;
}

/**
 * 사진 움직임 영상을 만들어 최종 영상으로 저장한다 (검수 합격 처리, 게시에 포함).
 * @returns {{ asset, sources: number[], seconds: number, watermark: object|null }}
 */
async function make(ownerId, productId, { assetIds = null, first = null, jobId = null, reason = 'manual' } = {}) {
  products.getOwned(productId, ownerId);
  let imgs = pickImages(ownerId, productId, assetIds);
  // 고른 이미지를 맨 앞에 (그 이미지가 합격·승인 상태일 때만)
  if (first && !assetIds?.length) {
    const f = db.one('SELECT * FROM media_assets WHERE id = ? AND product_id = ? AND owner_id = ?', Number(first), productId, ownerId);
    if (usable(f)) imgs = [f, ...imgs.filter((a) => a.id !== f.id)].slice(0, MAX_IMAGES);
  }
  if (!imgs.length) throw new AppError('ASSETS_INSUFFICIENT', { message: '영상으로 만들 합격 이미지가 없어요.', hint: '이미지 검수를 통과했거나 직접 승인한 이미지가 1장 이상 있어야 해요.' });
  const prod = settings.getSection('production');
  const out = { w: prod.output_width, h: prod.output_height, fps: prod.output_fps };
  const per = PER[imgs.length] || 2.7;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ta-photo${productId}-`));
  try {
    const clips = [];
    for (const [i, a] of imgs.entries()) {
      const clip = path.join(tmp, `p${i}.mp4`);
      await ffmpeg.imageMotion(assets.absPath(a.storage_key), clip, { w: out.w, h: out.h, fps: out.fps, duration: per, motion: MOTIONS[i % MOTIONS.length] });
      clips.push(clip);
    }
    const final = path.join(tmp, 'final.mp4');
    await xfadeConcat(clips, final, clips.map(() => per));
    let wmInfo = null;
    const watermark = require('./watermark');
    const wm = watermark.get(ownerId);
    if (wm.enabled && wm.text) {
      const marked = path.join(tmp, 'final_wm.mp4');
      try { wmInfo = await watermark.apply(final, marked, wm, { width: out.w, height: out.h }); fs.renameSync(marked, final); } catch (e) { wmInfo = { error: e.message, text: wm.text }; logError(ownerId, 'watermark', e, { product_id: productId, step: 'photo_video' }); }
    }
    const info = await ffmpeg.probe(final);
    const v = ffmpeg.validateOutputSpec(info, { minSeconds: 4.9 });
    if (!v.ok) throw new AppError('FILE_CORRUPT', { detail: v.issues.join(', ') });
    const anyAi = imgs.some((a) => a.ai_generated);
    const saved = await assets.saveBuffer({ ownerId, productId, buffer: fs.readFileSync(final), kind: 'final_video', sourceType: 'edit',
      rights: anyAi ? 'ai_from_verified' : (imgs[0].rights_status || 'owned'),
      rightsNote: `사진 움직임 영상 · 합격 이미지 ${imgs.length}장(#${imgs.map((a) => a.id).join(', #')})로만 만듦, 새로 그린 장면 없음`,
      aiGenerated: anyAi, model: 'photo-motion', jobId, allowDuplicate: true });
    // 모든 프레임이 이미 검수를 통과한 이미지 그대로라 다시 검수하지 않음 (비용 0원)
    require('./review').storeDerived(saved.id, { sources: imgs.map((a) => a.id), seconds: info.duration, reason, watermark: wmInfo });
    db.run('UPDATE media_assets SET include_in_post = 1, duration = COALESCE(duration, ?) WHERE id = ?', info.duration, saved.id);
    return { asset: assets.decorate(db.one('SELECT * FROM media_assets WHERE id = ?', saved.id)), sources: imgs.map((a) => a.id), seconds: Math.round(info.duration * 10) / 10, watermark: wmInfo };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { make, pickImages, usable, xfadeConcat, PER, MAX_IMAGES };
