'use strict';
const db = require('../db');
const sec = require('../security');
const ig = require('../providers/instagram');
const fb = require('../providers/facebook');
const { AppError } = require('../errors');

/**
 * 인스타그램·페이스북 계정 (2026-12-15): Threads 와 함께 같은 미디어·같은 예약 시간에 올릴 계정.
 *  - 인스타그램: 프로페셔널(비즈니스·크리에이터) 계정의 Instagram 로그인 장기 토큰(60일, 자동 갱신)
 *  - 페이스북: 페이지 액세스 토큰. 사용자 토큰을 넣으면 관리하는 페이지 중에서 고른다 (개인 프로필에는 API로 올릴 수 없음)
 * 토큰은 AES-256-GCM 암호화 저장, 화면에는 마스킹 값만.
 */
const PLATFORMS = ['instagram', 'facebook'];
const LABEL = { instagram: '인스타그램', facebook: '페이스북' };

// 인스타그램 고정 문구 (2026-12-15 이 계정만의 문구로 새로 씀 — 다른 계정 문구·기호를 그대로 쓰지 않기).
// 같은 날 사용자 요청으로 댓글 DM 안내는 빼고 프로필링크로만 안내. {번호} {계정} (그리고 직접 넣으면 {키워드}) 은 게시할 때 채운다
// "프로필링크 {번호}" 는 예약할 때 번호를 바꿔 넣는 자리라 그대로 둔다 (igcaption.setLinkNo)
const IG_DEFAULTS = {
  dm_keyword: '나도',
  handle: '', // 비우면 연결한 계정의 @아이디
  next_link_no: 1, // 다음에 쓸 프로필링크(인포크) 번호
  body_block: '🔎 제품 링크는 프로필링크 {번호}번에 담아 뒀어요\n🛒 {계정} 프로필 위 링크를 누르면 바로 볼 수 있어요',
  comment_block: '🔗 프로필링크 {번호}번에서 제품을 바로 볼 수 있어요',
  disclosure: 'end', // 공정위 경제적 이해관계 표시 위치: end = 본문 끝(해시태그 위) · top = 본문 맨 앞
};

function igSettings(row) {
  const s = { ...IG_DEFAULTS, ...db.J(row?.settings, {}) };
  if (!s.handle) s.handle = row?.username ? `@${row.username}` : '';
  return s;
}

function decorate(r) {
  if (!r) return null;
  let masked = '';
  try { masked = sec.mask(JSON.parse(sec.decrypt(r.enc_secret)).access_token); } catch { masked = ''; }
  const meta = db.J(r.meta, {});
  return {
    id: r.id, platform: r.platform, platform_label: LABEL[r.platform], external_id: r.external_id, username: r.username || null, name: r.name || null, label: r.label || null,
    display: r.label || (r.platform === 'instagram' && r.username ? `@${r.username}` : r.name || `${LABEL[r.platform]} #${r.id}`),
    status: r.status, is_default: !!r.is_default, last_tested_at: r.last_tested_at, last_error_code: r.last_error_code, last_error_message: r.last_error_message,
    token_expires_at: meta.token_expires_at || null, picture: meta.picture || null, account_type: meta.account_type || null, masked_token: masked,
    settings: r.platform === 'instagram' ? igSettings(r) : {}, created_at: r.created_at,
    ...(r.platform === 'instagram' ? { ig_audio: meta.ig_audio ? { ok: !!meta.ig_audio.ok, page: meta.ig_audio.page || null, reason: meta.ig_audio.reason || null, checked_at: meta.ig_audio.checked_at || null } : null } : {}),
  };
}

function list(ownerId, platform = null) {
  return db.all(`SELECT * FROM social_accounts WHERE owner_id = ? ${platform ? 'AND platform = ?' : ''} ORDER BY platform, is_default DESC, id`, ...(platform ? [ownerId, platform] : [ownerId])).map(decorate);
}
function rowOwned(ownerId, id) {
  const r = db.one('SELECT * FROM social_accounts WHERE id = ?', id);
  if (!r || r.owner_id !== ownerId) throw new AppError('NOT_FOUND', { message: '연결한 계정을 찾을 수 없어요.' });
  return r;
}
const getOwned = (ownerId, id) => decorate(rowOwned(ownerId, id));

/** 게시에 쓸 계정 (토큰 포함) */
function resolve(ownerId, id) {
  const r = rowOwned(ownerId, Number(id));
  const s = JSON.parse(sec.decrypt(r.enc_secret));
  return { id: r.id, owner_id: r.owner_id, platform: r.platform, external_id: r.external_id, username: r.username, name: r.name, access_token: s.access_token, settings: r.platform === 'instagram' ? igSettings(r) : {}, _row: r };
}

function patchRow(id, patch) {
  const sets = []; const vals = [];
  for (const [k, v] of Object.entries(patch)) { sets.push(`${k} = ?`); vals.push(v); }
  sets.push('updated_at = ?'); vals.push(db.now());
  db.run(`UPDATE social_accounts SET ${sets.join(', ')} WHERE id = ?`, ...vals, id);
}
function mergeMeta(id, patch) {
  const r = db.one('SELECT meta FROM social_accounts WHERE id = ?', id);
  patchRow(id, { meta: db.S({ ...db.J(r?.meta, {}), ...patch }) });
}

function cleanToken(t, platform) {
  const token = String(t || '').trim();
  if (token.length < 40 || /\s/.test(token)) throw new AppError('VALIDATION', { message: '액세스 토큰을 확인해 주세요 (공백 없이 통째로 붙여 넣기).', fields: ['access_token'] });
  if (/^TH/.test(token)) throw new AppError('VALIDATION', { message: '이건 Threads 토큰이에요. Threads 계정은 위쪽 "Threads 계정"에서 추가하세요.', fields: ['access_token'] });
  if (platform === 'facebook' && /^IG/.test(token)) throw new AppError('VALIDATION', { message: '이건 인스타그램 토큰이에요. 인스타그램 계정 추가에서 넣으세요.', fields: ['access_token'] });
  return token;
}

function upsert(ownerId, platform, { external_id, username, name, token, meta, label }) {
  const enc = sec.encrypt(JSON.stringify({ access_token: token }));
  const exists = db.one('SELECT * FROM social_accounts WHERE owner_id = ? AND platform = ? AND external_id = ?', ownerId, platform, String(external_id));
  if (exists) {
    patchRow(exists.id, { enc_secret: enc, username: username || null, name: name || null, status: 'connected', last_tested_at: db.now(), last_error_code: null, last_error_message: null, ...(label ? { label: String(label).slice(0, 40) } : {}) });
    mergeMeta(exists.id, { ...meta, token_set_at: db.now() });
    return exists.id;
  }
  const first = !db.one('SELECT id FROM social_accounts WHERE owner_id = ? AND platform = ?', ownerId, platform);
  return Number(db.run(`INSERT INTO social_accounts (owner_id, platform, external_id, username, name, label, enc_secret, meta, status, last_tested_at, is_default) VALUES (?,?,?,?,?,?,?,?, 'connected', ?, ?)`,
    ownerId, platform, String(external_id), username || null, name || null, label ? String(label).slice(0, 40) : null, enc, db.S({ ...meta, token_set_at: db.now() }), db.now(), first ? 1 : 0).lastInsertRowid);
}

async function igInfo(ownerId, token) {
  let info;
  try { info = await ig.me(ownerId, token); } catch (e) {
    if (['PROVIDER_AUTH_FAILED', 'PROVIDER_BAD_REQUEST'].includes(e.code)) {
      e.message = '인스타그램 액세스 토큰이 유효하지 않아요(만료·형식 오류·다른 서비스 토큰).';
      e.hint = 'Meta 개발자 앱 → 사용 사례 "Instagram API" → "Instagram 로그인을 통한 API 설정" → 액세스 토큰 생성에서 게시할 계정의 토큰을 만들어 넣으세요.';
    }
    throw e;
  }
  const id = info.user_id || info.id;
  if (!id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'instagram', detail: '계정 ID 없음' });
  if (info.account_type && !['BUSINESS', 'MEDIA_CREATOR', 'CREATOR'].includes(String(info.account_type).toUpperCase())) {
    throw new AppError('VALIDATION', { message: `@${info.username} 은(는) 개인 계정이라 API로 게시할 수 없어요.`, hint: '인스타그램 앱 → 설정 → 계정 유형 및 도구 → 프로페셔널 계정으로 전환(비즈니스·크리에이터)한 뒤 토큰을 다시 만들어 주세요.' });
  }
  return { id: String(id), username: info.username || null, name: info.name || null, picture: info.profile_picture_url || null, account_type: info.account_type || null };
}

/** 인스타그램 계정 추가 (같은 계정이면 토큰만 교체) */
async function addInstagram(ownerId, { access_token, label, expires_in } = {}) {
  const token = cleanToken(access_token, 'instagram');
  const info = await igInfo(ownerId, token);
  const id = upsert(ownerId, 'instagram', { external_id: info.id, username: info.username, name: info.name, token, label,
    meta: { picture: info.picture, account_type: info.account_type, token_expires_at: new Date(Date.now() + (expires_in || 60 * 86400) * 1000).toISOString() } });
  return { account: getOwned(ownerId, id) };
}

/**
 * 페이스북 페이지 추가. 페이지 토큰이면 그 페이지, 사용자 토큰이면 관리하는 페이지 목록에서 page_id 로 고른다
 * (페이지가 하나뿐이면 그 페이지). 고를 페이지가 여러 개면 { choose: [...] } 를 돌려준다.
 */
async function addFacebook(ownerId, { access_token, page_id, label, app_id, app_secret } = {}) {
  let token = cleanToken(access_token, 'facebook');
  // 앱 ID·시크릿을 함께 주면 단기 사용자 토큰을 장기 토큰으로 바꾼 뒤 페이지 토큰을 받는다 (시크릿은 저장하지 않음)
  if (app_id || app_secret) {
    if (!/^\d{5,20}$/.test(String(app_id || '').trim()) || String(app_secret || '').trim().length < 16) throw new AppError('VALIDATION', { message: '앱 ID(숫자)와 앱 시크릿을 확인해 주세요.', fields: ['app_id', 'app_secret'] });
    try { token = (await fb.exchangeToken(ownerId, { app_id: String(app_id).trim(), app_secret: String(app_secret).trim(), token })).access_token; } catch (e) {
      if (['PROVIDER_AUTH_FAILED', 'PROVIDER_BAD_REQUEST'].includes(e.code)) { e.message = '장기 토큰으로 바꾸지 못했어요 (토큰 만료 또는 앱 ID·시크릿 불일치).'; e.hint = '토큰을 만든 앱의 앱 ID·앱 시크릿(앱 설정 → 기본 설정)인지 확인하고, 토큰을 새로 만들어 바로 넣어 주세요.'; }
      throw e;
    }
  }
  let pages;
  try { pages = await fb.managedPages(ownerId, token); } catch (e) {
    if (e.code === 'PROVIDER_AUTH_FAILED') { e.message = '페이스북 액세스 토큰이 유효하지 않아요(만료·형식 오류).'; e.hint = 'Meta 개발자 도구(그래프 API 탐색기)에서 pages_manage_posts·pages_manage_engagement·pages_read_engagement 권한으로 토큰을 만들어 넣으세요.'; }
    throw e;
  }
  let pick;
  if (pages.length) {
    pick = page_id ? pages.find((x) => String(x.id) === String(page_id)) : pages.length === 1 ? pages[0] : null;
    if (page_id && !pick) throw new AppError('VALIDATION', { message: '이 토큰으로 관리하는 페이지가 아니에요.', fields: ['page_id'] });
    if (!pick) return { choose: pages.map((x) => ({ id: String(x.id), name: x.name, picture: x.picture?.data?.url || null })) };
    const tasks = Array.isArray(pick.tasks) ? pick.tasks : [];
    if (tasks.length && !tasks.some((t) => ['CREATE_CONTENT', 'MANAGE'].includes(t))) {
      throw new AppError('VALIDATION', { message: `"${pick.name}" 페이지에 글을 올릴 권한이 없어요.`, hint: '페이지 설정 → 페이지 액세스에서 콘텐츠 권한이 있는 계정으로 토큰을 만들어 주세요.' });
    }
    const id = upsert(ownerId, 'facebook', { external_id: pick.id, name: pick.name, token: pick.access_token, label, meta: { picture: pick.picture?.data?.url || null, from_user_token: true } });
    return { account: getOwned(ownerId, id) };
  }
  const pg = await fb.page(ownerId, token);
  if (!pg?.id) throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'facebook', detail: '페이지 ID 없음' });
  const id = upsert(ownerId, 'facebook', { external_id: pg.id, name: pg.name, token, label, meta: { picture: pg.picture?.data?.url || null } });
  return { account: getOwned(ownerId, id) };
}

async function test(ownerId, id) {
  const a = resolve(ownerId, id);
  try {
    if (a.platform === 'instagram') {
      const info = await igInfo(ownerId, a.access_token);
      patchRow(a.id, { username: info.username || a.username, status: 'connected', last_tested_at: db.now(), last_error_code: null, last_error_message: null });
      let limit = null;
      try { limit = await ig.publishingLimit(ownerId, a); } catch { limit = null; }
      mergeMeta(a.id, { picture: info.picture, account_type: info.account_type, ...(limit ? { publishing_used: limit.used, publishing_total: limit.total } : {}) });
    } else {
      const pg = await fb.page(ownerId, a.access_token);
      patchRow(a.id, { name: pg?.name || a.name, status: 'connected', last_tested_at: db.now(), last_error_code: null, last_error_message: null });
      mergeMeta(a.id, { picture: pg?.picture?.data?.url || null });
    }
    return getOwned(ownerId, a.id);
  } catch (e) {
    patchRow(a.id, { status: 'error', last_tested_at: db.now(), last_error_code: e.code || 'ERROR', last_error_message: `${e.message}${e.detail ? ` (${e.detail})` : ''}`.slice(0, 400) });
    throw e;
  }
}

/** 인스타그램 장기 토큰 갱신 */
async function refresh(id) {
  const r = db.one('SELECT * FROM social_accounts WHERE id = ?', id);
  if (!r) throw new AppError('NOT_FOUND');
  if (r.platform !== 'instagram') return { ok: true, skipped: true };
  const a = resolve(r.owner_id, id);
  const t = await ig.refreshToken(r.owner_id, a.access_token);
  patchRow(id, { enc_secret: sec.encrypt(JSON.stringify({ access_token: t.access_token })) });
  const expiresAt = t.expires_in ? new Date(Date.now() + t.expires_in * 1000).toISOString() : null;
  mergeMeta(id, { token_expires_at: expiresAt, refreshed_at: db.now() });
  return { ok: true, expires_at: expiresAt };
}
/** 백그라운드: 만료 10일 이내 인스타그램 토큰 자동 갱신 */
async function refreshDue(logError) {
  for (const r of db.all("SELECT id, owner_id, meta, updated_at FROM social_accounts WHERE platform = 'instagram' AND status = 'connected'")) {
    const meta = db.J(r.meta, {});
    const exp = meta.token_expires_at ? Date.parse(meta.token_expires_at) : null;
    const set = Date.parse(meta.refreshed_at || meta.token_set_at || r.updated_at);
    if (exp && exp - Date.now() < 10 * 86400000 && Date.now() - set > 24 * 3600000) {
      try { await refresh(r.id); } catch (e) { logError?.(r.owner_id, 'connection:instagram', e, { step: 'auto_refresh', account_id: r.id }); }
    }
  }
}

const TEMPLATE_MAX = 600;
/** 수정: 이름·기본 계정·토큰 교체(같은 계정만)·인스타그램 고정 문구 설정 */
async function update(ownerId, id, { label, is_default, access_token, settings } = {}) {
  const r = rowOwned(ownerId, id);
  if (label !== undefined) patchRow(id, { label: String(label || '').trim().slice(0, 40) || null });
  if (access_token) {
    const token = cleanToken(access_token, r.platform);
    if (r.platform === 'instagram') {
      const info = await igInfo(ownerId, token);
      if (info.id !== r.external_id) throw new AppError('VALIDATION', { message: `이 토큰은 다른 계정(@${info.username})의 토큰이에요.`, hint: '다른 계정이면 "계정 추가"로 새로 등록하세요.', fields: ['access_token'] });
      patchRow(id, { enc_secret: sec.encrypt(JSON.stringify({ access_token: token })), username: info.username, status: 'connected', last_error_code: null, last_error_message: null });
      mergeMeta(id, { token_expires_at: new Date(Date.now() + 60 * 86400000).toISOString(), token_set_at: db.now(), refreshed_at: null });
    } else {
      const out = await addFacebook(ownerId, { access_token: token, page_id: r.external_id });
      if (out.choose || out.account.id !== r.id) throw new AppError('VALIDATION', { message: '이 토큰으로는 이 페이지를 찾을 수 없어요.', fields: ['access_token'] });
    }
  }
  if (settings && r.platform === 'instagram') {
    const cur = { ...IG_DEFAULTS, ...db.J(r.settings, {}) };
    const v = { ...cur };
    if (settings.dm_keyword !== undefined) {
      const k = String(settings.dm_keyword || '').trim();
      if (!k || k.length > 20 || /\s{2,}|["\n]/.test(k)) throw new AppError('VALIDATION', { message: 'DM 키워드는 20자 이내 한 단어로 넣어 주세요 (예: 나도).', fields: ['dm_keyword'] });
      v.dm_keyword = k;
    }
    if (settings.handle !== undefined) {
      const h = String(settings.handle || '').trim();
      if (h && !/^@[A-Za-z0-9._]{1,30}$/.test(h)) throw new AppError('VALIDATION', { message: '바로가기 계정은 @아이디 형식으로 넣어 주세요 (예: @headbuyer.zip).', fields: ['handle'] });
      v.handle = h;
    }
    if (settings.next_link_no !== undefined) {
      const n = Number(String(settings.next_link_no).trim().replace(/[.\s]+$/, '')); // "025." 처럼 넣어도 25
      if (!Number.isInteger(n) || n < 1 || n > 99999) throw new AppError('VALIDATION', { message: '다음 프로필링크 번호는 1~99999 사이 숫자로 넣어 주세요.', fields: ['next_link_no'] });
      v.next_link_no = n;
    }
    for (const k of ['body_block', 'comment_block']) {
      if (settings[k] === undefined) continue;
      const t = String(settings[k] || '').replace(/\r/g, '').trim();
      if (!t || t.length > TEMPLATE_MAX) throw new AppError('VALIDATION', { message: `고정 문구는 1~${TEMPLATE_MAX}자로 넣어 주세요.`, fields: [k] });
      if (/https?:\/\//i.test(t)) throw new AppError('VALIDATION', { message: '인스타그램 고정 문구에는 링크를 넣지 않아요 (링크는 프로필링크로).', fields: [k] });
      if (k === 'body_block' && !t.includes('{번호}')) throw new AppError('VALIDATION', { message: '본문 고정 문구에는 프로필링크 번호 자리 {번호} 가 있어야 해요.', fields: [k] });
      v[k] = t;
    }
    if (settings.disclosure !== undefined) v.disclosure = settings.disclosure === 'top' ? 'top' : 'end';
    if (settings.reel_title_style !== undefined) v.reel_title_style = require('./reeltitle').style(settings.reel_title_style);
    patchRow(id, { settings: db.S(v) });
  }
  if (is_default) {
    db.run('UPDATE social_accounts SET is_default = 0 WHERE owner_id = ? AND platform = ?', ownerId, r.platform);
    patchRow(id, { is_default: 1 });
  }
  return getOwned(ownerId, id);
}

function remove(ownerId, id) {
  const r = rowOwned(ownerId, id);
  const active = db.one("SELECT COUNT(*) AS n FROM platform_posts WHERE account_id = ? AND status IN ('scheduled','publishing','waiting_media')", id).n;
  if (active) throw new AppError('CONFLICT', { message: `이 계정으로 예약된 게시 ${active}건이 있어요. 예약을 취소한 뒤 삭제하세요.` });
  db.run('DELETE FROM social_accounts WHERE id = ?', id);
  if (r.is_default) db.run('UPDATE social_accounts SET is_default = 1 WHERE id = (SELECT id FROM social_accounts WHERE owner_id = ? AND platform = ? ORDER BY id LIMIT 1)', ownerId, r.platform);
  return list(ownerId);
}

/** 프로필링크 번호 하나 받기 (예약할 때) — 다음 번호를 1 올린다 */
function takeLinkNo(accountId) {
  const r = db.one('SELECT * FROM social_accounts WHERE id = ?', accountId);
  const s = { ...IG_DEFAULTS, ...db.J(r?.settings, {}) };
  const no = Math.max(1, Number(s.next_link_no) || 1);
  db.run('UPDATE social_accounts SET settings = ?, updated_at = ? WHERE id = ?', db.S({ ...s, next_link_no: no + 1 }), db.now(), accountId);
  return no;
}

/** 영상 타이틀 스타일: 예약할 때 고른 걸 이 계정의 다음 기본으로 */
function rememberReelStyle(accountId, st) {
  const r = db.one("SELECT settings FROM social_accounts WHERE id = ? AND platform = 'instagram'", accountId);
  if (!r) return;
  const s = db.J(r.settings, {});
  const v = require('./reeltitle').style(st);
  if (JSON.stringify(s.reel_title_style || null) === JSON.stringify(v)) return;
  db.run('UPDATE social_accounts SET settings = ?, updated_at = ? WHERE id = ?', db.S({ ...s, reel_title_style: v }), db.now(), accountId);
}

/**
 * 인스타그램 음악(오디오 API)을 쓸 수 있는지: 같은 사람이 연결한 페이스북 페이지 중 이 인스타그램 계정이 연결된 페이지를 찾는다.
 * (인스타그램 음악은 페이스북 로그인 토큰으로만 쓸 수 있어서, 페이스북 페이지 토큰으로 인스타그램에 올린다)
 * 반환 { ok, fb_account_id, ig_user_id, page, reason, checked_at } — 계정 메타에 담아 두고 하루(못 찾았으면 6시간)마다 다시 확인
 */
async function igAudioLink(ownerId, igAccountId, { force = false } = {}) {
  const ig = rowOwned(ownerId, Number(igAccountId));
  if (ig.platform !== 'instagram') throw new AppError('VALIDATION', { message: '인스타그램 계정이 아니에요.' });
  const meta = db.J(ig.meta, {});
  const have = meta.ig_audio;
  const ttl = have?.ok ? 24 * 3600000 : 6 * 3600000;
  if (!force && have?.checked_at && Date.now() - Date.parse(have.checked_at) < ttl) return have;
  const pages = db.all("SELECT id, name FROM social_accounts WHERE owner_id = ? AND platform = 'facebook' AND status != 'error' ORDER BY is_default DESC, id", ownerId);
  let out = { ok: false, reason: pages.length ? '연결한 페이스북 페이지에 이 인스타그램 계정이 연결되어 있지 않아요.' : '페이스북 페이지가 연결되어 있지 않아요.', checked_at: db.now() };
  const errs = [];
  for (const pg of pages) {
    try {
      const fbAcct = resolve(ownerId, pg.id);
      const linked = await fb.linkedInstagram(ownerId, fbAcct);
      if (!linked) continue;
      const same = String(linked.id) === String(ig.external_id) || (linked.username && ig.username && linked.username.toLowerCase() === ig.username.toLowerCase());
      if (same) { out = { ok: true, fb_account_id: pg.id, ig_user_id: linked.id, page: pg.name || null, checked_at: db.now() }; break; }
    } catch (e) { errs.push(`${pg.name || `페이지 #${pg.id}`}: ${e.message || e.code || ''}`.trim()); }
  }
  if (!out.ok && errs.length) out.reason = `페이스북 페이지에서 연결된 인스타그램을 확인하지 못했어요 (토큰에 instagram_basic 권한 필요). ${errs[0]}`.slice(0, 300);
  mergeMeta(ig.id, { ig_audio: out });
  return out;
}

/** 인스타그램 음악을 쓰다 권한 오류가 나면 계정에 적어 둠 (화면에 안내, 6시간 뒤 다시 확인) */
function noteIgAudio(accountId, e) {
  if (!accountId || !['PROVIDER_AUTH_FAILED', 'PROVIDER_FORBIDDEN', 'PROVIDER_BAD_REQUEST'].includes(e?.code)) return;
  try { mergeMeta(Number(accountId), { ig_audio: { ok: false, reason: `인스타그램 음악을 쓸 권한이 없어요 (페이스북 토큰에 instagram_basic · instagram_content_publish 권한 필요): ${e.message || ''}`.slice(0, 300), checked_at: db.now() } }); } catch { /* 무시 */ }
}

module.exports = { noteIgAudio, igAudioLink, rememberReelStyle, PLATFORMS, LABEL, IG_DEFAULTS, igSettings, list, getOwned, resolve, addInstagram, addFacebook, test, refresh, refreshDue, update, remove, takeLinkNo, decorate };
