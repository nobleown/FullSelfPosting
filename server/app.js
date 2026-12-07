'use strict';
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const config = require('./config');
const db = require('./db');
const auth = require('./auth');
const sec = require('./security');
const assets = require('./services/assets');
const templates = require('./services/templates');
const { AppError } = require('./errors');
const { logError } = require('./services/logs');

function createApp() {
  db.open();
  templates.seed();
  auth.ensureAdminFromEnv();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    next();
  });

  // www → 대표 도메인 리다이렉트
  app.use((req, res, next) => {
    const host = String(req.headers.host || '');
    if (host.startsWith('www.') && config.publicBaseUrl) return res.redirect(301, `${config.publicBaseUrl}${req.originalUrl}`);
    return next();
  });

  app.get('/healthz', (_req, res) => res.json({ ok: true, time: new Date().toISOString() }));

  /** Threads(Meta) 서버용 공개 미디어 URL — 서명·만료 토큰, 로그인 세션 불필요 */
  // 상품 매칭 사진 임시 주소 (이미지 역검색 공급자용, 15분)
  app.get('/mi/:token', (req, res, next) => {
    const v = sec.verifyMatchImageToken(req.params.token);
    const file = v && require('./services/matchframes').filePath(v.productId, v.name);
    if (!file) return next(new AppError('NOT_FOUND'));
    res.type('image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=900');
    return res.sendFile(file);
  });
  app.get('/m/:token', (req, res, next) => {
    const id = sec.verifyMediaToken(req.params.token);
    if (!id) return next(new AppError('NOT_FOUND'));
    const a = db.one('SELECT * FROM media_assets WHERE id = ? AND deleted_at IS NULL', id);
    if (!a) return next(new AppError('NOT_FOUND'));
    const file = assets.absPath(a.storage_key);
    if (!fs.existsSync(file)) return next(new AppError('NOT_FOUND'));
    res.type(a.mime);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.sendFile(file, { acceptRanges: true });
  });

  // 상세페이지 캡처 분석은 이미지(base64)를 받으므로 큰 본문 허용
  app.use('/api/products/:id/info/capture', express.json({ limit: '40mb' }));
  app.use('/api', express.json({ limit: '2mb' }), auth.loadUser, auth.csrf);
  app.use('/api/auth', require('./routes/auth'));
  app.use('/api/admin', require('./routes/admin'));
  app.use('/api', require('./routes/app'));
  app.use('/api', (_req, _res, next) => next(new AppError('NOT_FOUND')));

  // 화면 코드(HTML/JS/CSS)는 매번 변경 여부를 확인(ETag)해 배포 직후 옛 코드가 실행되지 않게 한다.
  app.use(express.static(path.join(config.root, 'public'), {
    index: 'index.html',
    setHeaders: (res, file) => {
      if (/\.(html|js|css)$/.test(file)) res.setHeader('Cache-Control', 'no-cache');
      else res.setHeader('Cache-Control', config.nodeEnv === 'production' ? 'public, max-age=86400' : 'no-cache');
    },
  }));
  app.get('*', (_req, res) => res.sendFile(path.join(config.root, 'public', 'index.html')));

  // 오류 처리: 원인 + 해결 방법을 한국어로 반환
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    let e = err;
    if (err.type === 'entity.too.large') e = new AppError('ASSET_TOO_LARGE');
    else if (err.type === 'entity.parse.failed') e = new AppError('VALIDATION', { message: '요청 본문(JSON) 형식이 올바르지 않습니다.' });
    else if (!(err instanceof AppError)) {
      console.error('[error]', err);
      logError(req.user?.id, 'server', err, { path: req.path });
      e = new AppError(err.code === 'VALIDATION' ? 'VALIDATION' : 'UNKNOWN', { message: '서버 내부 오류가 발생했습니다.', hint: '잠시 후 다시 시도하세요. 반복되면 운영자 오류 로그를 확인하세요.' });
      e.status = err.code === 'VALIDATION' ? 400 : 500;
    }
    res.status(e.status || 500).json({ error: e.toJSON() });
  });
  return app;
}

module.exports = { createApp };
