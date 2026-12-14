import { api, esc, dt, errorBox, busy, toast, empty, confirmBox } from '../core.js';

const MODE_LABEL = { review: '검토 후 등록 (추천)', auto: '자동 등록' };
const CAT_LABEL = { question: '추천·질문', pain: '불편·고민', interest: '관심사', other: '기타' };
const STATUS_LABEL = { drafted: '초안', approved: '승인됨', posted: '등록 완료', skipped: '건너뜀', failed: '실패', new: '분석 중' };
const STATUS_CLASS = { approved: 'brand', posted: 'ok', failed: 'bad', drafted: 'warn' };
const hours = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const pad = (n) => String(n).padStart(2, '0');

export async function render({ el, setTitle }) {
  setTitle('잠재고객 소통');
  let data = null;
  const lists = new Map(); // accountId → items
  const open = new Set(); // 펼친 계정 설정

  async function load() {
    data = await api.get('/engage');
    await Promise.all(data.accounts.map(async (a) => { lists.set(a.account.id, (await api.get(`/engage/${a.account.id}/items`)).items); }));
    draw();
  }

  function draw() {
    const L = data.limits;
    el.innerHTML = `
      <div class="page-head"><div><h1>잠재고객 소통</h1>
        <p>생활 속 고민이나 추천을 구하는 평범한 사용자의 게시물을 찾아, 글에 맞는 짧은 댓글을 만들어 드려요. 켜 두면 한도 안에서 천천히 소통해요.</p></div></div>
      <div class="alert info" style="margin-bottom:14px">
        <b>안전하게 쓰기 위한 약속</b>
        <ul style="margin:6px 0 0">
          <li><b style="display:inline">댓글만 자동</b>으로 달아요. 맞팔·좋아요는 Threads 공식 API에 기능이 없고 비공식 방식은 계정이 제한될 수 있어 자동으로 하지 않아요. 대신 글쓴이 프로필·게시물 링크를 목록으로 보여 드리니 직접 눌러 주세요.</li>
          <li>하루 댓글은 공식 답글 한도(${L.reply_per_24h.toLocaleString()}개로 알려진 값)의 <b style="display:inline">${Math.round(L.safe_ratio * 100)}%인 ${L.ceiling}개를 절대 넘지 않아요</b>. 기본은 ${L.default_daily}개로 훨씬 적고, 댓글 사이에 최소 ${L.min_gap_min}분 이상 간격을 둬요. 한도 숫자는 문서로 다시 확인하지 못한 값이라 운영하며 조정해 주세요.</li>
          <li>상품·링크·광고·팔로우 요청·"써봤다" 같은 지어낸 체험담이 든 댓글, 같은 말 반복은 걸러요. 오류나 한도 신호가 오면 24시간 멈춰요.</li>
          <li>처음에는 <b style="display:inline">검토 후 등록</b>으로 써 보길 권해요. 댓글을 직접 읽고 고치거나 승인한 것만 올라가요.</li>
        </ul></div>
      ${!data.accounts.length ? '<div class="alert warn"><b>연결된 Threads 계정이 없어요.</b><a href="#/connections">API 연결 → Threads 계정에서 추가하기 →</a></div>' : ''}
      <div class="stack" style="gap:16px">${data.accounts.map(accountCard).join('')}</div>`;
    el.querySelectorAll('[data-acc]').forEach(bindAccount);
  }

  function accountCard(a) {
    const s = a.settings; const u = a.usage; const id = a.account.id; const items = lists.get(id) || [];
    const official = a.source === 'threads';
    const paused = !!s.paused_until;
    const showForm = open.has(id);
    return `<div class="card" data-acc="${id}">
      <div class="card-head"><div class="row" style="gap:8px;flex-wrap:wrap"><h2 style="margin:0">${esc(a.account.display)}</h2>
        ${paused ? '<span class="badge bad">일시 정지</span>' : s.enabled ? '<span class="badge ok">켜짐</span>' : '<span class="badge">꺼짐</span>'}
        <span class="badge ${official ? 'brand' : ''}" title="${official ? '공식 키워드 검색으로 찾은 글에는 바로 댓글을 등록할 수 있어요.' : 'Threads 공식 키워드 검색 권한이 없어 TikHub 로 찾아요. 이 경우 댓글은 직접 남기고 "등록함"을 눌러요.'}">${official ? '공식 검색 · 자동 등록 가능' : 'TikHub 검색 · 직접 등록'}</span></div>
        <div class="row" style="gap:6px"><button type="button" class="btn sm" data-a="settings">${showForm ? '설정 닫기' : '설정'}</button>
          <button type="button" class="btn sm ${s.enabled ? '' : 'primary'}" data-a="toggle">${s.enabled ? '끄기' : '켜기'}</button></div></div>
      <div class="hint" style="margin:0 0 8px">최근 24시간 <b>${u.posted_24h} / ${u.effective_daily}</b>개 등록 · 오늘 ${u.posted_today}개 · 오늘 찾기 ${s.finds_today} / ${a.find_limit}회 · ${MODE_LABEL[s.mode]}${s.enabled ? ` · 활동 시간 ${pad(s.start_hour)}~${pad(s.end_hour)}시` : ''}</div>
      ${paused ? `<div class="alert bad" style="margin-bottom:10px"><b>안전을 위해 잠시 멈췄어요 (${esc(s.pause_reason || '오류')}).</b>${dt(s.paused_until)} 까지 멈춰 있어요. 원인을 확인했다면 바로 다시 시작할 수 있어요.
        <div style="margin-top:8px"><button type="button" class="btn sm primary" data-a="resume">다시 시작</button></div></div>` : ''}
      ${showForm ? settingsForm(a) : ''}
      <div class="row" style="gap:6px;margin:6px 0 10px;flex-wrap:wrap">
        <button type="button" class="btn sm primary" data-a="find" data-busy="찾는 중…">지금 게시물 찾기</button>
        <span class="faint" style="font-size:12.5px">대기 ${a.counts.drafted + a.counts.approved}개 · 등록 ${a.counts.posted}개 · 건너뜀 ${a.counts.skipped}개${a.counts.failed ? ` · 실패 ${a.counts.failed}개` : ''}</span></div>
      <div class="fout"></div>
      ${items.length ? `<div class="stack" style="gap:10px">${items.map((it) => itemCard(it, a)).join('')}</div>` : empty('아직 찾은 게시물이 없어요.', '"지금 게시물 찾기"를 누르거나 켜 두면 알아서 찾아요.')}
    </div>`;
  }

  function settingsForm(a) {
    const s = a.settings; const L = data.limits;
    return `<form class="stack" style="gap:10px;margin:0 0 12px;padding:12px;border:1px solid var(--line);border-radius:var(--radius-sm)">
      <div class="grid grid-2">
        <div class="field"><label>등록 방식</label><select class="input" name="mode">${Object.entries(MODE_LABEL).map(([k, l]) => `<option value="${k}" ${s.mode === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
          <div class="hint">자동 등록은 적합도 ${L.auto_min_fit}점 이상이고 검사를 통과한 댓글만, 공식 검색으로 찾은 글에만 올려요.</div></div>
        <div class="field"><label>하루 댓글 수 (24시간 기준)</label><input class="input" type="number" name="daily_comments" min="1" max="${L.ceiling}" value="${s.daily_comments}">
          <div class="hint">최대 ${L.ceiling}개 (공식 한도의 ${Math.round(L.safe_ratio * 100)}%). 처음엔 10~15개를 권해요.</div></div>
      </div>
      <div class="grid grid-2">
        <div class="field"><label>활동 시간 (한국 시간)</label><div class="row" style="gap:6px;flex-wrap:nowrap">
          <select class="input" name="start_hour" style="min-width:0">${hours(0, 23).map((h) => `<option value="${h}" ${s.start_hour === h ? 'selected' : ''}>${pad(h)}시</option>`).join('')}</select><span>~</span>
          <select class="input" name="end_hour" style="min-width:0">${hours(1, 24).map((h) => `<option value="${h}" ${s.end_hour === h ? 'selected' : ''}>${pad(h)}시</option>`).join('')}</select></div></div>
        <div class="field"><label>댓글 말투</label><select class="input" name="tone">${Object.entries(data.tones).map(([k, l]) => `<option value="${k}" ${s.tone === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label>찾을 관심사 (쉼표로 구분, 최대 12개 · 비우면 기본 목록)</label>
        <textarea class="input" name="keywords" rows="2" placeholder="${esc(data.default_keywords.join(', '))}">${esc((s.keywords || []).join(', '))}</textarea></div>
      <div class="fout"></div>
      <div class="row" style="justify-content:flex-end"><button class="btn primary" data-busy="저장 중…">저장</button></div></form>`;
  }

  function itemCard(it, a) {
    const editable = ['drafted', 'approved', 'failed'].includes(it.status);
    const auto = it.can_auto_post;
    return `<div class="acc-row" data-item="${it.id}" style="flex-direction:column;align-items:stretch;gap:6px">
      <div class="row between" style="gap:8px;flex-wrap:wrap"><div class="row" style="gap:6px;flex-wrap:wrap"><b>${it.username ? `@${esc(it.username)}` : '글쓴이'}</b>
        ${it.fit != null ? `<span class="badge ${it.fit >= 70 ? 'ok' : ''}" title="구매 관심도·대화 적합도">적합도 ${it.fit}</span>` : ''}
        ${it.category ? `<span class="badge">${esc(CAT_LABEL[it.category] || it.category)}</span>` : ''}
        <span class="badge ${STATUS_CLASS[it.status] || ''}">${STATUS_LABEL[it.status] || it.status}${it.status === 'posted' && it.manual ? ' (직접)' : ''}</span></div>
        <span class="faint" style="font-size:12px">${dt(it.sent_at || it.post_time || it.created_at)}</span></div>
      <div style="font-size:13.5px;white-space:pre-wrap;color:var(--muted);display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden">${esc(it.text || '')}</div>
      ${it.reason ? `<div class="hint">${esc(it.reason)}</div>` : ''}
      ${editable ? `<textarea class="input" rows="3" maxlength="200" style="width:100%" aria-label="댓글">${esc(it.comment_text || '')}</textarea>`
        : it.comment_text ? `<div style="font-size:14px;white-space:pre-wrap">${esc(it.comment_text)}</div>` : ''}
      ${it.error ? `<div class="hint" style="color:var(--bad)">${it.status === 'failed' ? '등록 실패: ' : ''}${esc(it.error)}</div>` : ''}
      ${editable && !auto ? '<div class="hint">이 글은 공식 검색으로 찾은 글이 아니라 자동 등록은 안 돼요. 게시물을 열어 댓글을 직접 남기고 "등록함"을 눌러 주세요.</div>' : ''}
      <div class="row" style="gap:6px;flex-wrap:wrap">
        ${it.url ? `<a class="btn sm" href="${esc(it.url)}" target="_blank" rel="noopener">게시물 ↗</a>` : ''}
        ${it.profile_url ? `<a class="btn sm" href="${esc(it.profile_url)}" target="_blank" rel="noopener" title="프로필에서 직접 팔로우·좋아요를 눌러 주세요">프로필 ↗</a>` : ''}
        ${editable ? '<button type="button" class="btn sm" data-a="copy">복사</button>' : ''}
        ${editable ? `<button type="button" class="btn sm" data-a="approve">${it.status === 'approved' ? '수정 저장' : '승인'}</button>` : ''}
        ${editable && auto ? '<button type="button" class="btn sm primary" data-a="post" data-busy="등록 중…">지금 등록</button>' : ''}
        ${editable ? '<button type="button" class="btn sm" data-a="done">직접 남겼어요</button><button type="button" class="btn sm" data-a="regen" data-busy="쓰는 중…">다시 쓰기</button>' : ''}
        ${['drafted', 'approved', 'failed'].includes(it.status) ? '<span class="spacer"></span><button type="button" class="btn sm ghost danger" data-a="skip">건너뛰기</button>' : ''}
      </div><div class="iout"></div></div>`;
  }

  function bindAccount(card) {
    const id = Number(card.dataset.acc);
    const a = data.accounts.find((x) => x.account.id === id);
    const fout = card.querySelector('.fout');
    card.querySelectorAll(':scope > .card-head [data-a], :scope > [data-a], :scope > .alert [data-a], :scope > .row [data-a]').forEach((b) => {
      b.onclick = async () => {
        try {
          const k = b.dataset.a;
          if (k === 'settings') { if (open.has(id)) open.delete(id); else open.add(id); return draw(); }
          if (k === 'resume') { await api.post(`/engage/${id}/resume`); toast('다시 시작했어요.'); return load(); }
          if (k === 'toggle') {
            if (!a.settings.enabled) {
              const ok = await confirmBox(`켜면 ${a.settings.start_hour}~${a.settings.end_hour}시 사이에 하루 최대 ${a.usage.effective_daily}개까지 댓글을 ${a.settings.mode === 'auto' ? '자동으로 등록' : '만들어 두고 승인한 것만 등록'}해요.\n\n맞팔·좋아요는 자동으로 하지 않아요. 계속할까요?`, { ok: '켜기' });
              if (!ok) return;
            }
            await api.put(`/engage/${id}`, { enabled: !a.settings.enabled });
            toast(a.settings.enabled ? '껐어요.' : '켰어요. 곧 게시물을 찾기 시작해요.');
            return load();
          }
          if (k === 'find') return await busy(b, async () => {
            const r = await api.run(`/engage/${id}/find`);
            const res = r?.result || r;
            fout.innerHTML = res?.reason ? `<div class="alert warn">${esc(res.message || res.reason)}</div>`
              : `<div class="alert ok">${res.searched}개 키워드로 ${res.found}개를 봤고, 댓글 초안 ${res.drafted}개를 만들었어요.${res.cost_krw ? ` (AI 비용 약 ${res.cost_krw}원)` : ''}${res.errors?.length ? `<div class="hint">${esc(res.errors.join(' / '))}</div>` : ''}</div>`;
            await load();
          });
        } catch (x) { fout.innerHTML = errorBox(x); }
      };
    });
    const form = card.querySelector('form');
    if (form) {
      form.onsubmit = (e) => {
        e.preventDefault();
        const fd = new FormData(form);
        busy(e.submitter, async () => {
          try {
            await api.put(`/engage/${id}`, { mode: fd.get('mode'), daily_comments: Number(fd.get('daily_comments')), start_hour: Number(fd.get('start_hour')), end_hour: Number(fd.get('end_hour')),
              tone: fd.get('tone'), keywords: String(fd.get('keywords') || '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean) });
            open.delete(id); toast('저장했어요.'); load();
          } catch (x) { form.querySelector('.fout').innerHTML = errorBox(x); }
        });
      };
    }
    card.querySelectorAll('[data-item]').forEach((row) => {
      const itemId = Number(row.dataset.item);
      const out = row.querySelector('.iout');
      row.querySelectorAll('[data-a]').forEach((b) => {
        b.onclick = async () => {
          try {
            const k = b.dataset.a;
            const ta = row.querySelector('textarea');
            if (k === 'copy') { await navigator.clipboard?.writeText(ta?.value || ''); return toast('댓글을 복사했어요.'); }
            if (k === 'approve') { await api.post(`/engage/items/${itemId}/approve`, { comment_text: ta?.value }); toast('승인했어요. 한도 안에서 순서대로 등록돼요.'); return load(); }
            if (k === 'skip') { await api.post(`/engage/items/${itemId}/skip`); return load(); }
            if (k === 'done') { if (!(await confirmBox('Threads에서 이 댓글을 직접 남겼나요? 하루 한도 계산에 포함돼요.', { ok: '남겼어요' }))) return; await api.post(`/engage/items/${itemId}/done`); return load(); }
            if (k === 'regen') return await busy(b, async () => { await api.post(`/engage/items/${itemId}/regen`); toast('새 댓글을 썼어요.'); await load(); });
            if (k === 'post') {
              if (!(await confirmBox('이 댓글을 지금 Threads에 실제로 등록할까요?', { ok: '등록' }))) return;
              return await busy(b, async () => {
                if (ta && ta.value.trim() !== (lists.get(id).find((x) => x.id === itemId)?.comment_text || '')) await api.post(`/engage/items/${itemId}/approve`, { comment_text: ta.value });
                const r = await api.post(`/engage/items/${itemId}/post`);
                toast(r.posted ? '댓글을 등록했어요.' : '등록 준비 중이에요. 곧 다시 시도해요.');
                await load();
              });
            }
          } catch (x) { out.innerHTML = errorBox(x); }
        };
      });
    });
  }

  await load();
}
