import { api, esc, dt, errorBox, busy, toast, statusBadge, confirmBox } from '../core.js';

const FIELD_LABEL = { api_key: 'API Key', access_token: 'Access Token (장기 토큰)', user_id: 'Threads 사용자 ID', access_key: 'Access Key', secret_key: 'Secret Key' };
const GUIDE = {
  gemini: 'Google AI Studio 에서 발급한 API 키. 연결 테스트는 모델 목록 조회(무과금)로 확인합니다.',
  threads: 'Meta 개발자 앱의 Threads 장기 액세스 토큰과 사용자 ID. 게시(threads_content_publish)·댓글(threads_manage_replies) 권한이 필요하며, 키워드 검색은 threads_keyword_search 승인 시에만 사용됩니다.',
  tikhub: 'TikHub 대시보드의 API 토큰. 401=토큰 오류, 402=잔액/구독 부족, 400=요청 형식(엔드포인트) 오류로 구분해 안내합니다.',
  coupang: '쿠팡파트너스 > 추가 기능 > Open API 의 Access/Secret Key. 상품 검색 API는 시간당 호출 제한이 있습니다.',
  fal: 'fal.ai 대시보드의 API 키. 연결 테스트는 생성 비용이 발생하지 않는 상태 조회로만 확인합니다.',
};
const STATUS_LABEL = { connected: '연결됨', error: '오류', untested: '테스트 필요', not_configured: '미연결' };

export async function render({ el, setTitle, user }) {
  setTitle('API 연결');
  async function load() {
    const { items } = await api.get('/connections');
    el.innerHTML = `
      <div class="page-head"><div><h1>API 연결</h1><p>비밀값은 서버에 암호화 저장되며 화면에는 마스킹된 값만 표시됩니다.</p></div></div>
      <div class="grid grid-2">${items.map(card).join('')}</div>`;
    el.querySelectorAll('form[data-p]').forEach(bind);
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
      </form></div>`;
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
