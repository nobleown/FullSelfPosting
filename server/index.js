'use strict';
const config = require('./config');
const { createApp } = require('./app');
const worker = require('./worker');

const app = createApp();
const server = app.listen(config.port, () => {
  console.log(`[thread-autopilot] http://localhost:${config.port} (${config.nodeEnv})`);
  if (!config.publicBaseUrl) console.warn('[thread-autopilot] PUBLIC_BASE_URL 미설정: Threads 미디어 게시가 차단됩니다.');
  if (!config.disableWorker) worker.start();
});

function shutdown() {
  worker.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
