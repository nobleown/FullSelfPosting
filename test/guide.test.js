'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setupEnv } = require('./helpers');

/** 제작 가이드: 초기 시드, 운영자 수정 저장, 단일 문서 유지 */
setupEnv('guide');
const db = require('../server/db');
db.open();
const guide = require('../server/services/guide');

test('가이드 초기 내용이 시드된다', () => {
  const g = guide.get();
  assert.match(g.content, /FSP 제작 가이드/);
  assert.match(g.content, /예상 수수료 가중치/);
  assert.match(g.content, /자막 규칙 10개/);
  assert.match(g.content, /DM 자동화/);
  assert.ok(g.updated_at);
});

test('가이드 수정이 저장되고 다시 읽힌다', () => {
  const saved = guide.save('# 새 가이드\n규칙 변경', 1);
  assert.equal(saved.content, '# 새 가이드\n규칙 변경');
  assert.equal(saved.updated_by, 1);
  assert.equal(guide.get().content, '# 새 가이드\n규칙 변경');
  assert.equal(db.all('SELECT id FROM guide_docs').length, 1);
});
