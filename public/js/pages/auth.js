import { api, esc, errorBox, busy } from '../core.js';

const brand = '<div class="brand"><div class="brand-mark">TA</div><div>THREAD AUTOPILOT<small>Threads 쿠팡파트너스 콘텐츠 자동화</small></div></div>';
const PW_HINT = '12자 이상, 대문자·소문자·숫자·특수문자 모두 포함';

function frame(root, inner) {
  root.innerHTML = `<div class="auth"><div class="card">${brand}${inner}</div></div>`;
  return root;
}

function pwChecks(pw) {
  return [
    ['12자 이상', pw.length >= 12], ['대문자', /[A-Z]/.test(pw)], ['소문자', /[a-z]/.test(pw)], ['숫자', /\d/.test(pw)], ['특수문자', /[^A-Za-z0-9]/.test(pw)],
  ].map(([l, ok]) => `<span class="badge ${ok ? 'ok' : ''}">${ok ? '✓' : '·'} ${l}</span>`).join(' ');
}

function loginForm(root, { onLogin }, admin) {
  frame(root, `
    <h1 style="margin-bottom:4px">${admin ? '운영자 로그인' : '로그인'}</h1>
    <p class="muted" style="margin:0 0 18px">${admin ? '운영자 계정만 접속할 수 있습니다.' : '이메일과 비밀번호를 입력하세요.'}</p>
    <form class="stack" id="f">
      <div class="field"><label for="email">이메일</label><input class="input" id="email" type="email" autocomplete="username" required></div>
      <div class="field"><label for="pw">비밀번호</label><input class="input" id="pw" type="password" autocomplete="current-password" required></div>
      <div id="err"></div>
      <button class="btn primary block" type="submit">로그인</button>
    </form>
    <div class="row between" style="margin-top:16px;font-size:14px">
      <a href="#/find">아이디·비밀번호 찾기</a>
      ${admin ? '<a href="#/login">회원 로그인</a>' : '<a href="#/signup">회원가입</a>'}
    </div>
    ${admin ? '' : '<div style="margin-top:10px;font-size:13px;text-align:center"><a class="muted" href="#/admin-login">운영자 로그인</a></div>'}`);
  root.querySelector('#f').onsubmit = (e) => {
    e.preventDefault();
    const btn = e.submitter;
    busy(btn, async () => {
      try {
        const r = await api.post('/auth/login', { email: root.querySelector('#email').value, password: root.querySelector('#pw').value, admin });
        onLogin(r.user);
      } catch (err) { root.querySelector('#err').innerHTML = errorBox(err); }
    });
  };
}

export const login = (root, opts) => loginForm(root, opts, false);
export const adminLogin = (root, opts) => loginForm(root, opts, true);

export function signup(root, { onLogin }) {
  frame(root, `
    <h1 style="margin-bottom:18px">회원가입</h1>
    <form class="stack" id="f">
      <div class="field"><label for="name">이름</label><input class="input" id="name" autocomplete="name" required maxlength="40"></div>
      <div class="field"><label for="email">이메일</label><input class="input" id="email" type="email" autocomplete="email" required></div>
      <div class="field"><label for="pw">비밀번호</label><input class="input" id="pw" type="password" autocomplete="new-password" required>
        <div class="chips" id="pwc">${pwChecks('')}</div></div>
      <div class="field"><label for="pw2">비밀번호 확인</label><input class="input" id="pw2" type="password" autocomplete="new-password" required></div>
      <div id="err"></div>
      <button class="btn primary block" type="submit">가입하기</button>
    </form>
    <div style="margin-top:16px;font-size:14px;text-align:center">이미 계정이 있나요? <a href="#/login">로그인</a></div>`);
  const pw = root.querySelector('#pw');
  pw.oninput = () => { root.querySelector('#pwc').innerHTML = pwChecks(pw.value); };
  root.querySelector('#f').onsubmit = (e) => {
    e.preventDefault();
    const err = root.querySelector('#err');
    if (pw.value !== root.querySelector('#pw2').value) { err.innerHTML = errorBox({ message: '비밀번호 확인이 일치하지 않습니다.' }); return; }
    busy(e.submitter, async () => {
      try {
        const r = await api.post('/auth/signup', { name: root.querySelector('#name').value, email: root.querySelector('#email').value, password: pw.value });
        onLogin(r.user);
      } catch (x) { err.innerHTML = errorBox(x); }
    });
  };
}

export function find(root) {
  frame(root, `
    <h1 style="margin-bottom:14px">계정 찾기</h1>
    <div class="tabs"><button class="active" data-t="id">아이디(이메일) 찾기</button><button data-t="pw">비밀번호 재설정</button></div>
    <div id="pane"></div>
    <div style="margin-top:16px;font-size:14px;text-align:center"><a href="#/login">로그인으로 돌아가기</a></div>`);
  const pane = root.querySelector('#pane');
  const show = (t) => {
    root.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.t === t));
    if (t === 'id') {
      pane.innerHTML = `<form class="stack" id="f"><div class="field"><label>가입 시 입력한 이름</label><input class="input" id="name" required></div><div id="out"></div><button class="btn primary block">찾기</button></form>`;
      pane.querySelector('#f').onsubmit = (e) => {
        e.preventDefault();
        busy(e.submitter, async () => {
          try {
            const r = await api.post('/auth/find-id', { name: pane.querySelector('#name').value });
            pane.querySelector('#out').innerHTML = r.emails.length
              ? `<div class="alert ok"><b>가입된 이메일</b>${r.emails.map((m) => `<div class="mono">${esc(m)}</div>`).join('')}</div>`
              : '<div class="alert warn">일치하는 계정이 없습니다.</div>';
          } catch (x) { pane.querySelector('#out').innerHTML = errorBox(x); }
        });
      };
    } else {
      pane.innerHTML = `<form class="stack" id="f"><div class="field"><label>가입 이메일</label><input class="input" id="email" type="email" required></div><div id="out"></div><button class="btn primary block">재설정 요청</button>
        <p class="hint">재설정 링크는 30분간 1회만 사용할 수 있습니다.</p></form>`;
      pane.querySelector('#f').onsubmit = (e) => {
        e.preventDefault();
        busy(e.submitter, async () => {
          try {
            const r = await api.post('/auth/password-reset/request', { email: pane.querySelector('#email').value });
            pane.querySelector('#out').innerHTML = `<div class="alert info">${esc(r.message)}</div>`;
          } catch (x) { pane.querySelector('#out').innerHTML = errorBox(x); }
        });
      };
    }
  };
  root.querySelectorAll('.tabs button').forEach((b) => { b.onclick = () => show(b.dataset.t); });
  show('id');
}

export function reset(root) {
  const token = new URLSearchParams(location.hash.split('?')[1] || '').get('token') || '';
  frame(root, `
    <h1 style="margin-bottom:14px">새 비밀번호 설정</h1>
    <form class="stack" id="f">
      <div class="field"><label>새 비밀번호</label><input class="input" id="pw" type="password" autocomplete="new-password" required><div class="chips" id="pwc">${pwChecks('')}</div></div>
      <div id="out"></div>
      <button class="btn primary block">변경하기</button>
    </form>`);
  const pw = root.querySelector('#pw');
  pw.oninput = () => { root.querySelector('#pwc').innerHTML = pwChecks(pw.value); };
  root.querySelector('#f').onsubmit = (e) => {
    e.preventDefault();
    busy(e.submitter, async () => {
      try {
        await api.post('/auth/password-reset/confirm', { token, password: pw.value });
        root.querySelector('#out').innerHTML = '<div class="alert ok">비밀번호가 변경되었습니다. <a href="#/login">로그인</a>하세요.</div>';
      } catch (x) { root.querySelector('#out').innerHTML = errorBox(x); }
    });
  };
}

export { PW_HINT, pwChecks };
