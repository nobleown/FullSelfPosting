// 영상 워터마크 설정 (계정별): 체크하면 앞으로 편집되는 최종 영상에 문구가 반투명하게 들어가요. 체크 해제하면 넣지 않아요.
import { api, esc, errorBox, debounce } from './core.js';

const POS = { top_left: '왼쪽 위', top_center: '가운데 위', top_right: '오른쪽 위', bottom_left: '왼쪽 아래', bottom_center: '가운데 아래', bottom_right: '오른쪽 아래' };
const SIZE = { small: '작게', medium: '보통', large: '크게' };
// 서버(watermark.js)와 같은 비율: 글자 높이 = 영상 높이 × 비율, 가로 최대 60%
const RATIO = { small: 0.026, medium: 0.034, large: 0.044 };

/**
 * 워터마크 설정 칸을 그린다.
 * @param {HTMLElement} el 넣을 자리
 * @param {{ thumb?: string }} opt 미리보기 배경 이미지
 */
export async function watermarkPanel(el, { thumb } = {}) {
  el.innerHTML = '<div class="hint">워터마크 설정을 불러오는 중…</div>';
  let wm; let maxLen = 24;
  try { const r = await api.get('/watermark'); wm = r.watermark; maxLen = r.max_len || maxLen; } catch (x) { el.innerHTML = errorBox(x); return; }
  let status = '';
  const draft = { ...wm };

  const save = async () => {
    const want = { enabled: draft.enabled, text: draft.text, position: draft.position, size: draft.size };
    if (want.enabled && !String(want.text || '').trim()) { status = '<span class="hint" style="color:var(--warn)">문구를 입력하면 저장돼요.</span>'; paintStatus(); return; }
    status = '<span class="hint">저장 중…</span>'; paintStatus();
    try {
      wm = (await api.put('/watermark', want)).watermark;
      status = `<span class="hint" style="color:var(--ok)">저장됨 · ${wm.enabled ? '앞으로 만드는 영상에 들어가요' : '넣지 않아요'}</span>`;
    } catch (x) { status = errorBox(x); }
    paintStatus();
  };
  const saveSoon = debounce(save, 700);

  const preview = () => {
    const auto = draft.position === 'auto';
    const pos = auto ? 'bottom_left' : draft.position;
    const [v, h] = pos.split('_');
    const text = draft.text || '워터마크 문구';
    const style = [
      v === 'top' ? 'top:4%' : 'bottom:5%',
      h === 'left' ? 'left:4.5%' : h === 'right' ? 'right:4.5%' : 'left:50%;transform:translateX(-50%)',
      // 미리보기 상자 높이 160px 기준으로 같은 비율
      `font-size:${Math.max(7, Math.round(160 * RATIO[draft.size]))}px`,
    ].join(';');
    return `<div class="wm-prev" style="position:relative;width:120px;height:160px;border-radius:10px;overflow:hidden;flex:none;background:${thumb ? `#222 url('${esc(thumb)}') center/cover` : 'linear-gradient(160deg,#8aa,#456)'}">
      ${draft.enabled ? `<span style="position:absolute;${style};max-width:60%;white-space:nowrap;overflow:hidden;color:rgba(255,255,255,.7);text-shadow:0 0 2px rgba(0,0,0,.45);font-weight:700;line-height:1">${esc(text)}</span>` : '<span class="hint" style="position:absolute;inset:auto 0 6px 0;text-align:center;color:#fff;opacity:.8">워터마크 없음</span>'}
      ${draft.enabled && auto ? '<span style="position:absolute;top:4px;left:4px;font-size:9px;background:rgba(0,0,0,.45);color:#fff;border-radius:4px;padding:1px 4px">자동 위치 예시</span>' : ''}
    </div>`;
  };

  const paintStatus = () => { const s = el.querySelector('#wmStatus'); if (s) s.innerHTML = status; };
  const paint = () => {
    el.innerHTML = `
      <label class="row" style="gap:8px;font-weight:600;cursor:pointer"><input type="checkbox" id="wmOn" ${draft.enabled ? 'checked' : ''}>영상에 워터마크 넣기</label>
      <div class="row" style="gap:12px;align-items:flex-start;margin-top:8px;${draft.enabled ? '' : 'opacity:.55'}">
        ${preview()}
        <div class="stack" style="gap:8px;min-width:0;flex:1">
          <div class="field" style="margin:0"><label>문구 (최대 ${maxLen}자)</label><input class="input" id="wmText" maxlength="${maxLen}" placeholder="예: @내계정 또는 내 채널 이름" value="${esc(draft.text || '')}" ${draft.enabled ? '' : 'disabled'}></div>
          <div class="field" style="margin:0"><label>위치</label><div class="row" style="gap:4px;flex-wrap:wrap">
            <button type="button" class="btn sm ${draft.position === 'auto' ? 'primary' : ''}" data-wmpos="auto" ${draft.enabled ? '' : 'disabled'} title="영상마다 상품·손과 겹치지 않는 가장 빈 모서리에 넣어요">자동 (추천)</button>
            ${Object.entries(POS).map(([k, v]) => `<button type="button" class="btn sm ${draft.position === k ? 'primary' : ''}" data-wmpos="${k}" ${draft.enabled ? '' : 'disabled'}>${v}</button>`).join('')}</div></div>
          <div class="field" style="margin:0"><label>크기</label><div class="row" style="gap:4px">${Object.entries(SIZE).map(([k, v]) => `<button type="button" class="btn sm ${draft.size === k ? 'primary' : ''}" data-wmsize="${k}" ${draft.enabled ? '' : 'disabled'}>${v}</button>`).join('')}</div></div>
        </div>
      </div>
      <div class="hint" style="margin-top:6px">반투명 글자로 가장자리에 작게 넣고, 그 자리가 밝으면 어두운 글자로 바꿔 영상을 가리지 않게 해요. 자동은 영상마다 가장 덜 복잡한 모서리를 고르고, 스레드 음소거 버튼이 있는 오른쪽 아래는 되도록 피해요. 설정은 이 계정의 앞으로 만드는 영상 전체에 적용돼요(이미 만든 영상은 '다시 편집'하면 반영돼요).</div>
      <div id="wmStatus" style="margin-top:4px">${status}</div>`;
    el.querySelector('#wmOn').onchange = (e) => { draft.enabled = e.target.checked; paint(); if (!draft.enabled || draft.text) save(); else { status = '<span class="hint" style="color:var(--warn)">문구를 입력하면 저장돼요.</span>'; paintStatus(); el.querySelector('#wmText')?.focus(); } };
    const t = el.querySelector('#wmText');
    if (t) t.oninput = () => { draft.text = t.value; const p = el.querySelector('.wm-prev'); if (p) p.outerHTML = preview(); saveSoon(); };
    el.querySelectorAll('[data-wmpos]').forEach((b) => { b.onclick = () => { draft.position = b.dataset.wmpos; paint(); save(); }; });
    el.querySelectorAll('[data-wmsize]').forEach((b) => { b.onclick = () => { draft.size = b.dataset.wmsize; paint(); save(); }; });
  };
  paint();
  return { get: () => wm };
}

/** 작업 결과 한 줄: 워터마크가 들어갔는지 */
export function watermarkNote(w) {
  if (!w) return '';
  if (w.error) return `<div class="hint" style="color:var(--warn)">워터마크를 넣지 못했어요: ${esc(w.error)}</div>`;
  return `<div class="hint">워터마크 "${esc(w.text)}" · ${esc(POS[w.position] || w.position)}${w.requested === 'auto' ? ' (자동)' : ''}</div>`;
}
