# AGY Control

Antigravity 통합 관리 시스템(MCP App 플러그인) 및 외부 플랫폼 연동 게이트웨이입니다.

## 주요 기능

1. **개요 (Overview)**: Language Server 상태, 자산 카운트, `brain/`·`sidecar_data/`·`scratch/` 스토리지 현황
2. **대화 관리 (Conversations)**: 대화 목록 검색·필터, 실행 상태(`RUNNING`/`IDLE`) 모니터링, 고정/별표/보관/이름·태그 수정/삭제, 새 대화 생성
3. **커스터마이징 (Customizations)**: Skills, Rules(24 KB 예산), Plugins, Hooks, MCP Servers(`env`/`headers` 마스킹) 관리
4. **오케스트레이션 (Orchestration)**: `sidecar.json` 스케줄 자동화 + 로그 뷰어, 프롬프트 템플릿 단건/병렬 Fan-out 실행, 커스텀 서브에이전트
5. **프로젝트 & 설정 (Projects & Settings)**: 프로젝트별 폴더/Git 상태 점검 및 글로벌 보안·CLI 설정 읽기 전용 뷰
6. **연동 & API (Integrations & API)**:
   - 외부 앱용 HTTP 게이트웨이(REST `/api/v1/*`, SSE `/api/v1/events`, Streamable MCP `/mcp`) 및 Bearer 토큰 관리
   - Discord Embed · Slack · Generic JSON 웹훅 알림 구독 및 테스트 전송
   - 양방향 커맨드 라우터(`!agy status`, `convs`, `skills`, `automations`, `run <prompt>`) 및 `AgyControlClient` SDK 제공
