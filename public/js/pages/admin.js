import { api, esc, dt, n, won, errorBox, busy, toast, empty, statusBadge, modal, confirmBox } from '../core.js';

const TABS = [['stats', '운영 통계'], ['members', '회원 관리'], ['errors', '오류'], ['usage', 'API 사용량'], ['billing', '비용 정산'], ['ai', 'AI 제작 설정'], ['collect', '수집 설정'], ['bgm', 'BGM'], ['resets', '재설정 요청']];

export async function render(ctx) {
  const { el, params, setTitle, user } = ctx;
  setTitle('운영자 관리');
  if (user.role !== 'admin') { el.innerHTML = '<div class="alert bad">운영자만 접근할 수 있습니다.</div>'; return; }
  const tab = TABS.some(([t]) => t === params.tab) ? params.tab : 'stats';
  el.innerHTML = `<div class="page-head"><div><h1>운영자 관리</h1><p>회원·오류·API 사용량·비용과 AI 제작 정책을 관리합니다.</p></div></div>
    <div class="tabs">${TABS.map(([t, l]) => `<button class="${t === tab ? 'active' : ''}" onclick="location.hash='#/admin/${t}'">${l}</button>`).join('')}</div><div id="pane"></div>`;
  const pane = el.querySelector('#pane');
  const fns = { stats, members, errors, usage, billing, ai, collect, bgm, resets };
  await fns[tab](pane, ctx);
}

async function stats(pane) {
  const s = await api.get('/admin/stats');
  const card = (label, value, sub = '') => `<div class="card stat"><span class="label">${label}</span><span class="value">${value}</span><span class="sub">${sub}</span></div>`;
  pane.innerHTML = `
    <div class="grid grid-4">
      ${card('제작 시도 (30일)', n(s.jobs.total), `오늘 ${n(s.jobs.today || 0)} · 성공 ${n(s.jobs.ok || 0)}`)}
      ${card('작업당 평균 비용', s.jobs.avg_cost_per_attempt != null ? won(s.jobs.avg_cost_per_attempt) : '—', '총 제작비 ÷ 전체 시도')}
      ${card('게시 가능 콘텐츠당 실질 비용', s.cost_per_publishable_video != null ? won(s.cost_per_publishable_video) : '—', `게시 가능 비율 ${s.publishable_ratio ?? '—'}%`)}
      ${card('예산 초과 차단', n(s.jobs.blocked || 0), `정산 대기 ${won(s.pending_krw)}`)}
      ${card('AI 실사 이미지', n(s.assets.ai_images || 0), '이미지 전용 운영')}
      ${card('총 제작비 (30일)', won(s.total_cost_krw), `재생성 ${won(s.retry_cost_krw)}`)}
      ${card('평균 제작 시간', s.avg_job_seconds != null ? `${n(s.avg_job_seconds)}초` : '—', `저장 용량 ${((s.assets.bytes || 0) / 1048576).toFixed(1)}MB`)}
      ${card('게시', `${n(s.publications.ok || 0)} / ${n(s.publications.total || 0)}`, `실패 ${n(s.publications.failed || 0)} · 회원 ${n(s.members)}명`)}
    </div>
    <div class="grid grid-2" style="margin-top:14px">
      <div class="card"><div class="card-head"><h2>모델별 결과</h2></div>${s.by_model.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>모델</th><th>생성</th><th>평균 비용</th><th>검수 실패</th></tr></thead><tbody>${s.by_model.map((m) => `<tr><td class="mono">${esc(m.model)}</td><td>${n(m.n)}</td><td>${won(m.avg_cost)}</td><td>${n(m.fails)}</td></tr>`).join('')}</tbody></table></div>` : empty('데이터 없음')}</div>
      <div class="card"><div class="card-head"><h2>촬영 템플릿별 성공률</h2></div>${s.by_template.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>템플릿</th><th>시도</th><th>성공</th></tr></thead><tbody>${s.by_template.map((t) => `<tr><td>${esc(t.template_id || '(기존 영상)')}</td><td>${n(t.n)}</td><td>${n(t.ok)}</td></tr>`).join('')}</tbody></table></div>` : empty('데이터 없음')}</div>
    </div>
    <div class="card"><div class="card-head"><h2>수집</h2></div><dl class="kv"><dt>수집 실행</dt><dd>${n(s.collection.runs)}회 (실패 ${n(s.collection.failed || 0)})</dd><dt>조회 / 채택</dt><dd>${n(s.collection.fetched || 0)} / ${n(s.collection.accepted || 0)}</dd></dl></div>`;
}

async function members(pane, ctx) {
  const { items } = await api.get('/admin/members');
  const F = { collect: '수집', match: '매칭', produce: '제작', publish: '게시' };
  pane.innerHTML = `<div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>회원</th><th>권한</th><th>상태</th><th>기능</th><th>사용</th></tr></thead><tbody>
    ${items.map((u) => `<tr data-u="${u.id}"><td><b>${esc(u.name)}</b><div class="hint">${esc(u.email)}</div><div class="faint" style="font-size:11px">가입 ${dt(u.created_at)}</div></td>
      <td><select class="input" data-k="role" style="min-height:34px" ${u.id === ctx.user.id ? 'disabled' : ''}><option value="member" ${u.role === 'member' ? 'selected' : ''}>회원</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>운영자</option></select></td>
      <td><select class="input" data-k="status" style="min-height:34px" ${u.id === ctx.user.id ? 'disabled' : ''}><option value="active" ${u.status === 'active' ? 'selected' : ''}>이용 중</option><option value="suspended" ${u.status === 'suspended' ? 'selected' : ''}>중지</option></select></td>
      <td><div class="chips">${Object.entries(F).map(([k, v]) => `<label class="chip"><input type="checkbox" data-f="${k}" ${u.features[k] !== false ? 'checked' : ''}>${v}</label>`).join('')}</div></td>
      <td class="num">상품 ${n(u.product_count)}<div class="hint">${won(u.spent_krw)}</div></td></tr>`).join('')}
  </tbody></table></div></div>`;
  pane.querySelectorAll('tr[data-u]').forEach((tr) => {
    const idv = tr.dataset.u;
    tr.querySelectorAll('select').forEach((s) => { s.onchange = async () => { try { await api.patch(`/admin/members/${idv}`, { [s.dataset.k]: s.value }); toast('변경했습니다.'); } catch (x) { toast(x.message, 'bad'); } }; });
    tr.querySelectorAll('[data-f]').forEach((c) => { c.onchange = async () => { await api.patch(`/admin/members/${idv}`, { features: { [c.dataset.f]: c.checked } }); toast('기능 설정을 변경했습니다.'); }; });
  });
}

async function errors(pane) {
  const r = await api.get('/admin/errors');
  pane.innerHTML = `
    <div class="card"><div class="card-head"><h2>최근 7일 오류 요약</h2></div>${r.summary.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>영역</th><th>코드</th><th>건수</th><th>마지막</th></tr></thead><tbody>${r.summary.map((s) => `<tr><td>${esc(s.area)}</td><td class="mono">${esc(s.code)}</td><td>${n(s.n)}</td><td class="num">${dt(s.last)}</td></tr>`).join('')}</tbody></table></div>` : empty('오류가 없습니다.')}</div>
    <div class="card"><div class="card-head"><h2>오류 로그</h2></div>${r.items.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>시각</th><th>영역</th><th>코드</th><th>내용</th></tr></thead><tbody>${r.items.map((e) => `<tr><td class="num">${dt(e.created_at)}</td><td>${esc(e.area)}</td><td class="mono">${esc(e.code)}</td><td>${esc(e.message)}<details><summary>상세</summary><div class="mono" style="white-space:pre-wrap;word-break:break-all">${esc(e.detail)}</div></details></td></tr>`).join('')}</tbody></table></div>` : empty('로그 없음')}</div>`;
}

async function usage(pane) {
  const r = await api.get('/admin/media/usage');
  pane.innerHTML = `
    <div class="card"><div class="card-head"><h2>공급자별 호출 (최근 ${r.days}일)</h2></div>${r.by_provider.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>공급자</th><th>호출</th><th>성공</th><th>실패</th><th>평균 응답</th></tr></thead><tbody>${r.by_provider.map((p) => `<tr><td>${esc(p.provider)}</td><td>${n(p.calls)}</td><td>${n(p.ok)}</td><td>${n(p.failed)}</td><td>${n(p.avg_ms)}ms</td></tr>`).join('')}</tbody></table></div>` : empty('호출 기록 없음')}</div>
    <div class="card"><div class="card-head"><h2>오류 응답 분포</h2><span class="hint">401(인증)·402(잔액/구독)·400(요청 형식)을 구분해 기록합니다.</span></div>${r.by_error.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>공급자</th><th>HTTP</th><th>코드</th><th>건수</th></tr></thead><tbody>${r.by_error.map((e) => `<tr><td>${esc(e.provider)}</td><td>${e.status_code ?? '네트워크'}</td><td class="mono">${esc(e.error_code)}</td><td>${n(e.n)}</td></tr>`).join('')}</tbody></table></div>` : empty('오류 없음')}</div>`;
}

async function billing(pane) {
  const r = await api.get('/admin/media/billing');
  pane.innerHTML = `
    <div class="grid grid-3"><div class="card stat"><span class="label">정산 대기 금액</span><span class="value">${won(r.pending_krw)}</span><span class="sub">${r.pending.length}건</span></div>
      <div class="card stat"><span class="label">예산 초과 차단</span><span class="value">${n(r.budget_blocked)}</span><span class="sub">최근 ${r.days}일</span></div>
      <div class="card stat"><span class="label">고정비 기록</span><span class="value">${won(r.fixed.reduce((s, x) => s + x.actual_krw, 0))}</span><span class="sub">건별 변동비와 별도 관리</span></div></div>
    <div class="card"><div class="card-head"><h2>정산 대기 (과금 여부 확인 필요)</h2><span class="hint">공급자 대시보드에서 실제 과금 여부를 확인한 뒤 확정하세요.</span></div>
      ${r.pending.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>작업</th><th>항목</th><th>예약액</th><th>처리</th></tr></thead><tbody>${r.pending.map((p) => `<tr><td>#${p.job_id}<div class="hint">${esc(p.email || '')}</div></td><td>${esc(p.note)}<div class="mono faint">${esc(p.model_id)}</div></td><td>${won(p.reserved_krw)}</td>
        <td><div class="row"><input class="input" type="number" min="0" value="${p.reserved_krw}" data-amt="${p.id}" style="width:90px;min-height:34px"><button class="btn sm" data-charge="${p.id}">과금 확정</button><button class="btn sm" data-free="${p.id}">미과금</button></div></td></tr>`).join('')}</tbody></table></div>` : empty('정산 대기 건이 없습니다.')}</div>
    <div class="card"><div class="card-head"><h2>모델별 실제 비용 (최근 ${r.days}일)</h2></div>${r.by_model.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>공급자</th><th>모델</th><th>건수</th><th>금액</th></tr></thead><tbody>${r.by_model.map((m) => `<tr><td>${esc(m.provider)}</td><td class="mono">${esc(m.model_id)}</td><td>${n(m.n)}</td><td>${won(m.krw)}</td></tr>`).join('')}</tbody></table></div>` : empty('데이터 없음')}</div>
    <div class="card"><div class="card-head"><h2>월간 고정비 기록</h2></div><form class="row" id="fx"><input class="input" id="fp" placeholder="항목 (예: 서버)" style="width:140px"><input class="input" id="fk" type="number" placeholder="금액(원)" style="width:120px"><input class="input" id="fn" placeholder="메모" style="flex:1;min-width:120px"><button class="btn">기록</button></form></div>`;
  const recon = async (idv, body) => { try { await api.post(`/admin/media/billing/${idv}/reconcile`, body); toast('정산했습니다.'); billing(pane); } catch (x) { toast(x.message, 'bad'); } };
  pane.querySelectorAll('[data-charge]').forEach((b) => { b.onclick = () => recon(b.dataset.charge, { charged: true, actual_krw: Number(pane.querySelector(`[data-amt="${b.dataset.charge}"]`).value) }); });
  pane.querySelectorAll('[data-free]').forEach((b) => { b.onclick = () => recon(b.dataset.free, { charged: false }); });
  pane.querySelector('#fx').onsubmit = async (e) => { e.preventDefault(); await api.post('/admin/media/billing/fixed', { provider: pane.querySelector('#fp').value, krw: Number(pane.querySelector('#fk').value), note: pane.querySelector('#fn').value }); billing(pane); };
}

async function ai(pane) {
  const { settings: s, templates } = await api.get('/admin/settings');
  const b = s.budget;
  const pr = s.production;
  const models = s.models;
  const usd = (m) => (m / 1e6).toFixed(4);
  const TIER = { value: '가성비', balanced: '밸런스', quality: '고품질' };
  const tierBadge = (t) => (t ? `<span class="badge ${t === 'quality' ? 'brand' : t === 'balanced' ? 'warn' : 'ok'}" style="margin-left:6px">${TIER[t]}${t === 'balanced' ? ' · 추천' : ''}</span>` : '');
  const tierSuffix = (t) => (t ? ` (${TIER[t]})` : '');
  pane.innerHTML = `
    <div class="alert warn" style="margin-bottom:14px"><b>가격 확인 전에는 유료 호출이 차단됩니다.</b>각 모델의 현재 공식 단가를 fal.ai / Google 문서에서 확인한 뒤 “가격 확인됨”으로 저장하세요. 기존 문서의 단가를 현재 단가로 가정하지 않습니다.</div>
    <div id="falStatus"></div>
    <div class="card"><div class="card-head"><div><h2>모델 가격·활성화</h2><div class="hint">가성비·고품질 표시는 비용 대비 결과 기준의 추천이에요.</div></div></div>
      <div class="model-list">
      ${[...Object.entries(models.image).map(([k, v]) => ['image', k, v]), ...Object.entries(models.video).map(([k, v]) => ['video', k, v])].map(([kind, k, v]) => `<div class="model-row" data-m="${esc(k)}" data-kind="${kind}">
        <div class="model-name"><b>${esc(v.label)}</b>${tierBadge(v.tier)}
          <div class="mono faint" style="word-break:break-all">${esc(k)}</div>${kind === 'video' ? `<div class="hint">영상 · ${v.frame_choices ? `${v.fps}fps 프레임 ${v.frame_choices.join('/')}` : `길이 ${(v.duration_choices || []).join('/')}초`} · ${v.input_style === 'first_last' ? (v.end_frame_optional ? '이미지에서 시작 · 처음·끝 장면 지정도 가능' : '처음·끝 장면 지정(변화 과정 시연)') : '이미지에서 시작'}${v.clip_auto === false ? ' · <b>시연 영상 자동 선택 제외</b>(품질이 낮아 직접 고를 때만)' : v.clip_rank === 1 ? ' · 시연 영상 기본' : ''}</div>` : ''}${v.retired ? `<div class="alert warn" style="margin-top:6px;padding:6px 8px">사용 중지: ${esc(v.retired)}</div>` : ''}</div>
        <div class="model-ctrl">
          <label class="model-price"><span class="hint">단가 USD / ${v.billing_unit === 'second' ? '초' : '장'}</span><input class="input" data-price type="number" step="0.0001" min="0" value="${usd(v.usd_per_unit_micros)}"></label>
          <div class="model-state">${v.pricing_verified ? '<span class="badge ok">가격 확인됨</span>' : '<span class="badge warn">미확인</span>'}<div class="hint">${esc(v.pricing_version || '')}</div></div>
          <label class="row hint" style="gap:6px"><input type="checkbox" data-enabled ${v.enabled ? 'checked' : ''}>활성</label>
          <button class="btn sm" data-verify>확인·저장</button>
        </div></div>`).join('')}
      </div></div>
    <div class="grid grid-2">
      <div class="card"><div class="card-head"><h2>예산 정책</h2></div><form class="stack" id="bf">
        <div class="field"><label>제작 1건당 최대 제작비 (원, 최대 1000)</label><input class="input" name="video_cap_krw" type="number" min="1" max="1000" value="${b.video_cap_krw}"></div>
        <div class="field"><label>시연 영상 1개 상한 (원, 0 = 스레드 남은 한도 안에서만, 최대 1000)</label><input class="input" name="clip_cap_krw" type="number" min="0" max="1000" value="${b.clip_cap_krw || 0}">
          <div class="hint">0보다 크게 정하면 시연 영상(시작 장면 포함)은 스레드 한도와 따로 이 금액 안에서 만들어요.</div></div>
        <div class="grid grid-2"><div class="field"><label>기준 환율 (원/USD)</label><input class="input" name="usd_krw_rate" type="number" value="${b.usd_krw_rate}"></div>
          <div class="field"><label>실제 결제 예상 환율</label><input class="input" name="usd_krw_rate_actual" type="number" value="${b.usd_krw_rate_actual}"></div></div>
        <div class="grid grid-2"><div class="field"><label>가격 변동 예비비 (%)</label><input class="input" name="contingency_pct" type="number" step="0.1" value="${b.contingency_bps / 100}"></div>
          <div class="field"><label>세금·결제 수수료 (%)</label><input class="input" name="fees_pct" type="number" step="0.1" value="${b.fees_bps / 100}"></div></div>
        <div class="grid grid-3"><div class="field"><label>Gemini 1회 (원)</label><input class="input" name="gemini_call_krw" type="number" value="${b.gemini_call_krw}"></div>
          <div class="field"><label>편집 (원)</label><input class="input" name="ffmpeg_job_krw" type="number" value="${b.ffmpeg_job_krw}"></div>
          <div class="field"><label>저장 (원)</label><input class="input" name="storage_job_krw" type="number" value="${b.storage_job_krw}"></div></div>
        <label class="row hint"><input type="checkbox" name="gemini_cost_verified" ${b.gemini_cost_verified ? 'checked' : ''}>Gemini 호출 비용 추정치를 확인했습니다</label>
        <button class="btn primary">예산 정책 저장</button></form></div>
      <div class="card"><div class="card-head"><h2>제작 기본값·검수</h2></div><form class="stack" id="pf">
        <div class="grid grid-2"><div class="field"><label>기본 AI 이미지 수</label><input class="input" name="default_image_count" type="number" min="1" max="4" value="${pr.default_image_count}"></div>
          <div class="field"><label>합격 점수 (기본 85)</label><input class="input" name="qa_pass_score" type="number" min="50" max="100" value="${pr.qa_pass_score}"></div></div>
        
        <div class="field"><label>기본 이미지 모델</label><select class="input" name="default_image_model">${Object.entries(models.image).map(([k, v]) => `<option value="${esc(k)}" ${models.default_image_model === k ? 'selected' : ''}>${esc(v.label)}${tierSuffix(v.tier)} · $${usd(v.usd_per_unit_micros)}/장</option>`).join('')}</select></div>
        <div class="field"><label>Gemini 분석 모델</label><select class="input" name="gemini_text_model" id="gemSel"><option value="${esc(models.gemini_text_model)}">불러오는 중…</option></select><div class="hint" id="gemHint">연결된 Gemini 키로 사용 가능한 모델을 조회해요.</div></div>
        <div class="grid grid-3">
          <div class="field"><label>글 작성 모델</label><select class="input" name="writer_provider">${[['auto', '자동 (Claude 연결 시 Claude)'], ['claude', 'Claude만'], ['gemini', 'Gemini만']].map(([k, l]) => `<option value="${k}" ${models.writer_provider === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
          <div class="field"><label>Claude 글 작성 모델</label><select class="input" name="claude_writer_model" id="claudeSel"><option value="${esc(models.claude_writer_model)}">${esc(models.claude_writer_model)}</option></select></div>
          <div class="field"><label>Claude 사고 수준</label><select class="input" name="claude_effort">${[['low', '낮음 (권장·저렴)'], ['medium', '보통'], ['high', '높음 (비쌈)']].map(([k, l]) => `<option value="${k}" ${models.claude_effort === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        </div>
        <label class="row hint"><input type="checkbox" name="feature_ai_image" ${pr.feature_ai_image ? 'checked' : ''}>AI 실사 이미지 기능 활성화</label>
        <label class="row hint"><input type="checkbox" name="feature_ai_clip" ${pr.feature_ai_clip ? 'checked' : ''}>AI 시연 영상 (고른 이미지로 3~6초, 직접 눌러서 만들 때만)</label>
        <label class="row hint"><input type="checkbox" name="operator_review_required" ${pr.operator_review_required ? 'checked' : ''}>신규 모델 도입 초기: AI 결과물은 사람이 확인 후 사용</label>
        <button class="btn primary">저장</button></form></div>
    </div>
    <div class="card"><div class="card-head"><h2>촬영 템플릿</h2></div><div class="table-wrap"><table class="table"><thead><tr><th>템플릿</th><th>위험도</th><th>실제영상 우선</th><th>버전</th><th>활성</th><th></th></tr></thead><tbody>
      ${templates.map((t) => `<tr><td><b>${esc(t.name)}</b><div class="mono faint">${esc(t.id)}</div></td><td>${esc(t.risk_level)}</td><td>${t.prefers_real_video ? '예' : ''}</td><td>v${t.template_version}</td><td>${t.enabled ? '<span class="badge ok">활성</span>' : '<span class="badge">비활성</span>'}</td><td><button class="btn sm" data-tpl="${esc(t.id)}">편집</button></td></tr>`).join('')}
    </tbody></table></div><button class="btn sm" data-tpl="" style="margin-top:10px">새 템플릿</button></div>`;

  api.get('/admin/models/fal-status').then((st) => {
    const box = pane.querySelector('#falStatus');
    if (!box) return;
    box.innerHTML = st.exhausted
      ? `<div class="alert warn" style="margin-bottom:14px"><b>fal.ai 크레딧 소진 감지 · ${esc(new Date(st.exhausted.at).toLocaleString('ko-KR'))}</b>AI 이미지는 Gemini(${esc(st.effective)})로 자동 전환되어 만들고 있어요. AI 영상은 충전 전까지 만들 수 없어요. 24시간 뒤 fal.ai를 다시 시도해요.<div style="margin-top:8px"><button class="btn sm" id="falReset">fal.ai 충전함 · 다시 사용</button></div></div>`
      : `<div class="alert info" style="margin-bottom:14px">AI 이미지는 <b>fal.ai</b>를 먼저 쓰고, 크레딧이 떨어지면 <b>Gemini 이미지</b>로 자동 전환해요. (Gemini 이미지 단가도 “확인·저장”이 필요해요)</div>`;
    box.querySelector('#falReset')?.addEventListener('click', async () => { await api.post('/admin/models/fal-reset', {}); toast('fal.ai를 다시 먼저 사용해요.'); ai(pane); });
  }).catch(() => {});
  api.get('/admin/models/choices').then(({ gemini: g, claude: c }) => {
    const gs = pane.querySelector('#gemSel');
    if (gs) {
      gs.innerHTML = g.items.map((x) => `<option value="${esc(x.id)}" ${x.id === g.current ? 'selected' : ''}>${esc(x.id)}${tierSuffix(x.tier)}${x.unavailable ? ' · 사용 불가(종료됨)' : ''}</option>`).join('');
      pane.querySelector('#gemHint').textContent = g.error ? `모델 목록을 불러오지 못했어요: ${g.error}` : '가성비 = 최신 경량(Flash-Lite), 고품질 = 최신 Flash. 종료된 모델은 자동으로 가성비 모델로 바뀌어요.';
    }
    const cs = pane.querySelector('#claudeSel');
    if (cs) cs.innerHTML = c.items.map((x) => `<option value="${esc(x.id)}" ${x.id === c.current ? 'selected' : ''}>${esc(x.label)}${tierSuffix(x.tier)} · ${esc(x.price)}</option>`).join('');
  }).catch(() => {});
  pane.querySelectorAll('[data-verify]').forEach((btn) => {
    btn.onclick = () => busy(btn, async () => {
      const tr = btn.closest('[data-m]');
      const kind = tr.dataset.kind;
      const id = tr.dataset.m;
      await api.post('/admin/media/pricing', { kind, model_id: id, usd_per_unit_micros: Math.round(Number(tr.querySelector('[data-price]').value) * 1e6), verified: true });
      await api.post('/admin/media/settings', { models: { [kind]: { [id]: { enabled: tr.querySelector('[data-enabled]').checked } } } });
      toast('가격을 확인·저장했습니다.');
      ai(pane);
    });
  });
  pane.querySelector('#bf').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      await api.post('/admin/media/settings', { budget: {
        video_cap_krw: Number(f.video_cap_krw), clip_cap_krw: Number(f.clip_cap_krw) || 0, usd_krw_rate: Number(f.usd_krw_rate), usd_krw_rate_actual: Number(f.usd_krw_rate_actual) || 0,
        contingency_bps: Math.round(Number(f.contingency_pct) * 100), fees_bps: Math.round(Number(f.fees_pct) * 100), gemini_call_krw: Number(f.gemini_call_krw),
        ffmpeg_job_krw: Number(f.ffmpeg_job_krw), storage_job_krw: Number(f.storage_job_krw), gemini_cost_verified: !!f.gemini_cost_verified,
      } });
      toast('예산 정책을 저장했습니다. (1000원 초과 설정은 허용되지 않습니다)');
      ai(pane);
    } catch (x) { toast(x.message, 'bad'); }
  };
  pane.querySelector('#pf').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    await api.post('/admin/media/settings', {
      production: { default_image_count: Number(f.default_image_count), qa_pass_score: Number(f.qa_pass_score), feature_ai_image: !!f.feature_ai_image, feature_ai_video: false, feature_ai_clip: !!f.feature_ai_clip, default_ai_video: false, operator_review_required: !!f.operator_review_required },
      models: { default_image_model: f.default_image_model, gemini_text_model: f.gemini_text_model, writer_provider: f.writer_provider, claude_writer_model: f.claude_writer_model, claude_effort: f.claude_effort },
    });
    toast('저장했습니다.');
  };
  pane.querySelectorAll('[data-tpl]').forEach((btn) => {
    btn.onclick = () => {
      const t = templates.find((x) => x.id === btn.dataset.tpl) || { id: '', name: '', prompt: '', video_prompt: '', risk_level: 'low', default_duration: 5, enabled: true, allowed_actions: [], prohibited_actions: [], hands: true, prefers_real_video: false };
      const m = modal(`<h2 style="margin-bottom:12px">${t.id ? '템플릿 편집' : '새 템플릿'}</h2><form class="stack" id="tf">
        <div class="grid grid-2"><div class="field"><label>ID (영문 소문자)</label><input class="input" name="id" value="${esc(t.id)}" ${t.id ? 'readonly' : ''} required></div><div class="field"><label>이름</label><input class="input" name="name" value="${esc(t.name)}" required></div></div>
        <div class="field"><label>기준 이미지 프롬프트</label><textarea class="input" name="prompt">${esc(t.prompt)}</textarea></div>
        <div class="field"><label>영상 생성 프롬프트</label><textarea class="input" name="video_prompt">${esc(t.video_prompt)}</textarea></div>
        <div class="field"><label>추천 동작 (줄바꿈)</label><textarea class="input" name="allowed" style="min-height:70px">${esc(t.allowed_actions.join('\n'))}</textarea></div>
        <div class="field"><label>금지 동작 (줄바꿈)</label><textarea class="input" name="prohibited" style="min-height:70px">${esc(t.prohibited_actions.join('\n'))}</textarea></div>
        <div class="grid grid-3"><div class="field"><label>위험도</label><select class="input" name="risk_level">${['low', 'medium', 'high', 'very_high'].map((r) => `<option ${t.risk_level === r ? 'selected' : ''}>${r}</option>`).join('')}</select></div>
          <div class="field"><label>기본 길이(초)</label><input class="input" name="default_duration" type="number" value="${t.default_duration}"></div>
          <div class="stack" style="gap:4px;justify-content:end"><label class="row hint"><input type="checkbox" name="prefers_real_video" ${t.prefers_real_video ? 'checked' : ''}>실제 영상 우선</label><label class="row hint"><input type="checkbox" name="hands" ${t.hands ? 'checked' : ''}>손 등장</label><label class="row hint"><input type="checkbox" name="enabled" ${t.enabled ? 'checked' : ''}>활성</label></div></div>
        <div id="te"></div><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>닫기</button><button class="btn primary">저장 (버전 증가)</button></div></form>`, { wide: true });
      m.el.querySelector('#tf').onsubmit = async (e) => {
        e.preventDefault();
        const f = Object.fromEntries(new FormData(e.target));
        try {
          await api.post('/admin/templates', { id: f.id, name: f.name, prompt: f.prompt, video_prompt: f.video_prompt, risk_level: f.risk_level, default_duration: Number(f.default_duration),
            allowed_actions: f.allowed.split('\n').map((x) => x.trim()).filter(Boolean), prohibited_actions: f.prohibited.split('\n').map((x) => x.trim()).filter(Boolean),
            prefers_real_video: !!f.prefers_real_video, hands: !!f.hands, enabled: !!f.enabled, category: t.category || [], camera_config: t.camera_config || {}, lighting_config: t.lighting_config || {}, background_config: t.background_config || {} });
          m.close(); toast('템플릿을 저장했습니다.'); ai(pane);
        } catch (x) { m.el.querySelector('#te').innerHTML = errorBox(x); }
      };
    };
  });
}

async function collect(pane) {
  const { settings: s } = await api.get('/admin/settings');
  const c = s.collection;
  const ep = s.endpoints;
  pane.innerHTML = `<div class="grid grid-2">
    <div class="card"><div class="card-head"><h2>인기 게시물 기준</h2></div><form class="stack" id="cf">
      <div class="field"><label>검색 키워드 (줄바꿈) — 계정이 아니라 게시물 단위로 수집</label><textarea class="input" name="keywords">${esc(c.keywords.join('\n'))}</textarea></div>
      <div class="grid grid-2"><div class="field"><label>수집 기간 (일)</label><input class="input" name="days" type="number" min="1" max="30" value="${c.days}"></div>
        <div class="field"><label>키워드당 페이지</label><input class="input" name="max_pages_per_keyword" type="number" min="1" max="10" value="${c.max_pages_per_keyword}"></div></div>
        <div class="field"><label>자동 수집 주기 (시간, 0 = 끔)</label><input class="input" name="auto_interval_hours" type="number" min="0" max="168" value="${c.auto_interval_hours ?? 12}"><div class="hint">TikHub 요청 비용이 수집 횟수만큼 들어요. 1회 수집 = 키워드 수 × 페이지 수 요청.</div></div>
      <div class="grid grid-3"><div class="field"><label>최소 좋아요</label><input class="input" name="min_likes" type="number" min="0" value="${c.min_likes}"></div>
        <div class="field"><label>최소 댓글</label><input class="input" name="min_replies" type="number" min="0" value="${c.min_replies}"></div>
        <div class="field"><label>최소 리포스트</label><input class="input" name="min_reposts" type="number" min="0" value="${c.min_reposts}"></div></div>
      <div class="field"><label>제외 키워드</label><input class="input" name="exclude_terms" value="${esc(c.exclude_terms.join(', '))}"></div>
      <div class="field"><label>쇼핑 게시물 신호 단어</label><textarea class="input" name="shopping_terms" style="min-height:80px">${esc(c.shopping_terms.join(', '))}</textarea></div>
      <button class="btn primary">저장</button></form></div>
    <div class="card"><div class="card-head"><h2>공급자 엔드포인트</h2><span class="hint">API 문서 변경 시 여기서 수정 (400/404 오류 대응)</span></div><form class="stack" id="ef">
      ${Object.entries(ep).map(([k, v]) => `<div class="field"><label class="mono">${esc(k)}</label><input class="input mono" name="${esc(k)}" value="${esc(v)}"></div>`).join('')}
      <button class="btn primary">저장</button></form></div></div>`;
  const split = (v) => v.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
  pane.querySelector('#cf').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    await api.post('/admin/media/settings', { collection: { keywords: split(f.keywords), days: Number(f.days), max_pages_per_keyword: Number(f.max_pages_per_keyword), auto_interval_hours: Math.max(0, Number(f.auto_interval_hours) || 0), min_likes: Number(f.min_likes), min_replies: Number(f.min_replies), min_reposts: Number(f.min_reposts), exclude_terms: split(f.exclude_terms), shopping_terms: split(f.shopping_terms) } });
    toast('수집 기준을 저장했습니다.');
  };
  pane.querySelector('#ef').onsubmit = async (e) => {
    e.preventDefault();
    await api.post('/admin/media/settings', { endpoints: Object.fromEntries(new FormData(e.target)) });
    toast('엔드포인트를 저장했습니다.');
  };
}

async function bgm(pane) {
  const r = await api.get('/admin/bgm');
  const s = r.settings;
  const moodOpts = (sel) => r.moods.map((m) => `<option value="${m.id}" ${sel === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('');
  pane.innerHTML = `
    <div class="grid grid-2">
      <div class="card"><div class="card-head"><h2>BGM 자동 삽입</h2><span class="hint">스레드·인스타그램·페이스북 공통 영상</span></div>
        <form class="stack" id="bgf">
          <label class="row hint" style="gap:8px"><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}>영상에 BGM 자동 삽입 — 상품·영상 분위기에 맞는 곡 1개를 골라 넣어요</label>
          <div class="grid grid-2">
            <div class="field"><label>기본 볼륨 (0.05~1)</label><input class="input" name="volume" type="number" step="0.05" min="0.05" max="1" value="${s.volume}"><div class="hint">0.25~0.35가 원래 소리를 덮지 않아요.</div></div>
            <div class="field"><label>끝 페이드아웃 (초)</label><input class="input" name="fade_out_seconds" type="number" step="0.5" min="0" max="5" value="${s.fade_out_seconds}"><div class="hint">0 = 페이드 없이 끝까지</div></div>
          </div>
          <button class="btn primary">저장</button></form>
        <div class="hint" style="margin-top:10px">등록된 곡이 0개거나 다 꺼 두면 원래 소리만 나가요. 원래 소리가 있는 영상은 그 위에 BGM 이 섞이고, 예약에서 '무음'을 체크하면 BGM 도 없이 무음으로 나가요. 영상은 다시 인코딩하지 않고 소리만 넣어요.</div>
      </div>
      <div class="card"><div class="card-head"><h2>BGM 올리기</h2><span class="hint">MP3·M4A·WAV·OGG · ${Math.round((r.max_bytes || 0) / 1048576)}MB 이하</span></div>
        <form class="stack" id="bgu">
          <div class="field"><label>분위기 (여러 개 고르면 같은 분위기로)</label><select class="input" name="mood">${moodOpts('bright')}</select></div>
          <div class="field"><label>파일</label><input class="input" type="file" name="files" accept="audio/mpeg,audio/mp4,audio/wav,audio/ogg,.mp3,.m4a,.wav,.ogg" multiple></div>
          <button class="btn primary">올리기</button><div id="bguMsg" class="hint"></div></form>
        <div class="hint" style="margin-top:8px">무료 상업용(로열티 프리) 음원만 올려 주세요. 곡마다 출처·라이선스를 적어 두면 나중에 확인할 수 있어요.</div>
      </div>
    </div>
    <div class="card"><div class="card-head"><h2>등록된 BGM ${r.items.length ? `<span class="badge">${r.items.length}곡</span>` : ''}</h2><span class="hint">제목·분위기는 바로 고칠 수 있어요. 들어 보려면 재생을 누르세요.</span></div>
      ${r.items.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>제목</th><th>분위기</th><th>길이</th><th>사용</th><th>출처·라이선스</th><th>미리듣기</th><th>쓰임</th><th></th></tr></thead><tbody>
        ${r.items.map((t) => `<tr data-t="${t.id}">
          <td><input class="input" data-k="title" value="${esc(t.title)}" style="min-width:150px"><div class="hint">${esc(t.filename || '')}</div></td>
          <td><select class="input" data-k="mood" style="min-height:34px">${moodOpts(t.mood)}</select></td>
          <td class="num">${esc(t.duration_text || '—')}<div class="hint">${t.size_bytes ? `${(t.size_bytes / 1048576).toFixed(1)}MB` : ''}</div></td>
          <td><label class="row hint" style="gap:6px"><input type="checkbox" data-k="enabled" ${t.enabled ? 'checked' : ''}>사용</label></td>
          <td><input class="input" data-k="license_note" value="${esc(t.license_note || '')}" placeholder="출처·라이선스" style="min-width:130px"></td>
          <td><audio controls preload="none" src="${esc(t.url)}" style="height:32px;width:210px"></audio></td>
          <td class="num">${n(t.used_count || 0)}회<div class="hint">${t.last_used_at ? dt(t.last_used_at) : ''}</div></td>
          <td><button class="btn sm danger" data-del>삭제</button></td></tr>`).join('')}
      </tbody></table></div>` : empty('아직 올린 BGM 이 없습니다. 위에서 무료 상업용 음원을 올려 주세요.')}</div>`;

  pane.querySelector('#bgf').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      await api.post('/admin/media/settings', { bgm: { enabled: !!f.enabled, volume: Number(f.volume), fade_out_seconds: Number(f.fade_out_seconds) } });
      toast('BGM 설정을 저장했습니다.');
      bgm(pane);
    } catch (x) { toast(x.message, 'bad'); }
  };
  pane.querySelector('#bgu').onsubmit = async (e) => {
    e.preventDefault();
    const form = e.target;
    const files = [...(form.querySelector('input[type=file]').files || [])];
    const mood = new FormData(form).get('mood');
    if (!files.length) { toast('BGM 파일을 고르세요.', 'bad'); return; }
    const msg = pane.querySelector('#bguMsg');
    let ok = 0;
    const errs = [];
    for (let i = 0; i < files.length; i++) {
      msg.textContent = `${files[i].name} 올리는 중… (${i + 1}/${files.length})`;
      try { await api.upload(`/admin/bgm?mood=${encodeURIComponent(mood)}&filename=${encodeURIComponent(files[i].name)}`, files[i]); ok++; } catch (x) { errs.push(`${files[i].name}: ${x.message}`); }
    }
    toast(ok ? `BGM ${ok}곡을 올렸어요.${errs.length ? ` (실패 ${errs.length}건)` : ''}` : 'BGM 을 올리지 못했어요.', ok ? '' : 'bad');
    if (errs.length) toast(errs.slice(0, 3).join(' / '), 'bad', { ms: 8000 });
    bgm(pane);
  };
  pane.querySelectorAll('tr[data-t]').forEach((tr) => {
    const id = tr.dataset.t;
    const save = async (body, btn) => {
      try {
        const run = async () => { await api.patch(`/admin/bgm/${id}`, body); toast('BGM 정보를 바꿨어요.'); };
        if (btn) await busy(btn, run); else await run();
      } catch (x) { toast(x.message, 'bad'); }
    };
    const title = tr.querySelector('[data-k=title]');
    title.onchange = () => save({ title: title.value });
    tr.querySelector('[data-k=mood]').onchange = (e) => save({ mood: e.target.value });
    tr.querySelector('[data-k=enabled]').onchange = (e) => save({ enabled: e.target.checked });
    const note = tr.querySelector('[data-k=license_note]');
    note.onchange = () => save({ license_note: note.value });
    tr.querySelector('[data-del]').onclick = async (e) => {
      if (!(await confirmBox(`"${title.value}" BGM 을 지울까요?\n이미 만든 영상에 들어간 소리는 그대로 남아요.`, { ok: '지우기', danger: true }))) return;
      try { await api.del(`/admin/bgm/${id}`); toast('BGM 을 지웠어요.'); bgm(pane); } catch (x) { toast(x.message, 'bad'); }
    };
  });
}

async function resets(pane) {
  const { items } = await api.get('/admin/password-resets');
  pane.innerHTML = `<div class="card"><div class="card-head"><h2>비밀번호 재설정 요청</h2><span class="hint">메일 서버 미연동 상태: 본인 확인 후 일회용 링크(30분)를 직접 전달하세요.</span></div>
    ${items.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>회원</th><th>요청</th><th>만료</th><th></th></tr></thead><tbody>${items.map((r) => `<tr><td>${esc(r.email)}</td><td class="num">${dt(r.created_at)}</td><td class="num">${dt(r.expires_at)}</td><td><button class="btn sm" data-link="${r.id}">링크 보기</button>${r.delivered_at ? ' <span class="badge">전달됨</span>' : ''}</td></tr>`).join('')}</tbody></table></div>` : empty('대기 중인 요청이 없습니다.')}</div>`;
  pane.querySelectorAll('[data-link]').forEach((b) => {
    b.onclick = async () => {
      try { const r = await api.post(`/admin/password-resets/${b.dataset.link}/link`); modal(`<h2 style="margin-bottom:8px">일회용 재설정 링크</h2><p class="hint">만료 ${dt(r.expires_at)} · 본인 확인 후 전달하세요.</p><input class="input mono" value="${esc(r.link)}" readonly onclick="this.select()"><div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>닫기</button></div>`); } catch (x) { toast(x.message, 'bad'); }
    };
  });
}
