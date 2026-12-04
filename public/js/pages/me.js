import { api, esc, dt, errorBox, busy, toast } from '../core.js';
import { pwChecks } from './auth.js';
import { watermarkPanel } from '../watermark.js';

export async function render({ el, setTitle, user, refreshUser }) {
  setTitle('내 정보');
  el.innerHTML = `
    <div class="page-head"><div><h1>내 정보</h1><p>계정 정보와 비밀번호를 관리합니다.</p></div></div>
    <div class="grid grid-2">
      <div class="card"><div class="card-head"><h2>계정</h2><span class="badge ${user.role === 'admin' ? 'brand' : ''}">${user.role === 'admin' ? '운영자' : '회원'}</span></div>
        <dl class="kv"><dt>이메일</dt><dd>${esc(user.email)}</dd><dt>이름</dt><dd>${esc(user.name)}</dd><dt>가입일</dt><dd>${dt(user.created_at)}</dd><dt>최근 로그인</dt><dd>${dt(user.last_login_at)}</dd>
          <dt>사용 가능 기능</dt><dd>${Object.entries({ collect: '수집', match: '매칭', produce: '제작', publish: '게시' }).map(([k, v]) => `<span class="badge ${user.features[k] !== false ? 'ok' : ''}">${v}</span>`).join(' ')}</dd></dl>
        <div class="divider"></div>
        <form class="row" id="nameF"><input class="input" id="name" value="${esc(user.name)}" style="flex:1;min-width:160px"><button class="btn">이름 변경</button></form>
      </div>
      <div class="card"><div class="card-head"><h2>이메일 변경</h2></div>
        <form class="stack" id="emailF">
          <div class="field"><label>새 이메일</label><input class="input" id="email" type="email" required></div>
          <div class="field"><label>현재 비밀번호</label><input class="input" id="pw1" type="password" autocomplete="current-password" required></div>
          <div id="eo"></div><button class="btn primary">이메일 변경</button></form></div>
      <div class="card"><div class="card-head"><h2>비밀번호 변경</h2></div>
        <form class="stack" id="pwF">
          <div class="field"><label>현재 비밀번호</label><input class="input" id="cur" type="password" autocomplete="current-password" required></div>
          <div class="field"><label>새 비밀번호</label><input class="input" id="np" type="password" autocomplete="new-password" required><div class="chips" id="pwc">${pwChecks('')}</div></div>
          <div class="field"><label>새 비밀번호 확인</label><input class="input" id="np2" type="password" autocomplete="new-password" required></div>
          <div id="po"></div><button class="btn primary">비밀번호 변경</button>
          <p class="hint" style="margin:0">변경하면 다른 기기의 로그인은 모두 해제됩니다.</p></form></div>
      <div class="card"><div class="card-head"><h2>영상 워터마크</h2></div><div id="wmPanel"></div></div>
    </div>`;
  watermarkPanel(el.querySelector('#wmPanel'));
  el.querySelector('#np').oninput = (e) => { el.querySelector('#pwc').innerHTML = pwChecks(e.target.value); };
  el.querySelector('#nameF').onsubmit = (e) => { e.preventDefault(); busy(e.submitter, async () => { await api.post('/auth/me/name', { name: el.querySelector('#name').value }); await refreshUser(); toast('이름을 변경했습니다.'); }); };
  el.querySelector('#emailF').onsubmit = (e) => {
    e.preventDefault();
    busy(e.submitter, async () => {
      try { await api.post('/auth/me/email', { email: el.querySelector('#email').value, current_password: el.querySelector('#pw1').value }); await refreshUser(); toast('이메일을 변경했습니다.'); render({ el, setTitle, user: (await api.get('/auth/me')).user, refreshUser }); } catch (x) { el.querySelector('#eo').innerHTML = errorBox(x); }
    });
  };
  el.querySelector('#pwF').onsubmit = (e) => {
    e.preventDefault();
    const out = el.querySelector('#po');
    if (el.querySelector('#np').value !== el.querySelector('#np2').value) { out.innerHTML = errorBox({ message: '새 비밀번호 확인이 일치하지 않습니다.' }); return; }
    busy(e.submitter, async () => {
      try { await api.post('/auth/me/password', { current_password: el.querySelector('#cur').value, new_password: el.querySelector('#np').value }); e.target.reset(); out.innerHTML = '<div class="alert ok">비밀번호를 변경했습니다.</div>'; } catch (x) { out.innerHTML = errorBox(x); }
    });
  };
}
