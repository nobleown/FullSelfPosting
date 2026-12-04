'use strict';
const db = require('../db');

/**
 * AI 이미지 다양화 엔진
 * - 이미지마다 구도·배경(인테리어/바닥면)·빛·사진 느낌·사용 장면을 다르게 고른다.
 * - 같은 글 안의 다른 이미지와 겹치지 않고, 계정의 최근 이미지에서 쓴 값은 가장 나중에 다시 쓴다(가장 오래 안 쓴 값 우선).
 * - 상품 자체(모양·색·구조)는 건드리지 않는다. 장소의 "방 종류"는 분석된 사용 환경을 따르고, 여기서는 그 안의 스타일만 바꾼다.
 * - 고른 값은 장면(extra.variety)에 저장해 재시도할 때도 같은 연출을 유지한다.
 */
const P = (id, ko, en) => ({ id, ko, en });
const POOLS = {
  // 후킹 이미지: 각도까지 크게 바꾼다
  angle: [
    P('top_down', '위에서 내려다본 구도', 'Top-down overhead view looking straight down at the product and its surface.'),
    P('high45', '45도 위에서 본 구도', 'Casual 45-degree high angle, as if standing next to the table and shooting down.'),
    P('eye_level', '눈높이 정면 구도', 'Straight-on eye-level shot at the height of the product.'),
    P('low_table', '바닥면에 붙인 낮은 구도', 'Low angle from just above the surface the product sits on, with soft background blur.'),
    P('close_detail', '가까이 찍은 디테일 구도', 'Close-up that fills most of the frame with the product, showing material texture, shallow depth of field.'),
    P('wide_room', '공간이 보이는 넓은 구도', 'Wider shot where the product is clearly visible but the surrounding room context takes up a good part of the frame.'),
    P('off_center', '한쪽에 둔 여백 구도', 'Product placed off-center (rule of thirds) with natural empty space on one side.'),
    P('pov', '사용자 시점(1인칭) 구도', 'First-person point of view, looking at the product from where the user would be, like a quick look-down snapshot.'),
  ],
  // 실사용 사진: 상품 모양 보존을 위해 보는 방향은 원본과 비슷하게, 거리·배치·여백만 바꾼다
  framing: [
    P('close', '가까이 꽉 찬 사용 장면', 'Close framing on the product in use, the product filling about half of the frame.'),
    P('medium', '주변까지 보이는 중간 거리', 'Medium distance showing the product in use plus the nearby area around it.'),
    P('wide', '방이 보이는 먼 거리', 'Farther framing that shows the product in use within the room.'),
    P('off_center', '한쪽으로 치우친 배치', 'Product in use placed slightly off-center with some everyday context on the other side.'),
    P('slight_high', '살짝 위에서 툭 찍은 사진', 'Slightly high, casual handheld angle as if snapped quickly while using it.'),
    P('pov', '사용하면서 내려다본 시점', 'First-person view while using it, looking down at the product.'),
  ],
  light: [
    P('morning', '아침 창가 햇살', 'Bright fresh morning daylight from a window, soft shadows.'),
    P('overcast', '흐린 날 부드러운 빛', 'Soft, even overcast daylight with gentle low-contrast shadows.'),
    P('golden', '늦은 오후 창가 빛', 'Late-afternoon daylight from a window with long soft shadows; neutral white balance on the product.'),
    P('lamp', '저녁 실내 조명', 'Evening indoor light from ceiling and table lamps, cozy room; the product itself evenly lit in neutral white light.'),
    P('ceiling', '형광등 실내조명', 'Ordinary cool-white ceiling light of an apartment at night, realistic and slightly flat.'),
    P('backlight', '창을 등진 역광', 'Gentle backlight from a window behind, with soft rim light on the product.'),
  ],
  look: [
    P('snapshot', '휴대폰으로 툭 찍은 느낌', 'Casual smartphone snapshot look, natural colors, slight imperfection in framing.'),
    P('airy', '밝고 산뜻한 느낌', 'Bright, airy and clean look with light tones (still a real phone photo, not a studio ad).'),
    P('warm', '아늑한 느낌(소품·공간으로)', 'Cozy, homey feel created by the room and props, soft contrast; the product keeps its true colors.'),
    P('muted', '차분한 저채도 느낌', 'Calm muted colors, low saturation, natural film-like softness.'),
    P('vivid', '선명하고 생생한 느낌', 'Crisp, vivid but natural colors, sharp focus on the product.'),
    P('moody', '차분한 감성 느낌(배경만)', 'Calm, slightly lower-key background while the product itself is brightly and evenly lit in its true colors.'),
  ],
  surface: [
    P('oak', '밝은 원목 테이블', 'light oak wooden surface'),
    P('marble', '흰 대리석 상판', 'white marble countertop'),
    P('walnut', '짙은 월넛 책상', 'dark walnut desk surface'),
    P('linen', '린넨 패브릭 위', 'wrinkled natural linen fabric'),
    P('concrete', '회색 콘크리트·타일', 'gray concrete or matte tile surface'),
    P('white_desk', '흰색 무광 테이블', 'plain matte white table'),
    P('knit', '니트 담요 위', 'soft knit blanket'),
    P('rattan', '라탄·우드 트레이', 'rattan or wooden tray'),
  ],
  interior: [
    P('minimal_white', '하얀 미니멀 아파트', 'minimal white Korean apartment interior'),
    P('warm_wood', '따뜻한 원목 인테리어', 'warm wood-toned cozy interior'),
    P('modern_gray', '모던 그레이 인테리어', 'modern gray and black interior'),
    P('plants', '식물이 있는 공간', 'interior with a few green houseplants'),
    P('studio_room', '작은 원룸', 'small lived-in studio apartment'),
    P('family', '아이 물건이 보이는 가족 집', 'family home with a few kids items around'),
    P('vintage', '빈티지한 공간', 'slightly vintage interior with older furniture'),
  ],
  // 실사용 사진의 "순간"
  moment: [
    P('in_action', '사용하는 순간', 'Captured in the middle of normal use.'),
    P('just_done', '막 쓰고 난 직후', 'Right after using it, showing the natural result of its verified use.'),
    P('ready', '쓰려고 꺼내 둔 모습', 'Placed ready to use exactly where it is normally used.'),
    P('daily_spot', '늘 두는 자리', 'Sitting in its everyday spot among the owner\'s usual things.'),
    P('feature', '핵심 기능 부분 사용', 'Showing one verified key part of the product while it is being used.'),
  ],
};
const DIMS = { hook: ['angle', 'light', 'look', 'surface'], usage: ['framing', 'light', 'look', 'interior', 'moment'], effect: ['light', 'look', 'interior'] };

function recentVarieties(ownerId, limit = 12) {
  return db.all(`SELECT gs.extra FROM generation_scenes gs JOIN generation_jobs gj ON gj.id = gs.job_id
      WHERE gj.owner_id = ? AND gs.scene_type = 'ai_image' AND json_extract(gs.extra, '$.variety') IS NOT NULL ORDER BY gs.id DESC LIMIT ?`, ownerId, limit)
    .map((r) => db.J(r.extra, {}).variety).filter(Boolean);
}

/**
 * role: 'hook' | 'usage'. sameJob: 같은 글의 다른 이미지 variety 목록(겹치지 않게).
 * 최근 사용 순서를 보고 가장 오래 안 쓴 값 중 무작위로 고른다.
 */
function pick(ownerId, role = 'hook', sameJob = [], rand = Math.random) {
  const recent = recentVarieties(ownerId);
  const out = { role };
  for (const dim of DIMS[role] || DIMS.hook) {
    const pool = POOLS[dim];
    const taken = new Set(sameJob.map((v) => v?.[dim]).filter(Boolean));
    // 최근에 쓴 위치(0 = 가장 최근). 안 쓴 값은 Infinity
    const lastUsed = (id) => { const i = recent.findIndex((v) => v[dim] === id); return i < 0 ? Infinity : i; };
    let cands = pool.filter((x) => !taken.has(x.id));
    if (!cands.length) cands = pool;
    const best = Math.max(...cands.map((x) => lastUsed(x.id)));
    const top = cands.filter((x) => lastUsed(x.id) === best);
    out[dim] = top[Math.floor(rand() * top.length)].id;
  }
  return out;
}

// 설치·부착·착용하거나 큰 상품(커튼·블라인드·매트 등)에 맞는 구도. 탁자 위·위에서 내려다보기·바짝 붙은 구도는 상품을 작은 물건처럼 바꿔 그리게 만든다
const PLACED_ANGLES = new Set(['eye_level', 'wide_room', 'off_center', 'pov']);
const PLACED_COMPOSITION = 'Eye-level shot that shows the whole product at full size in its real installed place, with some of the room around it.';

/**
 * 프롬프트에 넣을 연출 문구.
 * opts.placed = 설치·부착·착용하거나 탁자에 올릴 수 없는 큰 상품 → "탁자 위" 바닥면·탁자 구도는 넣지 않음 (상품 사실과 충돌하면 모델이 상품을 바꿔 버림)
 */
function promptLines(v, opts = {}) {
  if (!v) return [];
  const g = (dim) => POOLS[dim].find((x) => x.id === v[dim]); // 예전에 저장된 값이 목록에 없으면 그 줄은 생략
  // opts.recipe = 실제 사진에서 뽑은 장면 설명서(배경·빛·구도)가 있음 → 무작위 구도·배경·빛은 넣지 않고 사진 느낌·순간만
  const free = !opts.recipe;
  const lines = ['VARIATION (make this photo look different from other photos; product itself unchanged):'];
  if (free && v.angle && g('angle')) lines.push(`- Composition: ${opts.placed && !PLACED_ANGLES.has(v.angle) ? PLACED_COMPOSITION : g('angle').en}`);
  if (free && v.framing && g('framing')) lines.push(`- Framing: ${g('framing').en} Keep the product seen from a viewpoint similar to the reference.`);
  if (v.moment && g('moment')) lines.push(`- Moment: ${g('moment').en}`);
  if (free && v.surface && g('surface') && !opts.placed) lines.push(`- Surface: the product rests on a ${g('surface').en} (only if it suits where this product is normally used; otherwise pick a believable surface of a similar tone).`);
  if (free && v.interior && g('interior')) lines.push(`- Background style: a ${g('interior').en}, in the kind of room where this product is normally used.`);
  if (free && v.light && g('light')) lines.push(`- Light: ${g('light').en}`);
  if (v.look && g('look')) lines.push(`- Photo look: ${g('look').en}`);
  lines.push('- These variations change only the room, light and camera; they never change the product, its size or where and how it is placed.');
  return lines;
}

/** 화면 표시용 한국어 요약 */
function summary(v) {
  if (!v) return '';
  return (DIMS[v.role] || DIMS.hook).map((dim) => POOLS[dim].find((x) => x.id === v[dim])?.ko).filter(Boolean).join(' · ');
}

module.exports = { POOLS, DIMS, PLACED_ANGLES, pick, promptLines, summary, recentVarieties };
