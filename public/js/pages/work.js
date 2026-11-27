import { api, esc, dt, ago, n, won, errorBox, busy, toast, modal, confirmBox, debounce, empty, icon, STAGES, statusBadge, toKstInput, fromKstInput } from '../core.js';

const RIGHTS = { unverified: '권리 미확인', owned: '직접 촬영·소유', licensed: '사용 허락 받음', supplier: '제조사·공급업체 제공(허가)' };
const KIND = { original_image: '기존 이미지', original_video: '기존 영상', ai_image: 'AI 실사 이미지', ai_video: 'AI 영상(원본)', final_video: '최종 편집 영상', motion_clip: '모션 클립' };
const SOURCES = { xiaohongshu: '샤오홍슈', douyin: '도우인', '1688': '1688', taobao: '타오바오', manufacturer: '제조사', supplier: '공급업체', official: '공식 상세페이지', threads: '수집 스레드', url: '기타 URL' };
const VERDICT = { same: ['ok', '동일 상품'], review: ['warn', '추가 확인 필요'], different: ['bad', '불일치'], unchecked: ['', '미판정'] };

export async function render(ctx) {
  const { el, params, setTitle } = ctx;
  const id = Number(params.id);
  const step = STAGES.some((s) => s.id === params.step) ? params.step : null;
  let data = await api.get(`/products/${id}`);
  const p = () => data.product;
  if (!step) { location.hash = `#/work/${id}/${p().stage === 'done' ? 'schedule' : p().stage}`; return undefined; }
  setTitle(p().title);
  document.body.classList.add('has-actionbar');
  const reload = async () => { data = await api.get(`/products/${id}`); return data; };

  const curIdx = STAGES.findIndex((s) => s.id === step);
  const reached = Math.max(STAGES.findIndex((s) => s.id === p().stage), p().stage === 'done' ? 5 : 0);
  el.innerHTML = `
    <nav class="stepper" aria-label="작업 단계">${STAGES.map((s, i) => `<a href="#/work/${id}/${s.id}" class="${i === curIdx ? 'current' : i <= reached ? 'done' : ''}"><div class="bar"></div><span>${i + 1}. ${s.short}</span></a>`).join('')}</nav>
    <div class="product-head">
      ${p().matched?.image ? `<img src="${esc(p().matched.image)}" alt="" referrerpolicy="no-referrer" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'ph'}))">` : '<div class="ph"></div>'}
      <div style="min-width:0"><div class="t">${esc(p().title)}</div>
        <div class="row" style="gap:6px;font-size:12px">
          ${p().match_status !== 'none' ? '<span class="badge ok">쿠팡 매칭 완료</span>' : '<span class="badge">매칭 전</span>'}
          ${p().affiliate?.shorten_url ? '<span class="badge ok">파트너스 링크</span>' : ''}
          <span class="badge ${p().counts.images ? 'ok' : ''}">이미지 ${p().counts.images}</span>
          <span class="badge ${p().counts.videos ? 'ok' : ''}">영상 ${p().counts.videos}</span>
          ${p().source_post?.url ? `<a href="${esc(p().source_post.url)}" target="_blank" rel="noopener" class="faint">원본 스레드 ↗</a>` : ''}
        </div></div>
    </div>
    <div id="stepBody"></div>
    <div class="actionbar">
      ${curIdx > 0 ? `<a class="btn" href="#/work/${id}/${STAGES[curIdx - 1].id}">이전</a>` : '<a class="btn" href="#/threads">목록</a>'}
      <div class="grow muted" id="abInfo"></div>
      ${curIdx < STAGES.length - 1 ? `<button class="btn primary" id="nextBtn">다음: ${STAGES[curIdx + 1].short}</button>` : ''}
    </div>`;
  const body = el.querySelector('#stepBody');
  const abInfo = el.querySelector('#abInfo');
  const nextBtn = el.querySelector('#nextBtn');
  const gate = { ok: () => true, msg: '' };
  if (nextBtn) {
    nextBtn.onclick = async () => {
      if (!gate.ok()) { toast(gate.msg || '이 단계를 먼저 완료하세요.', 'bad'); return; }
      const next = STAGES[curIdx + 1].id;
      if (STAGES.findIndex((s) => s.id === p().stage) < curIdx + 1 && p().stage !== 'done') await api.patch(`/products/${id}`, { stage: next });
      location.hash = `#/work/${id}/${next}`;
    };
  }
  const env = { id, p, data: () => data, reload, body, abInfo, gate, ctx };
  const steps = { match: stepMatch, assets: stepAssets, produce: stepProduce, edit: stepEdit, write: stepWrite, schedule: stepSchedule };
  return steps[step](env);
}

// ================= 1. 상품 매칭 =================
async function stepMatch(env) {
  const { id, p, body, gate, abInfo } = env;
  gate.ok = () => !!env.p().affiliate?.shorten_url;
  gate.msg = '동일 상품을 선택하고 파트너스 링크를 생성하세요.';
  const draw = () => {
    const a = p().attributes || {};
    const cands = env.data().candidates;
    const post = p().source_post;
    abInfo.textContent = p().affiliate?.shorten_url ? '링크 생성 완료 — 다음 단계로 진행하세요.' : '동일 상품 확인 → 링크 생성';
    body.innerHTML = `
      ${post ? `<div class="card"><div class="card-head"><h2>원본 스레드</h2><a class="btn sm" href="${esc(post.url)}" target="_blank" rel="noopener">${icon('ext')}열기</a></div>
        <div style="white-space:pre-wrap;font-size:14px;max-height:140px;overflow:auto">${esc(post.text)}</div>
        <div class="metrics" style="margin-top:8px"><span>♥ <b>${n(post.like_count)}</b></span><span>💬 <b>${n(post.reply_count)}</b></span><span>↻ <b>${n(post.repost_count)}</b></span><span class="faint">${dt(post.posted_at)}</span></div></div>` : ''}
      <div class="card">
        <div class="card-head"><div><h2>상품 식별 정보</h2><div class="hint">브랜드·모델·규격·색상이 쿠팡 상품과 모두 일치해야 동일 상품으로 판정됩니다.</div></div>
          <button class="btn sm" id="extract" data-busy="분석 중…">${icon('spark')}AI로 추출</button></div>
        <form class="grid grid-3" id="attrs">
          ${[['product_name', '품목명'], ['brand', '브랜드'], ['model', '모델명'], ['spec', '규격 (예: 20cm 4단)'], ['color', '색상'], ['shape', '형상·핵심 단어']].map(([k, l]) => `<div class="field"><label>${l}</label><input class="input" name="${k}" value="${esc(a[k] || '')}"></div>`).join('')}
        </form>
        <div class="row" style="margin-top:10px"><button class="btn" id="saveAttrs">저장 후 재판정</button>${a.extracted_by ? `<span class="hint">AI 추출: ${esc(a.extracted_by)} · ${ago(a.extracted_at)}</span>` : ''}</div>
        <div id="attrOut"></div>
      </div>
      <div class="card">
        <div class="card-head"><h2>쿠팡 동일 상품 검색</h2></div>
        <form class="row" id="search"><input class="input" id="kw" value="${esc(a.search_queries?.[0] || [a.brand, a.model, a.product_name].filter(Boolean).join(' ') || p().title)}" style="flex:1;min-width:200px"><button class="btn primary" data-busy="검색 중…">검색</button></form>
        <div id="searchOut" style="margin-top:10px"></div>
        <div class="stack" style="margin-top:12px">${cands.length ? cands.map((c) => candCard(c, p().matched_candidate_id)).join('') : empty('검색 결과가 없습니다.')}</div>
      </div>
      ${p().matched ? `<div class="card"><div class="card-head"><h2>쿠팡파트너스 링크</h2>
          <button class="btn ${p().affiliate?.shorten_url ? '' : 'primary'}" id="affBtn" data-busy="생성 중…">${p().affiliate?.shorten_url ? '다시 생성' : '링크 생성'}</button></div>
        ${p().affiliate?.shorten_url ? `<dl class="kv"><dt>단축 링크</dt><dd><a href="${esc(p().affiliate.shorten_url)}" target="_blank" rel="noopener" class="mono">${esc(p().affiliate.shorten_url)}</a></dd>
          <dt>연결 상품</dt><dd class="mono">${esc(p().affiliate.landing_url || p().affiliate.original_url)}</dd><dt>검증</dt><dd>${(p().affiliate.checks || []).map((x) => `<span class="badge ok">✓ ${esc(x)}</span>`).join(' ')}</dd><dt>생성</dt><dd>${dt(p().affiliate.verified_at)}</dd></dl>` : '<p class="hint">공식 Open API로 링크를 만들고, 선택한 상품 ID로 연결되는지 검증합니다.</p>'}
        <div id="affOut"></div></div>` : ''}`;

    body.querySelector('#extract').onclick = (e) => busy(e.currentTarget, async () => {
      try { await api.post(`/products/${id}/attributes/extract`); await env.reload(); await api.post(`/products/${id}/coupang/rescore`); await env.reload(); draw(); toast('식별 정보를 추출했습니다. 값이 정확한지 확인하세요.'); } catch (x) { body.querySelector('#attrOut').innerHTML = errorBox(x); }
    });
    body.querySelector('#saveAttrs').onclick = (e) => busy(e.currentTarget, async () => {
      const attributes = Object.fromEntries(new FormData(body.querySelector('#attrs')));
      await api.patch(`/products/${id}`, { attributes });
      await api.post(`/products/${id}/coupang/rescore`);
      await env.reload(); draw(); toast('저장하고 후보를 다시 판정했습니다.');
    });
    body.querySelector('#search').onsubmit = (e) => {
      e.preventDefault();
      busy(e.submitter, async () => {
        try { await api.post(`/products/${id}/coupang/search`, { keyword: body.querySelector('#kw').value }); await env.reload(); draw(); } catch (x) { body.querySelector('#searchOut').innerHTML = errorBox(x); }
      });
    };
    body.querySelectorAll('[data-pick]').forEach((b) => {
      b.onclick = () => busy(b, async () => {
        const cid = b.dataset.pick;
        const confirmed = body.querySelector(`#conf-${cid}`)?.checked;
        try { await api.post(`/products/${id}/coupang/${cid}/confirm`, { user_confirmed: !!confirmed }); await env.reload(); draw(); toast('동일 상품으로 연결했습니다.'); } catch (x) { body.querySelector(`#co-${cid}`).innerHTML = errorBox(x); }
      });
    });
    body.querySelectorAll('[data-visual]').forEach((b) => {
      b.onclick = () => busy(b, async () => {
        try { await api.post(`/products/${id}/coupang/${b.dataset.visual}/visual`); await env.reload(); draw(); } catch (x) { body.querySelector(`#co-${b.dataset.visual}`).innerHTML = errorBox(x); }
      });
    });
    const aff = body.querySelector('#affBtn');
    if (aff) aff.onclick = () => busy(aff, async () => {
      try { await api.post(`/products/${id}/affiliate`); await env.reload(); draw(); toast('파트너스 링크를 생성·검증했습니다.'); } catch (x) { body.querySelector('#affOut').innerHTML = errorBox(x); }
    });
  };
  draw();
}

function candCard(c, selectedId) {
  const [cls, label] = VERDICT[c.verdict] || VERDICT.unchecked;
  const sel = selectedId === c.id;
  return `<div class="card" style="padding:14px;${sel ? 'border-color:var(--brand)' : ''}">
    <div class="post" style="grid-template-columns:72px minmax(0,1fr)">
      ${c.image ? `<img class="thumb" style="height:72px" src="${esc(c.image)}" alt="" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<div class="thumb" style="height:72px"></div>'}
      <div class="stack" style="gap:6px;min-width:0">
        <div style="font-weight:600;font-size:14px">${esc(c.name)}</div>
        <div class="row" style="gap:6px"><span class="badge ${cls}">${label}</span><span class="badge">일치도 ${c.score}%</span>${c.price ? `<span class="faint num">${won(c.price)}</span>` : ''}${c.is_rocket ? '<span class="badge brand">로켓</span>' : ''}${sel ? '<span class="badge ok">선택됨</span>' : ''}</div>
        <details><summary>판정 근거</summary><div class="table-wrap"><table class="table evidence"><thead><tr><th>항목</th><th>원본</th><th>쿠팡</th><th>결과</th></tr></thead><tbody>
          ${c.evidence.map((e) => `<tr><td>${esc(e.field)}</td><td>${esc(e.expected)}</td><td>${esc(e.found)}</td><td>${e.result === 'match' ? '<span class="badge ok">일치</span>' : e.result === 'mismatch' ? '<span class="badge bad">불일치</span>' : '<span class="badge">확인 불가</span>'}</td></tr>`).join('')}
        </tbody></table></div></details>
        <div class="row">
          ${c.verdict !== 'different' && !sel ? `<button class="btn sm primary" data-pick="${c.id}">이 상품으로 선택</button>` : ''}
          ${c.verdict === 'review' && !sel ? `<label class="row hint" style="gap:4px"><input type="checkbox" id="conf-${c.id}">근거를 확인했고 동일 상품이 맞습니다</label>` : ''}
          <button class="btn sm" data-visual="${c.id}" data-busy="비교 중…">AI 이미지 비교</button>
          ${c.url ? `<a class="btn sm ghost" href="${esc(c.url)}" target="_blank" rel="noopener">쿠팡 ↗</a>` : ''}
        </div>
        <div id="co-${c.id}"></div>
      </div></div></div>`;
}

// ================= 2. 콘텐츠 수집 =================
async function stepAssets(env) {
  const { id, p, body, gate, abInfo } = env;
  let items = [];
  let dups = [];
  gate.ok = () => items.some((a) => a.kind === 'original_image' && a.usable);
  gate.msg = '권리가 확인된 원본 이미지가 1장 이상 필요합니다.';
  const load = async () => { const r = await api.get(`/products/${id}/assets`); items = r.items; dups = r.near_duplicates; };
  const draw = () => {
    const originals = items.filter((a) => a.kind === 'original_image' || a.kind === 'original_video');
    const usable = originals.filter((a) => a.usable).length;
    abInfo.textContent = `소재 ${originals.length}개 · 사용 가능 ${usable}개`;
    const q = p().attributes?.product_name || p().title;
    body.innerHTML = `
      <div class="alert info" style="margin-bottom:14px">소재를 확보했다는 사실이 재게시·AI 가공 권한을 의미하지 않습니다. 출처와 사용 권한을 확인한 소재만 제작·게시에 사용됩니다.</div>
      <div class="grid grid-2">
        <div class="card"><div class="card-head"><h2>직접 업로드</h2></div>
          <div class="stack"><input type="file" id="files" multiple accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm" class="input">
          <div class="field"><label>사용 권한</label><select class="input" id="upRights">${Object.entries(RIGHTS).map(([k, v]) => `<option value="${k}" ${k === 'owned' ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
          <button class="btn primary" id="upBtn" data-busy="업로드 중…">업로드</button><div id="upOut"></div></div></div>
        <div class="card"><div class="card-head"><h2>URL로 가져오기</h2></div>
          <div class="stack"><textarea class="input" id="urls" placeholder="이미지·영상 URL (줄바꿈으로 여러 개)" style="min-height:80px"></textarea>
          <div class="grid grid-2"><div class="field"><label>출처</label><select class="input" id="srcType">${Object.entries(SOURCES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>
          <div class="field"><label>사용 권한</label><select class="input" id="urlRights">${Object.entries(RIGHTS).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div></div>
          <button class="btn" id="urlBtn" data-busy="가져오는 중…">가져오기</button><div id="urlOut"></div></div></div>
      </div>
      <div class="card"><div class="card-head"><h2>샤오홍슈·도우인 검색</h2><span class="hint">TikHub 연결 필요 · 동일 상품·옵션인지 확인 후 가져오세요</span></div>
        <form class="row" id="xs"><input class="input" id="xkw" value="${esc(q)}" style="flex:1;min-width:180px">
          <button class="btn" data-src="xhs" data-busy="검색 중…">샤오홍슈 이미지</button><button class="btn" data-src="douyin" data-busy="검색 중…">도우인 영상</button></form>
        <div id="xsOut" style="margin-top:10px"></div></div>
      <div class="card"><div class="card-head"><h2>확보한 소재 <span class="badge">${originals.length}</span></h2></div>
        ${dups.length ? `<div class="alert warn" style="margin-bottom:10px">사실상 동일한 이미지가 있습니다: ${dups.map((d) => `#${d.a} ↔ #${d.b}`).join(', ')}</div>` : ''}
        ${originals.length ? `<div class="media-grid">${originals.map(assetCardAssets).join('')}</div>` : empty('아직 소재가 없습니다.')}</div>`;

    body.querySelector('#upBtn').onclick = (e) => busy(e.currentTarget, async () => {
      const files = [...body.querySelector('#files').files];
      const out = body.querySelector('#upOut');
      if (!files.length) { out.innerHTML = errorBox({ message: '파일을 선택하세요.' }); return; }
      const errs = [];
      for (const f of files) {
        try { await api(`/products/${id}/assets/upload?rights=${body.querySelector('#upRights').value}`, { method: 'POST', raw: f, headers: { 'content-type': 'application/octet-stream' } }); } catch (x) { errs.push(`${f.name}: ${x.message}`); }
      }
      await load(); draw();
      if (errs.length) body.querySelector('#upOut').innerHTML = errorBox({ message: `${errs.length}개 실패`, detail: errs.join('\n') });
      else toast(`${files.length}개 업로드 완료`);
    });
    body.querySelector('#urlBtn').onclick = (e) => busy(e.currentTarget, async () => {
      const urls = body.querySelector('#urls').value.split(/\s+/).filter(Boolean);
      const r = await api.post(`/products/${id}/assets/import`, { urls, source_type: body.querySelector('#srcType').value, rights: body.querySelector('#urlRights').value });
      await load(); draw();
      const bad = r.results.filter((x) => !x.ok);
      if (bad.length) body.querySelector('#urlOut').innerHTML = errorBox({ message: `${bad.length}개 실패`, detail: bad.map((b) => `${b.url}: ${b.error.message}`).join('\n') });
      else toast(`${r.results.length}개 가져옴`);
    });
    body.querySelector('#xs').onsubmit = (e) => {
      e.preventDefault();
      const src = e.submitter.dataset.src;
      const out = body.querySelector('#xsOut');
      busy(e.submitter, async () => {
        try {
          const r = await api.post(`/products/${id}/assets/search-${src}`, { keyword: body.querySelector('#xkw').value });
          if (!r.items.length) { out.innerHTML = empty('검색 결과가 없습니다.'); return; }
          out.innerHTML = `<div class="stack">${r.items.slice(0, 12).map((it, i) => `<div class="card" style="padding:12px"><div class="row between"><div style="min-width:0"><b style="font-size:14px">${esc(it.title || '(제목 없음)')}</b><div class="hint">${esc(it.author || '')} · <a href="${esc(it.url)}" target="_blank" rel="noopener">원본 ↗</a></div></div>
            <button class="btn sm" data-imp="${i}">가져오기</button></div>
            ${it.images ? `<div class="row" style="margin-top:8px;flex-wrap:nowrap;overflow-x:auto">${it.images.slice(0, 6).map((u) => `<img src="${esc(u)}" referrerpolicy="no-referrer" style="width:64px;height:84px;object-fit:cover;border-radius:6px;flex:none" alt="">`).join('')}</div>` : ''}
            ${it.cover ? `<img src="${esc(it.cover)}" referrerpolicy="no-referrer" style="width:64px;height:84px;object-fit:cover;border-radius:6px;margin-top:8px" alt="">` : ''}</div>`).join('')}</div>`;
          out.querySelectorAll('[data-imp]').forEach((b) => {
            b.onclick = () => busy(b, async () => {
              const it = r.items[Number(b.dataset.imp)];
              const urls = it.images ? it.images : [it.video].filter(Boolean);
              const res = await api.post(`/products/${id}/assets/import`, { urls, source_type: src === 'xhs' ? 'xiaohongshu' : 'douyin', rights: 'unverified', note: it.url });
              await load(); draw();
              toast(`${res.results.filter((x) => x.ok).length}/${res.results.length}개 가져옴 — 권리 상태를 확인하세요.`);
            });
          });
        } catch (x) { out.innerHTML = errorBox(x); }
      });
    };
    bindAssetActions(body, id, async () => { await load(); draw(); });
  };
  await load();
  draw();
}

function assetCardAssets(a) {
  return `<div class="media" data-asset="${a.id}">
    ${frame(a)}
    <div class="meta">
      <div class="row"><span class="badge">${KIND[a.kind]}</span>${a.usable ? '<span class="badge ok">사용 가능</span>' : '<span class="badge warn">권리 확인 필요</span>'}</div>
      <span class="faint">${esc(SOURCES[a.source_type] || a.source_type)} · ${a.width || '?'}×${a.height || '?'}${a.duration ? ` · ${a.duration.toFixed(1)}초` : ''}</span>
      <select class="input" data-rights="${a.id}" style="min-height:34px;padding:4px 8px;font-size:12.5px">${Object.entries(RIGHTS).map(([k, v]) => `<option value="${k}" ${a.rights_status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      ${a.source_url ? `<a class="faint" style="font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" href="${esc(a.source_url)}" target="_blank" rel="noopener">${esc(a.source_url)}</a>` : ''}
    </div>
    <div class="acts"><button data-cover="${a.id}">${a.is_cover ? '★ 대표' : '☆ 대표'}</button><button data-del="${a.id}">삭제</button></div>
  </div>`;
}

function frame(a, order) {
  const isVid = a.asset_type === 'video';
  return `<div class="frame" data-view="${a.id}" data-type="${a.asset_type}">
    ${a.thumb_url ? `<img src="${a.thumb_url}" alt="" loading="lazy">` : ''}
    ${isVid ? `<div class="play">${'<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>'}</div>` : ''}
    ${order ? `<span class="order">${order}</span>` : ''}
    ${a.ai_generated ? '<span class="tag badge brand">AI</span>' : ''}
  </div>`;
}

function bindAssetActions(root, productId, refresh) {
  root.querySelectorAll('[data-view]').forEach((f) => {
    f.onclick = () => {
      const aid = f.dataset.view;
      const vid = f.dataset.type === 'video';
      modal(vid ? `<video src="/api/assets/${aid}/file" controls autoplay playsinline loop></video>` : `<img src="/api/assets/${aid}/file" alt="">`, { cls: 'media-view' });
    };
  });
  root.querySelectorAll('[data-rights]').forEach((s) => {
    s.onchange = async () => { try { await api.patch(`/assets/${s.dataset.rights}`, { rights_status: s.value }); await refresh(); } catch (x) { toast(x.message, 'bad'); } };
  });
  root.querySelectorAll('[data-del]').forEach((b) => {
    b.onclick = async () => { if (await confirmBox('이 소재를 삭제할까요? (게시에서 제외됩니다)', { ok: '삭제', danger: true })) { await api.del(`/assets/${b.dataset.del}`); await refresh(); } };
  });
  root.querySelectorAll('[data-cover]').forEach((b) => { b.onclick = async () => { await api.patch(`/assets/${b.dataset.cover}`, { is_cover: true }); await refresh(); }; });
  root.querySelectorAll('[data-include]').forEach((b) => { b.onclick = async () => { await api.patch(`/assets/${b.dataset.include}`, { include_in_post: b.dataset.on !== '1' }); await refresh(); }; });
  root.querySelectorAll('[data-approve]').forEach((b) => { b.onclick = async () => { try { await api.patch(`/assets/${b.dataset.approve}`, { approve: true }); toast('사용을 승인했습니다.'); await refresh(); } catch (x) { toast(x.message, 'bad'); } }; });
}

// ================= 3. AI 콘텐츠 제작 =================
async function stepProduce(env) {
  const { id, p, body, gate, abInfo } = env;
  const [{ items: templates }, caps, jobsRes] = await Promise.all([api.get('/media/templates'), api.get('/media/capabilities'), api.get(`/media/jobs?product_id=${id}`)]);
  let job = jobsRes.items[0] || null;
  let analysis = env.data().analysis;
  const prod = caps.production;
  const saved = p().options || {};
  const o = {
    use_real_video: !!saved.use_real_video, ai_image: !!saved.ai_image, ai_video: !!saved.ai_video,
    image_count: saved.image_count || prod.default_image_count, duration: saved.duration ?? prod.default_duration, quality: saved.quality || prod.default_quality,
    template: saved.template || 'auto', mix_mode: saved.mix_mode || 'mixed', auto_optimize: !!saved.auto_optimize, include_original_images: saved.include_original_images !== false,
  };
  let plan = null;
  let planErr = null;
  let poll = null;
  gate.ok = () => (job && ['completed', 'needs_review', 'partial_failed', 'settlement_pending'].includes(job.job_status)) || (!o.ai_image && !o.ai_video && !o.use_real_video);
  gate.msg = '제작을 완료하거나, 제작 옵션 없이 기존 이미지로 진행하려면 모든 옵션을 해제하세요.';

  const refreshPlan = debounce(async () => {
    try { plan = (await api.post('/media/plan', { product_id: id, options: o })).plan; planErr = null; } catch (x) { plan = null; planErr = x; }
    drawPlan();
  }, 350);

  const draw = () => {
    const a = analysis?.analysis;
    body.innerHTML = `
      ${caps.ffmpeg.ok ? '' : `<div class="alert bad" style="margin-bottom:14px"><b>서버에서 FFmpeg를 실행할 수 없습니다.</b>${esc(caps.ffmpeg.error || '')} — 영상 편집이 불가합니다.</div>`}
      <div id="jobPanel"></div>
      <div class="card">
        <div class="card-head"><div><h2>상품 분석 (Gemini)</h2><div class="hint">확인된 사실과 추정을 구분하고, 적합한 촬영 방식·위험도를 판단합니다.</div></div>
          <button class="btn ${a ? '' : 'primary'}" id="anBtn" data-busy="분석 중…">${a ? '다시 분석' : '상품 분석 및 구성'}</button></div>
        ${a ? `<div class="grid grid-2">
          <div><h3>확인된 특징</h3><div class="chips" style="margin-top:6px">${a.verified_features.map((f) => `<span class="badge ok">${esc(f)}</span>`).join('') || '<span class="faint">없음</span>'}</div>
            <h3 style="margin-top:10px">확인되지 않은 특징 <span class="faint">(홍보 문구에 단정 금지)</span></h3><div class="chips" style="margin-top:6px">${a.unverified_features.map((f) => `<span class="badge warn">${esc(f)}</span>`).join('') || '<span class="faint">없음</span>'}</div></div>
          <dl class="kv"><dt>품목</dt><dd>${esc(a.product_name)} · ${esc(a.category)}</dd><dt>AI 생성 위험도</dt><dd>${riskBadge(a.generation_risk_level)}</dd>
            <dt>실제 영상 필요</dt><dd>${a.real_video_required ? '<span class="badge warn">필요 (복잡한 작동·설치)</span>' : '<span class="badge ok">불필요</span>'}</dd>
            <dt>추천 촬영</dt><dd>${a.recommended_templates.map((t) => esc(templates.find((x) => x.id === t)?.name || t)).join(', ')}</dd>
            <dt>추천 길이</dt><dd>${a.recommended_duration}초</dd><dt>신뢰도</dt><dd>${Math.round(a.confidence_score * 100)}%</dd><dt>분석</dt><dd class="faint">${esc(analysis.analysis_model)} · ${ago(analysis.created_at)}</dd></dl></div>` : '<p class="hint" style="margin:0">AI 이미지·영상 제작에는 분석이 필요합니다. 기존 영상만 사용하는 경우 생략할 수 있습니다.</p>'}
        <div id="anOut"></div>
      </div>
      <div class="card">
        <div class="card-head"><h2>콘텐츠 제작 방식 <span class="hint">복수 선택 가능</span></h2></div>
        <div class="grid grid-3">
          ${checkCard('use_real_video', '기존 상품 영상 활용', '실제 상품의 기능과 사용법 (5~10초 자동 편집)', o.use_real_video)}
          ${checkCard('ai_image', 'AI 실사 이미지 생성', '자연스러운 생활 환경의 상품 사진', o.ai_image, !prod.feature_ai_image)}
          ${checkCard('ai_video', 'AI 실사 영상 생성', '상품 중심의 자연스러운 UGC 영상', o.ai_video, !prod.feature_ai_video)}
        </div>
        <div class="grid grid-2" style="margin-top:14px">
          <div class="field"><label>촬영 스타일</label><select class="input" id="tpl"><option value="auto">AI 자동 추천</option>${templates.map((t) => `<option value="${t.id}" ${o.template === t.id ? 'selected' : ''}>${esc(t.name)}${t.prefers_real_video ? ' (실제 영상 우선)' : ''}</option>`).join('')}</select></div>
          <div class="field" ${o.use_real_video || o.ai_video ? '' : 'hidden'}><label>최종 영상 길이</label><div class="seg" id="dur">${['auto', 5, 7, 10].map((d) => `<button type="button" data-v="${d}" class="${String(o.duration) === String(d) ? 'active' : ''}">${d === 'auto' ? 'AI 추천' : `${d}초`}</button>`).join('')}</div></div>
          <div class="field" ${o.ai_video ? '' : 'hidden'}><label>AI 영상 품질</label><div class="seg" id="qual">${[['auto', '자동 최적화 (권장)'], ['480p', '일반 480p'], ['720p', '고화질 720p']].map(([v, l]) => `<button type="button" data-v="${v}" class="${o.quality === v ? 'active' : ''}">${l}</button>`).join('')}</div></div>
          <div class="field" ${o.ai_image ? '' : 'hidden'}><label>AI 이미지 수량</label><div class="seg" id="cnt">${Array.from({ length: prod.max_image_count }, (_, i) => i + 1).map((c) => `<button type="button" data-v="${c}" class="${Number(o.image_count) === c ? 'active' : ''}">${c}장</button>`).join('')}</div></div>
          <div class="field" ${o.use_real_video && o.ai_video ? '' : 'hidden'}><label>기존 영상 + AI 영상 제작 방식</label><div class="seg" id="mix">${[['mixed', '혼합 영상 (기본)'], ['separate', '개별 영상']].map(([v, l]) => `<button type="button" data-v="${v}" class="${o.mix_mode === v ? 'active' : ''}">${l}</button>`).join('')}</div></div>
        </div>
        <div class="stack" style="margin-top:12px">
          <label class="row hint" ${o.ai_video ? '' : 'hidden'}><input type="checkbox" id="opt" ${o.auto_optimize ? 'checked' : ''}> 예산 초과 시 해상도 자동 하향(720p→480p)을 허용합니다</label>
        </div>
      </div>
      <div class="card" id="planCard"></div>`;

    body.querySelector('#anBtn').onclick = (e) => busy(e.currentTarget, async () => {
      try { analysis = (await api.post('/media/analyze', { product_id: id })).analysis; draw(); refreshPlan(); toast('분석을 완료했습니다.'); } catch (x) { body.querySelector('#anOut').innerHTML = errorBox(x); }
    });
    body.querySelectorAll('[data-opt]').forEach((c) => { c.onchange = () => { o[c.dataset.opt] = c.checked; draw(); refreshPlan(); }; });
    body.querySelector('#tpl').onchange = (e) => { o.template = e.target.value; refreshPlan(); };
    const seg = (sel, key, cast = (v) => v) => body.querySelectorAll(`${sel} button`).forEach((b) => { b.onclick = () => { o[key] = cast(b.dataset.v); body.querySelectorAll(`${sel} button`).forEach((x) => x.classList.toggle('active', x === b)); refreshPlan(); }; });
    seg('#dur', 'duration', (v) => (v === 'auto' ? 'auto' : Number(v)));
    seg('#qual', 'quality');
    seg('#cnt', 'image_count', Number);
    seg('#mix', 'mix_mode');
    const opt = body.querySelector('#opt');
    if (opt) opt.onchange = () => { o.auto_optimize = opt.checked; refreshPlan(); };
    drawPlan();
    drawJob();
  };

  function drawPlan() {
    const card = body.querySelector('#planCard');
    if (!card) return;
    if (planErr) { card.innerHTML = errorBox(planErr); abInfo.textContent = ''; return; }
    if (!plan) { card.innerHTML = '<div class="skeleton"></div>'; return; }
    const e = plan.estimate;
    const pct = Math.min(100, Math.round((e.total_krw / e.cap_krw) * 100));
    const noPaid = !o.ai_image && !o.ai_video;
    abInfo.innerHTML = noPaid ? '유료 AI 작업 없음' : `예상 <b class="num">${won(e.total_krw)}</b> / 최대 ${won(e.cap_krw)}`;
    card.innerHTML = `
      <div class="card-head"><div><h2>제작 구성 미리보기</h2><div class="hint">${esc(plan.strategy_label)}${plan.template_name ? ` · ${esc(plan.template_name)}` : ''}</div></div></div>
      ${plan.finals.map((f) => `<div style="margin-bottom:10px"><div class="row between" style="font-size:13px;margin-bottom:4px"><b>${esc(f.label)}</b><span class="faint">${f.target_seconds}초 · 3:4 ${plan.output.width}×${plan.output.height}</span></div>
        <div class="timeline">${f.scenes.map((s) => `<div class="${s.type === 'real_video' ? 'tl-real' : s.type === 'ai_video' ? 'tl-ai' : 'tl-motion'}" style="flex:${s.duration}" title="${esc(s.purpose || '')}">${s.type === 'real_video' ? '실제' : s.type === 'ai_video' ? 'AI' : '모션'} ${s.duration}초</div>`).join('')}</div></div>`).join('')}
      ${plan.ai_images.length ? `<div class="hint" style="margin-bottom:10px">AI 실사 이미지 ${plan.ai_images.length}장 · ${esc(plan.reference_policy)}</div>` : ''}
      ${!plan.finals.length && !plan.ai_images.length ? '<div class="alert info">선택된 제작 옵션이 없어 기존 이미지 기반 게시물로 진행합니다. 유료 API는 호출되지 않습니다.</div>' : ''}
      ${noPaid ? '' : `<div class="grid grid-2" style="align-items:end;margin-top:6px">
        <div><div class="hint">예상 제작비 (세금·예비비·검수 포함)</div><div class="cost-big">${won(e.total_krw)}</div>
          <div class="meter ${pct > 100 ? 'bad' : pct > 85 ? 'warn' : ''}" style="margin-top:6px"><i style="width:${pct}%"></i></div>
          <div class="row between hint" style="margin-top:4px"><span>0원</span><span>최대 ${won(e.cap_krw)}</span></div></div>
        <details><summary>비용 상세 (환율 ${n(e.exchange_rate)}원/USD)</summary><table class="table" style="margin-top:6px"><tbody>
          ${e.items.map((i) => `<tr><td>${esc(i.label)}</td><td class="num" style="text-align:right">${won(i.krw)}</td></tr>`).join('')}
          <tr><td>세금·수수료</td><td class="num" style="text-align:right">${won(e.fees_krw)}</td></tr><tr><td>가격 변동 예비비</td><td class="num" style="text-align:right">${won(e.contingency_krw)}</td></tr>
          ${e.already_spent_krw ? `<tr><td>기존 사용(분석)</td><td class="num" style="text-align:right">${won(e.already_spent_krw)}</td></tr>` : ''}
        </tbody></table><p class="hint">표시 금액은 참고용이며 실제 실행 승인은 서버가 결정합니다.</p></details></div>`}
      ${plan.warnings.map((w) => `<div class="alert warn" style="margin-top:10px">${esc(w.message)}</div>`).join('')}
      ${plan.blockers.map((b) => `<div class="alert bad" style="margin-top:10px"><b>${esc(b.message)}</b>${b.alternatives?.length ? `<div class="stack" style="margin-top:6px;gap:6px">${b.alternatives.map((alt, i) => (typeof alt === 'string' ? `<div>• ${esc(alt)}</div>` : `<button class="btn sm" data-alt='${esc(JSON.stringify(alt.patch))}' ${alt.feasible ? '' : 'disabled'}>${esc(alt.label)} · ${won(alt.total_krw)} ${alt.feasible ? '✓' : '(초과)'}</button>`)).join('')}</div>` : ''}<div class="code">${esc(b.code)}</div></div>`).join('')}
      <div class="row" style="margin-top:14px"><button class="btn primary" id="runBtn" data-busy="제출 중…" ${plan.blockers.length || (job && !job.terminal) ? 'disabled' : ''}>${!plan.finals.length && !plan.ai_images.length ? '기존 이미지로 진행' : '최종 구성 확인 후 제작 실행'}</button>
        ${job && !job.terminal ? '<span class="hint">진행 중인 작업이 있습니다.</span>' : ''}</div>
      <div id="runOut"></div>`;
    card.querySelectorAll('[data-alt]').forEach((b) => { b.onclick = () => { Object.assign(o, JSON.parse(b.dataset.alt)); draw(); refreshPlan(); }; });
    card.querySelector('#runBtn').onclick = (ev) => busy(ev.currentTarget, async () => {
      try {
        const r = await api.post('/media/jobs', { product_id: id, options: o });
        if (!r.job) { toast(r.message); await api.patch(`/products/${id}`, { stage: 'edit' }); location.hash = `#/work/${id}/edit`; return; }
        if (r.duplicate) toast('동일한 작업이 이미 있어 기존 작업을 표시합니다.');
        job = r.job; drawJob(); drawPlan(); startPoll();
      } catch (x) { card.querySelector('#runOut').innerHTML = errorBox(x); }
    });
  }

  function drawJob() {
    const panel = body.querySelector('#jobPanel');
    if (!panel) return;
    if (!job) { panel.innerHTML = ''; return; }
    const sc = job.scenes.filter((s) => ['ai_image', 'ai_video'].includes(s.scene_type));
    const finals = Object.entries(job.outcomes.finals || {});
    const failedRetry = sc.some((s) => s.scene_status === 'failed' && s.submit_state !== 'unknown');
    panel.innerHTML = `<div class="card" style="border-color:var(--brand)">
      <div class="card-head"><div><h2>제작 작업 #${job.id}</h2><div class="hint">${dt(job.created_at)} 제출 · 화면을 닫아도 서버에서 계속 진행됩니다.</div></div>${statusBadge(job.job_status, job.status_label)}</div>
      ${job.error_message ? errorBox({ message: job.error_message, code: job.error_code }) : ''}
      <ul class="steps-list" style="margin-top:10px">
        ${sc.map((s) => `<li><span class="ic ${s.scene_status === 'done' ? 'ok' : s.scene_status === 'failed' ? 'bad' : s.scene_status === 'running' ? 'run' : ''}">${s.scene_status === 'done' ? '✓' : s.scene_status === 'failed' ? '!' : s.scene_status === 'running' ? '…' : '·'}</span>
          <div style="min-width:0"><b>${s.scene_type === 'ai_image' ? 'AI 실사 이미지' : 'AI 영상'}</b> <span class="faint">${esc(s.model_id || '')}</span>
          <div class="hint">${s.scene_status === 'running' ? `공급자 상태: ${esc(s.extra.provider_status || '제출됨')}${s.extra.queue_position != null ? ` · 대기 ${s.extra.queue_position}` : ''}` : ''}${s.provider_request_id ? ` · 요청 ID <span class="mono">${esc(s.provider_request_id)}</span>` : ''}${s.validation_status && s.validation_status !== 'unchecked' ? ` · 검수 ${esc(s.validation_status)}` : ''}${s.actual_cost ? ` · ${won(s.actual_cost)}` : ''}</div>
          ${s.error_message ? `<div class="hint" style="color:var(--bad)">${esc(s.error_message)}</div>` : ''}</div></li>`).join('')}
        ${finals.map(([, f]) => `<li><span class="ic ${f.review === 'PASS' ? 'ok' : f.status === 'failed' || f.review === 'FAIL' ? 'bad' : f.review ? 'run' : ''}">${f.review === 'PASS' ? '✓' : f.status === 'failed' || f.review === 'FAIL' ? '!' : '·'}</span>
          <div><b>${esc(f.label || '최종 영상')}</b> <span class="faint">${f.duration ? `${f.duration.toFixed(1)}초` : ''}${f.score != null ? ` · 품질 ${f.score}점` : ''}${f.review ? ` · ${esc(f.review)}` : ''}</span>${f.framing ? `<div class="hint">프레이밍: ${esc(f.framing)}</div>` : ''}${f.error ? `<div class="hint" style="color:var(--bad)">${esc(f.error)}</div>` : ''}</div></li>`).join('')}
      </ul>
      <div class="divider"></div>
      <div class="row between"><span class="hint">사용 ${won(job.totals.spent)} · 예약 ${won(job.totals.reserved)}${job.totals.pending ? ` · 정산 대기 ${won(job.totals.pending)}` : ''} / 상한 ${won(job.budget_cap_krw)}</span>
        <div class="row">
          ${!job.terminal ? '<button class="btn sm danger" id="cancelJob">작업 취소</button>' : ''}
          ${job.terminal && failedRetry ? '<button class="btn sm" id="retryJob" data-busy="요청 중…">실패 장면 재생성 (남은 예산 내)</button>' : ''}
          ${job.terminal ? `<a class="btn sm primary" href="#/work/${id}/edit">결과 확인</a>` : ''}
        </div></div>
      <div id="jobOut"></div></div>`;
    panel.querySelector('#cancelJob')?.addEventListener('click', async () => {
      if (!(await confirmBox('작업을 취소할까요? 이미 제출된 AI 작업의 비용은 정산 내역에 반영됩니다.', { ok: '취소 요청', danger: true }))) return;
      job = (await api.post(`/media/jobs/${job.id}/cancel`)).job; drawJob();
    });
    panel.querySelector('#retryJob')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { job = (await api.post(`/media/jobs/${job.id}/retry`, {})).job; drawJob(); startPoll(); } catch (x) { panel.querySelector('#jobOut').innerHTML = errorBox(x); }
    }));
    abInfo.innerHTML = job.terminal ? `작업 #${job.id} ${esc(job.status_label)} · ${won(job.totals.spent)}` : `작업 진행 중 · ${esc(job.status_label)}`;
  }

  function startPoll() {
    if (poll) return;
    poll = setInterval(async () => {
      try {
        job = (await api.get(`/media/jobs/${job.id}`)).job;
        drawJob();
        if (job.terminal) { clearInterval(poll); poll = null; drawPlan(); }
      } catch { /* 일시 오류 무시 */ }
    }, 3000);
  }

  draw();
  refreshPlan();
  if (job && !job.terminal) startPoll();
  return () => poll && clearInterval(poll);
}

function checkCard(key, title, desc, on, disabled) {
  return `<label class="check-card ${on ? 'on' : ''}" ${disabled ? 'style="opacity:.5"' : ''}><input type="checkbox" data-opt="${key}" ${on ? 'checked' : ''} ${disabled ? 'disabled' : ''}><div><b>${title}</b><small class="muted">${desc}${disabled ? ' · 운영자 비활성' : ''}</small></div></label>`;
}
const riskBadge = (r) => ({ low: '<span class="badge ok">낮음</span>', medium: '<span class="badge warn">보통</span>', high: '<span class="badge bad">높음</span>', very_high: '<span class="badge bad">매우 높음</span>' }[r] || esc(r));

// ================= 4. 콘텐츠 편집 =================
async function stepEdit(env) {
  const { id, body, gate, abInfo } = env;
  let items = [];
  let dups = [];
  let job = null;
  gate.ok = () => items.some((a) => a.include_in_post);
  gate.msg = '게시에 포함할 콘텐츠를 1개 이상 선택하세요.';
  const load = async () => {
    const [r, j] = await Promise.all([api.get(`/products/${id}/assets`), api.get(`/media/jobs?product_id=${id}`)]);
    items = r.items.filter((a) => a.kind !== 'motion_clip'); dups = r.near_duplicates; job = j.items[0] || null;
  };
  const draw = () => {
    const included = items.filter((a) => a.include_in_post);
    const groups = [['게시 포함', included], ['제외됨', items.filter((a) => !a.include_in_post)]];
    abInfo.textContent = `게시 포함 ${included.length}개 (권장 2~4개)`;
    body.innerHTML = `
      ${included.length > 4 ? '<div class="alert warn" style="margin-bottom:12px">게시 소재는 2~4개를 권장합니다.</div>' : ''}
      ${dups.length ? `<div class="alert warn" style="margin-bottom:12px">거의 동일한 이미지가 함께 포함되어 있을 수 있습니다: ${dups.map((d) => `#${d.a}↔#${d.b}`).join(', ')}</div>` : ''}
      ${job ? `<div class="card"><div class="row between"><div><b>제작 작업 #${job.id}</b> ${statusBadge(job.job_status, job.status_label)}<div class="hint">실제 제작비 ${won(job.totals.spent)}${job.totals.pending ? ` · 정산 대기 ${won(job.totals.pending)}` : ''}</div></div>
        <div class="row"><button class="btn sm" id="reval" data-busy="요청 중…" ${job.terminal ? '' : 'disabled'}>품질 재검수</button><button class="btn sm" id="recomp" data-busy="요청 중…" ${job.terminal ? '' : 'disabled'}>구간 수정 반영 재편집</button></div></div>
        <div class="hint" style="margin-top:6px">순서 변경·구간 수정은 AI 생성 API를 다시 호출하지 않습니다.</div><div id="jobOut"></div></div>` : ''}
      ${groups.map(([title, list]) => `<div class="card"><div class="card-head"><h2>${title} <span class="badge">${list.length}</span></h2>${title === '게시 포함' ? '<span class="hint">권장 순서: 대표 실사 이미지 → 5~10초 영상 → 디테일 이미지</span>' : ''}</div>
        ${list.length ? `<div class="media-grid">${list.map((a, i) => editCard(a, title === '게시 포함' ? i + 1 : null, list.length)).join('')}</div>` : empty(title === '게시 포함' ? '게시할 콘텐츠를 선택하세요.' : '제외된 콘텐츠가 없습니다.')}</div>`).join('')}`;

    bindAssetActions(body, id, async () => { await load(); draw(); });
    body.querySelectorAll('[data-move]').forEach((b) => {
      b.onclick = async () => {
        const ids = included.map((a) => a.id);
        const i = ids.indexOf(Number(b.dataset.id));
        const j = i + Number(b.dataset.move);
        if (j < 0 || j >= ids.length) return;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        const rest = items.filter((a) => !a.include_in_post).map((a) => a.id);
        await api.post(`/products/${id}/assets/reorder`, { ids: [...ids, ...rest] });
        await load(); draw();
      };
    });
    body.querySelectorAll('[data-trim]').forEach((f) => {
      f.onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(f);
        const s = fd.get('s') === '' ? null : Number(fd.get('s'));
        const en = fd.get('e') === '' ? null : Number(fd.get('e'));
        await api.patch(`/assets/${f.dataset.trim}`, { trim_start: s, trim_end: en });
        toast('구간을 저장했습니다. “구간 수정 반영 재편집”으로 최종 영상에 반영하세요.');
      };
    });
    body.querySelector('#reval')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { try { await api.post(`/media/jobs/${job.id}/validate`); toast('재검수를 시작했습니다.'); location.hash = `#/work/${id}/produce`; } catch (x) { body.querySelector('#jobOut').innerHTML = errorBox(x); } }));
    body.querySelector('#recomp')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { try { await api.post('/media/compose', { job_id: job.id }); toast('재편집을 시작했습니다.'); location.hash = `#/work/${id}/produce`; } catch (x) { body.querySelector('#jobOut').innerHTML = errorBox(x); } }));
  };
  await load();
  draw();
}

function editCard(a, order, total) {
  const r = a.review;
  const needsApprove = a.ai_generated && !['pass', 'approved', 'fail'].includes(a.validation_status);
  return `<div class="media ${a.include_in_post ? '' : 'excluded'}">
    ${frame(a, order)}
    <div class="meta">
      <div class="row"><span class="badge">${KIND[a.kind]}</span>${a.validation_status !== 'unchecked' ? statusBadge(a.validation_status, ({ pass: '검수 통과', review: '검토 필요', fail: '불합격', approved: '사용 승인', error: '검수 오류' })[a.validation_status] || a.validation_status) : ''}${a.is_cover ? '<span class="badge brand">대표</span>' : ''}</div>
      <span class="faint">${a.width}×${a.height}${a.source_width && a.source_width !== a.width ? ` (원본 ${a.source_width}×${a.source_height})` : ''}${a.duration ? ` · ${a.duration.toFixed(1)}초` : ''}${a.quality_score != null ? ` · ${a.quality_score}점` : ''}</span>
      <span class="faint">${a.generation_model ? esc(a.generation_model.split('/').slice(-2).join('/')) : esc(SOURCES[a.source_type] || a.source_type)}${a.cost_krw ? ` · ${won(a.cost_krw)}` : ''} · ${ago(a.created_at)}</span>
      ${r?.failure_reasons?.length ? `<details><summary>검수 사유</summary><ul style="margin:4px 0 0;padding-left:16px">${r.failure_reasons.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>` : ''}
      ${a.kind === 'original_video' ? `<form class="row" data-trim="${a.id}" style="gap:4px"><input class="input" name="s" type="number" step="0.1" min="0" placeholder="시작" value="${a.trim_start ?? ''}" style="width:64px;min-height:32px;padding:4px"><input class="input" name="e" type="number" step="0.1" min="0" placeholder="끝" value="${a.trim_end ?? ''}" style="width:64px;min-height:32px;padding:4px"><button class="btn sm">구간</button></form>` : ''}
      ${needsApprove ? `<button class="btn sm" data-approve="${a.id}">결과 확인 후 사용 승인</button>` : ''}
    </div>
    <div class="acts">
      ${order ? `<button data-move="-1" data-id="${a.id}" ${order === 1 ? 'disabled' : ''} aria-label="앞으로">←</button><button data-move="1" data-id="${a.id}" ${order === total ? 'disabled' : ''} aria-label="뒤로">→</button>` : ''}
      <button data-include="${a.id}" data-on="${a.include_in_post ? 1 : 0}">${a.include_in_post ? '제외' : '포함'}</button>
      <button data-cover="${a.id}">대표</button>
      <button onclick="location.href='/api/assets/${a.id}/download'">저장</button>
    </div></div>`;
}

// ================= 5. 게시글 작성 =================
async function stepWrite(env) {
  const { id, p, body, gate, abInfo } = env;
  const d = p().draft || {};
  let validation = d.validation || null;
  gate.ok = () => validation?.ok;
  gate.msg = '게시글 검증을 통과해야 합니다.';
  const { items } = await api.get(`/products/${id}/assets`);
  const mediaIds = items.filter((a) => a.include_in_post).map((a) => a.id);
  body.innerHTML = `
    ${!p().affiliate?.shorten_url ? '<div class="alert bad" style="margin-bottom:12px"><b>파트너스 링크가 없습니다.</b>상품 매칭 단계에서 링크를 먼저 생성하세요.</div>' : ''}
    <div class="card"><div class="card-head"><h2>AI 작성 (Gemini)</h2></div>
      <div class="grid grid-3">
        <div class="field"><label>어조</label><select class="input" id="tone">${['친근한', '담백한 정보형', '꼼꼼한 리뷰 정리형', '짧고 임팩트 있는'].map((t) => `<option ${d.tone === t ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
        <div class="field" style="grid-column:span 2"><label>추가 요청 (선택)</label><input class="input" id="extra" placeholder="예: 자취생 관점 강조"></div>
      </div>
      <label class="row hint" style="margin-top:10px"><input type="checkbox" id="used" ${d.actually_used ? 'checked' : ''}> 이 상품을 실제로 사용해 봤습니다 (체크하지 않으면 실사용 후기 표현을 차단합니다)</label>
      <div class="row" style="margin-top:12px"><button class="btn primary" id="gen" data-busy="작성 중…">${icon('spark')}${d.post_text ? '다시 작성' : '본문·댓글 작성'}</button></div>
      <div id="genOut"></div></div>
    <div class="card"><div class="card-head"><h2>본문</h2><span class="counter" id="cnt"></span></div>
      <textarea class="input" id="post" style="min-height:220px" placeholder="게시물 본문">${esc(d.post_text || '')}</textarea>
      <div class="field" style="margin-top:12px"><label>첫 댓글 (구매 링크)</label><textarea class="input" id="cmt" style="min-height:90px">${esc(d.comment_text || '')}</textarea></div>
      <div class="row" style="margin-top:10px"><button class="btn sm" id="asm">광고 고지·링크 자동 삽입</button><span class="hint">입력 내용은 자동 저장됩니다.</span></div>
      <div id="val" style="margin-top:10px"></div></div>`;
  const post = body.querySelector('#post');
  const cmt = body.querySelector('#cmt');
  const used = body.querySelector('#used');
  const drawVal = () => {
    body.querySelector('#cnt').textContent = `${[...post.value].length} / 500자`;
    const v = validation;
    body.querySelector('#val').innerHTML = !v ? '' : v.ok ? '<div class="alert ok">검증 통과: 광고 고지·링크 위치·표현 기준을 충족합니다.</div>'
      : `<div class="alert bad"><b>수정이 필요합니다</b><ul>${v.issues.map((i) => `<li>${esc(i.message)}</li>`).join('')}</ul></div>`;
    abInfo.textContent = v?.ok ? '검증 통과' : '검증 필요';
  };
  const validate = debounce(async () => {
    try { validation = (await api.post(`/products/${id}/draft/validate`, { post_text: post.value, comment_text: cmt.value, actually_used: used.checked, media_asset_ids: mediaIds })).validation; } catch (x) { validation = null; }
    drawVal();
  }, 500);
  post.oninput = () => { drawVal(); validate(); };
  cmt.oninput = validate;
  used.onchange = validate;
  body.querySelector('#gen').onclick = (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api.post(`/products/${id}/write`, { tone: body.querySelector('#tone').value, actually_used: used.checked, extra: body.querySelector('#extra').value });
      post.value = r.draft.post_text; cmt.value = r.draft.comment_text; validate();
    } catch (x) { body.querySelector('#genOut').innerHTML = errorBox(x); }
  });
  body.querySelector('#asm').onclick = async () => {
    const r = await api.post(`/products/${id}/draft/assemble`, { post_text: post.value.split('\n\n이 포스팅은')[0], comment_text: cmt.value.replace(/\n?👉 https:\/\/link\.coupang\.com\S*/g, '') });
    post.value = r.post_text; cmt.value = r.comment_text; validate();
  };
  drawVal();
  if (post.value) validate();
}

// ================= 6. 예약 =================
async function stepSchedule(env) {
  const { id, p, body, gate, abInfo } = env;
  gate.ok = () => true;
  const [{ items }, pubs] = await Promise.all([api.get(`/products/${id}/assets`), api.get('/publications')]);
  const media = items.filter((a) => a.include_in_post);
  const mine = pubs.items.filter((x) => x.product_id === id);
  const d = p().draft || {};
  abInfo.textContent = `미디어 ${media.length}개 · ${media.length > 1 ? '캐러셀' : media.length ? '단일' : '텍스트'} 게시`;
  body.innerHTML = `
    <div class="grid grid-2">
      <div class="card"><div class="card-head"><h2>게시 미리보기</h2></div>
        <div style="border:1px solid var(--border);border-radius:12px;padding:14px">
          <div class="row" style="gap:8px"><div style="width:32px;height:32px;border-radius:50%;background:var(--surface-2)"></div><b>내 Threads 계정</b></div>
          <div style="white-space:pre-wrap;margin:10px 0;font-size:14px">${esc(d.post_text || '(본문 없음 — 게시글 작성 단계에서 작성하세요)')}</div>
          ${media.length ? `<div class="row" style="flex-wrap:nowrap;overflow-x:auto;gap:6px">${media.map((a) => `<div style="width:120px;flex:none;aspect-ratio:3/4;border-radius:8px;overflow:hidden;background:var(--surface-2);position:relative">${a.thumb_url ? `<img src="${a.thumb_url}" style="width:100%;height:100%;object-fit:cover" alt="">` : ''}${a.asset_type === 'video' ? '<span class="badge" style="position:absolute;left:4px;bottom:4px">영상</span>' : ''}</div>`).join('')}</div>` : ''}
          ${d.comment_text ? `<div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--border);font-size:13px;white-space:pre-wrap"><span class="faint">첫 댓글</span>\n${esc(d.comment_text)}</div>` : ''}
        </div></div>
      <div class="card"><div class="card-head"><h2>예약 설정</h2><span class="hint">시간대: 한국 표준시(KST)</span></div>
        <div class="stack">
          <div class="seg" id="when"><button class="active" data-v="later">예약 게시</button><button data-v="now">지금 게시</button></div>
          <div class="field" id="dtField"><label>게시 일시</label><input class="input" type="datetime-local" id="at" value="${toKstInput()}"></div>
          <ul class="hint" style="margin:0;padding-left:18px"><li>이미지·영상은 Threads 서버가 가져갈 수 있는 서명된 HTTPS 주소로 전달됩니다.</li><li>같은 내용은 중복 게시되지 않습니다.</li><li>AI 소재는 검수 통과 또는 사용 승인된 것만 게시됩니다.</li></ul>
          <button class="btn primary" id="sched" data-busy="예약 중…" ${d.validation?.ok ? '' : 'disabled'}>${d.validation?.ok ? '예약하기' : '게시글 검증 필요'}</button>
          <div id="out"></div>
        </div></div>
    </div>
    <div class="card"><div class="card-head"><h2>이 상품의 게시 기록</h2></div>${mine.length ? pubTable(mine) : empty('게시 기록이 없습니다.')}</div>`;
  let when = 'later';
  body.querySelectorAll('#when button').forEach((b) => { b.onclick = () => { when = b.dataset.v; body.querySelectorAll('#when button').forEach((x) => x.classList.toggle('active', x === b)); body.querySelector('#dtField').hidden = when === 'now'; }; });
  body.querySelector('#sched').onclick = (e) => busy(e.currentTarget, async () => {
    try {
      await api.post('/media/publish', { product_id: id, media_asset_ids: media.map((a) => a.id), post_text: d.post_text, comment_text: d.comment_text, actually_used: !!d.actually_used, scheduled_at: when === 'now' ? new Date().toISOString() : fromKstInput(body.querySelector('#at').value) });
      toast(when === 'now' ? '게시를 시작했습니다.' : '예약했습니다.');
      location.hash = '#/schedule';
    } catch (x) { body.querySelector('#out').innerHTML = errorBox(x); }
  });
}

export function pubTable(list) {
  return `<div class="table-wrap"><table class="table"><thead><tr><th>예약 시각</th><th>상태</th><th>미디어</th><th>결과</th></tr></thead><tbody>
    ${list.map((x) => `<tr><td class="num">${dt(x.scheduled_at)}</td><td>${statusBadge(x.publication_status, x.status_label)}</td><td>${x.media_asset_ids.length}개</td>
      <td>${x.permalink ? `<a href="${esc(x.permalink)}" target="_blank" rel="noopener">게시물 ↗</a>` : x.platform_post_id ? `<span class="mono">${esc(x.platform_post_id)}</span>` : ''}${x.last_error_message ? `<div class="hint" style="color:var(--bad)">${esc(x.last_error_message)}</div>` : ''}</td></tr>`).join('')}
  </tbody></table></div>`;
}
