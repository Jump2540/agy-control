# AGY Control — Antigravity 통합 관리 앱 & MCP 게이트웨이

Antigravity App 내 **사이드 패널(`aux_pane`)** · **사이드바 전체 화면(`global`)**, **독립 웹/데스크톱 앱**, 그리고 **Android 전용 서명 APK**까지 하나의 코드베이스로 동작하는 통합 제어 앱입니다.

**Android APK 다운로드**: [GitHub Releases 최신 버전 (`AGY Control v1.5.19`)](https://github.com/Jump2540/agy-control/releases/latest)
(앱 실행 시 및 `연동 · 앱 업데이트` 화면에서 GitHub Releases를 조회해 **인앱 자동 다운로드 및 업데이트 설치**를 지원합니다.)

---

## 실제 앱 화면 스크린샷

<table>
  <tr>
    <td align="center"><b>홈 화면 (다크 테마)</b><br><img src="docs/screenshots/mobile-home-dark.png" width="240" alt="홈 화면 다크 테마" /></td>
    <td align="center"><b>홈 화면 (라이트 테마)</b><br><img src="docs/screenshots/mobile-home-light.png" width="240" alt="홈 화면 라이트 테마" /></td>
    <td align="center"><b>스트리밍 모바일 대화</b><br><img src="docs/screenshots/mobile-chat-room.png" width="240" alt="스트리밍 모바일 대화" /></td>
  </tr>
  <tr>
    <td align="center"><b>실시간 남은 할당량</b><br><img src="docs/screenshots/mobile-usage-quota.png" width="240" alt="실시간 남은 할당량" /></td>
    <td align="center"><b>14일 토큰 활동 &amp; 모델별 사용량</b><br><img src="docs/screenshots/mobile-usage-charts.png" width="240" alt="14일 토큰 차트" /></td>
    <td align="center"><b>스케줄 자동화 · 에이전트</b><br><img src="docs/screenshots/mobile-orchestration.png" width="240" alt="자동화 및 에이전트" /></td>
  </tr>
  <tr>
    <td align="center"><b>Android 자동 업데이트 · 게이트웨이</b><br><img src="docs/screenshots/mobile-integrations.png" width="240" alt="APK 자동 업데이트 및 게이트웨이" /></td>
    <td align="center"><b>스킬 미리보기 바텀시트 모달</b><br><img src="docs/screenshots/mobile-modal-preview.png" width="240" alt="바텀시트 모달" /></td>
    <td align="center"><b>게이트웨이 연결 화면</b><br><img src="docs/screenshots/mobile-login.png" width="240" alt="게이트웨이 연결 로그인" /></td>
  </tr>
  <tr>
    <td align="center"><b>Runtime Broker · Worker 관리</b><br><img src="docs/screenshots/mobile-runtime-broker.png" width="240" alt="Runtime Broker 및 Worker 생명주기" /></td>
    <td align="center"><b>12단계 독립 계정 마법사</b><br><img src="docs/screenshots/mobile-account-wizard.png" width="240" alt="12단계 독립 계정 추가 마법사" /></td>
    <td align="center"><b>데스크톱 다중 런타임·Worker 뷰</b><br><img src="docs/screenshots/desktop-runtime-broker.png" width="240" alt="데스크톱 Runtime Broker" /></td>
  </tr>
  <tr>
    <td align="center"><b>브라우저 프로필 연동 · 6종 전환 방식</b><br><img src="docs/screenshots/mobile-browser-profiles.png" width="240" alt="브라우저 프로필 및 계정별 전환 방식" /></td>
    <td align="center"><b>17단계 인증 오케스트레이터 · 27-State FSM</b><br><img src="docs/screenshots/mobile-fsm-orchestrator.png" width="240" alt="17단계 오케스트레이터 및 27개 상태 FSM" /></td>
    <td align="center"><b>데스크톱 브라우저 연동 · OAuth 한계 분석</b><br><img src="docs/screenshots/desktop-browser-oauth.png" width="240" alt="데스크톱 브라우저 연동 및 전환 이력" /></td>
  </tr>
  <tr>
    <td align="center"><b>모든 계정 잔여량 한눈에 보기 (모바일)</b><br><img src="docs/screenshots/mobile-all-accounts-quota.png" width="240" alt="전체 계정 토큰 잔여량 요약 및 KPI" /></td>
    <td align="center"><b>계정별 5시간·주간 잔여량 비교 카드</b><br><img src="docs/screenshots/mobile-all-accounts-cards.png" width="240" alt="계정별 5시간 및 주간 토큰 잔여량 카드" /></td>
    <td align="center"><b>모든 계정 잔여량 보드 (데스크톱)</b><br><img src="docs/screenshots/desktop-all-accounts-quota.png" width="240" alt="데스크톱 전체 계정 토큰 잔여량 보드" /></td>
  </tr>
</table>

---

## 주요 기능

- **ChatGPT 모바일 앱 스타일 UI**: 슬라이드 드로어(대화 검색·최근 대화·할당량 요약), 하단 고정 알약형 입력 바, 다크/라이트 테마 및 Android 15/16 Edge-to-Edge 시스템 바·키보드 인셋 대응
- **Android 네이티브 APK (`com.agycontrol.app`)**: 오프라인 WebView 번들(`WebViewAssetLoader`), 뒤로가기 네이티브 연동, GitHub Releases 기반 인앱 APK 다운로드·무결성 검사·설치 (`REQUEST_INSTALL_PACKAGES`)
- **외부 원격 접속 게이트웨이 (`src/gateway/`)**: Bearer 토큰 인증 기반 REST API(`/api/v1/*`), SSE 실시간 이벤트(`/api/v1/events`), 공용 커맨드 라우터(`/api/v1/commands`), Streamable HTTP MCP(`/mcp`), LAN(`:3000`) / 외부 포트포워딩(`:967`) 및 `/download/latest.apk` 호스팅
- **실시간 진행 단계 체크리스트(`LiveTaskCard`)**: 각 대화에서 에이전트의 `update_steps` · `update_focus` · `task.md` 진행 상태(`pending` · `in_progress` · `done`)를 홈·대화 목록·채팅 입력창 위 실시간 카드로 자동 동기화
- **모든 계정 토큰 잔여량 통합 대시보드 (`AllAccountsQuotaPanel.tsx` · `/api/v1/quota/accounts`)**: 현재 활성 계정·연결된 독립 런타임(Worker)의 실시간 `agy usage` 조회와 이전에 로그인·전환했던 계정의 마지막 5시간/주간 잔여량·리셋 카운트다운·모델별 잔여량을 한 화면에서 검색·필터·순위 비교하고 바로 전환
- **Browser-Linked OAuth Switching (`src/server/services/browser-profiles.ts` · `account-manager.ts`)**: Chrome/Edge `Local State` 기반 프로필 감지·계정 매핑(쿠키·토큰 추출 없음), `agy acp --login` 공식 OOB URL 연계, 17단계 인증 자동화 오케스트레이터 및 27-State FSM, 6종 계정별 전환 방식(`browser-auto` · `browser-semi-auto` · `windows-worker` · `remote-worker` · `api-key` · `adc`)·불일치 복구·전환 성공 이력 통합 관리
- **Automatic Worker Provisioner & 12단계 계정 추가 마법사 (`src/server/services/worker-provisioner.ts` · `worker-lifecycle.ts` · `AccountWizardModal.tsx`)**: 호스트 환경 실측 진단(Windows 로컬 사용자 / WSL2 / 원격 Peer / Hyper-V / Docker 비교), 루프백(`127.0.0.1`) 전용 Worker 격리 · UAC 승인 스크립트, 공식 `agy acp --login` URL 연결, **인증·OS/키링 독립·실제 모델 호출 3관문 검증**, 부팅 자동 시작 · 지연 기동(Lazy Start) · 진행 중 작업 보호 중지 · CPU/RAM/디스크 텔레메트리 통합 관리
- **Runtime Broker & Multi-Runtime Router (`src/server/services/runtime-broker.ts` · `src/core/runtime-router.ts`)**: 다중 독립 런타임 간 무중단 · 무인증 12단계 즉시 자동 전환, 진행 중인 대화의 기존 런타임 귀속(affinity) 보존, 재인증 격리(`reauth_required`) 및 장애 복구
- **통합 제어 코어 (`src/core/engine.ts`)**: 대화 관리·실행, `agy usage` 남은 할당량, 14일 토큰 모니터링, Skills · Rules(24 KB 예산) · Plugins · Hooks · MCP 서버, Sidecar 스케줄 자동화, Discord 봇/웹훅 연동

## 개발, 테스트 및 APK 빌드 명령어

```powershell
npm run typecheck      # TypeScript 정적 검사
npm run build          # UI(Single-file HTML) + MCP 서버 + HTTP 게이트웨이 + SDK 빌드
npm test               # 통합·계정·런타임·Worker 자동 전환 테스트 실행 (24개 스위트)
npm run deploy         # ~/.gemini/config/plugins/agy-control 플러그인 배포
npm run build:apk      # 서명된 Android Release APK 빌드 -> releases/AGY-Control-vX.Y.Z.apk
npm run start:gateway  # HTTP 게이트웨이 실행
npm run app            # 독립 데스크톱 앱 창 실행
```

## GitHub Actions 자동 APK 릴리스

`package.json` / `src/shared/version.ts` 버전을 올린 뒤 `v*` 태그를 푸시하면 [.github/workflows/release-apk.yml](.github/workflows/release-apk.yml) 워크플로가 테스트, 지속 서명 키(`ANDROID_KEYSTORE_BASE64`) 기반 Release APK 빌드, GitHub Release 업로드를 자동으로 수행합니다.
