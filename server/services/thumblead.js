'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../db');
const assets = require('./assets');
const ffmpeg = require('./ffmpeg');
const { logError } = require('./logs');

/**
 * 영상 첫 썸네일 시점(thumb_sec)을 Threads·Facebook 에도 반영 (2026-12-16 사용자 요청).
 * 두 플랫폼 API 는 thumb_offset 을 지원하지 않으므로, 발행용 영상(타이틀·BGM 사본)의
 * 지정 시점(thumb_sec) 정지 프레임을 약 0.12초 영상 맨 앞에 붙인 사본을 만들어 쓴다.
 * → 첫 썸네일은 그 장면으로 보이고 재생은 곧바로 처음(0초)부터 이어진다.
 * 인스타그램은 원본 타임라인 그대로 두고 thumb_offset(밀리초)을 넘긴다 (crosspost.igPublish).
 * 옵션: 상품 options.thumb_lead === false 이면 이 앞프레임 사본을 쓰지 않는다 (기본 켜짐).
 */
const TAG = '공통 영상 썸네일 앞프레임';
const HOLD = 0.12;
const V = 'v1';

function enabled(job) {
  const pid = job?.product_id || null;
  if (!pid) return true;
  const row = db.one('SELECT options FROM products WHERE id = ?', pid);
  return db.J(row?.options, {}).thumb_lead !== false;
}

/** 앞프레임을 붙일지: thumb_sec > 0 이고 옵션이 켜져 있을 때 { sec, hold }, 아니면 null */
function wanted(job, original) {
  const sec = Number(original?.thumb_sec);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  if (!enabled(job)) return null;
  return { sec, hold: HOLD };
}

const inflight = new Map();

/**
 * Threads·Facebook 발행용 영상 사본. 이미 만든 것이 있으면 재사용.
 * 반환: { id, made } (새로 만들었으면 made: true) · 앞프레임을 붙이지 않으면 null
 */
async function ensureInfo(job, video, original) {
  const want = wanted(job, original);
  if (!want) return null;
  const src = db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', Number(video?.id ?? video));
  if (!src || src.asset_type !== 'video') return null;
  const dur = Number(src.duration) || Number(original?.duration) || 0;
  const sec = Math.max(0, Math.min(want.sec, dur > 0.2 ? dur - 0.1 : want.sec));
  const secKey = sec.toFixed(2);
  const key = crypto.createHash('sha256').update([src.id, String(src.file_hash || ''), secKey, HOLD, V].join('|')).digest('hex').slice(0, 10);
  const tag = `소재 #${src.id}(${String(src.file_hash || '').slice(0, 8)}) ${TAG} ${key}`;
  const have = db.one("SELECT * FROM media_assets WHERE product_id IS ? AND asset_type = 'video' AND deleted_at IS NULL AND rights_note LIKE ? ORDER BY id DESC LIMIT 1", src.product_id, `${tag}%`);
  if (have) return { id: have.id, made: false };
  if (inflight.has(tag)) return inflight.get(tag);
  const p = (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-thumblead-'));
    try {
      const out = path.join(dir, 'lead.mp4');
      const made = await ffmpeg.prependFrame(assets.absPath(src.storage_key), out, { atSec: sec, hold: HOLD });
      const saved = await assets.saveBuffer({
        ownerId: src.owner_id || job?.owner_id, productId: src.product_id, filePath: out, kind: src.kind || 'original_video',
        sourceType: 'thumb_lead', sourceUrl: src.source_url, rights: src.rights_status,
        rightsNote: `${tag} (${made.at.toFixed(2)}초 장면 ${made.hold}초 앞고정)${src.rights_note ? ` (원본: ${String(src.rights_note).slice(0, 120)})` : ''}`,
        aiGenerated: !!src.ai_generated, model: src.generation_model || null, allowDuplicate: true, keepAudio: true,
      });
      db.run('UPDATE media_assets SET include_in_post = 0, is_cover = 0, audio = ? WHERE id = ?', src.audio === 'bgm' ? 'bgm' : 'silent', saved.id);
      console.log(`[publish] 썸네일 앞프레임 영상 사본 #${saved.id} (소재 #${src.id}, ${made.at.toFixed(2)}초 장면 ${HOLD}초 앞고정)`);
      return { id: saved.id, made: true };
    } catch (e) {
      logError(job?.owner_id || src.owner_id, 'publish', e, { product_id: src.product_id, step: 'thumb_lead' });
      return null;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })().finally(() => inflight.delete(tag));
  inflight.set(tag, p);
  return p;
}

/** 발행용 영상 소재 id (앞프레임을 붙이지 않으면 null) — 이미 만든 사본이면 재사용 */
async function ensure(job, video, original) {
  const r = await ensureInfo(job, video, original);
  return r ? r.id : null;
}

module.exports = { TAG, HOLD, V, enabled, wanted, ensure, ensureInfo };
