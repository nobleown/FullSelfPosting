'use strict';
const config = require('./config');
const { createApp } = require('./app');
const worker = require('./worker');

const app = createApp();
const server = app.listen(config.port, () => {
  console.log(`[thread-autopilot] http://localhost:${config.port} (${config.nodeEnv})`);
  if (!config.publicBaseUrl) console.warn('[thread-autopilot] PUBLIC_BASE_URL 미설정: Threads 미디어 게시가 차단됩니다.');
  if (!config.disableWorker) worker.start();
  // 이미 저장된 글감·예약 글의 첫 댓글에서 예전 안내 줄(👇👇 영상 속 제품과 비슷한 상품 👇👇 등) 정리
  try { require('./services/writer').cleanLegacyComments(); } catch (e) { console.log('[comment] 예전 댓글 정리 실패', e.message); }
  // 첫 댓글 링크는 1줄만: 저장된 글감·아직 댓글을 달지 않은 예약 글의 같은 링크 반복 줄 정리
  try { require('./services/writer').cleanRepeatedLinks(); } catch (e) { console.log('[comment] 링크 반복 정리 실패', e.message); }
  require('./services/lag').start();
  bootDiagnostics();
  // 운영 점검용 1회성 데모 (DEMO_RUN=<ID> 일 때 ID 당 한 번, 게시하지 않음)
  if (process.env.DEMO_RUN) setTimeout(() => { const d = require('./demo'); const asProbe = process.env.DEMO_RUN.startsWith('probe') ? require('./services/budget').asProbe : (f) => f(); /* 점검 비용은 상품 한도와 별도 */ asProbe(() => (process.env.DEMO_RUN.startsWith('fix') ? (id) => { const [, r, f, a] = id.split(':'); const ns = (x) => (x ? x.split(',').map(Number) : []); return d.runFix(id, { retry: ns(r), fresh: ns(f), all: ns(a) }); } : process.env.DEMO_RUN.startsWith('probewrite') ? d.runProbeWrite : process.env.DEMO_RUN.startsWith('probehooks') ? d.runProbeHooks : process.env.DEMO_RUN.startsWith('probecap') ? d.runProbeCap : process.env.DEMO_RUN.startsWith('probelink') ? d.runProbeLink : process.env.DEMO_RUN.startsWith('probedraw') ? d.runProbeDraw : process.env.DEMO_RUN.startsWith('probespendfix') ? d.runProbeSpendFix : process.env.DEMO_RUN.startsWith('probespend') ? d.runProbeSpend : process.env.DEMO_RUN.startsWith('probesb') ? d.runProbeSb : process.env.DEMO_RUN.startsWith('probeprojclean') ? d.runProbeProjClean : process.env.DEMO_RUN.startsWith('probeproj2') ? d.runProbeProj2 : process.env.DEMO_RUN.startsWith('probeproj') ? d.runProbeProj : process.env.DEMO_RUN.startsWith('probestats') ? d.runProbeStats : process.env.DEMO_RUN.startsWith('probeoptics') ? d.runProbeOptics : process.env.DEMO_RUN.startsWith('probewm') ? d.runProbeWm : process.env.DEMO_RUN.startsWith('probeprompt') ? d.runProbePrompt : process.env.DEMO_RUN.startsWith('probeset') ? d.runProbeSet : process.env.DEMO_RUN.startsWith('probeclip') ? d.runProbeClip : process.env.DEMO_RUN.startsWith('probecost') ? d.runProbeCost : process.env.DEMO_RUN.startsWith('probejob') ? d.runProbeJob : process.env.DEMO_RUN.startsWith('probecp') ? d.runProbeCp : process.env.DEMO_RUN.startsWith('probevid') ? d.runProbeVid : process.env.DEMO_RUN.startsWith('probeimg') ? d.runProbeImg : process.env.DEMO_RUN.startsWith('probedisc2') ? d.runProbeDisc2 : process.env.DEMO_RUN.startsWith('probedisc') ? d.runProbeDisc : process.env.DEMO_RUN.startsWith('probenv') ? d.runProbeNaver : process.env.DEMO_RUN.startsWith('probeig2') ? d.runProbeIg2 : process.env.DEMO_RUN.startsWith('probeig') ? d.runProbeIg : process.env.DEMO_RUN.startsWith('probe') ? d.runProbe : process.env.DEMO_RUN.startsWith('imgs') ? (id) => d.runImages(id, id.split(':')[1].split(',').map(Number)) : process.env.DEMO_RUN.startsWith('drafts3') ? d.run3 : d.run)(process.env.DEMO_RUN)).catch((e) => console.log('[demo] 오류', e.code || '', e.message)); }, 15000);
});
// 앞단 프록시(Render)는 서버와의 연결을 오래 재사용한다. Node 기본값(5초)으로 서버가 먼저 연결을 끊으면
// 프록시가 막 끊긴 연결로 요청을 보내 502 가 난다(화면 파일이 502 면 검은 화면). 프록시보다 길게 유지한다.
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000; // keepAliveTimeout 보다 길어야 함

/** 시작 시 운영 진단(집계만 출력, 개인정보·본문 없음) */
function bootDiagnostics() {
  try {
    const db = require('./db');
    const collector = require('./services/collector');
    for (const { owner_id: o } of db.all('SELECT DISTINCT owner_id FROM threads_posts')) {
      console.log(`[diag] owner=${o} threads_posts ${JSON.stringify(collector.diagnostics(o))} filter=${JSON.stringify(collector.getFilter(o))}`);
      console.log(`[diag] owner=${o} media_stats ${JSON.stringify(collector.mediaStats(o))}`);
      const run = db.one("SELECT id, status, fetched_count, error_code, rejection_summary FROM collection_runs WHERE owner_id = ? AND trigger != 'url' ORDER BY id DESC LIMIT 1", o);
      if (run) {
        const errs = (db.J(run.rejection_summary, {}).errors || []).map((e) => `${e.keyword}:${e.code}:${String(e.detail || '').slice(0, 120)}`);
        console.log(`[diag] owner=${o} last_run=${run.id} ${run.status} fetched=${run.fetched_count} errors=${JSON.stringify(errs)}`);
      }
    }
    const fails = db.all("SELECT provider, endpoint, status_code, error_code, COUNT(*) AS n FROM api_usage WHERE ok = 0 AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-2 days') GROUP BY 1,2,3,4 ORDER BY n DESC LIMIT 15");
    console.log(`[diag] api failures(2d) ${JSON.stringify(fails)}`);
    // 진행 중이거나 최근 3시간 안의 제작 작업과 장면 상태 (본문·프롬프트 제외)
    for (const j of db.all("SELECT id, job_status, created_at, updated_at, lock_until FROM generation_jobs WHERE updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-6 hours') OR job_status NOT IN ('completed','partial_failed','failed','budget_blocked','needs_review','settlement_pending','cancelled') ORDER BY id DESC LIMIT 3")) {
      const sc = db.all('SELECT scene_order, scene_type, model_id, scene_status, submit_state, error_code, substr(error_message,1,160) AS em, extra FROM generation_scenes WHERE job_id = ? ORDER BY scene_order', j.id)
        .map((s) => { const x = db.J(s.extra, {}); return `${s.scene_order}:${s.scene_type}:${s.model_id}:${s.scene_status}/${s.submit_state}:${x.role || ''}:${x.provider_status || ''}:${s.error_code || ''}:${s.em || ''}`; });
      console.log(`[diag] job=${j.id} ${j.job_status} created=${j.created_at} updated=${j.updated_at} lock=${j.lock_until} scenes=${JSON.stringify(sc)}`);
      // 원문 장면 분석·콘셉트 결과 요약 (상품 장면 설명만, 개인정보·게시물 본문 제외)
      try {
        const pr = db.one('SELECT p.id, p.attributes, p.source_post_id FROM products p JOIN generation_jobs g ON g.product_id = p.id WHERE g.id = ?', j.id);
        const at = db.J(pr?.attributes, {});
        const ss = at.source_scene || {};
        const posts = require('./services/sourcescene').sourcePosts({ ...pr, owner_id: db.one('SELECT owner_id FROM generation_jobs WHERE id = ?', j.id).owner_id })
          .map((x) => `${x.id}:${(db.J(x.media, []) || []).map((m) => m?.type).join('+')}`);
        console.log(`[diag] job=${j.id} product=${pr?.id} posts=${JSON.stringify(posts)} scene=${JSON.stringify({ v: ss.version, st: ss.status, reason: ss.reason, src: ss.source?.kind, frames: (ss.frame_files || []).length, use: ss.has_usage_scene, match: ss.function_matches_product, mism: ss.mismatch_ko, tf: ss.has_transformation, tr: String(ss.transformation || '').slice(0, 200), km: String(ss.key_moment || '').slice(0, 200), hook: String(ss.hook_scene || '').slice(0, 300), fn: String(ss.function_shown || '').slice(0, 160) })} creative=${JSON.stringify({ a: at.creative?.angle_id, src: !!at.creative?.from_source, scene: String(at.creative?.scene || '').slice(0, 200), op: at.creative?.operation ? Object.fromEntries(Object.entries(at.creative.operation).map(([k, v]) => [k, String(v).slice(0, 100)])) : null })}`);
      } catch (e) { console.log(`[diag] job=${j.id} scene diag 실패 ${e.message}`); }
    }
    // 메모리·CPU (ffmpeg 스레드 수는 서버에 보이는 CPU 수를 따른다)
    try {
      const os = require('node:os');
      let lim = '';
      try { lim = require('node:fs').readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim(); } catch { /* cgroup v1 등 */ }
      console.log(`[diag] mem rss=${Math.round(process.memoryUsage().rss / 1048576)}MB cpus=${os.cpus().length} parallel=${os.availableParallelism?.() || '-'} cgroup_mem=${lim || '-'}`);
    } catch (e) { console.log(`[diag] mem 실패 ${e.message}`); }
    // 최근 링크 상품의 쿠팡 매칭 상태 (상품명·검색어·후보 순위만)
    try {
      const li = require('./services/linkimport');
      for (const pr of db.all("SELECT * FROM products WHERE json_extract(options, '$.source_mode') = 'link' AND archived = 0 ORDER BY updated_at DESC LIMIT 3")) {
        const at = db.J(pr.attributes, {});
        const top = db.all('SELECT coupang_product_id AS id, sim_level AS l, sim_score AS s, substr(name,1,24) AS n FROM coupang_candidates WHERE product_id = ? ORDER BY COALESCE(sim_score, -1) DESC LIMIT 4', pr.id);
        console.log(`[diag] link product=${pr.id} title=${String(pr.title).slice(0, 30)} matched=${pr.matched_candidate_id || '-'} by=${li.pickedBy(pr) || '-'} prep=${at.link_prep?.status || '-'}/${at.link_prep?.step || '-'} err=${String(at.link_prep?.error || '').slice(0, 120)} v=${at.identify_v || '-'} look=${at.look || '-'} queries=${JSON.stringify(at.search_queries || [])} searched=${JSON.stringify(at.searched_queries || [])} web=${JSON.stringify(at.web_find ? { m: at.web_find.meaning, t: (at.web_find.titles || []).slice(0, 3), ids: at.web_find.coupang_ids, k: at.web_find.keywords } : null)} top=${JSON.stringify(top)}`);
      }
    } catch (e) { console.log(`[diag] link diag 실패 ${e.message}`); }
    const errs = db.all("SELECT created_at, area, code, substr(message,1,200) AS m FROM error_logs WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 hours') ORDER BY id DESC LIMIT 25");
    console.log(`[diag] errors(3h) ${JSON.stringify(errs)}`);
  } catch (e) { console.warn('[diag] 실패', e.message); }
}

function shutdown() {
  try { require('./services/linkprep').releaseOnShutdown(); } catch { /* 무시 */ }
  worker.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
