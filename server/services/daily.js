'use strict';
const crypto = require('node:crypto');
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const accounts = require('./accounts');
const humanize = require('./humanize');
const hooks = require('./hooks');
const threads = require('../providers/threads');
const { AppError } = require('../errors');
const { logError } = require('./logs');

/**
 * 자동 일상글: 계정을 꾸준히 활동 상태로 유지하고, 공감·대화를 불러 팔로워·반응을 쌓기 위한 짧은 일상 게시물.
 * - 계정별 스케줄: 요일(0=일~6=토, KST) × 시간(HH:MM, 여러 개) + 매번 같은 분에 올라가지 않게 ±분 흔들기
 * - 모드: auto = 만들어서 바로 발행 / review = 미리 만들어 두고 승인한 글만 발행
 * - 광고·링크·상품 언급 없음. 같은 주제·형식·첫 줄이 반복되지 않게 최근 글을 피한다.
 * - "좋아요 눌러줘·팔로우하면" 같은 반응 구걸 문구는 금지 (Threads 알고리즘이 노출을 줄이는 유형)
 */
const KST = 9 * 3600000;
const DAY_KO = ['일', '월', '화', '수', '목', '금', '토'];
const TONES = { casual: '편한 반말, 친구한테 말하듯', warm: '다정하고 따뜻한 말투(반말)', witty: '살짝 위트 있고 가벼운 말투(반말)', calm: '차분하고 담백한 말투(반말)' };
/**
 * 일상글 형식 (2026-12-16 개편): 밋밋한 일기 대신 스크롤을 멈추고 공감·댓글·저장·공유를 부르는 형식만 쓴다.
 * aim = 이 형식이 노리는 반응 · hook = 첫 줄을 여는 방식 (예시 소재가 아니라 결만 준다)
 */
const FORMATS = [
  { id: 'relatable_punch', label: '공감 저격 한 줄', aim: '공감·좋아요', hook: '"○○한 사람만 아는"처럼 읽는 사람을 콕 집는 한 줄로 시작 (상황 설명으로 시작하지 않기)',
    guide: '누구나 겪지만 말로는 잘 안 하는 사소한 순간을 1~2줄로 저격. 인사·근황·설명 없이 바로 그 장면. 마지막은 짧은 여운이나 한 줄 질문으로.' },
  { id: 'balance_game', label: '밸런스 게임', aim: '댓글·투표', hook: 'A vs B, 두 선택지만 던지는 첫 줄',
    guide: '평생 하나만 고르라면 같은, 정답이 없고 취향이 갈리는 가벼운 논쟁. 어느 쪽도 비하하지 않고 마지막에 "다들 어느 쪽?"처럼 고르게.' },
  { id: 'fail_story', label: '웃픈 일상 반전', aim: '댓글·공유', hook: '실패·민망함이 먼저 보이는 장면 한 줄 (결과부터)',
    guide: '오늘 있었던 듯한 짧은 실패담 2~3줄. 마지막에 자기 비하나 예상 밖 반전으로 웃기게. 아픈 이야기·피해 이야기·다른 사람 흉은 금지.' },
  { id: 'save_tip', label: '저장각 꿀팁', aim: '저장·공유', hook: '"이거 모르면 계속 손해"처럼 저장할 이유를 첫 줄에',
    guide: '정말 통하는 생활 요령 하나를 경험담처럼 구체적으로(재료·순서·타이밍 중 한 가지). 의학·금융·법률 조언 금지, 확인 안 된 사실 금지.' },
  { id: 'gen_vote', label: '세대·취향 투표', aim: '댓글', hook: '"○○부터 ○○까지"처럼 세대·취향 차이가 갈리는 지점을 한 줄로',
    guide: '세대·지역·취향에 따라 갈리는 사소한 차이를 던지고 어느 쪽인지 묻기. 누구도 무시하지 않는 가벼운 소재로.' },
  { id: 'reverse_rec', label: '역추천 요청', aim: '댓글·저장', hook: '내 물건·습관의 아쉬운 점을 한 줄로 털어놓기',
    guide: '내가 쓰는 물건이나 방식의 불만을 말하고 "다들 뭐 씀?"처럼 다른 사람 추천을 구하기. 브랜드·제품·링크 언급 없이, 받은 추천을 저장하고 싶게.' },
  { id: 'spend_talk', label: '소비 공감', aim: '공감·댓글', hook: '산 물건·쓴 돈에 대한 후회나 뿌듯함을 한 줄로 (가격·브랜드 없이)',
    guide: '소비 습관·충동구매·잘 산 물건 이야기를 공감 가게. 가격·브랜드·구매처·링크 금지, 특정 제품 추천 금지.' },
  { id: 'small_joy', label: '소소한 행복', aim: '좋아요·저장', hook: '아주 작은 장면 하나를 감각으로 (소리·온도·냄새)',
    guide: '요즘 좋았던 작은 것 1~2가지를 짧은 줄로. 감성 과잉·시적인 척 금지, 구체적인 장면 하나.' },
  { id: 'commute_pain', label: '출퇴근·직장 공감', aim: '공감·댓글', hook: '출근·퇴근·회사에서 다들 겪는 그 장면을 한 줄로',
    guide: '직장·학교·출퇴근의 웃픈 공통 경험. 특정 회사·사람을 지칭하지 않고, 마지막에 가벼운 질문이나 자기 합리화.' },
  { id: 'mood_weather', label: '계절·날씨 잡담', aim: '공감·댓글', hook: '오늘 날씨·계절에서 몸으로 느껴지는 것 하나',
    guide: '계절·날씨·요일 분위기에 붙은 지금 기분. 날씨 수치·예보를 단정하지 말고 느낌으로. 짧은 질문 하나로 맺기.' },
];
const DEFAULT_TOPICS = ['출근길', '퇴근 후', '점심메뉴', '회사 밥', '자취 살림', '집안일', '빨래', '설거지', '장보기', '소비 습관', '충동구매', '잘 산 물건', '아까운 지출',
  '카페', '커피', '야식', '배달음식', '편의점', '주말 루틴', '아침 루틴', '잠', '피로', '불면', '날씨', '계절 옷', '월요병', '금요일', '휴가 계획', '운동 다짐', '산책',
  '정리정돈', '휴대폰', '유튜브', '반려동물', '가족', '친구 약속'];
/** 첫 줄 후킹 규칙 (일기처럼 시작하는 밋밋한 글을 막는다) */
const HOOK_RULES = [
  '첫 줄이 이 글의 전부예요. "오늘 ~했다"·"요즘 ~한 편"처럼 일기를 시작하듯 쓰지 말고, 궁금증·공감·반전·손해·투표 중 하나로 바로 시작하세요.',
  '첫 줄은 8~22자. 읽는 사람이 "나 얘긴데?" 또는 "뭐지?" 하고 멈추는 말. 인사·날씨 보고·근황 보고로 시작 금지.',
  '첫 줄에서 결론이나 반전을 살짝 흘리고, 둘째 줄에서 이유·장면을 풀어 주세요.',
];
const SYSTEM = '당신은 Threads에 매일 짧은 일상을 올리는 한국인입니다. 광고·홍보 없이, 사람 냄새 나는 글을 씁니다.';
const SYSTEM_AUTO = '당신은 Threads에 매일 짧은 일상을 올리는 한국인입니다. 글마다 주제·요일·시간대에 가장 잘 맞는 화자와 말투를 스스로 골라, 그 사람이 실제로 쓴 것처럼 씁니다. 광고·홍보 없이 사람 냄새 나는 글만 씁니다.';
const BANNED_BAIT = /(좋아요\s?(눌러|부탁|해\s?줘)|팔로우\s?(하면|해\s?줘|부탁)|맞팔|선팔|리포스트\s?(해\s?줘|부탁)|공유\s?부탁|댓글\s?(달면|달아\s?주면)\s?\S*\s?(드림|줌|준다))/;

// ---------------- 스케줄 ----------------
function decorateSchedule(r) {
  if (!r) return null;
  return { ...r, enabled: !!r.enabled, days: db.J(r.days, []), times: db.J(r.times, []), topics: db.J(r.topics, []), persona_mode: r.persona_mode === 'custom' ? 'custom' : 'auto' };
}

function normalize(ownerId, input = {}, prev = null) {
  const v = { ...(prev || {}), ...input };
  const accountId = Number(v.account_id);
  accounts.getOwned(ownerId, accountId); // 본인 계정만
  const days = [...new Set((Array.isArray(v.days) ? v.days : []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  if (!days.length) throw new AppError('VALIDATION', { message: '요일을 하나 이상 고르세요.', fields: ['days'] });
  const times = [...new Set((Array.isArray(v.times) ? v.times : []).map((t) => String(t).trim()).filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)))].sort();
  if (!times.length) throw new AppError('VALIDATION', { message: '시간을 하나 이상 입력하세요 (예: 08:30).', fields: ['times'] });
  if (times.length > 4) throw new AppError('VALIDATION', { message: '하루 최대 4번까지 설정할 수 있어요.', fields: ['times'] });
  const jitter = Math.min(30, Math.max(0, Math.floor(Number(v.jitter_min ?? 15))));
  const topics = (Array.isArray(v.topics) ? v.topics : String(v.topics || '').split(/[,\n]/)).map((t) => String(t).trim()).filter(Boolean).slice(0, 30).map((t) => t.slice(0, 40));
  const tone = TONES[v.tone] ? v.tone : 'casual';
  const mode = v.mode === 'review' ? 'review' : 'auto';
  // 화자·말투 방식: auto = AI 완전자동(디폴트, AI가 시간대·트렌드에 맞춰 화자·말투를 고름) / custom = 캐릭터 설정(아래 persona·tone 사용)
  const persona_mode = v.persona_mode === 'custom' ? 'custom' : 'auto';
  return { account_id: accountId, name: String(v.name || '').trim().slice(0, 40) || null, enabled: v.enabled === false || v.enabled === 0 ? 0 : 1, days, times, jitter_min: jitter, persona: String(v.persona || '').trim().slice(0, 200) || null, topics, tone, mode, persona_mode };
}

function listSchedules(ownerId) {
  return db.all(`SELECT ds.*, ta.username AS account_username, ta.label AS account_label FROM daily_schedules ds LEFT JOIN threads_accounts ta ON ta.id = ds.account_id
      WHERE ds.owner_id = ? ORDER BY ds.id`, ownerId).map(decorateSchedule);
}
function scheduleOwned(ownerId, id) {
  const r = db.one('SELECT * FROM daily_schedules WHERE id = ?', id);
  if (!r || r.owner_id !== ownerId) throw new AppError('NOT_FOUND');
  return decorateSchedule(r);
}
function createSchedule(ownerId, input) {
  const n = normalize(ownerId, input);
  const id = Number(db.run(`INSERT INTO daily_schedules (owner_id, account_id, name, enabled, days, times, jitter_min, persona, topics, tone, mode, persona_mode) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ownerId, n.account_id, n.name, n.enabled, db.S(n.days), db.S(n.times), n.jitter_min, n.persona, db.S(n.topics), n.tone, n.mode, n.persona_mode).lastInsertRowid);
  return scheduleOwned(ownerId, id);
}
function updateSchedule(ownerId, id, input) {
  const prev = scheduleOwned(ownerId, id);
  const n = normalize(ownerId, input, prev);
  db.run(`UPDATE daily_schedules SET account_id=?, name=?, enabled=?, days=?, times=?, jitter_min=?, persona=?, topics=?, tone=?, mode=?, persona_mode=?, updated_at=? WHERE id=?`,
    n.account_id, n.name, n.enabled, db.S(n.days), db.S(n.times), n.jitter_min, n.persona, db.S(n.topics), n.tone, n.mode, n.persona_mode, db.now(), id);
  // 설정이 바뀌면 아직 만들지 않은 예정 글은 다시 계획 (계정·시간 변경 반영)
  db.run("DELETE FROM daily_posts WHERE schedule_id = ? AND status = 'pending'", id);
  if (!n.enabled) db.run("UPDATE daily_posts SET status = 'cancelled' WHERE schedule_id = ? AND status IN ('review','scheduled')", id);
  return scheduleOwned(ownerId, id);
}
function deleteSchedule(ownerId, id) {
  scheduleOwned(ownerId, id);
  db.run("UPDATE daily_posts SET status = 'cancelled' WHERE schedule_id = ? AND status IN ('pending','review','scheduled')", id);
  db.run('DELETE FROM daily_schedules WHERE id = ?', id);
  return listSchedules(ownerId);
}

// ---------------- 시간 계산 (KST) ----------------
const kstParts = (ms) => { const d = new Date(ms + KST); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), dow: d.getUTCDay(), hh: d.getUTCHours(), mi: d.getUTCMinutes() }; };
const pad = (n) => String(n).padStart(2, '0');
/** KST 날짜·시각 → UTC ms */
const kstToUtc = (y, m, d, hh, mi) => Date.UTC(y, m - 1, d, hh, mi) - KST;
/** 슬롯마다 고정된 흔들기(재계산해도 같은 값) */
function jitterMs(runKey, j) {
  if (!j) return 0;
  const h = crypto.createHash('sha256').update(runKey).digest().readUInt32BE(0);
  return ((h % (2 * j + 1)) - j) * 60000;
}

/** 앞으로 hours 시간 안의 슬롯 */
function upcomingSlots(s, now = Date.now(), hours = 30) {
  const out = [];
  for (let dayOff = 0; dayOff <= Math.ceil(hours / 24) + 1; dayOff++) {
    const p = kstParts(now + dayOff * 86400000);
    if (!s.days.includes(p.dow)) continue;
    for (const t of s.times) {
      const [hh, mi] = t.split(':').map(Number);
      const base = kstToUtc(p.y, p.m, p.d, hh, mi);
      const runKey = `${s.id}:${p.y}-${pad(p.m)}-${pad(p.d)}:${t}`;
      const at = base + jitterMs(runKey, s.jitter_min);
      if (at < now - 10 * 60000 || at > now + hours * 3600000) continue; // 지난 슬롯은 몰아서 올리지 않음
      out.push({ runKey, at, dow: p.dow, time: t });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** 예정 글 행 만들기 (중복 없음) */
function plan(now = Date.now()) {
  for (const r of db.all('SELECT * FROM daily_schedules WHERE enabled = 1')) {
    const s = decorateSchedule(r);
    for (const slot of upcomingSlots(s, now)) {
      db.run(`INSERT OR IGNORE INTO daily_posts (owner_id, schedule_id, account_id, run_key, status, scheduled_at) VALUES (?,?,?,?, 'pending', ?)`,
        s.owner_id, s.id, s.account_id, slot.runKey, new Date(slot.at).toISOString());
    }
  }
}

// ---------------- 글 생성 ----------------
function recentOf(accountId, limit = 15) {
  return db.all(`SELECT topic, post_text FROM daily_posts
      WHERE account_id = ? AND post_text IS NOT NULL AND status NOT IN ('cancelled','failed') ORDER BY id DESC LIMIT ?`, accountId, limit);
}
function season(ms) {
  const m = kstParts(ms).m;
  return m === 12 || m <= 2 ? '겨울' : m <= 5 ? '봄' : m <= 8 ? '여름' : '가을';
}
function timeOfDay(hh) {
  return hh < 6 ? '새벽' : hh < 11 ? '아침' : hh < 14 ? '점심' : hh < 18 ? '오후' : hh < 22 ? '저녁' : '밤';
}
function pickFormat(recentFormats, rand = Math.random) {
  const ok = FORMATS.filter((f) => !recentFormats.slice(0, 3).includes(f.id));
  return ok[Math.floor(rand() * ok.length)] || FORMATS[0];
}
function pickTopic(pool, recentTopics, rand = Math.random) {
  const list = pool.length ? pool : DEFAULT_TOPICS;
  const ok = list.filter((t) => !recentTopics.slice(0, Math.min(5, list.length - 1)).includes(t));
  return (ok.length ? ok : list)[Math.floor(rand() * (ok.length || list.length))];
}

/**
 * 최신 인기 쇼핑 스레드 분석(hooks.get)을 일상글에 가볍게 참고한다.
 * - 분석은 쇼핑 글에서 나온 것이라 소재·상품·문장을 가져오지 않고, 표현·텐션·전개 원리만 본다.
 * - DB 캐시가 없거나 오래됐거나 형식이 달라도 절대 실패하지 않는다(빈 목록).
 */
function trendHint(ownerId) {
  let h = null;
  try { h = hooks.get(ownerId); } catch { return []; }
  if (!h || typeof h !== 'object') return [];
  const list = (v, n) => (Array.isArray(v) ? v : []).map((x) => String(typeof x === 'object' ? (x?.how || x?.kind || '') : x || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, n);
  const out = [];
  const ex = list(h.new_expressions, 6);
  if (ex.length) out.push(`요즘 자주 보이는 표현(어울릴 때만, 억지로 넣지 않기): ${ex.join(', ')}`);
  const tr = (Array.isArray(h.triggers) ? h.triggers : []).filter((x) => x && x.kind && x.how).slice(0, 3).map((x) => `${String(x.kind).slice(0, 12)}=${String(x.how).slice(0, 60)}`);
  if (tr.length) out.push(`반응을 부르는 결: ${tr.join(' / ')}`);
  const hu = list(h.humor, 2);
  if (hu.length) out.push(`웃음 포인트: ${hu.join(' / ')}`);
  const st = list(h.structure, 2);
  if (st.length) out.push(`전개: ${st.join(' / ')}`);
  const en = list(h.endings, 2);
  if (en.length) out.push(`끝맺음: ${en.join(' / ')}`);
  const ad = list(h.ad_tone, 3);
  if (ad.length) out.push(`피할 광고투(일상글에도 금지): ${ad.join(' / ')}`);
  return out;
}

/**
 * 일상글 지시문 (순수 함수 — DB 없이도 만들 수 있게 분리, 테스트 대상)
 * persona_mode === 'custom' 일 때만 스케줄에 저장한 캐릭터·말투를 고정하고,
 * 'auto'(디폴트)면 시간대·요일·주제에 가장 공감을 끌 화자와 말투를 AI가 직접 고른다.
 */
function composePrompt({ schedule = {}, at = Date.now(), topic, fmt, firstLines = [], recentTexts = [], trend = [] } = {}) {
  const s = schedule || {};
  const auto = s.persona_mode !== 'custom';
  const kp = kstParts(at);
  const f = fmt || FORMATS[0];
  const personaLines = auto
    ? [
      '[화자 — AI가 고름] 아래 주제·요일·시간대에서 가장 공감을 끌 화자를 직접 정하세요(예: 월요일 아침이면 출근 전쟁 중인 사회초년생, 밤 야식이면 자취 몇 년 차). 나이·직업·상황은 글마다 달라도 되고, 정한 화자로 첫 줄부터 끝까지 일관되게.',
      '[말투 — AI가 고름] 그 화자가 실제로 쓸 법한 말투(친한 친구에게 말하듯 반말·썰체 등)를 골라 한 글 안에서 같게. 고정된 캐릭터를 흉내 내지 말고 지금 시간대·주제에 가장 자연스러운 목소리로.',
    ]
    : [
      `계정 캐릭터: ${s.persona || '평범한 20~30대, 소소한 일상을 기록하는 사람'}`,
      `말투: ${TONES[s.tone] || TONES.casual}`,
    ];
  const prompt = [
    'Threads에 올릴 짧은 일상글을 한국어로 쓰세요. 목표는 스크롤을 멈추게 하고, 공감·댓글·저장을 부르는 것.',
    `게시 시각: ${DAY_KO[kp.dow]}요일 ${timeOfDay(kp.hh)} (${pad(kp.hh)}:${pad(kp.mi)}), 계절: ${season(at)}`,
    `주제: ${topic}`,
    `형식: ${f.label} — ${f.guide} (이번 글의 목표: ${f.aim})`,
    `첫 줄 여는 법: ${f.hook}`,
    ...personaLines,
    '[첫 줄]',
    ...HOOK_RULES.map((r) => `- ${r}`),
    '분량: 40~200자, 짧은 줄바꿈 2~4줄. 이모지 0~2개, 해시태그 없음, 링크 없음, 상품·브랜드·광고 언급 없음.',
    '사실을 지어내지 마세요: 날씨·뉴스·특정 장소·숫자를 단정하지 말고 누구에게나 있을 법한 일로.',
    '정치·종교·혐오·성적인 내용, 의학·금융 조언 금지.',
    '"좋아요 눌러줘", "팔로우하면", "맞팔", "댓글 달면" 같은 반응 요청 문구는 절대 금지 (노출이 줄어요). 대신 자연스럽게 공감·의견을 나누고 싶게 만드세요.',
    ...humanize.RULES.slice(0, 6),
    trend.length ? `[요즘 스레드에서 반응 좋은 결 — 원리만 참고, 소재·문장 복사 금지]\n${trend.map((x) => `- ${x}`).join('\n')}` : '',
    firstLines.length ? `이 계정의 최근 글 첫 줄(비슷하게 시작하지 말 것):\n${firstLines.slice(0, 8).map((x) => `- ${x}`).join('\n')}` : '',
    recentTexts.length ? `최근 글(내용·표현 반복 금지):\n${recentTexts.slice(0, 5).map((x) => `- ${String(x).replace(/\n/g, ' / ').slice(0, 120)}`).join('\n')}` : '',
  ];
  return { system: auto ? SYSTEM_AUTO : SYSTEM, prompt: prompt.filter(Boolean).join('\n'), auto };
}

/** 일기처럼 시작하는 밋밋한 첫 줄 (다시 쓰기 요청 대상) */
const WEAK_HOOK = /^(오늘|어제|요즘)\s*(은|는|도|좀|했|이|에)?\s/;

async function writeText(ownerId, { system, prompt }) {
  const schema = { required: ['post_text', 'topic'], props: { post_text: '게시할 본문', topic: '이번 글의 주제 한두 단어' } };
  if (require('../providers/claude').configured(ownerId)) {
    const r = await require('../providers/claude').generateJSON({ ownerId, system, prompt,
      schema: { type: 'object', additionalProperties: false, required: schema.required, properties: { post_text: { type: 'string' }, topic: { type: 'string' } } } });
    return { json: r.json, model: r.model, krw: r.cost_krw || 0, provider: 'anthropic' };
  }
  const r = await require('../providers/gemini').generateJSON({ ownerId, system, parts: [{ text: prompt }], temperature: 0.9,
    schema: { type: 'OBJECT', required: schema.required, properties: { post_text: { type: 'STRING' }, topic: { type: 'STRING' } } } });
  return { json: r.json, model: r.model, krw: settings.getSection('budget').gemini_call_krw || 0, provider: 'gemini' };
}

/** 일상글 1개 생성 (사람 느낌 검사 → 문제 있으면 1회 다시 쓰기 → 서버 정리) */
async function generatePost(postId) {
  const p = db.one('SELECT * FROM daily_posts WHERE id = ?', postId);
  const s = p.schedule_id ? decorateSchedule(db.one('SELECT * FROM daily_schedules WHERE id = ?', p.schedule_id)) : { topics: [], tone: 'casual', persona: null, mode: 'auto', persona_mode: 'auto' };
  const at = new Date(p.scheduled_at).getTime();
  const recent = recentOf(p.account_id);
  const recentTexts = recent.map((r) => r.post_text);
  const recentFormats = db.all("SELECT generated_by FROM daily_posts WHERE account_id = ? AND generated_by LIKE '%|%' ORDER BY id DESC LIMIT 5", p.account_id).map((r) => String(r.generated_by).split('|')[1]);
  const fmt = pickFormat(recentFormats);
  // 주제: 사용자가 적어 둔 목록은 화자·말투와 별개로 존중하고, 비었으면 기본 주제로
  const topic = pickTopic(s.topics || [], recent.map((r) => r.topic));
  const firstLines = recentTexts.map((t) => String(t).split('\n').find((x) => x.trim()) || '').filter(Boolean);
  const trend = trendHint(p.owner_id);
  const { system, prompt } = composePrompt({ schedule: s, at, topic, fmt, firstLines, recentTexts, trend });
  let r = await writeText(p.owner_id, { system, prompt });
  let krw = r.krw;
  let text = String(r.json?.post_text || '').trim();
  const check = (t) => {
    const d = humanize.detect(t, { recentFirst: firstLines });
    const issues = d.issues.filter((i) => i.code !== 'AI_HASHTAG');
    if (BANNED_BAIT.test(t)) issues.push({ code: 'BAIT', message: '반응 요청 문구' });
    if ([...t].length > 300) issues.push({ code: 'TOO_LONG', message: '300자 초과' });
    if (/https?:\/\//.test(t)) issues.push({ code: 'LINK', message: '링크 포함' });
    const first = String(t).split('\n').map((x) => x.trim()).find(Boolean) || '';
    if (WEAK_HOOK.test(first)) issues.push({ code: 'WEAK_HOOK', message: '첫 줄이 일기처럼 시작해요' });
    if (humanize.copiedFrom(t, recentTexts, 14).length) issues.push({ code: 'REPEAT', message: '최근 글과 같은 문장' });
    return issues;
  };
  let issues = check(text);
  if (issues.length) {
    const r2 = await writeText(p.owner_id, { system, prompt: `${prompt}\n\n아래 초안의 문제를 고쳐 다시 쓰세요: ${issues.map((i) => i.message).join(' / ')}\n초안:\n${text}` });
    krw += r2.krw;
    const t2 = String(r2.json?.post_text || '').trim();
    if (t2 && check(t2).length <= issues.length) { text = t2; r = r2; issues = check(t2); }
  }
  text = humanize.cleanup(text).replace(/(^|\s)#[^\s#]+/g, '$1').replace(/https?:\/\/\S+/g, '').trim();
  if (!text || BANNED_BAIT.test(text)) throw new AppError('GENERATION_FAILED', { message: '일상글을 만들지 못했어요.', detail: issues.map((i) => i.message).join(', ') });
  if (krw) require('./budget').recordSpent({ ownerId: p.owner_id, provider: r.provider, modelId: r.model, krw, note: `자동 일상글 · 계정 #${p.account_id}`, status: r.provider === 'anthropic' ? 'actual_usage' : 'estimated' });
  const next = s.mode === 'review' ? 'review' : 'scheduled';
  db.run('UPDATE daily_posts SET post_text = ?, topic = ?, status = ?, generated_by = ?, cost_krw = cost_krw + ?, last_error_code = NULL, last_error_message = NULL WHERE id = ?',
    text, String(r.json?.topic || topic).slice(0, 40), next, `${r.model}|${fmt.id}`, krw, postId);
  return db.one('SELECT * FROM daily_posts WHERE id = ?', postId);
}

// ---------------- 발행 ----------------
async function publishPost(postId) {
  const p = db.one('SELECT * FROM daily_posts WHERE id = ?', postId);
  if (!p || !['scheduled', 'publishing'].includes(p.status)) return;
  db.run("UPDATE daily_posts SET status = 'publishing', attempts = attempts + 1 WHERE id = ?", postId);
  try {
    const acct = accounts.resolve(p.owner_id, p.account_id);
    let container = p.container_id;
    if (!container) {
      container = await threads.createContainer(p.owner_id, { media_type: 'TEXT', text: p.post_text }, acct);
      db.run('UPDATE daily_posts SET container_id = ? WHERE id = ?', container, postId);
    }
    let postIdOnThreads;
    try {
      postIdOnThreads = await threads.publish(p.owner_id, container, acct);
    } catch (e) {
      if (['PROVIDER_NETWORK', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE'].includes(e.code)) {
        db.run("UPDATE daily_posts SET status = 'verify_needed', last_error_code = ?, last_error_message = ? WHERE id = ?", e.code,
          '게시 응답을 받지 못했어요. 중복 게시를 막기 위해 자동으로 다시 올리지 않아요. Threads 프로필에서 게시 여부를 확인하세요.', postId);
        return;
      }
      throw e;
    }
    let permalink = null;
    try { permalink = (await threads.getPost(p.owner_id, postIdOnThreads, acct)).permalink || null; } catch { permalink = null; }
    db.run("UPDATE daily_posts SET status = 'published', platform_post_id = ?, permalink = ?, published_at = ?, last_error_code = NULL, last_error_message = NULL WHERE id = ?",
      postIdOnThreads, permalink, db.now(), postId);
  } catch (e) {
    logError(p.owner_id, 'daily', e, { daily_post_id: postId });
    // 토큰 만료 등은 자동 재시도하지 않음, 일시 오류는 2번까지 10분 뒤 재시도
    const transient = ['PROVIDER_RATE_LIMITED', 'PROVIDER_UNAVAILABLE'].includes(e.code) && p.attempts + 1 < 3;
    db.run('UPDATE daily_posts SET status = ?, scheduled_at = ?, last_error_code = ?, last_error_message = ? WHERE id = ?',
      transient ? 'scheduled' : 'failed', transient ? new Date(Date.now() + 10 * 60000).toISOString() : p.scheduled_at, e.code || 'PUBLISH_FAILED', `${e.message}${e.detail ? ` (${e.detail})` : ''}`, postId);
  }
}

// ---------------- 워커 ----------------
// 생성(느림: AI 호출)과 발행(빠름)을 나눠서, 글 생성이 오래 걸려도 예약 시각 발행이 밀리지 않게 한다
let generating = false;
let publishing = false;
const iso = (ms) => new Date(ms).toISOString();

/** 계획 + 글 생성 (느린 백그라운드 루프) */
async function generateDue(now = Date.now()) {
  if (generating) return;
  generating = true;
  try {
    plan(now);
    // 생성: 자동 모드는 발행 20분 전, 승인 모드는 하루 전부터 미리 (승인할 시간 확보)
    const due = db.all(`SELECT dp.id FROM daily_posts dp JOIN daily_schedules ds ON ds.id = dp.schedule_id
        WHERE dp.status = 'pending' AND ds.enabled = 1 AND (dp.lock_until IS NULL OR dp.lock_until < ?)
          AND dp.scheduled_at <= CASE ds.mode WHEN 'review' THEN ? ELSE ? END ORDER BY dp.scheduled_at LIMIT 5`, iso(now), iso(now + 24 * 3600000), iso(now + 20 * 60000));
    for (const { id } of due) {
      const p = db.one('SELECT owner_id FROM daily_posts WHERE id = ?', id);
      if (!creds.resolve(p.owner_id, 'anthropic', { required: false }) && !creds.resolve(p.owner_id, 'gemini', { required: false })) {
        db.run("UPDATE daily_posts SET status = 'failed', last_error_code = 'PROVIDER_NOT_CONFIGURED', last_error_message = '글 작성 AI(Claude 또는 Gemini)가 연결되어 있지 않아요.' WHERE id = ?", id);
        continue;
      }
      db.run('UPDATE daily_posts SET lock_until = ? WHERE id = ?', iso(now + 5 * 60000), id);
      try { await generatePost(id); } catch (e) {
        logError(p.owner_id, 'daily', e, { daily_post_id: id, step: 'generate' });
        db.run("UPDATE daily_posts SET status = 'failed', last_error_code = ?, last_error_message = ? WHERE id = ?", e.code || 'GENERATION_FAILED', `${e.message}${e.detail ? ` (${e.detail})` : ''}`, id);
      } finally { db.run('UPDATE daily_posts SET lock_until = NULL WHERE id = ?', id); }
    }
    // 승인 대기인데 발행 시각이 6시간 넘게 지나면 건너뜀
    db.run("UPDATE daily_posts SET status = 'skipped', last_error_message = '승인되지 않아 건너뛰었어요.' WHERE status = 'review' AND scheduled_at < ?", iso(now - 6 * 3600000));
  } finally { generating = false; }
}

/** 예약 시각이 된 글 발행 (빠른 발행 루프) */
async function publishDue(now = Date.now()) {
  if (publishing) return;
  publishing = true;
  try {
    for (const { id } of db.all(`SELECT id FROM daily_posts WHERE status IN ('scheduled','publishing') AND scheduled_at <= ? AND (lock_until IS NULL OR lock_until < ?) ORDER BY scheduled_at LIMIT 5`, iso(now), iso(now))) {
      db.run('UPDATE daily_posts SET lock_until = ? WHERE id = ?', iso(now + 3 * 60000), id);
      try { await publishPost(id); } finally { db.run('UPDATE daily_posts SET lock_until = NULL WHERE id = ?', id); }
    }
  } finally { publishing = false; }
}

async function tick(now = Date.now()) {
  await generateDue(now);
  await publishDue(now);
}

// ---------------- 화면용 ----------------
const POST_LABEL = { pending: '작성 예정', generating: '작성 중', review: '승인 대기', scheduled: '발행 예정', publishing: '발행 중', published: '발행 완료', failed: '실패', verify_needed: '게시 여부 확인 필요', skipped: '건너뜀', cancelled: '취소' };
function listPosts(ownerId, { limit = 60 } = {}) {
  return db.all(`SELECT dp.*, ta.username AS account_username, ta.label AS account_label FROM daily_posts dp LEFT JOIN threads_accounts ta ON ta.id = dp.account_id
      WHERE dp.owner_id = ? ORDER BY dp.scheduled_at DESC LIMIT ?`, ownerId, Math.min(200, limit))
    .map((r) => ({ ...r, status_label: POST_LABEL[r.status] || r.status, format: String(r.generated_by || '').split('|')[1] || null }));
}
function postOwned(ownerId, id) {
  const r = db.one('SELECT * FROM daily_posts WHERE id = ?', id);
  if (!r || r.owner_id !== ownerId) throw new AppError('NOT_FOUND');
  return r;
}
/** 승인 모드: 글 수정 + 승인 */
function approve(ownerId, id, { post_text } = {}) {
  const p = postOwned(ownerId, id);
  if (!['review', 'scheduled', 'failed'].includes(p.status)) throw new AppError('CONFLICT', { message: '승인할 수 없는 상태예요.' });
  const text = String(post_text ?? p.post_text ?? '').trim();
  if (!text) throw new AppError('VALIDATION', { message: '본문이 비어 있어요.' });
  if ([...text].length > 500) throw new AppError('VALIDATION', { message: 'Threads 본문은 500자 이하예요.' });
  const when = new Date(p.scheduled_at).getTime() < Date.now() ? db.now() : p.scheduled_at;
  db.run("UPDATE daily_posts SET post_text = ?, status = 'scheduled', scheduled_at = ?, container_id = NULL, last_error_code = NULL, last_error_message = NULL WHERE id = ?", text, when, id);
  return postOwned(ownerId, id);
}
function cancelPost(ownerId, id) {
  const p = postOwned(ownerId, id);
  if (!['pending', 'review', 'scheduled', 'failed'].includes(p.status)) throw new AppError('CONFLICT');
  db.run("UPDATE daily_posts SET status = 'cancelled' WHERE id = ?", id);
  return postOwned(ownerId, id);
}
function resolveVerify(ownerId, id, { published }) {
  const p = postOwned(ownerId, id);
  if (p.status !== 'verify_needed') throw new AppError('CONFLICT');
  if (published) db.run("UPDATE daily_posts SET status = 'published', published_at = ?, last_error_message = '사용자가 게시 확인' WHERE id = ?", db.now(), id);
  else db.run("UPDATE daily_posts SET status = 'scheduled', scheduled_at = ?, container_id = NULL WHERE id = ?", db.now(), id);
  return postOwned(ownerId, id);
}
/** 미리 써보기: 저장된 스케줄 설정으로 지금 글을 하나 만들어 승인 대기로 둔다 (바로 발행하지 않음) */
async function previewNow(ownerId, scheduleId) {
  const s = scheduleOwned(ownerId, scheduleId);
  const runKey = `${s.id}:preview:${Date.now()}`;
  const id = Number(db.run(`INSERT INTO daily_posts (owner_id, schedule_id, account_id, run_key, status, scheduled_at) VALUES (?,?,?,?, 'pending', ?)`,
    ownerId, s.id, s.account_id, runKey, new Date(Date.now() + 3600000).toISOString()).lastInsertRowid);
  try { await generatePost(id); } catch (e) { db.run("UPDATE daily_posts SET status = 'failed', last_error_code = ?, last_error_message = ? WHERE id = ?", e.code || 'GENERATION_FAILED', e.message, id); throw e; }
  db.run("UPDATE daily_posts SET status = 'review' WHERE id = ?", id);
  return postOwned(ownerId, id);
}
function nextRuns(ownerId, limit = 10) {
  const out = [];
  for (const s of listSchedules(ownerId).filter((x) => x.enabled)) for (const slot of upcomingSlots(s, Date.now(), 24 * 7)) out.push({ schedule_id: s.id, account: s.account_label || (s.account_username ? `@${s.account_username}` : `계정 #${s.account_id}`), at: new Date(slot.at).toISOString() });
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(0, limit);
}

module.exports = { generateDue, publishDue, TONES, FORMATS, DEFAULT_TOPICS, HOOK_RULES, BANNED_BAIT, WEAK_HOOK, composePrompt, trendHint, listSchedules, createSchedule, updateSchedule, deleteSchedule, upcomingSlots, plan, generatePost, publishPost, tick,
  listPosts, approve, cancelPost, resolveVerify, previewNow, nextRuns, kstToUtc, jitterMs };
