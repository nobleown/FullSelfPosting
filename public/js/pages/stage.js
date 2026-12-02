// 작업 목록: 진행 중인 쇼핑 스레드를 단계별로 보여주고 이어서 작업
import { api, esc, ago, won, empty, statusBadge, icon, confirmBox, toast } from '../core.js';

const STEP = { match: ['match', '쿠팡 매칭'], assets: ['media', '이미지 선택'], produce: ['media', '이미지 선택'], edit: ['media', '이미지 선택'], write: ['write', '글 작성'], schedule: ['publish', '발행'], done: ['publish', '발행 완료'] };

const running = (p) => p.last_job && !p.last_job.terminal;

export async function render({ el, setTitle }) {
  setTitle('작업 목록');
  let timer = null;
  const load = async () => {
    clearTimeout(timer);
    const { items } = await api.get('/products');
    if (!el.isConnected) return;
    // 이미지 생성 중인 작업을 맨 위로 (다른 화면으로 가도 서버에서 계속 진행 중)
    const active = items.filter((p) => p.stage !== 'done').sort((a, b) => Number(running(b)) - Number(running(a)));
    const groups = [['진행 중', active], ['발행 완료', items.filter((p) => p.stage === 'done')]];
    el.innerHTML = `
      <div class="page-head"><div><h1>작업 목록</h1><p>만들던 쇼핑 스레드를 이어서 작업하세요. 입력 내용은 자동 저장되고, AI 이미지 생성 중에 다른 화면이나 다른 상품으로 가도 여기서 계속 진행 상황을 볼 수 있어요.</p></div>
        <a class="btn primary" href="#/create">${icon('plus')}새 쇼핑 스레드</a></div>
      ${groups.map(([title, list]) => `<div class="card"><div class="card-head"><h2>${title} <span class="badge">${list.length}</span></h2></div>
        ${list.length ? `<div class="stack">${list.map(row).join('')}</div>` : empty(title === '진행 중' ? '진행 중인 작업이 없어요.' : '아직 발행한 글이 없어요.')}</div>`).join('')}`;
    el.querySelectorAll('[data-arch]').forEach((b) => {
      b.onclick = async (e) => {
        e.preventDefault();
        if (!(await confirmBox('이 작업을 목록에서 삭제할까요?', { ok: '삭제', danger: true }))) return;
        await api.del(`/products/${b.dataset.arch}`); toast('삭제했어요.'); load();
      };
    });
    el.querySelectorAll('[data-cancel]').forEach((b) => {
      b.onclick = async (e) => {
        e.preventDefault();
        if (!(await confirmBox('AI 이미지 생성을 취소할까요? 이미 완성된 이미지는 남고, 만들고 있는 이미지는 중단돼요.', { ok: '생성 취소', cancel: '계속 생성', danger: true }))) return;
        try { await api.post(`/media/jobs/${b.dataset.cancel}/cancel`); toast('생성을 취소했어요.'); window.dispatchEvent(new Event('ta:jobs')); } catch (x) { toast(x.message, 'bad'); }
        load();
      };
    });
    // 생성 중인 작업이 있으면 5초마다 진행률 갱신
    if (items.some(running)) timer = setTimeout(() => { if (el.isConnected) load().catch(() => {}); }, 5000);
  };
  await load();
  return () => clearTimeout(timer);
}

function row(p) {
  const [step, label] = STEP[p.stage] || ['match', p.stage];
  const thumb = p.matched?.image;
  return `<a class="row" href="#/create/${p.id}/${step}" style="color:inherit;padding:8px 0;border-bottom:1px solid var(--border);flex-wrap:nowrap">
    ${thumb ? `<img src="${esc(thumb)}" alt="" style="width:48px;height:48px;border-radius:8px;object-fit:cover;flex:none" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div style="width:48px;height:48px;border-radius:8px;background:var(--surface-2);flex:none"></div>'}
    <div style="min-width:0;flex:1"><div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(p.matched?.name || p.title)}</div>
      <div class="row" style="gap:6px;font-size:12px"><span class="badge brand">${esc(label)}</span>
        ${p.affiliate?.shorten_url ? '<span class="badge ok">링크</span>' : ''}
        <span class="faint">이미지 ${p.counts.images} · AI ${p.counts.ai}</span>
        ${running(p) ? `<span class="badge brand"><span class="spin" style="width:10px;height:10px"></span>${p.last_job.cancel_requested ? 'AI 이미지 취소 중…' : `AI 이미지 생성 중 ${p.last_job.percent ?? 0}%`}</span>`
          : p.last_job ? statusBadge(p.last_job.job_status, `AI ${won(p.last_job.actual_cost)}`) : ''}
        ${p.last_publication ? statusBadge(p.last_publication.publication_status, p.last_publication.publication_status === 'published' ? '발행됨' : '예약') : ''}
        <span class="faint">${ago(p.updated_at)}</span></div></div>
    ${running(p) && !p.last_job.cancel_requested ? `<button class="btn sm danger" data-cancel="${p.last_job.id}" title="이 상품의 AI 이미지 생성을 멈춰요">생성 취소</button>` : ''}
    <button class="btn sm ghost" data-arch="${p.id}" title="삭제">✕</button>
  </a>`;
}
