'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const tikhub = require('../providers/tikhub');
const threadsApi = require('../providers/threads');
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * 인기 쇼핑 스레드 수집 (게시물 단위 평가).
 * - 모든 후보를 저장하고 필터별 제외 이유를 기록한다.
 * - 공급자 오류는 실패로 기록하며 0건 성공으로 위장하지 않는다.
 * - 반응 지표가 없으면 0으로 간주하지 않고 '지표 누락'으로 제외한다.
 */
const REASONS = {
  NO_TIMESTAMP: '게시 시각 정보 없음',
  OLDER_THAN_WINDOW: '최근 기간 밖 게시물',
  FUTURE_TIMESTAMP: '게시 시각이 미래로 표시됨(시간대 오류 의심)',
  EXCLUDED_TERM: '제외 키워드 포함(다이소 등)',
  NOT_SHOPPING: '쇼핑 게시물 신호 없음',
  METRICS_MISSING: '반응 지표 누락(공급자 미제공)',
  LOW_LIKES: '좋아요 기준 미달',
  LOW_REPLIES: '댓글 기준 미달',
  LOW_REPOSTS: '리포스트 기준 미달',
};

/** threads.net / threads.com 게시물 URL 정규화 */
function parseThreadsUrl(input) {
  let u;
  try { u = new URL(String(input).trim()); } catch { return null; }
  if (!/(^|\.)threads\.(net|com)$/.test(u.hostname)) return null;
  const m = u.pathname.match(/^\/@([A-Za-z0-9._]+)\/post\/([A-Za-z0-9_-]+)/) || u.pathname.match(/^\/t\/([A-Za-z0-9_-]+)/);
  if (!m) return null;
  const username = m.length === 3 ? m[1] : null;
  const code = m.length === 3 ? m[2] : m[1];
  return { username, code, canonical: username ? `https://www.threads.com/@${username}/post/${code}` : `https://www.threads.com/t/${code}` };
}

function shoppingSignals(text, cfg) {
  const t = String(text || '').toLowerCase();
  const sig = cfg.shopping_terms.filter((w) => t.includes(w.toLowerCase()));
  if (/coupa\.ng|link\.coupang\.com|coupang\.com/.test(t)) sig.push('쿠팡 링크');
  return [...new Set(sig)];
}

function evaluatePost(p, cfg, nowMs = Date.now()) {
  const reasons = [];
  const add = (code, detail) => reasons.push({ code, label: REASONS[code], detail });
  if (!p.posted_at) add('NO_TIMESTAMP');
  else {
    const t = new Date(p.posted_at).getTime();
    if (t > nowMs + 5 * 60000) add('FUTURE_TIMESTAMP', p.posted_at);
    else if (t < nowMs - cfg.days * 86400000) add('OLDER_THAN_WINDOW', `${cfg.days}일 기준, 게시 ${p.posted_at}`);
  }
  const text = `${p.text || ''}`;
  const excluded = cfg.exclude_terms.filter((w) => text.toLowerCase().includes(w.toLowerCase()));
  if (excluded.length) add('EXCLUDED_TERM', excluded.join(', '));
  const signals = shoppingSignals(text, cfg);
  if (!signals.length) add('NOT_SHOPPING');
  const missing = [];
  if (cfg.min_likes > 0 && p.like_count == null) missing.push('좋아요');
  if (cfg.min_replies > 0 && p.reply_count == null) missing.push('댓글');
  if (cfg.min_reposts > 0 && p.repost_count == null) missing.push('리포스트');
  if (missing.length) add('METRICS_MISSING', missing.join('·'));
  if (p.like_count != null && p.like_count < cfg.min_likes) add('LOW_LIKES', `${p.like_count} < ${cfg.min_likes}`);
  if (p.reply_count != null && p.reply_count < cfg.min_replies) add('LOW_REPLIES', `${p.reply_count} < ${cfg.min_replies}`);
  if (p.repost_count != null && p.repost_count < cfg.min_reposts) add('LOW_REPOSTS', `${p.repost_count} < ${cfg.min_reposts}`);
  return { status: reasons.length ? 'rejected' : 'accepted', reasons, is_shopping: signals.length > 0, signals };
}

/**
 * 상품이 아닌 글(서비스·교육·부업·앱 홍보 등) 1차 키워드 판별. AI 분류가 최종 판단한다.
 * 광고 고지 문구("쿠팡 파트너스 활동의 일환")는 상품 글에도 들어가므로 "파트너스"만으로는 판단하지 않는다.
 */
const NON_PRODUCT_RE = /(부업|N잡|투잡|부수입|수익화|월\s?\d+\s?만\s?원?\s?(벌|수익)|돈\s?버는|무자본|퇴사|재테크|주식|코인|앱테크|강의|강좌|수강|클래스\s?(모집|오픈)|전자책|컨설팅|코칭|멘토링|노하우\s?(공유|알려)|팔로워\s?(늘|모으)|인스타\s?키우|블로그\s?(수익|키우)|파트너스\s?(하세요|시작|수익|로\s?돈)|오픈\s?채팅|카톡방|무료\s?나눔|이벤트\s?참여|대출|보험\s?(가입|추천)|분양|채용|구인)/;
function looksNonProduct(text) {
  return NON_PRODUCT_RE.test(String(text || '').replace(/쿠팡\s?파트너스\s?활동의\s?일환[^\n]*/g, ''));
}
/** 추천·검색에 쓰는 조건: 상품으로 분류됐거나 아직 분류 전(키워드상 상품 아님 표시가 없는 것) */
const PRODUCT_ONLY_SQL = "(item_type IS NULL OR item_type = 'product')";
/** 추천·검색에는 사진에서 상품 실물이 확인된 글만 (상자·포장만 보이는 글, 사진 없는 글 제외) */
const VISIBLE_SQL = "product_view = 'visible'";
const VIEW_LABEL = { packaging: '상자·포장만 보임', unclear: '사진으로 상품을 알 수 없음', no_image: '사진 없음', unavailable: '사진을 불러올 수 없음' };

function upsertPost(ownerId, p, ev, provider, runId, metricsSource) {
  const observed = db.now();
  db.run(
    `INSERT INTO threads_posts (owner_id, remote_id, shortcode, url, username, text, media, posted_at, observed_at, like_count, reply_count, repost_count, quote_count,
       metrics_source, provider, run_id, is_shopping, shopping_signals, status, reject_reasons, item_type, product_view, platform, view_count)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(owner_id, remote_id) DO UPDATE SET
       url = COALESCE(excluded.url, url), text = excluded.text, media = excluded.media, posted_at = COALESCE(excluded.posted_at, posted_at),
       observed_at = excluded.observed_at,
       like_count = COALESCE(excluded.like_count, like_count), reply_count = COALESCE(excluded.reply_count, reply_count),
       repost_count = COALESCE(excluded.repost_count, repost_count), quote_count = COALESCE(excluded.quote_count, quote_count),
       view_count = COALESCE(excluded.view_count, view_count),
       metrics_source = COALESCE(excluded.metrics_source, metrics_source), provider = excluded.provider, run_id = excluded.run_id,
       is_shopping = excluded.is_shopping, shopping_signals = excluded.shopping_signals, status = excluded.status, reject_reasons = excluded.reject_reasons,
       product_view = CASE WHEN threads_posts.product_view IS NULL OR threads_posts.product_view IN ('unavailable', 'no_image') THEN excluded.product_view ELSE threads_posts.product_view END`,
    ownerId, p.remote_id, p.shortcode, p.url, p.username, p.text, db.S(p.media || []), p.posted_at, observed,
    p.like_count, p.reply_count, p.repost_count, p.quote_count, metricsSource, provider, runId, ev.is_shopping ? 1 : 0, db.S(ev.signals), ev.status, db.S(ev.reasons),
    ev.is_shopping && looksNonProduct(p.text) ? 'service_hint' : null,
    visualUrls(p.media).length ? null : 'no_image',
    ['instagram', 'douyin', 'xiaohongshu'].includes(p.platform) ? p.platform : 'threads', p.view_count ?? null,
  );
  return db.one('SELECT * FROM threads_posts WHERE owner_id = ? AND remote_id = ?', ownerId, p.remote_id);
}

function pickProvider(ownerId) {
  if (creds.resolve(ownerId, 'tikhub', { required: false })) return 'tikhub';
  // Threads 공식 키워드 검색: 기본 Threads 계정에 권한이 있을 때 (예전 단일 연결도 확인)
  const acc = db.one("SELECT meta FROM threads_accounts WHERE owner_id = ? ORDER BY is_default DESC, id LIMIT 1", ownerId);
  if (acc && db.J(acc.meta, {}).keyword_search === 'granted') return 'threads';
  const t = creds.resolve(ownerId, 'threads', { required: false });
  if (t && t._meta.keyword_search === 'granted') return 'threads';
  throw new AppError('COLLECT_NO_PROVIDER');
}

const running = new Set();

/**
 * TikHub 일시 오류(400 "Please retry"·429·5xx·시간 초과)는 과금되지 않으므로 간격을 늘려 최대 3회 재시도.
 * 그래도 실패하면 첫 페이지는 최신글 검색(search_recent)으로 한 번 더 시도한다.
 */
const TRANSIENT = ['PROVIDER_UNAVAILABLE', 'PROVIDER_TIMEOUT', 'PROVIDER_NETWORK', 'PROVIDER_RATE_LIMITED'];
const isTransient = (e) => TRANSIENT.includes(e.code) || (e.code === 'PROVIDER_BAD_REQUEST' && /retry/i.test(String(e.detail || '')));
async function searchWithRetry(ownerId, kw, cursor) {
  const wait = (ms) => new Promise((r) => setTimeout(r, process.env.NODE_ENV === 'test' ? 5 : ms));
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await tikhub.searchThreads(ownerId, kw, cursor);
    } catch (e) {
      last = e;
      if (!isTransient(e)) throw e;
      if (attempt < 3) await wait([3000, 8000, 15000][attempt]);
    }
  }
  if (!cursor) {
    try {
      const r = await tikhub.searchThreads(ownerId, kw, null, { fallback: true });
      console.warn(`[collect] owner=${ownerId} kw="${kw}" 주 검색 실패 → 최신글 검색으로 대신 수집 (${r.posts.length}건)`);
      return { ...r, next: null };
    } catch (e2) { if (!isTransient(e2)) throw e2; }
  }
  throw last;
}

/** 인스타그램 해시태그: 일시 오류는 2회 재시도 후 대체 경로(v2) 1회 */
async function igWithRetry(ownerId, kw, cursor) {
  const wait = (ms) => new Promise((r) => setTimeout(r, process.env.NODE_ENV === 'test' ? 5 : ms));
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return await tikhub.searchInstagram(ownerId, kw, cursor); } catch (e) {
      last = e;
      if (!isTransient(e)) break;
      if (attempt < 2) await wait([3000, 8000][attempt]);
    }
  }
  // 인증·결제 오류는 대체 경로도 똑같이 실패하므로 바로 중단
  if (!cursor && !['PROVIDER_AUTH_FAILED', 'PROVIDER_PAYMENT_REQUIRED'].includes(last?.code)) {
    try { return { ...(await tikhub.searchInstagram(ownerId, kw, null, { fallback: true })), next: null }; } catch { /* 처음 오류를 알림 */ }
  }
  throw last;
}

/** 수집 게시물 현황 (검색 결과가 없을 때 원인 안내·서버 로그용, 집계만) */
function diagnostics(ownerId, f = getFilter(ownerId)) {
  const { since, until } = ageWindow(f.days);
  const r = db.one(`SELECT COUNT(*) AS total,
      SUM(is_shopping = 1) AS shopping,
      SUM(is_shopping = 1 AND posted_at >= ? AND posted_at <= ?) AS in_period,
      SUM(is_shopping = 1 AND posted_at > ?) AS too_recent,
      SUM(like_count IS NULL) AS no_likes,
      MAX(like_count) AS max_likes, MAX(reply_count) AS max_replies, MAX(repost_count) AS max_reposts,
      SUM(posted_at < ?) AS older, MIN(posted_at) AS oldest, MAX(posted_at) AS newest
    FROM threads_posts WHERE owner_id = ? AND hidden = 0`, since, until, until, since, ownerId);
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v ?? 0]));
}

async function run(ownerId, trigger = 'manual', { keywords } = {}) {
  if (running.has(ownerId)) throw new AppError('COLLECT_ALREADY_RUNNING');
  const provider = pickProvider(ownerId);
  const cfg = settings.getSection('collection');
  const kws = (keywords && keywords.length ? keywords : cfg.keywords).slice(0, 30);
  const sources = getFilter(ownerId).sources;
  const runId = Number(db.run('INSERT INTO collection_runs (owner_id, trigger, provider, keywords) VALUES (?,?,?,?)', ownerId, trigger, provider, db.S(kws)).lastInsertRowid);
  running.add(ownerId);
  const seen = new Map();
  const errors = [];
  try {
    for (const kw of sources.includes('threads') ? kws : []) {
      try {
        if (provider === 'tikhub') {
          let cursor;
          for (let page = 0; page < cfg.max_pages_per_keyword; page++) {
            let r;
            try {
              r = await searchWithRetry(ownerId, kw, cursor);
            } catch (e) {
              // 다음 페이지 실패는 첫 페이지 결과를 살리고 이 키워드만 마침 (오류로 집계하지 않음)
              if (page > 0) { console.warn(`[collect] owner=${ownerId} kw="${kw}" page=${page + 1} 실패(무시): ${e.code} ${String(e.detail || '').slice(0, 160)}`); break; }
              throw e;
            }
            r.posts.forEach((p) => seen.set(p.remote_id, p));
            if (!r.next || r.next === cursor) break;
            cursor = r.next;
          }
        } else {
          const since = Math.floor((Date.now() - cfg.days * 86400000) / 1000);
          const items = await threadsApi.keywordSearch(ownerId, kw, { since });
          for (const it of items) {
            seen.set(String(it.id), {
              remote_id: String(it.id), shortcode: it.shortcode || null, url: it.permalink || null, username: it.username || null,
              text: it.text || '', posted_at: it.timestamp ? new Date(it.timestamp).toISOString() : null,
              like_count: null, reply_count: null, repost_count: null, quote_count: null,
              media: it.media_url ? [{ type: it.media_type === 'VIDEO' ? 'video' : 'image', url: it.media_url }] : [],
            });
          }
        }
      } catch (e) {
        errors.push({ keyword: kw, code: e.code || 'UNKNOWN', message: e.message, detail: e.detail });
        console.warn(`[collect] owner=${ownerId} kw="${kw}" 실패: ${e.code} ${String(e.detail || e.message || '').slice(0, 200)}`);
        logError(ownerId, 'collect', e, { keyword: kw, provider });
        // 인증/결제 오류는 이후 키워드도 동일하게 실패하므로 즉시 중단
        if (['PROVIDER_AUTH_FAILED', 'PROVIDER_PAYMENT_REQUIRED', 'PROVIDER_NOT_CONFIGURED'].includes(e.code)) break;
      }
    }
    // 인스타그램: 키워드를 해시태그로 (TikHub 필요)
    if (sources.includes('instagram')) {
      if (provider !== 'tikhub') errors.push({ keyword: 'Instagram', code: 'COLLECT_NO_PROVIDER', message: '인스타그램 수집은 TikHub 연결이 필요해요.' });
      else {
        for (const kw of kws) {
          try {
            let cursor;
            for (let page = 0; page < cfg.max_pages_per_keyword; page++) {
              let r;
              try { r = await igWithRetry(ownerId, kw, cursor); } catch (e) {
                if (page > 0) { console.warn(`[collect] owner=${ownerId} IG #${kw} page=${page + 1} 실패(무시): ${e.code}`); break; }
                throw e;
              }
              r.posts.forEach((p) => seen.set(p.remote_id, p));
              if (!r.next || r.next === cursor) break;
              cursor = r.next;
            }
          } catch (e) {
            errors.push({ keyword: `IG #${kw.replace(/\s+/g, '')}`, code: e.code || 'UNKNOWN', message: e.message, detail: e.detail });
            console.warn(`[collect] owner=${ownerId} IG #${kw} 실패: ${e.code} ${String(e.detail || e.message || '').slice(0, 200)}`);
            logError(ownerId, 'collect', e, { keyword: kw, provider, platform: 'instagram' });
            if (['PROVIDER_AUTH_FAILED', 'PROVIDER_PAYMENT_REQUIRED', 'PROVIDER_FORBIDDEN'].includes(e.code)) break;
          }
        }
      }
    }
    let accepted = 0;
    let rejected = 0;
    const summary = {};
    for (const p of seen.values()) {
      const ev = evaluatePost(p, cfg);
      upsertPost(ownerId, p, ev, provider, runId, provider === 'tikhub' ? 'tikhub' : null);
      if (ev.status === 'accepted') accepted++;
      else {
        rejected++;
        for (const r of ev.reasons) summary[r.code] = (summary[r.code] || 0) + 1;
      }
    }
    const status = errors.length === 0 ? 'success' : (seen.size > 0 ? 'partial' : 'failed');
    console.log(`[collect] owner=${ownerId} run=${runId} ${status} 키워드 ${kws.length}개 중 실패 ${errors.length} · 게시물 ${seen.size}건 · ${JSON.stringify(diagnostics(ownerId))}`);
    const firstErr = errors[0];
    db.run(`UPDATE collection_runs SET status = ?, fetched_count = ?, accepted_count = ?, rejected_count = ?, rejection_summary = ?, error_code = ?, error_message = ?, finished_at = ? WHERE id = ?`,
      status, seen.size, accepted, rejected, db.S({ reasons: summary, errors }), firstErr?.code || null,
      firstErr ? `${firstErr.message}${firstErr.detail ? ` (${firstErr.detail})` : ''}` : null, db.now(), runId);
    if (process.env.NODE_ENV !== 'test') classifyPending(ownerId).then(() => checkVisuals(ownerId)).catch(() => {});
    return getRun(runId);
  } catch (e) {
    db.run('UPDATE collection_runs SET status = ?, error_code = ?, error_message = ?, finished_at = ? WHERE id = ?', 'failed', e.code || 'UNKNOWN', e.message, db.now(), runId);
    throw e;
  } finally {
    running.delete(ownerId);
  }
}

/** 사용자가 제공한 원문 URL 진단: 실제 게시물 ID·지표·URL 조회 후 정확한 제외 이유 표시 */
async function inspectUrl(ownerId, url) {
  const parsed = parseThreadsUrl(url);
  if (!parsed) throw new AppError('POST_URL_INVALID');
  if (!creds.resolve(ownerId, 'tikhub', { required: false })) {
    throw new AppError('COLLECT_NO_PROVIDER', { message: '타인 게시물의 반응 지표 조회에는 TikHub 연결이 필요합니다.', hint: 'Threads 공식 API는 본인 게시물 외의 좋아요·댓글 수를 제공하지 않습니다. API 연결에서 TikHub를 등록하세요.' });
  }
  const runId = Number(db.run('INSERT INTO collection_runs (owner_id, trigger, provider, keywords) VALUES (?,?,?,?)', ownerId, 'url', 'tikhub', db.S([parsed.canonical])).lastInsertRowid);
  try {
    let posts = await tikhub.threadsPostDetail(ownerId, { url: parsed.canonical });
    if (!posts.length) posts = await tikhub.threadsPostDetail(ownerId, { postId: parsed.code });
    // 응답에 답글 등 다른 게시물이 섞일 수 있으므로 shortcode 일치 항목 우선
    const target = posts.find((p) => p.shortcode === parsed.code) || null;
    if (!target) {
      db.run('UPDATE collection_runs SET status = ?, fetched_count = ?, error_code = ?, error_message = ?, finished_at = ? WHERE id = ?',
        'failed', posts.length, 'PROVIDER_BAD_RESPONSE', `응답 ${posts.length}건 중 코드 ${parsed.code} 게시물 없음`, db.now(), runId);
      throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'tikhub', message: '공급자 응답에서 해당 게시물을 찾지 못했습니다.', detail: `응답 게시물 ${posts.length}건, 코드 ${parsed.code} 불일치` });
    }
    if (!target.url) target.url = parsed.canonical;
    const cfg = settings.getSection('collection');
    const ev = evaluatePost(target, cfg);
    const row = upsertPost(ownerId, target, ev, 'tikhub', runId, 'tikhub');
    db.run('UPDATE collection_runs SET status = ?, fetched_count = 1, accepted_count = ?, rejected_count = ?, rejection_summary = ?, finished_at = ? WHERE id = ?',
      'success', ev.status === 'accepted' ? 1 : 0, ev.status === 'rejected' ? 1 : 0, db.S({ reasons: Object.fromEntries(ev.reasons.map((r) => [r.code, 1])) }), db.now(), runId);
    return { post: decoratePost(row), evaluation: ev };
  } catch (e) {
    if (e.code !== 'PROVIDER_BAD_RESPONSE') {
      db.run('UPDATE collection_runs SET status = ?, error_code = ?, error_message = ?, finished_at = ? WHERE id = ? AND finished_at IS NULL', 'failed', e.code || 'UNKNOWN', e.message, db.now(), runId);
    }
    throw e;
  }
}

function getRun(id) {
  const r = db.one('SELECT * FROM collection_runs WHERE id = ?', id);
  return r && { ...r, keywords: db.J(r.keywords, []), rejection_summary: db.J(r.rejection_summary, {}) };
}

function status(ownerId) {
  const lastSuccess = db.one("SELECT * FROM collection_runs WHERE owner_id = ? AND trigger != 'url' AND status IN ('success','partial') ORDER BY id DESC LIMIT 1", ownerId);
  const lastFailure = db.one("SELECT * FROM collection_runs WHERE owner_id = ? AND status = 'failed' ORDER BY id DESC LIMIT 1", ownerId);
  const last = db.one('SELECT * FROM collection_runs WHERE owner_id = ? ORDER BY id DESC LIMIT 1', ownerId);
  let provider = null;
  try { provider = pickProvider(ownerId); } catch { provider = null; }
  return {
    running: running.has(ownerId),
    provider,
    last_success: lastSuccess ? getRun(lastSuccess.id) : null,
    last_failure: lastFailure ? getRun(lastFailure.id) : null,
    last_run: last ? getRun(last.id) : null,
  };
}

/** API 최초 정상 연결 시 1회 자동 수집 */
/** 정기 자동 수집: 마지막 수집(성공·일부 실패)이 주기보다 오래됐으면 백그라운드로 수집 */
function maybeScheduledCollect(ownerId) {
  const hours = Number(settings.getSection('collection').auto_interval_hours) || 0;
  if (hours <= 0 || running.has(ownerId)) return false;
  try { pickProvider(ownerId); } catch { return false; }
  const last = db.one("SELECT started_at, status, error_code FROM collection_runs WHERE owner_id = ? AND trigger != 'url' ORDER BY id DESC LIMIT 1", ownerId);
  const elapsed = last ? Date.now() - new Date(last.started_at).getTime() : Infinity;
  // 직전 수집이 일시 오류로 전부 실패했으면 다음 주기까지 기다리지 않고 30분 뒤 다시 (마지막 성공 이후 최대 4번)
  const lastOk = db.one("SELECT MAX(started_at) AS t FROM collection_runs WHERE owner_id = ? AND trigger != 'url' AND status IN ('success','partial')", ownerId)?.t;
  const failsSinceOk = db.one("SELECT COUNT(*) AS n FROM collection_runs WHERE owner_id = ? AND trigger != 'url' AND status = 'failed' AND started_at > ?", ownerId, lastOk || '').n;
  const retrySoon = last?.status === 'failed' && TRANSIENT.concat('PROVIDER_BAD_REQUEST').includes(last.error_code) && failsSinceOk <= 4 && elapsed >= 30 * 60000;
  if (last && elapsed < hours * 3600000 && !retrySoon) return false;
  run(ownerId, 'schedule').catch((e) => logError(ownerId, 'collect', e, { trigger: 'schedule' }));
  return true;
}

function maybeAutoCollect(ownerId) {
  const any = db.one("SELECT id FROM collection_runs WHERE owner_id = ? AND trigger != 'url' AND status IN ('success','partial') LIMIT 1", ownerId);
  if (any || running.has(ownerId)) return false;
  try { pickProvider(ownerId); } catch { return false; }
  run(ownerId, 'auto').catch((e) => logError(ownerId, 'collect', e, { trigger: 'auto' }));
  return true;
}

function decoratePost(r) {
  return { ...r, media: db.J(r.media, []), shopping_signals: db.J(r.shopping_signals, []), reject_reasons: db.J(r.reject_reasons, []) };
}

function list(ownerId, { status: st = 'accepted', limit = 100, sort = 'likes' } = {}) {
  const order = { likes: 'like_count DESC', replies: 'reply_count DESC', recent: 'posted_at DESC', reposts: 'repost_count DESC' }[sort] || 'like_count DESC';
  const rows = db.all(`SELECT * FROM threads_posts WHERE owner_id = ? AND status = ? AND hidden = 0 ORDER BY ${order} NULLS LAST, id DESC LIMIT ?`, ownerId, st, Math.min(500, limit));
  return rows.map(decoratePost);
}

/**
 * 사용자 필터 검색: 기간(필수) + 좋아요·댓글·리포스트 중 체크한 항목(1개 이상)을 AND 조건으로 적용.
 * 쇼핑 신호가 없는 글·다이소 등 제외어 포함 글·시각 오류 글은 항상 제외한다. 한 페이지 10개.
 */
const SEARCH_PAGE_SIZE = 10;
/**
 * 추천 기간: 게시된 지 7일 ~ 90일 된 글만 추천·검색한다.
 * 최근 7일 안에 다른 계정이 올린 상품을 바로 따라 올리면 같은 상품이 너무 가까운 시기에 겹치므로 제외.
 * 필터의 "기간(days)"은 가장 오래된 쪽 한계(14·30·60·90일 전)를 고른다.
 */
const MIN_AGE_DAYS = 7;
const MAX_AGE_DAYS = 90;
const FILTER_DAYS = [14, 30, 60, 90];
const PLATFORMS = ['threads', 'instagram'];
const DEFAULT_FILTER = { days: 90, sources: ['threads', 'instagram'], likes: { on: true, min: 10 }, replies: { on: false, min: 5 }, reposts: { on: false, min: 5 } };
/** 플랫폼 조건 SQL (화이트리스트 값만 사용) */
const platformSql = (sources) => `platform IN (${(sources && sources.length ? sources : PLATFORMS).filter((x) => PLATFORMS.includes(x)).map((x) => `'${x}'`).join(',')})`;
const ageWindow = (days, now = Date.now()) => ({ since: new Date(now - days * 86400000).toISOString(), until: new Date(now - MIN_AGE_DAYS * 86400000).toISOString() });
function normalizeFilter(f = {}, { lenient = false } = {}) {
  const out = { days: FILTER_DAYS.includes(Number(f.days)) ? Number(f.days) : lenient ? MAX_AGE_DAYS : null };
  if (!out.days) throw new AppError('VALIDATION', { message: `기간은 ${FILTER_DAYS.join('·')}일 전 중에서 선택하세요.`, fields: ['days'] });
  // 끌어올 곳: Threads·Instagram 중 하나 이상 (예전 저장 필터에는 없음 → 둘 다)
  const src = Array.isArray(f.sources) ? [...new Set(f.sources.filter((x) => PLATFORMS.includes(x)))] : null;
  if (src && !src.length && !lenient) throw new AppError('VALIDATION', { message: 'Threads·Instagram 중 하나 이상을 선택하세요.', fields: ['sources'] });
  out.sources = src && src.length ? PLATFORMS.filter((x) => src.includes(x)) : [...DEFAULT_FILTER.sources];
  for (const k of ['likes', 'replies', 'reposts']) {
    const v = f[k] || {};
    const min = Number(v.min ?? DEFAULT_FILTER[k].min);
    if (!Number.isFinite(min) || min < 0 || min > 10000000) throw new AppError('VALIDATION', { message: '최소 수치는 0 이상의 숫자로 입력하세요.', fields: [k] });
    out[k] = { on: !!v.on, min: Math.floor(min) };
  }
  if (!out.likes.on && !out.replies.on && !out.reposts.on) throw new AppError('VALIDATION', { message: '좋아요·댓글·리포스트 중 하나 이상을 선택하세요.' });
  return out;
}
function getFilter(ownerId) {
  const row = db.one('SELECT value FROM settings WHERE key = ?', `threads_filter:${ownerId}`);
  try { return row ? normalizeFilter(db.J(row.value, {}), { lenient: true }) : structuredClone(DEFAULT_FILTER); } catch { return structuredClone(DEFAULT_FILTER); }
}
function saveFilter(ownerId, f) {
  const n = normalizeFilter(f);
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, `threads_filter:${ownerId}`, db.S(n), db.now());
  return n;
}
/** 저장된 필터 + 상품명(검색어)로 검색 */
function searchSaved(ownerId, { q, sort, page, pageSize } = {}) {
  const f = getFilter(ownerId);
  const out = search(ownerId, { days: f.days, sources: f.sources, likes: f.likes.on ? f.likes.min : undefined, replies: f.replies.on ? f.replies.min : undefined, reposts: f.reposts.on ? f.reposts.min : undefined, q, sort, page, pageSize });
  return { ...out, filter: f, ...(out.total === 0 ? { diagnostics: diagnostics(ownerId, f) } : {}) };
}

function search(ownerId, { days, sources, likes, replies, reposts, q, sort = 'likes', page = 1, pageSize } = {}) {
  const size = Math.min(20, Math.max(1, Math.floor(Number(pageSize) || SEARCH_PAGE_SIZE)));
  const d = Number(days);
  if (!Number.isInteger(d) || d < MIN_AGE_DAYS + 1 || d > MAX_AGE_DAYS) throw new AppError('VALIDATION', { message: `기간은 ${MIN_AGE_DAYS + 1}~${MAX_AGE_DAYS}일 전 사이로 선택하세요.`, fields: ['days'] });
  const metrics = [['like_count', likes], ['reply_count', replies], ['repost_count', reposts]].filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (!metrics.length) throw new AppError('VALIDATION', { message: '좋아요·댓글·리포스트 중 하나 이상을 선택하세요.' });
  const where = ['owner_id = ?', 'hidden = 0', 'is_shopping = 1', PRODUCT_ONLY_SQL, 'posted_at IS NOT NULL', 'posted_at >= ?', 'posted_at <= ?',
    "COALESCE(reject_reasons, '') NOT LIKE '%EXCLUDED_TERM%'", platformSql(sources)];
  const w = ageWindow(d);
  const args = [ownerId, w.since, w.until];
  for (const [col, v] of metrics) {
    const min = Number(v);
    if (!Number.isFinite(min) || min < 0) throw new AppError('VALIDATION', { message: '최소 수치는 0 이상의 숫자로 입력하세요.' });
    where.push(`${col} IS NOT NULL AND ${col} >= ?`);
    args.push(Math.floor(min));
  }
  const term = String(q || '').trim().slice(0, 100);
  if (term) {
    // 상품명: 공백으로 나눈 단어가 본문에 모두 포함 (AND)
    for (const w of term.split(/\s+/).slice(0, 5)) {
      where.push("text LIKE ? ESCAPE '\\'");
      args.push(`%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
  }
  const order = { likes: 'like_count DESC', replies: 'reply_count DESC', reposts: 'repost_count DESC', recent: 'posted_at DESC' }[sort] || 'like_count DESC';
  // 같은 조건에서 사진 확인 상태별 개수 (확인 중인 글은 백그라운드로 바로 확인)
  const views = db.all(`SELECT product_view AS v, COUNT(*) AS c FROM threads_posts WHERE ${where.join(' AND ')} GROUP BY product_view`, ...args);
  const checking = views.find((x) => x.v === null)?.c || 0;
  const hiddenNoView = views.filter((x) => x.v && x.v !== 'visible').reduce((a, x) => a + x.c, 0);
  if (checking && process.env.NODE_ENV !== 'test') checkVisuals(ownerId).catch(() => {});
  where.push(VISIBLE_SQL);
  const total = db.one(`SELECT COUNT(*) AS c FROM threads_posts WHERE ${where.join(' AND ')}`, ...args).c;
  const pages = Math.max(1, Math.ceil(total / size));
  const pg = Math.min(Math.max(1, Math.floor(Number(page) || 1)), pages);
  const rows = db.all(`SELECT * FROM threads_posts WHERE ${where.join(' AND ')} ORDER BY ${order} NULLS LAST, id DESC LIMIT ? OFFSET ?`, ...args, size, (pg - 1) * size);
  return { items: rows.map(decoratePost), total, page: pg, pages, page_size: size, visual: { checking, hidden: hiddenNoView } };
}

/**
 * 만들기 화면 추천: 지금 가장 핫한 쇼핑 스레드 상품 TOP N
 * 핫 점수 = 반응 가중합 ÷ (경과 시간 + 2)^1.3  — 최근에 짧은 시간 동안 반응이 몰린 글일수록 높음
 *   반응 가중합 = 좋아요 + 댓글×3 + 리포스트×4 + 인용×3  (댓글·리포스트는 "어디서 샀냐"·공유 등 구매 의도가 강함)
 * 같은 계정은 1개만, 이미 작업을 시작한 글과 다이소·비쇼핑 글은 제외, 최근 14일(부족하면 30일) 안에서 고른다.
 */
function hotScore(p, nowMs = Date.now(), minAgeH = 0) {
  const ageH = Math.max(0, (nowMs - new Date(p.posted_at).getTime()) / 3600000);
  const eng = (p.like_count || 0) + (p.reply_count || 0) * 3 + (p.repost_count || 0) * 4 + (p.quote_count || 0) * 3;
  // 추천 구간(7일 전부터) 안에서의 경과 시간으로 감쇠: 7일 된 글이 구간 안에서 가장 "최근"
  const effH = Math.max(0, ageH - minAgeH);
  return { score: eng / (effH + 2) ** 1.3, ageH, eng };
}
function hotReasons(p, h) {
  const r = [];
  if (h.ageH < 48) r.push(`${Math.max(1, Math.round(h.ageH))}시간 전 게시`);
  else r.push(`${Math.round(h.ageH / 24)}일 전 게시`);
  const perHour = (p.like_count || 0) / Math.max(1, h.ageH);
  if (perHour >= 1) r.push(`시간당 좋아요 ${perHour >= 10 ? Math.round(perHour) : perHour.toFixed(1)}`);
  if ((p.reply_count || 0) >= 10 && (p.reply_count || 0) >= (p.like_count || 0) * 0.15) r.push('댓글 반응 높음');
  if ((p.repost_count || 0) >= 5) r.push('공유 많음');
  return r;
}
async function hotPicks(ownerId, limit = 5) {
  for (let round = 0; round < 3; round++) {
    const { out, pending } = rankHot(ownerId, limit);
    if (!pending.length || !creds.resolve(ownerId, 'gemini', { required: false })) return out;
    const r = await checkVisuals(ownerId, { ids: pending });
    if (!r.checked) return out;
  }
  return rankHot(ownerId, limit).out;
}

/** 기다리지 않는 핫 TOP: 지금 확인된 글만 바로 주고, 순위 안의 미확인 글은 백그라운드로 사진 확인 (화면은 잠시 뒤 다시 불러옴) */
function hotPicksNow(ownerId, limit = 5) {
  const { out, pending } = rankHot(ownerId, limit);
  if (pending.length && creds.resolve(ownerId, 'gemini', { required: false }) && process.env.NODE_ENV !== 'test') checkVisuals(ownerId, { ids: pending }).catch(() => {});
  return { items: out, checking: pending.length };
}

/** 핫 순위 계산: 실물 확인된 글만 결과에 넣고, 순위 안에 드는 미확인 글은 pending 으로 돌려준다 */
function rankHot(ownerId, limit) {
  const now = Date.now();
  const pick = (days) => db.all(`SELECT * FROM threads_posts WHERE owner_id = ? AND hidden = 0 AND is_shopping = 1 AND ${PRODUCT_ONLY_SQL} AND posted_at IS NOT NULL
      AND (product_view IS NULL OR ${VISIBLE_SQL}) AND ${platformSql(getFilter(ownerId).sources)}
      AND posted_at >= ? AND posted_at <= ? AND like_count IS NOT NULL AND COALESCE(reject_reasons, '') NOT LIKE '%EXCLUDED_TERM%'
      AND id NOT IN (SELECT source_post_id FROM products WHERE owner_id = ? AND source_post_id IS NOT NULL)`,
  ownerId, ageWindow(days, now).since, ageWindow(days, now).until, ownerId);
  // 게시 7일~45일 된 글에서 먼저 고르고, 부족하면 90일까지
  let rows = pick(45);
  if (rows.length < limit) rows = pick(MAX_AGE_DAYS);
  let scored = rows.map((p) => ({ p, h: hotScore(p, now, MIN_AGE_DAYS * 24) })).sort((a, b) => b.h.score - a.h.score);
  // 반응이 거의 없는 글(반응 점수 20 미만)은 뒤로: 기준을 넘는 글이 충분하면 그것만 사용
  const solid = scored.filter((x) => x.h.eng >= 20);
  if (solid.length >= limit) scored = solid;
  else scored = [...solid, ...scored.filter((x) => x.h.eng < 20)];
  const out = [];
  const pending = [];
  const users = new Set();
  for (const { p, h } of scored) {
    const u = (p.username || '').toLowerCase();
    if (u && users.has(u)) continue;
    if (p.product_view == null) { if (pending.length < 12) pending.push(p.id); continue; }
    users.add(u);
    out.push({ ...decoratePost(p), hot_score: Math.round(h.score * 10) / 10, hot_reasons: hotReasons(p, h) });
    if (out.length >= limit) break;
  }
  return { out, pending };
}

/** 인기 탭 트렌드 키워드: 기간 안 쇼핑 글에서 반응 가중치로 많이 등장한 단어 */
const TREND_STOP = new Set(['만원대', '천원대', '분들', '사이즈', '가지', '자주', '가장', '정말로', '이거는', '저도', '여기서', '보내', '남겨', '남겨주세', '댓글로', '프로필', '링크는', '구매링크', '정보는', '가격', '할인가', '최저가', '로켓', '로켓배송', '무료배송', '배송', '후기', '리뷰', '광고', '협찬', '추천템', '꿀템', '살림템', '인생템', '필수템', '육아템', '자취템', '주방템', '아이템', '제품명', '상품명', '쿠팡추천', '쿠팡추천템', '쿠팡템', '오늘의', '이번엔', '진짜로', '완전히', '너무너무', '그리고', '진짜', '너무', '이거', '이건', '정말', '완전', '그냥', '제가', '저는', '우리', '이렇게', '있어요', '있는', '하는', '해서', '했는데', '근데', '추천', '추천템', '쿠팡', '링크', '댓글', '구매', '제품', '상품', '정보', '프로필', '내돈내산', '꿀템', '살림템', '사용', '사세요', '할인', '최저가', '쇼핑', '득템', '강추', '여기', '이번', '오늘', '하나', '같아요', '있음', '없음', '좋아요', '좋은', '좋아', '하면', '해요', '합니다', '입니다', '있습니다', '때문에', '어디서', '샀어요', '샀냐', '궁금', '공유']);
/** AI 키워드 정리: 짧은 명사만, 일반 쇼핑어·광고 문구 제외 */
function cleanKeywords(list) {
  const out = [];
  for (const k0 of Array.isArray(list) ? list : []) {
    const k = String(k0 || '').replace(/[#@"'“”‘’()[\]{}.,!?~]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20);
    if (k.length < 2 || TREND_STOP.has(k.replace(/\s/g, '')) || out.includes(k)) continue;
    out.push(k);
  }
  return out.slice(0, 3);
}
// 동사·형용사·안내 문구 어미 (예: 보내드릴게, 남겨주시면, 있어서) — 단어 방식 대체 집계에서 제외
const TREND_VERBISH = /(드릴게|드려요|드림|주시면|주세요|주셔|해요|했어|하는|하면|하고|해서|있어|있어서|없어|같아|싶어|봤어|어요|아요|게요|네요|죠|니다|습니다|시면|으면|면서|는데|지만|거든|라서|이라|였어|됐어|된다|한다|할게|줄게|세요|세$|서$|게$|면$|어$|고$|지$)$/;
/** 조사 떼기: 받침에 맞는 조사만 (예: 스프레이의 '이'는 조사가 아님) */
function stripParticle(w) {
  const batchim = (ch) => { const c = ch.charCodeAt(0) - 0xac00; return c >= 0 && c < 11172 && c % 28 !== 0; };
  for (const sfx of ['에서', '까지', '부터', '처럼', '이랑', '으로', '랑', '에', '의', '도', '만', '요', '은', '을', '이', '과', '는', '를', '가', '와', '로']) {
    if (!w.endsWith(sfx) || w.length - sfx.length < 2) continue;
    const prev = w[w.length - sfx.length - 1];
    if (['은', '을', '이', '과', '으로'].includes(sfx) && !batchim(prev)) continue; // 받침 뒤에만 오는 조사
    if (['는', '를', '가', '와'].includes(sfx) && batchim(prev)) continue;       // 받침 없는 말 뒤에만 오는 조사
    return w.slice(0, -sfx.length);
  }
  return w;
}
function trends(ownerId, { days = 7, limit = 12 } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const rows = db.all(`SELECT text, keywords, like_count, reply_count, repost_count FROM threads_posts WHERE owner_id = ? AND hidden = 0 AND is_shopping = 1 AND ${PRODUCT_ONLY_SQL} AND ${platformSql(getFilter(ownerId).sources)}
      AND posted_at >= ? AND COALESCE(reject_reasons, '') NOT LIKE '%EXCLUDED_TERM%'`, ownerId, since);
  const score = new Map();
  const count = new Map();
  const add = (word, w) => { score.set(word, (score.get(word) || 0) + w); count.set(word, (count.get(word) || 0) + 1); };
  // AI 가 뽑은 상품 키워드가 있는 글이 절반 이상이면 그것만으로 (상품명 위주의 트렌드)
  const withKw = rows.filter((r) => db.J(r.keywords, []).length);
  const useAi = withKw.length >= Math.max(3, rows.length * 0.5);
  for (const r of useAi ? withKw : rows) {
    const w = 1 + Math.log10(1 + (r.like_count || 0) + (r.reply_count || 0) * 3 + (r.repost_count || 0) * 4);
    if (useAi) { for (const k of new Set(db.J(r.keywords, []))) add(k, w); continue; }
    const words = new Set(String(r.text || '').replace(/https?:\/\/\S+/g, ' ').replace(/[#@][^\s]+/g, ' ').match(/[가-힣A-Za-z]{2,}/g) || []);
    for (let word of words) {
      word = stripParticle(word);
      if (word.length < 2 || TREND_STOP.has(word) || TREND_VERBISH.test(word) || /^[A-Za-z]{1,2}$/.test(word)) continue;
      add(word, w);
    }
  }
  return [...score.entries()].filter(([w]) => count.get(w) >= 2).sort((a, b) => b[1] - a[1]).slice(0, limit)
    .map(([word, sc]) => ({ word, posts: count.get(word), score: Math.round(sc * 10) / 10 }));
}

/**
 * AI 상품 분류: 쇼핑 글이 실제 구매 가능한 "물건"을 소개하는지 Gemini 로 판별해 item_type 저장.
 * 미분류(NULL)·키워드 추정(service_hint) 글을 25개씩 묶어 처리 (호출당 비용 추정치 기록).
 */
const classifying = new Set();
async function classifyPending(ownerId, { max = 200 } = {}) {
  if (classifying.has(ownerId)) return { classified: 0, skipped: 'running' };
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return { classified: 0, skipped: 'no_gemini' };
  classifying.add(ownerId);
  const gemini = require('../providers/gemini');
  let done = 0;
  try {
    while (done < max) {
      const rows = db.all(`SELECT id, text FROM threads_posts WHERE owner_id = ? AND is_shopping = 1 AND platform IN ('threads', 'instagram')
          AND (item_type IS NULL OR item_type = 'service_hint' OR (item_type = 'product' AND keywords IS NULL AND posted_at >= ?))
          ORDER BY posted_at DESC LIMIT 25`, ownerId, new Date(Date.now() - 90 * 86400000).toISOString());
      if (!rows.length) break;
      const list = rows.map((r) => `[${r.id}] ${String(r.text || '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').slice(0, 280)}`).join('\n');
      const r = await gemini.generateJSON({
        ownerId, temperature: 0,
        system: '당신은 쇼핑 콘텐츠 분류기입니다. Threads 게시물이 쿠팡 등에서 살 수 있는 "물건(실물 상품)"을 소개·추천하는지 판별합니다.',
        parts: [{ text: `각 게시물을 분류하고, product 이면 소개하는 상품을 가리키는 짧은 명사 키워드 1~3개를 keywords 에 넣으세요 (예: 오일스프레이, 가습기, 수납함, 텀블러, 니트 원피스). 브랜드명·광고 문구·동사·"추천템·꿀템·만원대·사이즈" 같은 일반어는 넣지 마세요.\n- product: 실물 상품(생활용품·주방·뷰티·식품·가전·패션·육아·반려 등)을 소개·추천·후기\n- service: 앱·플랫폼·구독·대출·보험·여행·숙소 등 서비스나 앱 홍보\n- education: 부업·재테크·수익화·쿠팡파트너스 하는 법·강의·전자책·노하우·마케팅 교육\n- other: 그 밖(일상·이벤트·나눔·채용 등)\n본문에 광고 고지("쿠팡 파트너스 활동의 일환…")가 있는 것만으로 education 이 아닙니다. 물건을 소개하면 product 입니다.\n\n${list}` }],
        schema: { type: 'OBJECT', required: ['items'], properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', required: ['id', 'type'], properties: { id: { type: 'INTEGER' }, type: { type: 'STRING', enum: ['product', 'service', 'education', 'other'] }, keywords: { type: 'ARRAY', items: { type: 'STRING' } } } } } } },
      });
      const ids = new Set(rows.map((x) => x.id));
      const seen = new Set();
      for (const it of r.json?.items || []) {
        if (!ids.has(Number(it.id)) || !['product', 'service', 'education', 'other'].includes(it.type)) continue;
        const kws = it.type === 'product' ? cleanKeywords(it.keywords) : [];
        db.run('UPDATE threads_posts SET item_type = ?, keywords = ? WHERE id = ? AND owner_id = ?', it.type, db.S(kws), Number(it.id), ownerId);
        seen.add(Number(it.id));
      }
      // 응답에서 빠진 글은 키워드 추정으로 확정해 무한 반복을 막는다
      for (const row of rows) if (!seen.has(row.id)) db.run("UPDATE threads_posts SET item_type = COALESCE(CASE WHEN item_type = 'product' THEN 'product' END, ?), keywords = COALESCE(keywords, '[]') WHERE id = ?", looksNonProduct(row.text) ? 'other' : 'product', row.id);
      const cost = settings.getSection('budget').gemini_call_krw || 0;
      if (cost > 0) {
        db.run(`INSERT INTO budget_ledger (owner_id, job_id, transaction_type, provider, model_id, billing_unit, quantity, actual_krw, reconciliation_status, note)
                VALUES (?, NULL, 'settle', 'gemini', ?, 'call', 1, ?, 'estimated', ?)`, ownerId, r.model, cost, `인기 글 상품 분류 ${rows.length}건`);
      }
      done += rows.length;
    }
    if (done) console.log(`[classify] owner=${ownerId} ${done}건 분류`);
    return { classified: done };
  } catch (e) {
    logError(ownerId, 'collect', e, { step: 'classify' });
    return { classified: done, error: e.code || e.message };
  } finally {
    classifying.delete(ownerId);
  }
}

/** 게시물 미디어에서 확인용 이미지 주소 (영상은 썸네일), 최대 3장 */
function visualUrls(media) {
  const arr = Array.isArray(media) ? media : db.J(media, []);
  return arr.map((m) => (m?.type === 'video' ? m.thumb : m?.url)).filter((u) => typeof u === 'string' && /^https?:\/\//.test(u)).slice(0, 3);
}

/**
 * 상품 실물 확인: 인기 글 사진(최대 3장, 영상은 썸네일)에 판매 상품의 실제 모습이 보이는지 판정해 저장 (기준은 services/visual.js).
 * visible 만 추천, packaging(상자·포장만)·unclear·no_image·unavailable 은 제외.
 * ids 를 주면 그 글만(핫 TOP5 후보), 없으면 최근 90일 미확인 상품 글을 반응 순으로.
 */
const visualInFlight = new Set();
const visualRunning = new Set();
async function checkVisuals(ownerId, { ids = null, max = 300 } = {}) {
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return { checked: 0, skipped: 'no_gemini' };
  if (!ids && visualRunning.has(ownerId)) return { checked: 0, skipped: 'running' };
  if (!ids) visualRunning.add(ownerId);
  let done = 0;
  let rows = [];
  try {
    const since = new Date(Date.now() - MAX_AGE_DAYS * 86400000).toISOString();
    const queue = ids
      ? db.all(`SELECT id, text, media FROM threads_posts WHERE owner_id = ? AND product_view IS NULL AND id IN (${ids.map(() => '?').join(',') || 'NULL'})`, ownerId, ...ids)
      : db.all(`SELECT id, text, media FROM threads_posts WHERE owner_id = ? AND hidden = 0 AND is_shopping = 1 AND item_type = 'product' AND product_view IS NULL AND platform IN ('threads', 'instagram')
          AND posted_at >= ? ORDER BY (COALESCE(like_count, 0) + COALESCE(reply_count, 0) * 3 + COALESCE(repost_count, 0) * 4) DESC LIMIT ?`, ownerId, since, max);
    rows = queue.filter((r) => !visualInFlight.has(r.id));
    rows.forEach((r) => visualInFlight.add(r.id));
    const save = (id, v) => { db.run('UPDATE threads_posts SET product_view = ? WHERE id = ? AND owner_id = ?', v, id, ownerId); done++; };
    // 사진 없음·불러오기 실패는 바로 저장, 나머지는 묶음마다 저장 (중간에 실패해도 앞선 결과는 유지)
    const saved = new Set();
    await require('./visual').judge(ownerId, rows.map((r) => ({ id: r.id, text: r.text, urls: visualUrls(r.media) })), {
      kind: 'thread',
      onBatch: (_ids, out) => { for (const [id, v] of out) if (!saved.has(id)) { saved.add(id); save(id, v); } },
    }).then((out) => { for (const [id, v] of out) if (!saved.has(id)) { saved.add(id); save(id, v); } });
    if (done) console.log(`[visual] owner=${ownerId} ${done}건 상품 실물 확인`);
    return { checked: done };
  } catch (e) {
    logError(ownerId, 'collect', e, { step: 'visual' });
    return { checked: done, error: e.code || e.message };
  } finally {
    rows.forEach((r) => visualInFlight.delete(r.id));
    if (!ids) visualRunning.delete(ownerId);
  }
}

/** 미디어 형식별 반응 비교 (수집한 상품 쇼핑 글 기준, 집계만) */
function mediaStats(ownerId) {
  const rows = db.all(`SELECT media, text, like_count, reply_count, repost_count, posted_at FROM threads_posts
    WHERE owner_id = ? AND is_shopping = 1 AND (item_type IS NULL OR item_type = 'product') AND like_count IS NOT NULL AND platform IN ('threads', 'instagram')`, ownerId);
  const kind = (m) => {
    const arr = db.J(m, []);
    if (!arr.length) return 'text';
    if (arr.some((x) => x.type === 'video')) return arr.length > 1 ? 'carousel_with_video' : 'video';
    return arr.length > 1 ? `carousel_${Math.min(arr.length, 5)}${arr.length >= 5 ? '+' : ''}` : 'image_1';
  };
  const med = (a) => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  const groups = {};
  for (const r of rows) (groups[kind(r.media)] ||= []).push(r);
  const out = {};
  for (const [k, g] of Object.entries(groups)) {
    out[k] = { n: g.length, med_likes: med(g.map((x) => x.like_count || 0)), med_replies: med(g.map((x) => x.reply_count || 0)), med_reposts: med(g.map((x) => x.repost_count || 0)),
      avg_likes: Math.round(g.reduce((a, x) => a + (x.like_count || 0), 0) / g.length), link_ask: g.filter((x) => /(링크|어디서|정보|댓글)/.test(x.text || '')).length };
  }
  // 게시 시각(한국 시간)별 반응
  const hours = {};
  for (const r of rows) {
    if (!r.posted_at) continue;
    const h = (new Date(r.posted_at).getUTCHours() + 9) % 24;
    (hours[h] ||= []).push((r.like_count || 0) + (r.reply_count || 0) * 3);
  }
  const byHour = Object.fromEntries(Object.entries(hours).map(([h, v]) => [h, { n: v.length, med_eng: med(v) }]));
  return { total: rows.length, by_media: out, by_hour_kst: byHour };
}

module.exports = { upsertPost, hotPicksNow, PLATFORMS, MIN_AGE_DAYS, MAX_AGE_DAYS, FILTER_DAYS, VIEW_LABEL, checkVisuals, visualUrls, mediaStats, classifyPending, looksNonProduct, hotPicks, hotScore, trends, maybeScheduledCollect, diagnostics, search, searchSaved, getFilter, saveFilter, DEFAULT_FILTER, parseThreadsUrl, evaluatePost, shoppingSignals, run, inspectUrl, status, maybeAutoCollect, list, decoratePost, REASONS };
