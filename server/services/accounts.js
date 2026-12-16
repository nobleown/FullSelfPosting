'use strict';
const db = require('../db');
const sec = require('../security');
const creds = require('../credentials');
const { request } = require('../providers/http');
const settings = require('../settings');
const { AppError } = require('../errors');

/**
 * Threads 다중 계정: 로그인 1개(owner)에 Threads 계정 여러 개를 연결한다.
 * 토큰은 AES-256-GCM 으로 암호화 저장, 화면에는 마스킹 값만.
 * 쇼핑글 예약·자동 일상글 모두 account_id 로 게시 계정을 고른다. 지정하지 않으면 기본 계정.
 */
const graph = () => settings.getSection('endpoints').threads_graph_base;
const root = () => graph().replace(/\/v1\.0$/, '');
const qs = (p) => new URLSearchParams(Object.entries(p).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();

function decorate(r) {
  if (!r) return null;
  let masked = '';
  try { masked = sec.mask(JSON.parse(sec.decrypt(r.enc_secret)).access_token); } catch { masked = ''; }
  const meta = db.J(r.meta, {});
  return {
    id: r.id, label: r.label || null, username: r.username || meta.username || null, threads_user_id: r.threads_user_id || null,
    display: r.label || (r.username ? `@${r.username}` : `계정 #${r.id}`),
    status: r.status, is_default: !!r.is_default, last_tested_at: r.last_tested_at, last_error_code: r.last_error_code, last_error_message: r.last_error_message,
    token_expires_at: meta.token_expires_at || null, keyword_search: meta.keyword_search || null, picture: meta.picture || null, masked_token: masked, created_at: r.created_at,
    insights: meta.insights || 'unknown', insights_error: meta.insights_error || null, insights_checked_at: meta.insights_checked_at || null,
    persona: r.persona ? db.J(r.persona, null) : null, memo: r.memo || null,
  };
}

/** 새 토큰의 조회수·반응(threads_manage_insights) 권한을 바로 확인 (실패해도 저장은 그대로) */
async function checkInsights(ownerId, id) {
  try { await require('./metrics').checkAccess(ownerId, id); } catch (e) { console.warn(`[accounts] 조회수 권한 확인 실패 #${id}: ${e.code || e.message}`); }
}

function list(ownerId) {
  return db.all('SELECT * FROM threads_accounts WHERE owner_id = ? ORDER BY is_default DESC, id', ownerId).map(decorate);
}

function rowOwned(ownerId, id) {
  const r = db.one('SELECT * FROM threads_accounts WHERE id = ?', id);
  if (!r || r.owner_id !== ownerId) throw new AppError('NOT_FOUND', { message: 'Threads 계정을 찾을 수 없어요.' });
  return r;
}
const getOwned = (ownerId, id) => decorate(rowOwned(ownerId, id));

/** 게시에 쓸 계정 (토큰 포함). accountId 가 없으면 기본 계정 → 첫 계정 */
function resolve(ownerId, accountId = null, { required = true } = {}) {
  const r = accountId ? rowOwned(ownerId, Number(accountId))
    : db.one('SELECT * FROM threads_accounts WHERE owner_id = ? ORDER BY is_default DESC, id LIMIT 1', ownerId);
  if (!r) {
    if (required) throw new AppError('PROVIDER_NOT_CONFIGURED', { provider: 'threads', message: '연결된 Threads 계정이 없어요.', hint: 'API 연결 → Threads 계정에서 계정을 추가하세요.' });
    return null;
  }
  const s = JSON.parse(sec.decrypt(r.enc_secret));
  return { id: r.id, owner_id: r.owner_id, access_token: s.access_token, threads_user_id: r.threads_user_id || 'me', username: r.username, _row: r };
}

async function me(ownerId, token) {
  const r = await request('threads', `${graph()}/me?${qs({ fields: 'id,username,threads_profile_picture_url', access_token: token })}`, { ownerId, endpointLabel: 'threads GET /me' });
  return r.body || {};
}

function patchRow(id, patch) {
  const sets = [];
  const vals = [];
  for (const [k, v] of Object.entries(patch)) { sets.push(`${k} = ?`); vals.push(v); }
  sets.push('updated_at = ?'); vals.push(db.now());
  db.run(`UPDATE threads_accounts SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
}
function mergeMeta(id, patch) {
  const r = db.one('SELECT meta FROM threads_accounts WHERE id = ?', id);
  patchRow(id, { meta: db.S({ ...db.J(r?.meta, {}), ...patch }) });
}

/** 계정 추가: 토큰 형식 확인 → /me 로 계정 확인 → 같은 계정이면 토큰만 교체 */
async function add(ownerId, { access_token, label, expires_in } = {}) {
  const token = String(access_token || '').trim();
  creds.validateThreadsSecret({ access_token: token });
  let info;
  try { info = await me(ownerId, token); } catch (e) {
    if (e.code === 'PROVIDER_AUTH_FAILED') { e.message = 'Threads 액세스 토큰이 유효하지 않아요(만료·형식 오류·다른 서비스 토큰).'; e.hint = 'Meta 개발자 앱 > Threads API > 설정의 사용자 토큰 생성기에서 새 토큰을 발급하세요.'; }
    throw e;
  }
  if (!info.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: '계정 ID 없음' });
  const enc = sec.encrypt(JSON.stringify({ access_token: token }));
  const meta = { username: info.username, threads_user_id: String(info.id), picture: info.threads_profile_picture_url || null, ...(expires_in ? { token_expires_at: new Date(Date.now() + expires_in * 1000).toISOString() } : {}) };
  const exists = db.one('SELECT * FROM threads_accounts WHERE owner_id = ? AND threads_user_id = ?', ownerId, String(info.id));
  let id;
  if (exists) {
    patchRow(exists.id, { enc_secret: enc, username: info.username, status: 'connected', last_tested_at: db.now(), last_error_code: null, last_error_message: null, ...(label ? { label: String(label).slice(0, 40) } : {}) });
    mergeMeta(exists.id, { ...meta, token_set_at: db.now() });
    id = exists.id;
  } else {
    const first = !db.one('SELECT id FROM threads_accounts WHERE owner_id = ?', ownerId);
    id = Number(db.run(`INSERT INTO threads_accounts (owner_id, label, username, threads_user_id, enc_secret, meta, status, last_tested_at, is_default) VALUES (?,?,?,?,?,?, 'connected', ?, ?)`,
      ownerId, label ? String(label).slice(0, 40) : null, info.username || null, String(info.id), enc, db.S({ ...meta, token_set_at: db.now() }), db.now(), first ? 1 : 0).lastInsertRowid);
  }
  await checkInsights(ownerId, id);
  return getOwned(ownerId, id);
}

/** 단기 토큰(1시간) → 장기 토큰(60일) 변환 후 계정 추가. 앱 시크릿은 저장하지 않는다. */
async function exchangeAndAdd(ownerId, { short_token, app_secret, label }) {
  if (!short_token || !app_secret) throw new AppError('VALIDATION', { message: '단기 토큰과 앱 시크릿이 모두 필요해요.' });
  const r = await request('threads', `${root()}/access_token?${qs({ grant_type: 'th_exchange_token', client_secret: String(app_secret).trim(), access_token: String(short_token).trim() })}`, { ownerId, endpointLabel: 'threads access_token exchange' });
  if (!r.body?.access_token) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: 'access_token 없음' });
  return add(ownerId, { access_token: r.body.access_token, label, expires_in: r.body.expires_in });
}

/** 연결 테스트: 계정 확인 + 키워드 검색 권한 확인 */
async function test(ownerId, id) {
  const a = resolve(ownerId, id);
  try {
    const info = await me(ownerId, a.access_token);
    let kw = 'unknown';
    try {
      await request('threads', `${graph()}/keyword_search?${qs({ q: '추천', search_type: 'TOP', fields: 'id', limit: 1, access_token: a.access_token })}`, { ownerId, endpointLabel: 'threads GET /keyword_search' });
      kw = 'granted';
    } catch (e) { kw = `unavailable:${e.code}`; }
    patchRow(a.id, { username: info.username || a.username, threads_user_id: String(info.id || a.threads_user_id), status: 'connected', last_tested_at: db.now(), last_error_code: null, last_error_message: null });
    mergeMeta(a.id, { username: info.username, picture: info.threads_profile_picture_url || null, keyword_search: kw });
    return getOwned(ownerId, a.id);
  } catch (e) {
    patchRow(a.id, { status: 'error', last_tested_at: db.now(), last_error_code: e.code || 'ERROR', last_error_message: `${e.message}${e.detail ? ` (${e.detail})` : ''}` });
    throw e;
  }
}

/** 장기 토큰 갱신 (만료 60일, 발급 24시간 뒤부터 가능) */
async function refresh(id) {
  const r = db.one('SELECT * FROM threads_accounts WHERE id = ?', id);
  if (!r) throw new AppError('NOT_FOUND');
  const a = resolve(r.owner_id, id);
  const res = await request('threads', `${root()}/refresh_access_token?${qs({ grant_type: 'th_refresh_token', access_token: a.access_token })}`, { ownerId: r.owner_id, endpointLabel: 'threads refresh_access_token' });
  if (!res.body?.access_token) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'threads', detail: 'access_token 없음' });
  patchRow(id, { enc_secret: sec.encrypt(JSON.stringify({ access_token: res.body.access_token })) });
  const expiresAt = res.body.expires_in ? new Date(Date.now() + res.body.expires_in * 1000).toISOString() : null;
  mergeMeta(id, { token_expires_at: expiresAt, refreshed_at: db.now() });
  return { ok: true, expires_at: expiresAt };
}

/** 계정 수정: 이름·메모·글쓰기 페르소나·기본 계정, 토큰 교체(같은 계정 토큰만) */
async function update(ownerId, id, { label, memo, persona, is_default, access_token } = {}) {
  const r = rowOwned(ownerId, id);
  if (label !== undefined) patchRow(id, { label: String(label || '').trim().slice(0, 40) || null });
  if (memo !== undefined) patchRow(id, { memo: String(memo || '').trim().slice(0, 200) || null });
  if (persona !== undefined) {
    const P = persona && typeof persona === 'object' ? persona : null;
    const clean = P ? Object.fromEntries(Object.entries({ age: P.age, gender: P.gender, job: P.job, tone: P.tone, style: P.style, mode: P.mode }).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => [k, v.trim().slice(0, 30)])) : null;
    // 화자·말투 방식: 'custom' 일 때만 저장한 캐릭터를 쓰고 그 밖에는 AI 완전자동
    if (clean && clean.mode) clean.mode = clean.mode === 'custom' ? 'custom' : 'auto';
    patchRow(id, { persona: clean && Object.keys(clean).length ? db.S(clean) : null });
  }
  if (access_token) {
    const token = String(access_token).trim();
    creds.validateThreadsSecret({ access_token: token });
    const info = await me(ownerId, token);
    if (r.threads_user_id && r.threads_user_id !== 'me' && String(info.id) !== String(r.threads_user_id)) {
      throw new AppError('VALIDATION', { message: `이 토큰은 다른 계정(@${info.username})의 토큰이에요.`, hint: '다른 계정이면 "계정 추가"로 새로 등록하세요.', fields: ['access_token'] });
    }
    patchRow(id, { enc_secret: sec.encrypt(JSON.stringify({ access_token: token })), username: info.username || r.username, threads_user_id: String(info.id), status: 'connected', last_tested_at: db.now(), last_error_code: null, last_error_message: null });
    mergeMeta(id, { username: info.username, picture: info.threads_profile_picture_url || null, token_expires_at: null, refreshed_at: db.now(), token_set_at: db.now() });
    await checkInsights(ownerId, id);
  }
  if (is_default) {
    db.run('UPDATE threads_accounts SET is_default = 0 WHERE owner_id = ?', ownerId);
    patchRow(id, { is_default: 1 });
  }
  return getOwned(ownerId, id);
}

function remove(ownerId, id) {
  const r = rowOwned(ownerId, id);
  const active = db.one("SELECT COUNT(*) AS n FROM publication_jobs WHERE account_id = ? AND publication_status IN ('scheduled','publishing','waiting_media')", id).n;
  if (active) throw new AppError('CONFLICT', { message: `이 계정으로 예약된 게시 ${active}건이 있어요. 예약을 취소하거나 다른 계정으로 바꾼 뒤 삭제하세요.` });
  db.run('DELETE FROM threads_accounts WHERE id = ?', id);
  db.run("UPDATE daily_schedules SET enabled = 0 WHERE account_id = ?", id);
  db.run("UPDATE daily_posts SET status = 'cancelled' WHERE account_id = ? AND status IN ('pending','review','scheduled')", id);
  if (r.is_default) db.run('UPDATE threads_accounts SET is_default = 1 WHERE id = (SELECT id FROM threads_accounts WHERE owner_id = ? ORDER BY id LIMIT 1)', ownerId);
  return list(ownerId);
}

/** 백그라운드: 만료 10일 이내(또는 만료 정보 없이 하루 지난) 토큰 자동 갱신 */
async function refreshDue(logError) {
  for (const r of db.all("SELECT id, owner_id, meta, updated_at FROM threads_accounts WHERE status = 'connected'")) {
    const meta = db.J(r.meta, {});
    const exp = meta.token_expires_at ? new Date(meta.token_expires_at).getTime() : null;
    const unknownDue = !exp && Date.now() - new Date(meta.refreshed_at || r.updated_at).getTime() > 24 * 3600000;
    if ((exp && exp - Date.now() < 10 * 86400000) || unknownDue) {
      try { await refresh(r.id); } catch (e) { logError?.(r.owner_id, 'connection:threads', e, { step: 'auto_refresh', account_id: r.id }); }
    }
  }
}

/** 글쓰기용: 계정 페르소나 (없으면 null) */
function personaOf(ownerId, id) {
  if (!id) return null;
  const r = db.one('SELECT owner_id, persona FROM threads_accounts WHERE id = ?', id);
  return r && r.owner_id === ownerId && r.persona ? db.J(r.persona, null) : null;
}

module.exports = { personaOf, list, getOwned, resolve, add, exchangeAndAdd, test, refresh, update, remove, refreshDue, decorate };
