'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

/**
 * 2026-12-17 사용자 요청:
 * 1) 쇼핑 스레드 3단계에서 상품만으로 AI 영상·이미지를 만드는 화면 제거 → 3단계는 바로 '미디어 불러오기'
 *    (샤오홍슈·도우인 링크 가져오기 / 저장해 둔 파일 직접 첨부). 예전에 만든 AI 소재 표시는 유지.
 * 2) 글 작성 단계 스레드 비용 상한(BUDGET_EXCEEDED) 안내가 미디어 제작용 기본 hint 대신 글 작성에 맞는 hint를 쓴다.
 */
const ui = fs.readFileSync(path.join(__dirname, '../public/js/pages/create.js'), 'utf8');
const writerSrc = fs.readFileSync(path.join(__dirname, '../server/services/writer.js'), 'utf8');
const errorsSrc = fs.readFileSync(path.join(__dirname, '../server/errors.js'), 'utf8');

test('3단계: AI 영상·이미지 제작 모드 선택이 없어지고 바로 미디어 불러오기가 열린다', () => {
  assert.ok(!ui.includes('aria-label="미디어 추가 방법"'), 'AI 제작/불러오기 선택 UI 제거');
  assert.ok(!ui.includes('data-mode="ai"'), 'AI 모드 선택 버튼 제거');
  assert.ok(!/media_mode/.test(ui), '미디어 방식(media_mode) 선택 UI 제거');
  assert.ok(ui.includes('stepLinkMedia(e, { importMode: true })'), '3단계는 미디어 불러오기 화면으로 바로 진입');
  assert.ok(ui.includes("importMode ? '미디어 불러오기'"), '불러오기 화면 제목 유지');
});

test('3단계: 예전에 만들어 둔 AI 이미지·영상은 그대로 보이고 게시 여부를 고를 수 있다', () => {
  assert.ok(ui.includes("a.kind === 'ai_image' || a.kind === 'final_video'"), '기존 AI 소재 목록 유지');
  assert.ok(ui.includes('AI로 만든 이미지·영상'), '기존 AI 소재 안내 카드 유지');
});

test('글 작성 한도 안내: BUDGET_EXCEEDED에 글 작성용 hint를 붙인다', () => {
  const line = writerSrc.split('\n').find((l) => l.includes('글을 쓸 수 없어요'));
  assert.ok(line, '글 작성 한도 오류 문구 존재');
  assert.ok(/hint:/.test(line), '글 작성쪽 BUDGET_EXCEEDED는 hint를 직접 지정');
  assert.ok(/후보/.test(line), '이미 만든 후보를 고르라는 안내');
  assert.ok(!/480p/.test(line), '미디어 제작용 기본 hint(480p)가 새지 않음');
  assert.ok(/운영자 관리 > AI 제작 설정/.test(errorsSrc), '기본 hint도 한도를 높이는 길을 안내');
});
