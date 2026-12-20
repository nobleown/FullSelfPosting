import { api, esc, linkNoText, dt, errorBox, busy, toast, statusBadge, confirmBox, modal } from '../core.js';

const PERSONA_OPTS = { age: ['20대', '30대', '40대 초반', '40대 후반', '50대+', '무관'], gender: ['남자', '여자', '무관'], job: ['직장인', '자영업', '사업', '주부', '학생', '무관'], tone: ['스레드 썰체', '발랄한 해요체', '친근한 반말', '다정한 존댓말', '담백한 정보체', '유머러스'] };
const PERSONA_LABEL = { age: '연령', gender: '성별', job: '직업', tone: '말투' };
/** 화자·말투 방식: auto(디폴트, AI가 고름) / custom(저장한 캐릭터) */
const personaModeOf = (p) => (p && p.mode === 'custom' ? 'custom' : 'auto');
const personaSummary = (p) => {
  if (!p) return '';
  const vals = ['age', 'gender', 'job', 'tone'].map((k) => p[k]).filter(Boolean);
  return personaModeOf(p) === 'custom' ? `🎭 캐릭터 설정${vals.length ? ` · ${vals.join(' · ')}` : ''}` : '🤖 AI 완전자동';
};

const FIELD_LABEL = { api_key: 'API Key', access_token: 'Access Token (장기 토큰)', user_id: 'Threads 사용자 ID', access_key: 'Access Key', secret_key: 'Secret Key', channel_id: '기존 채널 아이디 (레거시·과거 리포트)', channel_id_threads: '스레드 채널 아이디', channel_id_instagram: '인스타그램 채널 아이디', channel_id_facebook: '페이스북 채널 아이디' };
/** 채널별 아이디 필드 → 플랫폼 */
const CHANNEL_PLATFORM = { channel_id_threads: 'threads', channel_id_instagram: 'instagram', channel_id_facebook: 'facebook' };
/** 비밀값이 아닌 선택 항목: 지금 값을 그대로 보여주고, 지우고 저장하면 뺀다 */
const OPTIONAL_HINT = {
  channel_id: '기존에 쓰던 단일 채널 아이디(운영값 <b>headbuyer</b>)예요. 과거 링크·리포트 매칭용으로 그대로 둬요. 아래 채널별 아이디를 비워 두면 이 값(또는 운영 기본값)을 써요.',
  channel_id_threads: '스레드 본문·첫 댓글에 붙는 쿠팡파트너스 링크의 채널 아이디예요. 운영 기본값 <b>buyerthread</b> — 쿠팡파트너스 사이트의 <b>채널 아이디 관리</b>에 등록한 값을 그대로 넣어요. <b>등록하지 않은 값을 넣으면 수익이 정산되지 않을 수 있어요.</b>',
  channel_id_instagram: '인포크 프로필링크에 등록·복사하는 쿠팡 링크의 채널 아이디예요. 운영 기본값 <b>buyerinsta</b>.',
  channel_id_facebook: '페이스북 본문·첫 댓글에 붙는 쿠팡 링크의 채널 아이디예요. 운영 기본값 <b>buyerfacebook</b>.',
};
const GUIDE = {
  gemini: 'Google AI Studio 에서 발급한 API 키. 연결 테스트는 모델 목록 조회(무과금)로 확인합니다.',
  threads: 'Meta 개발자 앱 → 사용 사례 “Threads API 액세스” → 설정 → 아래쪽 “사용자 토큰 생성기”에서 게시할 Threads 계정 옆 “액세스 토큰 생성”을 눌러 나온 장기 토큰(60일, 보통 TH로 시작)을 붙여넣으세요. 사용자 ID 칸은 비워두면 토큰으로 자동 확인합니다(이메일 아님). 만료 전에 자동 갱신돼요.',
  tikhub: 'TikHub 대시보드의 API 토큰. 401=토큰 오류, 402=잔액/구독 부족, 400=요청 형식(엔드포인트) 오류로 구분해 안내합니다.',
  coupang: '쿠팡파트너스 > 추가 기능 > Open API 의 Access/Secret Key. 상품 검색 API는 시간당 호출 제한이 있습니다.',
  anthropic: 'Anthropic 콘솔(platform.claude.com) → API Keys 에서 발급한 키(sk-ant-로 시작)를 넣으세요. 결제 → 크레딧을 충전해야 호출돼요(선불, 쓴 만큼 차감). 연결하면 쇼핑 스레드 글 작성에 Claude Sonnet 5.5를 사용해요. 연결 테스트는 모델 정보 조회(무과금)로 확인합니다.',
  google_vision: '선택 사항. Google Cloud 콘솔 → API 및 서비스 → "Cloud Vision API" 사용 설정 → 사용자 인증 정보에서 API 키를 만들어 넣으세요(결제 계정 필요, 월 1,000회 무료 뒤 1,000회당 약 $3.5). 넣으면 상품 찾기 때 원본 상품 사진으로 같은 사진을 쓴 쿠팡 페이지를 먼저 찾아요. 연결 테스트는 빈 요청으로 키만 확인합니다(무과금).',
  serpapi: '선택 사항. serpapi.com 계정의 API Key. Google Lens 결과로 쿠팡 같은 상품을 찾아요. 무료 요금제(월 250회, Google Lens 포함)로도 쓸 수 있고, 상품 찾기 1번에 1~3회 써요(같은 사진은 14일 동안 다시 검색하지 않음). 다 쓰면 그달은 이 단계만 건너뛰어요. 원본 상품 사진을 15분짜리 임시 주소로 SerpApi에 보내요. 연결 테스트는 계정 조회(무과금)입니다.',
  fal: 'fal.ai 대시보드 → API Keys 의 키 1개로 이미지 모델을 호출합니다(키는 모델별이 아님). 크레딧이 떨어지면 AI 이미지는 Gemini로 자동 전환돼요. 어떤 모델·화질을 쓸지는 이 사이트가 요청마다 정합니다. 연결 테스트는 무과금 상태 조회로만 확인합니다.',
};
const STATUS_LABEL = { connected: '연결됨', error: '오류', untested: '테스트 필요', not_configured: '미연결' };

export async function render({ el, setTitle, user, query }) {
  setTitle('API 연결');
  async function load() {
    const [{ items }, acc, soc] = await Promise.all([api.get('/connections'), api.get('/threads-accounts'), api.get('/social-accounts').catch(() => ({ items: [] }))]);
    el.innerHTML = `
      <div class="page-head"><div><h1>API 연결</h1><p>비밀값은 서버에 암호화 저장되며 화면에는 마스킹된 값만 표시됩니다.</p></div></div>
      ${accountsCard((accList = acc.items))}
      ${socialCard((socList = soc.items))}
      <div class="grid grid-2">${items.map(card).join('')}</div>`;
    el.querySelectorAll('form[data-p]').forEach(bind);
    bindExchange();
    bindAccounts();
    bindSocial();
    if (query?.focus === 'social') el.querySelector('#c-social')?.scrollIntoView({ block: 'start' });
  }

  // ---------- 인스타그램·페이스북 (2026-12-15) ----------
  let socList = [];
  const PLAT = { instagram: { label: '인스타그램', icon: '📸' }, facebook: { label: '페이스북 페이지', icon: '📘' } };
  function socialCard(list) {
    const row = (x) => {
      const s = x.settings || {};
      return `<div class="acc-row" data-soc="${x.id}">
        <div class="acc-av">${x.picture ? `<img src="${esc(x.picture)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : PLAT[x.platform].icon}</div>
        <div style="min-width:0;flex:1">
          <div class="row" style="gap:6px"><span class="badge">${PLAT[x.platform].icon} ${PLAT[x.platform].label}</span><b>${esc(x.display)}</b>${x.is_default ? '<span class="badge brand">⭐ 기본</span>' : ''}${statusBadge(x.status, STATUS_LABEL[x.status] || x.status)}</div>
          <div class="hint">${x.last_tested_at ? `확인 ${dt(x.last_tested_at)}` : '연결 테스트 필요'}${x.token_expires_at ? ` · 토큰 만료 ${dt(x.token_expires_at)} ${x.token_kind === 'meta' ? '(만료 전에 새 토큰으로 교체)' : '(자동 갱신)'}` : ''} · 토큰 ${esc(x.masked_token || '')}</div>
          ${x.platform === 'instagram' ? `<div class="hint">${/\{키워드\}/.test(`${s.body_block}\n${s.comment_block}`) ? `댓글 키워드 <b>"${esc(s.dm_keyword)}"</b> · ` : ''}계정 <b>${esc(s.handle || '-')}</b> · 다음 프로필링크 번호 <b>${esc(linkNoText(s.next_link_no))}</b> · 광고 표시 ${s.disclosure === 'top' ? '본문 맨 앞' : '본문 끝'}</div>` : '<div class="hint">Threads와 같은 본문 + 첫 댓글(쿠팡파트너스 링크·광고 표시)로 올려요.</div>'}
          ${x.last_error_message ? `<div class="hint" style="color:var(--bad)">${esc(x.last_error_message)}</div>` : ''}
          <div class="row" style="gap:6px;margin-top:6px">
            ${x.is_default ? '' : '<button type="button" class="btn sm" data-s="default">기본으로</button>'}
            <button type="button" class="btn sm" data-s="edit">${x.platform === 'instagram' ? '설정·고정 문구' : '수정'}</button>
            <button type="button" class="btn sm" data-s="test" data-busy="확인 중…">연결 테스트</button>
            <span class="spacer"></span><button type="button" class="btn sm ghost danger" data-s="del">삭제</button>
          </div><div class="sout"></div>
        </div></div>`;
    };
    return `<div class="card" id="c-social">
      <div class="card-head"><div><h2>인스타그램 · 페이스북 <span class="badge">${list.length}개</span></h2>
        <div class="hint">연결하면 발행 단계에서 Threads와 <b>같은 미디어·같은 예약 시간</b>으로 함께 올릴 수 있어요. 페이스북은 Threads처럼 본문 + 댓글 링크, 인스타그램은 고정 문구(프로필링크 번호 안내)가 들어간 인스타그램용 본문 + 고정 댓글로 올려요.</div></div></div>
      ${list.length ? `<div class="stack" style="gap:10px">${list.map(row).join('')}</div>` : '<div class="alert info">아직 연결된 인스타그램·페이스북 계정이 없어요.</div>'}
      <div class="row" style="gap:8px;margin-top:10px;flex-wrap:wrap">
        <button type="button" class="acc-add" id="igAddBtn" style="flex:1;min-width:200px">＋ 인스타그램 계정 추가</button>
        <button type="button" class="acc-add" id="fbAddBtn" style="flex:1;min-width:200px">＋ 페이스북 페이지 추가</button>
      </div>
    </div>`;
  }
  const igFields = (s = {}) => `
    <div class="grid grid-2">
      <div class="field"><label>댓글 키워드 (고정 문구에 {키워드}를 넣어 댓글 DM을 쓸 때만 · 인포크 자동 DM 키워드와 같게)</label><input class="input" name="dm_keyword" maxlength="20" value="${esc(s.dm_keyword || '나도')}"></div>
      <div class="field"><label>바로가기 계정 (비우면 연결한 계정)</label><input class="input" name="handle" maxlength="31" value="${esc(s.handle || '')}" placeholder="@headbuyer.zip"></div>
      <div class="field"><label>다음 프로필링크 번호 (인포크에 이어서 붙일 번호)</label><input class="input" name="next_link_no" inputmode="numeric" autocomplete="off" placeholder="예: 025" value="${esc(linkNoText(s.next_link_no || 1))}"><div class="hint">인포크 마지막 번호 + 1 (024까지 있으면 025). 숫자만 넣으면 돼요 — 점(.)은 인포크 제목에 자동으로 붙어요</div></div>
      <div class="field"><label>쿠팡파트너스 광고 표시 위치</label><select class="input" name="disclosure"><option value="end" ${s.disclosure !== 'top' ? 'selected' : ''}>본문 끝 (해시태그 위)</option><option value="top" ${s.disclosure === 'top' ? 'selected' : ''}>본문 맨 앞 (공정위 지침 권장 위치)</option></select></div>
    </div>`;
  const igBlocks = (s = {}) => `
    <div class="field"><label>본문 고정 문구 (첫 줄 다음·마무리 다음 두 번 들어가요) — {번호} {계정} 자리는 자동으로 채워요 ({키워드}를 넣으면 댓글 키워드)</label><textarea class="input" name="body_block" rows="4">${esc(s.body_block || '')}</textarea></div>
    <div class="field"><label>고정 댓글</label><textarea class="input" name="comment_block" rows="2">${esc(s.comment_block || '')}</textarea></div>`;
  const igSettingsOf = (fd) => {
    const o = { dm_keyword: fd.get('dm_keyword'), handle: fd.get('handle'), next_link_no: Number(String(fd.get('next_link_no') || '').trim().replace(/[.\s]+$/, '')), disclosure: fd.get('disclosure') };
    if (fd.get('body_block') != null) { o.body_block = fd.get('body_block'); o.comment_block = fd.get('comment_block'); }
    return o;
  };
  function addInstagram() {
    const m = modal(`<h2 style="margin:0 0 4px">인스타그램 계정 추가</h2>
      <p class="hint" style="margin:0 0 12px">인스타그램은 <b>프로페셔널 계정(비즈니스·크리에이터)</b>만 API로 게시할 수 있어요. Meta 개발자 앱은 지금 Threads에 쓰는 앱 그대로 써도 돼요.</p>
      <ol class="hint" style="margin:0 0 14px;padding-left:18px;line-height:1.7">
        <li>인스타그램 앱 → 설정 → 계정 유형 및 도구 → <b>프로페셔널 계정으로 전환</b></li>
        <li>Meta 개발자 앱 → 사용 사례 추가 → <b>Instagram API</b> → "Instagram 로그인을 통한 API 설정"</li>
        <li>앱이 개발 모드면 앱 역할에 게시할 인스타그램 계정을 <b>Instagram 테스터</b>로 추가하고, 인스타그램에서 초대를 수락</li>
        <li>"액세스 토큰 생성"에서 게시할 계정 옆 <b>토큰 생성</b> → 나온 토큰을 <b>복사 버튼</b>으로 통째로 붙여넣기. IGAA…로 시작하는 토큰(60일, 자동 갱신)도, 새로 만든 앱에서 나오는 <b>EAA…</b>로 시작하는 토큰도 돼요 — 권한: instagram_business_basic · instagram_business_content_publish · instagram_business_manage_comments</li>
      </ol>
      <form class="stack" style="gap:12px" autocomplete="off">
        <div class="field"><label>인스타그램 액세스 토큰</label><input ${SECRET} name="access_token" required placeholder="토큰 붙여넣기 (IGAA… 또는 EAA…로 시작)"></div>
        <div class="field"><label>인스타그램 계정 ID (선택 · EAA…로 시작하는 토큰일 때)</label><input class="input" type="text" name="ig_user_id" inputmode="numeric" autocomplete="off" data-lpignore="true" data-1p-ignore placeholder="예: 17841429477293240 (비우면 토큰으로 찾아요)">
          <div class="hint">Meta "토큰 생성" 창에서 계정 이름(예: deuktem.fairy) 바로 아래 보이는 1784…로 시작하는 숫자예요.</div></div>
        <div class="accts"></div>
        <div class="field"><label>계정 이름 (선택)</label><input class="input" type="text" name="acc_name" maxlength="40" autocomplete="off" data-lpignore="true" data-1p-ignore placeholder="비우면 @아이디로 표시"></div>
        ${igFields({})}
        <div class="out"></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>취소</button><button class="btn primary" data-busy="계정 확인 중…">추가</button></div>
      </form>`, { wide: true });
    const form = m.el.querySelector('form');
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      busy(e.submitter, async () => {
        try {
          const r = await api.post('/social-accounts/instagram', { access_token: fd.get('access_token'), label: fd.get('acc_name'), ig_user_id: String(fd.get('ig_pick') || fd.get('ig_user_id') || '').trim() || undefined });
          if (r.choose) {
            form.querySelector('.accts').innerHTML = `<div class="field"><label>이 토큰으로 올릴 수 있는 계정이 여러 개예요. 골라 주세요</label>${r.choose.map((a, i) => `<label class="row" style="gap:8px"><input type="radio" name="ig_pick" value="${esc(a.id)}" ${i ? '' : 'checked'}> ${a.username ? `@${esc(a.username)}` : esc(a.name || a.id)}</label>`).join('')}</div>`;
            return;
          }
          const set = igSettingsOf(fd);
          if (!set.handle) delete set.handle;
          await api.put(`/social-accounts/${r.account.id}`, { settings: set });
          m.close(); toast(`${r.account.display} 인스타그램 계정을 연결했어요.`); load();
        } catch (x) {
          form.querySelector('.out').innerHTML = errorBox(x);
          // 계정 ID 가 필요하면 그 칸을 눈에 띄게 표시하고 커서를 옮김
          const idf = x.fields?.includes('ig_user_id') && form.querySelector('[name=ig_user_id]');
          if (idf) { idf.style.outline = '2px solid #dc2626'; idf.style.outlineOffset = '1px'; idf.scrollIntoView({ block: 'center', behavior: 'smooth' }); idf.focus(); }
        }
      });
    };
  }
  function addFacebook() {
    const m = modal(`<h2 style="margin:0 0 4px">페이스북 페이지 추가</h2>
      <p class="hint" style="margin:0 0 12px">페이스북은 <b>페이지</b>에만 API로 올릴 수 있어요 (개인 프로필은 불가). 페이지가 없으면 페이스북에서 먼저 만들어 주세요.</p>
      <ol class="hint" style="margin:0 0 14px;padding-left:18px;line-height:1.7">
        <li>먼저 앱 대시보드 → <b>사용 사례</b> → 사용 사례 추가 → <b>"페이지의 모든 항목 관리"</b>(Manage everything on your Page) 추가 → 맞춤 설정에서 pages_manage_posts · pages_read_engagement · <b>pages_read_user_content</b> 옆 "추가" (pages_show_list · pages_manage_engagement는 기본 포함. 댓글 권한 pages_manage_engagement가 pages_read_user_content를 함께 요구해서, 빠지면 "Invalid Scopes: pages_read_user_content" 오류가 나요). 이 사용 사례가 없으면 그래프 API 탐색기 권한 목록에 페이지 권한이 안 나와요. 추가할 수 없다고 나오면 페이스북용 앱을 새로 만들어도 돼요 (비즈니스 유형)</li>
        <li>Meta 개발자 → 도구 → <b>그래프 API 탐색기</b> → 그 앱 선택 → 권한 추가: pages_show_list · pages_manage_posts · pages_manage_engagement · pages_read_engagement → "Generate Access Token"으로 페이지 선택·허용</li>
        <li>나온 사용자 토큰을 붙여넣고, 아래 <b>앱 ID·앱 시크릿</b>을 함께 넣으면 만료되지 않는 페이지 토큰으로 바꿔 저장해요 (시크릿은 변환에만 쓰고 저장하지 않아요)</li>
      </ol>
      <form class="stack" style="gap:12px" autocomplete="off">
        <div class="field"><label>액세스 토큰 (사용자 토큰 또는 페이지 토큰)</label><input ${SECRET} name="access_token" required placeholder="EAA로 시작하는 토큰"></div>
        <div class="grid grid-2">
          <div class="field"><label>앱 ID (장기 토큰 변환, 권장)</label><input class="input" type="text" name="app_id" autocomplete="off" inputmode="numeric" data-lpignore="true" data-1p-ignore></div>
          <div class="field"><label>앱 시크릿 (앱 설정 → 기본 설정)</label><input ${SECRET} name="app_secret"></div>
        </div>
        <div class="field"><label>계정 이름 (선택)</label><input class="input" type="text" name="acc_name" maxlength="40" autocomplete="off" data-lpignore="true" data-1p-ignore placeholder="비우면 페이지 이름으로 표시"></div>
        <div class="pages"></div>
        <div class="out"></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>취소</button><button class="btn primary" data-busy="페이지 확인 중…">추가</button></div>
      </form>`, { wide: true });
    const form = m.el.querySelector('form');
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const body = { access_token: fd.get('access_token'), label: fd.get('acc_name'), page_id: fd.get('page_id') || undefined };
      if (fd.get('app_id') || fd.get('app_secret')) Object.assign(body, { app_id: fd.get('app_id'), app_secret: fd.get('app_secret') });
      busy(e.submitter, async () => {
        try {
          const r = await api.post('/social-accounts/facebook', body);
          if (r.choose) {
            form.querySelector('.pages').innerHTML = `<div class="field"><label>올릴 페이지를 골라 주세요</label>${r.choose.map((pg, i) => `<label class="row" style="gap:8px"><input type="radio" name="page_id" value="${esc(pg.id)}" ${i ? '' : 'checked'}> ${esc(pg.name)}</label>`).join('')}</div>`;
            return;
          }
          m.close(); toast(`${r.account.display} 페이지를 연결했어요.`); load();
        } catch (x) { form.querySelector('.out').innerHTML = errorBox(x); }
      });
    };
  }
  function editSocial(x) {
    const ig = x.platform === 'instagram';
    const m = modal(`<h2 style="margin:0 0 4px">${ig ? '인스타그램 설정' : '페이스북 페이지 수정'} · ${esc(x.display)}</h2>
      ${ig ? '<p class="hint" style="margin:0 0 12px">인스타그램 본문의 고정 문구·프로필링크 번호예요. 번호는 예약할 때마다 1씩 올라가요.</p>' : ''}
      <form class="stack" style="gap:12px" autocomplete="off">
        <div class="field"><label>계정 이름</label><input class="input" name="label" maxlength="40" value="${esc(x.label || '')}"></div>
        ${ig ? igFields(x.settings) + igBlocks(x.settings) : ''}
        <div class="field"><label>토큰 교체 (선택 · 같은 계정의 새 토큰)</label><input ${SECRET} name="access_token" placeholder="${esc(x.masked_token || '')} (바꿀 때만 입력)"></div>
        <div class="fout"></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>취소</button><button class="btn primary" data-busy="저장 중…">저장</button></div>
      </form>`, { wide: true });
    const form = m.el.querySelector('form');
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const body = { label: fd.get('label') };
      if (ig) body.settings = igSettingsOf(fd);
      if (fd.get('access_token')) body.access_token = fd.get('access_token');
      busy(e.submitter, async () => {
        try { await api.put(`/social-accounts/${x.id}`, body); m.close(); toast('저장했어요.'); load(); } catch (x2) { form.querySelector('.fout').innerHTML = errorBox(x2); }
      });
    };
  }
  function bindSocial() {
    el.querySelector('#igAddBtn').onclick = addInstagram;
    el.querySelector('#fbAddBtn').onclick = addFacebook;
    el.querySelectorAll('[data-soc]').forEach((row) => {
      const id = row.dataset.soc;
      const out = row.querySelector('.sout');
      row.querySelectorAll('[data-s]').forEach((b) => {
        b.onclick = async () => {
          const a = b.dataset.s;
          try {
            if (a === 'default') { await api.put(`/social-accounts/${id}`, { is_default: true }); toast('기본 계정으로 정했어요.'); return load(); }
            if (a === 'edit') return editSocial(socList.find((x) => x.id === Number(id)));
            if (a === 'test') return busy(b, async () => { try { await api.post(`/social-accounts/${id}/test`); toast('연결 확인 완료'); load(); } catch (x) { out.innerHTML = errorBox(x); } });
            if (a === 'del') { if (!(await confirmBox('이 계정 연결을 삭제할까요?', { ok: '삭제', danger: true }))) return; await api.del(`/social-accounts/${id}`); load(); }
          } catch (x) { out.innerHTML = errorBox(x); }
        };
      });
    });
  }

  // ---------- Threads 다중 계정 ----------
  function accountsCard(list) {
    return `<div class="card" id="c-accounts">
      <div class="card-head"><div><h2>Threads 계정 <span class="badge">${list.length}개 · 개수 제한 없음</span></h2><div class="hint">계정을 원하는 만큼 등록·수정·삭제할 수 있어요. 글을 쓸 때 만들기 화면 위쪽에서 계정을 바꿔 가며 쓰고, 계정마다 말투(페르소나)를 따로 정할 수 있어요. ⭐ 기본 계정은 따로 고르지 않으면 쓰이는 계정이에요.</div></div></div>
      ${list.length ? `<div class="stack" style="gap:10px">${list.map((x) => `<div class="acc-row" data-acc="${x.id}">
          <div class="acc-av">${x.picture ? `<img src="${esc(x.picture)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : esc((x.username || '?')[0].toUpperCase())}</div>
          <div style="min-width:0;flex:1">
            <div class="row" style="gap:6px"><b>${esc(x.display)}</b>${x.label && x.username ? `<span class="faint">@${esc(x.username)}</span>` : ''}${x.is_default ? '<span class="badge brand">⭐ 기본</span>' : ''}${statusBadge(x.status, STATUS_LABEL[x.status] || x.status)}</div>
            <div class="hint">${x.last_tested_at ? `확인 ${dt(x.last_tested_at)}` : '연결 테스트 필요'}${x.token_expires_at ? ` · 토큰 만료 ${dt(x.token_expires_at)} (자동 갱신)` : ''} · 토큰 ${esc(x.masked_token || '')}${{ granted: ' · 조회수·반응 권한 있음', missing_permission: ' · <b style="color:#b45309">조회수·반응 권한 없음</b>', token_error: ' · <b style="color:#b45309">토큰 오류</b>' }[x.insights] || ''}</div>
            ${x.persona ? `<div class="hint">글쓰기 페르소나: ${esc(personaSummary(x.persona))}</div>` : ''}${x.memo ? `<div class="hint">메모: ${esc(x.memo)}</div>` : ''}
            ${x.last_error_message ? `<div class="hint" style="color:var(--bad)">${esc(x.last_error_message)}</div>` : ''}
            <div class="row" style="gap:6px;margin-top:6px">
              ${x.is_default ? '' : '<button type="button" class="btn sm" data-a="default">기본으로</button>'}
              <button type="button" class="btn sm" data-a="edit">수정</button>
              <button type="button" class="btn sm" data-a="test" data-busy="확인 중…">연결 테스트</button>
              <button type="button" class="btn sm" data-a="refresh" data-busy="갱신 중…">토큰 갱신</button>
              <span class="spacer"></span><button type="button" class="btn sm ghost danger" data-a="del">삭제</button>
            </div><div class="aout"></div>
          </div></div>`).join('')}</div>` : '<div class="alert info">아직 연결된 Threads 계정이 없어요. 아래 버튼으로 첫 계정을 추가하세요.</div>'}
      <button type="button" class="acc-add" id="accAddBtn">＋ Threads 계정 추가</button>
    </div>`;
  }
  // 브라우저가 로그인 창으로 착각해 저장된 이메일·비밀번호를 채우지 않도록: 비밀값 칸은 type=text + 글자 가림 CSS
  const SECRET = 'type="text" class="input secret" autocomplete="off" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore'
  function addAccount() {
    const m = modal(`<h2 style="margin:0 0 4px">Threads 계정 추가</h2>
      <p class="hint" style="margin:0 0 12px">Meta 개발자 앱은 지금 쓰는 앱 하나 그대로 써요. 추가할 <b>Threads 계정</b>마다 그 계정의 액세스 토큰만 새로 발급해서 넣으면 돼요.</p>
      <ol class="hint" style="margin:0 0 14px;padding-left:18px;line-height:1.7">
        <li>Meta 개발자 앱 → 앱 역할 → 역할 → 사람 추가 → <b>Threads 테스터</b>로 추가할 Threads 아이디 초대</li>
        <li>추가할 계정으로 Threads 앱 로그인 → 설정 → 계정 → 웹사이트 권한 → 초대 <b>수락</b></li>
        <li>개발자 앱 → 사용 사례 “Threads API 액세스” → 설정 → <b>사용자 토큰 생성기</b>에서 그 계정 옆 “액세스 토큰 생성” → 아래에 붙여넣기</li>
      </ol>
      <p class="hint" style="margin:-6px 0 14px">"삭제 후 다시 올리기"를 쓰려면 사용 사례 권한에 <b>threads_delete</b>도 추가한 뒤 토큰을 만들어 주세요 (없으면 예전 글을 Threads 앱에서 직접 지우고 "앱에서 지웠어요 · 올리기"를 누르면 돼요).</p>
      <form class="stack" id="accAdd" style="gap:12px" autocomplete="off">
        <div class="field"><label>추가할 Threads 계정의 액세스 토큰 (장기 토큰, 보통 TH로 시작)</label><input ${SECRET} name="access_token" required placeholder="TH로 시작하는 토큰 붙여넣기"></div>
        <div class="field"><label>계정 이름 (선택)</label><input class="input" type="text" name="acc_name" maxlength="40" autocomplete="off" data-lpignore="true" data-1p-ignore placeholder="예: 살림 계정 · 비우면 @아이디로 표시"></div>
        <div class="out"></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>취소</button><button class="btn primary" data-busy="계정 확인 중…">추가</button></div>
      </form>
      <details style="margin-top:12px"><summary>단기 토큰(1시간)밖에 없다면: 60일 장기 토큰으로 변환해서 추가</summary>
        <form class="stack" id="accExchange" style="margin-top:10px" autocomplete="off">
          <div class="field"><label>단기 토큰</label><input ${SECRET} name="short_token" required></div>
          <div class="field"><label>Threads 앱 시크릿 (앱 설정 → 기본 설정의 “Threads 앱 시크릿”)</label><input ${SECRET} name="app_secret" required></div>
          <div class="field"><label>계정 이름 (선택)</label><input class="input" type="text" name="acc_name" maxlength="40" autocomplete="off" data-lpignore="true" data-1p-ignore></div>
          <p class="hint" style="margin:0">앱 시크릿은 변환에만 쓰고 저장하지 않아요.</p>
          <div class="xout"></div><button class="btn" data-busy="변환 중…">변환 후 추가</button></form></details>`, { wide: true });
    const done = (r) => { m.close(); toast(`${r.account.display} 계정을 추가했어요.`); if (r.auto_collect_started) toast('최초 연결: 인기 게시물 자동 수집을 시작했어요.'); load(); };
    const add = m.el.querySelector('#accAdd');
    add.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(add);
      busy(e.submitter, async () => {
        try { done(await api.post('/threads-accounts', { access_token: fd.get('access_token'), label: fd.get('acc_name') })); } catch (x) { add.querySelector('.out').innerHTML = errorBox(x); }
      });
    };
    const ex = m.el.querySelector('#accExchange');
    ex.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(ex);
      busy(e.submitter, async () => {
        try { done(await api.post('/threads-accounts/exchange', { short_token: fd.get('short_token'), app_secret: fd.get('app_secret'), label: fd.get('acc_name') })); } catch (x) { ex.querySelector('.xout').innerHTML = errorBox(x); }
      });
    };
    setTimeout(() => m.el.querySelector('[name=access_token]')?.focus(), 50);
  }
  function editAccount(x) {
    const per = x.persona || {};
    const mode = personaModeOf(per);
    const sel = (k) => `<div class="field"><label>${PERSONA_LABEL[k]}</label><select class="input" name="p_${k}"><option value="">회원 기본 사용</option>${PERSONA_OPTS[k].map((o) => `<option ${per[k] === o ? 'selected' : ''}>${o}</option>`).join('')}</select></div>`;
    const m = modal(`<h2 style="margin:0 0 4px">계정 수정 · ${esc(x.username ? `@${x.username}` : x.display)}</h2>
      <p class="hint" style="margin:0 0 14px">이 계정으로 쇼핑글을 쓸 때 적용되는 화자·말투예요. 비워 두면 회원 기본 페르소나를 써요.</p>
      <form class="stack" style="gap:12px">
        <div class="grid grid-2"><div class="field"><label>계정 이름</label><input class="input" name="label" maxlength="40" value="${esc(x.label || '')}" placeholder="${esc(x.username ? `@${x.username}` : '')}"></div>
          <div class="field"><label>메모 (선택)</label><input class="input" name="memo" maxlength="200" value="${esc(x.memo || '')}" placeholder="예: 주방·살림 위주"></div></div>
        <div><b>글쓰기 페르소나</b>
          <input type="hidden" name="p_mode" value="${mode}">
          <div class="row" style="gap:6px;margin-top:6px">
            <button type="button" class="pchip ${mode === 'auto' ? 'on' : ''}" data-pm="auto">${mode === 'auto' ? '✓ ' : ''}🤖 AI 완전자동</button>
            <button type="button" class="pchip ${mode === 'custom' ? 'on' : ''}" data-pm="custom">${mode === 'custom' ? '✓ ' : ''}🎭 캐릭터 설정</button>
          </div>
          <div class="hint" style="margin-top:6px" id="pmHint">${mode === 'auto' ? 'AI가 상품·타깃·최신 트렌드에 맞춰 반응이 가장 잘 나오는 캐릭터와 말투를 자동으로 골라 써요.' : '아래에 고른 캐릭터·말투를 그대로 써요.'}</div>
          <div class="grid grid-2" id="pmFields" style="margin-top:6px;${mode === 'custom' ? '' : 'display:none'}">${['age', 'gender', 'job', 'tone'].map(sel).join('')}</div>
        </div>
        <div class="field"><label>토큰 교체 (선택 · 같은 계정의 새 토큰)</label><input ${SECRET} name="access_token" placeholder="${esc(x.masked_token || '')} (바꿀 때만 입력)"></div>
        <div class="fout"></div>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>취소</button><button class="btn primary" data-busy="저장 중…">저장</button></div>
      </form>`, { wide: true });
    const form = m.el.querySelector('form');
    const pmInput = form.querySelector('[name=p_mode]');
    const pmFields = form.querySelector('#pmFields');
    const pmHint = form.querySelector('#pmHint');
    form.querySelectorAll('[data-pm]').forEach((b) => {
      b.onclick = () => {
        const next = b.dataset.pm === 'custom' ? 'custom' : 'auto';
        pmInput.value = next;
        form.querySelectorAll('[data-pm]').forEach((y) => { y.classList.toggle('on', y === b); y.textContent = `${y === b ? '✓ ' : ''}${y.dataset.pm === 'custom' ? '🎭 캐릭터 설정' : '🤖 AI 완전자동'}`; });
        pmFields.style.display = next === 'custom' ? '' : 'none';
        pmHint.textContent = next === 'custom' ? '아래에 고른 캐릭터·말투를 그대로 써요.' : 'AI가 상품·타깃·최신 트렌드에 맞춰 반응이 가장 잘 나오는 캐릭터와 말투를 자동으로 골라 써요.';
      };
    });
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const body = { label: fd.get('label'), memo: fd.get('memo'), persona: { ...Object.fromEntries(['age', 'gender', 'job', 'tone'].map((k) => [k, fd.get(`p_${k}`)]).filter(([, v]) => v)), mode: fd.get('p_mode') } };
      if (fd.get('access_token')) body.access_token = fd.get('access_token');
      busy(e.submitter, async () => {
        try {
          const r = await api.put(`/threads-accounts/${x.id}`, body);
          m.close();
          const ins = r.account?.insights;
          // 토큰을 바꾸면 조회수·반응 권한(threads_manage_insights)을 바로 확인한 결과를 알려 줌
          toast(!body.access_token ? '계정을 수정했어요.' : ins === 'granted' ? '토큰을 바꿨어요. 조회수·반응 권한도 확인됐어요 ✓'
            : ins === 'missing_permission' ? `토큰은 바꿨지만 이 토큰엔 조회수·반응 권한(threads_manage_insights)이 없어요. 토큰 생성기에서 이 권한을 체크하고 다시 발급해 주세요.${r.account.insights_error ? ` (Meta: ${r.account.insights_error})` : ''}`
              : ins === 'token_error' ? '토큰은 저장했지만 Meta가 이 토큰을 거부했어요. 새 토큰을 다시 발급해 주세요.' : '토큰을 바꿨어요. 조회수·반응 권한은 잠시 뒤 다시 확인해요.', ins === 'granted' || !body.access_token ? '' : 'warn', { ms: ins === 'granted' || !body.access_token ? 3800 : 12000 });
          load();
        } catch (x2) { form.querySelector('.fout').innerHTML = errorBox(x2); }
      });
    };
  }
  let accList = [];
  function bindAccounts() {
    el.querySelector('#accAddBtn').onclick = addAccount;
    el.querySelectorAll('[data-acc]').forEach((row) => {
      const id = row.dataset.acc;
      const out = row.querySelector('.aout');
      row.querySelectorAll('[data-a]').forEach((b) => {
        b.onclick = async () => {
          const a = b.dataset.a;
          try {
            if (a === 'default') { await api.put(`/threads-accounts/${id}`, { is_default: true }); toast('기본 계정으로 정했어요.'); return load(); }
            if (a === 'edit') return editAccount(accList.find((x) => x.id === Number(id)));
            if (a === 'test') return busy(b, async () => { try { await api.post(`/threads-accounts/${id}/test`); toast('연결 확인 완료'); load(); } catch (x) { out.innerHTML = errorBox(x); } });
            if (a === 'refresh') return busy(b, async () => { try { await api.post(`/threads-accounts/${id}/refresh`); toast('토큰을 갱신했어요.'); load(); } catch (x) { out.innerHTML = errorBox(x); } });
            if (a === 'del') { if (!(await confirmBox('이 Threads 계정 연결을 삭제할까요? 이 계정의 자동 일상글도 멈춰요.', { ok: '삭제', danger: true }))) return; await api.del(`/threads-accounts/${id}`); load(); }
          } catch (x) { out.innerHTML = errorBox(x); }
        };
      });
    });
  }
  function card(c) {
    return `<div class="card" id="c-${c.provider}">
      <div class="card-head"><div><h2>${esc(c.label)}</h2><div class="hint">${esc(c.desc)}</div></div>${statusBadge(c.status, STATUS_LABEL[c.status])}</div>
      ${c.scope === 'shared' ? '<div class="alert info" style="margin-bottom:10px">운영자 공용 연결을 사용 중입니다. 본인 키를 저장하면 본인 키가 우선합니다.</div>' : ''}
      ${c.last_error_message ? `<div class="alert bad" style="margin-bottom:10px"><b>${esc(c.last_error_message)}</b><div class="code">${esc(c.last_error_code)} · ${dt(c.last_tested_at)}</div></div>` : ''}
      ${c.status === 'connected' ? `<div class="alert ok" style="margin-bottom:10px">마지막 확인 ${dt(c.last_tested_at)}${c.meta.username ? ` · @${esc(c.meta.username)}` : ''}${c.meta.keyword_search ? ` · 키워드 검색 ${c.meta.keyword_search === 'granted' ? '가능' : '미승인(선택 기능)'}` : ''}${c.meta.token_expires_at ? ` · 토큰 만료 ${dt(c.meta.token_expires_at)}` : ''}</div>` : ''}
      <form class="stack" data-p="${c.provider}">
        ${c.fields.map((f) => `<div class="field"><label>${FIELD_LABEL[f] || f}</label>
          <input ${f === 'user_id' ? 'type="text" class="input" autocomplete="off"' : SECRET} name="${f}" placeholder="${c.masked[f] ? esc(c.masked[f]) + ' (변경 시에만 입력)' : '입력하세요'}"></div>`).join('')}
        ${(c.optional || []).filter((f) => OPTIONAL_HINT[f]).map((f) => {
          // 운영 계정이고 아직 저장하지 않았으면 플랫폼별 기본 채널 아이디를 미리 채워 보여 준다 (저장하면 명시 저장)
          const def = CHANNEL_PLATFORM[f] ? c.channel_defaults?.[CHANNEL_PLATFORM[f]] || '' : '';
          const val = c.masked[f] || def;
          return `<div class="field"><label>${FIELD_LABEL[f] || f}</label>
          <input type="text" class="input" autocomplete="off" name="${f}" data-plain value="${esc(val)}" placeholder="${f === 'channel_id' ? '예: headbuyer' : f === 'channel_id_threads' ? '예: buyerthread' : f === 'channel_id_instagram' ? '예: buyerinsta' : '예: buyerfacebook'}" maxlength="50">
          <div class="hint">${OPTIONAL_HINT[f]}</div></div>`;
        }).join('')}
        <p class="hint" style="margin:0">${esc(GUIDE[c.provider] || '')}</p>
        ${user.role === 'admin' ? '<label class="row hint"><input type="checkbox" name="shared"> 운영자 공용 연결로 저장 (회원이 사용)</label>' : ''}
        <div class="out"></div>
        <div class="row">
          <button class="btn primary" data-act="save" data-busy="저장 중…">저장</button>
          ${c.configured ? '<button type="button" class="btn" data-act="test" data-busy="확인 중…">연결 테스트</button>' : ''}
          ${c.provider === 'threads' && c.status === 'connected' ? '<button type="button" class="btn" data-act="refresh">토큰 갱신</button>' : ''}
          <span class="spacer"></span>
          ${c.configured && c.scope === 'own' ? '<button type="button" class="btn ghost danger" data-act="del">삭제</button>' : ''}
        </div>
      </form>
      ${c.provider === 'threads' ? `<details style="margin-top:12px"><summary>단기 토큰을 60일 장기 토큰으로 변환</summary>
        <form class="stack" data-exchange style="margin-top:10px">
          <div class="field"><label>단기 토큰 (사용자 토큰 생성기에서 발급, 1시간 유효)</label><input ${SECRET} name="short_token" required></div>
          <div class="field"><label>Threads 앱 시크릿 (앱 설정 → 기본 설정의 “Threads 앱 시크릿”)</label><input ${SECRET} name="app_secret" required></div>
          <p class="hint" style="margin:0">앱 시크릿은 변환에만 쓰고 저장하지 않아요. 변환된 장기 토큰이 자동 저장되고 만료 전에 자동 갱신돼요.</p>
          <div class="xout"></div><button class="btn" data-busy="변환 중…">변환 후 저장</button></form></details>` : ''}
    </div>`;
  }
  function bindExchange() {
    el.querySelectorAll('form[data-exchange]').forEach((f) => {
      f.onsubmit = (e) => {
        e.preventDefault();
        busy(e.submitter, async () => {
          try {
            await api.post('/connections/threads/exchange', Object.fromEntries(new FormData(f)));
            toast('장기 토큰으로 변환해 저장했어요. 연결 테스트를 실행합니다.');
            await test(null, null, 'threads');
          } catch (x) { f.querySelector('.xout').innerHTML = errorBox(x); }
        });
      };
    });
  }
  function bind(form) {
    const p = form.dataset.p;
    const out = form.querySelector('.out');
    form.onsubmit = (e) => {
      e.preventDefault();
      const secret = Object.fromEntries([...form.querySelectorAll('input.input')].map((i) => [i.name, i.value.trim()]).filter(([, v]) => v));
      busy(e.submitter, async () => {
        try {
          await api.put(`/connections/${p}`, { secret, scope: form.querySelector('[name=shared]')?.checked ? 'shared' : 'own' });
          toast('저장했습니다. 연결 테스트를 실행합니다.');
          await test(form, out, p);
        } catch (x) { out.innerHTML = errorBox(x); }
      });
    };
    form.querySelector('[data-act=test]')?.addEventListener('click', (e) => busy(e.currentTarget, () => test(form, out, p)));
    form.querySelector('[data-act=refresh]')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      try { await api.post('/connections/threads/refresh'); toast('토큰을 갱신했습니다.'); load(); } catch (x) { out.innerHTML = errorBox(x); }
    }));
    form.querySelector('[data-act=del]')?.addEventListener('click', async () => {
      if (!(await confirmBox('이 연결을 삭제할까요?', { ok: '삭제', danger: true }))) return;
      await api.del(`/connections/${p}`);
      load();
    });
  }
  async function test(form, out, p) {
    try {
      const r = await api.post(`/connections/${p}/test`);
      toast(`연결 성공: ${r.result.detail || ''}`);
      if (r.auto_collect_started) toast('최초 연결: 인기 게시물 자동 수집을 시작했습니다.');
      await load();
    } catch (x) {
      await load();
      const o = el.querySelector(`#c-${p} .out`);
      if (o) o.innerHTML = errorBox(x);
    }
  }
  await load();
}
