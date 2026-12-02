'use strict';
const config = require('./config');
const { createApp } = require('./app');
const worker = require('./worker');

const app = createApp();
const server = app.listen(config.port, () => {
  console.log(`[thread-autopilot] http://localhost:${config.port} (${config.nodeEnv})`);
  if (!config.publicBaseUrl) console.warn('[thread-autopilot] PUBLIC_BASE_URL 미설정: Threads 미디어 게시가 차단됩니다.');
  if (!config.disableWorker) worker.start();
  bootDiagnostics();
  // 운영 점검용 1회성 데모 (DEMO_RUN=<ID> 일 때 ID 당 한 번, 게시하지 않음)
  if (process.env.DEMO_RUN) setTimeout(() => { const d = require('./demo'); (process.env.DEMO_RUN.startsWith('fix') ? (id) => { const [, r, f, a] = id.split(':'); const ns = (x) => (x ? x.split(',').map(Number) : []); return d.runFix(id, { retry: ns(r), fresh: ns(f), all: ns(a) }); } : process.env.DEMO_RUN.startsWith('probedisc2') ? d.runProbeDisc2 : process.env.DEMO_RUN.startsWith('probedisc') ? d.runProbeDisc : process.env.DEMO_RUN.startsWith('probenv') ? d.runProbeNaver : process.env.DEMO_RUN.startsWith('probeig2') ? d.runProbeIg2 : process.env.DEMO_RUN.startsWith('probeig') ? d.runProbeIg : process.env.DEMO_RUN.startsWith('probe') ? d.runProbe : process.env.DEMO_RUN.startsWith('imgs') ? (id) => d.runImages(id, id.split(':')[1].split(',').map(Number)) : process.env.DEMO_RUN.startsWith('drafts3') ? d.run3 : d.run)(process.env.DEMO_RUN).catch((e) => console.log('[demo] 오류', e.code || '', e.message)); }, 15000);
});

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
    for (const j of db.all("SELECT id, job_status, created_at, updated_at, lock_until FROM generation_jobs WHERE updated_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 hours') OR job_status NOT IN ('completed','partial_failed','failed','budget_blocked','needs_review','settlement_pending','cancelled') ORDER BY id DESC LIMIT 6")) {
      const sc = db.all('SELECT scene_order, scene_type, model_id, scene_status, submit_state, error_code, substr(error_message,1,160) AS em, extra FROM generation_scenes WHERE job_id = ? ORDER BY scene_order', j.id)
        .map((s) => { const x = db.J(s.extra, {}); return `${s.scene_order}:${s.scene_type}:${s.model_id}:${s.scene_status}/${s.submit_state}:${x.role || ''}:${x.provider_status || ''}:${s.error_code || ''}:${s.em || ''}`; });
      console.log(`[diag] job=${j.id} ${j.job_status} created=${j.created_at} updated=${j.updated_at} lock=${j.lock_until} scenes=${JSON.stringify(sc)}`);
    }
    const errs = db.all("SELECT created_at, area, code, substr(message,1,200) AS m FROM error_logs WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 hours') ORDER BY id DESC LIMIT 25");
    console.log(`[diag] errors(3h) ${JSON.stringify(errs)}`);
  } catch (e) { console.warn('[diag] 실패', e.message); }
}

function shutdown() {
  worker.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
