'use strict';
const crypto = require('node:crypto');
const config = require('./config');
const { AppError } = require('./errors');

// ---- 비밀번호 (scrypt) ----
const PASSWORD_RE = { upper: /[A-Z]/, lower: /[a-z]/, digit: /[0-9]/, special: /[^A-Za-z0-9]/ };

function checkPasswordPolicy(pw) {
  if (typeof pw !== 'string' || pw.length < 12 || pw.length > 128) return false;
  return Object.values(PASSWORD_RE).every((re) => re.test(pw));
}

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(pw, stored) {
  try {
    const [alg, n, saltB64, hashB64] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const expected = Buffer.from(hashB64, 'base64');
    const actual = crypto.scryptSync(pw, Buffer.from(saltB64, 'base64'), expected.length, { N: Number(n), r: 8, p: 1 });
    return crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

// ---- 토큰 ----
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// ---- 비밀값 암호화 (AES-256-GCM) ----
let devKeyWarned = false;
function key() {
  let secret = config.appSecret;
  if (!secret) {
    if (config.nodeEnv === 'production') throw new AppError('SERVER_MISCONFIGURED', { detail: 'APP_SECRET 미설정' });
    if (!devKeyWarned) {
      console.warn('[security] APP_SECRET 미설정: 개발용 키를 사용합니다. 운영 환경에서는 반드시 설정하세요.');
      devKeyWarned = true;
    }
    secret = 'thread-autopilot-dev-only-secret-change-me';
  }
  return crypto.createHash('sha256').update(secret).digest();
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `v1.${iv.toString('base64')}.${c.getAuthTag().toString('base64')}.${enc.toString('base64')}`;
}

function decrypt(blob) {
  const [v, ivB, tagB, dataB] = String(blob).split('.');
  if (v !== 'v1') throw new Error('unknown secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(ivB, 'base64'));
  d.setAuthTag(Buffer.from(tagB, 'base64'));
  return Buffer.concat([d.update(Buffer.from(dataB, 'base64')), d.final()]).toString('utf8');
}

function mask(secret) {
  if (!secret) return '';
  const s = String(secret);
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

// ---- 공개 미디어 URL 서명 (Threads 서버 전달용) ----
function signMediaToken(assetId, ttlSec = 6 * 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = `${assetId}.${exp}`;
  const sig = crypto.createHmac('sha256', key()).update(`media:${payload}`).digest('base64url').slice(0, 32);
  return `${payload}.${sig}`;
}

function verifyMediaToken(token) {
  const [id, exp, sig] = String(token).split('.');
  if (!id || !exp || !sig) return null;
  if (Number(exp) < Date.now() / 1000) return null;
  const expect = crypto.createHmac('sha256', key()).update(`media:${id}.${exp}`).digest('base64url').slice(0, 32);
  if (expect.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(sig))) return null;
  return Number(id);
}

/** 상품 매칭 사진 임시 주소 (이미지 역검색 공급자가 사진을 가져갈 수 있게, 짧게) */
function signMatchImageToken(productId, name, ttlSec = 15 * 60) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = `${productId}.${name}.${exp}`;
  const sig = crypto.createHmac('sha256', key()).update(`matchimg:${payload}`).digest('base64url').slice(0, 32);
  return `${payload}.${sig}`;
}
function verifyMatchImageToken(token) {
  const m = String(token).match(/^(\d+)\.([0-9a-f]{16}(?:-crop)?\.jpg)\.(\d+)\.([\w-]{32})$/);
  if (!m) return null;
  const [, pid, name, exp, sig] = m;
  if (Number(exp) < Date.now() / 1000) return null;
  const expect = crypto.createHmac('sha256', key()).update(`matchimg:${pid}.${name}.${exp}`).digest('base64url').slice(0, 32);
  if (!crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(sig))) return null;
  return { productId: Number(pid), name };
}

module.exports = {
  checkPasswordPolicy, hashPassword, verifyPassword, randomToken, sha256,
  encrypt, decrypt, mask, signMediaToken, verifyMediaToken, signMatchImageToken, verifyMatchImageToken,
};
