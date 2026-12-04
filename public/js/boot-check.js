// 화면 시작 안전장치 (일반 스크립트, 모듈보다 먼저 실행)
// - 화면 코드가 오류로 멈추거나 서버 응답이 늦으면 빈(다크 모드에서는 검은) 화면 대신 이유와 새로고침 버튼을 보여준다.
// - 오류 내용은 서버 로그([client-error])로 보내 원인을 찾을 수 있게 한다.
(function () {
  var sent = 0;
  var errors = [];
  function report(kind, msg, src) {
    errors.push(msg);
    if (sent >= 5) return;
    sent++;
    try {
      fetch('/api/client-error', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-requested-with': 'thread-autopilot' },
        body: JSON.stringify({ kind: kind, message: String(msg || '').slice(0, 500), source: String(src || '').slice(0, 300), hash: location.hash.slice(0, 80), booted: !!window.__taBooted }),
      }).catch(function () {});
    } catch (e) { /* 보고 실패는 무시 */ }
  }
  window.__taReport = report;
  window.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t !== window && t.tagName) {
      // 화면 코드·스타일 파일만 (상품 사진이 깨진 것은 보고하지 않음)
      if (t.tagName === 'SCRIPT' || t.tagName === 'LINK') report('resource', '파일을 불러오지 못함', t.src || t.href);
    } else report('error', e.message, (e.filename || '') + ':' + (e.lineno || '') + ':' + (e.colno || ''));
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    report('rejection', (r && (r.message || r.code)) || String(r), r && r.stack ? String(r.stack).split('\n').slice(0, 3).join(' | ') : '');
  });
  window.__taBootFail = function (reason) {
    var app = document.getElementById('app');
    if (!app) return;
    app.innerHTML = '<div style="max-width:420px;margin:18vh auto 0;padding:24px 20px;text-align:center;font:15px/1.6 system-ui,-apple-system,sans-serif">'
      + '<div style="font-weight:700;font-size:17px;margin-bottom:8px">화면을 불러오지 못했어요</div>'
      + '<div style="opacity:.75;margin-bottom:16px">' + (reason || '인터넷 연결이 느리거나 서버가 잠시 응답하지 않아요.') + '</div>'
      + '<button type="button" onclick="location.reload()" style="padding:10px 18px;border-radius:10px;border:0;background:#3b5bfd;color:#fff;font:inherit;font-weight:600">새로고침</button></div>';
  };
  // 15초 안에 화면이 시작되지 않으면 안내
  setTimeout(function () {
    if (window.__taBooted) return;
    report('boot_timeout', '15초 안에 화면이 시작되지 않음', errors.slice(0, 3).join(' / '));
    window.__taBootFail(errors.length ? '화면 코드 오류: ' + String(errors[0]).replace(/</g, '&lt;').slice(0, 160) : '');
  }, 15000);
})();
