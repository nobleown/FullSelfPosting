'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');
const creds = require('../credentials');
const settings = require('../settings');
const products = require('./products');
const { logError } = require('./logs');
const { AppError } = require('../errors');

/**
 * 원문 장면 분석: 원문 게시물(SNS 영상·사진)에서 장면 4~6장을 뽑아 AI가 컨셉을 정리한다.
 * - 원문은 참고만 한다. 뽑은 장면은 분석용으로만 서버에 잠시 보관하고, 게시하거나 이미지 모델에 그대로 넣지 않는다.
 * - 결과(장소·조명·등장인물·행동·핵심 순간·분위기)로 후킹·사용 장면을 "새 장소·새 인물·새 구도"로 다시 연출한다.
 * - 어두운 조명·아이 등장 같은 예외는 원문이 그렇고 상품 기능·용도에 맞을 때만 허용한다.
 */
const SCENE_VERSION = 5; // v2: 마케팅 핵심·눈에 보이는 변화 / v3: 여러 단계 사용 과정·필요한 도구(드라이기 등)·첫 장 필수 요소, 다른 상품 판정은 상품 종류가 다를 때만 / v4: 시연 영상의 시작 장면(변화 전) / v5: 변화 중인 순간(반은 변하고 반은 그대로)·변한 뒤 실제 질감
const MAX_VIDEO_BYTES = 80 * 1024 * 1024;
const FRAME_POINTS = [0.08, 0.3, 0.5, 0.7, 0.92];
const FRAME_POINTS_LONG = [0.05, 0.2, 0.35, 0.5, 0.65, 0.8, 0.95]; // 10초 넘는 영상은 여러 장면(과정·결과)이 이어지는 경우가 많아 7장
const MAX_FRAMES = 8;
const SUBJECTS = ['hands', 'adult', 'child', 'pet'];

const S = { type: 'STRING' };
const SCHEMA = {
  type: 'OBJECT',
  required: ['has_usage_scene', 'summary_ko', 'selling_point_ko', 'setting', 'lighting', 'lighting_kind', 'subjects', 'action', 'key_moment', 'key_moment_ko', 'mood', 'camera',
    'has_transformation', 'transformation', 'function_shown', 'function_matches_product', 'mismatch_ko', 'light_is_function', 'child_fits',
    'hook_scene', 'hook_scene_ko', 'process_scene', 'process_scene_ko', 'usage_scenes', 'shared', 'video_recommended', 'video_reason_ko', 'video_motion',
    'process_steps', 'process_ko', 'required_props', 'must_show', 'must_show_ko', 'video_motion_ko', 'before_state', 'before_state_ko', 'result_look'],
  properties: {
    has_usage_scene: { type: 'BOOLEAN' }, summary_ko: S, selling_point_ko: S, setting: S, lighting: S,
    has_transformation: { type: 'BOOLEAN' }, transformation: S, mismatch_ko: S, process_scene: S, process_scene_ko: S,
    process_steps: { type: 'ARRAY', items: S }, process_ko: S, required_props: { type: 'ARRAY', items: S }, must_show: S, must_show_ko: S, video_motion_ko: S, before_state: S, before_state_ko: S, result_look: S,
    lighting_kind: { type: 'STRING', enum: ['bright', 'normal', 'dim', 'dark'] },
    subjects: { type: 'ARRAY', items: { type: 'STRING', enum: SUBJECTS } },
    action: S, key_moment: S, key_moment_ko: S, mood: S, camera: S,
    function_shown: S, function_matches_product: { type: 'BOOLEAN' }, light_is_function: { type: 'BOOLEAN' }, child_fits: { type: 'BOOLEAN' },
    hook_scene: S, hook_scene_ko: S,
    usage_scenes: { type: 'ARRAY', items: { type: 'OBJECT', required: ['scene', 'scene_ko'], properties: { scene: S, scene_ko: S } } },
    shared: S, video_recommended: { type: 'BOOLEAN' }, video_reason_ko: S, video_motion: S,
  },
};

const frameDir = (productId) => path.join(config.storageDir, 'source-frames', String(productId));
const clip = (v, n) => String(v || '').trim().slice(0, n);

/** 영상 버퍼에서 장면 5장 (긴 변 480px JPEG) */
async function framesFromVideo(buf) {
  const ffmpeg = require('./ffmpeg');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-src-'));
  const file = path.join(tmp, 'src.mp4');
  try {
    fs.writeFileSync(file, buf);
    const info = await ffmpeg.probe(file);
    if (!info.duration || !info.width) throw new AppError('ASSET_UNSUPPORTED', { message: '영상을 읽을 수 없어요.' });
    return (await ffmpeg.extractFrames(file, info.duration, info.duration > 10 ? FRAME_POINTS_LONG : FRAME_POINTS)).map((f) => ({ buffer: f.buffer, mime: f.mime, at: f.at }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 사용자가 올린 참고 사진(캡처 등) → 분석용 장면 1장 (긴 변 720px JPEG) */
async function frameFromImage(buf) {
  const ffmpeg = require('./ffmpeg');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ta-srcimg-'));
  const file = path.join(tmp, 'ref');
  try {
    fs.writeFileSync(file, buf);
    const out = await ffmpeg.ff(['-i', file, '-frames:v', '1', '-vf', "scale='if(gt(iw,ih),min(720,iw),-2)':'if(gt(iw,ih),-2,min(720,ih))'", '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'], { binary: true, timeoutMs: 30000 });
    if (!out?.length) throw new AppError('ASSET_UNSUPPORTED', { message: '사진을 읽을 수 없어요.' });
    return { buffer: out, mime: 'image/jpeg' };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function download(ownerId, url, label) {
  const { request } = require('../providers/http');
  const r = await request('download', url, { raw: true, ownerId, timeoutMs: 60000, endpointLabel: label });
  if (!r.body?.length) throw new AppError('ASSET_UNSUPPORTED', { message: '빈 파일이에요.' });
  if (r.body.length > MAX_VIDEO_BYTES) throw new AppError('ASSET_UNSUPPORTED', { message: '원문 영상이 너무 커요.' });
  return r.body;
}

/** 원문 후보 게시물: 상품의 원본 게시물 → 발굴 근거 게시물(반응 큰 순, 영상 우선) */
function sourcePosts(p) {
  const attrs = db.J(p.attributes, {});
  const out = [];
  if (p.source_post_id) {
    const post = db.one('SELECT id, platform, url, media, text FROM threads_posts WHERE id = ?', p.source_post_id);
    if (post) out.push(post);
  }
  if (attrs.discovery_id) {
    const ev = db.all(`SELECT id, platform, url, media, text FROM threads_posts WHERE owner_id = ? AND discovery_id = ? AND id != ?
      ORDER BY (media LIKE '%"video"%') DESC, (like_count + 3 * COALESCE(reply_count, 0)) DESC LIMIT 4`, p.owner_id, attrs.discovery_id, p.source_post_id || 0);
    out.push(...ev);
  }
  return out;
}

/**
 * 장면 모으기: 영상이 있으면 영상에서 5장, 없으면 게시물 사진(최대 4장).
 * 영상 주소가 만료됐으면 영상 표지 사진이라도 쓴다.
 */
async function collectFrames(ownerId, p) {
  const visual = require('./visual');
  let fallback = null;
  for (const post of sourcePosts(p)) {
    const media = db.J(post.media, []);
    const vid = media.find((m) => m?.type === 'video' && /^https?:\/\//.test(m.url || ''));
    if (vid) {
      try {
        const frames = await framesFromVideo(await download(ownerId, vid.url, 'source video'));
        if (frames.length >= 3) return { frames, source: { kind: 'video', post_id: post.id, platform: post.platform, url: post.url || null } };
      } catch (e) { logError(ownerId, 'sourcescene', e, { step: 'video', product_id: p.id, post_id: post.id }); }
    }
    const urls = media.map((m) => (m?.type === 'video' ? m.thumb : m?.url)).filter((u) => /^https?:\/\//.test(u || '')).slice(0, 4);
    const imgs = (await Promise.all(urls.map((u) => visual.fetchSmall(ownerId, u).catch(() => null)))).filter(Boolean).map((x) => ({ buffer: x.buf, mime: x.mime }));
    if (imgs.length && !fallback) fallback = { frames: imgs, source: { kind: vid ? 'video_cover' : 'images', post_id: post.id, platform: post.platform, url: post.url || null } };
  }
  return fallback;
}

function saveFrames(productId, frames) {
  const dir = frameDir(productId);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return frames.map((f, i) => {
    const name = `f${i + 1}.jpg`;
    fs.writeFileSync(path.join(dir, name), f.buffer);
    return name;
  });
}

/** 저장해 둔 원문 장면 (작동 방식 분석에 근거로 다시 쓸 때) */
function storedFrames(productId, limit = 4) {
  const ss = get(productId);
  if (!ss?.frame_files?.length) return [];
  const dir = frameDir(productId);
  return ss.frame_files.slice(0, limit).map((n) => {
    try { return { buffer: fs.readFileSync(path.join(dir, n)), mime: 'image/jpeg' }; } catch { return null; }
  }).filter(Boolean);
}

/** n번째(1부터) 원문 장면 파일 경로 (화면에서 어떤 장면을 분석했는지 보여줄 때) */
function frameFile(productId, n) {
  const ss = get(productId);
  const name = ss?.frame_files?.[n - 1];
  if (!name) return null;
  const f = path.join(frameDir(productId), name);
  return fs.existsSync(f) ? f : null;
}

function get(productId) {
  const p = db.one('SELECT attributes FROM products WHERE id = ?', productId);
  return db.J(p?.attributes, {}).source_scene || null;
}

/** 원문 장면을 장면 연출에 쓸 수 있는지: 사용 장면이 있고, 판매 상품과 같은 상품일 때만 (다르면 허위 시연이 됨). 판매자가 같은 상품이라고 확인하면 사용 */
function usable(ss) {
  return !!(ss && ss.status === 'ok' && ss.has_usage_scene && (ss.function_matches_product !== false || ss.user_confirmed_match));
}

/** 판매자 확인: "원문 속 상품과 같은 상품이 맞아요" (AI 판단이 틀렸을 때) */
function confirmMatch(ownerId, productId, same = true) {
  const p = products.getOwned(productId, ownerId);
  const ss = db.J(p.attributes, {}).source_scene;
  if (!ss || ss.status !== 'ok') throw new AppError('VALIDATION', { message: '먼저 원문 장면을 분석해 주세요.' });
  const next = { ...ss, user_confirmed_match: !!same, key: `${String(ss.key || '').split('|')[0]}|${same ? 'confirmed' : 'auto'}` };
  next.permissions = permissions(next);
  products.patch(ownerId, productId, { attributes: { source_scene: next } });
  return next;
}

/** 원문 장면에 따라 허용되는 예외 (원문이 그렇고 상품 기능·용도에 맞을 때만) */
function permissions(ss) {
  if (!usable(ss)) return { child: false, dark: false, pet: false, transform: false };
  const subj = ss.subjects || [];
  return {
    child: !!ss.child_fits && subj.includes('child'),
    dark: !!ss.light_is_function && ['dim', 'dark'].includes(ss.lighting_kind),
    pet: subj.includes('pet'),
    transform: !!ss.has_transformation && !!ss.transformation,
  };
}

/**
 * 원문 장면 분석 (상품마다 원문이 바뀌지 않으면 한 번만).
 * @param {{ videoBuffer?: Buffer, imageBuffers?: Buffer[], force?: boolean }} opts videoBuffer = 사용자가 직접 올린 원문·참고 영상 (원문 주소가 만료됐거나 더 좋은 참고 영상이 있을 때)
 *   imageBuffers = 사용자가 올린 참고 사진(캡처): 지금까지 분석한 장면에 더해 함께 분석 (최대 8장)
 */
async function analyze(ownerId, productId, { videoBuffer = null, imageBuffers = null, force = false } = {}) {
  const p = products.getOwned(productId, ownerId);
  const attrs = db.J(p.attributes, {});
  const cur = attrs.source_scene;
  if (!videoBuffer && !imageBuffers?.length && !force && cur && cur.version === SCENE_VERSION && (cur.status === 'ok' || cur.status === 'none')) return cur;
  if (!creds.resolve(ownerId, 'gemini', { required: false })) throw new AppError('PROVIDER_NOT_CONFIGURED', { message: 'Gemini 연결이 필요해요.' });
  let got;
  if (videoBuffer) {
    const frames = await framesFromVideo(videoBuffer);
    got = { frames, source: { kind: 'upload', hash: crypto.createHash('sha256').update(videoBuffer).digest('hex').slice(0, 16) } };
  } else if (imageBuffers?.length) {
    const added = [];
    for (const b of imageBuffers.slice(0, MAX_FRAMES)) added.push(await frameFromImage(b));
    const prev = cur?.status === 'ok' ? storedFrames(productId, MAX_FRAMES) : [];
    const h = crypto.createHash('sha256');
    imageBuffers.forEach((b) => h.update(b));
    got = { frames: [...prev, ...added].slice(-MAX_FRAMES), source: { kind: 'upload', hash: h.digest('hex').slice(0, 16), images: added.length, base: cur?.source?.kind || null } };
  } else {
    got = await collectFrames(ownerId, p);
  }
  if (!got?.frames?.length) {
    const none = { version: SCENE_VERSION, status: 'none', reason: sourcePosts(p).length ? '원문 영상·사진을 불러오지 못했어요.' : '원문 게시물이 없어요.', at: db.now() };
    products.patch(ownerId, productId, { attributes: { source_scene: none } });
    return none;
  }
  const gemini = require('../providers/gemini');
  const analysisSvc = require('./analysis');
  const a = analysisSvc.latest(productId)?.analysis || null;
  const info = attrs.product_info || null;
  const cand = p.matched_candidate_id ? db.one('SELECT name FROM coupang_candidates WHERE id = ?', p.matched_candidate_id) : null;
  const ref = analysisSvc.referenceImages(productId, ownerId)[0];
  // 근거 글: 원문 게시물 글(사람들이 "와" 한 이유가 적혀 있는 경우가 많음) + 쿠팡·웹에서 확인한 사용법
  const texts = sourcePosts(p).map((x) => String(x.text || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 3).map((t) => t.slice(0, 400));
  const op = attrs.creative?.operation;
  const userNote = op?.user_note_ko || op?.user_note || '';
  const parts = [
    ...(ref ? [{ text: '[판매 상품 사진] 아래 장면들 속에서 이 상품을 찾으세요.' }, gemini.imagePart(require('./assets').readFile(ref), ref.mime)] : []),
    ...got.frames.flatMap((f, i) => [{ text: `[원문 장면 ${i + 1}${f.at != null ? ` · ${f.at}초` : ''}]` }, gemini.imagePart(f.buffer, f.mime)]),
    { text: [
      `상품: ${cand?.name || p.title}`,
      `확인된 특징: ${[...(a?.verified_features || []), ...(info?.features || [])].slice(0, 10).join(' / ') || '없음'}`,
      `쿠팡·웹 상품 설명: ${clip([info?.summary, ...(info?.benefits || [])].filter(Boolean).join(' / '), 400) || '없음'}`,
      ...(op?.summary_ko ? [`상세페이지·사용 사진에서 확인한 사용법: ${op.summary_ko}`] : []),
      ...(userNote ? [`판매자가 직접 바로잡은 사용법(가장 정확): ${userNote}`] : []),
      ...(texts.length ? ['원문 게시물 글(참고, 베끼지 않음):', ...texts.map((t) => `- ${t}`)] : []),
      '',
      '위 장면들은 이 상품을 소개한 원문 SNS 게시물(영상)입니다. 참고만 하고 그대로 베끼지 않습니다. 자막·스티커·광고 표기·워터마크·글자는 무시하세요.',
      '0) 마케팅 핵심부터: 이 영상에 사람들이 왜 반응했는지(selling_point_ko, 한국어 한 줄. 예: "드라이기 바람만 쐬면 그림이 폭신하게 부풀어 오르는 신기함"). 상품 자체보다 "그 상품으로 일어나는 일"이 핵심인 경우가 많아요.',
      '1) 원문이 상품을 실제로 쓰는 장면인지(has_usage_scene) 판단하고, 장소(setting)·조명(lighting, lighting_kind)·등장(subjects: 손만=hands, 어른=adult, 아이·아기=child, 반려동물=pet)·행동(action)·분위기(mood)·카메라 위치와 앵글(camera)을 영어로 정리하세요. summary_ko 는 한국어 한 줄.',
      '   key_moment: 보는 사람이 "와" 하는 바로 그 순간(영어, 구체적으로: 무엇이 어떻게 변하거나 움직이는지). key_moment_ko 는 한국어 한 줄.',
      '   has_transformation: 상품을 쓰면 눈에 보이는 변화가 생기는지(납작한 그림이 부풀어 오름, 얼룩이 지워짐, 빛이 바닥에 비침 등). transformation: 무엇이 → 무엇 때문에 → 어떻게 바뀌는지 영어 한 문장.',
      '   result_look: 변한 뒤의 모습이 실제로 어떻게 보이는지(영어, 장면에서 보이는 그대로 구체적으로: 질감·높이·광택·색 변화. 예: matte bumpy foam texture like popcorn icing, raised about 3-5 mm above the paper, colors slightly lighter and softer than the flat glossy ink, outlines puffed too). 변화가 없는 상품이면 결과가 보이는 모습.',
      '2) function_shown: 영상에서 실제로 보이는 상품 기능과 작동 방식(영어, 무엇으로 작동하는지 포함: 열·물·전기·손 등).',
      '   process_steps: 상품을 처음부터 끝까지 쓰는 전체 과정(영어, 2~4단계, 순서대로). 원문 영상·게시물 글·상세페이지 사용법을 모두 합치세요. 근거마다 다른 단계가 보이면(예: 상세페이지엔 워터브러시로 칠하기, 영상엔 드라이기로 말리기) 둘 다 쓰는 여러 단계 과정일 가능성이 높으니 합쳐서 순서대로 적으세요. process_ko: 그 과정을 한국어 한 줄(예: 워터브러시로 그림을 칠하고 → 드라이기로 따뜻한 바람을 쐬면 → 선이 폭신하게 부풀어 올라요).',
      '   required_props: 핵심 순간을 보여주는 데 꼭 필요하지만 판매 상품에 들어 있지 않은 물건(영어, 예: a hair dryer blowing warm air, a microwave, running water). 없으면 빈 배열.',
      '   function_matches_product: 원문 속 상품과 판매 상품이 같은 종류의 상품인지. 상품 종류 자체가 다를 때만 false(예: 원문은 무드등인데 판매 상품은 가습기). 구성품·브랜드·디자인 차이나, 사용 단계가 근거마다 조금 달리 보이는 것(물로 칠한 뒤 드라이기로 말리는 등)은 같은 상품으로 봅니다. 애매하면 true. false 일 때만 mismatch_ko 에 무엇이 다른지 한국어 한 줄(같으면 빈 문자열).',
      '   light_is_function: 빛·투사·발광 자체가 상품의 핵심 기능인지(조명·프로젝터·무드등 등). child_fits: 아이가 이 상품의 자연스러운 사용자·사용 장면인지(아이용 장난감·미술놀이·육아용품 등).',
      '3) hook_scene: 첫 장(스크롤을 멈추게 하는 장면) = key_moment 를 새 장소·새 인물·새 구도로 다시 연출한 영어 2~3문장. 변화가 "지금 일어나는 순간"을 화면 한가운데 크게 보여주세요(예: 따뜻한 바람을 받은 그림의 선이 폭신하게 부풀어 오르는 중). 변화를 일으키는 도구·동작이 있으면(드라이기·스팀·물 등) 그 도구가 작동하는 모습과 변화가 한 장면에 함께 보여야 합니다(예: 손에 든 드라이기에서 따뜻한 바람이 그림에 닿고 그 부분 선이 부풀어 오르는 중). 가장 강한 첫 장은 "변화가 진행 중인 순간"이에요: 도구가 닿은 부분은 이미 변했고 나머지는 아직 그대로인 모습이 한 장면 안에 함께 보이게(예: 드라이기 바로 아래 공룡 몸통은 이미 폭신하게 부풀었고 꼬리·다리는 아직 납작하고 반짝이는 마커 선). 분할 화면·비교 사진이 아니라 하나의 실제 장면 안에서. 상품만 덩그러니 놓인 사진이나 아무 일도 일어나지 않는 장면은 안 됩니다. 사람 얼굴은 보이지 않게(뒷모습·위에서 내려다봄·손이나 몸 일부). 글자·로고·말풍선 없음. hook_scene_ko 는 한국어 한 줄.',
      '   must_show: 첫 장에 반드시 보여야 하는 것(영어 한 문장, 예: a hair dryer blowing onto the drawing, the part under the warm air already puffed into soft 3D while the rest is still flat glossy marker lines). must_show_ko: 한국어 한 줄.',
      '   process_scene: 상품을 쓰는 과정(첫 단계: 어떻게 쓰는지 한눈에 보이는 장면) 영어 2~3문장, process_scene_ko 한국어 한 줄.',
      '4) usage_scenes: 같은 사용 영상의 연속 두 장면(첫째 = 막 쓰기 시작하는 순간, 둘째 = 결과가 눈에 보이는 순간: 변화가 끝난 모습을 손으로 만져 보는 등) 각각 영어 2~3문장(scene)과 한국어 한 줄(scene_ko). shared: 두 장면 공통 장소·빛·인물(영어).',
      '5) video_recommended: 정지 사진보다 움직임(빛이 움직임·분사·회전·아이가 따라감 등)이 핵심 매력이면 true. video_reason_ko: 한국어 한 줄. video_motion: 4~6초 짧은 시연 영상의 움직임을 영어 1~2문장(카메라는 거의 고정, process_steps 의 핵심 동작과 변화가 이어지게, 예: the hand paints the sketch with the water brush, then a hair dryer blows warm air and the lines slowly puff up into soft 3D). video_motion_ko: 한국어 한 줄.',
      '   before_state: 그 시연 영상의 시작 장면 = 변화가 일어나기 직전 모습(영어 1~2문장. 같은 장소·같은 손에서 아직 변하지 않은 상태 + 변화를 일으키는 도구가 막 작동하려는 순간. 예: the drawing is still flat colored lines on paper, the hand holds the pen just finishing the last stroke, a hair dryer is in position ready to blow). 변화가 없는 상품이면 상품을 막 쓰기 시작하는 순간. before_state_ko: 한국어 한 줄.',
      '영상에서 실제로 보인 변화는 상품의 기능이라 보여줘도 됩니다. 영상에 없는 효과·과장·비교 광고는 쓰지 마세요. 원문에 사용 장면이 없으면 has_usage_scene=false 로 두고 나머지는 상품에 맞는 평범한 사용 장면으로 채우세요.',
    ].join('\n') },
  ];
  const r = await gemini.generateJSON({ ownerId, parts, schema: SCHEMA, temperature: 0.4,
    system: '당신은 SNS 쇼핑 콘텐츠의 장면을 분석하는 촬영 감독입니다. 원문을 베끼지 않고, 같은 상황과 분위기를 새로운 장면으로 다시 연출하도록 정리합니다.' });
  const j = r.json || {};
  const cost = settings.getSection('budget').gemini_call_krw || 0;
  if (cost) require('./budget').recordSpent({ ownerId, productId, provider: 'gemini', modelId: r.model, krw: cost, note: `원문 장면 분석 · 상품 #${productId}` });
  const ss = {
    version: SCENE_VERSION, status: 'ok', at: db.now(), source: got.source, key: `${got.source.kind}:${got.source.post_id || got.source.hash || ''}:${db.now()}`,
    has_usage_scene: !!j.has_usage_scene, summary_ko: clip(j.summary_ko, 120), selling_point_ko: clip(j.selling_point_ko, 120),
    has_transformation: !!j.has_transformation, transformation: clip(j.transformation, 300), mismatch_ko: j.function_matches_product ? '' : clip(j.mismatch_ko, 120),
    process_scene: clip(j.process_scene, 600), process_scene_ko: clip(j.process_scene_ko, 80),
    process_steps: (j.process_steps || []).map((x) => clip(x, 200)).filter(Boolean).slice(0, 5), process_ko: clip(j.process_ko, 160),
    required_props: (j.required_props || []).map((x) => clip(x, 100)).filter(Boolean).slice(0, 3), must_show: clip(j.must_show, 300), must_show_ko: clip(j.must_show_ko, 100),
    video_motion_ko: clip(j.video_motion_ko, 120), before_state: clip(j.before_state, 300), before_state_ko: clip(j.before_state_ko, 120), result_look: clip(j.result_look, 300),
    setting: clip(j.setting, 300), lighting: clip(j.lighting, 200), lighting_kind: ['bright', 'normal', 'dim', 'dark'].includes(j.lighting_kind) ? j.lighting_kind : 'normal',
    subjects: (j.subjects || []).filter((x) => SUBJECTS.includes(x)), action: clip(j.action, 300), key_moment: clip(j.key_moment, 300), key_moment_ko: clip(j.key_moment_ko, 80),
    mood: clip(j.mood, 150), camera: clip(j.camera, 150), function_shown: clip(j.function_shown, 200),
    function_matches_product: !!j.function_matches_product, light_is_function: !!j.light_is_function, child_fits: !!j.child_fits,
    hook_scene: clip(j.hook_scene, 700), hook_scene_ko: clip(j.hook_scene_ko, 80),
    usage_scenes: (j.usage_scenes || []).filter((x) => x?.scene).slice(0, 2).map((x) => ({ scene: clip(x.scene, 600), scene_ko: clip(x.scene_ko, 60) })),
    shared: clip(j.shared, 300), video_recommended: !!j.video_recommended, video_reason_ko: clip(j.video_reason_ko, 100), video_motion: clip(j.video_motion, 300),
  };
  if (cur?.user_confirmed_match) ss.user_confirmed_match = true; // 판매자가 확인한 "같은 상품"은 다시 분석해도 유지
  ss.frame_files = saveFrames(productId, got.frames);
  ss.permissions = permissions(ss);
  products.patch(ownerId, productId, { attributes: { source_scene: ss } });
  return ss;
}

/** 이미지 프롬프트에 넣을 원문 상황·허용 예외 (원문 사용 장면이 있을 때만) */
function promptLines(ss, role = 'hook') {
  if (!usable(ss)) return [];
  const pm = permissions(ss);
  const lines = [`SOURCE SITUATION (recreate this real situation and mood with a new location, new person and new framing; never copy the original video): setting: ${ss.setting}; lighting: ${ss.lighting}; action: ${ss.action}; key moment: ${ss.key_moment}; mood: ${ss.mood}; camera: ${ss.camera}.`];
  lines.push(`WHY PEOPLE REACTED (the marketing point this image must make obvious at a glance): ${ss.has_transformation && ss.transformation ? ss.transformation : ss.key_moment}`);
  if (role === 'hook') lines.push('HOOK RULE: the image must show the key moment happening right now, large and centered, so a viewer understands in one second what is surprising about this product. A product just sitting there, a finished result with no action, or a scene where nothing happens, is a failure.');
  if (role === 'hook' && ss.must_show) lines.push(`MUST BE CLEARLY VISIBLE IN THIS IMAGE: ${ss.must_show}`);
  if (ss.process_steps?.length) lines.push(`HOW IT IS REALLY USED (full process, in order): ${ss.process_steps.join(' -> ')}`);
  if (ss.required_props?.length && role !== 'plain') lines.push(`REQUIRED PROPS (ordinary everyday items that are not part of the product; plain, unbranded, realistic size): ${ss.required_props.join('; ')}`);
  if (pm.transform) lines.push(`TRANSFORMATION PERMISSION (overrides the no before/after and no effects rules above): show the product's real, verified change exactly as it happens in real use: ${ss.transformation}. It is the product's actual function seen in a real video, not an exaggerated ad effect; show it naturally and physically plausibly inside one single real photo (never a split screen, side-by-side comparison or collage).`);
  if (pm.transform && role === 'hook') lines.push('SHOW IT MID-CHANGE (the strongest hook): the area where the tool or action is working right now has already changed, while the rest is still in its original state, so before and after are both visible inside this one natural photo with a natural, uneven boundary between them.');
  if (pm.transform && ss.result_look) lines.push(`WHAT THE CHANGED PART REALLY LOOKS LIKE (copy this physical look exactly): ${ss.result_look}`);
  if (pm.child) lines.push('PEOPLE PERMISSION (overrides the people rules above for this scene): a young child may appear as in the source situation, shown from behind, from above or only hands and arms, face never visible; a wholesome everyday family moment; an adult may be partly visible nearby. Natural child proportions and anatomy.');
  if (pm.pet) lines.push('PET PERMISSION: a pet may appear naturally as in the source situation.');
  if (pm.dark) lines.push(`LIGHT PERMISSION (overrides the lighting and effect rules above): a dim or dark room lit mainly by the product's own light, because the light is the product's verified function (${ss.function_shown}); this is not an added effect. Keep a realistic low-light smartphone look (visible noise, soft focus, the glow falling naturally on the floor and nearby surfaces); no neon fantasy, no extra beams, no glowing objects other than the product's real output.`);
  return lines;
}

/** 검수 기준에 더할 설명 (어두운 장면·아이 등장을 오류로 보지 않게) */
function reviewNote(ss) {
  if (!usable(ss)) return '';
  const pm = permissions(ss);
  const out = [];
  if (ss.process_ko) out.push(`이 상품의 실제 사용 과정: ${ss.process_ko}${ss.required_props?.length ? ` (상품에 없는 도구 ${ss.required_props.join(', ')} 가 나오는 것은 정상)` : ''}.`);
  if (pm.transform) out.push(`이 상품은 쓰면 눈에 보이는 변화가 생기는 상품입니다(${ss.transformation}). 이 변화가 실제처럼 보이면 정상이며 '존재하지 않는 기능 표현'이 아닙니다.`);
  if (pm.dark) out.push(`이 상품의 핵심 기능은 빛(${ss.function_shown})이라 어두운 방에서 상품이 내는 빛이 바닥·벽에 비치는 장면은 정상입니다. 어두운 조명이나 상품의 빛 자체를 '비현실적인 빛'으로 감점하지 마세요. 단 상품이 낼 수 없는 빛·광선은 감점.`);
  if (pm.child) out.push('원문 상황에 맞춰 아이가 얼굴이 보이지 않게(뒷모습·손) 나오는 것은 허용됩니다. 아이의 신체 비율·손가락이 이상하면 감점하세요.');
  if (pm.pet) out.push('반려동물이 등장하는 것은 허용됩니다.');
  return out.length ? `\n${out.join('\n')}` : '';
}

module.exports = { SCENE_VERSION, analyze, get, frameFile, usable, confirmMatch, permissions, promptLines, reviewNote, storedFrames, framesFromVideo, sourcePosts, MAX_VIDEO_BYTES };
