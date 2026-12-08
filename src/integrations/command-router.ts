import type { AgyControlEngine } from '../core/engine.js';
import {
  formatCompactTokens,
  formatQuotaCompactSummary,
  formatQuotaCountdown,
  formatQuotaResetLocal,
  formatQuotaWindowLabel,
} from '../shared/quota-utils.js';
import type {
  CommandExecutionResult,
  CommandField,
  DiscordEmbedPayload,
  UsageRange,
} from '../shared/types.js';

export const AVAILABLE_COMMANDS = [
  { command: 'help', description: '사용 가능한 명령 목록 표시' },
  { command: 'status', description: 'Antigravity 전체 상태 및 자산 요약 조회' },
  {
    command: 'quota',
    description: 'Antigravity 모델별 남은 할당량(%, 5시간/주간 리셋 시각) 실시간 조회',
  },
  {
    command: 'all-quotas',
    description: '모든 등록 계정·독립 런타임의 남은 토큰 할당량 요약 한눈에 조회',
  },
  {
    command: 'usage [all|today|7d|30d]',
    description: '남은 할당량 + 토큰 사용량, 캐시 적중률, 디스크/메모리 통계 조회',
  },
  {
    command: 'accounts',
    description: '현재 활성 계정 및 저장된 프로필·브라우저 연동·전환 상태(FSM) 요약 조회',
  },
  {
    command: 'failover [switch]',
    description: '토큰 부족 시 자동 계정 전환 정책·후보 상태 조회 및 즉시 여유 계정 전환 실행',
  },
  {
    command: 'browser-profiles',
    description: '감지된 Chrome/Edge 프로필, OS 기본 브라우저, OAuth 자동화 조건 조회',
  },
  {
    command: 'runtimes',
    description: '등록된 독립 런타임(OS-User/VM Peer/API Key/ADC) 및 자동 전환 가능 여부 조회',
  },
  {
    command: 'switch-runtime <idOrAlias>',
    description: '인증이 유효한 다른 런타임으로 무중단 12단계 즉시 자동 전환',
  },
  {
    command: 'worker-diagnostics',
    description: '호스트 독립 실행 환경(Windows 사용자/WSL2/Hyper-V/원격) 진단 및 비교표 조회',
  },
  {
    command: 'workers',
    description: '관리형 독립 Worker 목록 및 CPU/RAM/디스크·인증/모델 검증 상태 조회',
  },
  {
    command: 'worker-start <workerIdOrAlias>',
    description: '중지된 관리형 Worker 시작',
  },
  {
    command: 'worker-stop <workerIdOrAlias>',
    description: '유휴 상태인 관리형 Worker 안전 중지 (실행 중인 작업 보호)',
  },
  {
    command: 'worker-restart <workerIdOrAlias>',
    description: '관리형 Worker 재시작 및 헬스 재검증',
  },
  {
    command: 'verify-auth',
    description: '현재 Antigravity 인증 세션 및 활성 계정 할당량 즉시 재검증',
  },
  {
    command: 'switch-status',
    description: '계정 전환/인증 상태 머신(16개 상태, 15단계) 현재 상태 조회',
  },
  { command: 'convs', description: '최근 대화 및 실행 상태(RUNNING/IDLE) 조회' },
  { command: 'skills', description: '설치된 스킬 목록 조회' },
  { command: 'plugins', description: '플러그인 활성 상태 조회' },
  { command: 'mcps', description: 'MCP 서버 구성 조회' },
  { command: 'automations', description: '스케줄 자동화(Sidecars) 목록 조회' },
  { command: 'projects', description: '등록된 프로젝트 및 폴더 상태 조회' },
  {
    command: 'run <prompt>',
    description: '새 Antigravity 에이전트 대화를 생성해 프롬프트 실행',
  },
  {
    command: 'reply <convIdOrPrefix> <message>',
    description: '기존 대화에 메시지를 이어서 전송',
  },
];

function makeEmbed(
  title: string,
  description: string,
  color: number,
  fields: CommandField[],
): DiscordEmbedPayload {
  return {
    title,
    description,
    color,
    fields: fields.slice(0, 12),
    timestamp: new Date().toISOString(),
    footer: { text: 'AGY Control Command Router' },
  };
}

export async function executeCommand(
  engine: AgyControlEngine,
  rawInput: string,
  source = 'external',
): Promise<CommandExecutionResult> {
  const trimmed = rawInput
    .trim()
    .replace(/^(!agy|\/agy)\s*/i, '')
    .trim();

  const spaceIdx = trimmed.indexOf(' ');
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx))
    .toLowerCase()
    .trim();
  const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  if (!cmd || cmd === 'help' || cmd === '?') {
    const fields = AVAILABLE_COMMANDS.map((c) => ({
      name: c.command,
      value: c.description,
      inline: false,
    }));
    const summary = AVAILABLE_COMMANDS.map(
      (c) => `• \`${c.command}\`: ${c.description}`,
    ).join('\n');
    return {
      ok: true,
      command: 'help',
      title: 'AGY Control 명령어 도움말',
      summary,
      fields,
      discordEmbed: makeEmbed('AGY Control 명령어 도움말', summary, 0x3b82f6, fields),
    };
  }

  if (cmd === 'status' || cmd === 'overview') {
    const ov = await engine.getOverview();
    const fields: CommandField[] = [
      {
        name: 'Language Server',
        value: ov.environment.lsConnected ? '연결됨' : '로컬 파일 모드',
        inline: true,
      },
      {
        name: '대화',
        value:
          ov.counts.conversationsActive !== null
            ? `활성 ${ov.counts.conversationsActive} (실행 중 ${ov.counts.conversationsRunning ?? 0})`
            : 'LS 미연결',
        inline: true,
      },
      {
        name: '커스터마이징',
        value: `스킬 ${ov.counts.skills} · 규칙 ${ov.counts.rules} · 플러그인 ${ov.counts.pluginsEnabled}/${ov.counts.plugins}`,
        inline: true,
      },
      {
        name: 'Hooks / MCP',
        value: `훅 ${ov.counts.hooks} · MCP ${ov.counts.mcpServers}`,
        inline: true,
      },
      {
        name: '자동화 / 프로젝트',
        value: `자동화 ${ov.counts.automationsEnabled}/${ov.counts.automations} · 프로젝트 ${ov.counts.projects}`,
        inline: true,
      },
    ];
    const summary = fields.map((f) => `${f.name}: ${f.value}`).join(' | ');
    return {
      ok: true,
      command: 'status',
      title: 'Antigravity 시스템 상태',
      summary,
      fields,
      discordEmbed: makeEmbed('Antigravity 시스템 상태', summary, 0x10b981, fields),
      data: ov,
    };
  }

  if (
    cmd === 'all-quotas' ||
    cmd === 'quotas' ||
    cmd === 'allquota'
  ) {
    const refresh = /\brefresh\b|--refresh/i.test(rest);
    const all = await engine.getAllAccountsQuota({ refresh });
    const fields: CommandField[] = all.accounts.slice(0, 10).map((acc) => {
      const five =
        acc.fiveHourRemainingPercent !== null
          ? `5h ${acc.fiveHourRemainingPercent}%`
          : '5h 미조회';
      const week =
        acc.weeklyRemainingPercent !== null
          ? `주간 ${acc.weeklyRemainingPercent}%`
          : '주간 미조회';
      const stateTag =
        acc.freshness === 'live'
          ? '실시간'
          : acc.freshness === 'reset_elapsed'
            ? '리셋 경과'
            : acc.freshness === 'cached'
              ? '캐시'
              : '미조회';
      return {
        name: `${acc.isActive ? '[활성] ' : ''}${acc.email ?? acc.alias}`,
        value: `${five} · ${week} (${stateTag})`,
        inline: false,
      };
    });
    const summary = `총 ${all.totalAccounts}개 계정 중 ${all.fetchedAccountsCount}개 할당량 확인 (실시간 ${all.liveAccountsCount}개)`;
    return {
      ok: true,
      command: 'all-quotas',
      title: '전체 계정 남은 할당량',
      summary,
      fields,
      discordEmbed: makeEmbed(
        '전체 계정 남은 할당량',
        summary,
        0x10b981,
        fields,
      ),
      data: all,
    };
  }

  if (
    cmd === 'quota' ||
    cmd === 'remaining' ||
    cmd === 'limit' ||
    cmd === 'limits'
  ) {
    const q = await engine.getAccountQuota(true);
    const fields: CommandField[] = [];
    if (q.available && q.groups.length > 0) {
      for (const group of q.groups) {
        for (const b of group.buckets) {
          const barLen = 10;
          const filled = Math.max(
            0,
            Math.min(barLen, Math.round((b.remainingPercent / 100) * barLen)),
          );
          const bar = '█'.repeat(filled) + '░'.repeat(barLen - filled);
          fields.push({
            name: `${group.name} · ${formatQuotaWindowLabel(b)}`,
            value: `\`${bar}\` **${b.remainingPercent}%** 남음\n리셋: ${formatQuotaCountdown(b.resetTime)} (${formatQuotaResetLocal(b.resetTime)})`,
            inline: true,
          });
        }
      }
      if (q.planTier) {
        fields.push({
          name: '구독 플랜',
          value: q.planTier,
          inline: true,
        });
      }
    } else {
      fields.push({
        name: '상태',
        value: q.error || '남은 할당량 정보를 가져오지 못했습니다.',
        inline: false,
      });
    }
    const summary = formatQuotaCompactSummary(q);
    return {
      ok: q.available,
      command: 'quota',
      title: 'Antigravity 실시간 남은 할당량',
      summary,
      fields,
      discordEmbed: makeEmbed(
        'Antigravity 실시간 남은 할당량',
        summary,
        q.available ? 0x10b981 : 0xf59e0b,
        fields,
      ),
      data: q,
    };
  }

  if (cmd === 'usage' || cmd === 'stats') {
    const tokens = rest.split(/\s+/).filter(Boolean);
    const rangeArg = tokens.find((t) =>
      ['today', '7d', '30d', 'all'].includes(t.toLowerCase()),
    );
    const range: UsageRange = (rangeArg?.toLowerCase() as UsageRange) ?? 'all';
    const refreshQuota = tokens.some(
      (t) => t.toLowerCase() === 'refresh' || t.toLowerCase() === '--refresh',
    );
    const u = await engine.getUsageMetrics(range, { refreshQuota });
    const fmtBytes = (b: number) =>
      b >= 1024 ** 3
        ? `${(b / 1024 ** 3).toFixed(2)} GB`
        : b >= 1024 ** 2
          ? `${(b / 1024 ** 2).toFixed(1)} MB`
          : `${(b / 1024).toFixed(0)} KB`;

    const topModel = u.byModel[0];
    const quotaText = formatQuotaCompactSummary(u.quota);
    const fields: CommandField[] = [
      {
        name: '남은 할당량',
        value: quotaText,
        inline: false,
      },
      {
        name: '총 토큰 (신규+출력)',
        value: `${formatCompactTokens(u.totals.totalTokens)} (${formatCompactTokens(u.totals.freshAndOutputTokens)})`,
        inline: true,
      },
      {
        name: '캐시 적중률',
        value: `${u.totals.cacheHitRatio}% (${formatCompactTokens(u.totals.cacheReadTokens)})`,
        inline: true,
      },
      {
        name: 'AI 턴 / 도구 호출',
        value: `${u.totals.turns.toLocaleString()}턴 · ${u.totals.toolCalls.toLocaleString()}회`,
        inline: true,
      },
      {
        name: '주요 모델',
        value: topModel
          ? `${topModel.model} (${formatCompactTokens(topModel.totalTokens)})`
          : '기록 없음',
        inline: true,
      },
      {
        name: 'Antigravity 디스크',
        value: `${fmtBytes(u.storage.totalAppDataBytes)} (DB ${u.storage.conversationsDbCount}개)`,
        inline: true,
      },
      {
        name: '시스템 메모리',
        value: `${fmtBytes(u.system.usedMemBytes)} / ${fmtBytes(u.system.totalMemBytes)}`,
        inline: true,
      },
    ];
    const summary = `${quotaText} | 기간[${range}] · 누적 ${formatCompactTokens(u.totals.totalTokens)} 토큰 · 캐시 적중 ${u.totals.cacheHitRatio}% · ${u.totals.turns}턴 · 디스크 ${fmtBytes(u.storage.totalAppDataBytes)}`;
    return {
      ok: true,
      command: 'usage',
      title: `Antigravity 사용량 모니터 (${range})`,
      summary,
      fields,
      discordEmbed: makeEmbed(
        `Antigravity 사용량 모니터 (${range})`,
        summary,
        0x0ea5e9,
        fields,
      ),
      data: u,
    };
  }

  if (cmd === 'convs' || cmd === 'conversations') {
    const res = await engine.listConversations({ pageSize: 10 });
    if (!res.lsConnected) {
      const msg = res.error || 'ConversationService에 연결되어 있지 않습니다.';
      return {
        ok: false,
        command: 'convs',
        title: '대화 목록 조회 실패',
        summary: msg,
        fields: [],
        discordEmbed: makeEmbed('대화 목록 조회 불가', msg, 0xf59e0b, []),
        data: res,
      };
    }
    const fields: CommandField[] = res.conversations.slice(0, 8).map((c) => ({
      name: `${c.title || c.summary || c.id.slice(0, 8)}`,
      value: `상태: ${c.runState.replace('RUN_STATE_', '')} | ID: \`${c.id.slice(0, 8)}\``,
      inline: false,
    }));
    const summary = `총 ${res.conversations.length}개 대화 조회됨`;
    return {
      ok: true,
      command: 'convs',
      title: '최근 Antigravity 대화',
      summary,
      fields,
      discordEmbed: makeEmbed('최근 Antigravity 대화', summary, 0x3b82f6, fields),
      data: res,
    };
  }

  if (cmd === 'skills' || cmd === 'plugins' || cmd === 'mcps' || cmd === 'hooks') {
    const inv = await engine.listCustomizations();
    if (cmd === 'skills') {
      const fields = inv.skills.slice(0, 10).map((s) => ({
        name: `/${s.name} (${s.scope})`,
        value: (s.description || '설명 없음').slice(0, 120),
        inline: false,
      }));
      const summary = `스킬 총 ${inv.skills.length}개`;
      return {
        ok: true,
        command: cmd,
        title: 'Antigravity 스킬 목록',
        summary,
        fields,
        discordEmbed: makeEmbed('Antigravity 스킬 목록', summary, 0x6366f1, fields),
        data: inv.skills,
      };
    }
    if (cmd === 'plugins') {
      const fields = inv.plugins.slice(0, 10).map((p) => ({
        name: `${p.displayName || p.name} (${p.disabled ? '비활성' : '활성'})`,
        value: `dir: \`${p.dir}\` · Skills ${p.skills.length} · MCP ${p.mcpServers.length}`,
        inline: false,
      }));
      const summary = `플러그인 총 ${inv.plugins.length}개`;
      return {
        ok: true,
        command: cmd,
        title: 'Antigravity 플러그인 목록',
        summary,
        fields,
        discordEmbed: makeEmbed('Antigravity 플러그인 목록', summary, 0x6366f1, fields),
        data: inv.plugins,
      };
    }
    if (cmd === 'hooks') {
      const fields = inv.hooks.slice(0, 10).map((h) => ({
        name: `${h.name} (${h.enabled ? '활성' : '비활성'})`,
        value: `${h.scope} · 이벤트 ${h.events.map((e) => e.event).join(', ')}`,
        inline: false,
      }));
      const summary = `라이프사이클 훅 총 ${inv.hooks.length}개`;
      return {
        ok: true,
        command: cmd,
        title: 'Antigravity Hooks 목록',
        summary,
        fields,
        discordEmbed: makeEmbed('Antigravity Hooks 목록', summary, 0x0ea5e9, fields),
        data: inv.hooks,
      };
    }
    const fields = inv.mcpServers.slice(0, 10).map((m) => ({
      name: `${m.runtimeName} (${m.disabled ? '비활성' : '활성'})`,
      value: `${m.transport} · ${m.url || m.command || ''}`,
      inline: false,
    }));
    const summary = `MCP 서버 총 ${inv.mcpServers.length}개`;
    return {
      ok: true,
      command: cmd,
      title: 'Antigravity MCP 서버 목록',
      summary,
      fields,
      discordEmbed: makeEmbed('Antigravity MCP 서버 목록', summary, 0x0ea5e9, fields),
      data: inv.mcpServers,
    };
  }

  if (cmd === 'automations') {
    const orch = await engine.getOrchestrationData();
    const fields = orch.automations.slice(0, 10).map((a) => ({
      name: `${a.displayName} (${a.enabled ? '활성' : '대기'})`,
      value: a.cron ? `Cron: \`${a.cron}\`` : a.command || a.id,
      inline: false,
    }));
    const summary = `자동화 총 ${orch.automations.length}개`;
    return {
      ok: true,
      command: cmd,
      title: 'Antigravity 스케줄 자동화',
      summary,
      fields,
      discordEmbed: makeEmbed('Antigravity 스케줄 자동화', summary, 0x14b8a6, fields),
      data: orch.automations,
    };
  }

  if (cmd === 'projects') {
    const proj = await engine.getProjectsAndSettings();
    const fields = proj.projects.slice(0, 10).map((p) => ({
      name: p.name,
      value:
        p.folders.map((f) => `${f.localPath} (${f.exists ? 'OK' : 'Missing'})`).join('\n') ||
        '폴더 없음',
      inline: false,
    }));
    const summary = `프로젝트 총 ${proj.projects.length}개`;
    return {
      ok: true,
      command: cmd,
      title: 'Antigravity 프로젝트',
      summary,
      fields,
      discordEmbed: makeEmbed('Antigravity 프로젝트', summary, 0x3b82f6, fields),
      data: proj.projects,
    };
  }

  if (cmd === 'run') {
    if (!rest) {
      const msg = '실행할 프롬프트를 입력하세요. 예: `run 프로젝트 테스트 상태 점검해줘`';
      return {
        ok: false,
        command: 'run',
        title: '프롬프트 누락',
        summary: msg,
        fields: [],
        discordEmbed: makeEmbed('프롬프트 누락', msg, 0xf59e0b, []),
      };
    }
    try {
      const conv = await engine.createConversation(
        {
          title: `[${source}] ${rest.slice(0, 42)}`,
          model: 'flash',
          tags: [source, 'remote-command'],
          prompt: rest,
        },
        source,
      );
      const summary = `새 대화(${conv.id})를 생성해 프롬프트를 전달했습니다.`;
      const fields = [
        { name: 'Conversation ID', value: conv.id, inline: true },
        { name: 'Model', value: 'flash', inline: true },
      ];
      return {
        ok: true,
        command: 'run',
        title: '에이전트 작업 시작됨',
        summary,
        fields,
        discordEmbed: makeEmbed('에이전트 작업 시작됨', summary, 0x22c55e, fields),
        data: conv,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        command: 'run',
        title: '작업 시작 실패',
        summary: msg,
        fields: [],
        discordEmbed: makeEmbed('작업 시작 실패', msg, 0xef4444, []),
      };
    }
  }

  if (cmd === 'reply' || cmd === 'chat') {
    const sp = rest.indexOf(' ');
    const targetPrefix = (sp === -1 ? rest : rest.slice(0, sp)).trim();
    const msgText = (sp === -1 ? '' : rest.slice(sp + 1)).trim();
    if (!targetPrefix || !msgText) {
      const msg = '사용법: `reply <대화ID 또는 앞자리> <보낼 메시지>`';
      return {
        ok: false,
        command: cmd,
        title: '인자 부족',
        summary: msg,
        fields: [],
        discordEmbed: makeEmbed('인자 부족', msg, 0xf59e0b, []),
      };
    }

    const listRes = await engine.listConversations({ pageSize: 50, includeArchived: true });
    const matches = listRes.conversations.filter((c) =>
      c.id.toLowerCase().startsWith(targetPrefix.toLowerCase()),
    );
    const targetId =
      matches.length === 1
        ? matches[0].id
        : matches.length === 0 && targetPrefix.length >= 16
          ? targetPrefix
          : '';

    if (!targetId) {
      const msg =
        matches.length > 1
          ? `일치하는 대화가 ${matches.length}개입니다. ID를 더 길게 입력하세요.`
          : `'${targetPrefix}'로 시작하는 대화를 찾지 못했습니다.`;
      return {
        ok: false,
        command: cmd,
        title: '대상 대화 모호/없음',
        summary: msg,
        fields: [],
        discordEmbed: makeEmbed('대상 대화 찾기 실패', msg, 0xf59e0b, []),
      };
    }

    const sendRes = await engine.sendConversationMessage(
      {
        conversationId: targetId,
        message: msgText,
        allowContinueFallback: true,
      },
      source,
    );
    if (!sendRes.ok) {
      return {
        ok: false,
        command: cmd,
        title: '메시지 전송 실패',
        summary: sendRes.error || '전송 실패',
        fields: [],
        discordEmbed: makeEmbed(
          '메시지 전송 실패',
          sendRes.error || '전송 실패',
          0xef4444,
          [],
        ),
        data: sendRes,
      };
    }
    const summary =
      sendRes.mode === 'continued_conversation'
        ? `프로젝트 경계로 인해 기존 맥락을 이어 새 대화(${sendRes.newConversationId})로 계속했습니다.`
        : `대화(${targetId})에 메시지를 전달했습니다.`;
    return {
      ok: true,
      command: cmd,
      title: '대화 메시지 전송 완료',
      summary,
      fields: [
        { name: 'Conversation ID', value: sendRes.newConversationId || targetId, inline: true },
        { name: 'Mode', value: sendRes.mode || 'agentapi', inline: true },
      ],
      discordEmbed: makeEmbed('대화 메시지 전송 완료', summary, 0x22c55e, [
        { name: 'Conversation ID', value: sendRes.newConversationId || targetId, inline: true },
      ]),
      data: sendRes,
    };
  }

  if (cmd === 'accounts' || cmd === 'whoami' || cmd === 'account') {
    const snap = await engine.getAccountsSnapshot(true);
    const s = snap.activeSession;
    const fields: CommandField[] = [
      {
        name: '현재 활성 계정',
        value: s.email ? `${s.email} (${s.userTierName ?? s.planName ?? '플랜 미확인'})` : s.lsConnected ? '인증 없음 / 미확인' : 'LS 미연결 (미확인)',
        inline: false,
      },
      {
        name: '인증 상태',
        value: s.hasValidAuth ? '유효함' : s.expiredDetected ? '만료됨 (재인증 필요)' : '미인증/미확인',
        inline: true,
      },
      {
        name: '전환 FSM 상태',
        value: `${snap.fsm.state} (단계 ${snap.fsm.currentStep}/15)`,
        inline: true,
      },
      {
        name: '등록 프로필 / 격리 런타임',
        value: `${snap.accounts.length}개 등록 · 격리 실행 ${snap.isolatedRuntimes.length}개`,
        inline: true,
      },
    ];
    for (const acc of snap.accounts.slice(0, 4)) {
      fields.push({
        name: `${acc.id === snap.activeAccountId ? '● ' : ''}${acc.alias}`,
        value: `${acc.email ?? '이메일 미확인'} · ${acc.independenceLevel === 'isolated-runtime-profile' ? '환경 격리' : '공유 키링'}`,
        inline: true,
      });
    }
    const summary = `활성 계정: ${s.email ?? '미확인'} | 상태: ${s.hasValidAuth ? '유효' : s.expiredDetected ? '만료' : '미인증'} | 등록 프로필: ${snap.accounts.length}개`;
    return {
      ok: true,
      command: 'accounts',
      title: 'Antigravity 계정 및 인증 현황',
      summary,
      fields,
      discordEmbed: makeEmbed(
        'Antigravity 계정 및 인증 현황',
        summary,
        s.hasValidAuth ? 0x10b981 : 0xf59e0b,
        fields,
      ),
      data: snap,
    };
  }

  if (cmd === 'verify-auth' || cmd === 'verify') {
    const snap = await engine.verifyAccountSessionAndUsage(true);
    const s = snap.activeSession;
    const summary = `세션 재검증 완료: ${s.email ?? '미확인'} (유효=${s.hasValidAuth ?? '미확인'}, LS=${s.lsConnected ? '연결' : '미연결'})`;
    const fields: CommandField[] = [
      { name: '활성 계정', value: s.email ?? '미확인', inline: true },
      { name: '티어/플랜', value: s.userTierName ?? s.planName ?? '미확인', inline: true },
      { name: '검증 시각', value: s.checkedAt, inline: true },
    ];
    return {
      ok: Boolean(s.hasValidAuth),
      command: 'verify-auth',
      title: '계정 세션 실시간 검증',
      summary,
      fields,
      discordEmbed: makeEmbed(
        '계정 세션 실시간 검증',
        summary,
        s.hasValidAuth ? 0x22c55e : 0xf59e0b,
        fields,
      ),
      data: snap,
    };
  }

  if (cmd === 'switch-status' || cmd === 'fsm') {
    const snap = await engine.getAccountsSnapshot(false);
    const fsm = snap.fsm;
    const fields: CommandField[] = [
      { name: 'FSM 상태', value: fsm.state, inline: true },
      { name: '진행 단계', value: `${fsm.currentStep} / ${fsm.totalSteps} (${fsm.stepLabel})`, inline: true },
      { name: '목표 프로필', value: fsm.expectedEmail || fsm.targetAccountId || '없음', inline: true },
    ];
    if (fsm.errorMessage) {
      fields.push({ name: '오류/사유', value: fsm.errorMessage, inline: false });
    }
    const summary = `FSM: ${fsm.state} · 단계 ${fsm.currentStep}/${fsm.totalSteps} (${fsm.stepLabel})`;
    return {
      ok: fsm.state !== 'FAILED' && fsm.state !== 'RECOVERY_REQUIRED',
      command: 'switch-status',
      title: '계정 전환 상태 머신(FSM)',
      summary,
      fields,
      discordEmbed: makeEmbed('계정 전환 상태 머신(FSM)', summary, 0x6366f1, fields),
      data: fsm,
    };
  }

  if (cmd === 'browser-profiles' || cmd === 'browsers') {
    const scan = await engine.scanBrowserProfiles();
    const fields: CommandField[] = scan.profiles.slice(0, 8).map((p) => ({
      name: `${p.engine.toUpperCase()} · ${p.displayName} (${p.profileDirectory})`,
      value: `${p.detectedEmail ?? '미확인'} · 존재=${p.profileExists ? '예' : '아니오'} · OS기본=${p.isDefaultOsBrowserProfile ? '예' : '아니오'}`,
      inline: false,
    }));
    const summary = `브라우저 ${scan.browsers.length}개 · 프로필 ${scan.profiles.length}개 · OS HTTPS=${scan.oauthCapabilities.osDefaultHttpsProgId ?? '미확인'} · prompt=consent=${scan.oauthCapabilities.hardcodedPromptConsent}`;
    return {
      ok: true,
      command: 'browser-profiles',
      title: '브라우저 프로필 연동 & OAuth 조사 결과',
      summary,
      fields,
      discordEmbed: makeEmbed('브라우저 프로필 연동 & OAuth 조사 결과', summary, 0x10b981, fields),
      data: scan,
    };
  }

  if (cmd === 'failover' || cmd === 'autoswitch' || cmd === 'auto-failover') {
    if (rest.toLowerCase() === 'switch' || rest.toLowerCase() === 'now') {
      const exec = await engine.executeQuotaFailover({
        trigger: 'manual_failover',
        force: true,
        reason: '원격 커맨드 요청',
      });
      return {
        ok: exec.ok,
        command: 'failover',
        title: '자동 계정 전환 실행',
        summary: exec.message,
        fields: [
          { name: '모드', value: exec.mode, inline: true },
          { name: '결과', value: exec.actionTaken, inline: true },
          {
            name: '대상 계정',
            value:
              exec.event?.toEmail ??
              exec.snapshot.recommendedTarget?.email ??
              exec.snapshot.recommendedTarget?.alias ??
              '-',
            inline: true,
          },
        ],
        discordEmbed: makeEmbed(
          '자동 계정 전환 실행',
          exec.message,
          exec.switched ? 0x10b981 : 0xf59e0b,
          [],
        ),
        data: exec,
      };
    }
    const snap = await engine.getQuotaFailoverSnapshot({ evaluate: true, refresh: false });
    const fields: CommandField[] = [
      { name: '자동 전환', value: snap.policy.enabled ? '활성 (ON)' : '꺼짐 (OFF)', inline: true },
      { name: '임계치', value: `${snap.policy.thresholdPercent}% 이하`, inline: true },
      {
        name: '현재 활성',
        value: `${snap.activeEmail ?? snap.activeRuntimeId ?? '미확인'} (${snap.activeRemainingPercent ?? '--'}%)`,
        inline: true,
      },
      {
        name: '추천 대상',
        value: snap.recommendedTarget
          ? `${snap.recommendedTarget.alias} (${snap.recommendedTarget.effectiveRemainingPercent ?? '--'}% · ${snap.recommendedTarget.switchMechanism})`
          : '없음',
        inline: false,
      },
    ];
    return {
      ok: true,
      command: 'failover',
      title: '할당량 부족 자동 전환 상태',
      summary: snap.statusNote,
      fields,
      discordEmbed: makeEmbed(
        '할당량 부족 자동 전환 상태',
        snap.statusNote,
        snap.isBelowThreshold ? 0xf59e0b : 0x10b981,
        fields,
      ),
      data: snap,
    };
  }

  if (cmd === 'runtimes' || cmd === 'rt') {
    const snap = await engine.getRuntimesSnapshot(false);
    const fields: CommandField[] = snap.runtimes.slice(0, 8).map((rt) => ({
      name: `${rt.runtimeId === snap.activeRuntimeId ? '● [활성] ' : ''}${rt.alias}`,
      value: `${rt.verifiedEmail ?? '미인증'} · ${rt.status} · 자동전환=${rt.supportsAutoSwitch ? '가능' : '불가'} (${rt.driver})`,
      inline: false,
    }));
    const activeRt = snap.runtimes.find(
      (r) => r.runtimeId === snap.activeRuntimeId,
    );
    const summary = `활성 런타임: ${activeRt?.alias ?? snap.activeRuntimeId} (${activeRt?.verifiedEmail ?? '미확인'}) · 등록 수: ${snap.runtimes.length}`;
    return {
      ok: true,
      command: 'runtimes',
      title: 'Runtime Broker 목록 및 상태',
      summary,
      fields,
      discordEmbed: makeEmbed(
        'Runtime Broker 목록 및 상태',
        summary,
        0x0ea5e9,
        fields,
      ),
      data: snap,
    };
  }

  if (cmd === 'switch-runtime' || cmd === 'use-runtime') {
    if (!rest) {
      const msg = "사용법: `switch-runtime <runtimeId 또는 별칭>`";
      return {
        ok: false,
        command: 'switch-runtime',
        title: '런타임 전환 오류',
        summary: msg,
        fields: [],
        discordEmbed: makeEmbed('런타임 전환 오류', msg, 0xef4444, []),
      };
    }
    const snap = await engine.getRuntimesSnapshot(false);
    const needle = rest.toLowerCase();
    const target = snap.runtimes.find(
      (r) =>
        r.runtimeId.toLowerCase() === needle ||
        r.alias.toLowerCase() === needle ||
        (r.verifiedEmail?.toLowerCase() ?? '') === needle,
    );
    if (!target) {
      const msg = `일치하는 런타임 '${rest}'을(를) 찾을 수 없습니다. 'runtimes' 명령으로 확인하세요.`;
      return {
        ok: false,
        command: 'switch-runtime',
        title: '런타임 미발견',
        summary: msg,
        fields: [],
        discordEmbed: makeEmbed('런타임 미발견', msg, 0xf59e0b, []),
      };
    }
    const report = await engine.switchActiveRuntime(target.runtimeId);
    const fields: CommandField[] = [
      {
        name: '활성 런타임',
        value: `${target.alias} (${report.targetRuntimeId})`,
        inline: true,
      },
      {
        name: '검증 계정',
        value: report.targetEmail ?? '미확인',
        inline: true,
      },
      {
        name: '소요 / 보존된 실행 작업',
        value: `${report.durationMs}ms · 보존 ${report.preservedRunningConversations}건`,
        inline: true,
      },
    ];
    if (report.errorMessage) {
      fields.push({ name: '상태 상세', value: report.errorMessage, inline: false });
    }
    const summary = report.ok
      ? `즉시 자동 전환 완료: ${target.alias} (${report.targetEmail ?? '미확인'}) [${report.durationMs}ms]`
      : `전환 실패 (${report.errorCode}): ${report.errorMessage}`;
    return {
      ok: report.ok,
      command: 'switch-runtime',
      title: '자동 런타임 전환 결과 (12단계)',
      summary,
      fields,
      discordEmbed: makeEmbed(
        '자동 런타임 전환 결과 (12단계)',
        summary,
        report.ok ? 0x10b981 : report.reauthRequired ? 0xf59e0b : 0xef4444,
        fields,
      ),
      data: report,
    };
  }

  if (cmd === 'worker-diagnostics' || cmd === 'diag-workers') {
    const diag = await engine.getHostProvisioningDiagnostics(true);
    const rec = diag.environments.find((e) => e.recommended) ?? diag.environments[0];
    const fields: CommandField[] = diag.environments.slice(0, 5).map((c) => ({
      name: `#${c.rank} ${c.label} [${c.availableNow ? '즉시 가능' : c.requiresReboot ? '재부팅 필요' : c.requiresAdmin ? 'UAC 필요' : '준비 필요'}]`,
      value: `유휴 ${c.estimatedIdleRamMb}MB / 활성 ${c.estimatedActiveRamMb}MB · ${c.officialSupportNote}`,
      inline: false,
    }));
    const summary = `OS ${diag.osCaption} · 권장 1순위: ${rec?.label ?? '-'} · 관리자권한=${diag.isAdmin} · VMP=${diag.virtualMachinePlatformState}`;
    return {
      ok: true,
      command: 'worker-diagnostics',
      title: '독립 실행 환경 호스트 진단',
      summary,
      fields,
      discordEmbed: makeEmbed('독립 실행 환경 호스트 진단', summary, 0x0ea5e9, fields),
      data: diag,
    };
  }

  if (cmd === 'workers') {
    const snap = await engine.getWorkersSnapshot(false);
    const fields: CommandField[] =
      snap.workers.length === 0
        ? [
            {
              name: '등록된 Worker 없음',
              value: '앱 UI의 "계정 추가 마법사"로 새 독립 Worker를 구성하세요.',
              inline: false,
            },
          ]
        : snap.workers.slice(0, 8).map((w) => ({
            name: `${w.alias} (${w.envType})`,
            value: `상태=${w.lifecycleState} | 자동전환=${w.supportsAutoSwitch ? '가능' : '미검증'} | ${w.verifiedEmail ?? w.osUser ?? '-'} | RAM ${w.telemetry ? `${Math.round(w.telemetry.memoryRssBytes / (1024 * 1024))}MB` : '-'}`,
            inline: false,
          }));
    const summary = `관리형 Worker ${snap.workers.length}개 · 자동전환 인증 ${snap.workers.filter((w) => w.supportsAutoSwitch).length}개`;
    return {
      ok: true,
      command: 'workers',
      title: 'Worker 생명주기 및 텔레메트리',
      summary,
      fields,
      discordEmbed: makeEmbed('Worker 생명주기 및 텔레메트리', summary, 0x10b981, fields),
      data: snap,
    };
  }

  if (cmd === 'worker-start' || cmd === 'worker-stop' || cmd === 'worker-restart') {
    if (!rest) {
      const msg = `사용법: \`${cmd} <workerId 또는 별칭>\``;
      return {
        ok: false,
        command: cmd,
        title: 'Worker 제어 오류',
        summary: msg,
        fields: [],
        discordEmbed: makeEmbed('Worker 제어 오류', msg, 0xef4444, []),
      };
    }
    const snap = await engine.getWorkersSnapshot(false);
    const needle = rest.toLowerCase();
    const w = snap.workers.find(
      (item) =>
        item.workerId.toLowerCase() === needle ||
        item.alias.toLowerCase() === needle,
    );
    if (!w) {
      const msg = `Worker '${rest}'을(를) 찾을 수 없습니다.`;
      return {
        ok: false,
        command: cmd,
        title: 'Worker 미발견',
        summary: msg,
        fields: [],
        discordEmbed: makeEmbed('Worker 미발견', msg, 0xf59e0b, []),
      };
    }
    const updated =
      cmd === 'worker-start'
        ? await engine.startManagedWorker(w.workerId)
        : cmd === 'worker-stop'
          ? await engine.stopManagedWorker(w.workerId)
          : await engine.restartManagedWorker(w.workerId);
    const summary = `Worker '${updated.alias}' ${cmd} 완료 -> ${updated.lifecycleState}`;
    return {
      ok: true,
      command: cmd,
      title: 'Worker 생명주기 제어',
      summary,
      fields: [
        { name: 'Worker', value: updated.alias, inline: true },
        { name: '상태', value: updated.lifecycleState, inline: true },
        { name: '자동전환', value: updated.supportsAutoSwitch ? '가능' : '불가', inline: true },
      ],
      discordEmbed: makeEmbed('Worker 생명주기 제어', summary, 0x10b981, []),
      data: updated,
    };
  }

  const unknownMsg = `알 수 없는 명령 '${cmd}'입니다. 'help'로 지원 명령을 확인하세요.`;
  return {
    ok: false,
    command: cmd,
    title: '알 수 없는 명령',
    summary: unknownMsg,
    fields: [],
    discordEmbed: makeEmbed('알 수 없는 명령', unknownMsg, 0xf59e0b, []),
  };
}
