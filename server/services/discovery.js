'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const tikhub = require('../providers/tikhub');
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * 상품 발굴: 검색어 없이 "반응 신호"로 유니크·트렌드·니즈·관심이 높은 상품을 매일 고른다.
 *
 *  1단계 (국내 신호)
 *   - 큐레이터 계정 추적: 상품 글로 큰 반응을 얻은 Threads·Instagram 계정을 자동으로 모아 새 글을 계속 확인한다.
 *     → 검색어에 걸리지 않는 새 상품도 잡히고, 계정마다 "평소 반응"이 있어 평소보다 터진 글을 구분할 수 있다.
 *   - 같은 상품을 소개한 글들을 AI(사진+본문)로 하나의 상품으로 묶는다.
 *   - 댓글에서 구매 문의("어디서 사요", "링크")를 세어 실제 니즈를 확인한다.
 *  2단계 (해외 선행 신호)
 *   - 도우인(좋아요순 검색, 저팔로워 급상승 순위)·샤오홍슈에서 먼저 뜬 생활용품을 함께 모은다.
 *     국내보다 먼저 유행한 상품은 트렌드 점수를 더 받는다.
 *
 *  점수 (각 0~100)
 *   관심(interest): 그 계정 평소 반응 대비 몇 배 터졌는지 + 반응 크기
 *   니즈(needs)   : 구매 문의 댓글 비율 (댓글 확인 전에는 댓글/좋아요·저장/좋아요 비율로 추정)
 *   트렌드(trend) : 최근 7일 소개 계정 수·증가세·최신성·해외 선행·반응 속도
 *   유니크(unique): AI 신규성 판단 + 국내 포화도(소개 계정이 적을수록 높음) − 흔한 상품·쿠팡 베스트 감점
 *  네 점수가 모두 기준 이상이고 아직 포화되지 않은 상품을 "조건 충족"으로 표시하고,
 *  쿠팡에서 같은 상품이 확인된 것만 하루 추천 목록(기본 10개 이상)에 올린다.
 */
const DAY = 86400000;
const KR = ['threads', 'instagram'];
const OVERSEAS = ['douyin', 'xiaohongshu'];
const PLATFORM_LABEL = { threads: 'Threads', instagram: 'Instagram', douyin: '도우인', xiaohongshu: '샤오홍슈' };
const iso = (ms) => new Date(ms).toISOString();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ms = (t) => (t ? Date.parse(t) : NaN);
/** 한국 날짜 (YYYY-MM-DD) */
const kstDate = (t = Date.now()) => new Date(t + 9 * 3600000).toISOString().slice(0, 10);
/** 상품명 묶음 키: 소문자, 공백·기호 제거 */
const nameKey = (s) => String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '').slice(0, 80);
/** 반응 점수: 좋아요 + 댓글·리포스트·공유·저장 가중 */
const eng = (p) => (p.like_count || 0) + 3 * (p.reply_count || 0) + 4 * (p.repost_count || 0) + 2 * (p.share_count || 0) + 2 * (p.save_count || 0);
const median = (arr) => {
  const a = arr.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

// ---------- 저장소 (settings 표를 키-값으로 사용) ----------
function kvGet(key, fallback = null) {
  const row = db.one('SELECT value FROM settings WHERE key = ?', key);
  return row ? db.J(row.value, fallback) : fallback;
}
function kvSet(key, value) {
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, db.S(value), db.now());
}

// ---------- 회원별 설정 ----------
const OWNER_DEFAULT = { sources: { threads: true, instagram: true, douyin: true, xiaohongshu: true } };
function getOwnerSettings(ownerId) {
  const v = kvGet(`discovery:${ownerId}`, {});
  return { sources: { ...OWNER_DEFAULT.sources, ...(v.sources || {}) } };
}
function saveOwnerSettings(ownerId, body = {}) {
  const cur = getOwnerSettings(ownerId);
  const src = { ...cur.sources };
  for (const k of [...KR, ...OVERSEAS]) if (body.sources && typeof body.sources[k] === 'boolean') src[k] = body.sources[k];
  if (!Object.values(src).some(Boolean)) throw new AppError('VALIDATION', { message: '발굴할 곳을 하나 이상 선택하세요.', fields: ['sources'] });
  kvSet(`discovery:${ownerId}`, { sources: src });
  // 국내 키워드 수집(Threads·Instagram)도 같은 선택을 따르게 한다
  const kr = KR.filter((k) => src[k]);
  if (kr.length) {
    const collector = require('./collector');
    try { collector.saveFilter(ownerId, { ...collector.getFilter(ownerId), sources: kr }); } catch { /* 필터 저장 실패는 발굴 설정에 영향 없음 */ }
  }
  return getOwnerSettings(ownerId);
}

// ---------- 1) 추적 계정 ----------
/** 이미 모은 상품 글 중 반응이 컸던 계정을 추적 목록에 자동 추가 (직접 지운 계정은 다시 넣지 않음) */
function seedWatchlist(ownerId, cfg, src) {
  const plats = KR.filter((p) => src[p]);
  if (!plats.length) return 0;
  const rows = db.all(`SELECT platform, username, like_count, reply_count, repost_count FROM threads_posts
    WHERE owner_id = ? AND platform IN (${plats.map(() => '?').join(',')}) AND item_type = 'product' AND username IS NOT NULL AND hidden = 0 AND posted_at >= ?`,
  ownerId, ...plats, iso(Date.now() - 90 * DAY));
  const acc = new Map();
  for (const r of rows) {
    const k = `${r.platform}:${String(r.username).toLowerCase()}`;
    const a = acc.get(k) || { platform: r.platform, username: r.username, score: 0, max: 0 };
    const e = eng(r);
    a.score += Math.log10(1 + e);
    a.max = Math.max(a.max, e);
    acc.set(k, a);
  }
  let room = cfg.watch_max - db.one('SELECT COUNT(*) AS c FROM watch_accounts WHERE owner_id = ? AND active = 1', ownerId).c;
  let added = 0;
  for (const a of [...acc.values()].filter((x) => x.max >= 80).sort((x, y) => y.score - x.score)) {
    if (room <= 0) break;
    const r = db.run("INSERT OR IGNORE INTO watch_accounts (owner_id, platform, username, source) VALUES (?,?,?,'auto')", ownerId, a.platform, a.username);
    if (r.changes) { added += 1; room -= 1; }
  }
  return added;
}

/** 발굴 글 저장 (기존 수집 표에 함께 저장하고 출처·팔로워·저장/공유 수를 덧붙인다) */
function savePost(ownerId, p, origin, signal) {
  const collector = require('./collector');
  const row = collector.upsertPost(ownerId, p, { is_shopping: true, signals: [signal], status: 'accepted', reasons: [] }, 'tikhub', null, 'tikhub');
  db.run(`UPDATE threads_posts SET origin = COALESCE(origin, ?), follower_count = COALESCE(?, follower_count),
            save_count = COALESCE(?, save_count), share_count = COALESCE(?, share_count) WHERE id = ?`,
  origin, p.follower_count ?? null, p.save_count ?? null, p.share_count ?? null, row.id);
  return row;
}

/** 추적 계정의 새 글 확인 (간격이 지난 계정부터 한 번에 일부만) */
async function fetchWatch(ownerId, cfg, src, stats) {
  const plats = KR.filter((p) => src[p]);
  if (!plats.length) return;
  const rows = db.all(`SELECT * FROM watch_accounts WHERE owner_id = ? AND active = 1 AND platform IN (${plats.map(() => '?').join(',')})
      AND (last_fetched_at IS NULL OR last_fetched_at < ?)
    ORDER BY (last_fetched_at IS NOT NULL), source = 'manual' DESC, hits DESC, last_fetched_at LIMIT ?`,
  ownerId, ...plats, iso(Date.now() - cfg.watch_interval_hours * 3600000), cfg.watch_per_cycle);
  for (const a of rows) {
    // 실패가 이어진 계정은 확인 간격을 늘린다 (2회부터 실패 횟수만큼 배수)
    if (a.fail_count >= 2 && a.last_fetched_at && Date.now() - ms(a.last_fetched_at) < a.fail_count * cfg.watch_interval_hours * 3600000) continue;
    try {
      const needInfo = !a.follower_checked_at || Date.now() - ms(a.follower_checked_at) > 7 * DAY || (a.platform === 'threads' && !a.user_id);
      let info = null;
      if (needInfo) {
        info = a.platform === 'threads' ? await tikhub.threadsUserInfo(ownerId, a.username) : await tikhub.igUserInfo(ownerId, a.username);
        stats.tikhub += 1;
      }
      const userId = info?.user_id || a.user_id;
      const followers = info?.follower_count ?? a.follower_count ?? null;
      if (a.platform === 'threads' && !userId) throw new AppError('PROVIDER_BAD_REQUEST', { provider: 'tikhub', detail: '계정 ID를 찾지 못했어요' });
      const posts = a.platform === 'threads' ? await tikhub.threadsUserPosts(ownerId, userId) : await tikhub.igUserPosts(ownerId, a.username);
      stats.tikhub += 1;
      const recent = posts.filter((p) => p.posted_at && ms(p.posted_at) > Date.now() - 60 * DAY);
      for (const p of recent) savePost(ownerId, { ...p, platform: a.platform, username: p.username || a.username, follower_count: followers }, 'watch', '추적 계정');
      const med = median(posts.filter((p) => p.like_count != null).map(eng));
      db.run(`UPDATE watch_accounts SET user_id = ?, follower_count = ?, follower_checked_at = CASE WHEN ? THEN ? ELSE follower_checked_at END,
                median_eng = COALESCE(?, median_eng), last_fetched_at = ?, last_error = NULL, fail_count = 0 WHERE id = ?`,
      userId, followers, needInfo ? 1 : 0, db.now(), med, db.now(), a.id);
      stats.watch_accounts += 1;
      stats.watch_posts += recent.length;
    } catch (e) {
      const fails = a.fail_count + 1;
      // 6번 연속 실패(계정 삭제·비공개 등)하면 추적을 멈춘다
      db.run('UPDATE watch_accounts SET fail_count = ?, last_error = ?, last_fetched_at = ?, active = CASE WHEN ? >= 6 THEN 0 ELSE active END WHERE id = ?',
        fails, String(e.message || e).slice(0, 200), db.now(), fails, a.id);
      stats.watch_errors += 1;
    }
  }
}

// ---------- 2) 해외 선행 신호 ----------
const timing = { retryMs: 4000 };
async function withRetry(fn, tries = 2) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); } catch (e) { last = e; if (i < tries - 1) await new Promise((r) => setTimeout(r, timing.retryMs)); }
  }
  throw last;
}
async function fetchOverseas(ownerId, cfg, src, stats, { force = false } = {}) {
  if (!src.douyin && !src.xiaohongshu) return;
  const key = `discovery_overseas:${ownerId}`;
  const last = kvGet(key, {});
  if (!force && last.at && Date.now() - ms(last.at) < cfg.overseas_interval_hours * 3600000) return;
  const got = { douyin: 0, xiaohongshu: 0, errors: [] };
  const seen = new Set();
  const keep = (p, signal) => { if (seen.has(p.remote_id)) return; seen.add(p.remote_id); savePost(ownerId, p, 'overseas', signal); got[p.platform] += 1; };
  if (src.douyin) {
    for (const kw of cfg.douyin_keywords) {
      try {
        const posts = await withRetry(() => tikhub.douyinSearch(ownerId, kw));
        stats.tikhub += 1;
        for (const p of posts.filter((x) => (x.like_count || 0) >= cfg.min_likes_douyin)) keep(p, '도우인 인기');
      } catch (e) { got.errors.push(`도우인 ${kw}: ${e.message}`); }
    }
    for (const kw of cfg.douyin_lowfan_keywords) {
      try {
        const posts = await withRetry(() => tikhub.douyinLowFan(ownerId, kw));
        stats.tikhub += 1;
        for (const p of posts) keep(p, '저팔로워 급상승');
      } catch (e) { got.errors.push(`도우인 급상승 ${kw}: ${e.message}`); }
    }
  }
  if (src.xiaohongshu) {
    for (const kw of cfg.xhs_keywords) {
      try {
        const posts = await withRetry(() => tikhub.xhsSearchNotes(ownerId, kw), 3);
        stats.tikhub += 1;
        for (const p of posts.filter((x) => (x.like_count || 0) >= cfg.min_likes_xhs)) keep(p, '샤오홍슈 인기');
      } catch (e) { got.errors.push(`샤오홍슈 ${kw}: ${e.message}`); }
    }
  }
  stats.overseas_posts += got.douyin + got.xiaohongshu;
  kvSet(key, { at: db.now(), douyin: got.douyin, xiaohongshu: got.xiaohongshu, errors: got.errors.slice(0, 6) });
}

// ---------- 3) 상품 식별·묶기 ----------
const IDENTIFY_BATCH = 8;
function identifyQueue(ownerId, cfg, limit) {
  return db.all(`SELECT * FROM threads_posts WHERE owner_id = ? AND identified_at IS NULL AND hidden = 0 AND posted_at >= ? AND (
      (platform IN ('threads','instagram') AND item_type = 'product' AND product_view = 'visible' AND like_count >= ?)
      OR (platform = 'douyin' AND (like_count >= ? OR shopping_signals LIKE '%저팔로워%'))
      OR (platform = 'xiaohongshu' AND like_count >= ?))
    ORDER BY CASE WHEN origin = 'watch' THEN 0 ELSE 1 END, posted_at DESC LIMIT ?`,
  ownerId, iso(Date.now() - 60 * DAY), cfg.min_likes_kr, cfg.min_likes_douyin, cfg.min_likes_xhs, limit);
}
const imageUrls = (post) => db.J(post.media, []).map((m) => (m?.type === 'video' ? m.thumb : m?.url)).filter((u) => typeof u === 'string' && /^https?:\/\//.test(u));

const IDENTIFY_SCHEMA = {
  type: 'OBJECT', required: ['items'], properties: { items: { type: 'ARRAY', items: { type: 'OBJECT',
    required: ['id', 'kind', 'view', 'match_id', 'name', 'category', 'brand', 'model', 'feature', 'novelty', 'novelty_reason', 'commodity', 'search_query', 'xhs_keywords'],
    properties: {
      id: { type: 'INTEGER' }, kind: { type: 'STRING', enum: ['single', 'multi', 'not_product'] }, view: { type: 'STRING', enum: ['visible', 'packaging', 'unclear'] },
      match_id: { type: 'INTEGER' }, name: { type: 'STRING' }, category: { type: 'STRING' }, brand: { type: 'STRING' }, model: { type: 'STRING' },
      feature: { type: 'STRING' }, novelty: { type: 'INTEGER' }, novelty_reason: { type: 'STRING' }, commodity: { type: 'BOOLEAN' }, search_query: { type: 'STRING' },
      xhs_keywords: { type: 'ARRAY', items: { type: 'STRING' } },
    } } } },
};
/** 샤오홍슈 검색어 지시 (식별·보충 공통) */
const XHS_KEYWORD_RULE = '샤오홍슈(小红书) 검색창에 넣으면 이 상품과 같은 상품 글이 나오는 간체 중국어 검색어 3개. 중국 소비자가 실제로 부르는 품목명·별칭 위주(예: 水槽置物架, 沥水篮), 각 2~10자, 서로 다른 표현으로. 브랜드가 확인되면 그중 하나는 "브랜드+품목". 한국어·영어·후킹 문구·해시태그(#) 금지.';
/** AI가 준 검색어 정리: 한자 포함·짧은 것만, 중복 제거, 최대 3개 */
function cleanXhsKeywords(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const k = String(x || '').replace(/[#＃"'“”「」]/g, '').replace(/\s+/g, ' ').trim();
    if (!k || [...k].length > 14 || !/\p{Script=Han}/u.test(k) || /[가-힣\p{Script=Hiragana}\p{Script=Katakana}]/u.test(k)) continue;
    if (!out.some((o) => o.replace(/\s/g, '') === k.replace(/\s/g, ''))) out.push(k);
    if (out.length >= 3) break;
  }
  return out;
}

/** 게시물 묶음을 AI로 식별해 같은 상품끼리 묶는다 */
async function identify(ownerId, cfg, stats, { max = 40 } = {}) {
  const gemini = require('../providers/gemini');
  const visual = require('./visual');
  const queue = identifyQueue(ownerId, cfg, max);
  for (let i = 0; i < queue.length; i += IDENTIFY_BATCH) {
    const batch = queue.slice(i, i + IDENTIFY_BATCH);
    const catalog = db.all(`SELECT id, name, brand, model FROM discovery_products WHERE owner_id = ? AND last_seen_at >= ? ORDER BY last_seen_at DESC LIMIT 150`,
      ownerId, iso(Date.now() - 45 * DAY));
    const parts = [{ text: [
      '아래 SNS 쇼핑 게시물(한국 Threads·Instagram, 중국 도우인·샤오홍슈)이 소개하는 상품을 식별하세요.',
      '- kind: 상품 하나를 소개하면 single, 여러 상품 모음(TOP3·추천 리스트)이면 multi, 상품 소개가 아니면 not_product.',
      '- view: 사진에 그 상품 실물(형태·색·구조)이 보이면 visible, 상자·포장만 보이면 packaging, 알 수 없으면 unclear.',
      '- name: 한국 쇼핑몰에서 쓰는 한국어 상품명. 브랜드·모델을 확인할 수 있으면 "브랜드 모델 품목", 아니면 "핵심 특징 + 품목" (예: "접이식 실리콘 전기주전자"). 후킹 문장 금지.',
      '- match_id: 아래 기존 상품 목록에 같은 상품(같은 브랜드·모델, 또는 브랜드가 없으면 같은 형태·기능의 같은 품목)이 있으면 그 번호, 없으면 0. 비슷하지만 다른 상품이면 0.',
      '- category: 품목 (예: 무선 가습기). brand·model: 확인되는 것만, 없으면 빈 문자열. feature: 이 상품만의 핵심 특징 한 줄.',
      '- novelty: 한국 소비자에게 얼마나 새롭고 독특한지 0~100 (흔한 생필품·어디서나 파는 기본 상품은 낮게, 새로운 아이디어·기능·디자인은 높게). novelty_reason: 이유 한 줄.',
      '- commodity: 휴지·세제·생수처럼 흔한 소모품·기본 상품이면 true.',
      '- search_query: 쿠팡 검색창에 넣을 한국어 검색어 2~5단어 (브랜드가 있으면 브랜드+품목).',
      `- xhs_keywords: ${XHS_KEYWORD_RULE}`,
      '본문과 사진에서 확인되지 않는 내용은 추정하지 마세요. 중국어 글도 한국어로 답하세요 (xhs_keywords만 중국어).',
      catalog.length ? `\n기존 상품 목록:\n${catalog.map((c) => `#${c.id} ${[c.brand, c.model, c.name].filter(Boolean).join(' / ')}`).join('\n')}` : '\n기존 상품 목록: (없음)',
    ].join('\n') }];
    const ready = [];
    for (const p of batch) {
      const imgs = (await Promise.all(imageUrls(p).slice(0, 2).map((u) => visual.fetchSmall(ownerId, u).catch(() => null)))).filter(Boolean);
      if (!imgs.length) { db.run("UPDATE threads_posts SET identified_at = ?, product_view = COALESCE(product_view, 'unavailable') WHERE id = ?", db.now(), p.id); continue; }
      parts.push({ text: `\n[게시물 ${p.id}] (${PLATFORM_LABEL[p.platform] || p.platform}) 본문: ${String(p.text || '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').slice(0, 300)}\n사진 ${imgs.length}장:` });
      for (const im of imgs) parts.push(gemini.imagePart(im.buf, im.mime));
      ready.push(p);
    }
    if (!ready.length) continue;
    const r = await gemini.generateJSON({ ownerId, parts, schema: IDENTIFY_SCHEMA, temperature: 0, system: '당신은 SNS 쇼핑 트렌드 분석가입니다. 사진과 본문으로 확인되는 사실만 사용합니다.' });
    stats.gemini += 1;
    recordGemini(ownerId, r.model, `상품 발굴 식별 ${ready.length}건`);
    const byId = new Map((r.json?.items || []).map((x) => [Number(x.id), x]));
    for (const p of ready) applyIdentity(ownerId, p, byId.get(p.id), stats);
  }
}

const XHS_SCHEMA = { type: 'OBJECT', required: ['items'], properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', required: ['id', 'keywords'],
  properties: { id: { type: 'INTEGER' }, keywords: { type: 'ARRAY', items: { type: 'STRING' } } } } } } };

/**
 * 샤오홍슈 검색어 보충: 식별 때 검색어가 안 붙은 상품(이 기능 전에 찾은 상품 포함)을
 * 추천 상품·점수 높은 순으로 최대 max개 골라 글 요청 한 번(약 2원)으로 채운다.
 * 해외 근거 글이 있으면 그 중국어 본문을 같이 줘서 현지에서 실제로 부르는 이름을 쓰게 한다.
 */
async function fillXhsKeywords(ownerId, stats, { max = 30 } = {}) {
  const rows = db.all(`SELECT id, name, category, brand, model, feature FROM discovery_products
      WHERE owner_id = ? AND xhs_keywords IS NULL AND status != 'dismissed'
      ORDER BY (recommended_on IS NOT NULL) DESC, recommended_on DESC, total_score DESC LIMIT ?`, ownerId, max);
  if (!rows.length) return 0;
  const zhText = (id) => db.one(`SELECT text FROM threads_posts WHERE discovery_id = ? AND platform IN ('douyin','xiaohongshu') AND text IS NOT NULL
      ORDER BY like_count DESC LIMIT 1`, id)?.text;
  const lines = rows.map((d) => {
    const zh = String(zhText(d.id) || '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').slice(0, 120);
    return `#${d.id} ${[d.brand, d.model, d.name].filter(Boolean).join(' / ')}${d.category ? ` (품목: ${d.category})` : ''}${d.feature ? ` — ${d.feature}` : ''}${zh ? ` [현지 글: ${zh}]` : ''}`;
  });
  const gemini = require('../providers/gemini');
  const r = await gemini.generateJSON({ ownerId, temperature: 0, schema: XHS_SCHEMA,
    system: '당신은 중국 생활용품 쇼핑(샤오홍슈·타오바오)에 밝은 상품 검색 전문가입니다.',
    parts: [{ text: ['아래 한국 상품마다 keywords를 주세요.', `- keywords: ${XHS_KEYWORD_RULE}`, '- 상품 정보에 없는 기능·브랜드를 지어내지 마세요.', '', ...lines].join('\n') }] });
  stats.gemini += 1;
  recordGemini(ownerId, r.model, `상품 발굴 샤오홍슈 검색어 ${rows.length}건`);
  const byId = new Map((r.json?.items || []).map((x) => [Number(x.id), x.keywords]));
  let filled = 0;
  for (const d of rows) {
    const k = cleanXhsKeywords(byId.get(d.id));
    // 못 만든 상품은 빈 배열로 표시해 매 주기 다시 묻지 않음 (나중에 새 근거 글 식별 때 채워질 수 있음)
    db.run('UPDATE discovery_products SET xhs_keywords = ? WHERE id = ?', db.S(k), d.id);
    if (k.length) filled += 1;
  }
  stats.xhs_keywords += filled;
  return filled;
}

function recordGemini(ownerId, model, note) {
  const cost = settings.getSection('budget').gemini_call_krw || 0;
  if (cost > 0) {
    db.run(`INSERT INTO budget_ledger (owner_id, job_id, transaction_type, provider, model_id, billing_unit, quantity, actual_krw, reconciliation_status, note)
            VALUES (?, NULL, 'settle', 'gemini', ?, 'call', 1, ?, 'estimated', ?)`, ownerId, model || null, cost, note);
  }
}

/** 식별 결과 1건 반영: 상품 만들기 또는 기존 상품에 묶기 */
function applyIdentity(ownerId, post, it, stats) {
  const now = db.now();
  const overseas = OVERSEAS.includes(post.platform);
  if (!it) { db.run('UPDATE threads_posts SET identified_at = ? WHERE id = ?', now, post.id); return null; }
  if (overseas) {
    db.run('UPDATE threads_posts SET item_type = ?, product_view = ? WHERE id = ?', it.kind === 'not_product' ? 'other' : 'product', it.view, post.id);
  }
  const name = String(it.name || '').trim().slice(0, 80);
  const key = nameKey(name);
  if (it.kind !== 'single' || it.view !== 'visible' || key.length < 2) {
    db.run('UPDATE threads_posts SET identified_at = ? WHERE id = ?', now, post.id);
    return null;
  }
  let d = it.match_id ? db.one('SELECT * FROM discovery_products WHERE id = ? AND owner_id = ?', it.match_id, ownerId) : null;
  if (!d) d = db.one('SELECT * FROM discovery_products WHERE owner_id = ? AND name_key = ?', ownerId, key);
  const img = imageUrls(post)[0] || null;
  const posted = post.posted_at || now;
  const xhs = cleanXhsKeywords(it.xhs_keywords);
  if (!d) {
    const r = db.run(`INSERT INTO discovery_products (owner_id, name, name_key, category, brand, model, feature, novelty, novelty_reason, commodity, image_url, search_query, xhs_keywords, first_seen_at, last_seen_at)
                      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ownerId, name, key, it.category || null, it.brand || null, it.model || null, it.feature || null, clamp(Math.round(Number(it.novelty) || 0), 0, 100),
    it.novelty_reason || null, it.commodity ? 1 : 0, img, String(it.search_query || name).slice(0, 60), xhs.length ? db.S(xhs) : null, posted, posted);
    d = db.one('SELECT * FROM discovery_products WHERE id = ?', r.lastInsertRowid);
    stats.new_products += 1;
  } else {
    // 같은 상품의 새 근거: 신규성은 평균, 비어 있는 정보는 채우고, 사진은 국내 글 사진을 우선
    const krImg = !overseas && img;
    db.run(`UPDATE discovery_products SET brand = COALESCE(brand, ?), model = COALESCE(model, ?), category = COALESCE(category, ?), feature = COALESCE(feature, ?),
              novelty = CASE WHEN novelty IS NULL THEN ? ELSE (novelty + ?) / 2 END, novelty_reason = COALESCE(novelty_reason, ?),
              image_url = CASE WHEN ? IS NOT NULL AND (image_url IS NULL OR ?) THEN ? ELSE image_url END,
              first_seen_at = MIN(COALESCE(first_seen_at, ?), ?), last_seen_at = MAX(COALESCE(last_seen_at, ?), ?), updated_at = ? WHERE id = ?`,
    it.brand || null, it.model || null, it.category || null, it.feature || null,
    clamp(Math.round(Number(it.novelty) || 0), 0, 100), clamp(Math.round(Number(it.novelty) || 0), 0, 100), it.novelty_reason || null,
    img, krImg && !db.one("SELECT 1 FROM threads_posts WHERE discovery_id = ? AND platform IN ('threads','instagram') LIMIT 1", d.id) ? 1 : 0, img,
    posted, posted, posted, posted, now, d.id);
    if (xhs.length) db.run("UPDATE discovery_products SET xhs_keywords = ? WHERE id = ? AND (xhs_keywords IS NULL OR xhs_keywords = '[]')", db.S(xhs), d.id);
    stats.merged += 1;
  }
  db.run('UPDATE threads_posts SET discovery_id = ?, identified_at = ? WHERE id = ?', d.id, now, post.id);
  if (post.origin === 'watch' && post.username) db.run('UPDATE watch_accounts SET hits = hits + 1 WHERE owner_id = ? AND platform = ? AND username = ?', ownerId, post.platform, post.username);
  return d.id;
}

// ---------- 4) 댓글 구매 의도 ----------
const INTENT_KO = /(어디서|어디\s?꺼|어디\s?거|링크|정보\s?(좀|주세요|부탁)|제품명|모델명|품번|구매처|판매처|구입처|사고\s?싶|살래|사야|얼마|가격|저요|저도요|궁금|공유\s?(좀|부탁)|알려\s?주세요|이름이\s?뭐|정보\s?공유)/;
const INTENT_ZH = /(链接|哪里买|在哪买|哪买|求链接|同款|多少钱|怎么买|下单|想买|种草|蹲|求|已买|入手|买了)/;
const isIntent = (t) => INTENT_KO.test(String(t || '')) || INTENT_ZH.test(String(t || ''));

async function fetchComments(ownerId, p) {
  if (p.platform === 'threads') return tikhub.threadsCommentsDetailed(ownerId, p.remote_id); // [{text, username}]
  if (p.platform === 'instagram') return tikhub.igComments(ownerId, p.shortcode || p.url);
  if (p.platform === 'douyin') return tikhub.douyinComments(ownerId, p.shortcode);
  if (p.platform === 'xiaohongshu') return tikhub.xhsComments(ownerId, p.shortcode);
  return [];
}
/** 점수가 어느 정도 나온 상품의 글만, 상품당 최대 2개, 한 번에 6개까지 (TikHub 호출량 제한) */
async function checkComments(ownerId, cfg, stats, { max = 6 } = {}) {
  // 상품별 '이미 확인한 글 수'는 한 번에 미리 세어 붙인다. (후보 글마다 상관 서브쿼리로 세면
  // owner_id 인덱스를 못 타 글 수만큼 전체 스캔 → 운영에서 16초 동안 서버가 멈췄음)
  const rows = db.all(`SELECT p.* FROM threads_posts p JOIN discovery_products d ON d.id = p.discovery_id
    LEFT JOIN (SELECT discovery_id, COUNT(*) AS n FROM threads_posts
      WHERE owner_id = ? AND discovery_id IS NOT NULL AND comments_checked_at IS NOT NULL GROUP BY discovery_id) c ON c.discovery_id = p.discovery_id
    WHERE p.owner_id = ? AND p.comments_checked_at IS NULL AND COALESCE(p.reply_count, 0) >= 5 AND d.status = 'new' AND d.total_score >= 30
      AND COALESCE(c.n, 0) < 2
    ORDER BY d.qualified DESC, d.total_score DESC, p.reply_count DESC LIMIT ?`, ownerId, ownerId, max);
  for (const p of rows) {
    try {
      const raw = (await fetchComments(ownerId, p)).slice(0, 60);
      stats.tikhub += 1;
      const list = raw.map((c) => (typeof c === 'string' ? c : c?.text)).filter(Boolean);
      const hits = list.filter(isIntent);
      // 글쓴이가 직접 단 첫 댓글 (첫 댓글 쓰기 흐름 학습용, 추가 호출 없음)
      const own = p.username ? raw.find((c) => typeof c === 'object' && c?.username && c.username.toLowerCase() === String(p.username).toLowerCase()) : null;
      db.run('UPDATE threads_posts SET comments_checked = ?, intent_count = ?, intent_samples = ?, comments_checked_at = ?, author_reply = COALESCE(?, author_reply) WHERE id = ?',
        list.length, hits.length, db.S(hits.slice(0, 3).map((t) => String(t).replace(/\s+/g, ' ').slice(0, 80))), db.now(), own ? String(own.text).slice(0, 400) : null, p.id);
      stats.comments += 1;
    } catch {
      db.run('UPDATE threads_posts SET comments_checked_at = ? WHERE id = ?', db.now(), p.id); // 실패한 글은 다시 시도하지 않음 (대신 비율로 추정)
    }
  }
}

// ---------- 5) 점수 ----------
/**
 * 상품 하나의 점수 (순수 함수)
 * posts: 이 상품으로 묶인 글 [{platform, username, posted_at, like_count, reply_count, repost_count, share_count, save_count, follower_count, comments_checked, intent_count}]
 * baseOf(post): 그 계정의 평소 반응(중앙값) 또는 null
 */
function computeScores({ posts, baseOf = () => null, globalBase = null, novelty = 50, commodity = false, best = null, price = null, priceCfg = null, now = Date.now(), thresholds }) {
  const th = thresholds || settings.DEFAULTS.discovery.thresholds;
  const kr = posts.filter((p) => KR.includes(p.platform));
  const ov = posts.filter((p) => OVERSEAS.includes(p.platform));
  const accountsIn = (list, from, to) => new Set(list.filter((p) => { const t = ms(p.posted_at); return t >= now - from * DAY && t < now - to * DAY; }).map((p) => `${p.platform}:${String(p.username || p.id).toLowerCase()}`)).size;
  const kr7 = accountsIn(kr, 7, 0);
  const kr30 = accountsIn(kr, 30, 0);
  const krPrev = accountsIn(kr, 30, 7);

  // 관심: 평소 대비 배수 + 반응 크기 (해외 글은 0.8배 반영)
  let interest = 0;
  let bestRatio = null;
  let bestEng = 0;
  for (const p of posts) {
    const e = eng(p);
    let base = baseOf(p);
    let soft = false;
    if (!(base > 0) && p.follower_count > 0) base = p.follower_count * 0.02;
    if (!(base > 0) && globalBase > 0 && KR.includes(p.platform)) { base = globalBase; soft = true; }
    const ratio = base > 0 ? e / base : null;
    const ratioPart = ratio ? clamp(Math.log2(Math.max(ratio, 1)) * 15, 0, soft ? 35 : 55) : 0;
    const s = (ratioPart + clamp(Math.log10(e + 1) * 11, 0, 45)) * (OVERSEAS.includes(p.platform) ? 0.8 : 1);
    if (s > interest) interest = s;
    if (ratio && !soft && (bestRatio == null || ratio > bestRatio)) bestRatio = ratio;
    bestEng = Math.max(bestEng, e);
  }

  // 니즈: 구매 문의 댓글 비율 (+ 댓글/좋아요, 저장/좋아요 비율)
  const checked = posts.filter((p) => p.comments_checked > 0);
  const nComments = checked.reduce((s, p) => s + p.comments_checked, 0);
  const nIntent = checked.reduce((s, p) => s + (p.intent_count || 0), 0);
  const intentRate = nComments ? nIntent / nComments : null;
  const liked = posts.filter((p) => (p.like_count || 0) >= 20);
  const likes = liked.reduce((s, p) => s + p.like_count, 0);
  const replyProxy = likes ? clamp((liked.reduce((s, p) => s + (p.reply_count || 0), 0) / likes) * 180, 0, 70) : 0;
  const saved = liked.filter((p) => p.save_count != null);
  const saveProxy = saved.length ? clamp((saved.reduce((s, p) => s + p.save_count, 0) / saved.reduce((s, p) => s + p.like_count, 0)) * 120, 0, 70) : 0;
  const proxy = Math.max(replyProxy, saveProxy);
  const needs = intentRate != null ? 0.65 * clamp(intentRate * 220, 0, 100) + 0.35 * proxy : proxy;

  // 트렌드: 최근 소개 계정 수·증가세·최신성·해외 선행·속도
  const times = posts.map((p) => ms(p.posted_at)).filter(Number.isFinite);
  const newest = times.length ? Math.max(...times) : null;
  const firstKr = Math.min(...kr.map((p) => ms(p.posted_at)).filter(Number.isFinite));
  const firstOv = Math.min(...ov.map((p) => ms(p.posted_at)).filter(Number.isFinite));
  const ov30 = ov.filter((p) => ms(p.posted_at) >= now - 30 * DAY).length;
  const overseasLead = ov30 > 0 && (!Number.isFinite(firstKr) || firstOv < firstKr);
  let trend = Math.min(40, kr7 * 14);
  const prevRate = krPrev / 3.3;
  if (kr7 > prevRate) trend += Math.min(20, (kr7 - prevRate) * 10);
  if (newest && now - newest < 3 * DAY) trend += 15; else if (newest && now - newest < 7 * DAY) trend += 8;
  if (ov30) trend += 15 + (overseasLead ? 10 : 0);
  let velocity = 0;
  for (const p of posts) {
    const t = ms(p.posted_at);
    if (!Number.isFinite(t) || now - t > 3 * DAY) continue;
    velocity = Math.max(velocity, eng(p) / Math.max((now - t) / 3600000, 2));
  }
  trend += clamp(Math.log10(velocity + 1) * 8, 0, 15);
  trend = Math.min(100, trend);

  // 유니크: 신규성 + 국내 포화도 − 흔한 상품 − 쿠팡 베스트
  const sat = kr30 <= 1 ? 45 : kr30 === 2 ? 38 : kr30 <= 4 ? 25 : kr30 <= 7 ? 10 : 0;
  const unique = clamp((Number(novelty) || 0) * 0.55 + sat - (commodity ? 25 : 0) - (best ? 30 : 0), 0, 100);

  const scores = { interest: Math.round(clamp(interest, 0, 100)), needs: Math.round(clamp(needs, 0, 100)), trend: Math.round(trend), unique: Math.round(unique) };
  const stage = kr30 >= 8 || best ? 'saturated' : kr30 <= 2 ? 'early' : 'rising';
  const passed = Object.fromEntries(Object.entries(th).map(([k, v]) => [k, scores[k] >= v]));
  const qualified = stage !== 'saturated' && Object.values(passed).every(Boolean);
  const rawTotal = (scores.interest + scores.needs + scores.trend + scores.unique) / 4;
  // 예상 수수료 가중치 (2026-12-21 사용자 지시): 쿠팡파트너스 기본 수수료는 결제금액의 약 3%라
  // 저가 상품은 건당 수수료가 작다. 3만~8만원대(수익권)를 강하게 밀고, 1만원 미만은 강하게 감점한다.
  const pNum = Number(price);
  const minPrice = Number(priceCfg?.min_recommended_price) || 10000;
  const sweetMin = Number(priceCfg?.sweet_spot_min) || 30000;
  const sweetMax = Number(priceCfg?.sweet_spot_max) || 80000;
  const expectedCommission = Number.isFinite(pNum) && pNum > 0 ? Math.round(pNum * 0.03) : null;
  let priceDelta = 0;
  if (Number.isFinite(pNum) && pNum > 0) {
    if (pNum < minPrice) priceDelta = -15;
    else if (pNum < sweetMin) priceDelta = -5;
    else if (pNum <= sweetMax) priceDelta = 12;
    else if (pNum <= 150000) priceDelta = 6;
  }
  const total = Math.round(clamp(rawTotal + priceDelta, 0, 100));

  const reasons = [];
  if (bestRatio && bestRatio >= 2) reasons.push(`평소보다 ${bestRatio >= 10 ? Math.round(bestRatio) : bestRatio.toFixed(1)}배 반응`);
  if (intentRate != null && nIntent > 0) reasons.push(`구매 문의 댓글 ${Math.round(intentRate * 100)}%`);
  if (kr7 >= 2) reasons.push(`최근 7일 ${kr7}개 계정이 소개`);
  const ovName = ov.some((p) => p.platform === 'douyin') ? '도우인' : '샤오홍슈';
  if (overseasLead) reasons.push(`${ovName}에서 먼저 유행`);
  else if (ov30) reasons.push(`${ovName}에서도 인기`);
  if (kr30 <= 3 && !best) reasons.push(kr30 ? `국내 소개 계정 아직 ${kr30}개` : '국내에 아직 소개 전');
  if (best) reasons.push(`쿠팡 베스트 ${best}위 (이미 흔함)`);
  if (priceDelta > 0) reasons.push(`수익권 가격 (${Math.round(pNum).toLocaleString('ko-KR')}원 · 예상 수수료 약 ${expectedCommission.toLocaleString('ko-KR')}원/건)`);
  else if (priceDelta < 0) reasons.push(`저단가 감점 (${Math.round(pNum).toLocaleString('ko-KR')}원 · 예상 수수료 약 ${expectedCommission.toLocaleString('ko-KR')}원/건)`);

  const metrics = {
    kr7, kr30, kr_prev: krPrev, overseas: ov30, posts: posts.length, best_ratio: bestRatio ? Math.round(bestRatio * 10) / 10 : null, best_eng: bestEng,
    intent_rate: intentRate != null ? Math.round(intentRate * 1000) / 1000 : null, comments: nComments, intents: nIntent,
    newest_at: newest ? iso(newest) : null, overseas_lead: overseasLead, best_rank: best || null, passed,
    price: Number.isFinite(pNum) && pNum > 0 ? Math.round(pNum) : null, price_delta: priceDelta, expected_commission: expectedCommission,
  };
  return { scores, total, qualified, stage, reasons: reasons.slice(0, 5), metrics };
}

function bestCache(ownerId) { return kvGet(`discovery_best:${ownerId}`, { cats: {}, items: {} }); }

function scoreAll(ownerId, cfg) {
  const since = iso(Date.now() - 45 * DAY);
  const list = db.all("SELECT * FROM discovery_products WHERE owner_id = ? AND status != 'dismissed' AND last_seen_at >= ?", ownerId, since);
  if (!list.length) return 0;
  const bases = new Map(db.all('SELECT platform, username, median_eng FROM watch_accounts WHERE owner_id = ? AND median_eng > 0', ownerId)
    .map((a) => [`${a.platform}:${String(a.username).toLowerCase()}`, a.median_eng]));
  const globalBase = median(db.all(`SELECT like_count, reply_count, repost_count FROM threads_posts WHERE owner_id = ? AND platform IN ('threads','instagram')
      AND item_type = 'product' AND like_count IS NOT NULL AND posted_at >= ? LIMIT 3000`, ownerId, iso(Date.now() - 90 * DAY)).map(eng));
  const best = bestCache(ownerId).items || {};
  const ids = list.map((d) => d.id);
  const posts = db.all(`SELECT id, discovery_id, platform, username, posted_at, like_count, reply_count, repost_count, share_count, save_count, follower_count, comments_checked, intent_count
    FROM threads_posts WHERE owner_id = ? AND discovery_id IN (${ids.map(() => '?').join(',')})`, ownerId, ...ids);
  const byProduct = new Map();
  for (const p of posts) { if (!byProduct.has(p.discovery_id)) byProduct.set(p.discovery_id, []); byProduct.get(p.discovery_id).push(p); }
  const rows = list.map((d) => {
    const cp = db.J(d.coupang, null);
    const rank = cp?.coupang_product_id ? best[cp.coupang_product_id]?.rank || null : null;
    return [d.id, computeScores({
      posts: byProduct.get(d.id) || [], baseOf: (p) => bases.get(`${p.platform}:${String(p.username || '').toLowerCase()}`) || null, globalBase,
      novelty: d.novelty, commodity: !!d.commodity, best: rank, price: cp?.price || null, priceCfg: cfg, thresholds: cfg.thresholds,
    })];
  });
  // 한 번에 저장: 상품마다 따로 저장하면 500건 × 디스크 기록으로 서버가 20초쯤 멈춰 사이트가 응답하지 않았음
  const at = db.now();
  db.tx(() => {
    for (const [id, r] of rows) {
      db.run('UPDATE discovery_products SET scores = ?, total_score = ?, qualified = ?, stage = ?, reasons = ?, metrics = ?, scored_at = ? WHERE id = ?',
        db.S(r.scores), r.total, r.qualified ? 1 : 0, r.stage, db.S(r.reasons), db.S(r.metrics), at, id);
    }
  });
  return list.length;
}

// ---------- 6) 쿠팡 동일 상품 ----------
/** 쿠팡 검색 API는 시간당 호출 제한이 있어, 발굴은 시간당 정해진 횟수만 쓰고 사용자 검색 몫을 남겨 둔다 */
function coupangBudget(ownerId, cfg) {
  const hourAgo = iso(Date.now() - 3600000);
  const mine = (kvGet(`discovery_cp:${ownerId}`, []) || []).filter((t) => t > hourAgo);
  const total = db.one("SELECT COUNT(*) AS c FROM api_usage WHERE owner_id = ? AND provider = 'coupang' AND endpoint LIKE '%products/search%' AND created_at >= ?", ownerId, hourAgo).c;
  // 사용자가 맡긴 링크 상품 매칭(진행 중·한도 대기 중)이 있으면 발굴은 쿠팡 검색을 쉬고 몫을 넘긴다
  const linkBusy = db.one("SELECT COUNT(*) AS c FROM products WHERE owner_id = ? AND archived = 0 AND json_extract(attributes, '$.link_prep.status') = 'running'", ownerId).c;
  if (linkBusy) return { left: 0, mine, yielded: true };
  return { left: Math.max(0, Math.min(cfg.coupang_per_hour - mine.length, 8 - total)), mine };
}
function noteCoupangCall(ownerId, mine) { kvSet(`discovery_cp:${ownerId}`, [...mine, db.now()].slice(-20)); }

/** 쿠팡 베스트 상품 목록 (카테고리 하나씩, 하루 한 번) — "이미 흔한 상품" 감점용 */
async function refreshBest(ownerId, cfg, stats) {
  const coupang = require('../providers/coupang');
  const cache = bestCache(ownerId);
  cache.cats = cache.cats || {};
  cache.items = cache.items || {};
  const due = cfg.best_categories.find((c) => !cache.cats[c] || Date.now() - ms(cache.cats[c]) > DAY);
  if (!due) return;
  try {
    const list = await coupang.bestCategory(ownerId, due, 100);
    for (const [k, v] of Object.entries(cache.items)) if (v.cat === due) delete cache.items[k];
    list.forEach((it, i) => { cache.items[it.coupang_product_id] = { rank: it.rank || i + 1, cat: due }; });
    stats.coupang += 1;
  } catch { /* 다음 주기에 다시 */ }
  cache.cats[due] = db.now();
  kvSet(`discovery_best:${ownerId}`, cache);
}

const MATCH_SCHEMA = { type: 'OBJECT', required: ['match', 'confidence', 'view'], properties: {
  match: { type: 'INTEGER' }, confidence: { type: 'NUMBER' }, view: { type: 'STRING', enum: ['visible', 'packaging', 'unclear'] }, reason: { type: 'STRING' } } };

async function coupangMatch(ownerId, cfg, stats) {
  const coupang = require('../providers/coupang');
  const gemini = require('../providers/gemini');
  const visual = require('./visual');
  const bigImage = (url) => String(url || '').replace(/\/\d+x\d+ex\//, '/492x492ex/');
  const budget = coupangBudget(ownerId, cfg);
  if (!budget.left) return;
  const rows = db.all(`SELECT * FROM discovery_products WHERE owner_id = ? AND status = 'new' AND scored_at IS NOT NULL AND stage != 'saturated' AND total_score >= 35
      AND (coupang_status = 'unchecked' OR (coupang_status IN ('not_found', 'packaging', 'error') AND coupang_checked_at < ?))
    ORDER BY qualified DESC, total_score DESC LIMIT ?`, ownerId, iso(Date.now() - 7 * DAY), budget.left);
  const best = bestCache(ownerId).items || {};
  for (const d of rows) {
    let items;
    try {
      items = await coupang.search(ownerId, d.search_query || d.name, 10);
      noteCoupangCall(ownerId, budget.mine);
      budget.mine.push(db.now());
      stats.coupang += 1;
    } catch (e) {
      db.run("UPDATE discovery_products SET coupang_status = 'error', coupang_checked_at = ? WHERE id = ?", db.now(), d.id);
      if (/rate|limit|429/i.test(`${e.code} ${e.detail || ''}`)) break;
      continue;
    }
    const cands = items.filter((it) => it.image).slice(0, 6);
    let result = { status: 'not_found', data: { query: d.search_query || d.name } };
    if (cands.length) {
      const parts = [{ text: [
        `SNS에서 화제인 상품 "${d.name}"${d.feature ? ` (특징: ${d.feature})` : ''}과 같은 상품을 아래 쿠팡 검색 결과에서 고르세요.`,
        '첫 사진은 SNS 게시물 속 상품, 이어지는 사진은 쿠팡 후보 1~N번의 대표 사진입니다.',
        '형태·구조·기능이 같은 상품이어야 합니다. 브랜드가 달라도 사실상 같은 제품(같은 공장 제품·같은 디자인)이면 같은 상품으로 봅니다. 비슷한 다른 품목이면 0.',
        'match: 같은 상품의 후보 번호(없으면 0). confidence: 0~1. view: 고른 후보의 쿠팡 사진에 상품 실물이 보이면 visible, 상자·포장만이면 packaging, 알 수 없으면 unclear.',
      ].join('\n') }];
      const ev = d.image_url ? await visual.fetchSmall(ownerId, d.image_url).catch(() => null) : null;
      if (ev) parts.push({ text: 'SNS 게시물 사진:' }, gemini.imagePart(ev.buf, ev.mime));
      for (const [i, c] of cands.entries()) {
        const im = await visual.fetchSmall(ownerId, bigImage(c.image)).catch(() => null);
        parts.push({ text: `\n후보 ${i + 1}: ${c.name} (${c.price ? `${c.price.toLocaleString()}원` : '가격 미상'})` });
        if (im) parts.push(gemini.imagePart(im.buf, im.mime));
      }
      try {
        const r = await gemini.generateJSON({ ownerId, parts, schema: MATCH_SCHEMA, temperature: 0, system: '당신은 이커머스 동일 상품 판별 전문가입니다.' });
        stats.gemini += 1;
        recordGemini(ownerId, r.model, `상품 발굴 쿠팡 매칭 · ${d.name}`);
        const m = r.json || {};
        const c = cands[Number(m.match) - 1];
        if (c) {
          const data = { ...c, confidence: Math.round((Number(m.confidence) || 0) * 100) / 100, view: m.view, reason: m.reason || null, query: d.search_query || d.name, best_rank: best[c.coupang_product_id]?.rank || null };
          result = { status: m.view === 'visible' && data.confidence >= 0.7 ? 'found' : m.view === 'packaging' ? 'packaging' : 'not_found', data };
        }
      } catch (e) {
        logError(ownerId, 'discovery', e, { step: 'coupang_match', discovery_id: d.id });
        result = { status: 'error', data: { query: d.search_query || d.name } };
      }
    }
    db.run('UPDATE discovery_products SET coupang_status = ?, coupang = ?, coupang_checked_at = ?, updated_at = ? WHERE id = ?', result.status, db.S(result.data), db.now(), db.now(), d.id);
    if (result.status === 'found') stats.coupang_found += 1;
  }
}

// ---------- 7) 오늘의 추천 ----------
/** 쿠팡에서 같은 상품이 확인된 것 중 조건 충족 상품 → 점수 높은 순으로 하루 목표 개수까지 채운다 (한 번 추천한 상품은 다시 넣지 않음) */
function refreshToday(ownerId, cfg) {
  const today = kstDate();
  const have = db.one("SELECT COUNT(*) AS c FROM discovery_products WHERE owner_id = ? AND recommended_on = ? AND status != 'dismissed'", ownerId, today).c;
  const minPrice = Number(cfg?.min_recommended_price) || 10000;
  const sweetMin = Number(cfg?.sweet_spot_min) || 30000;
  const sweetMax = Number(cfg?.sweet_spot_max) || 80000;
  const pool = (q, n) => (n > 0 ? db.all(`SELECT id FROM discovery_products WHERE owner_id = ? AND status = 'new' AND coupang_status = 'found' AND stage != 'saturated'
      AND recommended_on IS NULL AND last_seen_at >= ? ${q}
      ORDER BY (COALESCE(CAST(json_extract(coupang, '$.price') AS INTEGER), 0) BETWEEN ? AND ?) DESC,
        (COALESCE(CAST(json_extract(coupang, '$.price') AS INTEGER), ?) >= ?) DESC, total_score DESC LIMIT ?`,
  ownerId, iso(Date.now() - 30 * DAY), sweetMin, sweetMax, minPrice, minPrice, n) : []);
  // 조건 충족 상품은 목표의 2배까지, 나머지는 목표 개수까지만 채움
  const picks = pool('AND qualified = 1', cfg.daily_target * 2 - have);
  const after = have + picks.length;
  picks.push(...pool('AND qualified = 0', cfg.daily_target - after));
  for (const p of picks) db.run('UPDATE discovery_products SET recommended_on = ? WHERE id = ?', today, p.id);
  return picks.length;
}

// ---------- 전체 주기 ----------
const running = new Set();
function emptyStats() {
  return { tikhub: 0, gemini: 0, coupang: 0, seeded: 0, watch_accounts: 0, watch_posts: 0, watch_errors: 0, overseas_posts: 0, new_products: 0, merged: 0, comments: 0, scored: 0, coupang_found: 0, today_added: 0, xhs_keywords: 0 };
}
async function cycle(ownerId, trigger = 'schedule', { forceOverseas = false } = {}) {
  if (running.has(ownerId)) return { skipped: 'running' };
  running.add(ownerId);
  const runId = db.run('INSERT INTO discovery_runs (owner_id, trigger) VALUES (?, ?)', ownerId, trigger).lastInsertRowid;
  const stats = emptyStats();
  const errors = [];
  const took = {};
  const step = async (name, fn) => {
    const lag = require('./lag');
    lag.mark(`discovery:${name}`);
    const t = Date.now();
    try { await fn(); } catch (e) {
      errors.push({ step: name, code: e.code || null, message: String(e.message || e).slice(0, 200) });
      logError(ownerId, 'discovery', e, { step: name });
    } finally { took[name] = Date.now() - t; lag.mark(`discovery:${name} 끝`); }
  };
  try {
    const cfg = settings.getSection('discovery');
    const src = getOwnerSettings(ownerId).sources;
    const hasTik = !!creds.resolve(ownerId, 'tikhub', { required: false });
    const hasGem = !!creds.resolve(ownerId, 'gemini', { required: false });
    const hasCp = !!creds.resolve(ownerId, 'coupang', { required: false });
    if (hasTik) {
      await step('seed', () => { stats.seeded = seedWatchlist(ownerId, cfg, src); });
      await step('watch', () => fetchWatch(ownerId, cfg, src, stats));
      await step('overseas', () => fetchOverseas(ownerId, cfg, src, stats, { force: forceOverseas }));
    }
    if (hasGem) {
      const collector = require('./collector');
      await step('classify', async () => { await collector.classifyPending(ownerId, { max: 80 }); await collector.checkVisuals(ownerId, { max: 80 }); });
      await step('identify', () => identify(ownerId, cfg, stats));
    }
    // 점수를 먼저 매겨 댓글 확인 대상(점수가 어느 정도 나온 상품)을 고르고, 댓글 반영 후 다시 매김
    await step('score0', () => { scoreAll(ownerId, cfg); });
    if (hasTik) await step('comments', () => checkComments(ownerId, cfg, stats));
    await step('score', () => { stats.scored = scoreAll(ownerId, cfg); });
    if (hasCp && hasGem) {
      await step('best', () => refreshBest(ownerId, cfg, stats));
      await step('coupang', () => coupangMatch(ownerId, cfg, stats));
      await step('score2', () => { scoreAll(ownerId, cfg); });
    }
    await step('today', () => { stats.today_added = refreshToday(ownerId, cfg); });
    if (hasGem) await step('xhs', () => fillXhsKeywords(ownerId, stats));
  } finally {
    db.run('UPDATE discovery_runs SET finished_at = ?, stats = ?, errors = ? WHERE id = ?', db.now(), db.S(stats), db.S(errors), runId);
    running.delete(ownerId);
    if (process.env.NODE_ENV !== 'test') console.log(`[discovery] owner=${ownerId} ${Object.entries(stats).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(' ')}${errors.length ? ` errors=${errors.map((e) => e.step).join(',')}` : ''} ms=${JSON.stringify(took)}`);
  }
  return { run_id: runId, stats, errors };
}

/** 작업 루프에서 1분마다: 연결된 회원별로 주기가 지난 경우 백그라운드로 한 바퀴 */
let lastTick = 0;
function owners() {
  const list = db.all("SELECT DISTINCT owner_id FROM credentials WHERE provider = 'tikhub' AND owner_id > 0").map((r) => r.owner_id);
  if (db.one("SELECT id FROM credentials WHERE provider = 'tikhub' AND owner_id = 0")) {
    for (const u of db.all("SELECT id FROM users WHERE role = 'admin'")) if (!list.includes(u.id)) list.push(u.id);
  }
  return list.filter((o) => creds.resolve(o, 'gemini', { required: false }));
}
function tick() {
  if (Date.now() - lastTick < 60000) return;
  lastTick = Date.now();
  const cfg = settings.getSection('discovery');
  for (const o of owners()) {
    if (running.has(o)) continue;
    const last = db.one('SELECT started_at FROM discovery_runs WHERE owner_id = ? ORDER BY id DESC LIMIT 1', o);
    if (last && Date.now() - ms(last.started_at) < cfg.cycle_minutes * 60000) continue;
    cycle(o, 'schedule').catch((e) => logError(o, 'discovery', e, { step: 'cycle' }));
  }
}

// ---------- 화면 ----------
function getOwned(ownerId, id) {
  const d = db.one('SELECT * FROM discovery_products WHERE id = ? AND owner_id = ?', id, ownerId);
  if (!d) throw new AppError('NOT_FOUND');
  return d;
}
function evidence(ownerId, id, limit = 4) {
  return db.all(`SELECT id, platform, username, url, text, media, posted_at, like_count, reply_count, repost_count, share_count, save_count, follower_count, comments_checked, intent_count, intent_samples, origin
    FROM threads_posts WHERE owner_id = ? AND discovery_id = ? ORDER BY (like_count + 3 * COALESCE(reply_count, 0) + 4 * COALESCE(repost_count, 0)) DESC LIMIT ?`, ownerId, id, limit)
    .map((p) => ({ ...p, text: String(p.text || '').replace(/\s+/g, ' ').slice(0, 140), image: imageUrls(p)[0] || null, media: undefined, intent_samples: db.J(p.intent_samples, []), platform_label: PLATFORM_LABEL[p.platform] || p.platform }));
}
/** 카드 사진·제목을 눌렀을 때 열 원문 게시물: 카드 사진을 가져온 글 → 없으면 반응이 가장 큰 글 */
function sourceUrl(ownerId, d) {
  const posts = db.all(`SELECT url, media FROM threads_posts WHERE owner_id = ? AND discovery_id = ? AND url IS NOT NULL AND url != ''
    ORDER BY (like_count + 3 * COALESCE(reply_count, 0) + 4 * COALESCE(repost_count, 0)) DESC LIMIT 40`, ownerId, d.id);
  const withImg = d.image_url ? posts.find((p) => imageUrls(p).includes(d.image_url)) : null;
  return (withImg || posts[0])?.url || null;
}
function decorate(ownerId, d) {
  return {
    id: d.id, name: d.name, category: d.category, brand: d.brand, model: d.model, feature: d.feature, novelty: d.novelty, novelty_reason: d.novelty_reason,
    image_url: d.image_url, stage: d.stage, qualified: !!d.qualified, total_score: d.total_score, scores: db.J(d.scores, {}), reasons: db.J(d.reasons, []),
    metrics: db.J(d.metrics, {}), xhs_keywords: db.J(d.xhs_keywords, []), coupang_status: d.coupang_status, coupang: db.J(d.coupang, null), status: d.status, product_id: d.product_id,
    recommended_on: d.recommended_on, first_seen_at: d.first_seen_at, last_seen_at: d.last_seen_at, evidence: evidence(ownerId, d.id), source_url: sourceUrl(ownerId, d),
  };
}
function view(ownerId, { tab = 'today' } = {}) {
  const cfg = settings.getSection('discovery');
  const today = kstDate();
  let rows;
  if (tab === 'recent') {
    rows = db.all(`SELECT * FROM discovery_products WHERE owner_id = ? AND recommended_on IS NOT NULL AND recommended_on < ? AND recommended_on >= ? AND status != 'dismissed'
      ORDER BY recommended_on DESC, qualified DESC, total_score DESC LIMIT 80`, ownerId, today, kstDate(Date.now() - 7 * DAY));
  } else if (tab === 'all') {
    rows = db.all(`SELECT * FROM discovery_products WHERE owner_id = ? AND status = 'new' AND scored_at IS NOT NULL AND last_seen_at >= ?
      ORDER BY qualified DESC, total_score DESC LIMIT 100`, ownerId, iso(Date.now() - 45 * DAY));
  } else {
    rows = db.all("SELECT * FROM discovery_products WHERE owner_id = ? AND recommended_on = ? AND status != 'dismissed' ORDER BY qualified DESC, total_score DESC", ownerId, today);
  }
  const lastRun = db.one('SELECT * FROM discovery_runs WHERE owner_id = ? ORDER BY id DESC LIMIT 1', ownerId);
  const pool = db.one(`SELECT COUNT(*) AS n, SUM(qualified) AS q, SUM(CASE WHEN coupang_status = 'found' THEN 1 ELSE 0 END) AS f
    FROM discovery_products WHERE owner_id = ? AND status = 'new' AND last_seen_at >= ?`, ownerId, iso(Date.now() - 45 * DAY));
  const watch = db.one('SELECT COUNT(*) AS n FROM watch_accounts WHERE owner_id = ? AND active = 1', ownerId).n;
  const overseas = kvGet(`discovery_overseas:${ownerId}`, {});
  return {
    tab, today, target: cfg.daily_target, items: rows.map((d) => decorate(ownerId, d)),
    today_count: db.one("SELECT COUNT(*) AS c FROM discovery_products WHERE owner_id = ? AND recommended_on = ? AND status != 'dismissed'", ownerId, today).c,
    running: running.has(ownerId), thresholds: cfg.thresholds,
    last_run: lastRun ? { started_at: lastRun.started_at, finished_at: lastRun.finished_at, stats: db.J(lastRun.stats, {}), errors: db.J(lastRun.errors, []) } : null,
    next_run_at: lastRun ? iso(ms(lastRun.started_at) + cfg.cycle_minutes * 60000) : null,
    pool: { total: pool.n || 0, qualified: pool.q || 0, coupang_found: pool.f || 0 }, watch_count: watch,
    overseas: overseas.at ? { at: overseas.at, douyin: overseas.douyin, xiaohongshu: overseas.xiaohongshu, errors: overseas.errors || [] } : null,
    sources: getOwnerSettings(ownerId).sources,
    connected: { tikhub: !!creds.resolve(ownerId, 'tikhub', { required: false }), gemini: !!creds.resolve(ownerId, 'gemini', { required: false }), coupang: !!creds.resolve(ownerId, 'coupang', { required: false }) },
  };
}
/** 만들기 화면용 TOP N (오늘 추천 중 아직 만들지 않은 것) */
function top(ownerId, limit = 5) {
  const rows = db.all("SELECT * FROM discovery_products WHERE owner_id = ? AND recommended_on = ? AND status = 'new' ORDER BY qualified DESC, total_score DESC LIMIT ?", ownerId, kstDate(), limit);
  return { items: rows.map((d) => decorate(ownerId, d)), running: running.has(ownerId) };
}

function dismiss(ownerId, id) {
  getOwned(ownerId, id);
  db.run("UPDATE discovery_products SET status = 'dismissed', updated_at = ? WHERE id = ?", db.now(), id);
  refreshToday(ownerId, settings.getSection('discovery')); // 빈자리 채우기
  return { ok: true };
}

/**
 * 초기화: '만드는 중' 상태를 풀어 다시 관심 없음·직접 만들기를 고를 수 있게 한다.
 * 만들던 작업은 작업 목록에서 지운다.
 * 단, 이미 발행했거나 발행 예약이 있는 작업은 기록이 남아야 하므로 작업 목록에 그대로 두고 연결만 푼다.
 */
function reset(ownerId, id) {
  const d = getOwned(ownerId, id);
  let removed = false; let kept = false;
  const p = d.product_id ? db.one('SELECT id FROM products WHERE id = ? AND owner_id = ? AND archived = 0', d.product_id, ownerId) : null;
  if (p) {
    const products = require('./products');
    kept = !!db.one("SELECT 1 FROM publication_jobs WHERE product_id = ? AND publication_status NOT IN ('cancelled', 'failed') LIMIT 1", p.id);
    if (!kept) { products.archive(ownerId, p.id); removed = true; }
  }
  db.run("UPDATE discovery_products SET status = 'new', product_id = NULL, updated_at = ? WHERE id = ?", db.now(), d.id);
  return { ok: true, removed, kept, item: decorate(ownerId, getOwned(ownerId, id)) };
}

/**
 * 발굴 상품으로 만들기 시작: 상품을 만들고 식별 정보와 쿠팡 동일 상품(발굴 단계에서 확인)을 넣어 둔다.
 */
async function start(ownerId, id) {
  const d = getOwned(ownerId, id);
  const products = require('./products');
  const matching = require('./matching');
  if (d.coupang_status !== 'found') throw new AppError('VALIDATION', { message: '쿠팡에서 같은 상품을 아직 찾지 못했어요.' });
  let product = d.product_id ? db.one('SELECT * FROM products WHERE id = ? AND owner_id = ? AND archived = 0', d.product_id, ownerId) : null;
  if (!product) {
    const ev = db.one(`SELECT id FROM threads_posts WHERE owner_id = ? AND discovery_id = ? AND platform IN ('threads','instagram') AND product_view = 'visible'
      ORDER BY like_count + 3 * COALESCE(reply_count, 0) DESC LIMIT 1`, ownerId, d.id);
    product = ev ? products.createFromPost(ownerId, ev.id, d.name) : products.createManual(ownerId, d.name);
    products.patch(ownerId, product.id, {
      title: d.name,
      attributes: {
        product_name: d.name, brand: d.brand || '', model: d.model || '', category: d.category || '', spec: '', color: '', shape: '',
        search_queries: matching.cleanQueries([d.search_query, [d.brand, d.category].filter(Boolean).join(' '), d.category]),
        extracted_at: db.now(), extracted_by: 'discovery', discovery_id: d.id,
        // 샤오홍슈 검색어도 함께 넘겨, 쿠팡 매칭·미디어 단계에서 상품 카드 아래에 계속 보이게 한다
        xhs_keywords: cleanXhsKeywords(db.J(d.xhs_keywords, [])), xhs_keywords_by: 'discovery', xhs_keywords_at: db.now(),
      },
    });
    const c = db.J(d.coupang, {});
    db.run(`INSERT INTO coupang_candidates (product_id, coupang_product_id, name, price, image, url, is_rocket, score, verdict, evidence, image_view)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(product_id, coupang_product_id) DO UPDATE SET verdict = excluded.verdict, image_view = excluded.image_view, evidence = excluded.evidence, score = excluded.score`,
    product.id, c.coupang_product_id, c.name, c.price ?? null, c.image, c.url, c.is_rocket ? 1 : 0, 95, 'same',
    db.S([{ field: 'AI 이미지 비교', expected: 'SNS 화제 상품과 동일 외형', found: `상품 발굴에서 동일 상품 확인 (${Math.round((c.confidence || 0) * 100)}%)`, result: 'match' }]), 'visible');
    db.run("UPDATE discovery_products SET status = 'picked', product_id = ?, updated_at = ? WHERE id = ?", product.id, db.now(), d.id);
  }
  // 직접 만들기: 쿠팡 동일 상품을 바로 선택해 둔다 (파트너스 링크는 다음 단계에서 만들어짐)
  if (!db.one('SELECT matched_candidate_id FROM products WHERE id = ?', product.id).matched_candidate_id) {
    const cand = db.one("SELECT id FROM coupang_candidates WHERE product_id = ? AND verdict = 'same' AND image_view = 'visible' ORDER BY score DESC LIMIT 1", product.id);
    if (cand) await matching.confirmMatch(ownerId, product.id, cand.id);
  }
  return { product: products.decorate(products.getOwned(product.id, ownerId)) };
}

// ---------- 추적 계정 관리 ----------
function listWatch(ownerId) {
  return db.all("SELECT id, platform, username, follower_count, source, hits, median_eng, last_fetched_at, last_error, fail_count FROM watch_accounts WHERE owner_id = ? AND active = 1 ORDER BY source = 'manual' DESC, hits DESC, id DESC", ownerId);
}
function parseHandle(input) {
  const s = String(input || '').trim();
  try {
    const u = new URL(s);
    const m = u.pathname.match(/^\/@?([A-Za-z0-9._]+)/);
    if (m) return { platform: /instagram\.com$/.test(u.hostname) ? 'instagram' : /threads\.(net|com)$/.test(u.hostname) ? 'threads' : null, username: m[1] };
  } catch { /* 주소가 아니면 계정명 */ }
  const name = s.replace(/^@/, '');
  return /^[A-Za-z0-9._]{1,30}$/.test(name) ? { platform: null, username: name } : null;
}
function addWatch(ownerId, { platform, username }) {
  const h = parseHandle(username);
  const plat = h?.platform || platform;
  if (!h || !KR.includes(plat)) throw new AppError('VALIDATION', { message: 'Threads·Instagram 계정명(@아이디) 또는 프로필 주소를 입력하세요.', fields: ['username'] });
  const ex = db.one('SELECT id FROM watch_accounts WHERE owner_id = ? AND platform = ? AND username = ?', ownerId, plat, h.username);
  if (ex) db.run("UPDATE watch_accounts SET active = 1, source = 'manual', fail_count = 0, last_error = NULL WHERE id = ?", ex.id);
  else db.run("INSERT INTO watch_accounts (owner_id, platform, username, source) VALUES (?,?,?,'manual')", ownerId, plat, h.username);
  return listWatch(ownerId);
}
function removeWatch(ownerId, id) {
  const r = db.run("UPDATE watch_accounts SET active = 0, source = 'removed' WHERE id = ? AND owner_id = ?", id, ownerId);
  if (!r.changes) throw new AppError('NOT_FOUND');
  return listWatch(ownerId);
}

module.exports = { cleanXhsKeywords, fillXhsKeywords, XHS_KEYWORD_RULE,
  cycle, tick, view, top, dismiss, reset, start, getOwnerSettings, saveOwnerSettings, listWatch, addWatch, removeWatch, parseHandle,
  computeScores, isIntent, nameKey, eng, kstDate, seedWatchlist, fetchWatch, fetchOverseas, identify, applyIdentity, checkComments, scoreAll,
  coupangMatch, coupangBudget, refreshToday, refreshBest, IDENTIFY_SCHEMA, timing,
};
