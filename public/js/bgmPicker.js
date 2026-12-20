// 영상 배경음악(BGM) 고르기 (2026-12-17 사용자 요청) + 무음 체크 (2026-12-19 사용자 요청)
// 발행 단계·예약 고치기에서 같은 카드를 쓴다:
//   🤖 AI 자동 선택 · 🎵 곡 직접 고르기(목록 + ▶ 미리듣기) · 🔇 BGM 안 넣기(원래 소리만)
// 소리 정책: 기본은 원래 소리 유지(BGM 은 그 위에 섞임). '무음' 체크 시에만 원래 소리도 BGM 도 없이 무음으로 게시.
// 보관함은 운영자 관리 → BGM 과 같은 곳(/data/bgm)이고, 켜 둔 곡만 보인다.
import { api, esc, toast } from './core.js';

/** 예약(publication)에서 지금 고른 BGM 상태 — 새 글은 auto */
export function bgmState(src) {
  const mode = src?.bgm_mode === 'none' ? 'none' : src?.bgm_mode === 'pick' && Number(src?.bgm_track_id) > 0 ? 'pick' : 'auto';
  return { mode, track_id: mode === 'pick' ? Number(src.bgm_track_id) : null, mute: !!src?.mute };
}

/** 같은 선택인지 (예약 고치기에서 바뀐 것만 저장하려고) */
export const bgmSame = (a, b) => a?.mode === b?.mode && !!a?.mute === !!b?.mute && (a?.mode !== 'pick' || Number(a?.track_id) === Number(b?.track_id));

/** 발행·예약 요청 본문에 넣을 값 */
export function bgmPayload(st) {
  const mute = !!st?.mute;
  if (st?.mode === 'none') return { bgm_mode: 'none', bgm_track_id: null, mute };
  if (st?.mode === 'pick' && st.track_id) return { bgm_mode: 'pick', bgm_track_id: st.track_id, mute };
  return { bgm_mode: 'auto', bgm_track_id: null, mute };
}

/** 한 줄 요약 (확인 창·예약 목록) */
export function bgmLabel(st, info) {
  if (st?.mute) return '무음 (소리 없이)';
  if (st?.mode === 'none') return 'BGM 없음 · 원래 소리만';
  if (st?.mode === 'pick') return (info?.items || []).find((t) => t.id === Number(st.track_id))?.title || '고른 곡';
  return 'AI 자동 선택';
}

/** 켜 둔 BGM 목록 (없으면 빈 목록 — 화면은 그대로) */
export async function loadBgm() {
  try { return await api.get('/bgm'); } catch { return { items: [], enabled: true, is_admin: false }; }
}

const MODES = [
  ['auto', '🤖 AI 자동 선택', '상품·영상 분위기에 맞는 곡을 AI가 골라요'],
  ['pick', '🎵 곡 직접 고르기', '보관함에서 곡을 고르고 들어 볼 수 있어요'],
  ['none', '🎙 BGM 안 넣기', '원래 소리만 나가요'],
];

/**
 * BGM 카드 만들기. st 는 bgmState() 로 받은 객체를 그대로 넘기고, 화면에서 고르면 이 객체가 바뀐다.
 * 반환 { el, stop } — stop 은 미리듣기를 멈춘다(모달을 닫을 때).
 */
export function bgmCard(info, st, { idPrefix = 'bgm', onChange = () => {} } = {}) {
  let data = info || { items: [], enabled: true };
  const el = document.createElement('div');
  el.className = 'card';
  el.id = `${idPrefix}Card`;
  let playing = null;
  // 골라 둔 곡이 보관함에서 빠졌으면(지워짐·꺼짐) 자동 선택으로 돌리고 알려 준다
  let notice = '';
  if (st.mode === 'pick' && !data.items.some((t) => t.id === Number(st.track_id))) {
    notice = '골라 두었던 곡이 보관함에서 빠져 있어요. 그 곡이 없으면 AI 자동 선택으로 들어가요 — 다른 곡을 고르거나 자동을 그대로 두세요.';
    st.mode = 'auto';
    st.track_id = null;
  }

  el.innerHTML = `
    <div class="card-head"><div><h2>🎵 영상 소리 · 배경음악 (BGM)</h2><div class="hint">기본은 원래 소리를 유지하고, BGM 은 그 위에 섞여요. 스레드·인스타그램·페이스북 공통 영상에 적용돼요.</div></div></div>
    <div id="${idPrefix}Off"></div>
    ${notice ? `<div class="alert warn" style="margin-bottom:10px">${esc(notice)}</div>` : ''}
    <div class="mode-pick" style="grid-template-columns:repeat(auto-fit,minmax(180px,1fr))">
      ${MODES.map(([v, t, h]) => `<label class="chip" data-mode="${v}" style="flex-direction:column;align-items:flex-start;gap:2px;padding:10px 12px;cursor:pointer;border-color:${st.mode === v ? 'var(--brand)' : 'var(--border)'}">
        <span class="row" style="gap:6px"><input type="radio" name="${idPrefix}Mode" value="${v}" ${st.mode === v ? 'checked' : ''}><b>${t}</b></span>
        <span class="hint" style="padding-left:22px">${h}</span></label>`).join('')}
    </div>
    <div id="${idPrefix}List" style="margin-top:12px"></div>
    <label class="chip" style="margin-top:12px;flex-direction:column;align-items:flex-start;gap:2px;padding:10px 12px;cursor:pointer;border-color:${st.mute ? 'var(--brand)' : 'var(--border)'}">
      <span class="row" style="gap:6px"><input type="checkbox" id="${idPrefix}Mute" ${st.mute ? 'checked' : ''}><b>🔇 무음으로 올리기</b></span>
      <span class="hint" style="padding-left:22px">체크하면 원래 소리와 BGM 없이 무음으로 올라가요. 체크하지 않으면 원래 소리가 그대로 나가요.</span>
    </label>
    <audio id="${idPrefix}Audio" preload="none"></audio>`;

  const audio = el.querySelector(`#${idPrefix}Audio`);
  const listEl = el.querySelector(`#${idPrefix}List`);
  const offEl = el.querySelector(`#${idPrefix}Off`);

  const stopAudio = () => { playing = null; try { audio.pause(); } catch { /* 이미 멈춤 */ } syncPlay(); };
  const syncPlay = () => {
    listEl.querySelectorAll('[data-play]').forEach((b) => {
      const on = playing === Number(b.dataset.play);
      b.textContent = on ? '⏸ 정지' : '▶ 미리듣기';
      b.classList.toggle('primary', on);
    });
  };
  const syncModes = () => {
    el.querySelectorAll(`input[name="${idPrefix}Mode"]`).forEach((r) => { r.checked = r.value === st.mode; });
    el.querySelectorAll('[data-mode]').forEach((l) => { l.style.borderColor = l.dataset.mode === st.mode ? 'var(--brand)' : 'var(--border)'; });
    if (st.mode !== 'pick') stopAudio();
  };

  const drawList = () => {
    listEl.style.display = st.mode === 'pick' ? '' : 'none';
    if (!data.items.length) {
      listEl.innerHTML = `<div class="alert info" style="margin:0">
        <b>아직 등록된 BGM이 없어요.</b>
        ${data.is_admin
    ? `<div style="margin-top:8px">무료 상업용 음원(MP3·M4A·WAV·OGG · ${Math.round((data.max_bytes || 0) / 1048576) || 30}MB 이하)을 여기서 바로 올릴 수 있어요.
          <div class="row" style="gap:8px;margin-top:8px;flex-wrap:wrap;align-items:flex-end">
            <div class="field" style="margin:0"><label>분위기</label><select class="input" id="${idPrefix}Mood">${(data.moods || []).map((m) => `<option value="${m.id}">${esc(m.label)}</option>`).join('')}</select></div>
            <input type="file" id="${idPrefix}File" accept="audio/*,.mp3,.m4a,.wav,.ogg" style="flex:1;min-width:180px">
            <button type="button" class="btn sm primary" id="${idPrefix}Up">올리기</button>
          </div>
          <div class="hint" style="margin-top:6px">올린 곡은 운영자 관리 → BGM 과 같은 보관함에 들어가고, 다음 글에서도 고를 수 있어요.</div></div>`
    : '<div class="hint" style="margin-top:4px">운영자 관리 → BGM 에서 무료 상업용 음원을 올리면 여기서 고를 수 있어요.</div>'}
      </div>`;
      const up = listEl.querySelector(`#${idPrefix}Up`);
      if (up) {
        up.onclick = async (e) => {
          const file = listEl.querySelector(`#${idPrefix}File`).files[0];
          if (!file) { toast('올릴 음원 파일을 골라 주세요.', 'warn'); return; }
          const mood = listEl.querySelector(`#${idPrefix}Mood`).value;
          up.disabled = true; up.textContent = '올리는 중…';
          try {
            const r = await api.upload(`/admin/bgm?mood=${encodeURIComponent(mood)}&filename=${encodeURIComponent(file.name)}`, file, { timeoutMs: 3 * 60000 });
            toast(`BGM "${r.track?.title || file.name}" 을(를) 올렸어요.`);
            data = await loadBgm();
            if (r.track?.id) { st.mode = 'pick'; st.track_id = Number(r.track.id); }
            syncModes(); drawList(); onChange();
          } catch (x) {
            toast(x.message, 'bad');
            up.disabled = false; up.textContent = '올리기';
          }
        };
      }
      return;
    }
    listEl.innerHTML = `<div class="stack" style="gap:6px">${data.items.map((t) => `
      <div class="row between" style="gap:8px;border:1px solid ${st.mode === 'pick' && Number(st.track_id) === t.id ? 'var(--brand)' : 'var(--border)'};border-radius:10px;padding:8px 10px">
        <label class="row" style="gap:8px;cursor:pointer;min-width:0;align-items:flex-start">
          <input type="radio" name="${idPrefix}Track" value="${t.id}" ${Number(st.track_id) === t.id ? 'checked' : ''}>
          <span style="min-width:0"><b>${esc(t.title)}</b> <span class="badge">${esc(t.mood_label || '')}</span> <span class="hint">${esc(t.duration_text || '')}</span></span>
        </label>
        <button type="button" class="btn sm ghost" data-play="${t.id}">▶ 미리듣기</button>
      </div>`).join('')}</div>
      <div class="hint" style="margin-top:6px">▶ 를 누르면 이 자리에서 들어 볼 수 있어요. 곡을 누르면 그 곡으로 정해져요.</div>`;
    listEl.querySelectorAll(`input[name="${idPrefix}Track"]`).forEach((r) => {
      r.onchange = () => {
        st.mode = 'pick';
        st.track_id = Number(r.value);
        syncModes(); drawList(); onChange();
      };
    });
    listEl.querySelectorAll('[data-play]').forEach((b) => {
      b.onclick = async (e) => {
        e.preventDefault(); e.stopPropagation();
        const t = data.items.find((x) => x.id === Number(b.dataset.play));
        if (!t) return;
        if (playing === t.id) { stopAudio(); return; }
        playing = t.id;
        audio.src = t.url;
        try { await audio.play(); } catch { playing = null; stopAudio(); toast('미리듣기를 시작하지 못했어요. 브라우저에서 소리를 켜고 다시 눌러 주세요.', 'warn'); }
        syncPlay();
      };
    });
    syncPlay();
  };

  audio.onended = () => { playing = null; syncPlay(); };

  el.querySelectorAll(`input[name="${idPrefix}Mode"]`).forEach((r) => {
    r.onchange = () => {
      st.mode = r.value;
      if (st.mode === 'pick' && !st.track_id && data.items.length) st.track_id = data.items[0].id;
      syncModes(); drawList(); syncMute(); onChange();
    };
  });

  // 무음 체크: 켜면 BGM 선택은 의미가 없어 흐리게 (값은 그대로 두어 끄면 원래 선택으로 돌아옴)
  const muteEl = el.querySelector(`#${idPrefix}Mute`);
  const syncMute = () => {
    muteEl.checked = !!st.mute;
    muteEl.closest('label').style.borderColor = st.mute ? 'var(--brand)' : 'var(--border)';
    el.querySelectorAll(`input[name="${idPrefix}Mode"], input[name="${idPrefix}Track"]`).forEach((r) => { r.disabled = !!st.mute; });
    listEl.style.opacity = st.mute ? '0.45' : '';
    if (st.mute) stopAudio();
  };
  muteEl.onchange = () => { st.mute = muteEl.checked; syncMute(); onChange(); };
  syncMute();

  // 운영자가 BGM 자동 삽입을 꺼 둔 경우 — 고른 곡도 들어가지 않는다
  if (data.enabled === false) {
    offEl.innerHTML = '<div class="alert warn" style="margin-bottom:10px">운영자가 <b>BGM 자동 삽입</b>을 꺼 두어서 지금은 어떤 곡을 골라도 영상에 들어가지 않아요. <a href="#/admin">운영자 관리 → BGM</a>에서 켤 수 있어요.</div>';
  }

  drawList();
  // 모달이 닫히거나 화면이 바뀌면 미리듣기를 멈춘다
  const watch = () => {
    if (el.isConnected) return;
    stopAudio();
    document.removeEventListener('click', watch, true);
    document.removeEventListener('keydown', watch, true);
  };
  document.addEventListener('click', watch, true);
  document.addEventListener('keydown', watch, true);
  return { el, stop: stopAudio };
}
