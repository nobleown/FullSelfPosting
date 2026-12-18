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
 * 일상글 형식 (2026-12-18 개편): 밋밋한 일기·감성형·뻔한 양자택일을 버리고
 * 스크롤 정지 → 참견 댓글·좋아요·리포스트·저장 → 팔로우를 부르는 바이럴 형식만 쓴다.
 * aim = 이 형식이 노리는 반응 · hook = 첫 줄을 여는 방식 (예시 소재가 아니라 결만 준다)
 */
const FORMATS = [
  { id: 'hot_take', label: '소신 발언·참견 유발', aim: '댓글·리포스트·팔로우', hook: '"~는 별로다"·"~가 맞다"처럼 한쪽 편을 드는 단정으로 시작',
    guide: '생활·소비·예절에서 다들 은근 반대하지만 나는 이렇게 본다는 소신을 한쪽으로 기울여 던지기. 착하게 양쪽 다 맞다고 하지 말고 구체적인 행동·장면 하나를 근거로 박아 넣어 참견 댓글을 부르기. 인신공격·비하·정치·종교 금지.' },
  { id: 'fact_punch', label: '초짧은 팩트 폭격', aim: '좋아요·리포스트', hook: '길게 설명하지 않고 1~2줄, 15~45자로 찔리는 한마디만',
    guide: '누구나 알지만 제대로 말해 본 적 없는 생활·소비·관계의 진실을 한두 줄로 찔러 주기. 부연·서론·설명 붙이지 말고 툭 던지고 끝내기. 확인 안 된 통계·수치·연구 결과는 쓰지 않기.' },
  { id: 'save_tip', label: '저장각 실전 기준', aim: '저장·팔로우', hook: '"이거 모르면 계속 손해"처럼 저장할 이유를 첫 줄에',
    guide: '추상적인 조언 대신 바로 써먹을 구체적인 생활·소비 기준이나 순서·수치를 2~4줄로. 재료·순서·타이밍·가격대 기준 중 하나를 실제 경험에서 나온 듯 구체적으로. 브랜드·상품·링크·광고 금지, 의학·금융·법률 조언·확인 안 된 사실 금지.' },
  { id: 'fail_flip', label: '웃픈 소비·생활 실패 반전', aim: '댓글·공유·좋아요', hook: '서론 없이 실패·민망함 결과 한 줄부터',
    guide: '소비·살림·자취에서 있었을 법한 짧은 실패담 2~3줄. 서론 없이 결과부터 털어놓고 마지막에 자기 비하나 예상 밖 반전으로 웃기게. 아픈 이야기·피해 이야기·다른 사람 흉 금지.' },
  { id: 'reality_dilemma', label: '현실 딜레마 참견', aim: '댓글·공감', hook: '내가 실제로 겪은 구체적 선택 상황을 한 줄로 (내 선택은 이미 정해져 있음)',
    guide: '돈·시간·관계 사이에서 현실적으로 답이 안 나는 상황을 구체적으로 던지고, 나는 이렇게 했다는 선택을 밝히기. "다들 어느 쪽?" 같은 설문 대신 내 선택에 대한 참견·반대를 부르는 한 줄로 끝내기.' },
  { id: 'taste_callout', label: '취향 저격 콕 집기', aim: '좋아요·댓글·저장', hook: '"○○하는 사람만 아는"·"○○ 안 하는 사람 특징"처럼 읽는 사람을 콕 집는 한 줄',
    guide: '사소한 생활 습관·소비 취향에서 은근히 갈리는 특정 부류를 재미있게 저격하기. 비하가 아니라 "나 얘긴데" 하고 웃으며 태그하고 싶게. 한쪽을 깎아내리지 말고 구체적인 행동 하나로 묘사.' },
  { id: 'household_rule', label: '살림·생활 룰 소신', aim: '저장·댓글·팔로우', hook: '"우리 집은 ○○ 안 한다"·"○○은 이렇게 하는 게 맞다"처럼 생활 룰을 단정으로',
    guide: '빨래·설거지·정리·장보기·냉장고 관리처럼 매일 반복되는 집안일에서 내가 정한 기준이나 순서를 소신 있게 제시. 왜 그렇게 하는지 이유도 한 줄. 다른 방식에 대한 참견 댓글이 달릴 만큼 구체적으로.' },
  { id: 'work_spine', label: '직장·사회 뼈 때림', aim: '공감·리포스트·댓글', hook: '회사·학교·출퇴근에서 다들 느끼지만 말 안 하는 현실을 단정 한 줄로',
    guide: '직장·사회생활에서 은근히 공감하지만 선뜻 말 못 하는 뼈 때리는 사실이나 처세 기준을 한쪽 편 들어 말하기. 특정 회사·사람을 지칭하지 않고, 신입·팀장 같은 역할 비하나 세대 갈등은 피하기.' },
  { id: 'spend_benchmark', label: '소비 기준·호구 탈출', aim: '저장·공유·팔로우', hook: '"이 가격이면 ○○는 사지 마라"처럼 소비 기준을 단정으로',
    guide: '충동구매·구독·배달·온라인 쇼핑에서 돈 새는 지점과 아끼는 기준을 구체적인 금액대·빈도·순서로 제시. 브랜드·상품 추천 금지, 누구나 적용할 수 있는 기준으로.' },
  { id: 'pet_peeve', label: '은근한 민폐·예민 포인트', aim: '댓글·공유·좋아요', hook: '"○○만 하는 사람 진짜 이해 안 됨"처럼 은근히 다들 예민한 지점을 단정으로',
    guide: '일상에서 은근히 많은 사람이 속으로 예민해하는 행동·매너 한 가지를 구체적으로 콕 집기. 사람 자체를 비하하지 말고 행동만 다루기. 참견과 동조 댓글이 갈릴 만하게.' },
];
const DEFAULT_TOPICS = ['출근길', '퇴근 후', '점심메뉴', '회사 밥', '자취 살림', '집안일', '빨래', '설거지', '장보기', '소비 습관', '충동구매', '잘 산 물건', '아까운 지출',
  '카페', '커피', '야식', '배달음식', '편의점', '주말 루틴', '아침 루틴', '잠', '피로', '불면', '날씨', '계절 옷', '월요병', '금요일', '휴가 계획', '운동 다짐', '산책',
  '정리정돈', '휴대폰', '유튜브', '반려동물', '가족', '친구 약속', '소비 기준', '살림 룰', '직장 처세', '배달비', '구독료', '중고거래', '가계부', '매너', '회의', '통근', '커피값', '장바구니', '환불'];
/** 첫 줄 후킹 규칙 (일기처럼 시작하는 밋밋한 글을 막는다) */
const HOOK_RULES = [
  '첫 줄이 이 글의 전부예요. "오늘 ~했다"·"요즘 ~한 편"처럼 일기를 시작하듯 쓰지 말고, 소신·손해·반전·찔리는 팩트·궁금증 중 하나로 바로 시작하세요.',
  '첫 줄은 8~22자. 읽는 사람이 "나 얘긴데?" 또는 "뭐지?" 하고 멈추는 말. 인사·날씨 보고·근황 보고로 시작 금지.',
  '첫 줄에서 결론이나 반전을 살짝 흘리고, 둘째 줄에서 이유·장면을 풀어 주세요.',
  '요일("월요일"·"화요일"…)과 시각("8시 50분"·"저녁 9시"…)을 본문에 직접 쓰지 마세요. 게시 시각은 시간대 분위기만 참고.',
  '마지막 줄은 "다들 어느 쪽이야?"·"너희는 어때?"·"다들 이런 거 있지?" 같은 뻔한 설문·동의 구걸로 끝내지 말고, 여운·반전·한마디 펀치·구체적인 참견 포인트로 끝내세요.',
];
const SYSTEM = '당신은 Threads에 매일 짧은 일상을 올리는 한국인입니다. 광고·홍보 없이, 사람 냄새 나는 글을 씁니다.';
const SYSTEM_AUTO = '당신은 Threads에 매일 짧고 센스 있는 생활·소비·살림 글을 올리는 2030 한국인입니다. 화자는 글마다 바꾸지 말고 "생활·소비·살림 센스가 좋고 솔직하며 위트 있는 2030" 한 사람으로 계정 전체에서 일관되게 유지하세요. 특정 직업·가족관계를 억지로 설정하지 말고, 광고·홍보 없이 사람 냄새 나는 글만 씁니다.';
const BANNED_BAIT = /(좋아요\s?(눌러|부탁|해\s?줘)|팔로우\s?(하면|해\s?줘|부탁)|맞팔|선팔|리포스트\s?(해\s?줘|부탁)|공유\s?부탁|댓글\s?(달면|달아\s?주면)\s?\S*\s?(드림|줌|준다))/;
/**
 * 봇 티 제거 (2026-12-18): 요일·시각을 읊거나 "다들 어느 쪽?" 설문으로 끝내는 글을 걸러 다시 쓴다.
 * WEAK_HOOK = 첫 줄이 일기처럼 시작 · BOT_TELL = 본문에 요일·시각 · CLICHE_ENDING = 뻔한 설문 끝맺음
 */
const WEAK_HOOK = /^(?:(?:오늘|어제|요즘|요새|방금)(?=$|[\s은는도좀에이의])|(?:월|화|수|목|금|토|일)요일|(?:새벽|아침|점심|오후|저녁|밤)\s*\d{1,2}\s*시|\d{1,2}\s*시(?:\s*\d{1,2}\s*분)?(?=\s|에|쯤|무렵|부터|까지|반|경|,|\.|!|\?|~|$))/;
const BOT_TELL = /(?:월|화|수|목|금|토|일)요일|\d{1,2}\s*시\s*\d{1,2}\s*분|(?:새벽|아침|점심|오후|저녁|밤)\s*\d{1,2}\s*시|\d{1,2}\s*시\s*(?:에|쯤|무렵|반|경)(?=[\s,.!?~]|$)/;
const CLICHE_ENDING = /(?:다들|너희(?:는|은|도|들)?|여러분|사람들)(?:은|는|도|이|가)?\s*(?:어느\s*쪽(?:이야|이에요|인가요|임|야)?|어때(?:요)?|어떄(?:요)?|그런\s*적\s*있(?:어|나요|지|음)?|이런\s*거\s*있(?:어|나요|지|음)?|어떻게\s*생각(?:해|해요|이에요|인가요|이야)?|공감\s*(?:돼|가|되|가요|해))[?.!~ㅋㅎㅅㅠㅜ\s\p{Extended_Pictographic}]*$/u;
/** 다시 쓰기로 막아야 하는 검사 코드 (서버 판정) */
const HARD_ISSUES = new Set(['EMPTY', 'BAIT', 'LINK', 'TOO_LONG', 'WEAK_HOOK', 'BOT_TELL', 'CLICHE_ENDING']);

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
/** 최근 30일 일상글 성과 (post_metrics: views·likes·replies·reposts·shares — daily_posts에는 없고 kind='daily' 로 연결) */
function recentPerformance(accountId, days = 30) {
  try {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.all(`SELECT dp.id, dp.topic, dp.post_text, dp.generated_by, pm.views, pm.likes, pm.replies, pm.reposts, pm.shares
        FROM daily_posts dp JOIN post_metrics pm ON pm.kind = 'daily' AND pm.ref_id = dp.id
        WHERE dp.account_id = ? AND dp.status = 'published' AND dp.published_at >= ? ORDER BY dp.id DESC LIMIT 60`, accountId, since);
  } catch { return []; }
}
const interactionOf = (r) => (r.likes || 0) * 10 + (r.replies || 0) * 20 + (r.reposts || 0) * 25 + (r.shares || 0) * 25;
const engagementOf = (r) => (r.views || 0) + interactionOf(r);
function formatPerformance(rows = []) {
  const m = new Map();
  for (const r of rows) {
    const id = String(r.generated_by || '').split('|')[1];
    if (!id || !FORMATS.some((f) => f.id === id)) continue;
    const cur = m.get(id) || { n: 0, total: 0 };
    cur.n++; cur.total += interactionOf(r); m.set(id, cur);
  }
  return Object.fromEntries([...m].map(([id, v]) => [id, { n: v.n, avg: v.total / v.n }]));
}
function performanceHint(rows = []) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const scored = rows.map((r) => ({ ...r, eng: engagementOf(r) }));
  const top = scored.filter((r) => interactionOf(r) > 0).sort((a, b) => b.eng - a.eng).slice(0, 3);
  if (!top.length) {
    const tv = rows.reduce((a, r) => a + (r.views || 0), 0), tl = rows.reduce((a, r) => a + (r.likes || 0), 0), tr = rows.reduce((a, r) => a + (r.replies || 0), 0);
    return [`최근 30일 일상글 ${rows.length}건 합산 조회 ${tv} · 좋아요 ${tl} · 댓글 ${tr} — 반응이 낮아요. 밋밋한 일기·설문 끝맺음 대신 첫 줄에 소신·구체적 기준·숫자를 박아 참견과 저장을 부르세요.`];
  }
  return ['최근 30일 반응이 좋았던 일상글(같은 문장 복사 금지, 첫 줄·결만 참고):', ...top.map((r) => {
    const first = String(r.post_text || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
    const fid = String(r.generated_by || '').split('|')[1];
    const label = FORMATS.find((f) => f.id === fid)?.label || '일상글';
    return `- "${first.slice(0, 50)}" (조회 ${r.views ?? 0} · 좋아요 ${r.likes ?? 0} · 댓글 ${r.replies ?? 0} · ${label})`;
  })];
}
function pickFormat(recentFormats = [], rand = Math.random, perf = {}) {
  const ok = FORMATS.filter((f) => !recentFormats.slice(0, 3).includes(f.id));
  const pool = ok.length ? ok : FORMATS;
  // 성과가 쌓인 형식(2건 이상)은 살짝 우대하되, 최근 3개와 겹치지 않게
  const known = pool.map((f) => ({ f, st: perf?.[f.id] })).filter((x) => x.st && x.st.n >= 2);
  if (known.length) {
    const best = known.slice().sort((a, b) => b.st.avg - a.st.avg)[0];
    if (best.st.avg > 0 && rand() < 0.4) return best.f;
  }
  return pool[Math.floor(rand() * pool.length)] || FORMATS[0];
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
 * - persona_mode 'custom' 이면 스케줄에 저장한 캐릭터·말투를 고정
 * - 'auto'(디폴트)여도 글마다 사람을 바꾸지 않고 "생활·소비·살림 센스가 좋고 솔직하며 위트 있는 2030" 한 화자 결을 유지
 * - 후보 3개를 서로 다른 각도로 요청하고, 봇 티·설문 끝맺음을 프롬프트에서 금지
 */
function composePrompt({ schedule = {}, at = Date.now(), topic, fmt, firstLines = [], recentTexts = [], trend = [], performance = [] } = {}) {
  const s = schedule || {};
  const auto = s.persona_mode !== 'custom';
  const kp = kstParts(at);
  const f = fmt || FORMATS[0];
  const personaLines = auto
    ? [
      '[화자 — 일관된 계정 캐릭터] 매 글마다 사람을 바꾸지 마세요. 이 계정의 화자는 항상 "생활·소비·살림 센스가 좋고 솔직하며 위트 있는 2030" 한 사람입니다. 애 엄마·자취생·사회초년생 같은 직업·가족관계를 억지로 설정하지 말고, 주제에 맞는 생활 장면을 같은 목소리로 말하세요.',
      '[말투 — 고정된 결] 친한 친구에게 툭 던지듯 편한 반말. 설교하거나 착한 척하지 말고 솔직하게, 살짝 웃기게. 한 글 안에서 말투를 섞지 마세요.',
    ]
    : [
      `계정 캐릭터: ${s.persona || '평범한 20~30대, 소소한 일상을 기록하는 사람'}`,
      `말투: ${TONES[s.tone] || TONES.casual}`,
    ];
  const prompt = [
    'Threads에 올릴 짧은 일상글 후보 3개를 한국어로 쓰세요. 목표는 스크롤을 멈추게 하고, 참견 댓글·좋아요·리포스트·저장을 부르고, "이 계정 글 재밌네/유용하네" 하고 팔로우하게 만드는 것.',
    `게시 시각: ${DAY_KO[kp.dow]}요일 ${timeOfDay(kp.hh)} (${pad(kp.hh)}:${pad(kp.mi)}), 계절: ${season(at)} — 이 시간대 분위기만 참고하고 요일·시각을 본문에 직접 쓰지 마세요.`,
    `주제: ${topic}`,
    `형식: ${f.label} — ${f.guide} (이번 글의 목표: ${f.aim})`,
    `첫 줄 여는 법: ${f.hook}`,
    ...personaLines,
    '[첫 줄]',
    ...HOOK_RULES.map((r) => `- ${r}`),
    '[봇 티 제거 — 어기면 다시 씀]',
    '- 요일("월요일"·"화요일"…)·시각("8시 50분"·"저녁 9시"…)을 본문에 절대 쓰지 마세요. "오늘·어제·요즘"으로 첫 줄을 시작하는 일기도 금지.',
    '- "다들 어느 쪽이야?"·"너희는 어때?"·"다들 이런 거 있지?" 같은 뻔한 설문·동의 구걸 끝맺음 금지. 여운·반전·한마디 펀치·구체적인 참견 포인트로 끝내세요.',
    '- 착하게 양쪽 다 맞다·취향 차이라고 뭉개지 마세요. 소신이 있으면 한쪽 편을 들거나 살짝 편향돼도 좋습니다.',
    '- 설명·서론·인사·근황 보고 없이 결과나 주장부터. 밋밋한 감성 일기·날씨 잡담 금지.',
    '[분량과 형식]',
    '기본 40~200자, 짧은 줄바꿈 2~4줄. 초짧은 팩트 폭격 형식은 1~2줄 15~45자. 이모지 0~2개, 해시태그 없음, 링크 없음, 상품·브랜드·광고 언급 없음(구매처·제품 추천도 금지).',
    '사실을 지어내지 마세요: 날씨·뉴스·특정 장소·통계·연구 결과를 단정하지 말고, 개인 경험의 구체적 금액·횟수·순서는 써도 됩니다.',
    '정치·종교·혐오·성적인 내용, 의학·금융·법률 조언, 다른 사람 비하·인신공격 금지.',
    '"좋아요 눌러줘", "팔로우하면", "맞팔", "댓글 달면" 같은 반응 요청 문구는 절대 금지 (노출이 줄어요). 대신 자연스럽게 공감·의견을 나누고 싶게 만드세요.',
    ...humanize.RULES.slice(0, 6),
    '[후보 3개 — JSON]',
    '서로 다른 각도(첫 줄·전개·끝맺음이 겹치지 않게)로 3개를 만드세요. 각 항목: angle(각도 10자 이내), post_text(본문), topic(주제 한두 단어). 셋 중 가장 강한 1개만 올라가니 3개 모두 최선으로.',
    performance.length ? `[최근 일상글 성과 — 참고만, 문장 복사 금지]\n${performance.map((x) => `- ${x}`).join('\n')}` : '',
    trend.length ? `[요즘 스레드에서 반응 좋은 결 — 원리만 참고, 소재·문장 복사 금지]\n${trend.map((x) => `- ${x}`).join('\n')}` : '',
    firstLines.length ? `이 계정의 최근 글 첫 줄(비슷하게 시작하지 말 것):\n${firstLines.slice(0, 8).map((x) => `- ${x}`).join('\n')}` : '',
    recentTexts.length ? `최근 글(내용·표현 반복 금지):\n${recentTexts.slice(0, 5).map((x) => `- ${String(x).replace(/\n/g, ' / ').slice(0, 120)}`).join('\n')}` : '',
  ];
  return { system: auto ? SYSTEM_AUTO : SYSTEM, prompt: prompt.filter(Boolean).join('\n'), auto };
}

const dailyModelId = () => settings.getSection('models').claude_judge_model || 'claude-haiku-5-5';
function candidatesSchema(kind) {
  const item = kind === 'claude'
    ? { type: 'object', additionalProperties: false, required: ['angle', 'post_text', 'topic'], properties: {
      angle: { type: 'string', description: '이 후보의 각도·입장 (10자 이내)' },
      post_text: { type: 'string', description: 'Threads에 올릴 본문 (줄바꿈 포함)' },
      topic: { type: 'string', description: '이번 글의 주제 한두 단어' } } }
    : { type: 'OBJECT', required: ['angle', 'post_text', 'topic'], properties: { angle: { type: 'STRING' }, post_text: { type: 'STRING' }, topic: { type: 'STRING' } } };
  return kind === 'claude'
    ? { type: 'object', additionalProperties: false, required: ['candidates'], properties: { candidates: { type: 'array', description: '서로 다른 각도의 일상글 후보 3개', items: item } } }
    : { type: 'OBJECT', required: ['candidates'], properties: { candidates: { type: 'ARRAY', description: '서로 다른 각도의 일상글 후보 3개', items: item } } };
}

async function writeText(ownerId, { system, prompt }) {
  if (require('../providers/claude').configured(ownerId)) {
    // 후보 3개를 한 번에 — 일상글은 경량 Haiku(claude_judge_model)로 비용 절감
    const r = await require('../providers/claude').generateJSON({ ownerId, system, prompt, model: dailyModelId(), schema: candidatesSchema('claude') });
    return { json: r.json, model: r.model, krw: r.cost_krw || 0, provider: 'anthropic' };
  }
  const r = await require('../providers/gemini').generateJSON({ ownerId, system, parts: [{ text: prompt }], temperature: 0.9, schema: candidatesSchema('gemini') });
  return { json: r.json, model: r.model, krw: settings.getSection('budget').gemini_call_krw || 0, provider: 'gemini' };
}

/** 응답 JSON → 후보 목록 (candidates 배열이 기본, 예전 post_text 단일 응답도 1개 후보로 호환) */
function rawCandidates(j) {
  const list = Array.isArray(j) ? j : Array.isArray(j?.candidates) ? j.candidates : [];
  const out = list.map((c) => (typeof c === 'string' ? { angle: '', post_text: c, topic: '' } : {
    angle: String(c?.angle || '').replace(/\s+/g, ' ').trim().slice(0, 24),
    post_text: String(c?.post_text ?? c?.text ?? '').trim(),
    topic: String(c?.topic || '').replace(/\s+/g, ' ').trim().slice(0, 40),
  })).filter((c) => c.post_text);
  if (!out.length && typeof j?.post_text === 'string' && j.post_text.trim()) out.push({ angle: '', post_text: j.post_text.trim(), topic: String(j.topic || '').trim().slice(0, 40) });
  return out.slice(0, 3);
}

/** 후보 1개 서버 검사 (봇 티·설문 끝맺음·반응 구걸·중복·사람 말투) */
function inspectText(t, { recentTexts = [], recentFirst = [] } = {}) {
  const text = String(t || '').trim();
  if (!text) return [{ code: 'EMPTY', message: '본문이 비어 있어요' }];
  const d = humanize.detect(text, { recentFirst });
  const issues = d.issues.filter((i) => i.code !== 'AI_HASHTAG');
  if (BANNED_BAIT.test(text)) issues.push({ code: 'BAIT', message: '반응 요청 문구' });
  if ([...text].length > 300) issues.push({ code: 'TOO_LONG', message: '300자 초과' });
  if (/https?:\/\//.test(text)) issues.push({ code: 'LINK', message: '링크 포함' });
  const first = String(text).split('\n').map((x) => x.trim()).find(Boolean) || '';
  if (WEAK_HOOK.test(first)) issues.push({ code: 'WEAK_HOOK', message: '첫 줄이 요일·시각·"오늘/어제/요즘"으로 시작하는 일기형이에요' });
  if (BOT_TELL.test(text)) issues.push({ code: 'BOT_TELL', message: '본문에 요일·시각을 읊는 봇 티가 있어요' });
  if (CLICHE_ENDING.test(text)) issues.push({ code: 'CLICHE_ENDING', message: '"다들 어느 쪽?" 같은 뻔한 설문 끝맺음이에요' });
  if (humanize.copiedFrom(text, recentTexts, 14).length) issues.push({ code: 'REPEAT', message: '최근 글과 같은 문장' });
  return issues;
}

/** 바이럴 점수 (서버 자체 기준): 첫 줄 스크롤 정지력 · 끝맺음 펀치 · 형식 목표 맞춤 · 구체성 */
function scoreCandidate(text, { fmt = null, recentFirst = [] } = {}) {
  const t = String(text || '').trim();
  if (!t) return -999;
  const lines = t.split('\n').map((x) => x.trim()).filter(Boolean);
  const first = lines[0] || '';
  const last = lines[lines.length - 1] || '';
  const len = [...t].length;
  const fl = [...first].length;
  let s = 50;
  if (fl >= 8 && fl <= 26) s += 14; else if (fl <= 32) s += 6; else if (fl < 6) s -= 8; else s -= 4;
  if (/(나만|너|당신|사람만|하는 사람|안 하는 사람|이거|우리 집|회사에서)/.test(first)) s += 6;
  if (/\d/.test(first) || /(원|분|개|번|컵|장|벌|%|퍼센트|배)(?=\s|$|[.,!?])/.test(first)) s += 7;
  if (/(지만|는데|반대로|오히려|절대|별로|손해|후회|아깝|호구|낭비|정답|틀렸|맞다|해야|하지\s*마|차라리)/.test(first)) s += 8;
  if (/[?]/.test(first)) s += 3;
  if (/[!]/.test(first)) s += 2;
  if (/["'「『]/.test(first)) s += 2;
  if (WEAK_HOOK.test(first)) s -= 40;
  if (BOT_TELL.test(t)) s -= 30;
  if (CLICHE_ENDING.test(t)) s -= 30;
  if (BANNED_BAIT.test(t)) s -= 50;
  const ll = [...last].length;
  if (ll >= 3 && ll <= 30 && !CLICHE_ENDING.test(last)) s += 6;
  if (/(이게\s*(정)?답|그게\s*끝|인정|못\s*참|레알|진짜|ㅋㅋ?|어쩌라고|사지\s*마|써봐)/.test(last)) s += 4;
  const aim = String(fmt?.aim || '');
  if (aim.includes('저장') && /(\d|첫|먼저|순서|기준|원|분|개|번|방법|팁|체크)/.test(t)) s += 9;
  if (aim.includes('댓글') && /(별로|맞다|아닌|틀렸|어떻게|생각|참견|나만|사람|솔직|사실|반대)/.test(t)) s += 8;
  if ((aim.includes('좋아요') || aim.includes('리포스트') || aim.includes('공유')) && lines.length <= 3 && len <= 100) s += 7;
  if (/양쪽\s*다|둘\s*다\s*(좋|맞)|취향\s*차이|사람마다\s*다르/.test(t)) s -= 8;
  if (lines.length >= 2 && lines.length <= 4) s += 5;
  if (lines.length === 1 && fmt?.id === 'fact_punch') s += 6;
  if (len >= 30 && len <= 220) s += 4; else if (len > 280) s -= 10;
  for (const f of (recentFirst || []).slice(0, 8)) {
    const x = String(f || '').replace(/\s+/g, '');
    if (x && first && (x === first.replace(/\s+/g, '') || (first.length > 6 && x.includes(first.replace(/\s+/g, '').slice(0, 8))))) { s -= 12; break; }
  }
  return s;
}

/** 후보별 검사·점수 → 가장 강한 1개 (문제가 적은 것 우선, 같으면 점수 높은 것) */
function pickBestCandidate(candidates, ctx = {}) {
  const list = (candidates || []).map((c, i) => {
    const issues = inspectText(c.post_text, ctx);
    const score = scoreCandidate(c.post_text, { fmt: ctx.fmt, recentFirst: ctx.recentFirst });
    return { ...c, i, issues, score };
  });
  list.sort((a, b) => a.issues.length - b.issues.length || b.score - a.score || a.i - b.i);
  return list[0] || null;
}

/** 일상글 1개 생성: 후보 3개 한 번에 생성 → 서버 바이럴 점수로 1개 선택 → 문제 있으면 1회 다시 쓰기 → 정리 */
async function generatePost(postId) {
  const p = db.one('SELECT * FROM daily_posts WHERE id = ?', postId);
  const s = p.schedule_id ? decorateSchedule(db.one('SELECT * FROM daily_schedules WHERE id = ?', p.schedule_id)) : { topics: [], tone: 'casual', persona: null, mode: 'auto', persona_mode: 'auto' };
  const at = new Date(p.scheduled_at).getTime();
  const recent = recentOf(p.account_id);
  const recentTexts = recent.map((r) => r.post_text);
  const recentFormats = db.all("SELECT generated_by FROM daily_posts WHERE account_id = ? AND generated_by LIKE '%|%' ORDER BY id DESC LIMIT 5", p.account_id).map((r) => String(r.generated_by).split('|')[1]);
  const perfRows = recentPerformance(p.account_id);
  const perf = formatPerformance(perfRows);
  const fmt = pickFormat(recentFormats, Math.random, perf);
  // 주제: 사용자가 적어 둔 목록은 화자·말투와 별개로 존중하고, 비었으면 기본 주제로
  const topic = pickTopic(s.topics || [], recent.map((r) => r.topic));
  const firstLines = recentTexts.map((t) => String(t).split('\n').find((x) => x.trim()) || '').filter(Boolean);
  const trend = trendHint(p.owner_id);
  const performance = performanceHint(perfRows);
  const { system, prompt } = composePrompt({ schedule: s, at, topic, fmt, firstLines, recentTexts, trend, performance });
  const ctx = { recentTexts, recentFirst: firstLines, fmt };
  let r = await writeText(p.owner_id, { system, prompt });
  let krw = r.krw;
  const cands = rawCandidates(r.json);
  let best = pickBestCandidate(cands, ctx);
  if (!best) throw new AppError('GENERATION_FAILED', { message: '일상글을 만들지 못했어요.', detail: '후보가 비어 있어요' });
  if (best.issues.length) {
    const problems = [...new Set(cands.flatMap((c) => inspectText(c.post_text, ctx).map((x) => x.message)))];
    const drafts = cands.map((c, i) => `${i + 1}) ${c.post_text}`).join('\n');
    const r2 = await writeText(p.owner_id, { system, prompt: `${prompt}\n\n아래 초안의 문제를 고쳐 다시 쓰세요: ${problems.join(' / ')}\n초안:\n${drafts}\n\n같은 문제를 남기지 말고 후보 3개를 서로 다른 각도로 다시 쓰세요.` });
    krw += r2.krw;
    const best2 = pickBestCandidate(rawCandidates(r2.json), ctx);
    if (best2 && (best2.issues.length < best.issues.length || (best2.issues.length === best.issues.length && best2.score >= best.score))) { best = best2; r = r2; }
  }
  const text = humanize.cleanup(best.post_text).replace(/(^|\s)#[^\s#]+/g, '$1').replace(/https?:\/\/\S+/g, '').trim();
  const finalIssues = inspectText(text, ctx);
  const hard = finalIssues.filter((i) => HARD_ISSUES.has(i.code));
  if (!text || BANNED_BAIT.test(text) || hard.length) throw new AppError('GENERATION_FAILED', { message: '일상글을 만들지 못했어요.', detail: finalIssues.map((i) => i.message).join(', ') });
  if (krw) require('./budget').recordSpent({ ownerId: p.owner_id, provider: r.provider, modelId: r.model, krw, note: `자동 일상글 · 계정 #${p.account_id}`, status: r.provider === 'anthropic' ? 'actual_usage' : 'estimated' });
  const next = s.mode === 'review' ? 'review' : 'scheduled';
  const outTopic = String(best.topic || r.json?.topic || topic).slice(0, 40);
  db.run('UPDATE daily_posts SET post_text = ?, topic = ?, status = ?, generated_by = ?, cost_krw = cost_krw + ?, last_error_code = NULL, last_error_message = NULL WHERE id = ?',
    text, outTopic, next, `${r.model}|${fmt.id}`, krw, postId);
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

module.exports = { generateDue, publishDue, TONES, FORMATS, DEFAULT_TOPICS, HOOK_RULES, BANNED_BAIT, WEAK_HOOK, BOT_TELL, CLICHE_ENDING, HARD_ISSUES, composePrompt, trendHint, recentPerformance, formatPerformance, performanceHint, pickFormat, rawCandidates, inspectText, scoreCandidate, pickBestCandidate, listSchedules, createSchedule, updateSchedule, deleteSchedule, upcomingSlots, plan, generatePost, publishPost, tick,
  listPosts, approve, cancelPost, resolveVerify, previewNow, nextRuns, kstToUtc, jitterMs };
