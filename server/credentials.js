'use strict';
const db = require('./db');
const sec = require('./security');
const settings = require('./settings');
const { AppError } = require('./errors');

/**
 * 외부 API 자격증명 저장소.
 * 비밀값은 AES-256-GCM 으로 암호화하여 저장하고 응답·로그에는 마스킹 값만 노출한다.
 */
const PROVIDERS = {
  gemini: { label: 'Gemini API', fields: ['api_key'], desc: '상품 분석·촬영 설계·프롬프트·본문 작성·품질 검수' },
  threads: { label: 'Meta Threads API', fields: ['access_token', 'user_id'], desc: '게시물 게시·댓글·키워드 검색(권한 승인 시)' },
  tikhub: { label: 'TikHub API', fields: ['api_key'], desc: 'Threads 인기 게시물 지표 수집·샤오홍슈/도우인 소재 검색' },
  coupang: { label: '쿠팡파트너스 API', fields: ['access_key', 'secret_key'], desc: '상품 검색·파트너스 링크 생성' },
  fal: { label: 'fal.ai', fields: ['api_key'], desc: 'AI 실사 이미지·영상 생성' },
};

function save(ownerId, provider, secretObj, meta = {}) {
  if (!PROVIDERS[provider]) throw new AppError('VALIDATION', { message: '지원하지 않는 API입니다.' });
  const existing = db.one('SELECT * FROM credentials WHERE owner_id = ? AND provider = ?', ownerId, provider);
  let merged = { ...secretObj };
  if (existing) {
    // 빈 값으로 전달된 필드는 기존 값을 유지 (마스킹된 화면에서 일부만 수정 가능)
    const prev = JSON.parse(sec.decrypt(existing.enc_secret));
    for (const f of PROVIDERS[provider].fields) if (!merged[f]) merged[f] = prev[f];
  }
  for (const f of PROVIDERS[provider].fields) {
    if (!merged[f] || typeof merged[f] !== 'string') throw new AppError('VALIDATION', { message: `${f} 값이 필요합니다.`, fields: [f] });
    merged[f] = merged[f].trim();
  }
  const enc = sec.encrypt(JSON.stringify(merged));
  db.run(
    `INSERT INTO credentials (owner_id, provider, enc_secret, meta, status, updated_at) VALUES (?,?,?,?, 'untested', ?)
     ON CONFLICT(owner_id, provider) DO UPDATE SET enc_secret = excluded.enc_secret, meta = excluded.meta, status = 'untested',
       last_error_code = NULL, last_error_message = NULL, updated_at = excluded.updated_at`,
    ownerId, provider, enc, db.S({ ...(existing ? db.J(existing.meta, {}) : {}), ...meta }), db.now(),
  );
}

function remove(ownerId, provider) {
  db.run('DELETE FROM credentials WHERE owner_id = ? AND provider = ?', ownerId, provider);
}

/** 회원 본인 → (허용 시) 운영자 공용 순으로 자격증명을 찾는다 */
function resolve(ownerId, provider, { required = true } = {}) {
  let row = db.one('SELECT * FROM credentials WHERE owner_id = ? AND provider = ?', ownerId, provider);
  if (!row && ownerId !== 0 && settings.getSection('member_defaults').shared_credentials) {
    row = db.one('SELECT * FROM credentials WHERE owner_id = 0 AND provider = ?', provider);
  }
  if (!row) {
    if (required) throw new AppError('PROVIDER_NOT_CONFIGURED', { provider, message: `${PROVIDERS[provider].label}가 연결되어 있지 않습니다.` });
    return null;
  }
  return { ...JSON.parse(sec.decrypt(row.enc_secret)), _row: row, _meta: db.J(row.meta, {}), _scope: row.owner_id === 0 ? 'shared' : 'own' };
}

function setStatus(rowId, status, err) {
  db.run('UPDATE credentials SET status = ?, last_tested_at = ?, last_error_code = ?, last_error_message = ? WHERE id = ?',
    status, db.now(), err?.code || null, err ? `${err.message}${err.detail ? ` (${err.detail})` : ''}` : null, rowId);
}

function updateMeta(rowId, patch) {
  const row = db.one('SELECT meta FROM credentials WHERE id = ?', rowId);
  db.run('UPDATE credentials SET meta = ? WHERE id = ?', db.S({ ...db.J(row?.meta, {}), ...patch }), rowId);
}

function replaceSecretField(rowId, field, value) {
  const row = db.one('SELECT enc_secret FROM credentials WHERE id = ?', rowId);
  const obj = JSON.parse(sec.decrypt(row.enc_secret));
  obj[field] = value;
  db.run('UPDATE credentials SET enc_secret = ? WHERE id = ?', sec.encrypt(JSON.stringify(obj)), rowId);
}

/** 화면 표시용 (비밀값 마스킹) */
function list(ownerId) {
  const shared = settings.getSection('member_defaults').shared_credentials;
  return Object.entries(PROVIDERS).map(([provider, def]) => {
    const own = db.one('SELECT * FROM credentials WHERE owner_id = ? AND provider = ?', ownerId, provider);
    const glob = ownerId !== 0 && shared ? db.one('SELECT * FROM credentials WHERE owner_id = 0 AND provider = ?', provider) : null;
    const row = own || glob;
    let masked = {};
    if (row) {
      try {
        const s = JSON.parse(sec.decrypt(row.enc_secret));
        masked = Object.fromEntries(def.fields.map((f) => [f, f === 'user_id' ? s[f] : sec.mask(s[f])]));
      } catch { masked = {}; }
    }
    return {
      provider, label: def.label, desc: def.desc, fields: def.fields,
      configured: !!row, scope: own ? 'own' : glob ? 'shared' : null,
      status: row?.status || 'not_configured', last_tested_at: row?.last_tested_at || null,
      last_error_code: row?.last_error_code || null, last_error_message: row?.last_error_message || null,
      meta: row ? db.J(row.meta, {}) : {}, masked,
    };
  });
}

module.exports = { PROVIDERS, save, remove, resolve, setStatus, updateMeta, replaceSecretField, list };
