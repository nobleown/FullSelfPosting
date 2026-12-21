import { api, dt, errorBox, busy, toast } from '../core.js';

/** 제작 가이드 (운영자 전용): 말랑이·찰떡이가 작업 전에 읽는 최신 규칙 문서 */
export async function render({ el, setTitle }) {
  setTitle('제작 가이드');
  el.innerHTML = `
    <div class="page-head"><div><h1>제작 가이드</h1><p>작업 전에 먼저 읽는 최신 제작 규칙입니다. 여기서 수정하면 다음 작업부터 바로 적용됩니다.</p></div></div>
    <div class="card">
      <div class="card-head"><h2>가이드 내용</h2><span class="hint" id="guideMeta"></span></div>
      <div id="guideOut"></div>
      <pre id="guideView" style="white-space:pre-wrap;word-break:break-word;line-height:1.7;margin:0;font:inherit"></pre>
      <textarea class="input" id="guideEdit" style="display:none;min-height:60vh;line-height:1.7" aria-label="가이드 내용 수정"></textarea>
      <div class="row" style="margin-top:12px;gap:8px">
        <button class="btn" id="guideEditBtn">수정</button>
        <button class="btn primary" id="guideSaveBtn" style="display:none">저장</button>
        <button class="btn" id="guideCancelBtn" style="display:none">취소</button>
      </div>
    </div>`;

  const view = el.querySelector('#guideView');
  const edit = el.querySelector('#guideEdit');
  const meta = el.querySelector('#guideMeta');
  const out = el.querySelector('#guideOut');
  const editBtn = el.querySelector('#guideEditBtn');
  const saveBtn = el.querySelector('#guideSaveBtn');
  const cancelBtn = el.querySelector('#guideCancelBtn');
  let content = '';
  let updatedAt = null;

  const show = (guide) => {
    content = guide.content || '';
    if (guide.updated_at) updatedAt = guide.updated_at;
    view.textContent = content;
    edit.value = content;
    meta.textContent = updatedAt ? `마지막 수정 ${dt(updatedAt)}` : '';
    view.style.display = '';
    edit.style.display = 'none';
    editBtn.style.display = '';
    saveBtn.style.display = 'none';
    cancelBtn.style.display = 'none';
  };

  try {
    show((await api.get('/admin/guide')).guide);
  } catch (x) {
    out.innerHTML = errorBox(x);
    editBtn.disabled = true;
    return;
  }

  editBtn.onclick = () => {
    edit.value = content;
    view.style.display = 'none';
    edit.style.display = '';
    editBtn.style.display = 'none';
    saveBtn.style.display = '';
    cancelBtn.style.display = '';
    edit.focus();
  };
  cancelBtn.onclick = () => show({ content });
  saveBtn.onclick = () => busy(saveBtn, async () => {
    try {
      const r = await api.put('/admin/guide', { content: edit.value });
      show(r.guide);
      toast('가이드를 저장했어요. 다음 작업부터 적용돼요.');
    } catch (x) {
      out.innerHTML = errorBox(x);
    }
  });
}
