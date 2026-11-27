// 작업 목록: 진행 중인 쇼핑 스레드를 단계별로 보여주고 이어서 작업
import { api, esc, ago, won, empty, statusBadge, icon, confirmBox, toast } from '../core.js';

const STEP = { match: ['match', '쿠팡 매칭'], assets: ['media', '이미지 선택'], produce: ['media', '이미지 선택'], edit: ['media', '이미지 선택'], write: ['write', '글 작성'], schedule: ['publish', '발행'], done: ['publish', '발행 완료'] };

export async function render({ el, setTitle }) {
  setTitle('작업 목록');
  const load = async () => {
    const { items } = await api.get('/products');
    const groups = [['진행 중', items.filter((p) => p.stage !== 'done')], ['발행 완료', items.filter((p) => p.stage === 'done')]];
    el.innerHTML = `
      <div class="page-head"><div><h1>작업 목록</h1><p>만들던 쇼핑 스레드를 이어서 작업하세요. 입력 내용은 자동 저장돼요.</p></div>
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
  };
  await load();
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
        ${p.last_job ? statusBadge(p.last_job.job_status, `AI ${won(p.last_job.actual_cost)}`) : ''}
        ${p.last_publication ? statusBadge(p.last_publication.publication_status, p.last_publication.publication_status === 'published' ? '발행됨' : '예약') : ''}
        <span class="faint">${ago(p.updated_at)}</span></div></div>
    <button class="btn sm ghost" data-arch="${p.id}" title="삭제">✕</button>
  </a>`;
}
