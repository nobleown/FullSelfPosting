'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../db');
const settings = require('../settings');
const assets = require('./assets');
const reeltitle = require('./reeltitle');
const reelhook = require('./reelhook');
const watermark = require('./watermark');
const { logError } = require('./logs');

/**
 * 공통 영상 타이틀 (사용자 요청 2026-12-16)
 * - 스레드·페이스북·인스타그램이 **같은 영상 하나**를 쓰고, 그 영상 위에 상품/후킹 타이틀이 **처음부터 끝까지** 보인다.
 *   (2026-12-15 에는 인스타그램 릴스에만 시작 1초 타이틀을 넣었다 → 이 파일이 그 자리를 넓혀 대신한다.)
 * - 타이틀을 넣은 사본은 media_assets 에 상품당 한 번만 만들어 두고(rights_note 로 찾음) 세 플랫폼이 같이 쓴다.
 *   같은 영상·같은 문구·같은 스타일이면 다시 인코딩하지 않는다 (다시 시도·재게시에도 그대로).
 * - 문구: 예약에 직접 쓴 것(publication_jobs.video_title, '' = 넣지 않음) → 인스타그램 예약에 직접 쓴 것
 *   → AI가 지은 후킹 타이틀(상품명 나열이면 건너뜀) → 인스타그램 본문 첫 줄(짧을 때) → 상품명
 * - 이모지는 영상 글꼴에 없어 뺀다 (reeltitle.clean → 네모 □ 방지). 너무 길면 reeltitle 이 2줄·24자로 줄인다.
 * - 워터마크가 켜져 있으면 그 글자 자리를 피해 자리를 고른다 (타이틀은 가운데, 워터마크는 모서리).
 * - 2026-12-18 사용자 요청: 스레드·인스타그램·페이스북 각각 타이틀을 넣을지 따로 정한다
 *   (publication_jobs.video_title_platforms, 값이 없으면 셋 다 넣음). 끈 플랫폼은 타이틀 없이
 *   BGM 만 입힌 사본(또는 BGM 도 없으면 원본 영상)으로 게시한다.
 */
const TAG = '공통 영상 타이틀';   // rights_note 앞부분 (만들어 둔 사본 찾기)
const V = 'v2';                  // 필터·문구 규칙이 바뀌면 올린다 (v2: 원래 소리 유지 — 예전 무음 타이틀 사본 재사용 방지)
/** 영상 타이틀을 넣는 플랫폼 (영상 타이틀을 쓰는 순서와 같은 순서) */
const PLATFORMS = ['threads', 'instagram', 'facebook'];

const jobOf = (job) => (job && typeof job === 'object' ? job : db.one('SELECT * FROM publication_jobs WHERE id = ?', Number(job)));
const productOf = (job) => (job?.product_id ? db.one('SELECT id, title, draft, matched_candidate_id FROM products WHERE id = ?', job.product_id) : null);

/**
 * 플랫폼별 타이틀 사용 여부 { threads, instagram, facebook }
 * 예약에 남긴 값이 없으면 예전처럼 셋 다 true — 다만 직접 쓴 타이틀이 ''인 예전 예약은
 * "타이틀 없이 올리기"로 남긴 것이라 셋 다 false (2026-12-18 이전 동작 그대로).
 */
function platformsOf(job) {
  const j = job && typeof job === 'object' ? job : jobOf(job);
  const raw = j?.video_title_platforms;
  if (raw == null) {
    const off = typeof j?.video_title === 'string' && j.video_title === '';
    return { threads: !off, instagram: !off, facebook: !off };
  }
  const o = typeof raw === 'string' ? db.J(raw, {}) : raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const p of PLATFORMS) out[p] = o[p] !== false;
  return out;
}
/** 보내온 값을 저장용 { threads, instagram, facebook } 으로 — 보내지 않았으면 null (바꾸지 않음) */
function flagsPatch(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  for (const p of PLATFORMS) out[p] = v[p] !== false;
  return out;
}
/** 상품 이름 (쿠팡 상품명 → 상품 제목) */
function productName(p) {
  if (!p) return '';
  const cand = p.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  return String(cand?.name || p.title || '').replace(/\s+/g, ' ').trim();
}

/**
 * 넣을 타이틀 { title, source }: 직접 쓴 것('' = 넣지 않음, 'manual') → AI 후킹('ai') → 본문 첫 줄('caption') → 상품명('name')
 * ig: 인스타그램 예약 줄(platform_posts) — 직접 쓴 타이틀·본문이 있으면 그것을 먼저 본다.
 * platform: 이 플랫폼에 타이틀을 넣는지 (2026-12-18). 끈 플랫폼은 ''(source 'off') → 타이틀 사본 없이 게시.
 * 본문 첫 줄은 인스타그램 본문(더보기 전에 보이는 후킹 줄)을 먼저 보고, 인스타그램 글이 없을 때만 Threads 본문을 본다.
 */
function info(job, { ig = null, platform = null } = {}) {
  const j = jobOf(job);
  if (!j) return { title: '', source: 'none' };
  if (platform && !platformsOf(j)[platform]) return { title: '', source: 'off' }; // 이 플랫폼은 타이틀 없이
  if (typeof j.video_title === 'string') return { title: reeltitle.clean(j.video_title), source: 'manual' };
  if (ig && typeof ig.video_title === 'string') return { title: reeltitle.clean(ig.video_title), source: 'manual' };
  const p = productOf(j);
  const d = db.J(p?.draft, {});
  const name = productName(p);
  const ai = reeltitle.clean(d.ig?.reel_title || d.ig?.parts?.reel_title || '');
  if (ai && !reelhook.nameLike(ai, name)) return { title: ai, source: 'ai' };
  const pub = settings.getSection('publishing');
  const igCap = ig && typeof ig.caption === 'string' ? ig.caption : db.one("SELECT caption FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", j.id)?.caption ?? null;
  const cap = reeltitle.fromCaption(igCap ?? j.post_text, [pub.disclosure_text, pub.ai_label_text]);
  if (cap) return { title: cap, source: 'caption' };
  const fromName = reeltitle.fromName(name);
  return { title: fromName, source: fromName ? 'name' : 'none' };
}

/** 타이틀 스타일: 인스타그램 계정에 마지막으로 쓴 것 → 예약에 고른 것 → 인스타그램 예약에 고른 것 */
function styleFor(job, { ig = null } = {}) {
  const j = jobOf(job) || {};
  const acct = ig?.account_id ? db.one('SELECT settings FROM social_accounts WHERE id = ?', ig.account_id) : null;
  const base = reeltitle.style(db.J(acct?.settings, {}).reel_title_style);
  const jobStyle = j.video_title_style ? reeltitle.style(j.video_title_style, base) : base;
  return ig?.video_title_style ? reeltitle.style(ig.video_title_style, jobStyle) : jobStyle;
}

/** 이 예약의 공통 타이틀 { title, source, style } (title 이 '' 이면 넣지 않음) */
function plan(job, opts = {}) {
  return { ...info(job, opts), style: styleFor(job, opts) };
}

/**
 * 피해야 할 자리 (워터마크 글자 상자). 워터마크가 꺼져 있으면 null.
 * auto 는 네 모서리 중 하나에 그려지므로 네 자리를 모두 피한다 (타이틀은 가운데로).
 */
function avoidRects(ownerId, w, h) {
  if (!w || !h) return null;
  const wm = watermark.get(ownerId);
  if (!wm.enabled || !wm.text) return null;
  const spots = wm.position === 'auto' ? watermark.AUTO_CANDIDATES : [wm.position];
  return spots.map((p) => watermark.layout(p, wm.text, wm.size, w, h).box).filter(Boolean);
}

/** media_asset_ids: DB 에는 JSON 문자열, 화면으로 보낸 것(decorate)은 배열 — 둘 다 받는다 */
const idsOf = (v) => (Array.isArray(v) ? v : db.J(v, [])).map(Number).filter(Boolean);

/** 플랫폼별 게시 미디어 — 영상이 있으면 영상 1 + 사진 1 (인스타그램은 영상만), 없으면 사진들 (인스타그램 최대 10장) */
function mediaPlan(job, { videoId = null } = {}) {
  const ids = idsOf(job?.media_asset_ids);
  const rows = ids.map((id) => db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id)).filter(Boolean);
  const video = rows.find((a) => a.asset_type === 'video');
  const images = rows.filter((a) => a.asset_type === 'image');
  const vid = video ? videoId || video.id : null;
  const first = images[0]?.id || null;
  return {
    video: video?.id || null, image: first, video_post: vid,
    threads: vid ? [vid, ...(first ? [first] : [])] : images.map((a) => a.id),
    instagram: vid ? [vid] : images.slice(0, 10).map((a) => a.id),
    facebook: vid ? [vid, ...(first ? [first] : [])] : images.slice(0, 10).map((a) => a.id),
  };
}

const inflight = new Map(); // 같은 사본을 두 플랫폼이 동시에 만들지 않게 (인코딩 한 번)
/**
 * 타이틀을 넣은 공통 영상 사본 (영상 내내). 이미 만든 것이 있으면 그것.
 * 반환 { id, title, style, made, font, pos_used } · 타이틀이 없으면 null
 */
async function ensure(job, video, { title, style } = {}) {
  const j = jobOf(job);
  const t = reeltitle.clean(title ?? '');
  if (!j || !video || !t) return null;
  const st = reeltitle.style(style);
  const src = db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', video.id || video);
  if (!src || src.asset_type !== 'video') return null;
  // 원래 소리는 그대로 둔다 (2026-12-19): 타이틀 사본도 원래 소리를 유지하고,
  // 무음 체크한 예약만 publishVideo 에서 무음 사본으로 바꾼다
  const fresh = db.one('SELECT * FROM media_assets WHERE id = ?', src.id);
  const key = crypto.createHash('sha256').update(`${t}\u0000${reeltitle.styleKey(st)}\u0000${V}`).digest('hex').slice(0, 10);
  const tag = `소재 #${src.id}(${String(fresh.file_hash || '').slice(0, 8)}) ${TAG} ${key}`;
  const have = db.one("SELECT * FROM media_assets WHERE product_id IS ? AND asset_type = 'video' AND deleted_at IS NULL AND rights_note LIKE ? ORDER BY id DESC LIMIT 1", src.product_id, `${tag}%`);
  if (have) return { id: have.id, title: t, style: st, made: false };
  if (inflight.has(tag)) return inflight.get(tag);
  const p = (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-title-'));
    try {
      const out = path.join(dir, 'titled.mp4');
      const w = Number(fresh.width) || 0;
      const h = Number(fresh.height) || 0;
      const made = await reeltitle.apply(assets.absPath(fresh.storage_key), out, t, st,
        { width: w || undefined, height: h || undefined, hold: true, avoid: avoidRects(j.owner_id, w, h) });
      if (!made) return null;
      const saved = await assets.saveBuffer({
        ownerId: j.owner_id, productId: fresh.product_id, filePath: out, kind: fresh.kind || 'original_video',
        sourceType: fresh.source_type, sourceUrl: fresh.source_url, rights: fresh.rights_status,
        rightsNote: `${tag} "${t.replace(/\n/g, ' ')}" [${reeltitle.styleKey(st)}${made.pos_used !== st.pos ? `→${made.pos_used}` : ''}${made.font === 'fallback' ? ' 나눔글꼴' : ''}]${fresh.rights_note ? ` (원본: ${String(fresh.rights_note).slice(0, 120)})` : ''}`,
        aiGenerated: !!fresh.ai_generated, model: fresh.generation_model || null, allowDuplicate: true,
      });
      db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ? AND is_cover = 0', saved.id);
      console.log(`[publish] 공통 영상 타이틀 사본 #${saved.id} (소재 #${fresh.id}, 영상 내내, ${reeltitle.styleKey(st)}${made.pos_used !== st.pos ? ` · 겹침 피해 ${made.pos_used}` : ''}${made.font === 'fallback' ? ', 나눔 글꼴' : ''}): ${t.replace(/\n/g, ' / ')}`);
      return { id: saved.id, title: t, style: st, made: true, font: made.font, pos_used: made.pos_used };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  })().finally(() => inflight.delete(tag));
  inflight.set(tag, p);
  return p;
}

/** 이 예약의 타이틀을 넣은 영상 (없으면 null). ig: 인스타그램 예약 줄 · platform: 그 플랫폼에 타이틀을 넣는지 */
async function videoFor(job, video, { ig = null, platform = null } = {}) {
  const j = jobOf(job);
  if (!j || !video) return null;
  const p = plan(j, { ig, platform });
  if (!p.title) return null;
  return ensure(j, video, p);
}

/**
 * 게시에 나갈 최종 공통 영상: 타이틀 사본(있으면) + BGM(등록된 곡이 있으면).
 * 타이틀이 없어도 BGM 은 깔린다. BGM 을 만들지 못해도 타이틀/원본으로 게시는 그대로 (게시를 막지 않음).
 * platform 이 있고 그 플랫폼 타이틀을 껐으면 타이틀 없이(BGM 만) 나간다 (2026-12-18).
 * 소리 정책 (2026-12-19): 기본은 원래 소리 유지(+BGM 믹싱). 예약에서 '무음'을 체크하면
 * 원래 소리도 BGM 도 없이 무음 사본으로 게시한다 (원본 자산은 바꾸지 않음).
 * 반환 { id, title, style, bgm, mute } · 영상이 없으면 null
 */
async function publishVideo(job, video, { ig = null, platform = null } = {}) {
  const j = jobOf(job);
  if (!j || !video) return null;
  let base = Number(video.id ?? video);
  let titled = null;
  const p = plan(j, { ig, platform });
  if (p.title) {
    const v = await ensure(j, video, p);
    if (v) { titled = v; base = v.id; }
  }
  if (j.mute) {
    // 무음 체크: BGM 은 넣지 않고 무음 사본으로 (만들지 못하면 오류를 올려 게시를 멈춘다 — 소리 있는 영상이 나가면 안 됨)
    const muted = await assets.mutedCopy(base);
    return { id: muted.id, title: titled?.title || '', style: titled?.style || null, bgm: null, mute: true };
  }
  let mixed = null;
  try {
    mixed = await require('./bgm').ensure(j, base);
  } catch (e) {
    logError(j.owner_id, 'publish', e, { publication_id: j.id, step: 'bgm' });
  }
  return {
    id: mixed?.id || base,
    title: titled?.title || '', style: titled?.style || null,
    bgm: mixed?.track ? { id: mixed.track.id, title: mixed.track.title, mood: mixed.track.mood } : null,
    mute: false,
  };
}

/** 게시할 미디어 (타이틀 사본 포함). 타이틀을 만들지 못해도 원본으로 게시는 그대로 */
async function mediaFor(job, opts = {}) {
  const base = mediaPlan(job);
  if (!base.video) return base;
  let vid = base.video;
  try {
    const v = await publishVideo(job, db.one('SELECT * FROM media_assets WHERE id = ?', base.video), opts);
    if (v) vid = v.id;
  } catch (e) {
    logError(job.owner_id, 'publish', e, { publication_id: job.id, step: 'video_title' });
  }
  return mediaPlan(job, { videoId: vid });
}

/**
 * 게시 몇 시간 전에 미리 만든다 (작업 루프, 한 번에 하나) — 게시 순간에 인코딩을 기다리지 않게.
 * 영상이 있는 예약만. 플랫폼별 타이틀 ON/OFF (2026-12-18)에 따라 실제로 필요한 사본만 만든다:
 *  - 타이틀을 켠 플랫폼의 문구·스타일 조합마다 타이틀 사본 1개 (같은 조합은 하나로 — 인코딩 중복 없음)
 *  - 타이틀을 끈 플랫폼이 있으면 타이틀 없는 원본에 BGM 만 입힌 사본 1개
 * 타이틀이 상품명이 될 참이면 후킹 타이틀을 한 번 추천받는다.
 */
async function prepare({ hours = 6, limit = 1 } = {}) {
  const until = new Date(Date.now() + hours * 3600000).toISOString();
  const jobs = db.all("SELECT * FROM publication_jobs WHERE publication_status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at LIMIT 20", until);
  let made = 0;
  for (const j of jobs) {
    if (made >= limit) break;
    const ids = db.J(j.media_asset_ids, []).map(Number);
    const video = ids.map((id) => db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id)).find((a) => a?.asset_type === 'video');
    if (!video) continue;
    // 이 예약을 실제로 올리는 플랫폼 (Threads 는 늘 · 인스타그램·페이스북은 예약 줄이 있을 때)
    const targets = ['threads', ...db.all("SELECT platform FROM platform_posts WHERE publication_id = ? AND platform IN ('instagram','facebook') AND status != 'cancelled'", j.id).map((r) => r.platform)];
    const planAll = () => {
      const job = db.one('SELECT * FROM publication_jobs WHERE id = ?', j.id); // 후킹 타이틀 추천 뒤 값으로 다시
      const ig = targets.includes('instagram') ? db.one("SELECT * FROM platform_posts WHERE publication_id = ? AND platform = 'instagram'", j.id) : null;
      return PLATFORMS.filter((p) => targets.includes(p)).map((platform) => ({ platform, ...plan(job, { platform, ig: platform === 'instagram' ? ig : null }) }));
    };
    let plans = planAll();
    if (plans.some((p) => p.source === 'name')) {
      try { await reelhook.ensureFor(j); } catch (e) { logError(j.owner_id, 'publish', e, { publication_id: j.id, step: 'video_title_hook' }); }
      plans = planAll();
    }
    let changed = false;
    // 게시에 나갈 바탕 영상들: 타이틀 사본(플랫폼별 문구·스타일마다 1개) + 타이틀 없는 원본(끈 플랫폼이 있을 때만)
    const bases = new Map();
    const seen = new Set();
    for (const p of plans) {
      if (!p.title) { bases.set(video.id, { id: video.id }); continue; }
      const key = `${p.title}\u0000${reeltitle.styleKey(p.style)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let v = null;
      try { v = await ensure(j, video, p); } catch (e) { logError(j.owner_id, 'publish', e, { publication_id: j.id, step: 'video_title' }); }
      if (v) { bases.set(v.id, { id: v.id }); changed = changed || !!v.made; } else bases.set(video.id, { id: video.id });
    }
    if (!bases.size) bases.set(video.id, { id: video.id }); // 타이틀이 아예 없을 때 (다 꺼 둔 예약)
    for (const base of bases.values()) {
      let b = null;
      if (j.mute) {
        // 무음 체크한 예약은 BGM 대신 무음 사본을 미리 만든다
        try { b = await assets.mutedCopy(base.id); } catch (e) { logError(j.owner_id, 'publish', e, { publication_id: j.id, step: 'mute' }); }
      } else {
        try { b = await require('./bgm').ensure(j, base); } catch (e) { logError(j.owner_id, 'publish', e, { publication_id: j.id, step: 'bgm' }); }
      }
      changed = changed || !!b?.made;
      // 게시 정각의 Threads·Facebook 인코딩(thumb_sec 앞프레임 사본)도 미리 만들어 둔다
      try { const lead = await require('./thumblead').ensureInfo(j, b ? { id: b.id } : base, video); changed = changed || !!lead?.made; } catch (e) { logError(j.owner_id, 'publish', e, { publication_id: j.id, step: 'thumb_lead' }); }
    }
    if (changed) made++;
  }
  return made;
}

module.exports = { TAG, V, PLATFORMS, platformsOf, flagsPatch, info, styleFor, plan, avoidRects, mediaPlan, idsOf, ensure, videoFor, publishVideo, mediaFor, prepare, productName };
