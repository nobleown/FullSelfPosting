import { api, esc, dt, errorBox, busy, toast, statusBadge, confirmBox } from '../core.js';

const FIELD_LABEL = { api_key: 'API Key', access_token: 'Access Token (장기 토큰)', user_id: 'Threads 사용자 ID', access_key: 'Access Key', secret_key: 'Secret Key' };
const GUIDE = {
  gemini: 'Google AI Studio 에서 발급한 API 키. 연결 테스트는 모델 목록 조회(무과금)로 확인합니다.',
  threads: 'Meta 개발자 앱 → 사용 사례 “Threads API 액세스” → 설정의 사용자 토큰 생성기에서 발급한 토큰(보통 TH로 시작)을 넣으세요. 사용자 ID는 토큰으로 자동 확인합니다(이메일 아님). 게시·댓글 권한(threads_content_publish, threads_manage_replies)이 필요합니다.',
  tikhub: 'TikHub 대시보드의 API 토큰. 401=토큰 오류, 402=잔액/구독 부족, 400=요청 형식(엔드포인트) 오류로 구분해 안내합니다.',
  coupang: '쿠팡파트너스 > 추가 기능 > Open API 의 Access/Secret Key. 상품 검색 API는 시간당 호출 제한이 있습니다.',
  fal: 'fal.ai 대시보드 → API Keys 의 키 1개로 이미지·영상 모델을 모두 호출합니다(키는 모델별이 아님). 어떤 모델·화질을 쓸지는 이 사이트가 요청마다 정합니다. 연결 테스트는 무과금 상태 조회로만 확인합니다.',
};
const STATUS_LABEL = { connected: '연결됨', error: '오류', untested: '테스트 필요', not_configured: '미연결' };

export async function render({ el, setTitle, user, query }) {
  setTitle('API 연결');
  if (query?.threads === 'ok') toast('Threads 계정을 연결했어요. (60일 장기 토큰 저장 완료)');
  if (query?.threads === 'error') setTimeout(() => toast(query.msg || 'Threads 연결에 실패했어요.', 'bad'), 50);
  async function load() {
    const { items } = await api.get('/connections');
    el.innerHTML = `
      <div class="page-head"><div><h1>API 연결</h1><p>비밀값은 서버에 암호화 저장되며 화면에는 마스킹된 값만 표시됩니다.</p></div></div>
      <div class="grid grid-2">${items.map(card).join('')}</div>`;
    el.querySelectorAll('form[data-p]').forEach(bind);
    bindExchange();
    await drawOauth();
  }
  function card(c) {
    return `<div class="card" id="c-${c.provider}">
      <div class="card-head"><div><h2>${esc(c.label)}</h2><div class="hint">${esc(c.desc)}</div></div>${statusBadge(c.status, STATUS_LABEL[c.status])}</div>
      ${c.scope === 'shared' ? '<div class="alert info" style="margin-bottom:10px">운영자 공용 연결을 사용 중입니다. 본인 키를 저장하면 본인 키가 우선합니다.</div>' : ''}
      ${c.last_error_message ? `<div class="alert bad" style="margin-bottom:10px"><b>${esc(c.last_error_message)}</b><div class="code">${esc(c.last_error_code)} · ${dt(c.last_tested_at)}</div></div>` : ''}
      ${c.status === 'connected' ? `<div class="alert ok" style="margin-bottom:10px">마지막 확인 ${dt(c.last_tested_at)}${c.meta.username ? ` · @${esc(c.meta.username)}` : ''}${c.meta.keyword_search ? ` · 키워드 검색 ${c.meta.keyword_search === 'granted' ? '가능' : '불가'}` : ''}${c.meta.token_expires_at ? ` · 토큰 만료 ${dt(c.meta.token_expires_at)}` : ''}</div>` : ''}
      <form class="stack" data-p="${c.provider}">
        ${c.fields.map((f) => `<div class="field"><label>${FIELD_LABEL[f] || f}</label>
          <input class="input" name="${f}" type="${f === 'user_id' ? 'text' : 'password'}" autocomplete="off" placeholder="${c.masked[f] ? esc(c.masked[f]) + ' (변경 시에만 입력)' : '입력하세요'}"></div>`).join('')}
        <p class="hint" style="margin:0">${esc(GUIDE[c.provider] || '')}</p>
        ${user.role === 'admin' ? '<label class="row hint"><input type="checkbox" name="shared"> 운영자 공용 연결로 저장 (회원이 사용)</label>' : ''}
        <div class="out"></div>
        <div class="row">
          <button class="btn primary" data-act="save" data-busy="저장 중…">저장</button>
          ${c.configured ? '<button type="button" class="btn" data-act="test" data-busy="확인 중…">연결 테스트</button>' : ''}
          ${c.provider === 'threads' && c.status === 'connected' ? '<button type="button" class="btn" data-act="refresh">토큰 갱신</button>' : ''}
          <span class="spacer"></span>
          ${c.configured && c.scope === 'own' ? '<button type="button" class="btn ghost danger" data-act="del">삭제</button>' : ''}
        </div>
      </form>
      ${c.provider === 'threads' ? `<div class="oauth-box" id="thOauth"></div>` : ''}
      ${c.provider === 'threads' ? `<details style="margin-top:12px"><summary>단기 토큰을 60일 장기 토큰으로 변환</summary>
        <form class="stack" data-exchange style="margin-top:10px">
          <div class="field"><label>단기 토큰 (사용자 토큰 생성기에서 발급, 1시간 유효)</label><input class="input" name="short_token" type="password" autocomplete="off" required></div>
          <div class="field"><label>Threads 앱 시크릿 (앱 설정 → 기본 설정의 “Threads 앱 시크릿”)</label><input class="input" name="app_secret" type="password" autocomplete="off" required></div>
          <p class="hint" style="margin:0">앱 시크릿은 변환에만 쓰고 저장하지 않아요. 변환된 장기 토큰이 자동 저장되고 만료 전에 자동 갱신돼요.</p>
          <div class="xout"></div><button class="btn" data-busy="변환 중…">변환 후 저장</button></form></details>` : ''}
    </div>`;
  }
  async function drawOauth() {
    const box = el.querySelector('#thOauth');
    if (!box) return;
    const app = await api.get('/connections/threads/app');
    box.innerHTML = `<div class="alert info" style="margin:12px 0 0">
      <b>Threads 계정으로 연결 (권장)</b>
      <div>버튼을 누르고 Threads에서 “허용”만 하면 장기 토큰 발급·저장·연결 테스트까지 자동으로 처리돼요. 토큰을 복사할 필요가 없어요.</div>
      <div class="row" style="margin-top:8px"><button class="btn primary" id="thConnect" ${app.configured ? '' : 'disabled'}>Threads 계정으로 연결</button>
        <label class="row hint"><input type="checkbox" id="thKw"> 키워드 검색 권한 포함 (앱 심사 승인 시)</label></div>
      ${app.configured ? '' : `<div class="hint" style="margin-top:6px;color:var(--warn)">${app.is_admin ? '아래 “Threads 앱 설정”에 Meta 앱 ID·시크릿을 먼저 등록하세요.' : '운영자가 Threads 앱 정보를 등록해야 사용할 수 있어요.'}</div>`}
      ${app.is_admin ? `<details style="margin-top:10px" ${app.configured ? '' : 'open'}><summary>Threads 앱 설정 (운영자) ${app.configured ? `· 등록됨 (앱 ID ${esc(app.app_id)})` : ''}</summary>
        <form class="stack" id="thApp" style="margin-top:8px">
          <div class="grid grid-2"><div class="field"><label>Threads 앱 ID</label><input class="input" name="app_id" placeholder="${app.configured ? esc(app.app_id) : '숫자'}" autocomplete="off"></div>
            <div class="field"><label>Threads 앱 시크릿</label><input class="input" name="app_secret" type="password" placeholder="${app.configured ? '변경 시에만 입력' : ''}" autocomplete="off"></div></div>
          <div class="hint">Meta 개발자 앱 → 사용 사례 “Threads API 액세스” → 설정에 아래 세 주소를 각 칸에 넣으세요. fullselfposting.kr에서 연결해도 이 주소로 처리된 뒤 원래 화면으로 돌아와요.</div>
          ${[['리디렉션 콜백 URL', app.callback_url], ['제거 콜백 URL', app.uninstall_url], ['삭제 콜백 URL', app.delete_url]].map(([l, u]) => `<div class="field"><label>${l}</label><input class="input mono" value="${esc(u)}" readonly onclick="this.select()"></div>`).join('')}
          <div class="thAppOut"></div><button class="btn">앱 정보 저장</button></form></details>` : ''}
    </div>`;
    box.querySelector('#thConnect').onclick = async () => {
      try { const r = await api.get(`/connections/threads/oauth/start${box.querySelector('#thKw').checked ? '?keyword_search=1' : ''}`); location.href = r.url; } catch (x) { toast(x.message, 'bad'); }
    };
    const f = box.querySelector('#thApp');
    if (f) f.onsubmit = async (e) => {
      e.preventDefault();
      try { await api.put('/connections/threads/app', Object.fromEntries(new FormData(f))); toast('Threads 앱 정보를 저장했어요.'); drawOauth(); } catch (x) { f.querySelector('.thAppOut').innerHTML = errorBox(x); }
    };
  }

  function bindExchange() {
    el.querySelectorAll('form[data-exchange]').forEach((f) => {
      f.onsubmit = (e) => {
        e.preventDefault();
        busy(e.submitter, async () => {
          try {
            await api.post('/connections/threads/exchange', Object.fromEntries(new FormData(f)));
            toast('장기 토큰으로 변환해 저장했어요. 연결 테스트를 실행합니다.');
            await test(null, null, 'threads');
          } catch (x) { f.querySelector('.xout').innerHTML = errorBox(x); }
        });
      };
    });
  }
  function bind(form) {
    const p = form.dataset.p;
    const out = form.querySelector('.out');
    form.onsubmit = (e) => {
      e.preventDefault();
      const secret = Object.fromEntries([...form.querySelectorAll('input.input')].map((i) => [i.name, i.value.trim()]).filter(([, v]) => v));
      busy(e.submitter, async () => {
        try {
          await api.put(`/connections/${p}`, { secret, scope: form.querySelector('[name=shared]')?.checked ? 'shared' : 'own' });
          toast('저장했습니다. 연결 테스트를 실행합니다.');
          await test(form, out, p);
        } catch (x) { out.innerHTML = errorBox(x); }
      });
    };
    form.querySelector('[data-act=test]')?.addEventListener('click', (e) => busy(e.currentTarget, () => test(form, out, p)));
    form.querySelector('[data-act=refresh]')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { await api.post('/connections/threads/refresh'); toast('토큰을 갱신했습니다.'); load(); } catch (x) { out.innerHTML = errorBox(x); }
    }));
    form.querySelector('[data-act=del]')?.addEventListener('click', async () => {
      if (!(await confirmBox('이 연결을 삭제할까요?', { ok: '삭제', danger: true }))) return;
      await api.del(`/connections/${p}`);
      load();
    });
  }
  async function test(form, out, p) {
    try {
      const r = await api.post(`/connections/${p}/test`);
      toast(`연결 성공: ${r.result.detail || ''}`);
      if (r.auto_collect_started) toast('최초 연결: 인기 게시물 자동 수집을 시작했습니다.');
      await load();
    } catch (x) {
      await load();
      const o = el.querySelector(`#c-${p} .out`);
      if (o) o.innerHTML = errorBox(x);
    }
  }
  await load();
}
