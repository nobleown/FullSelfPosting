// 앱 설치 안내 + 서비스 워커 등록 (일반 스크립트)
// - 안드로이드 크롬: "앱 설치" 배너 → 홈 화면 아이콘으로 열면 주소창 없는 전체 화면 앱
// - 이미 앱으로 열었거나(standalone) 한 번 닫으면 다시 보이지 않는다.
(function () {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    window.addEventListener('load', function () { navigator.serviceWorker.register('/sw.js').catch(function () {}); });
  }
  var standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (standalone) return;
  var KEY = 'ta_install_dismissed';
  function dismissed() { try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; } }
  function remember() { try { localStorage.setItem(KEY, '1'); } catch (e) { /* 저장 못 해도 괜찮음 */ } }
  var deferred = null;
  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault();
    deferred = e;
    if (dismissed()) return;
    var bar = document.createElement('div');
    bar.id = 'installBar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', '앱 설치 안내');
    bar.style.cssText = 'position:fixed;left:12px;right:12px;top:calc(10px + env(safe-area-inset-top));z-index:70;display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;background:var(--surface,#fff);color:var(--text,#111);border:1px solid var(--border,#dde);box-shadow:0 6px 24px rgba(0,0,0,.18);font:14px/1.4 system-ui,sans-serif';
    bar.innerHTML = '<img src="/icons/icon-192.png" alt="" width="36" height="36" style="border-radius:9px"><div style="flex:1;min-width:0"><b>앱으로 설치</b><div style="opacity:.7;font-size:12.5px">홈 화면에서 바로 열려요</div></div>'
      + '<button type="button" id="installYes" style="border:0;border-radius:9px;padding:9px 14px;background:var(--brand,#3b5bfd);color:var(--brand-ink,#fff);font:inherit;font-weight:600">설치</button>'
      + '<button type="button" id="installNo" aria-label="닫기" style="border:0;background:transparent;color:inherit;opacity:.6;font-size:20px;line-height:1;padding:6px">×</button>';
    document.body.appendChild(bar);
    bar.querySelector('#installNo').onclick = function () { remember(); bar.remove(); };
    bar.querySelector('#installYes').onclick = function () {
      bar.remove();
      if (!deferred) return;
      deferred.prompt();
      deferred.userChoice.then(function (c) { if (c && c.outcome !== 'accepted') remember(); deferred = null; });
    };
  });
  window.addEventListener('appinstalled', function () { var b = document.getElementById('installBar'); if (b) b.remove(); remember(); });
})();
