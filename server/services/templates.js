'use strict';
const db = require('../db');

/** 공통 촬영 템플릿 6종 (작업지시서 제5장) — 운영자가 수정/추가 가능 */
const COMMON_STYLE = 'Natural smartphone footage in an ordinary home, soft natural indoor light, close-up product-centric framing, static or minimal camera movement, hands and arms only (no faces), authentic textures, no cinematic grading, no effects, no text overlays.';

const SEED = [
  {
    id: 'unboxing', name: '언박싱형', category: ['디지털', '주방용품', '소형가전', '생활용품', '패션소품'], excluded_types: ['포장 이미지 미확보 상품'],
    prompt: 'Top-down slightly angled view of the product on a wooden or white table, hands taking the product out of its verified packaging.',
    video_prompt: 'Hands gently lift the product out of its real packaging on a table. Static camera, slight top-down angle. Only use packaging visible in the reference.',
    camera_config: { height: 'table+40cm', angle: '30° 하향', movement: 'fixed' }, lighting_config: { direction: '창가 측면광', temperature: '5000K' }, background_config: { default: '우드톤/화이트 테이블' },
    hands: 1, allowed_actions: ['포장에서 꺼내기', '테이블에 내려놓기'], prohibited_actions: ['포장·박스·브랜드 패키지 임의 생성'], default_duration: 5, risk_level: 'medium', prefers_real_video: 0,
  },
  {
    id: 'hand_showcase', name: '핸드 쇼케이스형', category: ['생활용품', '휴대용 디지털', '주방소품', '소형가전', '가방', '파우치'], excluded_types: ['대형 가구'],
    prompt: 'A hand holding the exact product at a front or 45-degree angle in a natural indoor space, showing shape, color, and material.',
    video_prompt: 'A hand holds the product and slowly tilts it a little to show its front and side. Limited, gentle motion. Do not rotate 360 degrees.',
    camera_config: { height: '가슴 높이', angle: '정면/45°', movement: 'fixed' }, lighting_config: { direction: '부드러운 정면광', temperature: '5000K' }, background_config: { default: '흐린 실내 배경' },
    hands: 1, allowed_actions: ['손에 들고 기울이기', '가볍게 위치 이동'], prohibited_actions: ['360도 회전', '기준 이미지에 없는 면 생성'], default_duration: 5, risk_level: 'low', prefers_real_video: 0,
  },
  {
    id: 'interaction', name: '제품 조작형', category: ['소형가전', '주방용품', '디지털'], excluded_types: ['작동 원리 미확인 상품'],
    prompt: 'A hand interacting with a verified part of the product (button, lid, handle) in a home setting.',
    video_prompt: 'A finger presses a verified button or a hand opens the verified lid once. Single simple action. No invented functions or results.',
    camera_config: { height: '테이블+30cm', angle: '45°', movement: 'fixed' }, lighting_config: { direction: '측면광', temperature: '4800K' }, background_config: { default: '주방/책상' },
    hands: 1, allowed_actions: ['버튼 누르기', '뚜껑 열기', '손잡이 잡기'], prohibited_actions: ['버튼 위치 변경', '없는 기능 생성', '허위 작동 결과'], default_duration: 5, risk_level: 'high', prefers_real_video: 1,
  },
  {
    id: 'installation', name: '설치 및 배치형', category: ['수납용품', '욕실용품', '부착형', '조립형', '홈인테리어'], excluded_types: [],
    prompt: 'The product placed or installed in its real usage space such as next to a fridge, kitchen, bathroom, desk, or storage area.',
    video_prompt: 'The already-installed product is shown in place; a hand places one everyday item onto it. Exact installation steps are not depicted.',
    camera_config: { height: '눈높이', angle: '정면', movement: 'slow push-in' }, lighting_config: { direction: '실내 천장광+자연광', temperature: '4500K' }, background_config: { default: '냉장고 옆/주방/욕실/책상' },
    hands: 1, allowed_actions: ['설치 완료 상태 보여주기', '물건 하나 올려놓기'], prohibited_actions: ['실제와 다른 설치 방법', '설치 과정 임의 생성'], default_duration: 5, risk_level: 'medium', prefers_real_video: 1,
  },
  {
    id: 'demonstration', name: '실제 사용 시연형', category: ['소형가전', '주방도구', '휴대용 기기'], excluded_types: ['실제 기능 영상 미확보 복잡 기계'],
    prompt: 'The product being used for its verified core function in a home.',
    video_prompt: 'Show the verified core use of the product in one simple motion. Use only actions confirmed by real footage.',
    camera_config: { height: '테이블+30cm', angle: '45°', movement: 'fixed' }, lighting_config: { direction: '측면광', temperature: '5000K' }, background_config: { default: '사용 환경' },
    hands: 1, allowed_actions: ['확인된 핵심 기능 1회 시연'], prohibited_actions: ['전기 작동·절삭·재봉·조립 장면 임의 생성'], default_duration: 5, risk_level: 'very_high', prefers_real_video: 1,
  },
  {
    id: 'final_result', name: '사용 완료 및 결과형', category: ['수납용품', '홈인테리어', '무드등', '디지털'], excluded_types: [],
    prompt: 'The product in its finished, in-use state together with its environment, e.g. organized kitchen, installed rack, lamp turned on.',
    video_prompt: 'Slow, gentle camera move around the finished setup with the product in use. No before/after comparison, no exaggerated results.',
    camera_config: { height: '눈높이', angle: '정면/약간 측면', movement: 'slow pan' }, lighting_config: { direction: '자연광', temperature: '4800K' }, background_config: { default: '정돈된 생활 공간' },
    hands: 0, allowed_actions: ['완료 상태 보여주기', '부드러운 카메라 이동'], prohibited_actions: ['전후 비교', '과장된 결과', '허위 효과'], default_duration: 5, risk_level: 'low', prefers_real_video: 0,
  },
];

function seed() {
  for (const t of SEED) {
    const exists = db.one('SELECT id FROM shooting_templates WHERE id = ?', t.id);
    if (exists) continue;
    db.run(`INSERT INTO shooting_templates (id, name, category, excluded_types, prompt, video_prompt, camera_config, lighting_config, background_config, hands,
              allowed_actions, prohibited_actions, default_duration, recommended_model, risk_level, prefers_real_video)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    t.id, t.name, db.S(t.category), db.S(t.excluded_types), `${t.prompt} ${COMMON_STYLE}`, t.video_prompt, db.S(t.camera_config), db.S(t.lighting_config),
    db.S(t.background_config), t.hands, db.S(t.allowed_actions), db.S(t.prohibited_actions), t.default_duration, 'longcat', t.risk_level, t.prefers_real_video);
  }
}

function decorate(t) {
  return t && {
    ...t,
    category: db.J(t.category, []), excluded_types: db.J(t.excluded_types, []), camera_config: db.J(t.camera_config, {}),
    lighting_config: db.J(t.lighting_config, {}), background_config: db.J(t.background_config, {}),
    allowed_actions: db.J(t.allowed_actions, []), prohibited_actions: db.J(t.prohibited_actions, []),
    hands: !!t.hands, enabled: !!t.enabled, prefers_real_video: !!t.prefers_real_video,
  };
}

const list = (onlyEnabled = false) => db.all(`SELECT * FROM shooting_templates ${onlyEnabled ? 'WHERE enabled = 1' : ''} ORDER BY rowid`).map(decorate);
const get = (id) => decorate(db.one('SELECT * FROM shooting_templates WHERE id = ?', id));

function save(t) {
  const id = String(t.id || '').trim();
  if (!/^[a-z0-9_]{2,40}$/.test(id)) throw Object.assign(new Error('bad id'), { code: 'VALIDATION' });
  const prev = get(id);
  const row = { ...(prev || {}), ...t };
  const version = prev ? prev.template_version + 1 : 1;
  db.run(`INSERT INTO shooting_templates (id, name, category, excluded_types, template_version, prompt, video_prompt, camera_config, lighting_config, background_config,
            hands, allowed_actions, prohibited_actions, default_duration, recommended_model, risk_level, prefers_real_video, enabled, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET name=excluded.name, category=excluded.category, excluded_types=excluded.excluded_types, template_version=excluded.template_version,
            prompt=excluded.prompt, video_prompt=excluded.video_prompt, camera_config=excluded.camera_config, lighting_config=excluded.lighting_config,
            background_config=excluded.background_config, hands=excluded.hands, allowed_actions=excluded.allowed_actions, prohibited_actions=excluded.prohibited_actions,
            default_duration=excluded.default_duration, recommended_model=excluded.recommended_model, risk_level=excluded.risk_level,
            prefers_real_video=excluded.prefers_real_video, enabled=excluded.enabled, updated_at=excluded.updated_at`,
  id, row.name, db.S(row.category || []), db.S(row.excluded_types || []), version, row.prompt, row.video_prompt, db.S(row.camera_config || {}),
  db.S(row.lighting_config || {}), db.S(row.background_config || {}), row.hands ? 1 : 0, db.S(row.allowed_actions || []), db.S(row.prohibited_actions || []),
  Number(row.default_duration) || 5, row.recommended_model || 'longcat', row.risk_level || 'low', row.prefers_real_video ? 1 : 0, row.enabled === false ? 0 : 1, db.now());
  return get(id);
}

module.exports = { seed, list, get, save, SEED, COMMON_STYLE };
