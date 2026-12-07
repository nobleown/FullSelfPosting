'use strict';
const { AppError } = require('../errors');

/**
 * 네이버쇼핑 인기검색어 (네이버 데이터랩 쇼핑인사이트 분야별 검색어 순위)
 * - 공식 API 가 없어 데이터랩 화면이 쓰는 순위 조회 주소를 사용한다 (키 불필요).
 * - 사용자가 화면을 열 때만 가져오고, 같은 조건은 1시간 동안 서버 메모리에 보관한다(데이터랩은 하루 단위 갱신).
 * - 어제 순위와 그 전날 순위를 비교해 ▲·▼·NEW·– 를 계산한다.
 */
const URL_RANK = 'https://datalab.naver.com/shoppingInsight/getCategoryKeywordRank.naver';
const CATEGORIES = [
  ['50000008', '생활/건강'], ['50000004', '가구/인테리어'], ['50000003', '디지털/가전'], ['50000005', '출산/육아'],
  ['50000002', '화장품/미용'], ['50000006', '식품'], ['50000007', '스포츠/레저'], ['50000001', '패션잡화'], ['50000000', '패션의류'], ['50000009', '여가/생활편의'],
];
const AGES = ['10', '20', '30', '40', '50', '60'];
const TTL = 60 * 60000;
const cache = new Map();

const kstDay = (offsetDays) => new Date(Date.now() + 9 * 3600000 - offsetDays * 86400000).toISOString().slice(0, 10);

const PAGE = 'https://datalab.naver.com/shoppingInsight/sCategory.naver';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
let cookie = '';
/** 데이터랩 화면을 한 번 열어 쿠키를 받는다 (쿠키 없는 요청을 막는 경우 대비) */
async function primeCookie() {
  try {
    const r = await fetch(PAGE, { signal: AbortSignal.timeout(15000), headers: { 'user-agent': UA, accept: 'text/html', 'accept-language': 'ko-KR,ko;q=0.9' } });
    const set = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [r.headers.get('set-cookie')].filter(Boolean);
    cookie = set.map((c) => String(c).split(';')[0]).filter(Boolean).join('; ');
    await r.text().catch(() => '');
    console.log(`[naver] 데이터랩 화면 HTTP ${r.status} · 쿠키 ${set.length}개`);
  } catch (e) { console.warn(`[naver] 데이터랩 화면 연결 실패 ${e.message}`); }
}

async function fetchRanks({ cid, day, gender, age, count = 20 }, retried = false) {
  const body = new URLSearchParams({ cid, timeUnit: 'date', startDate: day, endDate: day, age: age || '', gender: gender || '', device: '', page: '1', count: String(count) }).toString();
  let r;
  try {
    r = await fetch(URL_RANK, {
      method: 'POST', body, signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8', referer: PAGE, origin: 'https://datalab.naver.com', 'x-requested-with': 'XMLHttpRequest',
        accept: 'application/json, text/javascript, */*; q=0.01', 'accept-language': 'ko-KR,ko;q=0.9', 'user-agent': UA, ...(cookie ? { cookie } : {}) },
    });
  } catch (e) { throw new AppError('PROVIDER_NETWORK', { provider: 'naver', message: '네이버 데이터랩에 연결하지 못했어요.', detail: e.message }); }
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* HTML 등 */ }
  if (!r.ok || !j || !Array.isArray(j.ranks)) {
    // 원인 확인용 (응답 앞부분만): 운영 로그에 남긴다
    console.warn(`[naver] 인기검색어 응답 이상 HTTP ${r.status} ${r.headers.get('content-type') || ''} ${retried ? '(쿠키 받고 재시도)' : ''}: ${text.replace(/\s+/g, ' ').slice(0, 300)}`);
    if (!retried) { await primeCookie(); return fetchRanks({ cid, day, gender, age, count }, true); }
    throw new AppError('PROVIDER_BAD_RESPONSE', { provider: 'naver', message: '네이버 인기검색어를 가져오지 못했어요.', detail: `HTTP ${r.status}: ${text.slice(0, 120)}` });
  }
  return { range: j.range || day, ranks: j.ranks.map((x) => ({ rank: Number(x.rank), keyword: String(x.keyword || '').trim() })).filter((x) => x.keyword) };
}

/** 인기검색어 20개 + 전날 대비 변동 */
async function popular({ cid = '50000008', gender = '', age = '' } = {}) {
  const cat = CATEGORIES.find(([id]) => id === String(cid)) || CATEGORIES[0];
  const g = ['f', 'm'].includes(gender) ? gender : '';
  const a = AGES.includes(String(age)) ? String(age) : '';
  const key = `${cat[0]}|${g}|${a}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return { ...hit.data, cached: true };
  // 데이터랩은 보통 전날까지 집계: 어제가 비어 있으면 그 전날로
  let day = kstDay(1);
  let cur = await fetchRanks({ cid: cat[0], day, gender: g, age: a });
  if (!cur.ranks.length) { day = kstDay(2); cur = await fetchRanks({ cid: cat[0], day, gender: g, age: a }); }
  const prevDay = new Date(new Date(`${day}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
  let prev = { ranks: [] };
  try { prev = await fetchRanks({ cid: cat[0], day: prevDay, gender: g, age: a, count: 40 }); } catch { /* 변동 없이 */ }
  const before = new Map(prev.ranks.map((x) => [x.keyword, x.rank]));
  const items = cur.ranks.slice(0, 20).map((x) => {
    const p = before.get(x.keyword);
    const change = !prev.ranks.length ? 'same' : p == null ? 'new' : p > x.rank ? 'up' : p < x.rank ? 'down' : 'same';
    return { rank: x.rank, keyword: x.keyword, change, delta: p == null ? null : p - x.rank };
  });
  const label = [`${Number(day.slice(5, 7))}.${Number(day.slice(8, 10))} 기준`, a ? `${a}대` : '', g === 'f' ? '여성' : g === 'm' ? '남성' : ''].filter(Boolean).join(' ').replace(' 기준 ', ' 기준, ');
  const data = { category: { id: cat[0], name: cat[1] }, day, label, items, fetched_at: new Date().toISOString() };
  cache.set(key, { at: Date.now(), data });
  return data;
}

module.exports = { popular, CATEGORIES, AGES, _cache: cache };
