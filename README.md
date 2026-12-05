# AGY Control — Antigravity 통합 관리 시스템

Antigravity App 내 **사이드 패널(`aux_pane`)** · **사이드바 전체 화면(`global`)**에서 동작하는 MCP App 플러그인이며, **외부 HTTP Gateway (REST · SSE · Streamable MCP)**, **Discord 봇/웹훅 어댑터**, **TypeScript Client SDK**를 통해 디스코드나 자체 앱에서도 연동할 수 있습니다.

## 주요 구성

- `src/core/engine.ts`: 모든 관리 작업과 실시간 EventBus를 통합 제공하는 코어 엔진 (`AgyControlEngine`)
- `src/server/`: Antigravity 내부용 MCP App stdio 서버 (`dist/server.mjs`, `dist/ui/index.html`)
- `src/gateway/`: 외부 앱 연동용 HTTP 게이트웨이 (`dist/gateway.mjs`)
  - Bearer 토큰 인증 기반 REST API (`/api/v1/*`)
  - 실시간 이벤트 스트림 (`/api/v1/events`, SSE)
  - 플랫폼 공용 커맨드 라우터 (`/api/v1/commands`)
  - 원격/독립 앱용 Streamable HTTP MCP (`/mcp`)
- `src/integrations/`: Discord/Slack/Generic Webhook 디스패처(URL·시크릿 마스킹, HMAC-SHA256 서명), 커맨드 라우터, 무의존성 `DiscordBotAdapter` (`dist/discord-adapter.mjs`)
- `src/sdk/client.ts`: 자체 웹/Node/Electron/Tauri 앱에서 바로 호출하는 `AgyControlClient` (`dist/sdk.mjs`)
- `examples/`: `discord-bot.mjs`, `custom-app-client.mjs` 실행 예제
- `src/ui/`: React + `@modelcontextprotocol/ext-apps` 6개 탭 대시보드 (개요 · 대화 · 커스터마이징 · 오케스트레이션 · 프로젝트·설정 · 연동·API)

## 개발 및 실행 명령어

```powershell
npm run typecheck      # TypeScript 정적 검사
npm run build          # UI + MCP 서버 + HTTP 게이트웨이 + SDK/어댑터 빌드
npm test               # 통합 및 단위 테스트 실행
npm run deploy         # ~/.gemini/config/plugins/agy-control 배포
npm run start:gateway  # 외부 앱/디스코드 연동용 HTTP 게이트웨이 실행 (127.0.0.1:4318)
```
