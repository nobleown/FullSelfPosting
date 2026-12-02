'use strict';
const crypto = require('node:crypto');

/**
 * 오래 걸리는 요청(쿠팡 검색·작동 방식 분석·다시 만들기·글 작성·정보 수집·수집)을 백그라운드 작업으로 돌린다.
 * 화면은 바로 응답을 받고 작업 상태를 짧게 확인(폴링)해 결과를 받는다 → 화면이 멈추거나 휴대폰 앱 전환으로 끊기지 않는다.
 * 같은 회원·같은 대상의 같은 작업이 진행 중이면 새로 시작하지 않고 그 작업을 돌려준다. 결과는 30분 보관(서버 메모리).
 */
const tasks = new Map();
const KEEP_MS = 30 * 60000;

function view(t) {
  return t && { id: t.id, kind: t.kind, status: t.status, result: t.status === 'done' ? t.result : undefined, error: t.status === 'error' ? t.error : undefined, started_at: t.started_at, finished_at: t.finished_at };
}

function start(ownerId, kind, key, fn) {
  for (const t of tasks.values()) {
    if (t.owner === ownerId && t.kind === kind && t.key === key && t.status === 'running') return t;
  }
  const t = { id: crypto.randomUUID(), owner: ownerId, kind, key, status: 'running', started_at: new Date().toISOString(), finished_at: null, result: null, error: null };
  tasks.set(t.id, t);
  Promise.resolve().then(fn).then((r) => { t.status = 'done'; t.result = r; }, (e) => {
    t.status = 'error';
    t.error = typeof e?.toJSON === 'function' ? e.toJSON() : { code: e?.code || 'INTERNAL', message: e?.message || '작업이 실패했어요.' };
    t.http = e?.status || 500;
  }).finally(() => { t.finished_at = new Date().toISOString(); setTimeout(() => tasks.delete(t.id), KEEP_MS).unref?.(); });
  return t;
}

function get(ownerId, id) {
  const t = tasks.get(id);
  return t && t.owner === ownerId ? t : null;
}

module.exports = { start, get, view, _tasks: tasks };
