'use strict';
/**
 * 서버 멈춤 감지: 동기 작업(디스크 기록·큰 계산)이 이벤트 루프를 오래 붙잡으면 그동안 사이트가 응답하지 못한다.
 * 0.5초마다 확인해 1.5초 넘게 밀리면, 그때 진행 중이던 작업 이름과 함께 서버 로그([lag])에 남긴다.
 */
const state = { label: '', at: 0 };
function mark(label) { state.label = label; state.at = Date.now(); }
let timer = null;
function start() {
  if (timer) return;
  let last = Date.now();
  timer = setInterval(() => {
    const now = Date.now();
    const lag = now - last - 500;
    if (lag > 1500) console.log(`[lag] ${(lag / 1000).toFixed(1)}s 멈춤 · 진행 중: ${state.label || '-'} (${Math.round((now - state.at) / 1000)}초 전 시작)`);
    last = now;
  }, 500);
  timer.unref();
}
module.exports = { mark, start };
