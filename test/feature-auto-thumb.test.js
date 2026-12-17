'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setupEnv, makeVideo, makeImage, mockFetch, json } = require('./helpers');

/**
 * 2026-12-16 사용자 요청 기능:
 * 1) 글 작성 화면 체크박스 2개(직접 써 봤어요 · 주변 인물 이야기로 쓰기) 제거 → AI 각도 자동 선택(auto)
 * 2) 영상 첫 썸네일(커버) 시점 지정(thumb_sec) → 인스타 thumb_offset · 스레드/페북 앞프레임 사본
 */
const dir = setupEnv('feature-auto-thumb');
const db = require('../server/db');
db.open();
const creds = require('../server/credentials');
const settings = require('../server/settings');
const products = require('../server/services/products');
const writer = require('../server/services/writer');
const assets = require('../server/services/assets');
const ffmpeg = require('../server/services/ffmpeg');
const thumblead = require('../server/services/thumblead');

const OWNER = 1;
const LINK = 'https://link.coupang.com/a/FEATURE1';
const DISC = settings.getSection('publishing').disclosure_text;
db.run("INSERT INTO users (id, email, name, password_hash, role) VALUES (1, 'owner@x.co', '테스터', 'x', 'admin')");
settings.saveSection('budget', { gemini_cost_verified: true });

function newProduct(title = '현관 벽 선반') {
  const pid = Number(db.run("INSERT INTO products (owner_id, title, stage, affiliate, attributes) VALUES (?, ?, 'write', ?, ?)", OWNER, title, JSON.stringify({ shorten_url: LINK }),
    JSON.stringify({ product_info: { summary: '현관 벽에 붙이는 선반', features: ['벽에 붙임', '수납'], target_users: ['신발 정리가 고민인 사람'] } })).lastInsertRowid);
  return pid;
}

test('글 작성: 체크박스 제거 · AI 각도 자동 선택(auto) 지시문 · 공정위 기준 유지', async () => {
  // 화면(create.js): #used / #story 체크박스와 참조가 없어졌고, write/validate 는 actually_used=false · story:'auto'
  const ui = fs.readFileSync(path.join(__dirname, '../public/js/pages/create.js'), 'utf8');
  assert.ok(!/id="used"/.test(ui) && !/id="story"/.test(ui), '체크박스 2개 제거');
  assert.ok(!/used\.checked/.test(ui) && !/querySelector\('#story'\)/.test(ui), '체크박스 참조 정리');
  assert.ok(ui.includes("actually_used: false") && ui.includes("story: 'auto'"), '기본 actually_used=false · story 자동 모드');
  assert.ok(ui.includes('이 상품을 직접 써 봤거나') === false && ui.includes('주변 인물 이야기로 쓰기') === false, '예전 체크박스 문구 제거');

  const pid = newProduct('자동 각도 상품');
  creds.save(OWNER, 'anthropic', { api_key: 'sk-ant-test-key-0123456789' });
  const cands = [
    '이 선반 보고 현관이 넓어질 줄 몰랐네\n벽에 붙이는 거라 바닥이 비어 보여\n신발 많은 집이면 궁금할 듯',
    '신발 찾느라 늦은 적 있어?\n벽에 붙이는 선반이 있더라\n이건 바닥이 다 보이겠네',
    '현관이 늘 복잡한 집\n벽에 붙이는 선반 발견\n바닥이 비면 기분도 좋아질 듯',
  ];
  const cm = ['현관 좁은 집이면 여기', '신발 찾을 때 딱일 듯', '부착+수납 둘 다 챙긴 선반'];
  const reply = (obj) => json(200, { id: 'm', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 2000, output_tokens: 500 } });
  const prompts = [];
  const mk = mockFetch([
    [/api\.anthropic\.com\/v1\/messages/, (u, o) => {
      const text = JSON.parse(o.body).messages[0].content;
      if (text.startsWith('Threads 쇼핑 게시물 본문')) { prompts.push(text); return reply({ candidates: cands.map((t, i) => ({ scene: `장면${i}`, angle: writer.AUTO_ANGLES[i].id, text: t, comment: cm[i] })), topic: '현관' }); }
      if (text.includes('[다듬을 후보]')) return reply({ items: cands.map((t, i) => ({ n: i + 1, text: t })) });
      if (text.includes('[본문 후보]')) {
        const block = text.split('[본문 후보]')[1].split('[첫 댓글 첫 줄 후보]');
        return reply({
          posts: [...block[0].matchAll(/^(\d+)\) (.*)$/gm)].map((m) => ({ n: Number(m[1]), hook: 17, natural: 32, relevance: 14, click: 13, fresh: 9, trend: 4, fail: '', note: '' })),
          comments: [...(block[1] || '').matchAll(/^(\d+)\) /gm)].map((m) => ({ n: Number(m[1]), score: 85, fail: '' })),
        });
      }
      return json(400, { type: 'error', error: { type: 'invalid_request_error', message: 'unexpected' } });
    }],
    [/generativelanguage\.googleapis\.com/, () => json(400, { error: { message: 'unexpected' } })],
  ]);
  let d;
  try { d = await writer.generate(OWNER, pid, { persona: { tone: '친근한 반말' }, story: 'auto', actually_used: false }); } finally { mk.restore(); creds.remove(OWNER, 'anthropic'); }

  const p1 = prompts[0];
  assert.ok(p1.includes('[각도 자동 선택 — AI가 상품·트렌드에 맞춰 스스로 판단]'), '각도 자동 선택 블록');
  for (const label of ['인물 썰', '생활 공감', '반전·어그로', '발견·고민해결']) assert.ok(p1.includes(`- ${label}:`), `각도 ${label}`);
  assert.ok(p1.includes('3개가 같은 각도로 겹치지 않게') && p1.includes('섞어도 돼요'), '스스로 고르고 섞기');
  assert.ok(p1.includes('공정위') && p1.includes('써 봤다고는 쓰지 않아요') && p1.includes('지어내지 말고'), '안 써 본 경험 금지 유지');
  assert.ok(p1.includes('후보 1번은 반드시') && p1.includes('친구 집 갔더니') && p1.includes('전문가 지인 집에 갔더니'), '후보 3개 중 1개는 지인·전문가 접점형 필수');
  assert.ok(p1.includes('나이·성별·주거형태·직업·가족구성을 드러내지 않는 보편적'), '보편적 인물·상황');
  assert.ok(p1.includes('[인물 이야기 — 작성자는 아직 안 써 봤어요') && p1.includes('제품보다 주변 사람 먼저'), '기존 공정위 인물 지침 포함');
  assert.ok(p1.length < 8400, `지시문 길이 ${p1.length}`); // 확인된 것만·직접 본 것처럼·어그로 강도 + 리듬·댓글 후킹 + 지인 집·집들이 방문 경험담 공식(2026-12-17)까지 포함
  assert.equal(d.story_mode, 'auto');
  assert.equal(d.story, true);
  assert.equal(d.actually_used, false);
  assert.equal(d.candidates.length, 3);
  assert.equal(d.validation.ok, true, JSON.stringify(d.validation));

  // 사용자가 강조 포인트에 직접 써 본 내용을 적으면 그 줄은 허용, 다른 줄의 써 본 척은 그대로 걸러냄
  const post = '제가 써보니 정말 편해요';
  const cmt = `[광고] ${DISC}`;
  assert.ok(writer.validateDraft({ post_text: post, comment_text: cmt, actually_used: false }).issues.some((i) => i.code === 'FAKE_REVIEW_RISK'), '적지 않으면 걸림');
  assert.ok(writer.validateDraft({ post_text: post, comment_text: cmt, actually_used: false, key_points: '제가 써보니 정말 편함' }).ok, '사용자가 직접 적은 경험은 허용');
  assert.ok(!writer.validateDraft({ post_text: '제가 써보니 정말 편해요\n다른 줄에 샀는데 좋아요', comment_text: cmt, actually_used: false, key_points: '제가 써보니' }).ok, '사용자가 적지 않은 줄은 그대로 걸림');
  const ctx = { shape: { lines: 3, max: 100, minLines: 2, maxLines: 4 }, tone: '친근한 반말', actuallyUsed: false, copyRefs: [], recentFirst: [], ownBodies: [], story: true, closing: false, keyTerms: writer.keyTerms('제가 써보니'), keyPoints: '제가 써보니 정말 편함' };
  assert.ok(!writer.screenCandidate('제가 써보니 정말 편함\n현관이 넓어 보임\n이거 좋은 듯', ctx, { fit: false }).fatal.some((i) => i.code === 'FAKE_REVIEW_RISK'), 'screenCandidate 도 직접 적은 말 허용');
});

test('영상 첫 썸네일 시점(thumb_sec): 저장·프레임 추출·앞프레임 사본(스레드·페북용)', async () => {
  const pid = newProduct('썸네일 상품');
  const img = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeImage(dir, 't.png', 'blue', '600x800'), kind: 'original_image', sourceType: 'upload', rights: 'owned' });
  const v = await assets.saveBuffer({ ownerId: OWNER, productId: pid, buffer: makeVideo(dir, 'thumb.mp4', { size: '360x640', seconds: 3 }), kind: 'original_video', sourceType: 'upload', rights: 'owned' });

  // 이미지에는 지정 불가, 음수 불가
  await assert.rejects(() => assets.setThumbSec(OWNER, img.id, 1), (e) => e.code === 'VALIDATION');
  await assert.rejects(() => assets.setThumbSec(OWNER, v.id, -1), (e) => e.code === 'VALIDATION');

  const origThumb = fs.readFileSync(assets.absPath(v.thumb_key));
  const a = await assets.setThumbSec(OWNER, v.id, 2);
  assert.equal(a.thumb_sec, 2);
  assert.match(a.thumb_url, /\?s=2$/, '미리보기 주소가 바뀌어 캐시 갱신');
  assert.ok(a.thumb_key && fs.existsSync(assets.absPath(a.thumb_key)), '지정 시점 프레임 추출');
  assert.notDeepEqual(fs.readFileSync(assets.absPath(a.thumb_key)), origThumb, '지정 시점 프레임으로 썸네일이 바뀜');
  // 범위를 넘으면 영상 끝 근처로 제한
  const over = await assets.setThumbSec(OWNER, v.id, 99);
  assert.ok(over.thumb_sec <= 2.95 && over.thumb_sec >= 2.8, `clamp ${over.thumb_sec}`);
  // 기본(null)으로 되돌리기
  const back = await assets.setThumbSec(OWNER, v.id, null);
  assert.equal(back.thumb_sec, null);
  assert.doesNotMatch(back.thumb_url, /\?s=/);
  const reset = await assets.setThumbSec(OWNER, v.id, 2);
  assert.equal(reset.thumb_sec, 2);
  assert.notDeepEqual(fs.readFileSync(assets.absPath(reset.thumb_key)), origThumb, '다시 지정해도 지정 시점 그림');

  // FFmpeg 앞프레임: 지정 시점(2초) 장면이 맨 앞에 약 0.12초 붙고 길이가 그만큼 길어짐
  const out = path.join(dir, 'lead.mp4');
  const made = await ffmpeg.prependFrame(assets.absPath(v.storage_key), out, { atSec: 2, hold: 0.12 });
  assert.equal(made.at, 2);
  const info = await ffmpeg.probe(out);
  assert.ok(info.duration > 3.08 && info.duration < 3.3, `앞프레임 길이 ${info.duration}`);
  const grab = async (f, t) => ffmpeg.ff(['-ss', String(t), '-i', f, '-frames:v', '1', '-vf', 'scale=32:32,format=gray', '-f', 'rawvideo', 'pipe:1'], { binary: true });
  const diff = (x, y) => x.reduce((s, val, i) => s + Math.abs(val - y[i]), 0) / x.length;
  const leadFirst = await grab(out, 0.05);
  const at2 = await grab(assets.absPath(v.storage_key), 2);
  const at0 = await grab(assets.absPath(v.storage_key), 0.1);
  assert.ok(diff(leadFirst, at2) < 3, `맨 앞은 지정 시점 장면 (${diff(leadFirst, at2)})`);
  assert.ok(diff(leadFirst, at0) > 5, '원래 첫 장면과 다름');

  // thumblead: 캐시 재사용 · 옵션 끄면 사용 안 함 · thumb_sec 없으면 null
  const job = { owner_id: OWNER, product_id: pid };
  const src = db.one('SELECT * FROM media_assets WHERE id = ?', v.id);
  const leadId = await thumblead.ensure(job, v.id, src);
  assert.ok(leadId && leadId !== v.id);
  const lead = db.one('SELECT * FROM media_assets WHERE id = ?', leadId);
  assert.match(lead.rights_note, /공통 영상 썸네일 앞프레임/);
  assert.equal(lead.include_in_post, 0, '게시 목록에는 안 넣음');
  assert.ok(lead.duration > 3.08, `사본 길이 ${lead.duration}`);
  assert.equal(await thumblead.ensure(job, v.id, src), leadId, '같은 조건이면 만든 사본 재사용');
  assert.equal(await thumblead.ensure(job, v.id, { ...src, thumb_sec: null }), null, '시점 없으면 그대로');
  db.run('UPDATE products SET options = ? WHERE id = ?', JSON.stringify({ thumb_lead: false }), pid);
  assert.equal(await thumblead.ensure(job, v.id, src), null, '옵션 끄면 앞프레임 사본 안 씀');
});
