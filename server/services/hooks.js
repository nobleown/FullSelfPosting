'use strict';
const db = require('../db');
const settings = require('../settings');
const creds = require('../credentials');
const { logError } = require('./logs');

/**
 * 첫 줄 후킹 연구 — 본문 첫 줄이 스크롤을 멈추게.
 *  1) 기본 후킹 유형: 사용자가 고른 인기 글 6개(2026-12)에서 뽑은 구조 (HOOK_TYPES, BODY_TRICKS)
 *  2) 지금 반응 좋은 후킹: 최근 수집한 Threads 인기 쇼핑 글을 좋아요·댓글·리포스트·인용·공유로 점수 매겨
 *     상위 글과 하위 글을 Gemini 로 분류·비교 (회원별 하루 1번, hook_insights 에 저장)
 *  3) 내 계정 성과: 내가 올린 글의 반응을 첫 줄 유형별로 묶어 잘된·덜된 유형
 * 글 작성(writer)이 이 세 가지를 프롬프트에 넣고, 첫 줄 후보 3개 중 가장 강한 것을 고른다.
 */
const HOOK_TYPES = {
  wow_reco: {
    label: '감탄 강추형',
    how: '감탄사로 반응부터 터뜨리고 "이건 꼭 챙겨" 같은 강한 한마디 → 누구나 겪는 불편 → "왜 이제 알았지"로 맺기.',
    ex: '와씨 일본 돈키호테 가면 이거 무조건 집어와;;⏎양말 빨래할 때마다 짝 잃어버리고⏎널 때도 하나씩 집는 거 귀찮았는데⏎이런 걸 왜 이제 알았냐고ㅋㅋ',
  },
  misbelief: {
    label: '착각 반전형',
    how: '"○○인 줄 알았는데" 겉모습과 실제 기능의 차이로 놀라게 하고, 구체적인 숫자 하나로 반전을 확인시킨 뒤 쓰임새로 맺기.',
    ex: '와!! 이런거 보면 참 기발하다!!⏎두툼한 매트인 줄 알았는데⏎스위치 켜면 70초만에 완성된다니..!!⏎안 쓸 땐 작게 보관할 수 있어서 더 눈이 가네.',
  },
  trend_proof: {
    label: '화제 증거형',
    how: '"요즘 이게 ○○에서 난리라던데 이유를 알겠네" 처럼 화제성으로 궁금증을 만들고, 왜 인기인지 장면으로 보여준 뒤 결심으로 맺기. [확인된 화제성 근거]가 있을 때만.',
    ex: '요즘 이게 미국에서 품절대란템이라던데⏎이유를 알겠네;;⏎운동 같은 게임이라서 더 좋네⏎우리 집 크리스마스 선물은 너로 정했다!!',
    needsProof: true,
  },
  doubt_q: {
    label: '설마 의문형',
    how: '"이게 접힌다고?"·"이런 건 어떻게 만드는 거야??" 처럼 믿기 어렵다는 짧은 의문으로 시작 → 처음 본 인상과 실제 모습 → 쓰는 장면으로 맺기.',
    ex: '이게 접힌다고?⏎처음엔 그냥 예쁜 인덕션인 줄 알았는데⏎반으로 접히는 거 보고 놀랐잖아ㅋㅋ⏎평소엔 수납장에 넣어두고 요리할 때만 펼치면 끝!!',
  },
  rank_persona: {
    label: '서열·의인화형',
    how: '"요즘 우리집 주방 서열 1위임" 처럼 물건에 순위·역할을 주고 → 구체적인 장면과 숫자 → "원래 같았으면 ~했을 텐데" 전후 대비 → 물건을 사람처럼 칭찬하며 맺기.',
    ex: '요즘 우리집 주방 서열 1위임⏎마늘 한주먹 까는데 1분도 안 걸림 ㄷㄷ⏎원래 같았으면 손 아리고 짜증나서 쌈장만 찍어 먹었을 텐데..⏎얘가 내 손가락 살려줌',
  },
  detail_wow: {
    label: '디테일 감탄형',
    how: '"히야...이런 건 어떻게 만드는 거야??" 감탄 → 가장 눈에 띄는 디테일 하나를 콕 집어 → 자꾸 손이 가는 습관으로 맺기. 디자인·귀여운 상품에 잘 맞음.',
    ex: '히야...이런건 어떻게 만드는 거야??⏎말랑 곰돌이가 숨쉬는 무드등이라니..ㅋㅋㅋ⏎핑크빛 불빛까지 귀염 치사량 아니냐??⏎밤마다 계속 꾹꾹 누르게 된다규',
  },
};
const BODY_TRICKS = [
  '첫 줄은 설명보다 반응이 먼저: 감탄사·짧은 의문·단정 한마디("와씨", "와!!", "히야...", "이게 ~다고?", "요즘 ~ 1위임"). 무엇인지는 둘째 줄부터.',
  '착각→반전: "~인 줄 알았는데" 겉모습과 실제 기능의 차이 하나.',
  '구체적인 숫자 하나(70초, 1분도 안 걸림, 한주먹처럼) — 확인된 특징 안에서만.',
  '누구나 아는 순간 하나(양말 널 때, 명절에 식구들 올 때, 삼겹살 먹으려고 마늘 깔 때).',
  '전후 대비: "원래 같았으면 ~했을 텐데".',
  '감정으로 맺기: 결심("선물은 너로 정했다"), 탄식("왜 이제 알았냐고"), 의인화("얘가 ~ 살려줌"), 습관("자꾸 꾹꾹 누르게 됨").',
  '구어 기호(;; ㅋㅋ ㄷㄷ ..!! ㅠㅠ)는 반말·유머 말투일 때 1~2개만 자연스럽게. 정보체·존댓말이면 감탄사 대신 반전·숫자·의문으로.',
];
/** 예시 문장 (베끼기 검사용: 예시 문장을 그대로 쓰지 않게) */
const EXAMPLE_TEXTS = Object.values(HOOK_TYPES).map((h) => h.ex.replace(/⏎/g, '\n'));

/** 수집한 글의 반응 점수: 댓글·리포스트·인용·공유는 좋아요보다 무겁게 */
const ENGAGE_SQL = '(COALESCE(like_count,0) + 3*COALESCE(reply_count,0) + 4*COALESCE(repost_count,0) + 4*COALESCE(quote_count,0) + 4*COALESCE(share_count,0))';
const engageOf = (r) => (r.like_count || 0) + 3 * (r.reply_count || 0) + 4 * (r.repost_count || 0) + 4 * (r.quote_count || 0) + 4 * (r.share_count || 0);
const firstLines = (t, n = 3) => String(t || '').replace(/https?:\/\/\S+/g, '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, n);

/** 최근 수집한 Threads·인스타 쇼핑 글 (반응 점수 순) */
function collected(ownerId, { days = 21, limit = 30, order = 'DESC' } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db.all(`SELECT id, username, text, like_count, reply_count, repost_count, quote_count, share_count, posted_at, ${ENGAGE_SQL} AS engage
      FROM threads_posts WHERE owner_id = ? AND hidden = 0 AND is_shopping = 1 AND (item_type IS NULL OR item_type = 'product')
        AND COALESCE(platform, 'threads') IN ('threads', 'instagram') AND COALESCE(reject_reasons, '') NOT LIKE '%EXCLUDED_TERM%'
        AND length(text) BETWEEN 20 AND 600 AND posted_at >= ?
      ORDER BY engage ${order === 'ASC' ? 'ASC' : 'DESC'}, id DESC LIMIT ?`, ownerId, since, limit);
}

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    summary: { type: 'STRING' },
    posts: { type: 'ARRAY', items: { type: 'OBJECT', properties: { n: { type: 'INTEGER' }, type: { type: 'STRING' }, trick: { type: 'STRING' } }, required: ['n', 'type', 'trick'] } },
    new_types: { type: 'ARRAY', items: { type: 'OBJECT', properties: { id: { type: 'STRING' }, label: { type: 'STRING' }, how: { type: 'STRING' } }, required: ['id', 'label', 'how'] } },
    tricks: { type: 'ARRAY', items: { type: 'STRING' } },
    endings: { type: 'ARRAY', items: { type: 'STRING' } },
    avoid: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['summary', 'posts', 'new_types', 'tricks', 'endings', 'avoid'],
};

/**
 * 인기 글 후킹 분석 (Gemini 1회): 반응 상위 글을 후킹 유형으로 분류하고, 하위 글과 비교해 피할 점까지.
 * 유형별 비중·평균 반응은 서버가 계산한다 (모델이 숫자를 지어내지 않게).
 */
async function analyze(ownerId) {
  const top = collected(ownerId, { limit: 30 });
  if (top.length < 8) return null;
  const low = collected(ownerId, { limit: 10, order: 'ASC' }).filter((r) => !top.some((t) => t.id === r.id));
  const gemini = require('../providers/gemini');
  const line = (r, i) => `[${i + 1}] 좋아요 ${r.like_count || 0} · 댓글 ${r.reply_count || 0} · 리포스트 ${(r.repost_count || 0) + (r.quote_count || 0)} · 공유 ${r.share_count || 0}\n${firstLines(r.text).join(' / ')}`;
  const text = [
    '아래는 최근 Threads에서 수집한 쇼핑 글이에요. [반응 상위]와 [반응 하위]의 첫 줄·첫 세 줄을 비교해, 사람들이 댓글·리포스트·공유까지 하게 만든 첫 줄 후킹을 분석하세요.',
    '후킹 유형(id):',
    ...Object.entries(HOOK_TYPES).map(([id, h]) => `- ${id} (${h.label}): ${h.how}`),
    '- other: 위에 없는 방식 (new_types 에 id·이름·방법을 적기, id 는 영문 소문자_밑줄)',
    'posts: [반응 상위] 글마다 n(번호), type(위 id 또는 new_types 의 id), trick(첫 줄에서 쓴 기법을 15자 이내로).',
    'tricks: 상위 글 본문에서 반응을 끈 기법 3~5개 (구체적으로, 한 줄씩).',
    'endings: 상위 글의 마무리 방식 2~3개.',
    'avoid: 하위 글에 많고 상위 글엔 적은 점 1~3개.',
    'summary: 요즘 반응 좋은 첫 줄의 공통점 한 문장.',
    '모두 한국어로. 글 내용(상품)은 옮기지 말고 방식만.',
    '',
    '[반응 상위]',
    ...top.map(line),
    ...(low.length ? ['', '[반응 하위]', ...low.map((r, i) => line(r, i).replace(/^\[\d+\]/, `[하위 ${i + 1}]`))] : []),
  ].join('\n');
  const r = await gemini.generateJSON({ ownerId, parts: [{ text }], schema: SCHEMA, temperature: 0, system: '당신은 SNS 카피 분석가입니다. 데이터에서 확인되는 것만 씁니다.' });
  const j = r.json || {};
  const known = new Set([...Object.keys(HOOK_TYPES), ...(j.new_types || []).map((x) => x.id)]);
  // 유형별 비중·평균 반응 (전체 평균 대비 몇 배)
  const avgAll = top.reduce((a, x) => a + engageOf(x), 0) / top.length || 1;
  const g = new Map();
  for (const it of Array.isArray(j.posts) ? j.posts : []) {
    const post = top[Number(it.n) - 1];
    if (!post) continue;
    const type = known.has(it.type) ? it.type : 'other';
    const x = g.get(type) || { type, posts: 0, engage: 0, examples: [], tricks: [] };
    x.posts += 1; x.engage += engageOf(post);
    if (x.examples.length < 2) x.examples.push(firstLines(post.text, 1)[0]?.slice(0, 40));
    if (it.trick && x.tricks.length < 3) x.tricks.push(String(it.trick).slice(0, 30));
    g.set(type, x);
  }
  const labelOf = (id) => HOOK_TYPES[id]?.label || (j.new_types || []).find((x) => x.id === id)?.label || '기타';
  const types = [...g.values()].map((x) => ({ ...x, label: labelOf(x.type), share: Math.round((x.posts / top.length) * 100), lift: Math.round(((x.engage / x.posts) / avgAll) * 10) / 10 }))
    .sort((a, b) => b.lift * Math.sqrt(b.posts) - a.lift * Math.sqrt(a.posts));
  const data = {
    summary: String(j.summary || '').slice(0, 200), types,
    new_types: (j.new_types || []).filter((x) => g.has(x.id)).map((x) => ({ id: x.id, label: String(x.label).slice(0, 20), how: String(x.how).slice(0, 160) })),
    tricks: (j.tricks || []).slice(0, 5).map((x) => String(x).slice(0, 120)), endings: (j.endings || []).slice(0, 3).map((x) => String(x).slice(0, 80)),
    avoid: (j.avoid || []).slice(0, 3).map((x) => String(x).slice(0, 100)),
    top_engage: Math.round(avgAll), sample: top.length, days: 21,
  };
  db.run(`INSERT INTO hook_insights (owner_id, data, posts, model, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(owner_id) DO UPDATE SET data = excluded.data, posts = excluded.posts, model = excluded.model, updated_at = excluded.updated_at`, ownerId, db.S(data), top.length, r.model || null, db.now());
  const cost = settings.getSection('budget').gemini_call_krw || 0;
  if (cost) require('./budget').recordSpent({ ownerId, provider: 'gemini', modelId: r.model, krw: cost, note: `인기 글 후킹 분석 (상위 ${top.length}개)` });
  return { ...data, updated_at: db.now() };
}

/** 저장된 분석 (없으면 null) */
function get(ownerId) {
  const row = db.one('SELECT data, posts, updated_at FROM hook_insights WHERE owner_id = ?', ownerId);
  return row ? { ...db.J(row.data, {}), updated_at: row.updated_at } : null;
}

/** 하루 지난 분석이면 새로 (Gemini 연결·수집 글이 있을 때만, 실패하면 예전 분석 그대로) */
async function ensure(ownerId, { maxAgeH = 24 } = {}) {
  const cur = get(ownerId);
  if (cur && Date.now() - new Date(cur.updated_at).getTime() < maxAgeH * 3600000) return cur;
  if (!creds.resolve(ownerId, 'gemini', { required: false })) return cur;
  try { return (await analyze(ownerId)) || cur; } catch (e) { logError(ownerId, 'hooks', e, { step: 'analyze' }); return cur; }
}

/** 내 계정 성과: 첫 줄 유형별 평균 반응 (게시하고 반응을 받은 글, 유형마다 2개 이상) */
function mine(ownerId, { days = 60 } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const rows = db.all(`SELECT json_extract(p.draft, '$.hook_type') AS hook_type, pm.views, pm.likes, pm.replies, pm.reposts, pm.quotes, pm.shares
      FROM publication_jobs pj JOIN products p ON p.id = pj.product_id
      JOIN post_metrics pm ON pm.kind = 'shop' AND pm.ref_id = pj.id
      WHERE pj.owner_id = ? AND pj.platform_post_id IS NOT NULL AND pj.published_at >= ? AND json_extract(p.draft, '$.hook_type') IS NOT NULL`, ownerId, since);
  const score = require('./metrics').score;
  const g = new Map();
  for (const r of rows) {
    if (!HOOK_TYPES[r.hook_type]) continue;
    const x = g.get(r.hook_type) || { type: r.hook_type, label: HOOK_TYPES[r.hook_type].label, posts: 0, score: 0, replies: 0, shares: 0 };
    x.posts += 1; x.score += score(r); x.replies += r.replies || 0; x.shares += (r.shares || 0) + (r.reposts || 0);
    g.set(r.hook_type, x);
  }
  const list = [...g.values()].filter((x) => x.posts >= 2).map((x) => ({ ...x, avg: Math.round(x.score / x.posts) })).sort((a, b) => b.avg - a.avg);
  return list.length >= 2 ? { best: list.slice(0, 2), worst: list[list.length - 1], posts: rows.length } : null;
}

/** 이 계정 최근 글의 첫 줄 유형 (같은 유형 연속 방지) */
function recent(ownerId, exceptProductId, limit = 3) {
  return db.all(`SELECT json_extract(draft, '$.hook_type') AS t FROM products WHERE owner_id = ? AND id != ? AND json_extract(draft, '$.hook_type') IS NOT NULL
      ORDER BY updated_at DESC LIMIT ?`, ownerId, exceptProductId || 0, limit).map((r) => r.t).filter((x) => HOOK_TYPES[x]);
}

/**
 * 화제성 근거 (화제 증거형에 쓸 수 있는 확인된 사실만): 이 상품을 찾은 원본 글의 반응, 상품 발굴에서 확인한 이유
 */
function proofFacts(p) {
  const out = [];
  const post = p.source_post_id ? db.one('SELECT platform, like_count, reply_count, repost_count, save_count, share_count FROM threads_posts WHERE id = ?', p.source_post_id) : null;
  if (post) {
    const label = { douyin: '중국 도우인', xiaohongshu: '중국 샤오홍슈', instagram: '인스타그램' }[post.platform] || 'Threads';
    const num = (v) => (v >= 10000 ? `${Math.round(v / 1000) / 10}만` : v >= 1000 ? `${Math.round(v / 100) / 10}천` : String(v));
    const bits = [post.like_count >= 300 && `좋아요 ${num(post.like_count)}`, post.save_count >= 100 && `저장 ${num(post.save_count)}`,
      post.share_count >= 50 && `공유 ${num(post.share_count)}`, post.reply_count >= 30 && `댓글 ${num(post.reply_count)}`].filter(Boolean);
    if (bits.length) out.push(`${label}에서 이 상품 글이 ${bits.join(' · ')}`);
  }
  const did = db.J(p.attributes, {}).discovery_id;
  if (did) {
    const d = db.one('SELECT reasons FROM discovery_products WHERE id = ?', did);
    for (const r of db.J(d?.reasons, []).slice(0, 3)) out.push(String(r));
  }
  return out;
}

/** 글 작성 프롬프트 블록 */
function prompt({ insights = null, mineStats = null, proof = [], recentTypes = [], actuallyUsed = false, tone = '' } = {}) {
  const register = require('./humanize').toneOf(tone).register;
  const lines = [
    '[첫 줄 후킹 — 가장 중요: 사람들이 멈춰서 댓글·리포스트·공유까지 하게]',
    '아래 후킹 유형은 실제로 반응이 컸던 Threads 쇼핑 글에서 뽑은 구조예요(⏎ = 줄바꿈, 예시 문장은 베끼지 말고 구조만):',
    ...Object.entries(HOOK_TYPES).map(([id, h]) => `- ${id} (${h.label}): ${h.how} 예) "${h.ex}"${h.needsProof && !proof.length ? ' ← 확인된 화제성 근거가 없어 이번엔 쓰지 마세요' : ''}`),
    ...(insights?.new_types || []).map((x) => `- ${x.id} (${x.label}, 요즘 인기 글에서 발견): ${x.how}`),
    '본문 기법:',
    ...BODY_TRICKS.map((x) => `- ${x}`),
  ];
  if (insights?.types?.length) {
    lines.push('', `[요즘 반응 좋은 후킹 — 최근 ${insights.days || 21}일 수집한 인기 쇼핑 글 ${insights.sample}개 분석 (좋아요·댓글·리포스트·인용·공유 반영)]`);
    if (insights.summary) lines.push(`공통점: ${insights.summary}`);
    lines.push(...insights.types.slice(0, 4).map((t) => `- ${t.label}: 인기 글의 ${t.share}% · 평균 반응 ${t.lift}배${t.examples?.length ? ` · 첫 줄 예) ${t.examples.filter(Boolean).map((e) => `"${e}"`).join(', ')}` : ''}`));
    if (insights.tricks?.length) lines.push(`반응을 끈 본문 기법: ${insights.tricks.join(' / ')}`);
    if (insights.endings?.length) lines.push(`잘된 마무리: ${insights.endings.join(' / ')}`);
    if (insights.avoid?.length) lines.push(`반응 낮은 글에 많은 것(피하기): ${insights.avoid.join(' / ')}`);
  }
  if (mineStats) {
    lines.push('', `[내 계정 성과 — 첫 줄 유형별 평균 반응, 최근 글 ${mineStats.posts}개]`,
      `잘된 유형: ${mineStats.best.map((x) => `${x.label}(평균 ${x.avg}점·${x.posts}개)`).join(', ')} · 덜 된 유형: ${mineStats.worst.label}(평균 ${mineStats.worst.avg}점). 상품에 맞으면 잘된 유형을 우선하세요.`);
  }
  if (proof.length) lines.push('', `[확인된 화제성 근거 — 화제 증거형은 이 범위 안에서만] ${proof.join(' / ')}`);
  if (recentTypes.length) lines.push(`이 계정 최근 글의 첫 줄 유형(최신순): ${recentTypes.map((t) => HOOK_TYPES[t].label).join(', ')}. 바로 앞 글과 같은 유형은 피하세요.`);
  lines.push(
    '',
    '작성 방법:',
    '1) hook_options: 이 상품에 맞는 첫 줄 후보 3개를 서로 다른 유형으로 쓰세요(각 25자 이내, 설정 말투, type 에 유형 id).',
    '2) 스크롤을 가장 잘 멈출 후보 하나를 골라 post_text 첫 줄로 쓰고 hook_type 에 그 id 를 적으세요. 기준: ① 읽자마자 반응(감탄·의문·반전)이 먼저 나오나 ② 무슨 물건인지 궁금해지나 ③ 확인된 특징과 맞나 ④ 최근 첫 줄과 다른가.',
    '3) 나머지 줄은 고른 유형의 흐름대로: 착각→반전·구체적인 숫자·누구나 아는 순간·전후 대비 중 1~2개를 쓰고, 감정이나 짧은 한마디로 맺기(댓글을 보라는 말은 쓰지 않기).',
    actuallyUsed
      ? '- 작성자가 실제로 써 봤으니 사용 장면을 1인칭으로 써도 돼요(확인된 특징 범위 안에서).'
      : '- 작성자는 이 상품을 써 보지 않았어요. "어제 써 봤는데", "우리 애가 신났음", "1분도 안 걸림" 같은 사용 경험을 지어내지 말고, 본 것·알게 된 것·예상으로 쓰세요(예: "~하는 거 보고 놀랐잖아", "이거면 1분도 안 걸리겠는데", "선물은 이걸로 정할까 봐"). 불편했던 경험(문제)은 1인칭으로 써도 돼요.',
    register === 'banmal' ? null : '- 말투가 반말이 아니니 "와씨"·";;"·"ㄷㄷ" 같은 구어 기호는 빼고, 반전·숫자·의문으로 후킹하세요(말투 설정이 우선).',
  );
  return lines.filter((x) => x != null);
}

module.exports = { HOOK_TYPES, BODY_TRICKS, EXAMPLE_TEXTS, ENGAGE_SQL, engageOf, collected, analyze, get, ensure, mine, recent, proofFacts, prompt };
