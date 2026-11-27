import { api, esc, ago, won, empty, STAGES, statusBadge, busy, errorBox, icon } from '../core.js';

const DESC = {
  match: '쿠팡에서 동일 상품을 찾아 근거를 확인하고 파트너스 링크를 만듭니다.',
  assets: '샤오홍슈·도우인·직접 업로드로 상품 이미지와 영상을 확보하고 사용 권한을 확인합니다.',
  produce: '기존 영상·AI 실사 이미지·AI 실사 영상 중 원하는 방식을 선택해 제작합니다.',
  edit: '결과물을 미리보고 순서 변경·제외·구간 수정을 합니다.',
  write: 'Gemini 가 확인된 정보만으로 본문·광고 고지·댓글을 작성합니다.',
};

export async function render({ el, params, setTitle }) {
  const stage = STAGES.find((s) => s.id === params.stage) || STAGES[0];
  setTitle(stage.label);
  const r = await api.get(`/products?stage=${stage.id}`);
  const all = await api.get('/products');
  el.innerHTML = `
    <div class="page-head"><div><h1>${esc(stage.label)}</h1><p>${esc(DESC[stage.id] || '')}</p></div>
      ${stage.id === 'match' ? '<button class="btn primary" id="newBtn">' + icon('plus') + '상품 직접 추가</button>' : ''}</div>
    <div id="newBox"></div>
    <div class="card"><div class="card-head"><h2>이 단계의 상품 <span class="badge">${r.items.length}</span></h2></div>
      ${r.items.length ? list(r.items, stage.id) : empty('이 단계에 있는 상품이 없습니다.', stage.id === 'match' ? '인기 쇼핑 스레드에서 상품을 선택하거나 직접 추가하세요.' : '')}
    </div>
    ${all.items.length > r.items.length ? `<div class="card"><details><summary>전체 상품 ${all.items.length}개 보기</summary><div style="margin-top:12px">${list(all.items, null)}</div></details></div>` : ''}`;

  const nb = el.querySelector('#newBtn');
  if (nb) nb.onclick = () => {
    el.querySelector('#newBox').innerHTML = `<div class="card"><form class="row" id="nf"><input class="input" id="title" placeholder="상품명 (예: 냉장고 틈새 수납선반 4단)" style="flex:1;min-width:200px" required><button class="btn primary">추가</button></form><div id="ne"></div></div>`;
    el.querySelector('#nf').onsubmit = (e) => {
      e.preventDefault();
      busy(e.submitter, async () => {
        try {
          const x = await api.post('/products', { title: el.querySelector('#title').value });
          location.hash = `#/work/${x.product.id}/match`;
        } catch (err) { el.querySelector('#ne').innerHTML = errorBox(err); }
      });
    };
  };
}

function list(items, stageId) {
  return `<div class="stack">${items.map((p) => {
    const st = STAGES.find((s) => s.id === p.stage);
    const thumb = p.matched?.image;
    return `<a class="row" href="#/work/${p.id}/${stageId || (p.stage === 'done' ? 'schedule' : p.stage)}" style="color:inherit;padding:8px 0;border-bottom:1px solid var(--border);flex-wrap:nowrap">
      ${thumb ? `<img src="${esc(thumb)}" alt="" style="width:44px;height:44px;border-radius:8px;object-fit:cover;flex:none" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div style="width:44px;height:44px;border-radius:8px;background:var(--surface-2);flex:none"></div>'}
      <div style="min-width:0;flex:1"><div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(p.title)}</div>
        <div class="row" style="gap:6px;font-size:12px">
          <span class="badge">${esc(st?.short || (p.stage === 'done' ? '게시 완료' : p.stage))}</span>
          ${p.match_status !== 'none' ? '<span class="badge ok">매칭</span>' : ''}${p.affiliate?.shorten_url ? '<span class="badge ok">링크</span>' : ''}
          <span class="faint">이미지 ${p.counts.images} · 영상 ${p.counts.videos} · AI ${p.counts.ai}</span>
          ${p.last_job ? statusBadge(p.last_job.job_status, `제작 ${won(p.last_job.actual_cost)}`) : ''}
          <span class="faint">${ago(p.updated_at)}</span></div></div>
    </a>`;
  }).join('')}</div>`;
}
