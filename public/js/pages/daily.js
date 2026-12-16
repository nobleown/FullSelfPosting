import { api, esc, dt, errorBox, busy, toast, empty, statusBadge, confirmBox, modal } from '../core.js';

const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
const TONE_LABEL = { casual: '편한 반말', warm: '다정한 말투', witty: '위트 있는 말투', calm: '차분한 말투' };
const TABS = [
  ['review', '승인 대기', ['review']],
  ['upcoming', '발행 예정', ['pending', 'scheduled', 'publishing']],
  ['done', '발행 완료', ['published']],
  ['attention', '확인 필요', ['failed', 'verify_needed']],
  ['other', '건너뜀·취소', ['skipped', 'cancelled']],
];
const accName = (x) => x.account_label || (x.account_username ? `@${x.account_username}` : `계정 #${x.account_id}`);

export async function render({ el, setTitle }) {
  setTitle('자동 일상글');
  let tab = 'review';
  let data = null;

  async function load() {
    data = await api.get('/daily');
    const counts = Object.fromEntries(TABS.map(([k, , st]) => [k, data.posts.filter((p) => st.includes(p.status)).length]));
    if (tab === 'review' && !counts.review) tab = counts.upcoming ? 'upcoming' : counts.done ? 'done' : 'review';
    const list = data.posts.filter((p) => TABS.find(([k]) => k === tab)[2].includes(p.status));
    el.innerHTML = `
      <div class="page-head"><div><h1>자동 일상글</h1><p>정한 요일·시간에 짧은 일상글을 자동으로 써서 올려요. 계정을 꾸준히 활동 상태로 유지하고 공감·대화로 팔로워와 반응을 모으는 용도예요. 광고·링크는 넣지 않아요.</p></div>
        ${data.accounts.length ? '<button class="btn primary" id="newSch">+ 새 스케줄</button>' : ''}</div>
      ${!data.accounts.length ? '<div class="alert warn"><b>연결된 Threads 계정이 없어요.</b><a href="#/connections">API 연결 → Threads 계정에서 추가하기 →</a></div>' : ''}
      <div class="grid grid-2">
        <div class="card"><div class="card-head"><h2>스케줄</h2></div>
          ${data.schedules.length ? `<div class="stack" style="gap:10px">${data.schedules.map(schCard).join('')}</div>` : empty('아직 스케줄이 없어요.', data.accounts.length ? '"+ 새 스케줄"로 요일·시간을 정하세요.' : '')}</div>
        <div class="card"><div class="card-head"><h2>다음 발행 예정</h2></div>
          ${data.next_runs.length ? `<div class="stack" style="gap:6px">${data.next_runs.slice(0, 8).map((r) => `<div class="row between" style="font-size:13.5px"><span>${esc(r.account)}</span><span class="num">${dt(r.at)}</span></div>`).join('')}</div>
            <p class="hint" style="margin:10px 0 0">매번 같은 분에 올라가지 않도록 설정한 범위 안에서 시간이 조금씩 달라져요. 승인 모드는 하루 전에, 자동 모드는 20분 전에 글을 써요.</p>` : empty('켜져 있는 스케줄이 없어요.')}</div>
      </div>
      <div class="card">
        <div class="tabs">${TABS.map(([k, label]) => `<button data-tab="${k}" class="${tab === k ? 'active' : ''}">${label} (${counts[k]})</button>`).join('')}</div>
        ${list.length ? `<div class="stack" style="gap:10px;margin-top:12px">${list.map(postCard).join('')}</div>` : empty('해당하는 글이 없어요.')}
      </div>`;
    el.querySelector('#newSch')?.addEventListener('click', () => editSchedule(null));
    el.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { tab = b.dataset.tab; load(); }; });
    el.querySelectorAll('[data-sch]').forEach(bindSchedule);
    el.querySelectorAll('[data-post]').forEach(bindPost);
  }

  function schCard(s) {
    const auto = s.persona_mode !== 'custom';
    return `<div class="acc-row" data-sch="${s.id}" style="flex-direction:column;gap:6px">
      <div class="row between" style="width:100%"><div class="row" style="gap:6px"><b>${esc(s.name || accName(s))}</b>${s.name ? `<span class="faint">${esc(accName(s))}</span>` : ''}
        <span class="badge ${auto ? 'brand' : ''}">${auto ? '🤖 AI 완전자동' : '🎭 캐릭터 설정'}</span></div>
        ${s.enabled ? '<span class="badge ok">켜짐</span>' : '<span class="badge">꺼짐</span>'}</div>
      <div class="hint">${s.days.map((d) => DAYS[d]).join('·')}요일 · ${s.times.join(', ')}${s.jitter_min ? ` (±${s.jitter_min}분)` : ''} · ${auto ? 'AI가 시간대·트렌드에 맞춰 화자·말투를 골라요' : TONE_LABEL[s.tone] || s.tone} · ${s.mode === 'review' ? '승인 후 발행' : '자동 발행'}</div>
      ${!auto && s.persona ? `<div class="hint">캐릭터: ${esc(s.persona)}</div>` : ''}
      ${s.topics.length ? `<div class="chips">${s.topics.slice(0, 8).map((t) => `<span class="badge">${esc(t)}</span>`).join('')}${s.topics.length > 8 ? `<span class="faint">+${s.topics.length - 8}</span>` : ''}</div>` : ''}
      <div class="row" style="gap:6px"><button type="button" class="btn sm" data-a="edit">수정</button><button type="button" class="btn sm" data-a="toggle">${s.enabled ? '끄기' : '켜기'}</button>
        <button type="button" class="btn sm" data-a="preview" data-busy="쓰는 중…">지금 한 편 써보기</button><span class="spacer"></span><button type="button" class="btn sm ghost danger" data-a="del">삭제</button></div>
      <div class="sout" style="width:100%"></div></div>`;
  }

  function postCard(p) {
    const editable = p.status === 'review' || (p.status === 'failed' && p.post_text);
    return `<div class="acc-row" data-post="${p.id}" style="flex-direction:column;gap:6px">
      <div class="row between" style="width:100%"><span class="hint">${esc(accName(p))} · ${dt(p.published_at || p.scheduled_at)}${p.topic ? ` · ${esc(p.topic)}` : ''}${p.cost_krw ? ` · ${p.cost_krw}원` : ''}</span>${statusBadge(p.status, p.status_label)}</div>
      ${editable ? `<textarea class="input" rows="4" maxlength="500" style="width:100%">${esc(p.post_text || '')}</textarea>` : p.post_text ? `<div style="white-space:pre-wrap;font-size:14px">${esc(p.post_text)}</div>` : '<div class="hint">발행 전에 글을 써요.</div>'}
      ${p.last_error_message ? `<div class="hint" style="color:${p.status === 'verify_needed' ? 'var(--warn)' : 'var(--bad)'}">${esc(p.last_error_message)}</div>` : ''}
      <div class="row" style="gap:6px">
        ${editable ? `<button type="button" class="btn sm primary" data-a="approve">${p.status === 'failed' ? '다시 발행' : '승인 (예정 시각에 발행)'}</button>` : ''}
        ${p.status === 'verify_needed' ? '<button type="button" class="btn sm primary" data-a="yes">Threads에 게시되어 있음</button><button type="button" class="btn sm" data-a="no">게시 안 됨 → 다시 게시</button>' : ''}
        ${p.permalink ? `<a class="btn sm" href="${esc(p.permalink)}" target="_blank" rel="noopener">게시물 ↗</a>` : ''}
        ${['pending', 'review', 'scheduled', 'failed'].includes(p.status) ? '<span class="spacer"></span><button type="button" class="btn sm ghost danger" data-a="cancel">취소</button>' : ''}
      </div><div class="pout" style="width:100%"></div></div>`;
  }

  function bindSchedule(row) {
    const id = Number(row.dataset.sch);
    const s = data.schedules.find((x) => x.id === id);
    const out = row.querySelector('.sout');
    row.querySelectorAll('[data-a]').forEach((b) => {
      b.onclick = async () => {
        try {
          if (b.dataset.a === 'edit') return editSchedule(s);
          if (b.dataset.a === 'toggle') { await api.put(`/daily/schedules/${id}`, { enabled: !s.enabled }); toast(s.enabled ? '스케줄을 껐어요.' : '스케줄을 켰어요.'); return load(); }
          if (b.dataset.a === 'preview') return busy(b, async () => { try { await api.post(`/daily/schedules/${id}/preview`); toast('한 편 써서 승인 대기에 넣었어요. 확인 후 승인하면 올라가요.'); tab = 'review'; load(); } catch (x) { out.innerHTML = errorBox(x); } });
          if (b.dataset.a === 'del') { if (!(await confirmBox('이 스케줄을 삭제할까요? 예정된 글도 취소돼요.', { ok: '삭제', danger: true }))) return; await api.del(`/daily/schedules/${id}`); load(); }
        } catch (x) { out.innerHTML = errorBox(x); }
      };
    });
  }

  function bindPost(row) {
    const id = Number(row.dataset.post);
    const out = row.querySelector('.pout');
    row.querySelectorAll('[data-a]').forEach((b) => {
      b.onclick = async () => {
        try {
          const a = b.dataset.a;
          if (a === 'approve') { await api.post(`/daily/posts/${id}/approve`, { post_text: row.querySelector('textarea')?.value }); toast('승인했어요. 예정 시각에 올라가요.'); return load(); }
          if (a === 'cancel') { if (!(await confirmBox('이 글을 취소할까요?', { ok: '취소', danger: true }))) return; await api.post(`/daily/posts/${id}/cancel`); return load(); }
          if (a === 'yes') { await api.post(`/daily/posts/${id}/resolve`, { published: true }); return load(); }
          if (a === 'no') { if (!(await confirmBox('Threads 프로필에서 게시되지 않은 것을 확인했나요? 다시 게시해요.'))) return; await api.post(`/daily/posts/${id}/resolve`, { published: false }); return load(); }
        } catch (x) { out.innerHTML = errorBox(x); }
      };
    });
  }

  function editSchedule(s) {
    const v = s || { account_id: (data.accounts.find((a) => a.is_default) || data.accounts[0]).id, days: [1, 2, 3, 4, 5], times: ['08:30', '21:00'], jitter_min: 15, tone: 'casual', mode: 'auto', persona_mode: 'auto', topics: [], persona: '', name: '', enabled: true };
    const auto = v.persona_mode !== 'custom';
    const m = modal(`
      <h2 style="margin:0 0 4px">${s ? '스케줄 수정' : '새 일상글 스케줄'}</h2>
      <p class="hint" style="margin:0 0 14px">계정마다 따로 만들 수 있어요. 시간은 한국 시간이에요.</p>
      <form class="stack" style="gap:12px">
        <div class="field"><label>올릴 계정</label><div class="acc-pick">${data.accounts.map((a) => `<label><input type="radio" name="account_id" value="${a.id}" ${a.id === v.account_id ? 'checked' : ''}>${esc(a.label || `@${a.username}`)}</label>`).join('')}</div></div>
        <div class="field"><label>스케줄 이름 (선택)</label><input class="input" name="name" maxlength="40" value="${esc(v.name || '')}" placeholder="예: 평일 출퇴근 일상"></div>
        <div class="field"><label>요일</label><div class="day-pick">${DAYS.map((d, i) => `<label><input type="checkbox" name="days" value="${i}" ${v.days.includes(i) ? 'checked' : ''}>${d}</label>`).join('')}</div></div>
        <div class="grid grid-2">
          <div class="field"><label>시간 (쉼표로 여러 개, 하루 최대 4번)</label><input class="input" name="times" value="${esc(v.times.join(', '))}" placeholder="08:30, 21:00"></div>
          <div class="field"><label>시간 흔들기</label><select class="input" name="jitter_min">${[0, 10, 15, 30].map((j) => `<option value="${j}" ${Number(v.jitter_min) === j ? 'selected' : ''}>${j ? `±${j}분` : '정확히 그 시간'}</option>`).join('')}</select></div>
        </div>
        <div class="field"><label>캐릭터·말투 방식</label>
          <input type="hidden" name="persona_mode" value="${auto ? 'auto' : 'custom'}">
          <div class="row" style="gap:6px">
            <button type="button" class="pchip ${auto ? 'on' : ''}" data-pm="auto">${auto ? '✓ ' : ''}🤖 AI 완전자동</button>
            <button type="button" class="pchip ${auto ? '' : 'on'}" data-pm="custom">${auto ? '' : '✓ '}🎭 캐릭터 설정</button>
          </div>
          <div class="hint" style="margin-top:6px" id="pmHint">${auto ? 'AI가 시간대·트렌드에 맞춰 반응이 가장 잘 나오는 캐릭터와 말투를 자동으로 골라 써요.' : '아래에 적은 캐릭터·말투를 매번 그대로 써요.'}</div>
        </div>
        <div id="customBox" class="stack" style="gap:12px;${auto ? 'display:none' : ''}">
          <div class="field"><label>계정 캐릭터 (선택)</label><input class="input" name="persona" maxlength="200" value="${esc(v.persona || '')}" placeholder="예: 30대 자취 직장인, 살림·요리에 관심 많음"></div>
          <div class="field"><label>말투</label><select class="input" name="tone">${Object.entries(TONE_LABEL).map(([k, l]) => `<option value="${k}" ${v.tone === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        </div>
        <div class="field"><label>주제 (쉼표·줄바꿈으로 구분, 비우면 기본 주제)</label><textarea class="input" name="topics" rows="2" placeholder="${esc(data.default_topics.join(', '))}">${esc((v.topics || []).join(', '))}</textarea></div>
        <div class="field"><label>발행 방식</label><select class="input" name="mode"><option value="auto" ${v.mode === 'auto' ? 'selected' : ''}>자동 발행 (써서 바로 올림)</option><option value="review" ${v.mode === 'review' ? 'selected' : ''}>승인 후 발행 (하루 전에 써두고 승인한 글만)</option></select></div>
        <label class="row" style="gap:8px"><input type="checkbox" name="enabled" ${v.enabled ? 'checked' : ''}> 스케줄 켜기</label>
        <p class="hint" style="margin:0">글 형식(공감 저격 한 줄·밸런스 게임·웃픈 반전·저장각 꿀팁·세대·취향 투표·역추천 요청·소비 공감·소소한 행복 등)과 주제는 최근 글과 겹치지 않게 돌아가며 써요. 첫 줄은 일기처럼 시작하지 않고 공감·궁금증·반전으로 시작해요. "좋아요 눌러줘·맞팔" 같은 반응 요청 문구는 노출이 줄어서 쓰지 않아요. 글 1편 비용은 약 10~30원이에요.</p>
        <div class="fout"></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>취소</button><button class="btn primary" data-busy="저장 중…">저장</button></div>
      </form>`, { wide: true });
    const form = m.el.querySelector('form');
    const pmInput = form.querySelector('[name=persona_mode]');
    const customBox = form.querySelector('#customBox');
    const pmHint = form.querySelector('#pmHint');
    form.querySelectorAll('[data-pm]').forEach((b) => {
      b.onclick = () => {
        const mode = b.dataset.pm === 'custom' ? 'custom' : 'auto';
        pmInput.value = mode;
        form.querySelectorAll('[data-pm]').forEach((x) => { x.classList.toggle('on', x === b); x.textContent = `${x === b ? '✓ ' : ''}${x.dataset.pm === 'custom' ? '🎭 캐릭터 설정' : '🤖 AI 완전자동'}`; });
        customBox.style.display = mode === 'custom' ? '' : 'none';
        pmHint.textContent = mode === 'custom' ? '아래에 적은 캐릭터·말투를 매번 그대로 써요.' : 'AI가 시간대·트렌드에 맞춰 반응이 가장 잘 나오는 캐릭터와 말투를 자동으로 골라 써요.';
      };
    });
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const body = {
        account_id: Number(fd.get('account_id')), name: fd.get('name'), days: fd.getAll('days').map(Number),
        times: String(fd.get('times') || '').split(/[,\s]+/).filter(Boolean).map((t) => (/^\d:\d\d$/.test(t) ? `0${t}` : t)),
        jitter_min: Number(fd.get('jitter_min')), persona: fd.get('persona'), topics: fd.get('topics'), tone: fd.get('tone'), mode: fd.get('mode'), persona_mode: fd.get('persona_mode'), enabled: !!fd.get('enabled'),
      };
      busy(e.submitter, async () => {
        try {
          if (s) await api.put(`/daily/schedules/${s.id}`, body); else await api.post('/daily/schedules', body);
          m.close(); toast('스케줄을 저장했어요.'); load();
        } catch (x) { form.querySelector('.fout').innerHTML = errorBox(x); }
      });
    };
  }

  await load();
}
