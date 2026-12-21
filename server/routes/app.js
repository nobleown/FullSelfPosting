'use strict';
const express = require('express');
const fs = require('node:fs');
const db = require('../db');
const auth = require('../auth');
const creds = require('../credentials');
const settings = require('../settings');
const collector = require('../services/collector');
const accounts = require('../services/accounts');
const products = require('../services/products');
const matching = require('../services/matching');
const assets = require('../services/assets');
const analysisSvc = require('../services/analysis');
const production = require('../services/production');
const templates = require('../services/templates');
const writer = require('../services/writer');
const feedbackSvc = require('../services/feedback');
const publisher = require('../services/publisher');
const reupload = require('../services/reupload');
const ffmpeg = require('../services/ffmpeg');
const tikhub = require('../providers/tikhub');
const productinfo = require('../services/productinfo');
const bgmLib = require('../services/bgm');
const watermark = require('../services/watermark');
const linkimport = require('../services/linkimport');
const channelLinks = require('../services/channel-links');
const providers = {
  gemini: require('../providers/gemini'),
  threads: require('../providers/threads'),
  tikhub,
  coupang: require('../providers/coupang'),
  fal: require('../providers/fal'),
  anthropic: require('../providers/claude'),
  google_vision: { test: require('../providers/reverseimage').tests.google_vision },
  serpapi: { test: require('../providers/reverseimage').tests.serpapi },
};
const { AppError } = require('../errors');
const { logError } = require('../services/logs');

const r = express.Router();
const a = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const tasks = require('../services/tasks');
/** 오래 걸리는 요청: 화면이 x-async: 1 로 부르면 백그라운드 작업으로 돌리고 바로 작업 ID 를 돌려준다 (없으면 예전처럼 기다림) */
const heavy = (kind, keyOf, fn) => a(async (req, res) => {
  if (req.headers['x-async'] === '1') {
    const t = tasks.start(uid(req), kind, keyOf(req), () => fn(req));
    return res.status(202).json({ task: tasks.view(t) });
  }
  res.json(await fn(req));
});
const uid = (req) => req.user.id;
const int = (v) => Number.parseInt(v, 10);

// 화면 오류 보고 (로그인 전에도): 사용자 화면이 멈춘 원인을 서버 로그에서 찾기 위해. IP 당 10분 20건
const clientErrHits = new Map();
r.post('/client-error', (req, res) => {
  const ip = String(req.ip || '');
  const now = Date.now();
  const hits = (clientErrHits.get(ip) || []).filter((t) => now - t < 10 * 60000);
  if (hits.length < 20) {
    hits.push(now);
    clientErrHits.set(ip, hits);
    if (clientErrHits.size > 500) clientErrHits.clear();
    const b = req.body || {};
    const s = (v, n) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, n);
    console.log(`[client-error] user=${req.user?.id || '-'} kind=${s(b.kind, 20)} booted=${b.booted ? 1 : 0} hash=${s(b.hash, 80)} msg=${s(b.message, 300)} src=${s(b.source, 300)} ua=${s(req.headers['user-agent'], 160)}`);
  }
  res.json({ ok: true });
});

r.use(auth.requireUser);

// ---------------- 대시보드 ----------------
r.get('/dashboard', (req, res) => {
  const o = uid(req);
  const posts = db.one("SELECT COUNT(*) AS accepted, MAX(observed_at) AS last_observed FROM threads_posts WHERE owner_id = ? AND status = 'accepted'", o);
  const rejected = db.one("SELECT COUNT(*) AS n FROM threads_posts WHERE owner_id = ? AND status = 'rejected'", o).n;
  const stages = Object.fromEntries(db.all('SELECT stage, COUNT(*) AS n FROM products WHERE owner_id = ? AND archived = 0 GROUP BY stage', o).map((x) => [x.stage, x.n]));
  const jobs = Object.fromEntries(db.all('SELECT job_status, COUNT(*) AS n FROM generation_jobs WHERE owner_id = ? GROUP BY job_status', o).map((x) => [x.job_status, x.n]));
  const pubs = Object.fromEntries(db.all('SELECT publication_status, COUNT(*) AS n FROM publication_jobs WHERE owner_id = ? GROUP BY publication_status', o).map((x) => [x.publication_status, x.n]));
  const upcoming = db.all(`SELECT pj.id, pj.scheduled_at, pj.publication_status, p.title FROM publication_jobs pj JOIN products p ON p.id = pj.product_id
                           WHERE pj.owner_id = ? AND pj.publication_status IN ('scheduled','publishing','waiting_media') ORDER BY pj.scheduled_at LIMIT 5`, o);
  const activeJobs = db.all(`SELECT j.id, j.job_status, j.product_id, p.title FROM generation_jobs j JOIN products p ON p.id = j.product_id
                             WHERE j.owner_id = ? AND j.job_status NOT IN (${production.TERMINAL.map(() => '?').join(',')}) ORDER BY j.id DESC LIMIT 5`, o, ...production.TERMINAL)
    .map((j) => ({ ...j, status_label: production.STATUS_LABEL[j.job_status] }));
  const cost = db.one("SELECT COALESCE(SUM(actual_krw),0) AS month FROM budget_ledger WHERE owner_id = ? AND transaction_type='settle' AND created_at >= ?", o, new Date(Date.now() - 30 * 86400000).toISOString()).month;
  res.json({
    collection: { ...collector.status(o), accepted: posts.accepted, rejected },
    products: stages, jobs, publications: pubs, upcoming, active_jobs: activeJobs, cost_30d_krw: cost, coupang_30d: require('../services/metrics').homeStats(o),
    connections: [
      ...(() => { const acc = accounts.list(o); return [{ provider: 'threads', label: 'Threads 계정', status: acc.some((x) => x.status === 'connected') ? 'connected' : acc.length ? 'error' : 'not_configured', configured: acc.length > 0 }]; })(),
      ...creds.list(o).map((c) => ({ provider: c.provider, label: c.label, status: c.status, configured: c.configured })),
    ],
  });
});

// ---------------- API 연결 ----------------
r.get('/connections', (req, res) => {
  const items = creds.list(uid(req));
  const cp = items.find((x) => x.provider === 'coupang');
  if (cp) cp.channel_defaults = providers.coupang.channelDefaults(uid(req)); // 스레드·인스타·페북 기본 채널 아이디 (아직 저장 전일 때)
  res.json({ items });
});
// 구버전 화면 코드(브라우저 캐시) 호환용: 삭제된 OAuth 설정 조회가 오류를 내지 않도록 '미사용'으로 응답
r.get('/connections/threads/app', (req, res) => res.json({ configured: false, removed: true, app_id: null, is_admin: false, callback_url: '', callback_urls: [] }));

r.put('/connections/:provider', (req, res) => {
  if (creds.PROVIDERS[req.params.provider]?.hidden) throw new AppError('NOT_FOUND');
  const scope = req.body.scope === 'shared' && req.user.role === 'admin' ? 0 : uid(req);
  creds.save(scope, req.params.provider, req.body.secret || {}, {});
  res.json({ items: creds.list(uid(req)) });
});

r.delete('/connections/:provider', (req, res) => {
  const scope = req.query.scope === 'shared' && req.user.role === 'admin' ? 0 : uid(req);
  creds.remove(scope, req.params.provider);
  res.json({ items: creds.list(uid(req)) });
});

r.post('/connections/:provider/test', a(async (req, res) => {
  const p = req.params.provider;
  if (!providers[p]) throw new AppError('NOT_FOUND');
  const c = creds.resolve(uid(req), p);
  if (c._scope === 'shared' && req.user.role !== 'admin') {
    // 공용 키는 회원도 테스트 가능하나 상태 갱신은 동일하게 기록
  }
  try {
    const result = await providers[p].test(uid(req));
    creds.setStatus(c._row.id, 'connected');
    let autoCollect = false;
    if (p === 'tikhub' || p === 'threads') autoCollect = collector.maybeAutoCollect(uid(req));
    res.json({ ok: true, result, auto_collect_started: autoCollect, items: creds.list(uid(req)) });
  } catch (e) {
    creds.setStatus(c._row.id, 'error', e);
    logError(uid(req), `connection:${p}`, e);
    throw e;
  }
}));

// ---------------- Threads 다중 계정 ----------------
r.get('/threads-accounts', (req, res) => res.json({ items: accounts.list(uid(req)) }));
r.post('/threads-accounts', a(async (req, res) => {
  const acc = await accounts.add(uid(req), { access_token: req.body.access_token, label: req.body.label });
  const autoCollect = collector.maybeAutoCollect(uid(req));
  res.json({ account: acc, items: accounts.list(uid(req)), auto_collect_started: autoCollect });
}));
r.post('/threads-accounts/exchange', a(async (req, res) => {
  const acc = await accounts.exchangeAndAdd(uid(req), req.body);
  res.json({ account: acc, items: accounts.list(uid(req)) });
}));
r.post('/threads-accounts/:id/test', a(async (req, res) => {
  try { const acc = await accounts.test(uid(req), int(req.params.id)); res.json({ account: acc, items: accounts.list(uid(req)) }); } catch (e) { logError(uid(req), 'connection:threads', e, { account_id: int(req.params.id) }); throw e; }
}));
r.post('/threads-accounts/:id/refresh', a(async (req, res) => {
  accounts.getOwned(uid(req), int(req.params.id));
  const out = await accounts.refresh(int(req.params.id));
  res.json({ ok: true, ...out, items: accounts.list(uid(req)) });
}));
r.put('/threads-accounts/:id', a(async (req, res) => res.json({ account: await accounts.update(uid(req), int(req.params.id), req.body || {}), items: accounts.list(uid(req)) })));
r.delete('/threads-accounts/:id', (req, res) => res.json({ items: accounts.remove(uid(req), int(req.params.id)) }));

// ---------------- 인기 쇼핑 스레드 ----------------
// 네이버쇼핑 인기검색어 (화면을 열 때만 조회, 1시간 보관)
r.get('/tasks/:id', (req, res) => {
  const t = tasks.get(uid(req), req.params.id);
  if (!t) throw new AppError('NOT_FOUND', { message: '작업을 찾을 수 없어요(서버가 다시 시작됐을 수 있어요). 다시 시도해 주세요.' });
  res.json({ task: tasks.view(t) });
});
// 성과 대시보드 (내가 올린 글의 Threads 반응 + 쿠팡 클릭·주문)
r.get('/insights', (req, res) => res.json(require('../services/metrics').summary(uid(req), { days: [7, 30, 90].includes(int(req.query.days)) ? int(req.query.days) : 30 })));
r.post('/insights/refresh', heavy('insights', () => 'all', async (req) => {
  const m = require('../services/metrics');
  await m.refreshAccess({ ownerId: uid(req), force: true }); // 내 계정 권한은 지금 다시 확인
  await m.syncThreads();
  if (creds.resolve(uid(req), 'coupang', { required: false })) await m.syncCoupang(uid(req)).catch(() => 0);
  return m.summary(uid(req));
}));
// 쿠팡파트너스 사이트에서 확인한 정확한 구매건수 보정 (로그인 세션 인증, 매일 수익 확인 작업도 이 API로 반영 가능)
r.put('/insights/purchase-count', (req, res) => {
  const m = require('../services/metrics');
  const ov = m.setPurchaseOverride(uid(req), req.body || {});
  res.json({ ok: true, override: ov, summary: m.summary(uid(req), { days: ov.days }) });
});
r.delete('/insights/purchase-count', (req, res) => {
  const m = require('../services/metrics');
  m.clearPurchaseOverride(uid(req), int(req.query.days) || 30);
  res.json({ ok: true, override: null });
});
r.get('/insights/best-hours', (req, res) => { const m = require('../services/metrics'); res.json({ ...m.bestHours(uid(req)), times: m.RECOMMENDED_TIMES }); });
r.get('/naver/popular', a(async (req, res) => {
  const naver = require('../services/naver');
  res.json({ ...(await naver.popular({ cid: req.query.cid, gender: req.query.gender, age: req.query.age })), categories: naver.CATEGORIES.map(([id, name]) => ({ id, name })) });
}));
r.get('/threads/status', (req, res) => res.json(collector.status(uid(req))));
r.get('/threads/posts', (req, res) => res.json({ items: collector.list(uid(req), { status: req.query.status === 'rejected' ? 'rejected' : 'accepted', sort: req.query.sort, limit: int(req.query.limit) || 100 }) }));
// days 를 지정하면 그 조건으로, 없으면 저장된 필터 + 상품명(q)으로 검색
r.get('/threads/search', (req, res) => res.json(req.query.days
  ? collector.search(uid(req), { days: int(req.query.days), likes: req.query.likes, replies: req.query.replies, reposts: req.query.reposts, q: req.query.q, sort: req.query.sort, page: req.query.page })
  : collector.searchSaved(uid(req), { q: req.query.q, sort: req.query.sort, page: req.query.page, pageSize: req.query.page_size })));
r.get('/threads/hot', a(async (req, res) => res.json(req.query.wait === '0' ? collector.hotPicksNow(uid(req), Math.min(10, int(req.query.limit) || 5)) : { items: await collector.hotPicks(uid(req), Math.min(10, int(req.query.limit) || 5)) })));
r.get('/threads/trends', (req, res) => res.json({ items: collector.trends(uid(req), { days: 14 }) }));
r.get('/threads/filter', (req, res) => res.json({ filter: collector.getFilter(uid(req)) }));
r.put('/threads/filter', (req, res) => res.json({ filter: collector.saveFilter(uid(req), req.body?.filter || req.body) }));
r.get('/threads/runs', (req, res) => res.json({ items: db.all('SELECT * FROM collection_runs WHERE owner_id = ? ORDER BY id DESC LIMIT 20', uid(req)).map((x) => ({ ...x, keywords: db.J(x.keywords, []), rejection_summary: db.J(x.rejection_summary, {}) })) }));
r.post('/threads/collect', auth.requireFeature('collect'), heavy('collect', () => 'all', async (req) => {
  const kws = Array.isArray(req.body.keywords) ? req.body.keywords.map(String).filter(Boolean) : undefined;
  const run = await collector.run(uid(req), 'manual', { keywords: kws });
  return { run, status: collector.status(uid(req)) };
}));
r.post('/threads/inspect', auth.requireFeature('collect'), a(async (req, res) => res.json(await collector.inspectUrl(uid(req), req.body.url))));
r.post('/threads/posts/:id/hide', (req, res) => {
  db.run('UPDATE threads_posts SET hidden = 1 WHERE id = ? AND owner_id = ?', int(req.params.id), uid(req));
  res.json({ ok: true });
});

// ---------------- 상품 발굴 ----------------
const discovery = require('../services/discovery');
r.get('/discovery', (req, res) => res.json(discovery.view(uid(req), { tab: ['today', 'recent', 'all'].includes(req.query.tab) ? req.query.tab : 'today' })));
r.get('/discovery/top', (req, res) => res.json(discovery.top(uid(req), Math.min(10, int(req.query.limit) || 5))));
r.post('/discovery/run', auth.requireFeature('collect'), heavy('discovery', () => 'all', async (req) => {
  const out = await discovery.cycle(uid(req), 'manual', { forceOverseas: !!req.body?.overseas });
  return { ...out, view: discovery.view(uid(req)) };
}));
r.post('/discovery/:id(\\d+)/dismiss', (req, res) => res.json(discovery.dismiss(uid(req), int(req.params.id))));
r.post('/discovery/:id(\\d+)/reset', (req, res) => res.json(discovery.reset(uid(req), int(req.params.id))));
r.post('/discovery/:id(\\d+)/start', auth.requireFeature('match'), a(async (req, res) => res.json(await discovery.start(uid(req), int(req.params.id)))));
r.get('/discovery/settings', (req, res) => res.json({ settings: discovery.getOwnerSettings(uid(req)), watch: discovery.listWatch(uid(req)) }));
r.put('/discovery/settings', (req, res) => res.json({ settings: discovery.saveOwnerSettings(uid(req), req.body || {}) }));
r.post('/discovery/watch', (req, res) => res.json({ watch: discovery.addWatch(uid(req), req.body || {}) }));
r.delete('/discovery/watch/:id', (req, res) => res.json({ watch: discovery.removeWatch(uid(req), int(req.params.id)) }));

// ---------------- 상품 ----------------
r.get('/products', (req, res) => res.json({ items: products.list(uid(req), { stage: req.query.stage }) }));
r.post('/products', (req, res) => {
  const p = req.body.post_id ? products.createFromPost(uid(req), int(req.body.post_id), req.body.title) : products.createManual(uid(req), req.body.title);
  res.json({ product: p });
});
r.get('/products/:id', a(async (req, res) => {
  let row = products.getOwned(int(req.params.id), uid(req));
  // 기존 상품에 플랫폼별 채널 링크(스레드·인스타·페북)가 없으면 화면에 보여 주기 전에 만들어 둔다 (실패하면 기존 링크로)
  const aff = db.J(row.affiliate, {});
  if (aff.shorten_url && !aff.channels && row.matched_candidate_id) {
    try { await matching.ensureChannelLinks(uid(req), row.id); row = products.getOwned(row.id, uid(req)); } catch { /* 기존 링크로 */ }
  }
  const p = products.decorate(row);
  res.json({ product: p, analysis: analysisSvc.latest(p.id), candidates: matching.listCandidates(p.id), thread_cost: require('../services/budget').productSpent(p.id) });
}));
r.patch('/products/:id', (req, res) => {
  if (req.body?.options?.account_id) accounts.getOwned(uid(req), int(req.body.options.account_id)); // 본인 계정만
  res.json({ product: products.patch(uid(req), int(req.params.id), req.body) });
});
r.delete('/products/:id', (req, res) => { products.archive(uid(req), int(req.params.id)); res.json({ ok: true }); });

// 매칭
r.post('/products/:id/attributes/extract', auth.requireFeature('match'), a(async (req, res) => res.json({ product: await matching.extractAttributes(uid(req), int(req.params.id)) })));
r.post('/products/:id/coupang/search', auth.requireFeature('match'), heavy('coupang_search', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  const out = await matching.searchCandidates(uid(req), pid, req.body.keyword);
  // 링크 상품: 검색 결과를 영상·사진 속 상품과 비교해 일치도 순으로 (직접 검색이라 더 넓히지 않고 자동 선택도 안 함)
  if (linkimport.isLink(products.getOwned(pid, uid(req)))) {
    try { await linkimport.rankCandidates(uid(req), pid, { broaden: false }); } catch (e) { logError(uid(req), 'match', e, { step: 'link_rank', product_id: pid }); }
    return { ...out, candidates: matching.listCandidates(pid) };
  }
  return out;
}));
// 링크 상품 준비(원본 소재·식별·쿠팡 후보 비교)가 멈췄을 때 다시 시작
r.post('/products/:id/link/prep', auth.requireFeature('match'), (req, res) => res.json({ link_prep: require('../services/linkprep').start(uid(req), int(req.params.id), { force: true }) }));
// 링크 상품: 지금 후보를 영상·사진과 다시 비교 (같은·비슷한 상품이 없으면 더 찾아봄)
r.post('/products/:id/link/rank', auth.requireFeature('match'), heavy('link_rank', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  // 식별(방식이 바뀐 경우) → 웹에서 같은 상품 찾기 → 쿠팡 새로 검색 → 영상·사진 비교까지 바로 진행
  const st = await require('../services/linkprep').runNow(uid(req), pid);
  return { message: st?.message || null, link_prep: st, candidates: matching.listCandidates(pid) };
}));
// 쿠팡에서 직접 찾은 상품 주소로 후보 추가 (링크 상품이면 영상·사진과 바로 비교)
r.post('/products/:id/coupang/url', auth.requireFeature('match'), heavy('coupang_url', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  return linkimport.addCoupangUrl(uid(req), pid, { url: String(req.body?.url || ''), name: String(req.body?.name || '') });
}));
// 직접 고른 쿠팡 상품으로 매칭 끝내기: 쿠팡파트너스에서 만든 링크(그대로 사용) 또는 쿠팡 상품 주소(파트너스 링크로 변환). 쿠팡 검색을 쓰지 않음
r.post('/products/:id/coupang/own-link', auth.requireFeature('match'), heavy('coupang_own_link', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  return linkimport.useOwnLink(uid(req), pid, { url: String(req.body?.url || ''), name: String(req.body?.name || ''), kind: req.body?.kind === 'similar' ? 'similar' : 'same' });
}));
// 샤오홍슈 검색어: 쿠팡 링크·상품명으로 시작한 상품도 미디어 단계까지 검색어를 보여 줌 (발굴 카드의 검색어를 이어받거나 AI 로 한 번 만들어 저장)
r.post('/products/:id/xhs-keywords', auth.requireFeature('match'), a(async (req, res) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  res.json(await require('../services/xhskeywords').ensure(uid(req), pid, { force: !!req.body?.force }));
}));
r.post('/products/:id/coupang/rescore', (req, res) => res.json({ candidates: matching.rescore(uid(req), int(req.params.id)) }));
r.post('/products/:id/coupang/:cid/visual', a(async (req, res) => res.json({ candidates: await matching.visualCompare(uid(req), int(req.params.id), int(req.params.cid)) })));
r.post('/products/:id/coupang/:cid/confirm', a(async (req, res) => {
  const pid = int(req.params.id);
  let product = await matching.confirmMatch(uid(req), pid, int(req.params.cid));
  // 동일 상품 확정 후 파트너스 링크 생성과 원문 이미지 확보를 이어서 실행 (실패해도 매칭은 유지)
  const steps = {};
  try { product = await matching.createAffiliateLink(uid(req), pid); steps.affiliate = { ok: true }; } catch (e) { steps.affiliate = { ok: false, error: e.toJSON ? e.toJSON() : { message: e.message } }; }
  try { steps.images = await matching.importCoupangImages(uid(req), pid); } catch (e) { steps.images = { imported: 0, errors: [e.message] }; }
  // 링크 상품: 같은/비슷한 상품 표시(댓글 문구) + 원본 영상·사진을 게시 소재로 유지
  if (linkimport.isLink(products.getOwned(pid, uid(req)))) {
    try { await linkimport.afterConfirm(uid(req), pid); } catch (e) { logError(uid(req), 'match', e, { step: 'link_after_confirm', product_id: pid }); }
  }
  res.json({ product: products.decorate(products.getOwned(pid, uid(req))), steps });
}));
r.post('/products/:id/coupang/:cid/link', a(async (req, res) => res.json({ url: await matching.candidatePartnerLink(uid(req), int(req.params.id), int(req.params.cid)) })));
r.post('/products/:id/coupang/images', a(async (req, res) => res.json(await matching.importCoupangImages(uid(req), int(req.params.id)))));
/** 상품 발견: Threads 게시물 주소 또는 상품명 */
// 백그라운드 작업으로도 실행 (x-async): 휴대폰에서 다른 앱으로 전환해도 서버에서 계속 진행, 같은 입력은 한 작업으로 합침
r.post('/products/discover', auth.requireFeature('collect'), heavy('discover', (req) => String(req.body.query || '').trim(), async (req) => {
  const q = String(req.body.query || '').trim();
  if (!q) throw new AppError('VALIDATION', { message: 'Threads 게시물 주소 또는 상품명을 입력하세요.' });
  // 샤오홍슈·도우인 링크(공유 문구째 붙여 넣어도 됨): 원본 영상·사진을 가져오고 쿠팡 후보를 비교해 둔다
  if (linkimport.isLinkUrl(q)) {
    if (req.user?.role !== 'admin' && req.user?.features?.match === false) throw new AppError('FEATURE_DISABLED');
    const out = await linkimport.start(uid(req), q);
    return { product: out.product, link_prep: out.link_prep, kept: out.kept, link: out.post };
  }
  if (/^https?:\/\//.test(q)) {
    if (!collector.parseThreadsUrl(q)) throw new AppError('POST_URL_INVALID');
    const r2 = await collector.inspectUrl(uid(req), q);
    const product = products.createFromPost(uid(req), r2.post.id);
    return { product, post: r2.post, evaluation: r2.evaluation };
  }
  return { product: products.createManual(uid(req), q) };
}));
// 링크로 만든 상품: 쿠팡 이미지로 바꾸기 · 원본 다시 가져오기
r.post('/products/:id/link/use-coupang', (req, res) => res.json(linkimport.useCoupangImages(uid(req), int(req.params.id))));
// 상품 매칭에 쓴 원본 사진(영상 장면·상품 영역) 보기
r.get('/products/:id/match-image/:name', (req, res, next) => {
  products.getOwned(int(req.params.id), uid(req));
  const file = require('../services/matchframes').filePath(int(req.params.id), req.params.name);
  if (!file) return next(new AppError('NOT_FOUND'));
  res.type('image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(file);
});
// 원본 영상에서 고른 장면을 사진으로 캡처
r.post('/products/:id/assets/:assetId/capture', a(async (req, res) => {
  res.json(await linkimport.captureFrame(uid(req), int(req.params.id), int(req.params.assetId), req.body?.at));
}));
r.post('/products/:id/link/reimport', heavy('link_reimport', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  return linkimport.importMedia(uid(req), pid, { refetch: true });
}));
// 미디어 추가 → 미디어 불러오기: 쿠팡 상품을 이미 고른 상품에 샤오홍슈·도우인 원본 영상·사진 붙이기 (쿠팡 매칭은 그대로)
r.post('/products/:id/media/import-link', heavy('link_attach', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  return linkimport.attachLink(uid(req), pid, String(req.body?.url || ''));
}));
// 원본을 자동으로 못 가져왔을 때 저장해 둔 원본 영상·사진 파일을 직접 넣기.
// 서버 메모리(512MB) 보호: 본문을 메모리에 올리지 않고 임시 파일로 바로 받는다. 받은 뒤 변환은 백그라운드 작업.
r.post('/products/:id/link/upload', a(async (req, res) => {
  const pid = int(req.params.id);
  const owner = uid(req);
  if (!linkimport.canImport(products.getOwned(pid, owner))) throw new AppError('VALIDATION', { message: '링크로 만든 상품이 아니에요. 미디어 추가에서 "미디어 불러오기"를 고르세요.' });
  const len = Number(req.headers['content-length'] || 0);
  if (len > assets.MAX_BYTES) throw new AppError('ASSET_TOO_LARGE', { message: `파일은 ${assets.MAX_BYTES / 1048576}MB까지 넣을 수 있어요.` });
  const os = require('node:os');
  const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ta-up-')), 'in');
  const cleanup = () => fs.rmSync(path.dirname(file), { recursive: true, force: true });
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(file);
      let bytes = 0;
      req.on('data', (c) => {
        bytes += c.length;
        if (bytes > assets.MAX_BYTES) { req.unpipe(out); out.destroy(); reject(new AppError('ASSET_TOO_LARGE', { message: `파일은 ${assets.MAX_BYTES / 1048576}MB까지 넣을 수 있어요.` })); req.resume(); }
      });
      req.on('error', reject);
      req.on('close', () => { if (!req.complete) reject(new AppError('VALIDATION', { message: '파일 올리기가 중간에 끊겼어요. 다시 올려 주세요.' })); });
      out.on('error', reject);
      out.on('finish', resolve);
      req.pipe(out);
    });
  } catch (e) { cleanup(); throw e; }
  let name = '';
  try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')).slice(0, 120); } catch { /* 이름은 기록용 */ }
  const run = () => linkimport.addOwnFile(owner, pid, file, { name }).finally(cleanup);
  if (req.headers['x-async'] === '1') {
    const t = tasks.start(owner, 'link_upload', `${pid}:${Date.now()}`, run);
    return res.status(202).json({ task: tasks.view(t) });
  }
  res.json(await run());
}));
// 쿠팡 베스트 리뷰 (본문의 기초): 서버가 쿠팡 페이지를 열 수 없어 사용자가 리뷰 화면 캡처나 글을 넣는다
r.get('/products/:id/reviews', (req, res) => res.json(require('../services/reviews').view(products.getOwned(int(req.params.id), uid(req)))));
r.post('/products/:id/reviews/screen', express.raw({ type: () => true, limit: 15 * 1048576 }), a(async (req, res) => {
  const pid = int(req.params.id); const owner = uid(req);
  products.getOwned(pid, owner);
  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  const run = () => require('../services/reviews').addScreen(owner, pid, buf, req.headers['content-type']);
  if (req.headers['x-async'] === '1') {
    const t = tasks.start(owner, 'reviews_screen', `${pid}:${Date.now()}`, run);
    return res.status(202).json({ task: tasks.view(t) });
  }
  res.json(await run());
}));
r.post('/products/:id/reviews/text', heavy('reviews_text', (req) => req.params.id, (req) => require('../services/reviews').addText(uid(req), int(req.params.id), req.body?.text)));
r.delete('/products/:id/reviews/:index', (req, res) => res.json(require('../services/reviews').removeOne(uid(req), int(req.params.id), int(req.params.index))));
r.delete('/products/:id/reviews', (req, res) => res.json(require('../services/reviews').clear(uid(req), int(req.params.id))));
// 원본 영상에서 필요한 구간만 잘라 게시용 영상으로 (다시 인코딩이라 몇십 초 걸림 → 백그라운드 작업)
r.post('/products/:id/assets/:assetId/clip', heavy('video_clip', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  return linkimport.clipVideo(uid(req), pid, int(req.params.assetId), { start: req.body?.start, end: req.body?.end });
}));
r.post('/products/:id/affiliate', a(async (req, res) => res.json({ product: await matching.createAffiliateLink(uid(req), int(req.params.id)) })));

// ---------------- 소재 ----------------
r.get('/products/:id/assets', (req, res) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  res.json({ items: assets.listForProduct(pid, uid(req)), near_duplicates: assets.nearDuplicates(pid) });
});
r.post('/products/:id/assets/upload', express.raw({ type: () => true, limit: assets.MAX_BYTES }), a(async (req, res) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  if (!req.body?.length) throw new AppError('VALIDATION', { message: '파일이 비어 있습니다.' });
  const t = assets.sniff(req.body);
  if (!t) throw new AppError('ASSET_UNSUPPORTED');
  const rights = assets.RIGHTS[req.query.rights] && req.query.rights !== 'ai_from_verified' ? req.query.rights : 'unverified';
  const asset = await assets.saveBuffer({ ownerId: uid(req), productId: pid, buffer: req.body, kind: t.type === 'image' ? 'original_image' : 'original_video', sourceType: 'upload', sourceUrl: req.query.source_url || null, rights, rightsNote: req.query.note || null });
  res.json({ asset: assets.decorate(asset) });
}));
r.post('/products/:id/assets/import', a(async (req, res) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  const urls = (Array.isArray(req.body.urls) ? req.body.urls : [req.body.url]).filter(Boolean).slice(0, 20);
  const out = [];
  for (const url of urls) {
    try {
      const asset = await assets.importFromUrl({ ownerId: uid(req), productId: pid, url, sourceType: req.body.source_type || 'url', rights: req.body.rights && req.body.rights !== 'ai_from_verified' ? req.body.rights : 'unverified', rightsNote: req.body.note });
      out.push({ url, ok: true, asset: assets.decorate(asset) });
    } catch (e) {
      out.push({ url, ok: false, error: e.toJSON ? e.toJSON() : { message: e.message } });
    }
  }
  res.json({ results: out });
}));
r.post('/products/:id/assets/search-xhs', a(async (req, res) => {
  const p = products.getOwned(int(req.params.id), uid(req));
  const attrs = db.J(p.attributes, {});
  res.json({ items: await tikhub.searchXhs(uid(req), req.body.keyword || attrs.product_name || p.title) });
}));
r.post('/products/:id/assets/search-douyin', a(async (req, res) => {
  const p = products.getOwned(int(req.params.id), uid(req));
  const attrs = db.J(p.attributes, {});
  res.json({ items: await tikhub.searchDouyin(uid(req), req.body.keyword || attrs.product_name || p.title) });
}));
r.post('/products/:id/assets/reorder', (req, res) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  const ids = (req.body.ids || []).map(Number);
  db.tx(() => ids.forEach((id, i) => db.run('UPDATE media_assets SET sort_order = ? WHERE id = ? AND product_id = ? AND owner_id = ?', i + 1, id, pid, uid(req))));
  res.json({ items: assets.listForProduct(pid, uid(req)) });
});
r.patch('/assets/:id', a(async (req, res) => {
  const asset = assets.getOwned(int(req.params.id), uid(req));
  const sets = [];
  const vals = [];
  if (req.body.rights_status !== undefined) {
    if (!assets.RIGHTS[req.body.rights_status] || req.body.rights_status === 'ai_from_verified') throw new AppError('VALIDATION', { message: '권리 상태 값이 올바르지 않습니다.' });
    if (asset.ai_generated) throw new AppError('VALIDATION', { message: 'AI 생성물의 권리 상태는 기준 소재를 따릅니다.' });
    if (asset.rights_status === 'reference_only' || req.body.rights_status === 'reference_only') throw new AppError('VALIDATION', { message: 'AI 생성 참고용 이미지의 권리 상태는 바꿀 수 없어요.' });
    sets.push('rights_status = ?'); vals.push(req.body.rights_status);
  }
  if (req.body.rights_note !== undefined) { sets.push('rights_note = ?'); vals.push(String(req.body.rights_note).slice(0, 300)); }
  if (req.body.include_in_post && asset.rights_status === 'reference_only') throw new AppError('RIGHTS_UNVERIFIED', { message: 'AI 생성 참고용 이미지는 게시할 수 없어요.' });
  if (req.body.include_in_post !== undefined) { sets.push('include_in_post = ?'); vals.push(req.body.include_in_post ? 1 : 0); }
  if (req.body.trim_start !== undefined) { sets.push('trim_start = ?'); vals.push(req.body.trim_start === null ? null : Math.max(0, Number(req.body.trim_start))); }
  if (req.body.trim_end !== undefined) { sets.push('trim_end = ?'); vals.push(req.body.trim_end === null ? null : Math.max(0, Number(req.body.trim_end))); }
  if (req.body.approve === true) {
    if (asset.validation_status === 'fail') throw new AppError('QA_FAILED', { message: '품질 검수 불합격 소재는 승인할 수 없습니다.' });
    sets.push('validation_status = ?'); vals.push('approved');
  }
  if (req.body.is_cover) db.run('UPDATE media_assets SET is_cover = 0 WHERE product_id = ?', asset.product_id);
  if (req.body.is_cover !== undefined) { sets.push('is_cover = ?'); vals.push(req.body.is_cover ? 1 : 0); }
  if (sets.length) db.run(`UPDATE media_assets SET ${sets.join(', ')} WHERE id = ?`, ...vals, asset.id);
  // 영상 첫 썸네일 시점(초): 그 시점 프레임을 뽑아 thumb_key 미리보기도 갱신 (null = 기본)
  let updated = db.one('SELECT * FROM media_assets WHERE id = ?', asset.id);
  if (req.body.thumb_sec !== undefined) updated = await assets.setThumbSec(uid(req), asset.id, req.body.thumb_sec);
  res.json({ asset: assets.decorate(updated) });
}));
// 소재 지우기 (?with_frames=1 이면 영상에서 캡처한 사진도 함께)
r.delete('/assets/:id', (req, res) => {
  const deleted = assets.remove(uid(req), int(req.params.id), { withFrames: req.query.with_frames === '1' });
  res.json({ ok: true, deleted });
});
function sendFile(res, file, mime, req) {
  if (!fs.existsSync(file)) throw new AppError('NOT_FOUND');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.type(mime || 'application/octet-stream');
  res.sendFile(file, { acceptRanges: true });
}
r.get('/assets/:id/file', (req, res) => { const x = assets.getOwned(int(req.params.id), uid(req)); sendFile(res, assets.absPath(x.storage_key), x.mime, req); });
r.get('/assets/:id/thumb', (req, res) => { const x = assets.getOwned(int(req.params.id), uid(req)); sendFile(res, assets.absPath(x.thumb_key || x.storage_key), x.thumb_key ? 'image/jpeg' : x.mime, req); });
r.get('/assets/:id/download', (req, res) => {
  const x = assets.getOwned(int(req.params.id), uid(req));
  res.download(assets.absPath(x.storage_key), `asset-${x.id}.${x.storage_key.split('.').pop()}`);
});

// ---------------- AI 제작 (작업지시서 제21장) ----------------
r.get('/media/models', (req, res) => {
  const m = settings.getSection('models');
  res.json({ video: m.video, image: m.image, default_image_model: m.default_image_model, primary_video_family: m.primary_video_family, fallback_video_family: m.fallback_video_family });
});
r.get('/media/templates', (req, res) => res.json({ items: templates.list(true) }));
r.get('/media/capabilities', a(async (req, res) => {
  const prod = settings.getSection('production');
  const m = settings.getSection('models');
  const im = require('../services/imageModel');
  const imageModels = Object.entries(m.image).filter(([, v]) => v.enabled).map(([id, v]) => ({ id, label: v.label, tier: v.tier || null, usd: v.usd_per_unit_micros / 1e6, verified: !!v.pricing_verified, provider: v.provider }));
  res.json({ ffmpeg: await ffmpeg.available(), production: prod, budget: { cap_krw: settings.getSection('budget').video_cap_krw }, image_models: imageModels, default_image_model: im.effectiveImageModel() });
}));
r.post('/media/analyze', auth.requireFeature('produce'), heavy('analyze', (req) => String(req.body.product_id), async (req) => ({ analysis: await analysisSvc.analyze(uid(req), int(req.body.product_id)) })));
r.post('/media/plan', auth.requireFeature('produce'), (req, res) => {
  const pid = int(req.body.product_id);
  products.patch(uid(req), pid, { options: req.body.options || {} }); // 선택값 자동저장
  res.json({ plan: production.previewPlan(uid(req), pid, req.body.options || {}) });
});
// 이 스레드 한도 올리기: 이번 제작 최대 금액을 room_krw 로 (이 상품만)
r.post('/products/:id/cap', auth.requireFeature('produce'), (req, res) => res.json({ cap: production.raiseRoom(uid(req), int(req.params.id), req.body.room_krw, req.body.options || {}) }));
r.post('/media/estimate', auth.requireFeature('produce'), (req, res) => {
  const plan = production.previewPlan(uid(req), int(req.body.product_id), req.body.options || {});
  res.json({ estimate: plan.estimate, blockers: plan.blockers, warnings: plan.warnings, composition: plan.composition_summary });
});
r.post('/media/jobs', auth.requireFeature('produce'), (req, res) => res.json(production.createJob(uid(req), int(req.body.product_id), req.body.options || {})));
r.get('/media/jobs', (req, res) => {
  const pid = req.query.product_id ? int(req.query.product_id) : null;
  const rows = pid ? db.all('SELECT id FROM generation_jobs WHERE owner_id = ? AND product_id = ? ORDER BY id DESC LIMIT 20', uid(req), pid)
    : db.all('SELECT id FROM generation_jobs WHERE owner_id = ? ORDER BY id DESC LIMIT 50', uid(req));
  res.json({ items: rows.map((x) => production.getJob(x.id, uid(req))) });
});
/** 백그라운드에서 진행 중인 AI 제작 (화면 상단 표시·완료 알림용) + 최근 10분 안에 끝난 작업 */
r.get('/media/jobs/active', (req, res) => {
  const T = production.TERMINAL;
  const q = T.map(() => '?').join(',');
  const items = db.all(`SELECT j.id, j.product_id, j.cancel_requested, p.title FROM generation_jobs j JOIN products p ON p.id = j.product_id
      WHERE j.owner_id = ? AND j.job_status NOT IN (${q}) ORDER BY j.id`, uid(req), ...T).map((r) => {
    const g = production.getJob(r.id, uid(req));
    return { id: r.id, product_id: r.product_id, title: r.title, status_label: g.status_label, percent: g.progress?.percent ?? null, eta_seconds: g.progress?.eta_seconds ?? null, cancel_requested: !!r.cancel_requested };
  });
  const finished = db.all(`SELECT j.id, j.product_id, j.job_status, p.title FROM generation_jobs j JOIN products p ON p.id = j.product_id
      WHERE j.owner_id = ? AND j.job_status IN (${q}) AND j.updated_at >= ? ORDER BY j.id DESC LIMIT 20`, uid(req), ...T, new Date(Date.now() - 10 * 60000).toISOString())
    .map((r) => ({ ...r, status_label: production.STATUS_LABEL[r.job_status] || r.job_status }));
  res.json({ items, finished });
});
r.get('/media/jobs/:id', (req, res) => res.json({ job: production.getJob(int(req.params.id), uid(req)) }));
// 고른 AI 이미지로 3~6초 시연 영상: 미리 예상 비용·남은 금액·추천 방식·기본 문구 확인 → 만들기
const clipOpts = (q) => ({ mode: ['demo', 'motion', 'shorts'].includes(q?.mode) ? q.mode : undefined, seconds: Number(q?.seconds) || undefined, model_id: typeof q?.model_id === 'string' ? q.model_id.slice(0, 120) : undefined,
  start_ko: typeof q?.start_ko === 'string' ? q.start_ko : undefined, motion_ko: typeof q?.motion_ko === 'string' ? q.motion_ko : undefined });
// 영상 워터마크 (계정별): 켜면 앞으로 편집되는 최종 영상에 문구가 들어감 (이미 만든 영상은 그대로)
r.get('/watermark', (req, res) => res.json({ watermark: watermark.get(uid(req)), max_len: watermark.MAX_LEN, positions: watermark.POSITION_LABEL, sizes: watermark.SIZE_LABEL }));
r.put('/watermark', (req, res) => {
  const b = req.body || {};
  res.json({ watermark: watermark.save(uid(req), { enabled: b.enabled, text: b.text, position: b.position, size: b.size }) });
});
r.get('/media/assets/:id/video', a(async (req, res) => res.json(await production.videoFromImage(uid(req), int(req.params.id), { ...clipOpts(req.query), preview: true }))));
r.post('/media/assets/:id/video', auth.requireFeature('produce'), a(async (req, res) => res.json(await production.videoFromImage(uid(req), int(req.params.id), clipOpts(req.body)))));
r.post('/media/assets/:id/regenerate', auth.requireFeature('produce'), heavy('regenerate', (req) => req.params.id, (req) => production.createRegenJob(uid(req), int(req.params.id), { instruction: req.body?.instruction })));
r.post('/media/jobs/:id/cancel', a(async (req, res) => {
  const id = int(req.params.id);
  production.requestCancel(id, uid(req));
  try { await production.cancelNow(id); } catch (e) { logError(uid(req), 'production', e, { step: 'cancel', job_id: id }); } // 실패해도 다음 순서에 취소됨
  res.json({ job: production.getJob(id, uid(req)) });
}));
r.post('/media/jobs/:id/retry', (req, res) => res.json({ job: production.retry(int(req.params.id), uid(req), req.body.scene_ids) }));
r.post('/media/jobs/:id/validate', (req, res) => res.json({ job: production.revalidate(int(req.params.id), uid(req)) }));
r.post('/media/compose', (req, res) => res.json({ job: production.recompose(int(req.body.job_id), uid(req)) }));
r.get('/media/assets', (req, res) => {
  const pid = int(req.query.product_id);
  products.getOwned(pid, uid(req));
  res.json({ items: assets.listForProduct(pid, uid(req)) });
});

// ---------------- 게시글 ----------------
// 원문 장면 분석 (원문 영상에서 장면 4~6장 → 장소·조명·인물·행동·핵심 순간). 원문은 참고용, 게시 안 함
const sourcescene = require('../services/sourcescene');
const srcView = (pid) => { const ss = sourcescene.get(pid); return ss ? { ...ss, frame_urls: (ss.frame_files || []).map((n, i) => `/api/products/${pid}/source-scene/frames/${i + 1}`) } : null; };
r.get('/products/:id/source-scene', (req, res) => { const pid = int(req.params.id); products.getOwned(pid, uid(req)); res.json({ scene: srcView(pid) }); });
r.post('/products/:id/source-scene', auth.requireFeature('produce'), heavy('source_scene', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  await sourcescene.analyze(uid(req), pid, { force: !!req.body?.force });
  const creative = await require('../services/creative').ensure(uid(req), pid).catch(() => null);
  return { scene: srcView(pid), creative };
}));
r.post('/products/:id/source-scene/upload', auth.requireFeature('produce'), express.raw({ type: () => true, limit: sourcescene.MAX_VIDEO_BYTES }), a(async (req, res) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  const t = req.body?.length ? assets.sniff(req.body) : null;
  if (!t || !['video', 'image'].includes(t.type)) throw new AppError('ASSET_UNSUPPORTED', { message: '참고 자료는 MP4·MOV·WEBM 영상이나 JPG·PNG·WEBP 사진만 올릴 수 있어요.' });
  // 영상: 새로 장면을 뽑아 분석 / 사진(캡처): 지금까지 분석한 장면에 더해서 다시 분석
  await sourcescene.analyze(uid(req), pid, t.type === 'video' ? { videoBuffer: req.body } : { imageBuffers: [req.body] });
  const creative = await require('../services/creative').ensure(uid(req), pid).catch(() => null);
  res.json({ scene: srcView(pid), creative });
}));
// 판매자 확인: AI가 "원문 속 상품과 다르다"고 잘못 판단했을 때 같은 상품으로 확정 (콘셉트도 원문 기준으로 다시)
r.post('/products/:id/source-scene/confirm', auth.requireFeature('produce'), a(async (req, res) => {
  const pid = int(req.params.id);
  sourcescene.confirmMatch(uid(req), pid, req.body?.same !== false);
  const creative = await require('../services/creative').ensure(uid(req), pid).catch(() => null);
  res.json({ scene: srcView(pid), creative });
}));
r.get('/products/:id/source-scene/frames/:n', (req, res) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  const f = sourcescene.frameFile(pid, int(req.params.n));
  if (!f) throw new AppError('NOT_FOUND');
  sendFile(res, f, 'image/jpeg', req);
});
r.get('/products/:id/creative', (req, res) => res.json({ creative: require('../services/creative').get(uid(req), int(req.params.id)), angles: require('../services/creative').ANGLES.map((a) => ({ id: a.id, label: a.label })) }));
r.post('/products/:id/creative', a(async (req, res) => {
  const c = require('../services/creative');
  const cur = c.get(uid(req), int(req.params.id));
  res.json({ creative: await c.generate(uid(req), int(req.params.id), { exclude: req.body?.change ? cur?.angle_id : undefined }) });
}));
// 실제 크기·작동 방식 설계 (AI 이미지 기준) + 판매자 수정
r.post('/products/:id/design', heavy('design', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  // 구글 검색으로 실제 사용 사진을 먼저 자동 확보 → 그 사진을 근거로 작동 방식 분석
  const usage = await require('../services/refimages').collectUsageRefs(uid(req), pid).catch(() => null);
  // 장면 설명서: 같은 기능 상품의 실제 사진에서 시연·배경만 글로 (상품마다 처음 한 번 자동 검색)
  const sb = require('../services/scenebook');
  await sb.collect(uid(req), pid).catch(() => null);
  const cr = require('../services/creative');
  const design = await cr.ensureDesign(uid(req), pid, { effects: true });
  const optics = await cr.ensureOptics(uid(req), pid).catch(() => null);
  return { ...design, optics, usage, usage_count: analysisSvc.usageRefs(pid, uid(req)).length, scene_book: sb.view(sb.get(pid)) };
}));
// 장면 설명서 (A는 사진으로, B·C는 설명서로): 같은 기능 상품의 실제 사진에서 뽑은 시연·배경 글
r.get('/products/:id/scene-book', (req, res) => { const pid = int(req.params.id); products.getOwned(pid, uid(req)); const sb = require('../services/scenebook'); res.json({ scene_book: sb.view(sb.get(pid)) }); });
// 다시 찾기 (자동 검색을 새로): 약 4~8원
r.post('/products/:id/scene-book', heavy('scene_book', (req) => req.params.id, async (req) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  const sb = require('../services/scenebook');
  const out = await sb.collect(uid(req), pid, { web: true, force: !!req.body?.force });
  return { scene_book: sb.view(sb.get(pid)), added: out.added || 0, error: out.error || out.skipped || null };
}));
// 참고 사진 직접 올리기 (비슷한 상품의 상세페이지·후기 사진 등): 글로만 뽑아 쓰고 이미지 생성·게시에는 넣지 않음
r.post('/products/:id/scene-refs', express.raw({ type: () => true, limit: 15 * 1024 * 1024 }), a(async (req, res) => {
  const pid = int(req.params.id);
  const sb = require('../services/scenebook');
  const out = await sb.addUpload(uid(req), pid, req.body);
  const it = sb.get(pid)?.items.find((i) => i.asset_id === out.asset.id) || null;
  res.json({ scene_book: sb.view(sb.get(pid)), item: it ? { id: it.id, usable: it.usable } : null, error: out.error || out.skipped || null });
}));
r.delete('/products/:id/scene-book/:item', (req, res) => {
  const pid = int(req.params.id);
  const sb = require('../services/scenebook');
  res.json({ scene_book: sb.view(sb.remove(uid(req), pid, String(req.params.item))) });
});
// 실제 사용 방법 사진 올리기 (상세페이지 사용 장면 캡처 등) → 작동 방식 다시 분석. 생성·검수 참고 전용, 게시 안 함
r.post('/products/:id/usage-refs', express.raw({ type: () => true, limit: 15 * 1024 * 1024 }), a(async (req, res) => {
  const pid = int(req.params.id);
  products.getOwned(pid, uid(req));
  const t = req.body?.length ? assets.sniff(req.body) : null;
  if (!t || t.type !== 'image') throw new AppError('ASSET_UNSUPPORTED', { message: '사용 방법 사진은 JPG·PNG·WEBP 이미지만 올릴 수 있어요.' });
  const asset = await assets.saveBuffer({ ownerId: uid(req), productId: pid, buffer: req.body, kind: 'original_image', sourceType: 'usage_ref', rights: 'reference_only', rightsNote: '실제 사용 방법 참고 사진 · AI 생성·검수 기준 전용, 게시 안 함', allowDuplicate: true });
  db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', asset.id);
  // 최근 3장만 유지
  for (const old of db.all("SELECT id FROM media_assets WHERE product_id = ? AND source_type = 'usage_ref' AND deleted_at IS NULL ORDER BY id DESC LIMIT -1 OFFSET 3", pid)) db.run('UPDATE media_assets SET deleted_at = ? WHERE id = ?', db.now(), old.id);
  const d = await require('../services/creative').ensureDesign(uid(req), pid, { effects: true });
  const optics = await require('../services/creative').ensureOptics(uid(req), pid).catch(() => null);
  res.json({ asset: assets.decorate(asset), operation: d.operation, optics, usage_count: analysisSvc.usageRefs(pid, uid(req)).length });
}));
// 사진 움직임 영상: 합격한 이미지로만 만든 영상 (AI가 새로 그리는 장면 없음, 비용 0원, 몇 초)
r.post('/products/:id/photo-video', heavy('photo_video', (req) => req.params.id, async (req) => {
  const ids = Array.isArray(req.body?.asset_ids) ? req.body.asset_ids.map(Number).filter(Number.isFinite).slice(0, 4) : null;
  return require('../services/photovideo').make(uid(req), int(req.params.id), { assetIds: ids?.length ? ids : null, first: req.body?.first ? int(req.body.first) : null });
}));
r.put('/products/:id/design/operation', a(async (req, res) => res.json({ operation: await require('../services/creative').setOperationNote(uid(req), int(req.params.id), req.body?.note) })));
r.get('/products/:id/references', (req, res) => { products.getOwned(int(req.params.id), uid(req)); res.json({ items: writer.references(uid(req), int(req.params.id), 5) }); });
r.post('/products/:id/write', auth.requireFeature('publish'), heavy('write', (req) => req.params.id, async (req) => ({ draft: await writer.generate(uid(req), int(req.params.id), req.body || {}) })));
r.post('/products/:id/draft/validate', (req, res) => {
  const p = products.getOwned(int(req.params.id), uid(req));
  const aff = db.J(p.affiliate, {});
  const ids = (req.body.media_asset_ids || []).map(Number);
  const hasAi = ids.length ? !!db.one(`SELECT id FROM media_assets WHERE id IN (${ids.map(() => '?').join(',')}) AND ai_generated = 1`, ...ids) : false;
  const comment = writer.stripLegacyCommentLines(req.body.comment_text); // 예전 양식 안내 줄(👇👇 …)은 저장하지 않음
  const prevDraft = typeof p.draft === 'string' ? db.J(p.draft, {}) : (p.draft || {});
  const v = writer.validateDraft({ post_text: req.body.post_text, comment_text: comment, actually_used: !!req.body.actually_used, link_url: channelLinks.linkInText(`${req.body.post_text || ''}\n${comment || ''}`, aff, 'threads'), hasAiMedia: hasAi, reviews: require('../services/reviews').usedFor(p), key_points: prevDraft.key_points || '' });
  // 학습: AI가 쓴 본문을 사용자가 고쳤으면 (고치기 전 → 후) 기록. 한 글감은 마지막 수정만 남김
  if (prevDraft.generated_text) {
    const after = writer.bodyOnly(req.body.post_text);
    if (after && after.replace(/\s+/g, '') !== String(prevDraft.generated_text).replace(/\s+/g, '')) feedbackSvc.record(uid(req), p.id, 'edit', { before: prevDraft.generated_text, after });
  }
  products.patch(uid(req), p.id, { draft: { ...prevDraft, post_text: req.body.post_text, comment_text: comment, actually_used: !!req.body.actually_used, validation: v } });
  res.json({ validation: v, ...(comment !== req.body.comment_text ? { comment_text: comment } : {}) });
});
// 후보 중 다른 글 고르기 · 첫 댓글 첫 줄 바꾸기 (사용자 선택은 다음 글 작성에 반영)
r.post('/products/:id/draft/pick', (req, res) => res.json({ draft: writer.pickCandidate(uid(req), int(req.params.id), int(req.body?.index)) }));
r.post('/products/:id/draft/comment-hook', (req, res) => res.json({ draft: writer.pickCommentHook(uid(req), int(req.params.id), int(req.body?.index)) }));
r.post('/products/:id/draft/assemble', (req, res) => {
  const p = products.getOwned(int(req.params.id), uid(req));
  const aff = db.J(p.affiliate, {});
  const hasAi = !!db.one('SELECT id FROM media_assets WHERE product_id = ? AND ai_generated = 1 AND include_in_post = 1 AND deleted_at IS NULL LIMIT 1', p.id);
  res.json(writer.assemble({ post: req.body.post_text, comment: req.body.comment_text, link: channelLinks.linkInText(`${req.body.post_text || ''}\n${req.body.comment_text || ''}`, aff, 'threads'), hasAi }));
});

// ---------------- 상품 정보 수집 (특징·장점·사양) ----------------
r.post('/products/:id/info/web', auth.requireFeature('produce'), heavy('info_web', (req) => req.params.id, async (req) => ({ info: await productinfo.collectWeb(uid(req), int(req.params.id)) })));
r.post('/products/:id/info/capture', auth.requireFeature('produce'), a(async (req, res) => res.json({ info: await productinfo.extractCapture(uid(req), int(req.params.id), req.body || {}) })));
r.put('/products/:id/info', (req, res) => res.json({ info: productinfo.update(uid(req), int(req.params.id), req.body || {}) }));

// ---------------- 글쓰기 페르소나 ----------------
// account_id 를 주면 그 Threads 계정의 페르소나(없으면 회원 기본)를 돌려준다
r.get('/persona', (req, res) => res.json({ persona: { ...writer.getPersona(uid(req)), ...(accounts.personaOf(uid(req), int(req.query.account_id)) || {}) }, account_persona: !!accounts.personaOf(uid(req), int(req.query.account_id)), styles: writer.STYLES, comment_templates: writer.COMMENT_TEMPLATES.map((t, i) => ({ id: i + 1, label: t.label, preview: t.body })),
  formats: Object.entries(writer.PATTERNS).map(([id, f]) => ({ id, no: f.no, label: f.label, how: f.how, ex: f.ex[0] })), formats_on: writer.enabledFormats(writer.getPersona(uid(req)).formats) }));
// 쓸 수 있는 본문 포맷 켜고 끄기 (회원 기본, 최소 1개) — 켜 둔 것 중 상품에 가장 맞는 포맷을 고름
r.put('/persona/formats', (req, res) => {
  const want = (Array.isArray(req.body?.formats) ? req.body.formats : []).filter((x) => writer.PATTERNS[x]);
  if (!want.length) throw new AppError('VALIDATION', { message: '본문 포맷을 하나 이상 켜 주세요.' });
  const saved = writer.savePersona(uid(req), { ...writer.getPersona(uid(req)), formats: want });
  res.json({ formats_on: saved.formats });
});
r.put('/persona', a(async (req, res) => {
  const b = req.body || {};
  // 계정을 지정하면 그 계정의 말투로 저장 (글 스타일·댓글 양식은 회원 기본에 저장)
  if (b.account_id) {
    await accounts.update(uid(req), int(b.account_id), { persona: { age: b.age, gender: b.gender, job: b.job, tone: b.tone, style: b.style, mode: b.mode } });
    const base = writer.getPersona(uid(req));
    writer.savePersona(uid(req), { ...base, style: b.style || base.style, comment_template: b.comment_template || base.comment_template });
    return res.json({ persona: { ...writer.getPersona(uid(req)), ...(accounts.personaOf(uid(req), int(b.account_id)) || {}) }, account_persona: true });
  }
  res.json({ persona: writer.savePersona(uid(req), b) });
}));
r.post('/products/:id/comment', (req, res) => {
  const p = products.getOwned(int(req.params.id), uid(req));
  res.json({ comment_text: writer.buildComment(p, Number(req.body.template) || 1) });
});

// ---------------- 예약·게시 ----------------
// ---------------- 자동 일상글 ----------------
const daily = require('../services/daily');
r.get('/daily', (req, res) => res.json({
  schedules: daily.listSchedules(uid(req)), posts: daily.listPosts(uid(req)), next_runs: daily.nextRuns(uid(req)), accounts: accounts.list(uid(req)),
  tones: daily.TONES, formats: daily.FORMATS.map((f) => ({ id: f.id, label: f.label })), default_topics: daily.DEFAULT_TOPICS,
}));
r.post('/daily/schedules', auth.requireFeature('publish'), (req, res) => res.json({ schedule: daily.createSchedule(uid(req), req.body || {}) }));
r.put('/daily/schedules/:id', auth.requireFeature('publish'), (req, res) => res.json({ schedule: daily.updateSchedule(uid(req), int(req.params.id), req.body || {}) }));
r.delete('/daily/schedules/:id', (req, res) => res.json({ schedules: daily.deleteSchedule(uid(req), int(req.params.id)) }));
r.post('/daily/schedules/:id/preview', auth.requireFeature('publish'), a(async (req, res) => res.json({ post: await daily.previewNow(uid(req), int(req.params.id)) })));
r.post('/daily/posts/:id/approve', auth.requireFeature('publish'), (req, res) => res.json({ post: daily.approve(uid(req), int(req.params.id), req.body || {}) }));
r.post('/daily/posts/:id/cancel', (req, res) => res.json({ post: daily.cancelPost(uid(req), int(req.params.id)) }));
r.post('/daily/posts/:id/resolve', (req, res) => res.json({ post: daily.resolveVerify(uid(req), int(req.params.id), req.body || {}) }));

r.get('/publications', (req, res) => res.json({ items: publisher.list(uid(req)) }));
// ── 영상 BGM 고르기 (2026-12-17): 발행 단계에서 직접 고르고 미리 듣기 ──
// 켜 둔 곡만, 운영자 공용 곡 + 내 곡 (운영자 관리 → BGM 과 같은 보관함)
r.get('/bgm', (req, res) => {
  const items = bgmLib.list({ ownerId: uid(req), enabledOnly: true }).map((t) => ({
    id: t.id, title: t.title, mood: t.mood, mood_label: t.mood_label, duration: t.duration, duration_text: t.duration_text,
    tags: t.tags, url: `/api/bgm/${t.id}/file`,
  }));
  const cfg = settings.getSection('bgm');
  res.json({ items, enabled: !!cfg.enabled, is_admin: req.user.role === 'admin', max_bytes: bgmLib.MAX_BYTES, moods: bgmLib.MOODS });
});
// 미리듣기 (로그인한 회원 · 운영자 공용 곡과 내 곡만 · 범위 요청 지원)
r.get('/bgm/:id/file', (req, res, next) => {
  const t = db.one('SELECT * FROM bgm_tracks WHERE id = ?', int(req.params.id));
  if (!t || !t.enabled || !(t.owner_id === 0 || t.owner_id === uid(req))) return next(new AppError('NOT_FOUND'));
  const file = bgmLib.absPath(t);
  if (!fs.existsSync(file)) return next(new AppError('NOT_FOUND'));
  if (t.mime) res.type(t.mime);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(file, { acceptRanges: true });
});
r.post('/media/publish', auth.requireFeature('publish'), (req, res) => res.json({ publication: publisher.schedule(uid(req), int(req.body.product_id), req.body) }));
r.post('/publications/:id/retry', (req, res) => res.json({ publication: publisher.retry(uid(req), int(req.params.id)) }));
r.post('/publications/:id/cancel', (req, res) => res.json({ publication: publisher.cancel(uid(req), int(req.params.id)) }));
r.get('/publications/:id/edit', (req, res) => res.json(publisher.editInfo(uid(req), int(req.params.id))));
r.patch('/publications/:id', a(async (req, res) => {
  const out = req.body.targets && !['media_asset_ids', 'post_text', 'comment_text', 'link_url', 'actually_used', 'scheduled_at', 'account_id', 'video_title', 'video_title_style', 'video_title_platforms', 'bgm_mode', 'bgm_track_id', 'mute'].some((k) => req.body[k] !== undefined)
    ? { publication: publisher.getOwned(uid(req), int(req.params.id)), warnings: [], changed: [] }
    : await publisher.edit(uid(req), int(req.params.id), {
      media_asset_ids: req.body.media_asset_ids, post_text: req.body.post_text, comment_text: req.body.comment_text, link_url: req.body.link_url,
      actually_used: typeof req.body.actually_used === 'boolean' ? req.body.actually_used : undefined,
      scheduled_at: req.body.scheduled_at, account_id: req.body.account_id, finish_full_edit: !!req.body.finish_full_edit,
      // 영상 타이틀 (2026-12-16): 세 플랫폼 같은 문구·영상 내내 · 플랫폼별 ON/OFF (2026-12-18)
      video_title: req.body.video_title, video_title_style: req.body.video_title_style, video_title_platforms: req.body.video_title_platforms,
      // 영상 BGM (2026-12-17): auto · 직접 고른 곡 · 안 넣기
      bgm_mode: req.body.bgm_mode, bgm_track_id: req.body.bgm_track_id,
      // 무음 체크 (2026-12-19): 기본 해제 = 원래 소리 유지, 체크하면 무음 사본으로 게시
      mute: typeof req.body.mute === 'boolean' ? req.body.mute : undefined,
    });
  // 인스타그램·페이스북 함께 올리기 바꾸기 (전체 수정의 "수정 저장")
  if (req.body.targets && typeof req.body.targets === 'object') {
    const job = publisher.getOwned(uid(req), int(req.params.id));
    out.platforms = require('../services/crosspost').updateFor(uid(req), job.id, req.body.targets, { actually_used: !!job.actually_used });
  }
  res.json(out);
}));
r.post('/publications/:id/open-edit', (req, res) => res.json(publisher.loadIntoProduct(uid(req), int(req.params.id))));
r.get('/publications/:id/preview', (req, res) => res.json(publisher.previewInfo(uid(req), int(req.params.id))));
r.post('/publications/:id/reschedule', (req, res) => res.json({ publication: publisher.reschedule(uid(req), int(req.params.id), req.body.scheduled_at) }));
// 삭제 후 다시 올리기 (플랫폼별): 지금 내용 불러오기 → 고쳐서 예약 → (게시 직전에 예전 게시물 삭제)
// 영상 타이틀 미리보기 그림 (영상에 넣는 것과 같은 글꼴·윤곽선·번짐, 투명 PNG) — 휴대폰 강제 다크 모드에서도 색이 그대로 보이게
r.get('/reel-title.png', a(async (req, res) => {
  const q = req.query || {};
  const text = String(q.t || '').slice(0, 80);
  const png = await require('../services/reeltitle').renderPng(text, { pos: q.pos, color: q.color, font: q.font }, { width: q.w, height: q.h, swatch: q.swatch === '1' });
  if (!png) throw new AppError('VALIDATION', { message: '타이틀 문구가 비어 있어요.' });
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.type('png').send(png);
}));
r.get('/publications/:id/reupload', (req, res) => res.json(reupload.info(uid(req), int(req.params.id))));
r.post('/publications/:id/reupload', (req, res) => res.json(reupload.start(uid(req), int(req.params.id), req.body || {})));
r.post('/publications/:id/reupload/cancel', (req, res) => res.json({ restored: reupload.restore(uid(req), int(req.params.id), req.body?.platform || null) }));
r.post('/publications/:id/reupload/deleted', (req, res) => res.json(reupload.markDeleted(uid(req), int(req.params.id), String(req.body?.platform || ''))));
r.post('/publications/:id/resolve', (req, res) => res.json({ publication: publisher.resolveVerify(uid(req), int(req.params.id), req.body) }));

// ── 인스타그램·페이스북 (2026-12-15): 계정 연결 · 인스타그램 본문 · 함께 올리기 · 인포크(프로필링크) 등록할 것 ──
const social = require('../services/social');
const crosspost = require('../services/crosspost');
r.get('/social-accounts', (req, res) => res.json({ items: social.list(uid(req)) }));
r.post('/social-accounts/instagram', a(async (req, res) => res.json({ ...(await social.addInstagram(uid(req), req.body || {})), items: social.list(uid(req)) })));
r.post('/social-accounts/facebook', a(async (req, res) => res.json({ ...(await social.addFacebook(uid(req), req.body || {})), items: social.list(uid(req)) })));
r.post('/social-accounts/:id/test', a(async (req, res) => res.json({ account: await social.test(uid(req), int(req.params.id)), items: social.list(uid(req)) })));
r.put('/social-accounts/:id', a(async (req, res) => res.json({ account: await social.update(uid(req), int(req.params.id), req.body || {}), items: social.list(uid(req)) })));
r.delete('/social-accounts/:id', (req, res) => res.json({ items: social.remove(uid(req), int(req.params.id)) }));
r.post('/products/:id/ig-caption', auth.requireFeature('publish'), heavy('ig_caption', (req) => req.params.id, async (req) => require('../services/igcaption').generate(uid(req), int(req.params.id), req.body || {})));
// 영상 후킹 타이틀 추천 (세 플랫폼 공통 영상에 영상 내내) (상품명 나열 대신, 후보 5개 · 첫 후보를 자동 타이틀로 저장)
r.post('/products/:id/reel-titles', auth.requireFeature('publish'), heavy('reel_titles', (req) => req.params.id, async (req) => { const b = req.body || {}; return require('../services/reelhook').suggest(uid(req), int(req.params.id), { n: 5, actually_used: !!b.actually_used, avoid: Array.isArray(b.avoid) ? b.avoid : [] }); }));
r.get('/ig-brief', (req, res) => res.json({ brief: require('../services/igcaption').getBrief(uid(req)) }));
r.patch('/platform-posts/:id', (req, res) => res.json({ post: crosspost.editCaption(uid(req), int(req.params.id), req.body?.caption, req.body || {}) }));
r.post('/platform-posts/:id/retry', (req, res) => res.json({ post: crosspost.retry(uid(req), int(req.params.id)) }));
r.post('/platform-posts/:id/cancel', (req, res) => res.json({ post: crosspost.cancel(uid(req), int(req.params.id)) }));
r.post('/platform-posts/:id/resolve', (req, res) => res.json({ post: crosspost.resolveVerify(uid(req), int(req.params.id), req.body || {}) }));
r.get('/platform-posts/:id', (req, res) => {
  const p = crosspost.getOwned(uid(req), int(req.params.id));
  delete p.containers;
  res.json({ post: p });
});
r.get('/inpock', a(async (req, res) => {
  await crosspost.ensureInpockLinks(uid(req)); // 인스타그램 채널 링크(buyerinsta)가 없는 기존 상품은 지금 만들어 둔다
  res.json({ items: crosspost.inpockList(uid(req), { all: req.query.all === '1' }) });
}));
r.post('/inpock/:id/done', (req, res) => res.json({ item: crosspost.inpockDone(uid(req), int(req.params.id), req.body?.done !== false) }));
r.patch('/inpock/:id', (req, res) => res.json({ item: crosspost.setTitle(uid(req), int(req.params.id), req.body?.title) }));
r.post('/inpock/:id/title', a(async (req, res) => res.json({ item: await crosspost.regenTitle(uid(req), int(req.params.id)) })));
// 인포크 등록에 넣을 사진(쿠팡 상품 대표 사진 우선, 없으면 게시물 미디어) — 저장용(attachment)·미리보기(?preview=1, inline)
// 쿠팡 사진은 다른 사이트 주소라 브라우저에서 바로 저장이 막혀서 서버가 대신 받아 파일 이름(예: 025.jpg)으로 넘긴다
r.get('/inpock/:id/image', a(async (req, res) => {
  const src = crosspost.inpockImageSource(uid(req), int(req.params.id));
  if (!src) throw new AppError('NOT_FOUND');
  const inline = req.query.preview === '1' || req.query.inline === '1';
  const disposition = (name) => `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/[^\w.\-]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
  res.setHeader('Cache-Control', 'private, max-age=3600');
  if (src.kind === 'file') {
    if (!src.file || !fs.existsSync(src.file)) throw new AppError('NOT_FOUND');
    res.setHeader('Content-Disposition', disposition(src.file_name));
    res.type(src.mime || 'application/octet-stream');
    return res.sendFile(src.file, { acceptRanges: true });
  }
  const { request } = require('../providers/http');
  let r;
  try {
    r = await request('download', src.url, { raw: true, ownerId: uid(req), timeoutMs: 15000, headers: { accept: 'image/*' }, endpointLabel: 'inpock image' });
  } catch (e) {
    throw new AppError('IMAGE_URL_FETCH_FAILED', { detail: e.detail || e.message });
  }
  const buf = r.body;
  const mime = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!Buffer.isBuffer(buf) || !buf.length || !mime.startsWith('image/')) {
    throw new AppError('IMAGE_URL_FETCH_FAILED', { message: '쿠팡 상품 사진을 이미지로 받지 못했어요.', detail: `content-type ${mime || '(없음)'}` });
  }
  if (buf.length > 15 * 1024 * 1024) throw new AppError('ASSET_TOO_LARGE', { message: '쿠팡 상품 사진이 너무 커요(15MB 초과).' });
  const ext = { 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[mime] || 'jpg';
  const name = src.file_name.replace(/\.[a-z0-9]+$/i, `.${ext}`);
  res.setHeader('Content-Disposition', disposition(name));
  res.type(mime);
  return res.send(buf);
}));

module.exports = r;
