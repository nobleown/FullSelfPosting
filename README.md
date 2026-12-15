# 스레드 오토파일럿 (THREAD AUTOPILOT)

Threads 인기 쇼핑 게시물 수집 → 쿠팡파트너스 동일 상품 매칭 → 상품 소재 확보 → AI 실사 이미지·영상 제작(100원 상한) → FFmpeg 자동 편집·품질 검수 → 게시글·광고 고지·댓글 작성 → 예약·자동 게시까지 처리하는 PC·모바일 반응형 웹 애플리케이션입니다.

> 이 저장소는 2026-11-27 인수인계 패키지(개발 명세서·27장 작업지시서·검증 체크리스트)를 기준으로 **새로 구현한 코드베이스**입니다. 기존 ChatGPT Sites 원본 소스는 인수인계 ZIP에 포함되지 않아 이어받지 못했습니다. 자세한 내용은 [`docs/DEVELOPMENT_REPORT.md`](docs/DEVELOPMENT_REPORT.md)를 보세요.

## 기술 스택

| 영역 | 사용 기술 |
|---|---|
| 런타임 | Node.js 22.13 이상 (내장 `node:sqlite`, `node:test`) |
| 서버 | Express 4 (외부 의존성은 이것 하나) |
| DB | SQLite (WAL, 마이그레이션 `server/migrations/*.sql`) |
| 프런트엔드 | 빌드 단계 없는 Vanilla JS ES 모듈 SPA, 모바일 우선 CSS, 다크 모드 |
| 영상 편집 | FFmpeg / ffprobe (서버에 설치 필요) |
| 외부 API | Gemini, Meta Threads Graph API, TikHub, 쿠팡파트너스 Open API, fal.ai 큐 API, Claude API(글 작성 · Sonnet 5.5, 공식 SDK `@anthropic-ai/sdk`) |

## 실행

```bash
npm install
```

```bash
cp .env.example .env   # APP_SECRET, PUBLIC_BASE_URL 설정
```

```bash
npm start              # http://localhost:8080
```

```bash
npm test               # 자동 테스트 34개 (FFmpeg 필요)
```

1. 처음 가입한 계정이 운영자가 됩니다. `ADMIN_EMAIL`/`ADMIN_PASSWORD`로 미리 지정할 수도 있습니다.
2. **API 연결** 화면에서 각 키를 등록하고 연결 테스트를 실행하세요. 테스트는 모두 무과금 요청입니다. TikHub나 Threads가 처음 연결되면 인기 게시물 자동 수집이 1회 실행됩니다.
3. **운영자 관리 → AI 제작 설정**에서 모델별 현재 공식 단가를 확인한 뒤 “확인·저장”을 누르세요. **가격 확인 전에는 유료 AI 호출이 차단됩니다.**
4. 같은 화면 아래에 있는 “Gemini 호출 비용 추정치를 확인했습니다”를 체크하세요.
5. **운영자 관리 → BGM**에서 무료 상업용 BGM(MP3·M4A·WAV·OGG, 곡당 30MB 이하)을 분위기와 함께 올려 두세요. 등록된 곡이 1개 이상이면 스레드·인스타그램·페이스북 공통 영상에 어울리는 곡 1개가 자동으로 깔려요(볼륨·끝 페이드아웃 조절, 통째로 끄기 가능). 곡이 0개면 지금처럼 무음 영상으로 나가고, 올린 파일은 Render 영구 디스크의 `/data/bgm/`에 저장돼요.

## 운영 배포 (현재)

- GitHub: `nobleown/FullSelfPosting`의 main 브랜치에 push하면 Render가 자동으로 다시 배포해요.
- Render: `fullselfposting` 서비스(Docker, 싱가포르 리전, Starter 플랜, `/data` 디스크 5GB)
- 도메인: `fullselfposting.kr`과 `www`를 Cloudflare DNS에서 CNAME으로 `fullselfposting.onrender.com`에 연결했어요(DNS only). HTTPS 인증서는 Render가 발급해요.

## 배포 요구사항

- FFmpeg를 실행할 수 있는 상시 구동 Node 서버(VM, 컨테이너 등)가 필요합니다. 백그라운드 워커가 같은 프로세스에서 제작 작업과 예약 게시를 처리합니다. Cloudflare Workers 같은 서버리스 환경에서는 FFmpeg와 워커가 동작하지 않습니다.
- `PUBLIC_BASE_URL`은 **HTTPS 공개 주소**여야 합니다. Threads 서버가 `/m/<서명 토큰>` 경로(만료 24시간)로 미디어를 가져갑니다.
- `data/` 폴더(SQLite DB와 미디어 파일)를 백업하세요. 롤백할 때는 이전 버전 코드와 `data/` 백업을 함께 되돌립니다. 마이그레이션은 추가 전용입니다.
- 외부 허용 호스트: `generativelanguage.googleapis.com`, `graph.threads.net`, `api.tikhub.io`, `api-gateway.coupang.com`, `queue.fal.run`, `*.fal.media`, 그리고 소재 다운로드 대상 CDN

## 폴더 구조

```
server/
  app.js, index.js, worker.js      앱·진입점·백그라운드 워커
  auth.js, security.js             세션·CSRF·비밀번호(scrypt)·AES-GCM·미디어 URL 서명
  errors.js                        오류 카탈로그 (코드별 원인 + 해결 방법)
  settings.js, credentials.js      운영 설정(가격·엔드포인트·정책), 암호화 자격증명
  providers/                       gemini, fal, threads, tikhub, coupang, http(오류 분류)
  services/                        collector, matching, assets, analysis, templates, planner,
                                   budget, production, review, ffmpeg, writer, publisher
  routes/                          auth, app(회원 기능), admin
  migrations/001_init.sql
public/                            SPA (index.html, css/app.css, js/app.js, js/pages/*)
test/                              unit / pipeline(e2e) / api 테스트
docs/DEVELOPMENT_REPORT.md         개발 보고서·검증 결과·미해결 사항
```

## 화면 구성

메인 기능은 **쇼핑 스레드 만들기** 한 화면에서 5단계로 진행해요. 오른쪽에 Threads 모바일 미리보기와 API 연결 상태가 함께 표시돼요.

1. **상품 발견**: 상품명이나 Threads 게시물 주소를 입력하거나, 인기 쇼핑 스레드 추천 목록에서 고릅니다.
2. **쿠팡 매칭**: 쿠팡에서 자동으로 검색하고 동일 상품을 판정해요. 상품을 선택하면 파트너스 링크 생성·검증과 쿠팡 원문 이미지 확보까지 자동으로 진행돼요.
3. **이미지 선택**: Gemini가 원문을 분석하고 AI 실사 이미지·영상을 생성해요(100원 상한). 게시할 미디어와 순서를 고릅니다.
4. **글 작성**: 계정 페르소나, AI 생성기(글 스타일), 첫 댓글 양식 6종을 고르면 공정위 문구와 링크가 자동으로 들어가고 검사까지 해요.
5. **발행**: 즉시 발행하거나 KST 기준으로 예약 발행해요. 발행 전 확인 창이 뜹니다.

그 밖의 메뉴는 대시보드, 인기 쇼핑 스레드, 작업 목록, 예약 관리, API 연결, 내 정보, 운영자 관리예요.

## 주요 설계 원칙 (작업지시서 반영)

- **가짜 데이터 금지**: 실사용 코드에는 모의 데이터가 없습니다. API가 연결되지 않았거나 실패하면 오류 코드, 원인, 해결 방법을 보여주고, 0건 성공으로 위장하지 않습니다. 모의 응답은 `test/` 안에서만 씁니다.
- **401, 402, 400 구분**: 인증 실패, 잔액·구독 부족, 요청 형식 오류를 각각 다른 코드로 기록하고 안내합니다. 사용량 화면에서 분포도 확인할 수 있습니다.
- **게시물 단위 수집**: 모든 후보를 저장하고, 필터별 제외 이유(7일 경계, 다이소, 쇼핑 신호, 지표 누락, 기준 미달)를 기록합니다. 원문 URL로 직접 진단할 수도 있습니다. 누락된 지표는 0이 아니라 `null`로 저장합니다.
- **동일 상품만 연결**: 브랜드, 모델, 규격, 색상 중 하나라도 불일치하면 연결할 수 없습니다. 파트너스 링크는 상품 ID가 일치하는지 검증합니다.
- **소재 권리 관리**: 권리 미확인 소재는 제작과 게시에서 제외됩니다. 중복은 SHA-256과 dHash로 검출합니다.
- **선택한 옵션만 실행**: 선택하지 않은 유료 API는 호출하지 않고, 옵션을 임의로 바꾸지 않습니다.
- **100원 Hard Limit**: 정수 계산과 원 단위 올림을 쓰고, 세금·예비비·검수·편집 비용을 포함합니다. 비용은 트랜잭션으로 예약하고 결과에 따라 정산 또는 해제합니다. 과금 여부가 불명확하면 정산 대기 상태로 두고, 응답이 유실된 유료 요청은 자동으로 재전송하지 않습니다.
- **중복 방지**: 제작 작업은 멱등 키로, 게시는 dedupe 키로 중복을 막습니다. 게시 응답이 유실되면 `verify_needed` 상태로 두고 자동 재게시하지 않습니다.
- **품질 검수**: 배점은 35/25/15/10/10/5, 합격선은 85점이며 즉시 탈락 조건이 따로 있습니다. FAIL 판정 소재는 게시가 차단되고, AI 소재는 검수 통과 또는 사용자 승인 후에만 게시됩니다.
