'use strict';

/**
 * 쿠팡파트너스 채널 아이디(subId)별 링크 (2026-12-19)
 * 사용자가 쿠팡파트너스 채널 아이디 관리에서 3개를 새로 만들어, 플랫폼마다 다른 채널 아이디로 링크를 만들고
 * 쿠팡 리포트의 채널별 클릭·주문을 따로 본다.
 *  - 스레드: buyerthread (Threads 본문·첫 댓글)
 *  - 인스타그램: buyerinsta (인포크 프로필링크에 등록·복사하는 링크)
 *  - 페이스북: buyerfacebook (페이스북 본문·첫 댓글)
 * 기존 단일 channel_id(headbuyer)와 그 링크는 레거시로 보존하고, 채널별 링크가 아직 없는 상품은
 * 기존 링크(affiliate.shorten_url)로 안전하게 폴백한다.
 */
const PLATFORMS = ['threads', 'instagram', 'facebook'];
const PLATFORM_LABEL = { threads: '스레드', instagram: '인스타그램', facebook: '페이스북' };
const DEFAULT_SUB_IDS = { threads: 'buyerthread', instagram: 'buyerinsta', facebook: 'buyerfacebook' };
const CHANNEL_FIELDS = { threads: 'channel_id_threads', instagram: 'channel_id_instagram', facebook: 'channel_id_facebook' };
/** 리포트(sub_id) → 표시 이름·플랫폼 */
const SUB_ID_INFO = {
  buyerthread: { platform: 'threads', label: '스레드' },
  buyerinsta: { platform: 'instagram', label: '인스타그램' },
  buyerfacebook: { platform: 'facebook', label: '페이스북' },
  headbuyer: { platform: 'legacy', label: '기존 (headbuyer)' },
};

const asAff = (x) => {
  if (!x) return {};
  if (typeof x === 'string') { try { return JSON.parse(x) || {}; } catch { return {}; } }
  if (x.affiliate != null) return asAff(x.affiliate); // products 행을 그대로 넘겨도 됨
  return x;
};

/** 저장된 채널별 링크 { threads: {...}, instagram: {...}, facebook: {...} } */
function channelsOf(x) {
  const aff = asAff(x);
  const ch = aff.channels;
  return ch && typeof ch === 'object' ? ch : {};
}

/** 이 플랫폼에 쓸 링크: 채널별 링크 → (없으면) 기존 대표 링크 */
function linkFor(x, platform) {
  const aff = asAff(x);
  const ch = channelsOf(aff)[platform];
  const url = ch && ch.shorten_url ? String(ch.shorten_url) : null;
  return url || String(aff.shorten_url || '').trim() || null;
}

/** 이 플랫폼 링크의 전체 정보 { sub_id, shorten_url, ... } — 없으면 null */
function entryFor(x, platform) {
  const aff = asAff(x);
  const ch = channelsOf(aff)[platform];
  if (ch && ch.shorten_url) return ch;
  return aff.shorten_url ? { sub_id: aff.sub_id || null, shorten_url: aff.shorten_url, via: aff.via || null, fallback: true } : null;
}

/** 대표 링크 + 채널별 링크 전부 (본문·댓글의 링크를 다른 채널 링크로 바꿀 때 쓸 알려진 링크 목록) */
function allLinks(x) {
  const aff = asAff(x);
  const out = new Set();
  if (aff.shorten_url) out.add(String(aff.shorten_url).trim());
  for (const p of PLATFORMS) {
    const ch = channelsOf(aff)[p];
    if (ch && ch.shorten_url) out.add(String(ch.shorten_url).trim());
  }
  out.delete('');
  return out;
}

/**
 * 글 속의 쿠팡 링크를 이 플랫폼의 채널 링크로 바꾼다.
 * 알려진 링크(대표 링크·다른 채널 링크)만 바꾸므로, 사용자가 직접 바꿔 넣은 다른 링크는 건드리지 않는다.
 */
function swapLink(text, x, platform) {
  if (text == null) return text;
  const target = linkFor(x, platform);
  if (!target) return String(text);
  let out = String(text);
  for (const u of allLinks(x)) if (u !== target) out = out.split(u).join(target);
  return out;
}

/** 글 속에 들어 있는 알려진 링크 하나 (없으면 이 플랫폼 링크, 그것도 없으면 null) */
function linkInText(text, x, platform = 'threads') {
  const t = String(text || '');
  for (const u of allLinks(x)) if (t.includes(u)) return u;
  return linkFor(x, platform);
}

/** sub_id → { platform, label } — 모르는 sub_id 는 기타로 */
function subInfo(subId) {
  const s = String(subId || '').trim();
  return SUB_ID_INFO[s] || { platform: 'other', label: s ? `기타 (${s})` : '기타' };
}

module.exports = { PLATFORMS, PLATFORM_LABEL, DEFAULT_SUB_IDS, CHANNEL_FIELDS, SUB_ID_INFO, channelsOf, linkFor, entryFor, allLinks, swapLink, linkInText, subInfo };
