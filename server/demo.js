'use strict';
/**
 * 운영 점검용 1회성 데모 실행 (환경변수 DEMO_RUN=<임의 ID> 일 때, ID 당 한 번만)
 * 핫 상품 → 쿠팡 매칭·파트너스 링크 → 원문 이미지 → 상품 정보·분석 → 후킹 콘셉트 → AI 이미지 → 본문·댓글
 * - Threads 에 게시하지 않는다. 결과는 작업 목록에 초안으로 남긴다.
 * - 운영자 설정(가격 확인 등)은 바꾸지 않는다. 막히면 그 단계에서 멈추고 이유를 기록한다.
 * - 결과는 서버 로그([demo])로 남긴다. 이미지는 3시간 유효한 공개 서명 주소로 출력한다.
 */
const db = require('./db');
const config = require('./config');
const sec = require('./security');
const settings = require('./settings');

const log = (...a) => console.log('[demo]', ...a);
const short = (s, n = 900) => String(s || '').replace(/\n/g, '⏎').slice(0, n);
const mediaUrl = (id) => `${config.publicBaseUrl}/m/${sec.signMediaToken(id, 3 * 3600)}`;

async function run(runId) {
  const done = db.one("SELECT value FROM settings WHERE key = 'demo_run'");
  if (done && db.J(done.value, {}).id === runId) { log('이미 실행한 데모 ID', runId); return; }
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('demo_run', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ id: runId, at: db.now() }), db.now());

  const collector = require('./services/collector');
  const products = require('./services/products');
  const matching = require('./services/matching');
  const productinfo = require('./services/productinfo');
  const analysis = require('./services/analysis');
  const creative = require('./services/creative');
  const production = require('./services/production');
  const writer = require('./services/writer');
  const creds = require('./credentials');
  const imageModel = require('./services/imageModel');

  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  if (!owner) { log('운영자 계정 없음'); return; }
  const m = settings.getSection('models');
  log('연결:', ['gemini', 'anthropic', 'coupang', 'fal', 'tikhub', 'threads'].map((p) => `${p}=${creds.resolve(owner, p, { required: false }) ? 'O' : 'X'}`).join(' '));
  log('이미지 모델:', imageModel.effectiveImageModel(), '가격확인:', Object.entries(m.image).map(([k, v]) => `${k}=${v.pricing_verified ? '확인' : '미확인'}`).join(', '));

  // 1) 핫 상품 (매칭 후보가 나올 때까지 최대 5개 시도)
  const hot = await collector.hotPicks(owner, 5);
  if (!hot.length) { log('핫 상품 없음 — 수집 필요'); return; }
  let pid = null;
  let picked = null;
  for (const post of hot) {
    try {
      const p = products.createFromPost(owner, post.id);
      log('상품 후보:', short(post.text, 120), `(좋아요 ${post.like_count})`);
      await matching.extractAttributes(owner, p.id);
      const { candidates } = await matching.searchCandidates(owner, p.id);
      const best = candidates.filter((c) => c.verdict === 'same' || c.verdict === 'review').sort((a, b) => b.score - a.score)[0];
      if (!best) { log(' → 쿠팡 동일/유사 후보 없음, 다음 상품'); products.archive?.(owner, p.id); continue; }
      matching.confirmMatch(owner, p.id, best.id);
      await matching.createAffiliateLink(owner, p.id);
      const imp = await matching.importCoupangImages(owner, p.id);
      pid = p.id; picked = best;
      log(` → 쿠팡 매칭: ${best.name} (${best.verdict}, 일치도 ${best.score}%, ${best.price}원) · 원문 이미지 ${imp.imported}장`);
      break;
    } catch (e) { log(' → 매칭 실패:', e.code, short(e.message, 200)); }
  }
  if (!pid) { log('매칭 가능한 상품을 찾지 못함'); return; }
  const p0 = products.getOwned(pid, owner);
  log('파트너스 링크:', db.J(p0.affiliate, {}).shorten_url);

  // 2) 상품 정보·분석·콘셉트
  try { const info = await productinfo.collectWeb(owner, pid); log('상품 정보:', short(info.summary, 200), '| 장점:', short((info.benefits || []).join(', '), 200)); } catch (e) { log('상품 정보 실패:', e.code, short(e.message, 200)); }
  try { const a = await analysis.analyze(owner, pid); log('촬영 분석:', a?.analysis?.generation_risk_level, '| 특징:', short((a?.analysis?.verified_features || []).join(', '), 200)); } catch (e) { log('분석 실패:', e.code, short(e.message, 200)); }
  try { const c = await creative.ensure(owner, pid); log('후킹 콘셉트:', c.label, '|', short(c.reason, 150), '| 장면:', short(c.scene_ko, 150), '| 첫줄:', short(c.hook_idea, 80)); } catch (e) { log('콘셉트 실패:', e.code, short(e.message, 200)); }

  // 3) AI 이미지 (워커가 처리, 최대 6분 대기)
  let aiAssetId = null;
  try {
    const r = production.createJob(owner, pid, { ai_image: true, ai_video: false, image_count: 1, template: 'auto' });
    if (!r.job) { log('제작 안 함:', r.message); } else {
      log('제작 시작 #', r.job.id);
      const until = Date.now() + 6 * 60000;
      let j = r.job;
      while (!j.terminal && Date.now() < until) { await new Promise((ok) => setTimeout(ok, 5000)); j = production.getJob(r.job.id, owner); }
      log('제작 결과:', j.job_status, j.error_message ? short(j.error_message, 300) : '');
      for (const s of j.scenes.filter((x) => x.scene_type === 'ai_image')) {
        log(' 이미지 장면:', s.scene_status, s.model_id, s.extra?.fallback_from ? `(fal → Gemini 전환: ${s.extra.fallback_from})` : '', s.extra?.resolved_model || '', s.error_message ? short(s.error_message, 300) : '', `비용 ${s.actual_cost}원`);
        if (s.generated_asset_id) aiAssetId = s.generated_asset_id;
      }
    }
  } catch (e) { log('제작 실패:', e.code, short(e.message, 300), e.detail ? short(e.detail, 300) : ''); }

  // 4) 게시할 이미지 선택: AI 이미지 + 쿠팡 원문 최대 2장
  const originals = db.all("SELECT id FROM media_assets WHERE product_id = ? AND kind = 'original_image' AND deleted_at IS NULL ORDER BY id LIMIT 2", pid).map((r) => r.id);
  const pick = [aiAssetId, ...originals].filter(Boolean);
  db.run('UPDATE media_assets SET include_in_post = 0 WHERE product_id = ?', pid);
  pick.forEach((id, i) => db.run('UPDATE media_assets SET include_in_post = 1, sort_order = ? WHERE id = ?', i + 1, id));
  log('게시 이미지:', pick.map((id) => `${id === aiAssetId ? 'AI' : '원문'} ${mediaUrl(id)}`).join(' | '));

  // 5) 본문·댓글
  try {
    const d = await writer.generate(owner, pid, {});
    log('작성 모델:', d.generated_by, `비용 ${d.cost_krw}원`, '| 콘셉트:', d.creative?.label, '| AI느낌검사:', d.human_check?.ok ? '통과' : short(JSON.stringify(d.human_check?.issues), 200), d.human_check?.revised ? '(재작성함)' : '');
    log('본문:', short(d.post_text, 1200));
    log('댓글:', short(d.comment_text, 1200));
    log('검증:', d.validation?.ok ? '통과' : short(JSON.stringify(d.validation?.issues), 300));
  } catch (e) { log('글 작성 실패:', e.code, short(e.message, 300), e.detail ? short(e.detail, 200) : ''); }
  log('완료 · 상품 #', pid, '· 작업 목록에서 확인 가능 (게시 안 함)', picked ? `· ${picked.name}` : '');
}

/** 예시 3개: 서로 다른 핫 상품으로 본문·댓글 생성 (AI 이미지 단계 없이, 게시 안 함) */
async function run3(runId) {
  const done = db.one("SELECT value FROM settings WHERE key = 'demo_run'");
  if (done && db.J(done.value, {}).id === runId) { log('이미 실행한 데모 ID', runId); return; }
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('demo_run', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ id: runId, at: db.now() }), db.now());
  const collector = require('./services/collector');
  const products = require('./services/products');
  const matching = require('./services/matching');
  const productinfo = require('./services/productinfo');
  const analysis = require('./services/analysis');
  const creative = require('./services/creative');
  const writer = require('./services/writer');
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const used = new Set(db.all('SELECT source_post_id FROM products WHERE owner_id = ? AND source_post_id IS NOT NULL', owner).map((r) => r.source_post_id));
  const listy = (t) => (String(t || '').match(/^\s*\d+[.)]/gm) || []).length >= 2;
  const pool = (await collector.hotPicks(owner, 10)).filter((x) => !used.has(x.id) && !listy(x.text));
  let made = 0;
  for (const post of pool) {
    if (made >= 3) break;
    try {
      const p = products.createFromPost(owner, post.id);
      await matching.extractAttributes(owner, p.id);
      const { candidates } = await matching.searchCandidates(owner, p.id);
      const best = candidates.filter((c) => c.verdict === 'same' || c.verdict === 'review').sort((a, b) => b.score - a.score)[0];
      if (!best) { log('후보 없음:', short(post.text, 80)); products.archive(owner, p.id); continue; }
      matching.confirmMatch(owner, p.id, best.id);
      await matching.createAffiliateLink(owner, p.id);
      await matching.importCoupangImages(owner, p.id);
      try { await productinfo.collectWeb(owner, p.id); } catch (e) { log('정보 실패', e.code); }
      try { await analysis.analyze(owner, p.id); } catch (e) { log('분석 실패', e.code); }
      const c = await creative.ensure(owner, p.id);
      const imgs = db.all("SELECT id FROM media_assets WHERE product_id = ? AND kind = 'original_image' AND deleted_at IS NULL ORDER BY id LIMIT 3", p.id).map((r) => r.id);
      const d = await writer.generate(owner, p.id, {});
      made++;
      console.log('[demo3]', JSON.stringify({ n: made, product_id: p.id, coupang: best.name, price: best.price, verdict: best.verdict, concept: c.label, scene: c.scene_ko,
        post: d.post_text, comment: d.comment_text, cost: d.cost_krw, model: d.generated_by, check: d.human_check?.ok, revised: d.human_check?.revised, valid: d.validation?.ok,
        images: imgs.map(mediaUrl), source_likes: post.like_count, source: short(post.text, 120) }));
    } catch (e) { log('실패:', e.code, short(e.message, 200)); }
  }
  log('예시 완료', made, '개');
}

/** 완성 예시: 지정 상품들에 AI 이미지 2장(후킹 + 실사용) + 본문·댓글 (게시 안 함, 가격 확인된 모델만 사용) */
async function runImages(runId, ids) {
  const done = db.one("SELECT value FROM settings WHERE key = 'demo_run'");
  if (done && db.J(done.value, {}).id === runId) { log('이미 실행한 데모 ID', runId); return; }
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('demo_run', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ id: runId, at: db.now() }), db.now());
  const production = require('./services/production');
  const writer = require('./services/writer');
  const creative = require('./services/creative');
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const m = settings.getSection('models');
  const model = ['fal-ai/flux-2-pro/edit', 'fal-ai/flux-pro/kontext', 'fal-ai/gpt-image-1.5/edit'].find((id) => m.image[id]?.enabled && m.image[id]?.pricing_verified);
  log('사용 모델:', model || '없음', '| 상한', settings.getSection('budget').video_cap_krw, '원');
  if (!model) return;
  const jobs = [];
  for (const pid of ids) {
    try {
      await creative.ensure(owner, pid);
      const r = production.createJob(owner, pid, { ai_image: true, ai_video: false, image_count: 2, image_model: model, template: 'auto' });
      if (r.job) jobs.push({ pid, jid: r.job.id }); else log('제작 안 함', pid, r.message);
    } catch (e) { log('제작 실패', pid, e.code, short(e.message, 200), e.detail ? short(e.detail, 200) : ''); }
  }
  const until = Date.now() + 8 * 60000;
  while (Date.now() < until && jobs.some((x) => !production.getJob(x.jid, owner).terminal)) await new Promise((ok) => setTimeout(ok, 5000));
  let n = 0;
  for (const { pid, jid } of jobs) {
    const j = production.getJob(jid, owner);
    const scenes = j.scenes.filter((x) => x.scene_type === 'ai_image').map((x) => ({ status: x.scene_status, model: x.model_id, fb: x.extra?.fallback_from || null, err: x.error_message ? short(x.error_message, 200) : null, cost: x.actual_cost, qa: x.validation_status }));
    let d = null;
    try { d = await writer.generate(owner, pid, {}); } catch (e) { log('글 실패', pid, e.code, short(e.message, 200)); }
    const imgs = db.all("SELECT id, kind FROM media_assets WHERE product_id = ? AND include_in_post = 1 AND deleted_at IS NULL ORDER BY sort_order, id", pid);
    const c = creative.get(owner, pid);
    const cand = db.one('SELECT c.name FROM products p JOIN coupang_candidates c ON c.id = p.matched_candidate_id WHERE p.id = ?', pid);
    console.log('[demo4]', JSON.stringify({ n: ++n, product_id: pid, coupang: cand?.name, job: j.job_status, scenes, concept: c?.label, scene: c?.scene_ko,
      post: d?.post_text, comment: d?.comment_text, cost: d?.cost_krw, check: d?.human_check?.ok, valid: d?.validation?.ok, images: imgs.map((x) => ({ kind: x.kind, url: mediaUrl(x.id) })) }));
  }
  log('이미지 예시 완료', n, '개');
}

/**
 * 이미지 모델 오류 진단: 실패한 장면과 같은 입력을 한 가지씩 줄여 가며 보내고 처음 성공하는 지점에서 멈춘다.
 * (fal 은 5xx 실패를 과금하지 않음 → 비용은 성공한 1건만, 약 20원)
 */
async function runProbeImg(runId) {
  const done = db.one("SELECT value FROM settings WHERE key = 'demo_run'");
  if (done && db.J(done.value, {}).id === runId) { log('이미 실행한 진단 ID', runId); return; }
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('demo_run', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ id: runId, at: db.now() }), db.now());
  const fal = require('./providers/fal');
  const assets = require('./services/assets');
  const analysis = require('./services/analysis');
  const jobId = Number(runId.split(':')[1]);
  const model = runId.split(':')[2] || 'fal-ai/gpt-image-1.5/edit';
  const job = db.one('SELECT * FROM generation_jobs WHERE id = ?', jobId);
  const sc = db.one("SELECT * FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_image' AND scene_status = 'failed' ORDER BY scene_order LIMIT 1", jobId);
  if (!job || !sc) { log('probeimg 대상 없음', jobId); return; }
  const refs = analysis.referenceImages(job.product_id, job.owner_id).slice(0, 3);
  const usage = analysis.usageRefs(job.product_id, job.owner_id).slice(0, 1);
  for (const r of [...refs, ...usage]) log(`probeimg ref id=${r.id} kind=${r.kind} src=${r.source_type} mime=${r.mime} ${r.width}x${r.height} bytes=${r.file_size || r.size_bytes || '?'} rights=${r.rights_status}`);
  const prompt = sc.generation_prompt || '';
  log(`probeimg prompt chars=${prompt.length} model=${model}`);
  const cfg = settings.getSection('models').image[model] || {};
  const url = (a) => `${config.publicBaseUrl}/m/${sec.signMediaToken(a.id, 3 * 3600)}`;
  const variants = [
    ['same', { prompt, image_urls: [...refs, ...usage].map(url), num_images: 1, ...(cfg.extra_input || {}) }],
    ['no-usage', { prompt, image_urls: refs.map(url), num_images: 1, ...(cfg.extra_input || {}) }],
    ['one-ref', { prompt, image_urls: refs.slice(0, 1).map(url), num_images: 1, ...(cfg.extra_input || {}) }],
    ['short-prompt', { prompt: 'A realistic smartphone photo of this exact product on a kitchen table.', image_urls: refs.slice(0, 1).map(url), num_images: 1, ...(cfg.extra_input || {}) }],
    ['defaults', { prompt: 'A realistic smartphone photo of this exact product on a kitchen table.', image_urls: refs.slice(0, 1).map(url) }],
  ];
  for (const [name, input] of variants) {
    const t0 = Date.now();
    try {
      const sub = await fal.submit(job.owner_id, model, input);
      let st = {};
      for (let i = 0; i < 60; i++) {
        await new Promise((ok) => setTimeout(ok, 4000));
        try { st = await fal.status(job.owner_id, model, sub); } catch (e) { st = { status: 'ERR', e: `${e.code} ${short(e.detail || e.message, 300)}` }; }
        if (st.status === 'COMPLETED' || st.status === 'ERR') break;
      }
      let res = null; let err = null;
      try { res = await fal.result(job.owner_id, model, sub); } catch (e) { err = `${e.code} ${short(e.detail || e.message, 600)}`; }
      const ok = !!(res?.images?.[0]?.url);
      log(`probeimg ${name} ${ok ? 'OK' : 'FAIL'} ${Math.round((Date.now() - t0) / 1000)}s status=${st.status} ${err || ''} ${ok ? '' : short(JSON.stringify(res || {}), 400)} logs=${short(JSON.stringify(st.logs || ''), 300)}`);
      if (ok) break;
    } catch (e) { log(`probeimg ${name} submit ERR ${e.code} ${short(e.detail || e.message, 400)}`); }
  }
  log('probeimg 끝');
}

/** 영상 모델 확인(무료): fal 공식 API에서 입력 형식(OpenAPI)과 단가를 읽어 로그로 남긴다. 생성 요청은 보내지 않는다. */
async function runProbeVid(runId) {
  const creds = require('./credentials');
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const c = creds.resolve(owner, 'fal');
  // :2 = 시작·끝 장면을 받는 더 저렴한 영상 모델 후보 (스키마의 끝 장면 입력 이름과 공식 단가 확인용)
  const ids = /:2$/.test(runId) ? ['fal-ai/wan-flf2v', 'fal-ai/wan/v2.2-a14b/image-to-video', 'fal-ai/wan/v2.2-5b/image-to-video', 'fal-ai/bytedance/seedance/v1/lite/image-to-video',
    'fal-ai/bytedance/seedance/v1/pro/fast/image-to-video', 'fal-ai/minimax/hailuo-02/standard/image-to-video', 'fal-ai/pixverse/v5/transition', 'fal-ai/kling-video/o1/image-to-video',
    'fal-ai/kling-video/v2.5-turbo/pro/image-to-video', 'fal-ai/vidu/q1/start-end-to-video', 'fal-ai/ltx-2/image-to-video/fast', 'fal-ai/wan-25-preview/image-to-video']
    : ['fal-ai/veo3.1/lite/first-last-frame-to-video', 'fal-ai/veo3.1/lite/image-to-video', 'fal-ai/veo3.1/fast/first-last-frame-to-video',
      'fal-ai/longcat-video/distilled/image-to-video/720p', 'fal-ai/gpt-image-1.5/edit', 'fal-ai/flux-pro/kontext', 'fal-ai/flux-2-pro/edit'];
  log(`probevid ${runId} 시작`);
  for (const id of ids) {
    try {
      const r = await fetch(`https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(30000) });
      const j = await r.json();
      const schemas = j?.components?.schemas || {};
      const inName = Object.keys(schemas).find((k) => /Input$/.test(k) && !/Queue|Status/.test(k));
      const inp = schemas[inName] || {};
      const props = Object.entries(inp.properties || {}).map(([k, v]) => `${k}${(inp.required || []).includes(k) ? '*' : ''}:${v.type || (v.anyOf ? 'any' : '')}${v.enum ? `[${v.enum.join('|')}]` : ''}${v.default !== undefined ? `=${JSON.stringify(v.default)}` : ''}`);
      const outName = Object.keys(schemas).find((k) => /Output$/.test(k));
      log(`probevid schema ${id} ${r.status} in=${inName} {${props.join(', ')}} out=${outName} {${Object.keys(schemas[outName]?.properties || {}).join(',')}}`);
    } catch (e) { log(`probevid schema ${id} ERR ${e.message}`); }
    try {
      const r = await fetch(`https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(id)}`, { headers: { Authorization: `Key ${c.api_key}` }, signal: AbortSignal.timeout(30000) });
      log(`probevid price ${id} ${r.status} ${short(await r.text(), 500)}`);
    } catch (e) { log(`probevid price ${id} ERR ${e.message}`); }
  }
  // 방금 점검(probeimg)에서 5번 모두 공급자 오류였던 모델은 상태에 반영 (6시간 뒤 자동으로 다시 시도)
  const im = require('./services/imageModel');
  const bad = db.one("SELECT COUNT(*) AS n FROM api_usage WHERE provider = 'fal' AND endpoint LIKE 'queue.fal.run/fal-ai/gpt-image-1.5/%' AND status_code >= 500 AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')").n;
  const good = db.one("SELECT COUNT(*) AS n FROM api_usage WHERE provider = 'fal' AND endpoint LIKE 'queue.fal.run/fal-ai/gpt-image-1.5/%' AND ok = 1 AND endpoint NOT LIKE '%/status' AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')").n;
  if (bad >= 5 && !good) { im.recordFailure('fal-ai/gpt-image-1.5/edit', 'downstream_service_error (점검)'); im.recordFailure('fal-ai/gpt-image-1.5/edit', 'downstream_service_error (점검)'); }
  log(`probevid gpt-image 5xx=${bad} ok=${good} down=${JSON.stringify(im.isDown('fal-ai/gpt-image-1.5/edit'))}`);
  log(`probevid ${runId} 끝`);
}

/** 보완: retry = 실패 장면만 다시, fresh = 이미지 2장 새로, 이후 지정 상품 전체 결과 출력 */
async function runFix(runId, spec) {
  const done = db.one("SELECT value FROM settings WHERE key = 'demo_run'");
  if (done && db.J(done.value, {}).id === runId) { log('이미 실행한 데모 ID', runId); return; }
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('demo_run', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ id: runId, at: db.now() }), db.now());
  const production = require('./services/production');
  const writer = require('./services/writer');
  const creative = require('./services/creative');
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const m = settings.getSection('models');
  const model = ['fal-ai/flux-2-pro/edit', 'fal-ai/flux-pro/kontext', 'fal-ai/gpt-image-1.5/edit'].find((id) => m.image[id]?.enabled && m.image[id]?.pricing_verified);
  const jobs = [];
  for (const pid of spec.retry) {
    const j = db.one('SELECT id FROM generation_jobs WHERE product_id = ? ORDER BY id DESC LIMIT 1', pid);
    try { production.retry(j.id, owner); jobs.push(j.id); log('실패 장면 재생성', pid, '#', j.id); } catch (e) { log('재생성 불가', pid, e.code, short(e.message, 150)); }
  }
  for (const pid of spec.fresh) {
    try {
      db.run("UPDATE media_assets SET include_in_post = 0 WHERE product_id = ? AND kind = 'ai_image'", pid);
      // 같은 옵션의 기존 작업이 재사용되지 않도록 기존 작업 키를 보관용으로 변경 (데모 전용)
      db.run("UPDATE generation_jobs SET idempotency_key = idempotency_key || ':demo-old-' || id WHERE product_id = ?", pid);
      const r = production.createJob(owner, pid, { ai_image: true, ai_video: false, image_count: 2, image_model: model, template: 'auto', _nonce: Date.now() });
      if (r.job) { jobs.push(r.job.id); log('새 이미지 2장', pid, '#', r.job.id); } else log('제작 안 함', pid, r.message);
    } catch (e) { log('제작 실패', pid, e.code, short(e.message, 150), e.detail ? short(e.detail, 150) : ''); }
  }
  const until = Date.now() + 8 * 60000;
  while (Date.now() < until && jobs.some((id) => !production.getJob(id, owner).terminal)) await new Promise((ok) => setTimeout(ok, 5000));
  let n = 0;
  for (const pid of spec.all) {
    const j = db.one('SELECT id FROM generation_jobs WHERE product_id = ? ORDER BY id DESC LIMIT 1', pid);
    const job = j ? production.getJob(j.id, owner) : null;
    const scenes = job ? job.scenes.filter((x) => x.scene_type === 'ai_image').map((x) => ({ status: x.scene_status, qa: x.validation_status, retry: !!x.extra?.safe_retry, err: x.error_message ? short(x.error_message, 160) : null })) : [];
    let d = null;
    if ([...spec.retry, ...spec.fresh].includes(pid)) { try { d = await writer.generate(owner, pid, {}); } catch (e) { log('글 실패', pid, e.code); } }
    if (!d) d = db.J(db.one('SELECT draft FROM products WHERE id = ?', pid).draft, {});
    const imgs = db.all("SELECT id, kind FROM media_assets WHERE product_id = ? AND include_in_post = 1 AND deleted_at IS NULL ORDER BY sort_order, id", pid);
    const c = creative.get(owner, pid);
    const cand = db.one('SELECT c.name FROM products p JOIN coupang_candidates c ON c.id = p.matched_candidate_id WHERE p.id = ?', pid);
    console.log('[demo5]', JSON.stringify({ n: ++n, product_id: pid, coupang: cand?.name, job: job?.job_status, scenes, concept: c?.label, post: d.post_text, comment: d.comment_text, images: imgs.map((x) => ({ kind: x.kind, url: mediaUrl(x.id) })) }));
  }
  log('보완 완료', n);
}

/** TikHub Threads 검색 진단: 후보 경로·파라미터별 응답 상태만 로그로 남긴다 (키·토큰은 남기지 않음) */
async function runProbe(runId) {
  const creds = require('./credentials');
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const c = creds.resolve(owner, 'tikhub');
  const base = settings.getSection('endpoints').tikhub_base;
  const q = encodeURIComponent('쿠팡 추천템');
  const cands = [
    `/api/v1/tikhub/user/get_user_info`,
    `/api/v1/threads/web/search_top?query=${q}`,
    `/api/v1/threads/web/search_top?keyword=${q}`,
    `/api/v1/threads/web/search_top?query=${encodeURIComponent('추천템')}`,
    `/api/v1/threads/web/search_top?query=coupang`,
    `/api/v1/threads/web/search_recent?query=${q}`,
    `/api/v1/threads/web/search_profiles?query=${q}`,
    `/api/v1/threads/web/fetch_user_info?username=zuck`,
    `/api/v1/threads/web/fetch_user_posts?user_id=314216`,
  ];
  log(`probe ${runId} 시작`);
  for (const path of cands) {
    const t0 = Date.now();
    try {
      const r = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${c.api_key}` }, signal: AbortSignal.timeout(45000) });
      const txt = await r.text();
      let items = '';
      try { const j = JSON.parse(txt); const d = j.data; items = d ? ` dataKeys=${Object.keys(d).slice(0, 8).join(',')}` : ''; } catch { /* 텍스트 */ }
      log(`probe ${r.status} ${Date.now() - t0}ms ${path.replace(/\?.*/, '')} ${path.includes('?') ? path.split('?')[1].replace(/=.*/, '') : ''}${items} :: ${short(txt, r.ok ? 160 : 400)}`);
    } catch (e) { log(`probe ERR ${path} ${e.name} ${e.message}`); }
  }
  log(`probe ${runId} 끝`);
}

/** TikHub 명세에서 인스타그램 검색 관련 경로·파라미터, API 키 허용 범위를 로그로 남긴다 */
async function runProbeIg(runId) {
  const creds = require('./credentials');
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const c = creds.resolve(owner, 'tikhub');
  const base = settings.getSection('endpoints').tikhub_base;
  log(`probeig ${runId} 시작`);
  try {
    const u = await (await fetch(`${base}/api/v1/tikhub/user/get_user_info`, { headers: { Authorization: `Bearer ${c.api_key}` } })).json();
    log(`probeig scopes ${JSON.stringify(u.api_key_data?.api_key_scopes || u.data?.api_key_data?.api_key_scopes || []).slice(0, 900)}`);
  } catch (e) { log(`probeig scopes ERR ${e.message}`); }
  try {
    const spec = await (await fetch(`${base}/openapi.json`, { signal: AbortSignal.timeout(60000) })).json();
    const paths = Object.entries(spec.paths || {}).filter(([p]) => /\/instagram\//.test(p));
    log(`probeig instagram paths ${paths.length}`);
    for (const [p, ops] of paths) {
      if (!/search|hashtag|tag|explore|keyword|reel|top|post_detail|media_info|by_url|by_code/i.test(p)) continue;
      for (const [method, op] of Object.entries(ops)) {
        const params = (op.parameters || []).map((x) => `${x.name}${x.required ? '*' : ''}${x.schema?.default !== undefined ? `=${x.schema.default}` : ''}`).join(',');
        log(`probeig ${method.toUpperCase()} ${p} (${params})${op.deprecated ? ' DEPRECATED' : ''} :: ${String(op.summary || '').slice(0, 80)}`);
      }
    }
  } catch (e) { log(`probeig spec ERR ${e.message}`); }
  log(`probeig ${runId} 끝`);
}

/** 인스타그램 해시태그·릴스 검색 실제 호출: 상태·응답 구조(게시물 객체 키) 확인 */
async function runProbeIg2(runId) {
  const creds = require('./credentials');
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const c = creds.resolve(owner, 'tikhub');
  const base = settings.getSection('endpoints').tikhub_base;
  log(`probeig2 ${runId} 시작`);
  try {
    const u = await (await fetch(`${base}/api/v1/tikhub/user/get_user_info`, { headers: { Authorization: `Bearer ${c.api_key}` } })).json();
    const sc = (u.api_key_data?.api_key_scopes || []).filter((x) => /instagram|threads/.test(x));
    log(`probeig2 scopes(ig/threads) ${JSON.stringify(sc)}`);
  } catch (e) { log(`probeig2 scopes ERR ${e.message}`); }
  const tag = encodeURIComponent('쿠팡추천템');
  const cands = [
    `/api/v1/instagram/v2/fetch_hashtag_posts?keyword=${tag}&feed_type=top`,
    `/api/v1/instagram/v1/fetch_hashtag_posts?hashtag=${tag}`,
    `/api/v1/instagram/v3/get_hashtag_posts?tag=${tag}`,
    `/api/v1/instagram/v2/search_reels?keyword=${encodeURIComponent('쿠팡 추천템')}`,
  ];
  const findPost = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 10) return null;
    if (!Array.isArray(node) && (node.code || node.shortcode) && (node.caption !== undefined || node.edge_media_to_caption) && (node.taken_at || node.taken_at_timestamp)) return node;
    for (const v of Array.isArray(node) ? node : Object.values(node)) { const f = findPost(v, depth + 1); if (f) return f; }
    return null;
  };
  for (const path of cands) {
    const t0 = Date.now();
    try {
      const r = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${c.api_key}` }, signal: AbortSignal.timeout(60000) });
      const txt = await r.text();
      let info = '';
      try {
        const j = JSON.parse(txt);
        const p = findPost(j.data);
        let count = 0; const cnt = (n, d = 0) => { if (!n || typeof n !== 'object' || d > 10) return; if (!Array.isArray(n) && (n.code || n.shortcode) && (n.taken_at || n.taken_at_timestamp)) count++; for (const v of Array.isArray(n) ? n : Object.values(n)) cnt(v, d + 1); }; cnt(j.data);
        info = ` dataKeys=${j.data ? Object.keys(j.data).slice(0, 8).join(',') : '-'} posts~${count}` + (p ? ` postKeys=${Object.keys(p).slice(0, 60).join(',')}` : '');
        if (p) info += ` | sample like=${p.like_count ?? p.edge_liked_by?.count ?? p.edge_media_preview_like?.count} cmt=${p.comment_count ?? p.edge_media_to_comment?.count} play=${p.play_count ?? p.video_view_count ?? ''} user=${p.user?.username || p.owner?.username || ''} cap=${short(typeof p.caption === 'string' ? p.caption : p.caption?.text || p.edge_media_to_caption?.edges?.[0]?.node?.text || '', 60)} img=${!!(p.image_versions2 || p.display_url || p.thumbnail_src)} carousel=${!!(p.carousel_media || p.edge_sidecar_to_children)}`;
        const cur = JSON.stringify(j.data || {}).match(/"(pagination_token|end_cursor|next_max_id|max_id)":"?([^",}]{0,40})/);
        if (cur) info += ` cursor=${cur[1]}`;
      } catch { /* 텍스트 */ }
      log(`probeig2 ${r.status} ${Date.now() - t0}ms ${path.split('?')[0]}${info} :: ${r.ok ? '' : short(txt, 300)}`);
    } catch (e) { log(`probeig2 ERR ${path} ${e.message}`); }
  }
  log(`probeig2 ${runId} 끝`);
}

/** 네이버 데이터랩 쇼핑인사이트 분야별 인기검색어 접근 확인 */
async function runProbeNaver(runId) {
  log(`probenv ${runId} 시작`);
  const d = new Date(Date.now() + 9 * 3600000 - 86400000);
  const ymd = (x) => x.toISOString().slice(0, 10);
  const start = new Date(d.getTime() - 6 * 86400000);
  for (const cid of ['50000008', '50000004']) {
    try {
      const body = new URLSearchParams({ cid, timeUnit: 'date', startDate: ymd(start), endDate: ymd(d), age: '', gender: '', device: '', page: '1', count: '20' }).toString();
      const r = await fetch('https://datalab.naver.com/shoppingInsight/getCategoryKeywordRank.naver', { method: 'POST', body,
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', referer: 'https://datalab.naver.com/shoppingInsight/sCategory.naver', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', 'x-requested-with': 'XMLHttpRequest' },
        signal: AbortSignal.timeout(20000) });
      const t = await r.text();
      log(`probenv ${cid} ${r.status} ${short(t, 500)}`);
    } catch (e) { log(`probenv ${cid} ERR ${e.message}`); }
  }
  log(`probenv ${runId} 끝`);
}


/** 발굴 기능 사전 확인: 계정별 글·팔로워·댓글·도우인·샤오홍슈·쿠팡 베스트 조회가 되는지, 응답 구조(키·숫자만)를 로그로 남긴다 */
async function runProbeDisc(runId) {
  const creds = require('./credentials');
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const c = creds.resolve(owner, 'tikhub');
  const base = settings.getSection('endpoints').tikhub_base;
  const H = { Authorization: `Bearer ${c.api_key}` };
  log(`probedisc ${runId} 시작`);
  try {
    const u = await (await fetch(`${base}/api/v1/tikhub/user/get_user_info`, { headers: H })).json();
    const sc = (u.api_key_data?.api_key_scopes || u.data?.api_key_data?.api_key_scopes || []).filter((x) => /douyin|xiaohongshu|threads|instagram|tiktok/.test(x));
    log(`probedisc scopes ${JSON.stringify(sc).slice(0, 1500)}`);
  } catch (e) { log(`probedisc scopes ERR ${e.message}`); }
  let spec = null;
  try { spec = await (await fetch(`${base}/openapi.json`, { signal: AbortSignal.timeout(60000) })).json(); } catch (e) { log(`probedisc spec ERR ${e.message}`); }
  const want = [
    [/\/threads\//, /user_posts|user_info|repl|comment|post_detail|profile/i],
    [/\/instagram\/v[123]\//, /user_posts|user_info|profile|comment|reels_by|posts_by/i],
    [/\/douyin\/(web|app\/v3|billboard)\//, /hot|billboard|search|comment|user_profile|video_comments|general_search/i],
    [/\/xiaohongshu\/(web|app|web_v2)\//, /search|comment|hot|user_info|note_info|feed/i],
  ];
  const ops = [];
  if (spec) {
    for (const [p, o] of Object.entries(spec.paths || {})) {
      const w = want.find(([a, b]) => a.test(p) && b.test(p));
      if (!w) continue;
      for (const [method, op] of Object.entries(o)) {
        if (op.deprecated) continue;
        const params = (op.parameters || []).filter((x) => x.in === 'query').map((x) => ({ name: x.name, req: !!x.required, def: x.schema?.default }));
        ops.push({ method: method.toUpperCase(), p, params, summary: String(op.summary || '').slice(0, 70) });
      }
    }
    for (const o of ops) log(`probedisc spec ${o.method} ${o.p} (${o.params.map((x) => `${x.name}${x.req ? '*' : ''}${x.def !== undefined ? `=${x.def}` : ''}`).join(',')}) :: ${o.summary}`);
  }
  // 실제 호출: 수집된 상품 글에서 반응이 큰 Threads·Instagram 글 하나씩
  const th = db.one("SELECT username, remote_id, shortcode, url FROM threads_posts WHERE platform = 'threads' AND item_type = 'product' AND username IS NOT NULL ORDER BY like_count DESC LIMIT 1");
  const ig = db.one("SELECT username, remote_id, shortcode, url FROM threads_posts WHERE platform = 'instagram' AND item_type = 'product' AND username IS NOT NULL ORDER BY like_count DESC LIMIT 1");
  const keysOf = (o) => (o && typeof o === 'object' ? Object.keys(o).slice(0, 40).join(',') : typeof o);
  const shape = (j) => {
    const d = j?.data ?? j;
    let arrs = [];
    const walk = (n, path, depth) => { if (!n || typeof n !== 'object' || depth > 6) return; if (Array.isArray(n)) { if (n.length && typeof n[0] === 'object') arrs.push(`${path}[${n.length}]{${keysOf(n[0]).slice(0, 400)}}`); if (n.length) walk(n[0], `${path}[0]`, depth + 1); return; } for (const [k, v] of Object.entries(n)) walk(v, `${path}.${k}`, depth + 1); };
    walk(d, 'data', 0);
    const nums = JSON.stringify(d || {}).match(/"(follower_count|followers_count|digg_count|comment_count|collect_count|share_count|liked_count|collected_count|like_count|direct_reply_count|reply_count|play_count|create_time|time|taken_at)":"?[0-9.万wk]+/g) || [];
    return `dataKeys=${keysOf(d)} arrays=${arrs.slice(0, 6).join(' | ').slice(0, 1400)} nums=${[...new Set(nums)].slice(0, 14).join(' ')}`;
  };
  const call = async (label, path, q) => {
    const t0 = Date.now();
    try {
      const r = await fetch(`${base}${path}?${new URLSearchParams(q)}`, { headers: H, signal: AbortSignal.timeout(60000) });
      const txt = await r.text();
      let info = '';
      try { info = shape(JSON.parse(txt)); } catch { info = short(txt, 200); }
      log(`probedisc call ${label} ${r.status} ${Date.now() - t0}ms ${path} ${r.ok ? info : short(txt, 300)}`);
      try { return JSON.parse(txt); } catch { return null; }
    } catch (e) { log(`probedisc call ${label} ERR ${e.message}`); return null; }
  };
  const findVal = (o, keys) => { let v = null; const w = (n, d = 0) => { if (v != null || !n || typeof n !== 'object' || d > 8) return; for (const [k, x] of Object.entries(n)) { if (keys.includes(k) && (typeof x === 'string' || typeof x === 'number')) { v = x; return; } } for (const x of Object.values(n)) w(x, d + 1); }; w(o); return v; };
  if (th) {
    const info = await call('th_user_info', '/api/v1/threads/web/fetch_user_info', { username: th.username });
    const uid = findVal(info?.data, ['pk', 'id', 'user_id', 'pk_id']);
    log(`probedisc th uid=${uid ? 'ok' : 'none'} follower=${findVal(info?.data, ['follower_count', 'followers_count'])}`);
    if (uid) await call('th_user_posts', '/api/v1/threads/web/fetch_user_posts', { user_id: uid });
    for (const o of ops.filter((x) => /\/threads\//.test(x.p) && /repl|comment/i.test(x.p))) {
      const q = {}; for (const prm of o.params) { if (/post_id|thread_id|media_id/.test(prm.name)) q[prm.name] = th.remote_id; else if (/code/.test(prm.name)) q[prm.name] = th.shortcode; else if (/url/.test(prm.name)) q[prm.name] = th.url; }
      await call(`th_replies ${o.params.map((x) => x.name).join('|')}`, o.p, q);
    }
    await call('th_post_detail', '/api/v1/threads/web/fetch_post_detail', { post_id: th.remote_id });
  }
  if (ig) {
    for (const o of ops.filter((x) => /\/instagram\//.test(x.p) && /user_info|profile/i.test(x.p) && x.params.some((y) => /username/.test(y.name))).slice(0, 2)) {
      const j = await call(`ig_user ${o.p}`, o.p, { [o.params.find((y) => /username/.test(y.name)).name]: ig.username });
      log(`probedisc ig follower=${findVal(j?.data, ['follower_count', 'followers_count', 'count'])}`);
    }
    for (const o of ops.filter((x) => /\/instagram\//.test(x.p) && /user_posts|posts_by|reels_by/i.test(x.p) && x.params.some((y) => /username/.test(y.name))).slice(0, 2)) {
      await call(`ig_posts ${o.p}`, o.p, { [o.params.find((y) => /username/.test(y.name)).name]: ig.username });
    }
    for (const o of ops.filter((x) => /\/instagram\//.test(x.p) && /comment/i.test(x.p) && x.params.some((y) => /code|shortcode|media_id|post_id/.test(y.name))).slice(0, 2)) {
      const prm = o.params.find((y) => /code|shortcode|media_id|post_id/.test(y.name)).name;
      await call(`ig_comments ${o.p}`, o.p, { [prm]: /code/.test(prm) ? ig.shortcode : String(ig.remote_id).replace(/^ig_/, '') });
    }
  }
  for (const kw of ['好物推荐', '生活神器']) {
    const x = await call(`xhs ${kw}`, '/api/v1/xiaohongshu/web/search_notes', { keyword: kw, page: 1, sort: 'popularity_descending' });
    const d = await call(`douyin ${kw}`, '/api/v1/douyin/web/fetch_video_search_result', { keyword: kw, offset: 0, count: 20, sort_type: 1, publish_time: 7 });
    if (kw === '好物推荐') {
      const nid = findVal(x?.data, ['note_id', 'id']); const aid = findVal(d?.data, ['aweme_id']);
      for (const o of ops.filter((y) => /\/xiaohongshu\//.test(y.p) && /comment/i.test(y.p)).slice(0, 2)) if (nid) await call(`xhs_comments ${o.p}`, o.p, { [o.params.find((y) => /note_id|id/.test(y.name))?.name || 'note_id']: nid });
      for (const o of ops.filter((y) => /\/douyin\//.test(y.p) && /comment/i.test(y.p) && !/repl/i.test(y.p)).slice(0, 2)) if (aid) await call(`dy_comments ${o.p}`, o.p, { [o.params.find((y) => /aweme_id/.test(y.name))?.name || 'aweme_id']: aid, cursor: 0, count: 20 });
    }
  }
  for (const o of ops.filter((y) => /\/douyin\//.test(y.p) && /hot|billboard/i.test(y.p) && !y.params.some((z) => z.req)).slice(0, 4)) await call(`dy_hot ${o.p}`, o.p, {});
  // 쿠팡 카테고리 베스트 (생활용품 1013·주방용품 1014·홈인테리어 1015)
  try {
    const coupang = require('./providers/coupang');
    if (coupang.bestCategory) { const b = await coupang.bestCategory(owner, 1014, 5); log(`probedisc coupang best 1014 n=${b.length} first=${short(b[0]?.productName, 40)}`); }
  } catch (e) { log(`probedisc coupang best ERR ${e.code || ''} ${e.message} ${short(e.detail, 200)}`); }
  log(`probedisc ${runId} 끝`);
}

/** 발굴 2차 확인: 도우인·샤오홍슈 새 검색 경로, 댓글, 도우인 저팔로워 폭발 순위, 인스타 댓글 */
async function runProbeDisc2(runId) {
  const creds = require('./credentials');
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const c = creds.resolve(owner, 'tikhub');
  const base = settings.getSection('endpoints').tikhub_base;
  const H = { Authorization: `Bearer ${c.api_key}` };
  log(`probedisc2 ${runId} 시작`);
  let spec = null;
  try { spec = await (await fetch(`${base}/openapi.json`, { signal: AbortSignal.timeout(60000) })).json(); } catch (e) { log(`probedisc2 spec ERR ${e.message}`); }
  const ops = [];
  for (const [p, o] of Object.entries(spec?.paths || {})) {
    const hit = (/\/douyin\/search\//.test(p)) || (/\/xiaohongshu\//.test(p) && /search|comment|note_info|hot|trend/i.test(p)) || (/\/tiktok\/shop\/web\//.test(p)) || (/\/douyin\/billboard\/fetch_hot_total_(low_fan|video|high_search)/.test(p));
    if (!hit) continue;
    for (const [method, op] of Object.entries(o)) {
      if (op.deprecated) continue;
      const params = (op.parameters || []).filter((x) => x.in === 'query').map((x) => ({ name: x.name, req: !!x.required, def: x.schema?.default }));
      let bodyProps = '';
      try {
        const ref = op.requestBody?.content?.['application/json']?.schema;
        const sch = ref?.$ref ? ref.$ref.split('/').reduce((a, k) => (k === '#' ? spec : a?.[k]), null) : ref;
        if (sch?.properties) bodyProps = Object.entries(sch.properties).map(([k, v]) => `${k}${(sch.required || []).includes(k) ? '*' : ''}${v.default !== undefined ? `=${JSON.stringify(v.default)}` : ''}`).join(',');
        const ex = op.requestBody?.content?.['application/json']?.example || sch?.example;
        if (ex) bodyProps += ` ex=${JSON.stringify(ex).slice(0, 200)}`;
      } catch { /* 무시 */ }
      ops.push({ method: method.toUpperCase(), p, params, bodyProps });
      log(`probedisc2 spec ${method.toUpperCase()} ${p} (${params.map((x) => `${x.name}${x.req ? '*' : ''}${x.def !== undefined ? `=${x.def}` : ''}`).join(',')})${bodyProps ? ` body{${bodyProps}}` : ''} :: ${String(op.summary || '').slice(0, 60)}`);
    }
  }
  const keysOf = (o) => (o && typeof o === 'object' ? Object.keys(o).slice(0, 40).join(',') : typeof o);
  const shape = (j) => {
    const d = j?.data ?? j;
    const arrs = [];
    const walk = (n, path, depth) => { if (!n || typeof n !== 'object' || depth > 7) return; if (Array.isArray(n)) { if (n.length && typeof n[0] === 'object') arrs.push(`${path}[${n.length}]{${keysOf(n[0]).slice(0, 300)}}`); if (n.length) walk(n[0], `${path}[0]`, depth + 1); return; } for (const [k, v] of Object.entries(n)) walk(v, `${path}.${k}`, depth + 1); };
    walk(d, 'data', 0);
    const nums = JSON.stringify(d || {}).match(/"(follower_count|digg_count|comment_count|collect_count|share_count|liked_count|collected_count|comment_count|create_time|time|last_update_time|play_count|desc|title|text|display_title)":"?[^",}]{0,40}/g) || [];
    return `dataKeys=${keysOf(d)} arrays=${arrs.slice(0, 7).join(' | ').slice(0, 1500)} vals=${[...new Set(nums)].slice(0, 16).join(' ')}`;
  };
  const call = async (label, method, path, q, body) => {
    const t0 = Date.now();
    try {
      const r = await fetch(`${base}${path}${q ? `?${new URLSearchParams(q)}` : ''}`, { method, headers: { ...H, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(60000) });
      const txt = await r.text();
      let info = '';
      try { info = shape(JSON.parse(txt)); } catch { info = short(txt, 200); }
      log(`probedisc2 call ${label} ${r.status} ${Date.now() - t0}ms ${path} ${r.ok ? info : short(txt, 300)}`);
      try { return JSON.parse(txt); } catch { return null; }
    } catch (e) { log(`probedisc2 call ${label} ERR ${e.message}`); return null; }
  };
  const findVal = (o, keys) => { let v = null; const w = (n, d = 0) => { if (v != null || !n || typeof n !== 'object' || d > 9) return; for (const [k, x] of Object.entries(n)) { if (keys.includes(k) && (typeof x === 'string' || typeof x === 'number')) { v = x; return; } } for (const x of Object.values(n)) w(x, d + 1); }; w(o); return v; };
  const fill = (o, kw) => {
    const q = {};
    for (const prm of o.params) {
      if (/keyword|query/.test(prm.name)) q[prm.name] = kw;
      else if (prm.def !== undefined && prm.def !== null && prm.def !== '') q[prm.name] = prm.def;
      else if (prm.req && /page/.test(prm.name)) q[prm.name] = 1;
      else if (prm.req && /cursor|offset/.test(prm.name)) q[prm.name] = 0;
    }
    return q;
  };
  const kw = '好物推荐';
  const dySearch = ops.filter((o) => /\/douyin\/search\//.test(o.p) && /video|general/i.test(o.p)).slice(0, 3);
  let aid = null;
  for (const o of dySearch) {
    const body = o.method === 'POST' ? { keyword: kw, cursor: 0, sort_type: '1', publish_time: '7', filter_duration: '0', content_type: '0', search_id: '' } : undefined;
    const j = await call(`dy_search ${o.p}`, o.method, o.p, o.method === 'GET' ? fill(o, kw) : null, body);
    aid = aid || findVal(j?.data, ['aweme_id']);
  }
  const xhsSearch = ops.filter((o) => /\/xiaohongshu\//.test(o.p) && /search_notes|search_note|search/i.test(o.p) && !/user|suggest|image/i.test(o.p)).slice(0, 4);
  let nid = null; let xsec = null;
  for (const o of xhsSearch) {
    const j = await call(`xhs_search ${o.p}`, o.method, o.p, o.method === 'GET' ? fill(o, kw) : null, o.method === 'POST' ? { keyword: kw, page: 1, sort: 'popularity_descending' } : undefined);
    if (!nid) { nid = findVal(j?.data, ['note_id', 'id']); xsec = findVal(j?.data, ['xsec_token']); }
  }
  for (const o of ops.filter((x) => /\/xiaohongshu\//.test(x.p) && /comment/i.test(x.p) && !/sub|repl/i.test(x.p)).slice(0, 2)) {
    if (!nid) break;
    const q = {}; for (const prm of o.params) { if (/note_id|^id$/.test(prm.name)) q[prm.name] = nid; else if (/xsec/.test(prm.name) && xsec) q[prm.name] = xsec; }
    await call(`xhs_comments ${o.p}`, o.method, o.p, q);
  }
  if (aid) await call('dy_comments', 'GET', '/api/v1/douyin/web/fetch_video_comments', { aweme_id: aid, cursor: 0, count: 20 });
  for (const o of ops.filter((x) => /low_fan/.test(x.p))) await call(`dy_lowfan ${o.p}`, o.method, o.p, null, { page: 1, page_size: 10, date_window: 24, tags: [] });
  // 인스타 댓글 (v2 code_or_url, v3 code)
  const ig = db.one("SELECT shortcode FROM threads_posts WHERE platform = 'instagram' AND item_type = 'product' AND shortcode IS NOT NULL ORDER BY like_count DESC LIMIT 1");
  if (ig) {
    await call('ig_comments_v2', 'GET', '/api/v1/instagram/v2/fetch_post_comments', { code_or_url: ig.shortcode });
    await call('ig_comments_v3', 'GET', '/api/v1/instagram/v3/get_post_comments', { code: ig.shortcode });
  }
  log(`probedisc2 ${runId} 끝`);
}

/** 쿠팡 파트너스 링크 400 원인 확인: 저장된 오류 내용 + 여러 방식으로 링크 만들기 시도 (링크 생성은 무료, 게시 없음) */
/** probecost — 최근 상품(스레드)별 실제 비용 내역: 글·분석 / 이미지 / 영상 */
async function runProbeCost(runId) {
  log(`probecost ${runId} 시작`);
  const ps = db.all('SELECT DISTINCT product_id AS id FROM budget_ledger WHERE product_id IS NOT NULL ORDER BY product_id DESC LIMIT 8');
  for (const { id } of ps) {
    const p = db.one('SELECT title, stage FROM products WHERE id = ?', id) || {};
    const rows = db.all(`SELECT provider, model_id, note, job_id, SUM(CASE WHEN transaction_type='settle' THEN actual_krw ELSE 0 END) AS spent,
        SUM(CASE WHEN transaction_type='reserve' AND reconciliation_status IN ('open','pending') THEN reserved_krw ELSE 0 END) AS held, COUNT(*) AS n
      FROM budget_ledger WHERE product_id = ? GROUP BY provider, model_id, note, job_id ORDER BY MIN(id)`, id);
    const tot = rows.reduce((a, r) => a + r.spent + r.held, 0);
    const posted = db.one("SELECT COUNT(*) AS n FROM publication_jobs WHERE product_id = ? AND publication_status = 'published'", id)?.n;
    log(`probecost #${id} ${short(p.title, 40)} stage=${p.stage} posted=${posted} total=${tot}원`);
    for (const r of rows) if (r.spent + r.held) log(`probecost   #${id} ${r.provider} ${String(r.model_id || '').replace('fal-ai/', '')} job=${r.job_id || '-'} ${r.spent + r.held}원 ${short(String(r.note || '').replace(/ · 상품 #\d+/, ''), 50)}`);
  }
  log(`probecost ${runId} 끝`);
}

/** probejob:<검색어> — 최근 영상(시연 클립) 작업이 어떤 모델·지시문으로 만들어졌고 왜 불합격했는지 */
/**
 * probewm — 워터마크 점검(비용 없음): 운영 이미지의 한글 글꼴로 테스트 영상에 문구를 넣고 규격 확인 (계정 설정은 건드리지 않음)
 * probewm:#<상품 번호> — 추가로 그 상품의 최근 시연 영상 기준 이미지로 동작 계획을 새로 만들어(Gemini 1회, 약 2원) 화면 숫자 감지·고정 지시문 확인 (영상은 만들지 않음)
 */
async function runProbeWm(runId) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const ffmpeg = require('./services/ffmpeg');
  const wm = require('./services/watermark');
  log(`probewm ${runId} 시작 font=${wm.fontFile()}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probewm-'));
  try {
    const src = path.join(dir, 'src.mp4');
    await ffmpeg.ff(['-f', 'lavfi', '-i', 'testsrc2=size=720x960:rate=24:duration=4', ...ffmpeg.ENC, src]);
    for (const [position, size] of [['auto', 'small'], ['top_right', 'medium'], ['bottom_center', 'large']]) {
      const out = path.join(dir, `wm-${position}.mp4`);
      const t = Date.now();
      try {
        const r = await wm.apply(src, out, { enabled: true, text: '@워터마크 점검 Test', position, size }, { width: 720, height: 960 });
        const info = await ffmpeg.probe(out);
        const frame = await ffmpeg.ff(['-ss', '1', '-i', out, '-frames:v', '1', '-vf', 'scale=180:-2', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { binary: true });
        log(`probewm ${position}/${size} → ${JSON.stringify(r)} ${Date.now() - t}ms spec=${JSON.stringify(ffmpeg.validateOutputSpec(info, { minSeconds: 2.9 }))} frame_bytes=${frame.length}`);
      } catch (e) { log(`probewm ${position} 실패 ${e.code || ''} ${short(e.message, 200)} ${short(e.detail, 300)}`); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const m = /^probewm:#(\d+)$/.exec(runId);
  if (m) {
    const pid = Number(m[1]);
    const job = db.all('SELECT id, owner_id, plan FROM generation_jobs WHERE product_id = ? ORDER BY id DESC LIMIT 10', pid).find((j) => db.J(j.plan, {}).clip_mode);
    const ref = job ? db.J(job.plan, {}).reference_asset_id : null;
    const asset = ref ? db.one('SELECT * FROM media_assets WHERE id = ?', ref) : null;
    log(`probewm 상품 #${pid} 최근 시연 작업 #${job?.id || '-'} 기준 이미지 #${asset?.id || '-'}`);
    if (asset) {
      const cp = await require('./services/clipplan').ensure(job.owner_id, asset).catch((e) => { log(`probewm 계획 실패 ${e.code || ''} ${short(e.message, 200)}`); return null; });
      log(`probewm 계획 v${cp?.version} has_display=${cp?.has_display} display="${short(cp?.display_text_en, 300)}"`);
      log(`probewm 계획 action="${short(cp?.action_en, 400)}" result="${short(cp?.result_en, 300)}" end="${short(cp?.end_en, 300)}" before="${short(cp?.before_en, 300)}"`);
      const v = await require('./services/production').videoFromImage(job.owner_id, asset.id, { preview: true }).catch((e) => ({ error: e.message }));
      log(`probewm 미리보기 mode=${v.mode} 추천=${v.suggested_mode} display=${short(v.display, 200)} 예상=${v.estimated_krw}원 막힘=${short(JSON.stringify(v.blockers || v.error), 300)}`);
      const an = require('./services/analysis');
      if (cp) log(`probewm 영상 지시문 ${short(an.buildClipPrompt({ action: cp.action_en, result: cp.result_en, end: cp.end_en, look: cp.product_look_en, display: cp.display_text_en, seconds: 5 }, true).prompt, 2000)}`);
    }
  }
  log(`probewm ${runId} 끝`);
}

async function runProbeJob(runId) {
  const kw = runId.split(':')[1] || '커튼';
  log(`probejob ${runId} 시작`);
  const chunks = (tag, text, n = 1500) => { const t = String(text || '').replace(/\n/g, '⏎'); for (let i = 0; i < t.length; i += n) log(`probejob ${tag}[${i / n}] ${t.slice(i, i + n)}`); };
  // probejob:clip — 가장 최근 시연 영상 작업의 상품 / probejob:#<번호> — 상품 번호로
  const clipPid = kw === 'clip' ? db.one(`SELECT product_id FROM generation_jobs WHERE (CASE WHEN json_valid(plan) THEN json_extract(plan, '$.clip_mode') END) IS NOT NULL ORDER BY id DESC LIMIT 1`)?.product_id : null;
  const idKw = /^#\d+$/.test(kw) ? Number(kw.slice(1)) : clipPid;
  const ps = idKw ? db.all('SELECT id, title, attributes FROM products WHERE id = ?', idKw) : db.all(`SELECT p.id, p.title, p.attributes FROM products p LEFT JOIN coupang_candidates c ON c.id = p.matched_candidate_id
    WHERE p.archived = 0 AND (p.title LIKE ? OR c.name LIKE ?) ORDER BY p.id DESC LIMIT 2`, `%${kw}%`, `%${kw}%`);
  if (!ps.length) for (const r of db.all('SELECT id, title FROM products ORDER BY id DESC LIMIT 6')) log(`probejob recent #${r.id} ${short(r.title, 80)}`);
  for (const p of ps) {
    log(`probejob product #${p.id} ${short(p.title, 80)}`);
    const ss = db.J(p.attributes, {}).source_scene;
    if (ss) chunks(`ss#${p.id}`, JSON.stringify({ v: ss.version, status: ss.status, transform: ss.transform, before: ss.before_state, result_look: ss.result_look, must_show: ss.must_show, hook: ss.hook, steps: ss.steps, motion: ss.motion, frames: (ss.frames || []).length }));
    const an = db.one('SELECT analysis_json FROM product_analysis WHERE product_id = ? ORDER BY id DESC LIMIT 1', p.id);
    if (an) { const a = db.J(an.analysis_json, {}); chunks(`an#${p.id}`, JSON.stringify({ name: a.product_name, identity: a.product_identity, category: a.category, color: a.product_color, material: a.product_material, components: a.components, verified: a.verified_features, unverified: a.unverified_features, env: a.usage_environment, allowed: a.allowed_ai_actions, prohibited: a.prohibited_ai_actions, risk: a.generation_risk_level })); }
    const attrs = db.J(p.attributes, {});
    if (attrs.creative) chunks(`cr#${p.id}`, JSON.stringify({ angle: attrs.creative.angle_id, label: attrs.creative.label, scene: attrs.creative.scene, physical: attrs.creative.physical, operation: attrs.creative.operation, person: attrs.creative.person }));
    const ps = require('./services/budget').productSpent(p.id);
    log(`probejob spend#${p.id} ${JSON.stringify(ps)} owner=${db.one('SELECT owner_id FROM products WHERE id = ?', p.id)?.owner_id}`);
    for (const r of db.all("SELECT id, kind, source_type, rights_status, include_in_post, sort_order, validation_status, generation_model, is_cover, width, height FROM media_assets WHERE product_id = ? AND deleted_at IS NULL ORDER BY id", p.id)) log(`probejob  asset#${r.id} ${r.kind} ${r.source_type} ${r.rights_status} post=${r.include_in_post} sort=${r.sort_order} qa=${r.validation_status} cover=${r.is_cover} ${r.width}x${r.height} ${r.generation_model || ''}`);
    for (const j of db.all("SELECT id, job_status, plan, estimated_cost, actual_cost, error_code, error_message, created_at FROM generation_jobs WHERE product_id = ? ORDER BY id DESC LIMIT 4", p.id)) {
      const plan = db.J(j.plan, {});
      if (plan.clip_mode) {
        const oc = db.J(db.one('SELECT outcomes FROM generation_jobs WHERE id = ?', j.id)?.outcomes, {});
        chunks(`  j#${j.id}.clip`, JSON.stringify({ ref: plan.reference_asset_id, overlay: oc.overlay, finals: oc.finals, plan: db.J(p.attributes, {}).clip_plans?.[String(plan.reference_asset_id)] }));
      }
      log(`probejob job #${j.id} ${j.created_at} ${j.job_status} scope=${plan.budget_scope || ''} clip=${plan.clip_mode || ''} est=${j.estimated_cost} act=${j.actual_cost} err=${j.error_code || ''} ${short(j.error_message, 200)} opts=${short(JSON.stringify(plan.options || {}), 300)} imgs=${short(JSON.stringify((plan.ai_images || []).map((x) => [x.role, x.model_id, x.purpose])), 400)}`);
      for (const sc of db.all('SELECT id, scene_order, scene_type, model_id, generation_prompt, scene_status, generated_asset_id, actual_cost, error_code, error_message, extra, duration FROM generation_scenes WHERE job_id = ? ORDER BY scene_order', j.id)) {
        const ex = db.J(sc.extra, {});
        log(`probejob  scene #${sc.id} ${sc.scene_type} role=${ex.role || ''} ${sc.model_id} ${sc.scene_status} dur=${sc.duration} asset=${sc.generated_asset_id || ''} cost=${sc.actual_cost} err=${sc.error_code || ''} ${short(sc.error_message, 200)} from=${ex.from_asset_id || ''} first_last=${ex.first_last ? 1 : 0} input=${short(JSON.stringify(ex.input || {}), 300)}`);
        if (ex.motion_ko || ex.start_en || ex.motion) chunks(`  s#${sc.id}.edit`, JSON.stringify({ start_en: ex.start_en, motion: ex.motion, motion_ko: ex.motion_ko }));
        chunks(`  s#${sc.id}.prompt`, sc.generation_prompt);
        if (ex.fix_notes) chunks(`  s#${sc.id}.fix`, ex.fix_notes);
        for (const aid of [ex.failed_asset_id, sc.generated_asset_id].filter(Boolean)) {
          for (const q of db.all(`SELECT review_status, total_score, critical_failure, failure_reasons, uncertain_items, technical, identity_score || '/' || realism_score || '/' || consistency_score || '/' || interaction_score || '/' || camera_score || '/' || clarity_score AS scores FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 2`, aid)) {
            chunks(`  s#${sc.id}.review(a${aid})`, `${q.review_status} total=${q.total_score} crit=${q.critical_failure} scores=${q.scores || ''} reasons=${q.failure_reasons} uncertain=${q.uncertain_items} tech=${short(q.technical, 400)}`);
          }
          log(`probejob   s#${sc.id} asset a${aid} url=${mediaUrl(aid)}`);
        }
        log(`probejob   s#${sc.id} extra=${short(JSON.stringify({ role: ex.role, qa_retry: ex.qa_retry, safe_retry: ex.safe_retry, variety: ex.variety, refs: ex.ref_ids || ex.refs, person: ex.person }), 500)}`);
      }
    }
  }
  log(`probejob ${runId} 끝`);
}

/**
 * probeclip:<이미지 번호>:<회차> — 같은 AI 이미지로 쇼츠형 영상 3가지를 차례로 만들어 비교 (사용자 승인 범위: 합계 1,000원 이하)
 * A 이 장면 움직이기·시드댄스 3초 / B 이 장면 움직이기·Veo 4초 / C 쇼츠 새 첫 장면·시드댄스 4초
 * 운영자 설정은 바꾸지 않는다. 막히면 이유만 남기고 멈춘다. 게시하지 않는다.
 */
async function runProbeClip(runId) {
  const done = db.one("SELECT value FROM settings WHERE key = 'demo_run'");
  if (done && db.J(done.value, {}).id === runId) { log('이미 실행한 데모 ID', runId); return; }
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('demo_run', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ id: runId, at: db.now() }), db.now());
  const production = require('./services/production');
  const budget = require('./services/budget');
  const assetId = Number(runId.split(':')[1]) || 62;
  const LIMIT = 1000;
  log(`probeclip ${runId} 시작 asset=${assetId}`);
  const a = db.one('SELECT id, owner_id, product_id, kind, validation_status, deleted_at FROM media_assets WHERE id = ?', assetId);
  if (!a) { log('probeclip 이미지 없음'); return; }
  const owner = a.owner_id;
  const m = settings.getSection('models');
  const prod = settings.getSection('production');
  const SEED = 'fal-ai/bytedance/seedance/v1/lite/image-to-video';
  const VEO = 'fal-ai/veo3.1/lite/image-to-video';
  const KON = 'fal-ai/flux-pro/kontext';
  const st = (id, c) => `${id.replace('fal-ai/', '')} on=${c?.enabled ? 1 : 0} verified=${c?.pricing_verified ? 1 : 0}${c?.retired ? ' retired' : ''}`;
  log(`probeclip 설정 feature_ai_clip=${prod.feature_ai_clip} clip_cap=${budget.clipCap()} thread=${JSON.stringify(budget.productSpent(a.product_id))} | ${st(SEED, m.video[SEED])} | ${st(VEO, m.video[VEO])} | ${st(KON, m.image[KON])} | effect=${prod.effect_image_model} default_img=${m.default_image_model}`);
  log(`probeclip 이미지 #${a.id} 상품 #${a.product_id} kind=${a.kind} qa=${a.validation_status} url=${mediaUrl(a.id)}`);
  const plans = [
    { key: 'A', name: '이 장면 움직이기 · 시드댄스 3초', mode: 'motion', model_id: SEED, seconds: 3 },
    { key: 'B', name: '이 장면 움직이기 · Veo 4초', mode: 'motion', model_id: VEO, seconds: 4 },
    { key: 'C', name: '쇼츠 새 첫 장면 · 시드댄스 4초', mode: 'shorts', model_id: SEED, seconds: 4 },
  ];
  const only = (runId.split(':')[3] || '').toUpperCase(); // probeclip:62:3:C → C 만
  if (only) for (const p of plans) if (!only.includes(p.key)) p.blocked = [{ code: 'SKIP', message: '이번 회차에서 제외' }];
  let total = 0;
  for (const p of plans) {
    if (p.blocked) continue;
    try {
      const v = await production.videoFromImage(owner, assetId, { preview: true, mode: p.mode, model_id: p.model_id, seconds: p.seconds });
      p.est = v.estimated_krw || 0;
      total += p.est;
      log(`probeclip 미리보기 ${p.key} ${p.name} → mode=${v.mode} model=${String(v.model_id).replace('fal-ai/', '')} ${v.seconds}초 예상=${v.estimated_krw}원 scope=${v.scope} room=${v.room_krw} planned=${v.planned} plan_sec=${v.plan_seconds} invisible=${v.invisible_benefit}`);
      log(`probeclip   ${p.key} 첫장면="${short(v.start_ko, 200)}" 동작="${short(v.motion_ko, 200)}" 결과="${short(v.result_ko, 200)}" 지난불합격=${short(JSON.stringify(v.last_failure), 300)}`);
      if (v.blockers.length) { p.blocked = v.blockers; log(`probeclip   ${p.key} 막힘 ${short(JSON.stringify(v.blockers), 600)}`); }
    } catch (e) { p.blocked = [{ code: e.code, message: e.message }]; log(`probeclip 미리보기 ${p.key} 오류 ${e.code} ${short(e.message, 200)}`); }
  }
  const cp = require('./services/clipplan').get(a.product_id, assetId);
  if (cp) log(`probeclip 동작계획 ${short(JSON.stringify(cp), 2500)}`);
  log(`probeclip 예상 합계 ${total}원 (승인 한도 ${LIMIT}원)`);
  // 막힌 항목(예: 운영자 영상 상한 초과)은 건너뛰고 나머지만 (운영자 설정은 바꾸지 않음)
  for (const p of plans) if (p.blocked) log(`probeclip ${p.key} 건너뜀: ${short(p.blocked.map((x) => x.message).join(' / '), 300)}`);
  total = plans.filter((p) => !p.blocked).reduce((n, p) => n + (p.est || 0), 0);
  log(`probeclip 만들 항목 ${plans.filter((p) => !p.blocked).map((p) => p.key).join(',') || '없음'} 예상 ${total}원`);
  if (total > LIMIT) { log('probeclip 예상 합계가 승인 한도를 넘어 만들지 않음'); log(`probeclip ${runId} 끝`); return; }
  let spent = 0;
  for (const p of plans) {
    if (p.blocked) continue;
    if (spent + p.est > LIMIT) { log(`probeclip ${p.key} 건너뜀 (누적 ${spent}원 + ${p.est}원 > ${LIMIT}원)`); continue; }
    let job;
    try { job = (await production.videoFromImage(owner, assetId, { mode: p.mode, model_id: p.model_id, seconds: p.seconds })).job; } catch (e) { log(`probeclip ${p.key} 만들기 실패 ${e.code} ${short(e.message, 200)}`); continue; }
    log(`probeclip ${p.key} 작업 #${job.id} 시작`);
    const until = Date.now() + 12 * 60000;
    while (Date.now() < until && !production.getJob(job.id, owner).terminal) await new Promise((ok) => setTimeout(ok, 5000));
    const j = production.getJob(job.id, owner);
    const cost = j.totals?.committed ?? 0;
    spent += cost;
    const f = j.outcomes.finals?.clip || {};
    log(`probeclip ${p.key} 결과 #${j.id} ${j.job_status} 비용=${cost}원 누적=${spent}원 검수=${f.review || ''} 점수=${f.score ?? ''} 길이=${f.duration ?? ''} 잘림=${short(JSON.stringify(f.trimmed || null), 200)} 프레임검사=${short(JSON.stringify(j.outcomes.overlay || null), 300)} 오류=${short(f.error || '', 200)}`);
    for (const sc of j.scenes) {
      const pr = db.one('SELECT generation_prompt FROM generation_scenes WHERE id = ?', sc.id)?.generation_prompt;
      log(`probeclip   ${p.key} 장면 ${sc.scene_type} ${String(sc.model_id).replace('fal-ai/', '')} ${sc.scene_status} 비용=${sc.actual_cost ?? ''} 오류=${sc.error_code || ''} ${short(sc.error_message, 160)} ${sc.generated_asset_id ? `url=${mediaUrl(sc.generated_asset_id)}` : ''}`);
      if (pr) log(`probeclip   ${p.key} 지시문 ${short(pr, 2500)}`);
    }
    if (f.asset_id) {
      const rv = db.one('SELECT review_status, total_score, failure_reasons, uncertain_items FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', f.asset_id);
      log(`probeclip   ${p.key} 완성 영상 url=${mediaUrl(f.asset_id)} 검수=${rv?.review_status} ${rv?.total_score} 사유=${short(rv?.failure_reasons, 500)} 불확실=${short(rv?.uncertain_items, 300)}`);
    }
  }
  log(`probeclip 실제 합계 ${spent}원`);
  log(`probeclip ${runId} 끝`);
}

/** probeset:imgcount:<1~4> — 운영자(사용자)가 요청한 기본 AI 이미지 수 변경 (요청한 값만 저장) */
async function runProbeSet(runId) {
  const m = /^probeset:imgcount:([1-4])$/.exec(runId);
  if (!m) { log(`probeset 알 수 없는 요청 ${runId}`); return; }
  const before = settings.getSection('production').default_image_count;
  settings.saveSection('production', { default_image_count: Number(m[1]) });
  log(`probeset 기본 AI 이미지 수 ${before} → ${settings.getSection('production').default_image_count}`);
}

/** probeprompt:<상품 번호> — 새 코드로 이미지 지시문만 만들어 보기 (생성·비용 없음): 첫 장 + 불합격 재생성(안전) 지시문 */
/** probestats — 최근 14일 AI 이미지·영상 합격률, 실패 이유, 발행까지 간 비율 (조회만, 비용 없음) */
async function runProbeStats(runId) {
  const since = new Date(Date.now() - 14 * 86400000).toISOString();
  const J = (v, d) => { try { return JSON.parse(v) ?? d; } catch { return d; } };
  log(`probestats ${runId} 시작 since=${since}`);
  for (const kind of ['ai_image', 'ai_video', 'final_video']) {
    const rows = db.all(`SELECT m.id, m.product_id, m.generation_model, m.validation_status, m.job_id, m.created_at, q.review_status, q.failure_reasons, q.technical, q.total_score
      FROM media_assets m LEFT JOIN quality_reviews q ON q.id = (SELECT MAX(id) FROM quality_reviews WHERE asset_id = m.id)
      WHERE m.kind = ? AND m.created_at >= ?`, kind, since);
    const byStatus = {}; const byModel = {}; const reasons = {};
    for (const r of rows) {
      const st = r.review_status || r.validation_status; byStatus[st] = (byStatus[st] || 0) + 1;
      const m = String(r.generation_model || '-').replace(/^fal-ai\//, '').slice(0, 40); byModel[m] = byModel[m] || { n: 0, pass: 0 }; byModel[m].n++; if (st === 'PASS') byModel[m].pass++;
      if (st !== 'PASS') for (const x of J(r.failure_reasons, [])) { const k = String(x).replace(/\s+/g, ' ').slice(0, 70); reasons[k] = (reasons[k] || 0) + 1; }
      const ov = J(r.technical, {}).overlay; if (ov?.issue) { const k = `[프레임검사] ${String(ov.issue).slice(0, 60)}`; reasons[k] = (reasons[k] || 0) + 1; }
    }
    log(`probestats ${kind} n=${rows.length} status=${JSON.stringify(byStatus)} models=${JSON.stringify(byModel)}`);
    const top = Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 25);
    for (let i = 0; i < top.length; i += 5) log(`probestats ${kind} 이유 ${JSON.stringify(top.slice(i, i + 5))}`);
  }
  const jobs = db.all('SELECT id, product_id, job_status, error_code, error_message, plan, outcomes, created_at, actual_cost FROM generation_jobs WHERE created_at >= ? ORDER BY id', since);
  const js = {}; const clip = {}; const errs = {};
  for (const j of jobs) {
    const pl = J(j.plan, {}); const t = pl.clip_mode ? 'clip' : pl.regen ? 'regen' : (pl.ai_images || []).some((x) => x.role === 'before') ? 'demo' : 'images';
    js[`${t}:${j.job_status}`] = (js[`${t}:${j.job_status}`] || 0) + 1;
    if (j.error_code) { const k = `${t}:${j.error_code}:${String(j.error_message || '').slice(0, 60)}`; errs[k] = (errs[k] || 0) + 1; }
    if (pl.clip_mode) clip[j.id] = { p: j.product_id, st: j.job_status, cost: j.actual_cost, o: Object.keys(J(j.outcomes, {})).slice(0, 8) };
  }
  log(`probestats jobs ${JSON.stringify(js)}`);
  log(`probestats job errors ${short(JSON.stringify(Object.entries(errs).sort((a, b) => b[1] - a[1]).slice(0, 12)), 1400)}`);
  log(`probestats clip jobs ${short(JSON.stringify(clip), 1400)}`);
  const sc = db.all(`SELECT s.scene_type, s.scene_status, s.validation_status, s.error_code, s.model_id, s.extra FROM generation_scenes s JOIN generation_jobs j ON j.id = s.job_id WHERE j.created_at >= ?`, since);
  const scs = {}; const tries = {};
  for (const x of sc) { const k = `${x.scene_type}:${x.scene_status}:${x.validation_status}${x.error_code ? `:${x.error_code}` : ''}`; scs[k] = (scs[k] || 0) + 1; const e = J(x.extra, {}); if (x.scene_type === 'ai_image') { const t = `qa_tries=${e.qa_tries || 0}`; tries[t] = (tries[t] || 0) + 1; } }
  log(`probestats scenes ${short(JSON.stringify(scs), 1400)} ${JSON.stringify(tries)}`);
  const prods = db.all('SELECT id, title, stage, archived, created_at FROM products WHERE created_at >= ? ORDER BY id', since);
  const pubs = db.all('SELECT product_id, publication_status, media_asset_ids, created_at FROM publication_jobs WHERE created_at >= ?', since);
  log(`probestats products n=${prods.length} stages=${JSON.stringify(prods.reduce((a, p) => { const k = `${p.stage}${p.archived ? '(보관)' : ''}`; a[k] = (a[k] || 0) + 1; return a; }, {}))} pubs=${JSON.stringify(pubs.reduce((a, p) => { a[p.publication_status] = (a[p.publication_status] || 0) + 1; return a; }, {}))}`);
  for (const p of prods.slice(-15)) {
    const st = (k) => db.all(`SELECT m.validation_status AS v FROM media_assets m WHERE m.product_id = ? AND m.kind = ? AND m.deleted_at IS NULL`, p.id, k).map((x) => x.v[0]).join('');
    const pub = pubs.filter((x) => x.product_id === p.id).map((x) => x.publication_status).join(',');
    const spent = db.one("SELECT COALESCE(SUM(actual_krw), 0) AS k FROM budget_ledger WHERE job_id IN (SELECT id FROM generation_jobs WHERE product_id = ?) AND transaction_type IN ('settle','fixed')", p.id).k;
    log(`probestats 상품 #${p.id} ${short(p.title, 24)} stage=${p.stage}${p.archived ? '(보관)' : ''} 이미지=${st('ai_image')} 영상=${st('ai_video')} 최종=${st('final_video')} 발행=${pub || '-'} 비용=${spent}원`);
  }
  const spend = db.all("SELECT provider, COALESCE(SUM(actual_krw), 0) AS k, COUNT(*) AS n FROM budget_ledger WHERE created_at >= ? AND transaction_type IN ('settle','fixed') GROUP BY provider", since);
  log(`probestats spend ${JSON.stringify(spend)}`);
  const dm = /#(\d+)/.exec(runId);
  if (dm) {
    const pid = Number(dm[1]);
    const pa = J(db.one('SELECT attributes FROM products WHERE id = ?', pid)?.attributes, {});
    log(`probestats #${pid} 콘셉트 by=${pa.creative?.by || '-'} from_source=${!!pa.creative?.from_source} scene=${short(pa.creative?.scene, 500)}`);
    log(`probestats #${pid} 원문장면 hook=${short(pa.source_scene?.hook_scene, 400)} key=${short(pa.source_scene?.key_moment_ko, 200)}`);
    log(`probestats #${pid} optics=${short(JSON.stringify(pa.optics), 600)}`);
    for (const m of db.all("SELECT id, generation_model, validation_status, job_id FROM media_assets WHERE product_id = ? AND kind IN ('ai_image','ai_video','final_video') ORDER BY id", pid)) {
      const q = db.one('SELECT review_status, total_score, failure_reasons, technical FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', m.id);
      const sc = db.one('SELECT scene_order, generation_prompt, extra FROM generation_scenes WHERE generated_asset_id = ?', m.id);
      const ex = J(sc?.extra, {});
      const pr = String(sc?.generation_prompt || '');
      log(`probestats #${pid} 자산 #${m.id} ${m.generation_model} ${q?.review_status || m.validation_status} ${q?.total_score ?? ''} role=${ex.role || ''} tries=${ex.qa_tries || 0} physics=${short(JSON.stringify(J(q?.technical, {}).physics || null), 300)} 이유=${short(q?.failure_reasons, 500)}`);
      if (pr) log(`probestats #${pid} 자산 #${m.id} 지시문 OUTPUT=${pr.includes('OUTPUT PHYSICS')} scene=${short((pr.match(/SCENE[^\n]*/g) || []).join(' | '), 600)}`);
    }
  }
  log(`probestats ${runId} 끝`);
}

/**
 * probeoptics:#<pid> — 빛·투사 방향 분석(상품마다 한 번, 이후 제작에서 그대로 씀) + 지시문 확인
 * + 가장 최근 AI 이미지를 새 물리 검사로 다시 보기(저장 안 함, 이미지 상태 그대로). Gemini 2회.
 */
async function runProbeOptics(runId) {
  let pid = Number((/#(\d+)/.exec(runId) || [])[1]);
  // 보관(삭제)된 상품이면 같은 종류의 최근 상품으로
  const cands = db.all("SELECT id, owner_id, title, archived, created_at FROM products WHERE title LIKE '%시계%' OR title LIKE '%투사%' OR title LIKE '%프로젝션%' OR title LIKE '%clock%' ORDER BY id DESC LIMIT 6");
  log(`probeoptics 후보 ${short(JSON.stringify(cands.map((c) => ({ id: c.id, t: short(c.title, 30), arch: c.archived, at: c.created_at, imgs: db.all("SELECT id FROM media_assets WHERE product_id = ? AND kind = 'ai_image' AND deleted_at IS NULL ORDER BY id DESC LIMIT 4", c.id).map((x) => x.id) }))), 1500)}`);
  if (!db.one('SELECT id FROM products WHERE id = ? AND archived = 0', pid)) pid = cands.find((c) => !c.archived)?.id || pid;
  const p = db.one('SELECT owner_id, title FROM products WHERE id = ? AND archived = 0', pid);
  if (!p) { log(`probeoptics #${pid} 없음`); return; }
  log(`probeoptics ${runId} 시작 ${short(p.title, 80)}`);
  const cr = require('./services/creative');
  const an = require('./services/analysis');
  let o = null;
  try { o = await cr.ensureOptics(p.owner_id, pid); log(`probeoptics 분석 ${short(JSON.stringify(o), 1500)}`); } catch (e) { log(`probeoptics 분석 실패 ${e.code || ''} ${short(e.message, 200)}`); }
  if (o?.emits) log(`probeoptics 지시문 ${short(an.opticsLine(o), 1500)}`);
  const imgs = db.all("SELECT * FROM media_assets WHERE product_id = ? AND kind = 'ai_image' AND deleted_at IS NULL ORDER BY id DESC LIMIT 2", pid);
  const refs = an.referenceImages(pid, p.owner_id).slice(0, 3);
  const c = db.J(db.one('SELECT attributes FROM products WHERE id = ?', pid).attributes, {}).creative || {};
  const cost = require('./settings').getSection('budget').gemini_call_krw || 0;
  for (const img of imgs) {
    const sc = db.one('SELECT generation_prompt FROM generation_scenes WHERE generated_asset_id = ?', img.id);
    const prev = db.one('SELECT review_status, failure_reasons FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', img.id);
    log(`probeoptics AI 이미지 #${img.id} ${img.created_at} 이전 검수=${prev?.review_status || '-'} 장면=${short(String(sc?.generation_prompt || '').split('SCENE CONCEPT (hook):')[1] || '', 300)}`);
    let n = 1;
    try {
      const r = await require('./services/review').reviewImage(p.owner_id, img, refs, { physical: c.physical, operation: c.operation, optics: o, dry: true });
      if (r.physics_read) n += 1;
      log(`probeoptics AI 이미지 #${img.id} 새 물리 검사(저장 안 함) ${short(JSON.stringify(r), 1400)}`);
    } catch (e) { log(`probeoptics 검수 실패 ${e.code || ''} ${short(e.message, 200)}`); }
    if (cost) require('./services/budget').recordSpent({ ownerId: p.owner_id, provider: 'gemini', modelId: 'review', krw: cost * n, note: `운영 점검: 빛·투사 물리 다시 검수 ${n}회 · 상품 #${pid} (스레드 한도와 별도)` });
  }
  log(`probeoptics ${runId} 끝`);
}

async function runProbePrompt(runId) {
  const pid = Number(runId.split(':')[1]);
  const analysisSvc = require('./services/analysis');
  const variety = require('./services/variety');
  let p = db.one('SELECT owner_id, attributes FROM products WHERE id = ?', pid);
  if (!p) { log(`probeprompt #${pid} 없음`); return; }
  // probeprompt:<pid>:design — 영어 상품 신분증까지 새 설계(Gemini 1회, 다음 제작에서도 그대로 씀)
  if (runId.split(':')[2] === 'design') {
    try {
      const d = await require('./services/creative').ensureDesign(p.owner_id, pid, { effects: false });
      log(`probeprompt design look=${short(JSON.stringify(d.look), 1400)}`);
    } catch (e) { log(`probeprompt design FAIL ${e.code} ${short(e.message, 200)}`); }
    p = db.one('SELECT owner_id, attributes FROM products WHERE id = ?', pid);
  }
  const ps = require('./services/budget').productSpent(pid);
  log(`probeprompt cap #${pid} cap=${ps.cap} committed=${ps.committed} remaining=${ps.remaining} attempts=${ps.attempts}`);
  const c = db.J(p.attributes, {}).creative || {};
  const a = analysisSvc.latest(pid)?.analysis || {};
  const tpl = require('./services/templates').get('hand_showcase');
  const chunks = (tag, text, n = 1500) => { const t = String(text || '').replace(/\n/g, '⏎'); for (let i = 0; i < t.length; i += n) log(`probeprompt ${tag}[${i / n}] ${t.slice(i, i + n)}`); };
  log(`probeprompt #${pid} placed=${analysisSvc.isPlaced(c.physical, c.operation)} concept=${short(c.scene, 300)}`);
  // 이번 실패와 같은 연출(바짝 붙은 구도·원목 탁자·늦은 오후 빛·어두운 감성)을 일부러 넣어 본다
  const v = { role: 'hook', angle: 'close_detail', surface: 'oak', light: 'golden', look: 'moody' };
  chunks('hook', analysisSvc.buildImagePrompt(a, tpl, c, 'hook', v, 0, { physical: c.physical, operation: c.operation, look: c.look }));
  const fix = analysisSvc.fixNotesEn(['판매 옵션과 다른 색상', '기준 이미지의 은색/흰색 계열 퀼팅 커튼과 달리 황금빛/갈색 빛을 띰']);
  chunks('retry', analysisSvc.buildImagePrompt(a, null, null, 'plain', null, 0, { physical: c.physical, operation: c.operation, look: c.look, fixNotes: fix, attempt: 2 }));
  log(`probeprompt variety=${JSON.stringify(variety.promptLines(v, { placed: true }))}`);
  log(`probeprompt ${runId} 끝`);
}

async function runProbeCp(runId) {
  const coupang = require('./providers/coupang');
  log(`probecp ${runId} 시작`);
  // probecp:link:<상품번호> — 고친 링크 생성(대체 경로 포함)을 실제 상품에 한 번 실행 (사용자가 '링크 다시 만들기'를 누른 것과 같음)
  const m = /^probecp:link:(\d+)$/.exec(runId);
  if (m) {
    const matching = require('./services/matching');
    const p = db.one('SELECT id, owner_id, affiliate FROM products WHERE id = ?', Number(m[1]));
    if (!p) { log(`probecp link #${m[1]} 없음`); return; }
    if (db.J(p.affiliate, {}).shorten_url) { log(`probecp link #${p.id} 이미 있음 ${short(db.J(p.affiliate, {}).shorten_url, 200)}`); return; }
    try {
      const r = await matching.createAffiliateLink(p.owner_id, p.id);
      log(`probecp link #${p.id} OK via=${r.affiliate.via} sub=${r.affiliate.sub_id} ${short(r.affiliate.shorten_url, 220)} stage=${r.stage}`);
    } catch (e) { log(`probecp link #${p.id} FAIL ${e.code} ${short(e.message, 120)} ${short(e.detail || '', 200)}`); }
    log(`probecp ${runId} 끝`);
    return;
  }
  for (const r of db.all("SELECT created_at, area, code, message, detail FROM error_logs WHERE (detail LIKE '%coupang%' OR area LIKE '%match%' OR area LIKE '%affil%') AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 day') ORDER BY id DESC LIMIT 8")) {
    log(`probecp err ${r.created_at} ${r.area} ${r.code} ${short(r.message, 120)} ${short(r.detail, 400)}`);
  }
  for (const r of db.all("SELECT substr(created_at,1,10) AS d, status_code, ok, error_code, COUNT(*) AS n FROM api_usage WHERE provider = 'coupang' AND endpoint LIKE '%deeplink%' GROUP BY d, status_code, ok, error_code ORDER BY d DESC LIMIT 15")) {
    log(`probecp usage ${r.d} HTTP ${r.status_code} ok=${r.ok} ${r.error_code || ''} x${r.n}`);
  }
  const ps = db.all(`SELECT p.id, p.owner_id, p.title, p.matched_candidate_id, p.affiliate FROM products p LEFT JOIN coupang_candidates c ON c.id = p.matched_candidate_id
    WHERE p.archived = 0 AND (p.id = 25 OR c.name LIKE '%폼폼%' OR p.title LIKE '%폼폼%') ORDER BY p.id DESC LIMIT 2`);
  for (const p of ps) {
    const c = p.matched_candidate_id ? db.one('SELECT * FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
    log(`probecp product #${p.id} ${short(p.title, 60)} cand=${c?.id} pid=${JSON.stringify(c?.coupang_product_id)} url=${short(c?.url, 200)} aff=${short(p.affiliate, 120)}`);
    if (!c) continue;
    const pu = `https://www.coupang.com/vp/products/${c.coupang_product_id}`;
    let q = {};
    try { q = Object.fromEntries(new URL(c.url).searchParams); } catch { q = {}; }
    log(`probecp cand name=${short(c.name, 80)} itemId=${q.itemId || ''} vendorItemId=${q.vendorItemId || ''} pageKey=${q.pageKey || ''}`);
    const full = q.itemId ? `${pu}?itemId=${q.itemId}${q.vendorItemId ? `&vendorItemId=${q.vendorItemId}` : ''}` : null;
    const tries = [['상품주소', [pu], null], ...(full ? [['상품주소+itemId', [full], `ta${p.id}`]] : []), ['검색결과주소', [c.url], null], ['검색결과주소+subId', [c.url], `ta${p.id}`]];
    for (const [label, urls, subId] of tries) {
      try {
        const d = await coupang.deeplink(p.owner_id, urls, subId ? { subId } : {});
        log(`probecp try ${label} OK ${short(JSON.stringify(d), 300)}`);
      } catch (e) { log(`probecp try ${label} FAIL ${e.code} ${short(e.detail || e.message, 300)}`); }
    }
  }
  // 쿠팡 검색에 지금도 그 상품이 나오는지 (판매 중지·파트너스 제외 여부)
  for (const p of ps) {
    const c = p.matched_candidate_id ? db.one('SELECT * FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
    if (!c?.name) continue;
    try {
      const items = await coupang.search(p.owner_id, c.name.slice(0, 40), 10);
      const same = items.find((x) => x.coupang_product_id === String(c.coupang_product_id));
      log(`probecp search ${items.length}건 same=${!!same} ${same ? short(same.url, 200) : short(items.map((x) => `${x.coupang_product_id}:${x.name.slice(0, 20)}`).join(' | '), 400)}`);
      if (same && same.url !== c.url) {
        try { const d = await coupang.deeplink(p.owner_id, [same.url], { subId: `ta${p.id}` }); log(`probecp try 새검색주소+subId OK ${short(JSON.stringify(d), 300)}`); } catch (e) { log(`probecp try 새검색주소+subId FAIL ${e.code} ${short(e.detail || e.message, 200)}`); }
      }
    } catch (e) { log(`probecp search FAIL ${e.code} ${short(e.detail || e.message, 200)}`); }
  }
  // 다른 상품도 지금 링크가 만들어지는지 (subId 문제인지 상품 문제인지 구분)
  const other = db.one("SELECT p.id, p.owner_id, c.coupang_product_id FROM products p JOIN coupang_candidates c ON c.id = p.matched_candidate_id WHERE p.archived = 0 AND p.id <> 25 AND c.name NOT LIKE '%폼폼%' AND p.affiliate LIKE '%shorten_url%' ORDER BY p.id DESC LIMIT 1");
  if (other) {
    try { const d = await coupang.deeplink(other.owner_id, [`https://www.coupang.com/vp/products/${other.coupang_product_id}`], { subId: `ta${other.id}` }); log(`probecp other #${other.id} OK ${short(JSON.stringify(d), 200)}`); } catch (e) { log(`probecp other #${other.id} FAIL ${e.code} ${short(e.detail || e.message, 300)}`); }
  }
  log(`probecp ${runId} 끝`);
}

/**
 * probeproj[:#pid]: 시간 투사 합성 실제 확인 — 상품의 첫 AI 이미지를 "다시 만들기"(사용자 버튼과 같은 경로) 1번.
 * 비용: 이미지 1장(검수 불합격이면 자동 재시도 최대 2장 더) + Gemini 몇 회. 결과 이미지 주소(3시간)를 로그에 남김.
 */
async function runProbeProj(runId) {
  let pid = Number((/#(\d+)/.exec(runId) || [])[1]);
  if (!db.one('SELECT id FROM products WHERE id = ? AND archived = 0', pid)) pid = db.one("SELECT id FROM products WHERE archived = 0 AND (title LIKE '%시계%' OR title LIKE '%프로젝션%') ORDER BY id DESC LIMIT 1")?.id;
  const p = pid && db.one('SELECT owner_id, title FROM products WHERE id = ?', pid);
  if (!p) { log('probeproj 상품 없음'); return; }
  const config = require('./config');
  const sec = require('./security');
  const url = (id) => `${config.publicBaseUrl}/m/${sec.signMediaToken(id, 3 * 3600)}`;
  const cr = require('./services/creative');
  log(`probeproj ${runId} 시작 #${pid} ${short(p.title, 60)} 예산=${JSON.stringify(require('./services/budget').productSpent(pid))}`);
  const o = await cr.ensureOptics(p.owner_id, pid).catch((e) => { log(`probeproj 분석 실패 ${e.code || ''} ${short(e.message, 200)}`); return null; });
  log(`probeproj 분석 ${short(JSON.stringify(o), 900)} 합성=${require('./services/projection').active(o)}`);
  const imgs = db.all("SELECT id, sort_order, validation_status FROM media_assets WHERE product_id = ? AND kind = 'ai_image' AND deleted_at IS NULL ORDER BY id DESC LIMIT 6", pid);
  log(`probeproj AI 이미지 ${JSON.stringify(imgs)}`);
  const target = [...imgs].sort((a, b) => (a.sort_order || 99) - (b.sort_order || 99) || a.id - b.id)[0];
  if (!target) { log('probeproj 다시 만들 AI 이미지 없음'); return; }
  let job;
  try { job = await require('./services/production').createRegenJob(p.owner_id, target.id, {}); } catch (e) {
    log(`probeproj 다시 만들기 불가 ${e.code || ''} ${short(e.message, 300)} ${short(e.hint || '', 200)}`);
    if (e.code === 'BUDGET_EXCEEDED') { log('probeproj 스레드 한도 → 한도와 별도인 단독 시험 1장으로'); await runProbeProj2(`probeproj2-${runId}`); }
    return;
  }
  log(`probeproj 상품 신분증 ${short(JSON.stringify(db.J(db.one('SELECT attributes FROM products WHERE id = ?', pid).attributes, {}).creative?.look || null), 900)}`);
  log(`probeproj 작업 #${job.job.id} 대상 #${target.id} 모델=${job.model} 예상=${job.estimated_krw}원 장면=${short(job.summary, 200)}`);
  const start = Date.now();
  let st = null;
  while (Date.now() - start < 15 * 60 * 1000) {
    await new Promise((r) => setTimeout(r, 10000));
    const j = db.one('SELECT job_status FROM generation_jobs WHERE id = ?', job.job.id);
    if (j.job_status !== st) { st = j.job_status; log(`probeproj 작업 #${job.job.id} ${st} ${Math.round((Date.now() - start) / 1000)}초`); }
    if (['completed', 'partial_failed', 'failed', 'budget_blocked', 'needs_review', 'settlement_pending', 'cancelled'].includes(st)) break;
  }
  for (const sc of db.all("SELECT * FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_image'", job.job.id)) {
    const x = db.J(sc.extra, {});
    log(`probeproj 장면 ${sc.scene_status}/${sc.validation_status} 모델=${sc.model_id} 시도=${x.qa_tries || 0} 합성=${short(JSON.stringify(x.projection || null), 700)} 오류=${short(sc.error_message || '', 200)}`);
    log(`probeproj 지시문 ${short(String(sc.generation_prompt || '').slice(0, 2600), 2600)}`);
    for (const id of [...(x.failed_asset_ids || []), sc.generated_asset_id].filter(Boolean)) {
      const rv = db.one('SELECT review_status, total_score, failure_reasons, critical_failure, realism_score, identity_score, technical FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', id);
      const t = db.J(rv?.technical, {});
      log(`probeproj 결과 #${id} ${rv?.review_status || '-'} ${rv?.total_score ?? '-'} 이유=${short(rv?.failure_reasons || '', 400)} 즉시탈락=${rv?.critical_failure} 실사=${rv?.realism_score} 동일=${rv?.identity_score} 투사=${short(JSON.stringify(t.projection || t.physics || null), 400)}`);
      log(`probeproj 주소 #${id} ${url(id)}`);
    }
  }
  const spent = db.one("SELECT COALESCE(SUM(actual_cost), 0) AS c FROM generation_scenes WHERE job_id = ?", job.job.id).c;
  log(`probeproj ${runId} 끝 이미지 비용 ${spent}원 · 작업 결과 ${short(JSON.stringify(db.J(db.one('SELECT outcomes FROM generation_jobs WHERE id = ?', job.job.id).outcomes, {}).result || null), 300)}`);
}

/**
 * probeproj2[:#pid]: 시간 투사 합성 실제 확인 (스레드 한도와 별도인 운영 점검, 이미지 1장 ≈ 82원 + Gemini 2회).
 * 실제 제작과 같은 방식으로 후킹 지시문을 만들어 이미지 1장 → 렌즈 찾기 → 합성 → 검수(저장).
 * 결과는 상품 이미지 목록에 남기되 게시에는 넣지 않음. 합성 전·후 비교 이미지는 5분 뒤 자동 삭제.
 */
async function runProbeProj2(runId) {
  let pid = Number((/#(\d+)/.exec(runId) || [])[1]);
  if (!db.one('SELECT id FROM products WHERE id = ? AND archived = 0', pid)) pid = db.one("SELECT id FROM products WHERE archived = 0 AND (title LIKE '%시계%' OR title LIKE '%프로젝션%') ORDER BY id DESC LIMIT 1")?.id;
  const p = pid && db.one('SELECT owner_id, title FROM products WHERE id = ?', pid);
  if (!p) { log('probeproj2 상품 없음'); return; }
  const owner = p.owner_id;
  if (/^probeproj2r/.test(runId)) { // 결과만 다시 보기 (비용 0)
    for (const a of db.all("SELECT id FROM media_assets WHERE product_id = ? AND kind = 'ai_image' AND job_id IS NULL AND deleted_at IS NULL AND generation_model != 'probe' ORDER BY id DESC LIMIT 2", pid)) {
      const q = db.one('SELECT review_status, total_score, failure_reasons, critical_failure, realism_score, identity_score, uncertain_items, technical FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', a.id);
      log(`probeproj2 결과 #${a.id} ${q?.review_status || '-'} ${q?.total_score ?? '-'} 이유=${short(q?.failure_reasons || '', 500)} 즉시탈락=${q?.critical_failure} 실사=${q?.realism_score} 동일=${q?.identity_score} 불확실=${short(q?.uncertain_items || '', 300)} 기록=${short(q?.technical || '', 500)}`);
      log(`probeproj2 주소 결과 #${a.id} ${mediaUrl(a.id)}`);
    }
    const an2 = require('./services/analysis');
    const attrs = db.J(db.one('SELECT attributes FROM products WHERE id = ?', pid).attributes, {});
    log(`probeproj2 기준 refs=${an2.referenceImages(pid, owner).map((r) => r.id).join(',')} usage=${an2.usageRefs(pid, owner).map((r) => r.id).join(',')} look=${short(JSON.stringify(attrs.design?.look || attrs.look || attrs.creative?.look || null), 900)} 설계키=${short(JSON.stringify(Object.keys(attrs)), 300)}`);
    for (const a of db.all("SELECT id, kind, source_type, rights_status, include_in_post, sort_order, validation_status, created_at FROM media_assets WHERE product_id = ? AND asset_type = 'image' AND kind != 'ai_image' AND deleted_at IS NULL ORDER BY id", pid)) {
      log(`probeproj2 원본 #${a.id} ${JSON.stringify(a)}`);
      log(`probeproj2 주소 원본 #${a.id} ${mediaUrl(a.id)}`);
    }
    log(`probeproj2 ${runId} 끝`);
    return;
  }
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const fal = require('./providers/fal');
  const assets = require('./services/assets');
  const an = require('./services/analysis');
  const cr = require('./services/creative');
  const ss = require('./services/sourcescene');
  const projection = require('./services/projection');
  const budget = require('./services/budget');
  const optics = await cr.ensureOptics(owner, pid);
  if (!projection.active(optics)) { log(`probeproj2 합성 대상 아님 ${short(JSON.stringify(optics), 300)}`); return; }
  let creative = await cr.ensure(owner, pid).catch(() => null);
  const d = await cr.ensureDesign(owner, pid, { effects: false }).catch(() => ({}));
  log(`probeproj2 상품 신분증 ${short(JSON.stringify(d.look || null), 900)}`);
  creative = { ...(creative || {}), physical: d.physical, operation: d.operation, look: d.look || null, optics };
  const source = ss.get(pid);
  const refs = an.referenceImages(pid, owner).slice(0, 3);
  const variety = require('./services/variety').pick(owner, 'hook', []);
  // 장면 설명서(같은 기능 상품 실제 사진 → 시연·배경 글): 운영과 같은 방식으로
  const sb = require('./services/scenebook');
  const sbr = await sb.collect(owner, pid, { web: true }).catch((e) => ({ error: e.message }));
  const book = sb.get(pid);
  log(`probeproj2 장면 설명서 added=${sbr?.added ?? '-'} err=${sbr?.error || ''} ${short(JSON.stringify(sb.view(book)), 3000)}`);
  const recipe = sb.resolve(book, sb.pick(book, { seq: sb.uses(pid) }));
  const prompt = an.buildImagePrompt(an.latest(pid)?.analysis, null, creative, 'hook', variety, 0, { source, single: false, prevFrameIndex: 0, physical: creative.physical, operation: creative.operation, look: creative.look, optics, recipe, person: {} });
  log(`probeproj2 ${runId} 시작 #${pid} refs=${refs.map((r) => r.id).join(',')} 지시문 ${short(prompt, 3000)}`);
  const model = 'fal-ai/flux-2-pro/edit';
  const cfg = settings.getSection('models').image[model] || {};
  const gk = settings.getSection('budget').gemini_call_krw || 0;
  let buf;
  try {
    const sub = await fal.submit(owner, model, { prompt, image_urls: refs.map((r) => mediaUrl(r.id)), num_images: 1, ...(cfg.extra_input || {}) });
    let st = {};
    for (let i = 0; i < 90 && st.status !== 'COMPLETED'; i++) { await new Promise((ok) => setTimeout(ok, 4000)); try { st = await fal.status(owner, model, sub); } catch { /* 다시 */ } }
    const res = await fal.result(owner, model, sub);
    buf = await fal.download(owner, res.images?.[0]?.url || res.image?.url);
  } catch (e) { log(`probeproj2 생성 실패 ${e.code || ''} ${short(e.detail || e.message, 300)}`); return; }
  budget.recordSpent({ ownerId: owner, provider: 'fal', modelId: model, krw: budget.imageAttemptKrw(model) - gk, note: `운영 점검: 투사 합성 시험 이미지 1장 · 상품 #${pid} (스레드 한도와 별도)` });
  let comp;
  try { comp = await projection.apply(owner, buf, 'image/jpeg', optics, { seed: 7, style: sb.projectionStyle(book) }); } catch (e) { log(`probeproj2 합성 실패 ${short(e.message, 300)}`); comp = { buffer: buf, info: { applied: false, reason: 'error' } }; }
  log(`probeproj2 합성 ${short(JSON.stringify(comp.info), 1200)}`);
  const asset = await assets.saveBuffer({ ownerId: owner, productId: pid, buffer: comp.buffer, kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', rightsNote: '운영 점검 · 투사 합성 시험', aiGenerated: true, model, allowDuplicate: true });
  db.run('UPDATE media_assets SET include_in_post = 0 WHERE id = ?', asset.id);
  const mustShow = ss.usable(source) ? (source.must_show_ko || source.key_moment_ko || '') : '';
  let rv = null;
  try { rv = await require('./services/review').reviewImage(owner, db.one('SELECT * FROM media_assets WHERE id = ?', asset.id), refs, { physical: creative.physical, operation: creative.operation, optics, projection: comp.info, usageRefs: [], sceneNote: ss.reviewNote(source), mustShow }); } catch (e) { log(`probeproj2 검수 실패 ${e.code || ''} ${short(e.message, 200)}`); }
  if (gk) budget.recordSpent({ ownerId: owner, provider: 'gemini', modelId: 'review', krw: gk * (2 + (rv?.extra_calls || 0)), note: `운영 점검: 투사 합성 시험 렌즈 찾기·검수 · 상품 #${pid}` });
  const q = db.one('SELECT review_status, total_score, failure_reasons, critical_failure, realism_score, identity_score, uncertain_items, technical FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', asset.id);
  log(`probeproj2 결과 #${asset.id} ${q?.review_status || '-'} ${q?.total_score ?? '-'} 이유=${short(q?.failure_reasons || '', 500)} 즉시탈락=${q?.critical_failure} 실사=${q?.realism_score} 동일=${q?.identity_score} 불확실=${short(q?.uncertain_items || '', 300)} 기록=${short(q?.technical || '', 500)}`);
  log(`probeproj2 주소 결과 #${asset.id} ${mediaUrl(asset.id)}`);
  // 합성 전·후 비교 (운영 점검용, 5분 뒤 삭제)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pp2-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a.jpg'), buf); fs.writeFileSync(path.join(tmp, 'b.jpg'), comp.buffer);
    await require('./services/ffmpeg').ff(['-i', path.join(tmp, 'a.jpg'), '-i', path.join(tmp, 'b.jpg'), '-filter_complex', '[0]scale=768:1024[a];[1]scale=768:1024[b];[a][b]hstack', '-q:v', '3', path.join(tmp, 'pair.jpg')]);
    const pair = await assets.saveBuffer({ ownerId: owner, productId: pid, buffer: fs.readFileSync(path.join(tmp, 'pair.jpg')), kind: 'ai_image', sourceType: 'ai_generation', rights: 'ai_from_verified', rightsNote: '운영 점검 비교(자동 삭제)', aiGenerated: true, model: 'probe', allowDuplicate: true });
    db.run('UPDATE media_assets SET include_in_post = 0, validation_status = ? WHERE id = ?', 'fail', pair.id);
    log(`probeproj2 주소 비교 #${pair.id} ${mediaUrl(pair.id)}`);
    setTimeout(() => { try { db.run('UPDATE media_assets SET deleted_at = ? WHERE id = ?', db.now(), pair.id); log(`probeproj2 비교 이미지 #${pair.id} 삭제`); } catch { /* 무시 */ } }, 5 * 60 * 1000);
  } catch (e) { log(`probeproj2 비교 실패 ${short(e.message, 200)}`); } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  log(`probeproj2 ${runId} 끝`);
}

/**
 * probeprojclean:#pid:삭제ids:불합격ids — 운영 점검으로 만든 시험 이미지 정리 (비용 0).
 * 삭제: 보관 처리(deleted_at). 불합격: 검수가 놓친 문제를 기록하고 게시에서 뺌.
 */
/**
 * probespend|#pid|from~to,from~to… — 읽기 전용: 상품 비용 기록 전체 + 점검 시간대에 상품 한도로 들어간 기록(모든 상품)
 * 아무것도 바꾸지 않는다.
 */
async function runProbeSpend(runId) {
  const [, pidS, winS = ''] = runId.split('|');
  const pid = Number(String(pidS || '').replace('#', ''));
  const budget = require('./services/budget');
  const rows = db.all("SELECT id, created_at, job_id, transaction_type AS t, provider, model_id, actual_krw, reserved_krw, reconciliation_status AS rs, note FROM budget_ledger WHERE product_id = ? ORDER BY id", pid);
  const ps = budget.productSpent(pid);
  log(`probespend #${pid} 기록 ${rows.length}건 | 사용 ${ps.spent}원 · 예약 ${ps.held}원 / 한도 ${ps.cap}원 / 남음 ${ps.remaining}원`);
  for (const r of rows) {
    if (r.t === 'settle') log(`probespend #${pid} row ${r.id} ${r.created_at.slice(0, 19)} job=${r.job_id ?? '-'} ${r.actual_krw}원 ${r.provider}/${short(r.model_id, 40)} ${short(r.note, 120)}`);
    else if (r.t === 'reserve' && ['open', 'pending'].includes(r.rs)) log(`probespend #${pid} hold ${r.id} ${r.created_at.slice(0, 19)} job=${r.job_id ?? '-'} ${r.reserved_krw}원 ${r.rs} ${short(r.note, 80)}`);
  }
  for (const w of winS.split(',').filter(Boolean)) {
    const [from, to] = w.split('~');
    for (const r of db.all("SELECT id, created_at, product_id, job_id, actual_krw, note FROM budget_ledger WHERE product_id IS NOT NULL AND product_id != ? AND transaction_type = 'settle' AND created_at >= ? AND created_at <= ? ORDER BY id", pid, from, to)) {
      log(`probespend other #${r.product_id} row ${r.id} ${r.created_at.slice(0, 19)} job=${r.job_id ?? '-'} ${r.actual_krw}원 ${short(r.note, 120)}`);
    }
  }
  log(`probespend 끝`);
}

/** probespendfix|id,id,… — 지정한 기록만 상품 한도에서 빼서 "운영 점검"으로 (작업 없는 정산 기록만) */
async function runProbeSpendFix(runId) {
  const ids = String(runId.split('|')[1] || '').split(',').map(Number).filter(Boolean);
  const budget = require('./services/budget');
  const pids = new Set();
  let moved = 0; let krw = 0;
  for (const id of ids) {
    const r = db.one("SELECT id, product_id, job_id, actual_krw, note FROM budget_ledger WHERE id = ? AND transaction_type = 'settle' AND job_id IS NULL AND product_id IS NOT NULL", id);
    if (!r) { log(`probespendfix row ${id} 건너뜀(이미 옮겼거나 대상 아님)`); continue; }
    pids.add(r.product_id);
    const n = String(r.note || '');
    db.run('UPDATE budget_ledger SET product_id = NULL, note = ? WHERE id = ?', `${n.startsWith('운영 점검') ? n : `운영 점검 · ${n}`}${n.includes('스레드 한도와 별도') ? '' : ' (스레드 한도와 별도)'}`, r.id);
    moved += 1; krw += r.actual_krw;
    log(`probespendfix row ${r.id} #${r.product_id} ${r.actual_krw}원 옮김 ${short(n, 100)}`);
  }
  for (const pid of pids) { const ps = budget.productSpent(pid); log(`probespendfix #${pid} 이제 사용 ${ps.spent}원 · 예약 ${ps.held}원 / 한도 ${ps.cap}원 / 남음 ${ps.remaining}원`); }
  log(`probespendfix 끝 ${moved}건 ${krw}원`);
}

/**
 * probedraw|<sha256> — 사용자가 보낸 영상(같은 파일)을 찾아 원래 지시문을 보고, 새 동작 계획(흔적 규칙)과 새 원인·결과 프레임 검사를 돌려 본다.
 * 이미지·영상 생성 없음 (Gemini 2회 내외, 운영 점검 비용).
 */
async function runProbeDraw(runId) {
  const hash = String(runId.split('|')[1] || '');
  let a = hash ? db.one("SELECT * FROM media_assets WHERE file_hash = ? AND asset_type = 'video' ORDER BY id DESC LIMIT 1", hash) : null;
  if (!a) {
    log(`probedraw 같은 파일 없음 → 최근 AI 영상`);
    for (const r of db.all("SELECT id, product_id, kind, job_id, created_at, size_bytes FROM media_assets WHERE asset_type = 'video' AND ai_generated = 1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 6")) log(`probedraw 최근 #${r.id} 상품#${r.product_id} ${r.kind} job=${r.job_id} ${r.created_at} ${r.size_bytes}B`);
    a = db.one("SELECT * FROM media_assets WHERE asset_type = 'video' AND kind = 'final_video' AND ai_generated = 1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 1");
  }
  if (!a) { log('probedraw 영상 없음'); return; }
  const p = db.one('SELECT id, owner_id, title FROM products WHERE id = ?', a.product_id);
  const job = a.job_id ? db.one('SELECT id, plan, reference_asset_id, outcomes FROM generation_jobs WHERE id = ?', a.job_id) : null;
  const sc = job ? db.one("SELECT model_id, generation_prompt, extra FROM generation_scenes WHERE job_id = ? AND scene_type = 'ai_video'", job.id) : null;
  log(`probedraw 영상 #${a.id} ${a.kind} 상품#${p?.id} ${short(p?.title, 60)} job=${job?.id} 모드=${db.J(job?.plan, {}).clip_mode || '-'} 모델=${sc?.model_id || '-'} 길이=${a.duration}`);
  log(`probedraw 원래 지시문 ${short(sc?.generation_prompt, 1600)}`);
  log(`probedraw 원래 프레임 검사 ${short(JSON.stringify(db.J(job?.outcomes, {}).overlay || null), 400)}`);
  const rv = db.one('SELECT review_status, total_score, failure_reasons FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', a.id);
  log(`probedraw 원래 검수 ${rv?.review_status || '-'} ${rv?.total_score ?? ''} ${short(rv?.failure_reasons, 300)}`);
  const ref = job?.reference_asset_id ? db.one('SELECT * FROM media_assets WHERE id = ?', job.reference_asset_id) : null;
  let plan = null;
  if (ref) {
    try { plan = await require('./services/clipplan').ensure(p.owner_id, ref); } catch (e) { log(`probedraw 계획 실패 ${e.message}`); }
    for (const e of db.all("SELECT created_at, area, code, substr(message,1,200) AS m, substr(detail,1,300) AS d FROM error_logs WHERE area IN ('clip_plan','scenebook') ORDER BY id DESC LIMIT 3")) log(`probedraw 오류기록 ${e.created_at} ${e.area} ${e.code} ${e.m} ${e.d || ''}`);
    log(`probedraw 새 계획 v${plan?.version} marks=${JSON.stringify(plan?.marks || null)} action=${short(plan?.action_en, 300)} | result=${short(plan?.result_en, 200)} | end=${short(plan?.end_en, 160)}`);
    if (plan) {
      const an = require('./services/analysis');
      log(`probedraw 새 지시문 ${short(an.buildClipPrompt({ action: plan.action_en, result: plan.result_en, end: plan.end_en, look: plan.product_look_en, marks: plan.marks, display: plan.display_text_en, seconds: 5 }, false).prompt, 2000)}`);
    }
  }
  try {
    const an0 = require('./services/analysis').latest(a.product_id)?.analysis || {};
    const marks = plan?.marks || require('./services/clipplan').guessMarks([plan?.action_en, sc?.generation_prompt, an0.product_name, ...(an0.verified_features || [])]);
    log(`probedraw 검사 흔적 기준 ${JSON.stringify(marks)}`);
    const ov = await require('./services/review').overlayCheck(p.owner_id, require('./services/assets').absPath(a.storage_key), a.duration || 5, { marks });
    log(`probedraw 새 프레임 검사 ${JSON.stringify(ov)}`);
  } catch (e) { log(`probedraw 프레임 검사 실패 ${e.message}`); }
  log('probedraw 끝');
}

/** probesb:#pid — 장면 설명서만 만들어 보고(이미지 생성 없음, 검색 1회 + 글 뽑기 1~2회) 다음 이미지들의 조합·지시문 줄을 로그로 */
async function runProbeSb(runId) {
  const pid = Number(String(runId.split(':')[1] || '').replace('#', ''));
  const p = db.one('SELECT id, owner_id, title, attributes FROM products WHERE id = ?', pid);
  if (!p) { log(`probesb 상품 없음 ${pid}`); return; }
  const sb = require('./services/scenebook');
  const out = await sb.collect(p.owner_id, pid, { web: true }).catch((e) => ({ error: e.message })); // 비용은 운영 점검으로 (budget.asProbe)
  const book = sb.get(pid);
  log(`probesb #${pid} added=${out?.added ?? '-'} err=${out?.error || out?.skipped || ''} pages=${book?.web_pages ?? '-'} checked=${book?.web_checked ?? '-'}`);
  for (const i of book?.items || []) log(`probesb item ${i.id} ${i.src} usable=${i.usable} same=${i.same_product} ad=${i.ad} score=${i.score} hash=${i.hash ? 'y' : 'n'} page=${short(i.page || '', 120)} | demo=${short(i.demo_en, 300)} | bg=${short(i.background_en, 300)} | light=${short(i.light_en, 160)} | cam=${short(i.camera_en, 200)} | fx=${JSON.stringify(i.effect)} | ko=${i.demo_ko} / ${i.background_ko}`);
  log(`probesb style ${JSON.stringify(sb.projectionStyle(book))}`);
  const composite = !!db.J(p.attributes, {}).optics?.composite;
  const base = sb.uses(pid);
  for (let k = 0; k < 3; k++) {
    const rc = sb.pick(book, { seq: base + k });
    log(`probesb 조합 ${k + 1} ${JSON.stringify(rc)} → ${short(sb.promptLines(sb.resolve(book, rc), { role: k === 0 ? 'hook' : 'usage', composite }).join(' '), 1200)}`);
  }
}

async function runProbeProjClean(runId) {
  const [, pidS, delS = '', failS = ''] = runId.split(':');
  const pid = Number(String(pidS).replace('#', ''));
  const ids = (x) => x.split(',').map(Number).filter(Boolean);
  for (const id of ids(delS)) {
    const a = db.one("SELECT id, rights_note, generation_model, job_id FROM media_assets WHERE id = ? AND product_id = ? AND job_id IS NULL AND deleted_at IS NULL", id, pid);
    if (!a || !/운영 점검/.test(a.rights_note || '')) { log(`probeprojclean #${id} 건너뜀(운영 점검 이미지 아님)`); continue; }
    db.run('UPDATE media_assets SET deleted_at = ?, include_in_post = 0 WHERE id = ?', db.now(), id);
    log(`probeprojclean #${id} 삭제(보관)`);
  }
  for (const id of ids(failS)) {
    const a = db.one("SELECT id, rights_note FROM media_assets WHERE id = ? AND product_id = ? AND job_id IS NULL AND deleted_at IS NULL", id, pid);
    if (!a || !/운영 점검/.test(a.rights_note || '')) { log(`probeprojclean #${id} 건너뜀`); continue; }
    db.run("UPDATE media_assets SET validation_status = 'fail', include_in_post = 0 WHERE id = ?", id);
    const q = db.one('SELECT id, failure_reasons FROM quality_reviews WHERE asset_id = ? ORDER BY id DESC LIMIT 1', id);
    if (q) db.run("UPDATE quality_reviews SET review_status = 'FAIL', critical_failure = 1, failure_reasons = ? WHERE id = ?", JSON.stringify([...db.J(q.failure_reasons, []), '[운영 확인] 판매 옵션과 다른 색상: 화면 숫자가 무지개색이 아닌 흰색 (자동 검수가 놓침)']), q.id);
    log(`probeprojclean #${id} 불합격 처리`);
  }
  log(`probeprojclean ${runId} 끝`);
}

/**
 * probelink|pid,pid — 댓글 속 파트너스 링크 점검 (읽기 전용: 데이터 변경·AI 비용 없음)
 * 1) 저장된 링크(딥링크 API 결과)와 초안·게시 댓글 속 링크가 같은지
 * 2) 단축 링크가 쿠팡 어디로 보내는지 (한 단계만 열어 보고 따라가지 않음)
 * 3) Threads 에 실제로 달린 댓글 글자에 링크가 그대로 있는지
 * 4) 쿠팡파트너스 리포트(최근 30일)에 subId(ta상품ID)별 클릭·주문이 잡히는지
 */
async function runProbeLink(runId) {
  const ids = String(runId.split('|')[1] || '').split(',').map((x) => Number(String(x).replace('#', ''))).filter(Boolean);
  const rows = ids.length ? ids.map((id) => db.one('SELECT id, owner_id, title, affiliate, draft, matched_candidate_id FROM products WHERE id = ?', id)).filter(Boolean)
    : db.all("SELECT id, owner_id, title, affiliate, draft, matched_candidate_id FROM products WHERE json_extract(affiliate, '$.shorten_url') IS NOT NULL ORDER BY id DESC LIMIT 8");
  const urlsIn = (t) => [...String(t || '').matchAll(/https?:\/\/[^\s)>\]"']+/g)].map((m) => m[0]);
  const mask = (t) => (t ? `${String(t).slice(0, 4)}…${String(t).slice(-2)}(${String(t).length}자)` : null);
  const parse = (u) => {
    try {
      const x = new URL(u);
      return { host: x.hostname, path: x.pathname.slice(0, 40), lptag: mask(x.searchParams.get('lptag')), subid: x.searchParams.get('subid') || x.searchParams.get('subId'),
        product: x.searchParams.get('pageKey') || (/\/products\/(\d+)/.exec(x.pathname) || [])[1] || null, itemId: x.searchParams.get('itemId'), keys: [...x.searchParams.keys()].join(',') };
    } catch { return null; }
  };
  const tags = new Map();
  let opened = 0;
  const threads = require('./providers/threads');
  const accounts = require('./services/accounts');
  for (const p of rows) {
    const aff = db.J(p.affiliate, {});
    const dr = db.J(p.draft, {});
    const c = p.matched_candidate_id ? db.one('SELECT coupang_product_id, name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
    const L = aff.landing_url ? new URL(aff.landing_url) : null;
    const tag = L?.searchParams.get('lptag');
    if (tag) tags.set(tag, [...(tags.get(tag) || []), p.id]);
    log(`probelink #${p.id} ${short(p.title, 40)} | 매칭 쿠팡상품=${c?.coupang_product_id || '-'} 저장상품=${aff.coupang_product_id || '-'} 같음=${!!c && String(c.coupang_product_id) === String(aff.coupang_product_id)} | via=${aff.via || '-'} sub_id=${aff.sub_id || '-'} 기대=ta${p.id}`);
    log(`probelink #${p.id} 단축=${aff.shorten_url || '-'} | landing=${JSON.stringify(parse(aff.landing_url))} | original=${JSON.stringify(parse(aff.original_url))} | 검증=${short(JSON.stringify(aff.checks || null), 200)} ${aff.verified_at || ''}`);
    const du = urlsIn(dr.comment_text);
    log(`probelink #${p.id} 초안 댓글 링크 ${du.length}개 · 전부 저장 링크와 같음=${du.length > 0 && du.every((u) => u === aff.shorten_url)} · 종류 ${JSON.stringify([...new Set(du)])}`);
    for (const j of db.all('SELECT id, owner_id, account_id, publication_status AS s, comment_text, comment_id, published_at FROM publication_jobs WHERE product_id = ? ORDER BY id DESC LIMIT 3', p.id)) {
      const ju = urlsIn(j.comment_text);
      log(`probelink #${p.id} 게시작업 ${j.id} ${j.s} ${j.published_at || ''} 댓글ID=${j.comment_id || '-'} 링크 ${ju.length}개 · 전부 저장 링크와 같음=${ju.length > 0 && ju.every((u) => u === aff.shorten_url)} · 종류 ${JSON.stringify([...new Set(ju)])}`);
      if (j.comment_id) {
        try {
          const acct = j.account_id ? accounts.resolve(j.owner_id, j.account_id) : null;
          const t = await threads.getPost(j.owner_id, j.comment_id, acct, 'id,text,permalink');
          const tu = urlsIn(t.text);
          log(`probelink #${p.id} Threads 실제 댓글 링크 ${tu.length}개 · 전부 저장 링크와 같음=${tu.length > 0 && tu.every((u) => u === aff.shorten_url)} · ${JSON.stringify([...new Set(tu)])} ${t.permalink || ''}`);
        } catch (e) { log(`probelink #${p.id} Threads 댓글 읽기 실패 ${e.code || ''} ${short(e.message, 160)}`); }
      }
    }
    if (aff.shorten_url && opened < 3) {
      opened += 1;
      try {
        const r = await fetch(aff.shorten_url, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
        const loc = r.headers.get('location');
        const to = loc ? new URL(loc, aff.shorten_url).href : null;
        log(`probelink #${p.id} 단축 링크 열기 → HTTP ${r.status} 이동=${JSON.stringify(parse(to))} · landing 과 같음=${!!to && to === aff.landing_url}`);
        if (to && to !== aff.landing_url) log(`probelink #${p.id} 이동 주소 원문(태그 가림) ${short(to.replace(/(lptag=)[^&]+/, '$1***'), 400)}`);
      } catch (e) { log(`probelink #${p.id} 단축 링크 열기 실패 ${short(e.cause?.code || e.message, 160)}`); }
    }
  }
  log(`probelink 파트너스 태그(lptag) ${tags.size}종: ${[...tags].map(([t, ps]) => `${mask(t)}→상품 ${ps.join(',')}`).join(' | ')}`);
  const owners = [...new Set(rows.map((r) => r.owner_id))];
  const coupang = require('./providers/coupang');
  const creds = require('./credentials');
  const ymd = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
  const now = Date.now();
  const start = ymd(now - 29 * 86400000); const end = ymd(now);
  for (const o of owners) {
    if (!creds.resolve(o, 'coupang', { required: false })) { log(`probelink 회원 ${o} 쿠팡 키 없음`); continue; }
    for (const kind of ['clicks', 'orders', 'commission']) {
      try {
        const all = [];
        for (let page = 0; page < 5; page++) { const rs = await coupang.report(o, kind, start, end, page); all.push(...rs); if (rs.length < 100) break; }
        log(`probelink 리포트 ${kind} ${start}~${end} ${all.length}행 · 항목=${all[0] ? Object.keys(all[0]).join(',') : '-'}`);
        const by = new Map();
        for (const x of all) {
          const k = x.subId || x.subid || '(subId 없음)';
          const a = by.get(k) || { n: 0, click: 0, order: 0, gmv: 0, commission: 0, days: new Set() };
          a.n += 1; a.click += Number(x.click ?? x.clicks ?? x.clickCount ?? 0) || 0; a.order += Number(x.orderCount ?? x.quantity ?? 0) || 0;
          a.gmv += Number(x.gmv ?? x.orderPrice ?? x.saleAmount ?? 0) || 0; a.commission += Number(x.commission ?? x.commissionAmount ?? 0) || 0;
          if (x.date) a.days.add(String(x.date));
          by.set(k, a);
        }
        for (const [k, a] of [...by].sort((x, y) => y[1].click - x[1].click || y[1].n - x[1].n).slice(0, 15)) {
          log(`probelink 리포트 ${kind} ${k}: ${a.n}행 클릭 ${a.click} 주문 ${a.order} 매출 ${a.gmv} 수수료 ${a.commission} 날짜 ${[...a.days].sort().join(',').slice(0, 120)}`);
        }
      } catch (e) { log(`probelink 리포트 ${kind} 실패 ${e.code || ''} ${short(e.detail || e.message, 200)}`); }
    }
    for (const m of db.all('SELECT sub_id, product_id, clicks, orders, gmv, commission, period, fetched_at FROM coupang_metrics WHERE owner_id = ? ORDER BY clicks DESC, id DESC LIMIT 12', o)) {
      log(`probelink 저장된 성과 ${m.sub_id} 상품#${m.product_id ?? '-'} 클릭 ${m.clicks} 주문 ${m.orders} 매출 ${m.gmv} 수수료 ${m.commission} ${m.period} 받은때 ${m.fetched_at}`);
    }
  }
  log('probelink 끝');
}

/** probecap — 예산 설정과 최근 상품별 한도·사용·남은 금액(영상 창·재생성 창 기준) 읽기만 */
async function runProbeCap() {
  const budget = require('./services/budget');
  const b = settings.getSection('budget');
  log(`probecap 설정 video_cap=${b.video_cap_krw} thread_cap(최저)=${b.thread_cap_krw} thread_base=${b.thread_base_krw ?? '-'} clip_cap=${b.clip_cap_krw} text_reserve=${b.text_reserve_krw ?? 35} 이미지1회=${budget.imageAttemptKrw ? budget.imageAttemptKrw(settings.getSection('models').default_image_model) : '-'}`);
  for (const p of db.all('SELECT id, title, draft, options, updated_at FROM products ORDER BY updated_at DESC LIMIT 6')) {
    const ps = budget.productSpent(p.id);
    const hasDraft = !!db.J(p.draft, {}).post_text;
    const room = Math.max(0, ps.cap - ps.committed - (hasDraft ? 0 : (b.text_reserve_krw ?? 35)));
    const o = db.J(p.options, {});
    log(`probecap #${p.id} ${short(p.title, 30)} 한도 ${ps.cap} 사용 ${ps.spent} 예약 ${ps.held} 남음 ${ps.remaining} 영상·재생성 여유 ${room} 초안=${hasDraft} 장수=${o.image_count ?? '-'} 모델=${o.image_model || '-'} 수정 ${p.updated_at}`);
  }
  log('probecap 끝');
}

/**
 * 점검(읽기 전용, 유료 호출 없음): 최근 반응 좋은 쇼핑 글 본문을 로그로 (후킹 첫 줄 분석용). 작성자 이름은 남기지 않는다.
 */
async function runProbeHooks(runId) {
  const done = db.one("SELECT value FROM settings WHERE key = 'demo_run'");
  if (done && db.J(done.value, {}).id === runId) { log('이미 실행한 데모 ID', runId); return; }
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('demo_run', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ id: runId, at: db.now() }), db.now());
  const owner = db.one("SELECT id FROM users WHERE role = 'admin' ORDER BY id LIMIT 1")?.id;
  const since = new Date(Date.now() - 60 * 86400000).toISOString();
  const score = '(COALESCE(like_count,0) + 2*COALESCE(reply_count,0) + 3*COALESCE(repost_count,0) + 3*COALESCE(quote_count,0))';
  const base = `FROM threads_posts WHERE owner_id = ? AND platform = 'threads' AND is_shopping = 1 AND (item_type IS NULL OR item_type = 'product')
    AND text IS NOT NULL AND length(text) > 10 AND posted_at >= ?`;
  const tot = db.one(`SELECT COUNT(*) n, MAX(posted_at) mx ${base}`, owner, since);
  log('probehooks 최근 60일 쇼핑 글', tot.n, '최신', tot.mx);
  const show = (tag, rows) => rows.forEach((r, k) => log(`probehooks ${tag}${k + 1} ♥${r.like_count ?? '?'} 💬${r.reply_count ?? '?'} ↻${r.repost_count ?? '?'} ${String(r.posted_at || '').slice(0, 10)} | ${short(r.text, 220)}`));
  show('top', db.all(`SELECT * ${base} ORDER BY ${score} DESC LIMIT 70`, owner, since));
  show('kit', db.all(`SELECT * ${base} AND (text LIKE '%수세미%' OR text LIKE '%싱크대%' OR text LIKE '%설거지%' OR text LIKE '%주방%' OR text LIKE '%물때%' OR text LIKE '%행주%') ORDER BY ${score} DESC LIMIT 30`, owner, since));
  log('probehooks 끝');
}

/**
 * 본문 작성 점검 (2026-12-11 자연스러운 글 개편): 상품 하나로 새 방식(장면 → 3개 → 다듬기 → Claude 심사)을 돌려 로그로만 보여 주고,
 * 저장돼 있던 초안·단계·학습 기록은 그대로 되돌린다. Threads 에 게시하지 않는다. DEMO_RUN=probewrite<ID>:<상품명 일부>[:<강조할 포인트>]
 * 강조할 포인트를 주면 그 말을 넣어 "안 써 본" 설정으로 한 번만 돌린다(비용 절약).
 */
async function runProbeWrite(runId) {
  const done = db.one("SELECT value FROM settings WHERE key = 'demo_run'");
  if (done && db.J(done.value, {}).id === runId) { log('이미 실행한 데모 ID', runId); return; }
  db.run(`INSERT INTO settings (key, value, updated_at) VALUES ('demo_run', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, db.S({ id: runId, at: db.now() }), db.now());
  const writer = require('./services/writer');
  const arg = runId.split(':')[1] || '본뜨,손발,손도장,발도장,핸드프린,핸드캐스팅,석고,손바닥';
  const extra = runId.split(':').slice(2).join(':').trim();
  const ready = "archived = 0 AND json_extract(affiliate, '$.shorten_url') IS NOT NULL";
  let p = /^#\d+$/.test(arg) ? db.one(`SELECT * FROM products WHERE id = ? AND ${ready}`, Number(arg.slice(1))) : null;
  for (const k of /^#/.test(arg) ? [] : arg.split(',')) {
    if (p) break;
    const q = `%${k}%`;
    p = db.one(`SELECT * FROM products WHERE ${ready} AND (title LIKE ? OR affiliate LIKE ? OR draft LIKE ? OR attributes LIKE ?) ORDER BY updated_at DESC LIMIT 1`, q, q, q, q);
    if (p) log('probewrite 찾은 키워드', k);
  }
  if (!p) {
    log('probewrite 상품 없음', arg, '— 최근 글감:');
    db.all(`SELECT id, title, affiliate, draft FROM products WHERE ${ready} ORDER BY updated_at DESC LIMIT 15`)
      .forEach((r) => log(`probewrite recent #${r.id} ${short(r.title, 60)} | ${short(db.J(r.affiliate, {}).product_name || db.J(r.affiliate, {}).name || '', 60)} | ${short(db.J(r.draft, {}).generated_text || '', 80)}`));
    return;
  }
  const old = db.J(p.draft, {});
  log('probewrite 상품', p.id, short(p.title, 80), '| 실사용', !!old.actually_used, '| 예전 작성', old.generated_by || '-', old.cost_krw ?? '-', '원');
  (old.candidates || []).forEach((c, i) => log(`probewrite old${i + 1} ${c.score ?? '-'}점 | ${short(c.text, 300)}`));
  const fbMax = db.one('SELECT MAX(id) m FROM writer_feedback')?.m || 0;
  try {
    // 이 상품에 저장된 실사용 설정으로 먼저, 비교용으로 반대 설정으로 한 번 더 (점검 비용은 상품 한도와 별도)
    for (const used of extra ? [false] : [!!old.actually_used, !old.actually_used]) {
      const tag = used ? 'used' : 'notused';
      try {
        const d = await writer.generate(p.owner_id, p.id, { actually_used: used, ...(extra ? { extra } : {}) });
        if (extra) log(`probewrite [${tag}] 강조할 포인트`, extra, '| 핵심어', writer.keyTerms(extra).join('·'), '| 보정 후 후보 중 핵심 표현이 든 수', d.candidates.filter((c) => !c.issues.some((m) => m.includes('강조할 포인트가 빠졌어요'))).length, '/', d.candidates.length);
        log(`probewrite [${tag}] 작성`, d.generated_by, '| 심사', d.quality?.judge, '| 비용', d.cost_krw, '원 | 다듬음', d.quality?.polished, '/', d.quality?.written, '| 서버 줄 맞춤', d.shape?.fixed_by || '없음');
        d.candidates.forEach((c, i) => log(`probewrite [${tag}] new${i + 1} ${c.score ?? '-'}점 ${c.scores ? JSON.stringify(c.scores) : ''}${c.polished ? ' 다듬음' : ''}${c.ok ? '' : ` 문제: ${[c.fail, ...(c.issues || [])].filter(Boolean).join(' / ')}`} | 장면: ${c.scene || '-'} | ${short(c.text, 300)} | 댓글줄: ${c.comment || '-'}${c.comment_ok === false ? '(경고)' : ''}`));
        log(`probewrite [${tag}] 첫 댓글 후보`, short((d.comment_hook_options || []).map((h) => `${h.text}(${h.score ?? '-'})`).join(' / '), 300));
      } catch (e) { log(`probewrite [${tag}] 오류`, e.code || '', short(e.message, 300)); }
    }
  } finally {
    db.run('UPDATE products SET draft = ?, stage = ? WHERE id = ?', p.draft, p.stage, p.id);
    db.run("DELETE FROM writer_feedback WHERE id > ? AND product_id = ? AND kind = 'regen'", fbMax, p.id);
    log('probewrite 저장돼 있던 초안으로 되돌림');
  }
}

module.exports = { runProbeWrite, runProbeHooks, runProbeCap, runProbeLink, runProbeDraw, runProbeSpend, runProbeSpendFix, runProbeSb, runProbeProjClean, runProbeProj2, runProbeProj, runProbeStats, runProbeOptics, runProbeWm, runProbePrompt, runProbeSet, runProbeClip, runProbeCost, runProbeJob, runProbeCp, runProbeImg, runProbeVid, run, run3, runImages, runFix, runProbe, runProbeIg, runProbeIg2, runProbeNaver, runProbeDisc, runProbeDisc2 };
