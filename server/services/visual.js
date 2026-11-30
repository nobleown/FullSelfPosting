'use strict';
const db = require('../db');
const settings = require('../settings');

/**
 * 상품 실물 확인 (공통): 사진에 판매 상품의 "실제 모습"이 보이는지 Gemini 로 판정한다.
 *  visible   : 상품 실물(형태·색·구조)이 적어도 한 장에서 분명히 보임
 *  packaging : 바깥 상자·포장만 보여 상품 모습을 알 수 없음
 *  unclear   : 사진만으로 무슨 상품인지 알 수 없음(글자 카드·풍경·밈·너무 작음)
 *  no_image / unavailable : 사진 없음 / 사진을 불러오지 못함 (Gemini 호출 없이 결정)
 * 인기 스레드 추천(collector)과 쿠팡 상품 선택(matching)에서 같은 기준으로 쓴다.
 */
const VIEWS = ['visible', 'packaging', 'unclear'];
const RULES = [
  '- visible: 상품 실물의 형태·색·구조가 적어도 한 장에서 분명히 보임 (포장에서 꺼낸 상태, 사용 중인 모습, 상품 상세 이미지 포함).',
  '  화장품 병·튜브, 과자 봉지, 세제 용기처럼 용기·봉지 자체가 상품의 겉모습인 경우도 visible.',
  '- packaging: 상품을 감싼 바깥 상자·택배 포장·박스 그림만 보이고 상품 실물의 모양은 알 수 없음.',
  '- unclear: 사진만으로 어떤 상품인지 알 수 없음 (글자만 있는 카드, 풍경·인물·밈, 상품이 너무 작거나 흐림).',
];
const KIND = {
  thread: { intro: '각 게시물의 사진을 보고, 이 글이 판매·추천하는 상품의 "실제 모습"이 사진에 보이는지 판별하세요.', ref: '본문', label: '게시물', note: '인기 글 상품 실물 확인' },
  coupang: { intro: '각 쿠팡 상품의 대표 사진을 보고, 판매 상품의 "실제 모습"이 사진에 보이는지 판별하세요.', ref: '상품명', label: '상품', note: '쿠팡 상품 사진 실물 확인' },
};

/** 이미지를 받아 긴 변 512px JPEG 로 줄인다 (실패 시 원본이 작으면 그대로) */
async function fetchSmall(ownerId, url) {
  const { request } = require('../providers/http');
  const r = await request('download', url, { raw: true, ownerId, timeoutMs: 20000, endpointLabel: 'product image' });
  return shrink(r.body);
}

/** 이미지 버퍼를 긴 변 max px JPEG 로 */
async function shrink(buf, max = 512) {
  if (!buf?.length || buf.length > 12 * 1024 * 1024) return null;
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tag = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const inp = path.join(os.tmpdir(), `tv-${tag}.in`);
  const out = path.join(os.tmpdir(), `tv-${tag}.jpg`);
  try {
    fs.writeFileSync(inp, buf);
    await require('./ffmpeg').ff(['-i', inp, '-vf', `scale='min(${max},iw)':'min(${max},ih)':force_original_aspect_ratio=decrease`, '-frames:v', '1', '-q:v', '5', out], { timeoutMs: 30000 });
    return { buf: fs.readFileSync(out), mime: 'image/jpeg' };
  } catch {
    const t = require('./assets').sniff(buf);
    return buf.length <= 1.5 * 1024 * 1024 && t?.type === 'image' ? { buf, mime: t.mime || 'image/jpeg' } : null;
  } finally {
    for (const f of [inp, out]) { try { fs.unlinkSync(f); } catch { /* 없음 */ } }
  }
}

/**
 * items: [{ id, text, urls: [이미지 주소 최대 3개] }] → Map(id → view)
 * 사진 18장 이내로 묶어 1회 호출. 응답에서 빠진 항목은 unclear. 호출 실패는 예외(호출한 쪽에서 미확인으로 둔다).
 */
async function judge(ownerId, items, { kind = 'thread', onBatch } = {}) {
  const k = KIND[kind];
  const gemini = require('../providers/gemini');
  const out = new Map();
  const ready = [];
  for (const it of items) {
    const urls = (it.urls || []).filter((u) => typeof u === 'string' && /^https?:\/\//.test(u)).slice(0, 3);
    if (!urls.length) { out.set(it.id, 'no_image'); continue; }
    const imgs = (await Promise.all(urls.map((u) => fetchSmall(ownerId, u).catch(() => null)))).filter(Boolean);
    if (!imgs.length) { out.set(it.id, 'unavailable'); continue; }
    ready.push({ ...it, imgs });
  }
  const batches = [];
  let cur = [];
  let n = 0;
  for (const it of ready) {
    if (cur.length && (n + it.imgs.length > 18 || cur.length >= 10)) { batches.push(cur); cur = []; n = 0; }
    cur.push(it); n += it.imgs.length;
  }
  if (cur.length) batches.push(cur);
  for (const batch of batches) {
    const parts = [{ text: [k.intro, ...RULES, `${k.ref}은 어떤 상품인지 파악하는 데만 참고하고, 판정은 반드시 사진으로 하세요.`].join('\n') }];
    for (const it of batch) {
      parts.push({ text: `\n[${k.label} ${it.id}] ${k.ref}: ${String(it.text || '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').slice(0, 160)}\n사진 ${it.imgs.length}장:` });
      for (const im of it.imgs) parts.push(gemini.imagePart(im.buf, im.mime));
    }
    const r = await gemini.generateJSON({
      ownerId, temperature: 0,
      system: '당신은 쇼핑 상품 이미지 검수자입니다. 사진에 판매 상품의 실물 모습이 보이는지만 판정합니다.',
      parts,
      schema: { type: 'OBJECT', required: ['items'], properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', required: ['id', 'view'], properties: {
        id: { type: 'INTEGER' }, view: { type: 'STRING', enum: VIEWS } } } } } },
    });
    const ids = new Set(batch.map((x) => x.id));
    for (const it of r.json?.items || []) if (ids.has(Number(it.id)) && VIEWS.includes(it.view)) out.set(Number(it.id), it.view);
    for (const it of batch) if (!out.has(it.id)) out.set(it.id, 'unclear');
    const cost = settings.getSection('budget').gemini_call_krw || 0;
    if (cost > 0) {
      db.run(`INSERT INTO budget_ledger (owner_id, job_id, transaction_type, provider, model_id, billing_unit, quantity, actual_krw, reconciliation_status, note)
              VALUES (?, NULL, 'settle', 'gemini', ?, 'call', 1, ?, 'estimated', ?)`, ownerId, r.model, cost, `${k.note} ${batch.length}건`);
    }
    if (onBatch) onBatch(batch.map((x) => x.id), out);
  }
  return out;
}

module.exports = { judge, fetchSmall, shrink, VIEWS };
