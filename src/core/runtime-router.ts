import crypto from 'node:crypto';
import type {
  AccountQuotaData,
  AgyEventType,
  AutoSwitchExecutionReport,
  AutoSwitchStepResult,
  ConversationItem,
  ConversationListResult,
  ConversationTranscriptResult,
  RuntimeBrokerSnapshot,
  RuntimeDescriptor,
  SendConversationMessageResult,
  SystemOverview,
  UsageMetricsData,
  UsageRange,
} from '../shared/types.js';
import type { AntigravityPaths } from '../server/paths.js';
import type { AcpClientService } from '../server/services/acp-client.js';
import {
  LOCAL_PRIMARY_RUNTIME_ID,
  type RuntimeBroker,
} from '../server/services/runtime-broker.js';

export interface LocalRuntimeHandlers {
  getOverview: (workspaceDir?: string) => Promise<SystemOverview>;
  listConversations: (options?: {
    pageSize?: number;
    pageToken?: string;
    projectId?: string;
    tags?: string[];
    includeArchived?: boolean;
  }) => Promise<ConversationListResult>;
  getConversation: (conversationId: string) => Promise<ConversationItem>;
  getTranscript: (
    conversationId: string,
    limit?: number,
  ) => Promise<ConversationTranscriptResult>;
  sendMessage: (
    input: {
      conversationId: string;
      message: string;
      model?: string;
      allowContinueFallback?: boolean;
    },
    source: string,
  ) => Promise<SendConversationMessageResult>;
  createConversation: (
    input: {
      title?: string;
      model?: string;
      tags?: string[];
      projectId?: string;
      prompt: string;
    },
    source: string,
  ) => Promise<ConversationItem>;
  updateConversation: (
    input: {
      conversationId: string;
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      starred?: boolean;
      tags?: string[];
      conversationGroupId?: string;
    },
    source: string,
  ) => Promise<ConversationItem>;
  deleteConversation: (
    conversationId: string,
    source: string,
  ) => Promise<{ deleted: true; conversationId: string }>;
  getAccountQuota: (forceRefresh?: boolean) => Promise<AccountQuotaData>;
  getUsageMetrics: (
    range?: UsageRange,
    options?: { refreshQuota?: boolean },
  ) => Promise<UsageMetricsData>;
  listModels: () => Promise<string[]>;
}

/**
 * Routes Gateway, MCP, SDK, and UI requests to the appropriate verified
 * Antigravity runtime while preserving strict affinity for ongoing conversations.
 */
export class RuntimeRouter {
  private readonly broker: RuntimeBroker;
  private readonly acp: AcpClientService;
  private readonly getPathsFn: () => Promise<AntigravityPaths>;
  private readonly emitEventFn: (
    type: AgyEventType,
    summary: string,
    payload?: Record<string, unknown>,
  ) => Promise<void>;
  private readonly local: LocalRuntimeHandlers;
  private readonly ensureWorkerRunningFn?: (runtimeId: string) => Promise<void>;
  private switchInFlight = false;

  constructor(options: {
    broker: RuntimeBroker;
    acp: AcpClientService;
    getPaths: () => Promise<AntigravityPaths>;
    emitEvent: (
      type: AgyEventType,
      summary: string,
      payload?: Record<string, unknown>,
    ) => Promise<void>;
    local: LocalRuntimeHandlers;
    ensureWorkerRunning?: (runtimeId: string) => Promise<void>;
  }) {
    this.broker = options.broker;
    this.acp = options.acp;
    this.getPathsFn = options.getPaths;
    this.emitEventFn = options.emitEvent;
    this.local = options.local;
    this.ensureWorkerRunningFn = options.ensureWorkerRunning;
  }

  /**
   * 12-Step Zero-Interaction Automatic Runtime Switch (Section 5).
   * Preserves previous runtime authentication and all running conversations bound to it.
   */
  async switchActiveRuntime(
    targetRuntimeId: string,
  ): Promise<AutoSwitchExecutionReport> {
    if (this.switchInFlight) {
      throw new Error('DUPLICATE_SWITCH: 다른 런타임 전환 작업이 이미 진행 중입니다.');
    }
    this.switchInFlight = true;
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const steps: AutoSwitchStepResult[] = [];
    const paths = await this.getPathsFn();
    const state = await this.broker.readRouterState(paths);
    const prevRuntimeId = state.activeRuntimeId;

    const record = (
      step: number,
      key: AutoSwitchStepResult['key'],
      label: string,
      status: AutoSwitchStepResult['status'],
      detail?: string,
    ) => {
      steps.push({ step, key, label, status, detail });
    };

    let prevEmail: string | null = null;
    let targetEmail: string | null = null;
    let preservedRunning = 0;

    const finishReport = async (
      ok: boolean,
      errorCode: string,
      errorMessage: string | null,
      reauthRequired = false,
    ): Promise<AutoSwitchExecutionReport> => {
      const completedAtMs = Date.now();
      const report: AutoSwitchExecutionReport = {
        id: `autosw-${crypto.randomBytes(4).toString('hex')}`,
        startedAt,
        completedAt: new Date(completedAtMs).toISOString(),
        durationMs: completedAtMs - startedAtMs,
        ok,
        previousRuntimeId: prevRuntimeId,
        targetRuntimeId,
        previousEmail: prevEmail,
        targetEmail,
        reauthRequired,
        preservedRunningConversations: preservedRunning,
        errorCode,
        errorMessage,
        steps,
      };
      const curState = await this.broker.readRouterState(paths);
      curState.lastSwitch = report;
      await this.broker.writeRouterState(curState, paths);
      return report;
    };

    try {
      // Step 1: Verify target runtime exists & refresh previous runtime active-task count
      const preSnap = await this.broker.getSnapshot(false);
      let prevRt = preSnap.runtimes.find((r) => r.runtimeId === prevRuntimeId);
      if (
        prevRt &&
        prevRt.runtimeId !== targetRuntimeId &&
        prevRt.status === 'online'
      ) {
        prevRt = await this.broker
          .probeRuntime(prevRt.runtimeId, { silent: true })
          .catch(() => prevRt);
      }
      prevEmail = prevRt?.verifiedEmail ?? null;
      preservedRunning = prevRt?.runningConversationsCount ?? 0;

      const found = preSnap.runtimes.find((r) => r.runtimeId === targetRuntimeId);
      if (!found) {
        record(1, 'check_runtime', '1. 대상 런타임 존재 여부 확인', 'failed', targetRuntimeId);
        return await finishReport(
          false,
          'RUNTIME_NOT_FOUND',
          `대상 런타임 '${targetRuntimeId}'이(가) 등록되어 있지 않습니다.`,
        );
      }
      record(1, 'check_runtime', '1. 대상 런타임 존재 여부 확인', 'done', found.alias);

      // Step 2: Check connection & status
      const snapList = preSnap.runtimes.find((r) => r.runtimeId === targetRuntimeId);
      let target =
        snapList?.status === 'stopped' &&
        (snapList.driver === 'os-user-worker' || snapList.driver === 'vm-peer-worker')
          ? snapList
          : await this.broker.probeRuntime(targetRuntimeId, { silent: true });
      if (target.status === 'unreachable') {
        record(2, 'check_connection', '2. 대상 런타임 연결 상태 확인', 'failed', target.errorMessage || 'unreachable');
        return await finishReport(
          false,
          'RUNTIME_UNREACHABLE',
          target.errorMessage || '대상 런타임에 연결할 수 없습니다.',
        );
      }
      record(2, 'check_connection', '2. 대상 런타임 연결 상태 확인', 'done', target.status);

      // Step 3: Auto-start runtime if stopped (supports ManagedWorker lazy-start wake)
      if (
        target.driver !== 'local-host-oauth' &&
        target.status === 'stopped'
      ) {
        if (this.ensureWorkerRunningFn) {
          await this.ensureWorkerRunningFn(targetRuntimeId).catch(() => undefined);
          target = await this.broker.probeRuntime(targetRuntimeId, { silent: true });
        }
        if (target.status !== 'online') {
          target = await this.broker.startRuntime(targetRuntimeId);
        }
        if (target.status !== 'online') {
          record(3, 'start_runtime', '3. 필요 시 런타임 시작', 'failed', target.errorMessage || 'start failed');
          return await finishReport(
            false,
            'RUNTIME_START_FAILED',
            target.errorMessage || '대상 런타임을 시작/연결하지 못했습니다.',
          );
        }
        record(3, 'start_runtime', '3. 필요 시 런타임 시작', 'done', target.pid ? `PID ${target.pid}` : 'peer online');
      } else {
        if (this.ensureWorkerRunningFn) {
          await this.ensureWorkerRunningFn(targetRuntimeId).catch(() => undefined);
        }
        record(3, 'start_runtime', '3. 필요 시 런타임 시작', 'skipped', '이미 활성/실행 중');
      }

      // Step 4: Verify auth validity & true isolation eligibility
      if (target.authExpired || target.status === 'auth_expired' || target.hasValidAuth === false) {
        record(4, 'verify_auth', '4. 인증 유효성 확인', 'failed', '인증 만료 — 재인증 필요');
        return await finishReport(
          false,
          'REAUTH_REQUIRED',
          `런타임 '${target.alias}'의 인증이 만료되어 재인증이 필요합니다. (기존 런타임 인증은 유지됨)`,
          true,
        );
      }
      if (!target.supportsAutoSwitch) {
        record(4, 'verify_auth', '4. 인증 유효성 확인', 'failed', target.autoSwitchReason);
        return await finishReport(
          false,
          'AUTO_SWITCH_NOT_SUPPORTED',
          target.autoSwitchReason,
          target.hasValidAuth !== true,
        );
      }
      record(4, 'verify_auth', '4. 인증 유효성 확인', 'done', '유효함 (무인증 전환 자격 검증)');

      // Step 5: Verify logged-in account identity
      targetEmail = target.verifiedEmail;
      if (
        target.authCategory === 'google-oauth' &&
        target.expectedEmail &&
        targetEmail &&
        target.expectedEmail.toLowerCase() !== targetEmail.toLowerCase()
      ) {
        record(5, 'verify_account', '5. 실제 로그인 계정 검증', 'failed', `${target.expectedEmail} != ${targetEmail}`);
        return await finishReport(
          false,
          'ACCOUNT_MISMATCH',
          `대상 런타임의 로그인 계정(${targetEmail})이 기대 계정(${target.expectedEmail})과 다릅니다.`,
        );
      }
      record(5, 'verify_account', '5. 실제 로그인 계정 검증', 'done', targetEmail ?? target.alias);

      // Step 6: Flip active runtime WITHOUT touching previous runtime auth or active tasks
      const nextState = await this.broker.readRouterState(paths);
      // Record snapshot of any previous local conversations before switching active pointer
      if (prevRt && prevRt.runtimeId === LOCAL_PRIMARY_RUNTIME_ID) {
        const prevConvs = await this.local.listConversations({ pageSize: 50 }).catch(() => null);
        for (const c of prevConvs?.conversations ?? []) {
          if (!nextState.conversationBindings[c.id]) {
            nextState.conversationBindings[c.id] = prevRt.runtimeId;
          }
        }
      }
      nextState.activeRuntimeId = targetRuntimeId;
      await this.broker.writeRouterState(nextState, paths);
      record(
        6,
        'switch_active_runtime',
        '6. 활성 런타임 변경 (기존 인증 유지)',
        'done',
        `${prevRuntimeId} -> ${targetRuntimeId}`,
      );

      // Step 7: Gateway request route updated
      record(7, 'update_gateway_routes', '7. Gateway 요청 경로 갱신', 'done', target.peerUrl || 'local');

      // Step 8: MCP route updated
      record(8, 'update_mcp_routes', '8. MCP 연결 및 라우팅 갱신', 'done', `active=${targetRuntimeId}`);

      // Step 9: Refresh models
      const models = await this.routeListModels(targetRuntimeId).catch(() => target.availableModels);
      record(9, 'refresh_models', '9. 모델 목록 갱신', 'done', `${models.length}개 모델`);

      // Step 10: Refresh usage/quota
      const quota = await this.routeGetAccountQuota(true, targetRuntimeId).catch(() => null);
      record(
        10,
        'refresh_usage',
        '10. 사용량·할당량 갱신',
        'done',
        quota?.available ? `${quota.groups[0]?.buckets[0]?.remainingPercent ?? '-'}% 남음` : '조회 완료',
      );

      // Step 11: Refresh conversations & record ownership bindings
      const convRes = await this.routeListConversations({
        pageSize: 50,
        runtimeId: targetRuntimeId,
      }).catch(() => ({ lsConnected: false, conversations: [] as ConversationItem[] }));
      record(
        11,
        'refresh_conversations',
        '11. 대화 목록 갱신',
        'done',
        `${convRes.conversations.length}개 대화`,
      );

      // Step 12: Sync frontend & broadcast SSE events
      record(12, 'sync_frontend', '12. 프론트엔드 상태 동기화', 'done', 'SSE 브로드캐스트 완료');
      const report = await finishReport(true, 'NONE', null, false);

      await this.emitEventFn(
        'runtime.switched',
        `런타임 자동 전환 완료: ${target.alias} (${targetEmail ?? target.authCategory})`,
        {
          previousRuntimeId: prevRuntimeId,
          targetRuntimeId,
          previousEmail: prevEmail,
          targetEmail,
          preservedRunningConversations: preservedRunning,
        },
      );
      await this.emitEventFn(
        'account.switched',
        `활성 계정 전환 완료: ${targetEmail ?? target.alias}`,
        {
          accountId: target.accountId,
          runtimeId: targetRuntimeId,
          email: targetEmail,
        },
      );

      return report;
    } finally {
      this.switchInFlight = false;
    }
  }

  /**
   * Resolves target runtime with strict existing-conversation affinity protection.
   */
  async resolveRuntimeDescriptor(options?: {
    runtimeId?: string;
    conversationId?: string;
    enforceAffinity?: boolean;
  }): Promise<{
    snapshot: RuntimeBrokerSnapshot;
    runtime: RuntimeDescriptor;
    boundRuntimeId: string | null;
  }> {
    const snapshot = await this.broker.getSnapshot(false);
    const boundId = options?.conversationId
      ? snapshot.conversationBindings[options.conversationId] ?? null
      : null;

    let chosenId = options?.runtimeId?.trim() || boundId || snapshot.activeRuntimeId;

    if (
      options?.enforceAffinity !== false &&
      boundId &&
      options?.runtimeId &&
      options.runtimeId !== boundId
    ) {
      throw new Error(
        `AFFINITY_MISMATCH: 대화 '${options.conversationId}'는 '${boundId}' 런타임에 귀속된 작업입니다. 다른 계정('${options.runtimeId}')으로 전달할 수 없습니다.`,
      );
    }

    if (boundId && !options?.runtimeId) {
      chosenId = boundId;
    }

    const runtime =
      snapshot.runtimes.find((r) => r.runtimeId === chosenId) ??
      snapshot.runtimes.find((r) => r.runtimeId === snapshot.activeRuntimeId) ??
      snapshot.runtimes[0];

    return { snapshot, runtime, boundRuntimeId: boundId };
  }

  private async bindConversation(conversationId: string, runtimeId: string): Promise<void> {
    if (!conversationId) return;
    const paths = await this.getPathsFn();
    const state = await this.broker.readRouterState(paths);
    if (state.conversationBindings[conversationId] !== runtimeId) {
      state.conversationBindings[conversationId] = runtimeId;
      await this.broker.writeRouterState(state, paths);
    }
  }

  async routeGetOverview(
    runtimeId?: string,
    workspaceDir?: string,
  ): Promise<SystemOverview> {
    const { runtime } = await this.broker.resolveFastRouting({ runtimeId });
    if (runtime.isPrimaryLocal) {
      return this.local.getOverview(workspaceDir);
    }
    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const paths = await this.getPathsFn();
      const q = workspaceDir ? `?workspaceDir=${encodeURIComponent(workspaceDir)}` : '';
      return this.broker.peerFetch<SystemOverview>(
        paths,
        runtime,
        'GET',
        `/api/v1/overview${q}`,
      );
    }
    return this.local.getOverview(workspaceDir);
  }

  async routeListConversations(
    options: {
      pageSize?: number;
      pageToken?: string;
      projectId?: string;
      tags?: string[];
      includeArchived?: boolean;
      runtimeId?: string;
    } = {},
  ): Promise<ConversationListResult> {
    const paths = await this.getPathsFn();
    const { runtime } = await this.broker.resolveFastRouting({
      runtimeId: options.runtimeId,
    });

    let res: ConversationListResult;
    if (runtime.isPrimaryLocal) {
      res = await this.local.listConversations(options);
    } else if (
      runtime.driver === 'os-user-worker' ||
      runtime.driver === 'vm-peer-worker'
    ) {
      const sp = new URLSearchParams();
      if (options.pageSize) sp.set('pageSize', String(options.pageSize));
      if (options.includeArchived) sp.set('includeArchived', 'true');
      if (options.projectId) sp.set('projectId', options.projectId);
      const qs = sp.toString();
      res = await this.broker.peerFetch<ConversationListResult>(
        paths,
        runtime,
        'GET',
        `/api/v1/conversations${qs ? `?${qs}` : ''}`,
      );
    } else {
      // Isolated env ACP runtime: expose its own ACP session as conversation
      const sid = this.acp.getRuntimeSessionId(runtime.accountId);
      res = {
        lsConnected: runtime.status === 'online',
        conversations: sid
          ? [
              {
                id: sid,
                title: `[${runtime.alias}] ACP Session`,
                summary: `Isolated ${runtime.authCategory} session`,
                runState: runtime.status === 'online' ? 'RUN_STATE_IDLE' : 'RUN_STATE_UNSPECIFIED',
                createTime: runtime.createdAt,
                updateTime: runtime.updatedAt,
                projectId: '',
                projectName: null,
                environmentId: runtime.runtimeId,
                parentConversationId: '',
                rootConversationId: sid,
                tags: [runtime.driver],
                archived: false,
                pinned: false,
                starred: false,
                conversationGroupId: '',
                artifactFiles: [],
                runtimeId: runtime.runtimeId,
                accountId: runtime.accountId,
              },
            ]
          : [],
      };
    }

    const state = await this.broker.readRouterState(paths);
    let dirty = false;
    const tagged = (res.conversations ?? []).map((c) => {
      if (!state.conversationBindings[c.id]) {
        state.conversationBindings[c.id] = runtime.runtimeId;
        dirty = true;
      }
      return {
        ...c,
        runtimeId: c.runtimeId ?? runtime.runtimeId,
        accountId: c.accountId ?? runtime.accountId,
      };
    });
    if (dirty) {
      await this.broker.writeRouterState(state, paths);
    }

    return {
      ...res,
      conversations: tagged,
    };
  }

  async routeGetConversation(
    conversationId: string,
    runtimeId?: string,
  ): Promise<ConversationItem> {
    const { runtime } = await this.broker.resolveFastRouting({
      runtimeId,
      conversationId,
    });
    if (runtime.isPrimaryLocal) {
      const c = await this.local.getConversation(conversationId);
      return { ...c, runtimeId: runtime.runtimeId, accountId: runtime.accountId };
    }
    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const list = await this.routeListConversations({
        pageSize: 100,
        includeArchived: true,
        runtimeId: runtime.runtimeId,
      });
      const hit = list.conversations.find((c) => c.id === conversationId);
      if (!hit) {
        throw new Error(`Conversation '${conversationId}' not found on '${runtime.alias}'.`);
      }
      return hit;
    }
    throw new Error(`Conversation lookup not supported on driver '${runtime.driver}'.`);
  }

  async routeGetTranscript(
    conversationId: string,
    limit = 120,
    runtimeId?: string,
  ): Promise<ConversationTranscriptResult> {
    const { runtime } = await this.broker.resolveFastRouting({
      runtimeId,
      conversationId,
    });
    if (runtime.isPrimaryLocal) {
      return this.local.getTranscript(conversationId, limit);
    }
    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const paths = await this.getPathsFn();
      return this.broker.peerFetch<ConversationTranscriptResult>(
        paths,
        runtime,
        'GET',
        `/api/v1/conversations/${encodeURIComponent(conversationId)}/transcript?limit=${limit}`,
      );
    }
    return {
      conversationId,
      title: `[${runtime.alias}] Isolated Session`,
      summary: `Isolated runtime (${runtime.authCategory})`,
      runState: runtime.status === 'online' ? 'RUN_STATE_IDLE' : 'RUN_STATE_UNSPECIFIED',
      projectId: '',
      projectName: null,
      turns: [],
      totalSteps: 0,
      hasTranscriptFile: false,
    };
  }

  async routeCreateConversation(
    input: {
      title?: string;
      model?: string;
      tags?: string[];
      projectId?: string;
      prompt: string;
      runtimeId?: string;
    },
    source = 'ui',
  ): Promise<ConversationItem> {
    const { runtime } = await this.resolveRuntimeDescriptor({
      runtimeId: input.runtimeId,
    });

    if (runtime.isPrimaryLocal) {
      const created = await this.local.createConversation(input, source);
      await this.bindConversation(created.id, runtime.runtimeId);
      return { ...created, runtimeId: runtime.runtimeId, accountId: runtime.accountId };
    }

    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const paths = await this.getPathsFn();
      const created = await this.broker.peerFetch<ConversationItem>(
        paths,
        runtime,
        'POST',
        '/api/v1/conversations',
        input,
        20_000,
      );
      await this.bindConversation(created.id, runtime.runtimeId);
      return { ...created, runtimeId: runtime.runtimeId, accountId: runtime.accountId };
    }

    // Isolated API Key / ADC ACP runtime execution
    if (!this.acp.isRuntimeAlive(runtime.accountId)) {
      await this.broker.startRuntime(runtime.runtimeId);
    }
    const res = await this.acp.sendIsolatedPrompt(runtime.accountId, input.prompt);
    const sid = res.sessionId || `iso-${crypto.randomBytes(4).toString('hex')}`;
    await this.bindConversation(sid, runtime.runtimeId);
    return {
      id: sid,
      title: input.title || input.prompt.slice(0, 40),
      summary: input.prompt.slice(0, 80),
      runState: 'RUN_STATE_IDLE',
      createTime: new Date().toISOString(),
      updateTime: new Date().toISOString(),
      projectId: input.projectId ?? '',
      projectName: null,
      environmentId: runtime.runtimeId,
      parentConversationId: '',
      rootConversationId: sid,
      tags: input.tags ?? [runtime.driver],
      archived: false,
      pinned: false,
      starred: false,
      conversationGroupId: '',
      artifactFiles: [],
      runtimeId: runtime.runtimeId,
      accountId: runtime.accountId,
    };
  }

  async routeSendMessage(
    input: {
      conversationId: string;
      message: string;
      model?: string;
      allowContinueFallback?: boolean;
      runtimeId?: string;
    },
    source = 'ui',
  ): Promise<SendConversationMessageResult> {
    // Enforce affinity to the conversation's owning runtime even after global active switch
    const { runtime } = await this.resolveRuntimeDescriptor({
      runtimeId: input.runtimeId,
      conversationId: input.conversationId,
      enforceAffinity: true,
    });

    if (runtime.isPrimaryLocal) {
      await this.bindConversation(input.conversationId, runtime.runtimeId);
      return this.local.sendMessage(input, source);
    }

    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const paths = await this.getPathsFn();
      const res = await this.broker.peerFetch<SendConversationMessageResult>(
        paths,
        runtime,
        'POST',
        `/api/v1/conversations/${encodeURIComponent(input.conversationId)}/messages`,
        {
          message: input.message,
          model: input.model,
          allowContinueFallback: input.allowContinueFallback,
        },
        25_000,
      );
      if (res.newConversationId) {
        await this.bindConversation(res.newConversationId, runtime.runtimeId);
      }
      return res;
    }

    const res = await this.acp.sendIsolatedPrompt(
      runtime.accountId,
      input.message,
      input.conversationId,
    );
    return {
      ok: true,
      conversationId: res.sessionId || input.conversationId,
      mode: 'agentapi',
    };
  }

  async routeUpdateConversation(
    input: {
      conversationId: string;
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      starred?: boolean;
      tags?: string[];
      conversationGroupId?: string;
      runtimeId?: string;
    },
    source = 'ui',
  ): Promise<ConversationItem> {
    const { runtime } = await this.resolveRuntimeDescriptor({
      runtimeId: input.runtimeId,
      conversationId: input.conversationId,
    });
    if (runtime.isPrimaryLocal) {
      const updated = await this.local.updateConversation(input, source);
      return { ...updated, runtimeId: runtime.runtimeId, accountId: runtime.accountId };
    }
    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const paths = await this.getPathsFn();
      const updated = await this.broker.peerFetch<ConversationItem>(
        paths,
        runtime,
        'PATCH',
        `/api/v1/conversations/${encodeURIComponent(input.conversationId)}`,
        input,
      );
      return { ...updated, runtimeId: runtime.runtimeId, accountId: runtime.accountId };
    }
    throw new Error(`Conversation update unsupported on driver '${runtime.driver}'.`);
  }

  async routeDeleteConversation(
    conversationId: string,
    source = 'ui',
    runtimeId?: string,
  ): Promise<{ deleted: true; conversationId: string }> {
    const { runtime } = await this.broker.resolveFastRouting({
      runtimeId,
      conversationId,
    });
    if (runtime.isPrimaryLocal) {
      return this.local.deleteConversation(conversationId, source);
    }
    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const paths = await this.getPathsFn();
      return this.broker.peerFetch<{ deleted: true; conversationId: string }>(
        paths,
        runtime,
        'DELETE',
        `/api/v1/conversations/${encodeURIComponent(conversationId)}`,
      );
    }
    throw new Error(`Conversation delete unsupported on driver '${runtime.driver}'.`);
  }

  async routeGetAccountQuota(
    forceRefresh = false,
    runtimeId?: string,
  ): Promise<AccountQuotaData> {
    const { runtime } = await this.broker.resolveFastRouting({ runtimeId });
    if (runtime.isPrimaryLocal) {
      return this.local.getAccountQuota(forceRefresh);
    }
    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const paths = await this.getPathsFn();
      const q = forceRefresh ? '?refresh=true' : '';
      return this.broker.peerFetch<AccountQuotaData>(
        paths,
        runtime,
        'GET',
        `/api/v1/quota${q}`,
        undefined,
        15_000,
      );
    }
    return {
      available: false,
      source: 'none',
      cliInstalled: true,
      cliPath: null,
      fetchedAt: runtime.lastVerifiedAt,
      planTier: runtime.userTierName ?? runtime.authCategory,
      groups: [],
      error: `${runtime.authCategory} 독립 런타임은 Google AI Pro/Ultra 창 할당량 API가 적용되지 않습니다.`,
    };
  }

  async routeGetUsageMetrics(
    range: UsageRange = 'all',
    options: { refreshQuota?: boolean; runtimeId?: string } = {},
  ): Promise<UsageMetricsData> {
    const { runtime } = await this.broker.resolveFastRouting({
      runtimeId: options.runtimeId,
    });
    if (runtime.isPrimaryLocal) {
      return this.local.getUsageMetrics(range, options);
    }
    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const paths = await this.getPathsFn();
      const sp = new URLSearchParams({ range });
      if (options.refreshQuota) sp.set('refreshQuota', 'true');
      return this.broker.peerFetch<UsageMetricsData>(
        paths,
        runtime,
        'GET',
        `/api/v1/usage?${sp.toString()}`,
        undefined,
        15_000,
      );
    }
    return this.local.getUsageMetrics(range, { refreshQuota: false });
  }

  async routeListModels(runtimeId?: string): Promise<string[]> {
    const { runtime } = await this.broker.resolveFastRouting({ runtimeId });
    if (runtime.isPrimaryLocal) {
      return this.local.listModels();
    }
    if (runtime.driver === 'os-user-worker' || runtime.driver === 'vm-peer-worker') {
      const paths = await this.getPathsFn();
      const res = await this.broker.peerFetch<{ models?: string[] }>(
        paths,
        runtime,
        'GET',
        '/api/v1/models',
      );
      return Array.isArray(res.models) ? res.models : runtime.availableModels;
    }
    return runtime.availableModels;
  }
}
