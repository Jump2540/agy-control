import fs from 'node:fs/promises';
import { watch as fsWatch, type FSWatcher } from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { AntigravityApiClient } from '../server/antigravity-api.js';
import { tryProxyGateway } from './gateway-proxy.js';
import {
  AntigravityPaths,
  pathExists,
  resolvePaths,
  uriToLocalPath,
} from '../server/paths.js';
import {
  getProjectsAndSettings,
  listProjects,
  readGlobalConfigReadOnly,
} from '../server/services/projects.js';
import { getSystemOverview } from '../server/services/overview.js';
import { getUsageMetrics } from '../server/services/usage.js';
import {
  getAccountQuota,
  listAgyModels,
  saveStatusLineQuota,
} from '../server/services/quota.js';
import {
  formatCompactTokens,
  formatQuotaCompactSummary,
} from '../shared/quota-utils.js';
import {
  createConversation,
  deleteConversation,
  dispatchBatchConversations,
  getConversation,
  getConversationTranscript,
  listConversations,
  listLocalBrainSessions,
  sendMessageToConversation,
  updateConversation,
} from '../server/services/conversations.js';
import {
  claimNextQueuedMessage,
  enqueueConversationMessage,
  finishClaimedQueueMessage,
  getConversationMessageQueue,
  getMessageQueueCounts,
  listActiveQueueConversationIds,
  manageConversationMessageQueue,
} from '../server/services/message-queue.js';
import {
  deleteHook,
  deleteMcpServer,
  deleteSkill,
  getCustomizationsInventory,
  refreshMcpServer,
  saveHook,
  saveMcpServer,
  saveRule,
  saveSkill,
  scaffoldPlugin,
  toggleHook,
  toggleMcpServer,
} from '../server/services/customizations.js';
import {
  deleteAutomation,
  getOrchestrationData,
  readSidecarLog,
  saveAutomation,
  saveCustomAgent,
} from '../server/services/automations.js';
import { deleteTemplate, saveTemplate } from '../server/services/templates.js';
import {
  ALL_EVENT_TYPES,
  DEFAULT_EXTERNAL_PORT,
  deleteStoredWebhook,
  formatExternalUrl,
  getOrCreateGatewayConfig,
  listStoredWebhooks,
  maskToken,
  rotateGatewayToken,
  saveStoredWebhook,
  toggleStoredWebhook,
  toWebhookSummary,
  updateGatewayNetworkConfig,
} from '../integrations/store.js';
import {
  getExternalTunnelStatus,
  startExternalTunnel,
  stopExternalTunnel,
  type ExternalTunnelProvider,
  type ExternalTunnelState,
} from '../integrations/tunnel.js';
import {
  deliverWebhook,
  dispatchEventToWebhooks,
} from '../integrations/webhook-dispatcher.js';
import {
  AVAILABLE_COMMANDS,
  executeCommand,
} from '../integrations/command-router.js';
import {
  AccountManager,
  type SwitchTimingOptions,
} from '../server/services/account-manager.js';
import { AcpClientService } from '../server/services/acp-client.js';
import {
  LOCAL_PRIMARY_RUNTIME_ID,
  RuntimeBroker,
} from '../server/services/runtime-broker.js';
import { runAgyHeadlessPrompt } from '../server/services/quota.js';
import {
  collectSelfWorkerTelemetry,
  SelfOAuthLoginManager,
  verifySelfWorkerModel,
  WorkerLifecycleManager,
} from '../server/services/worker-lifecycle.js';
import {
  appendQuotaFailoverHistory,
  buildQuotaFailoverSnapshot,
  evaluateFailoverCandidates,
  isQuotaExhaustionErrorMessage,
  readQuotaFailoverStore,
  updateQuotaFailoverPolicyStore,
  writeQuotaFailoverStore,
} from '../server/services/quota-failover.js';
import { RuntimeRouter } from './runtime-router.js';
import type {
  AccountPreferredSwitchMode,
  AccountProfile,
  AccountQuotaData,
  AccountQuotaFreshness,
  AccountQuotaSummaryItem,
  AccountsSystemSnapshot,
  AgyEvent,
  AgyEventType,
  AllAccountsQuotaSummary,
  AuthMethodId,
  AuthSwitchSession,
  AutoSwitchExecutionReport,
  BrowserEngineType,
  BrowserOAuthCapabilityReport,
  BrowserProfileRecord,
  CommandExecutionResult,
  ConversationItem,
  ConversationListResult,
  ConversationMessageQueueState,
  ConversationTranscriptResult,
  CustomizationsInventory,
  GatewayBootstrapData,
  HostProvisioningDiagnostics,
  InstalledBrowserBinary,
  IntegrationsData,
  IsolatedRuntimeStatus,
  ManagedWorkerRecord,
  MessageQueueManageAction,
  ModelQuotaSnapshot,
  QuotaBucket,
  QuotaFailoverExecuteResult,
  QuotaFailoverPolicy,
  QuotaFailoverSnapshot,
  QuotaFailoverTrigger,
  RuntimeBrokerSnapshot,
  RuntimeDescriptor,
  RuntimeIsolationDriver,
  RuntimeWorkerIdentity,
  SendConversationMessageResult,
  SystemOverview,
  UploadedConversationImage,
  UsageMetricsData,
  UsageRange,
  WebhookPlatform,
  WebhookSummary,
  WorkerAuthLoginSession,
  WorkerEnvironmentType,
  WorkerLifecycleSnapshot,
  WorkerTelemetrySnapshot,
  WorkerVerifyModelResult,
} from '../shared/types.js';

function isResetElapsed(resetTime: string | null, nowMs: number): boolean {
  if (!resetTime) return false;
  const ts = Date.parse(resetTime);
  return Number.isFinite(ts) && ts <= nowMs;
}

function buildQuotaSummaryItem(params: {
  acc: AccountProfile | null;
  rt: RuntimeDescriptor | null;
  bp: BrowserProfileRecord | null;
  fallbackSourceKind: AccountQuotaSummaryItem['sourceKind'];
  activeAccountId: string | null;
  isLocalRuntimeActive: boolean;
  activeSessionEmailLower: string | null;
  activeSessionValid: boolean | null;
  localQuota: AccountQuotaData;
  nowMs: number;
  fallbackIndex: number;
}): AccountQuotaSummaryItem {
  const { acc, rt, bp, localQuota, nowMs } = params;
  const email =
    acc?.email?.trim() ||
    rt?.verifiedEmail?.trim() ||
    rt?.expectedEmail?.trim() ||
    bp?.detectedEmail?.trim() ||
    null;
  const emailLower = email?.toLowerCase() ?? null;

  const matchesLocalSession = Boolean(
    rt?.isPrimaryLocal ||
      (acc?.id && params.activeAccountId === acc.id) ||
      (params.activeSessionEmailLower &&
        emailLower === params.activeSessionEmailLower),
  );
  const isActive = rt
    ? Boolean(rt.isActive)
    : Boolean(params.isLocalRuntimeActive && matchesLocalSession);
  const isLiveIsolated = Boolean(
    rt && !rt.isPrimaryLocal && rt.status === 'online',
  );
  const isLiveLocal = Boolean(
    matchesLocalSession && (localQuota.available || params.activeSessionValid),
  );
  const isLiveQueryable = isLiveLocal || isLiveIsolated;

  let chosenQuota: AccountQuotaData | null = null;
  if (isLiveIsolated && rt?.quotaSnapshot?.available) {
    chosenQuota = rt.quotaSnapshot;
  } else if (matchesLocalSession && localQuota.available) {
    chosenQuota = localQuota;
  } else if (acc?.quotaSnapshot?.available) {
    chosenQuota = acc.quotaSnapshot;
  } else if (rt?.quotaSnapshot?.available) {
    chosenQuota = rt.quotaSnapshot;
  } else {
    chosenQuota = acc?.quotaSnapshot ?? rt?.quotaSnapshot ?? null;
  }

  const buckets: QuotaBucket[] = chosenQuota?.available
    ? chosenQuota.groups.flatMap((g) => g.buckets)
    : [];
  const modelQuotas: ModelQuotaSnapshot[] = acc?.modelQuotas ?? [];

  const fiveHourBucket = buckets.find(
    (b) => b.window.toLowerCase() === '5h' || b.id.toLowerCase().includes('5h'),
  );
  const weeklyBucket = buckets.find(
    (b) =>
      b.window.toLowerCase() === 'weekly' ||
      b.id.toLowerCase().includes('weekly'),
  );
  const fiveHourTarget =
    fiveHourBucket ?? (!weeklyBucket ? buckets[0] : undefined);

  const fiveHourRemainingPercent = fiveHourTarget
    ? fiveHourTarget.remainingPercent
    : null;
  const fiveHourResetTime = fiveHourTarget?.resetTime ?? null;
  const fiveHourResetElapsed = isResetElapsed(fiveHourResetTime, nowMs);

  const weeklyRemainingPercent = weeklyBucket
    ? weeklyBucket.remainingPercent
    : null;
  const weeklyResetTime = weeklyBucket?.resetTime ?? null;
  const weeklyResetElapsed = isResetElapsed(weeklyResetTime, nowMs);

  const hasNumericQuota =
    buckets.length > 0 || modelQuotas.some((m) => m.remainingPercent !== null);

  let freshness: AccountQuotaFreshness = 'unfetched';
  if (hasNumericQuota) {
    if (fiveHourResetElapsed || weeklyResetElapsed) {
      freshness = 'reset_elapsed';
    } else if (isLiveQueryable && !chosenQuota?.stale) {
      freshness = 'live';
    } else {
      freshness = 'cached';
    }
  }

  const sourceKind: AccountQuotaSummaryItem['sourceKind'] = isActive
    ? 'active-local'
    : rt && !rt.isPrimaryLocal
      ? 'isolated-runtime'
      : params.fallbackSourceKind;

  return {
    key:
      (emailLower ? `email:${emailLower}` : null) ??
      (acc?.id ? `acc:${acc.id}` : null) ??
      (rt?.runtimeId ? `rt:${rt.runtimeId}` : null) ??
      `bp:${bp?.id ?? params.fallbackIndex}`,
    accountId: acc?.id ?? null,
    runtimeId: rt?.runtimeId ?? null,
    browserProfileId: acc?.linkedBrowserProfileId ?? bp?.id ?? null,
    alias:
      acc?.alias ||
      rt?.alias ||
      bp?.displayName ||
      email ||
      'Google 계정',
    email,
    planTier:
      chosenQuota?.planTier ??
      acc?.userTierName ??
      acc?.planName ??
      rt?.userTierName ??
      rt?.planName ??
      null,
    sourceKind,
    isActive,
    isLiveQueryable,
    supportsAutoSwitch: Boolean(rt?.supportsAutoSwitch),
    freshness,
    fetchedAt:
      chosenQuota?.fetchedAt ??
      acc?.lastVerifiedAt ??
      rt?.lastVerifiedAt ??
      null,
    fiveHourRemainingPercent,
    fiveHourResetTime,
    fiveHourResetElapsed,
    weeklyRemainingPercent,
    weeklyResetTime,
    weeklyResetElapsed,
    availablePromptCredits: acc?.availablePromptCredits ?? null,
    availableFlowCredits: acc?.availableFlowCredits ?? null,
    buckets,
    modelQuotas,
    availableModels: acc?.availableModels?.length
      ? acc.availableModels
      : (rt?.availableModels ?? []),
    error:
      (!chosenQuota?.available ? chosenQuota?.error : undefined) ??
      rt?.errorMessage ??
      null,
  };
}

export class AgyControlEngine {
  readonly api: AntigravityApiClient;
  readonly acp: AcpClientService;
  readonly accountManager: AccountManager;
  readonly runtimeBroker: RuntimeBroker;
  readonly runtimeRouter: RuntimeRouter;
  readonly workerLifecycle: WorkerLifecycleManager;
  readonly selfOAuthLogin = new SelfOAuthLoginManager();
  private readonly baseExtraDirs: string[];
  private readonly bus = new EventEmitter();
  private recentEvents: AgyEvent[] = [];
  private gatewayProxyDisabled = false;
  private hostMonitorTimer: NodeJS.Timeout | null = null;
  private queueDrainTimer: NodeJS.Timeout | null = null;
  private brainWatcher: FSWatcher | null = null;
  private readonly brainWatchDebounce = new Map<string, NodeJS.Timeout>();
  private lastObservedSessionKey: string | null = null;
  private lastObservedLanKey: string | null = null;
  private lastObservedConvSig: string | null = null;
  private readonly lastObservedRunStates = new Map<string, string>();
  private readonly lastCompletedStepByCid = new Map<string, number>();
  private hostSweepInFlight = false;
  private queueSweepInFlight = false;
  private readonly queueDispatchInFlight = new Set<string>();
  private readonly lastQueueDispatchAt = new Map<string, number>();
  private quotaFailoverInFlight = false;
  private disposed = false;
  private activeQuotaSweepPromise: Promise<void> | null = null;
  private lastQuotaMonitorAt = 0;
  private lastQuotaMonitorForceAt = 0;

  constructor(options?: {
    api?: AntigravityApiClient;
    extraWorkspaceDirs?: string[];
    disableGatewayProxy?: boolean;
    accountTimings?: SwitchTimingOptions;
  }) {
    this.api = options?.api ?? new AntigravityApiClient();
    this.acp = new AcpClientService();
    this.baseExtraDirs = options?.extraWorkspaceDirs ?? [];
    this.gatewayProxyDisabled = Boolean(options?.disableGatewayProxy);
    this.bus.setMaxListeners(100);
    this.accountManager = new AccountManager({
      api: this.api,
      acp: this.acp,
      getPaths: () => this.getPaths(),
      emitEvent: async (type, summary, payload) => {
        await this.emitEvent(type, 'account-manager', summary, payload);
      },
      timings: options?.accountTimings,
    });
    this.runtimeBroker = new RuntimeBroker({
      api: this.api,
      acp: this.acp,
      accountManager: this.accountManager,
      getPaths: () => this.getPaths(),
      emitEvent: async (type, summary, payload) => {
        await this.emitEvent(type, 'runtime-broker', summary, payload);
      },
    });
    this.workerLifecycle = new WorkerLifecycleManager({
      broker: this.runtimeBroker,
      getPaths: () => this.getPaths(),
      emitEvent: async (type, summary, payload) => {
        await this.emitEvent(type, 'worker-lifecycle', summary, payload);
      },
    });
    this.runtimeRouter = new RuntimeRouter({
      broker: this.runtimeBroker,
      acp: this.acp,
      getPaths: () => this.getPaths(),
      emitEvent: async (type, summary, payload) => {
        await this.emitEvent(type, 'runtime-router', summary, payload);
      },
      ensureWorkerRunning: (runtimeId) =>
        this.workerLifecycle.ensureWorkerRunningByRuntimeId(runtimeId),
      local: {
        getOverview: (workspaceDir) => this.localGetOverview(workspaceDir),
        listConversations: (opts) => this.localListConversations(opts),
        getConversation: (conversationId) =>
          this.localGetConversation(conversationId),
        getTranscript: (conversationId, limit) =>
          this.localGetConversationTranscript(conversationId, limit),
        sendMessage: (input, source) =>
          this.localSendConversationMessage(input, source),
        createConversation: (input, source) =>
          this.localCreateConversation(input, source),
        updateConversation: (input, source) =>
          this.localUpdateConversation(input, source),
        deleteConversation: (conversationId, source) =>
          this.localDeleteConversation(conversationId, source),
        getAccountQuota: (forceRefresh) =>
          this.localGetAccountQuota(forceRefresh),
        getUsageMetrics: (range, opts) =>
          this.localGetUsageMetrics(range, opts),
        listModels: async () => listAgyModels(await this.getPaths()),
      },
    });
    this.accountManager.setWorkerSwitchHandler(async (acc) => {
      const snap = await this.runtimeBroker.getSnapshot(false);
      const rt = snap.runtimes.find(
        (r) =>
          (acc.linkedWorkerId && r.workerId === acc.linkedWorkerId) ||
          r.accountId === acc.id ||
          (acc.email && r.verifiedEmail?.toLowerCase() === acc.email.toLowerCase()),
      );
      if (!rt) {
        return {
          id: `wrk-miss-${Date.now().toString(36)}`,
          startedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
          durationMs: 0,
          ok: false,
          previousRuntimeId: snap.activeRuntimeId,
          targetRuntimeId: acc.linkedWorkerId || acc.id,
          previousEmail: null,
          targetEmail: acc.email,
          reauthRequired: false,
          preservedRunningConversations: 0,
          errorCode: 'WORKER_NOT_LINKED',
          errorMessage: `계정 '${acc.alias}'에 연결된 독립 Worker 런타임이 등록되어 있지 않습니다.`,
          steps: [],
        };
      }
      return this.runtimeRouter.switchActiveRuntime(rt.runtimeId);
    });
  }

  setGatewayProxyDisabled(disabled: boolean): void {
    this.gatewayProxyDisabled = disabled;
  }

  private canProxyGateway(): boolean {
    return !this.gatewayProxyDisabled && process.env.AGY_IS_GATEWAY !== '1';
  }

  onEvent(listener: (event: AgyEvent) => void): () => void {
    this.bus.on('event', listener);
    return () => {
      this.bus.off('event', listener);
    };
  }

  getEventsSince(lastEventId?: string | null): AgyEvent[] {
    const targetId = lastEventId?.trim();
    if (!targetId) return [];
    const idx = this.recentEvents.findIndex((ev) => ev.id === targetId);
    if (idx === -1) return [];
    const now = Date.now();
    return this.recentEvents.slice(idx + 1).filter((ev) => {
      if (ev.type !== 'gateway.token_rotated') return true;
      const exp = ev.payload?.previousTokenExpiresAt;
      if (typeof exp !== 'string') return false;
      const expMs = Date.parse(exp);
      return Number.isFinite(expMs) && now < expMs;
    });
  }

  async getPaths(extraWorkspaceDirs: string[] = []): Promise<AntigravityPaths> {
    const combined = [...this.baseExtraDirs, ...extraWorkspaceDirs];
    const base = resolvePaths(combined);
    const projects = await listProjects(base);
    const projectDirs = projects.flatMap((p) =>
      p.folders.filter((f) => f.exists && f.localPath).map((f) => f.localPath),
    );
    return resolvePaths([...combined, ...projectDirs]);
  }

  async emitEvent(
    type: AgyEventType,
    source: string,
    summary: string,
    payload: Record<string, unknown> = {},
    paths?: AntigravityPaths,
  ): Promise<AgyEvent> {
    const event: AgyEvent = {
      id: crypto.randomUUID(),
      type,
      timestamp: new Date().toISOString(),
      source,
      summary,
      payload,
    };
    this.recentEvents.push(event);
    if (this.recentEvents.length > 40) {
      this.recentEvents.splice(0, this.recentEvents.length - 40);
    }
    this.bus.emit('event', event);
    if (type !== 'gateway.token_rotated') {
      const resolvedPaths = paths ?? (await this.getPaths());
      // Never forward rotated gateway tokens to third-party webhooks
      void dispatchEventToWebhooks(resolvedPaths, event).catch(() => undefined);
    }
    return event;
  }

  // --- Read Queries ---

  async getOverview(workspaceDir?: string, runtimeId?: string) {
    const paths = await this.getPaths(workspaceDir ? [workspaceDir] : []);
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const sp = new URLSearchParams();
      if (workspaceDir) sp.set('workspaceDir', workspaceDir);
      if (runtimeId) sp.set('runtimeId', runtimeId);
      const qs = sp.toString();
      const proxied = await tryProxyGateway<SystemOverview>(
        paths,
        'GET',
        `/api/v1/overview${qs ? `?${qs}` : ''}`,
      ).catch(() => null);
      if (proxied && (proxied.environment.lsConnected || runtimeId)) {
        if (runtimeId) return proxied;
        const local = await this.localGetOverview(workspaceDir);
        return {
          ...local,
          environment: {
            ...local.environment,
            lsConnected: true,
            lsAddressConfigured: proxied.environment.lsAddressConfigured,
            lsCsrfConfigured: proxied.environment.lsCsrfConfigured,
            lsHealth: proxied.environment.lsHealth,
            lsVersion: proxied.environment.lsVersion ?? local.environment.lsVersion,
          },
          counts: {
            ...local.counts,
            conversationsActive: proxied.counts.conversationsActive,
            conversationsRunning: proxied.counts.conversationsRunning,
            conversationsArchived: proxied.counts.conversationsArchived,
          },
        };
      }
    }
    return this.runtimeRouter.routeGetOverview(runtimeId, workspaceDir);
  }

  private async localGetOverview(
    workspaceDir?: string,
    options?: { fast?: boolean },
  ) {
    const paths = await this.getPaths(workspaceDir ? [workspaceDir] : []);
    return getSystemOverview(this.api, paths, options);
  }

  /**
   * Batched non-blocking bootstrap snapshot for fast Web/Android initial render
   * without saturating HTTP/1.1 connection pools or spawning live CLI probes.
   */
  async getBootstrapSnapshot(
    options: { fast?: boolean } = {},
  ): Promise<GatewayBootstrapData> {
    if (options.fast) {
      const paths = await this.getPaths();
      const [
        overview,
        projects,
        localQuota,
        accounts,
        localSessions,
        queueCounts,
        failoverStore,
      ] = await Promise.all([
        this.localGetOverview(undefined, { fast: true }),
        this.getProjectsAndSettings(),
        this.localGetAccountQuota(false, true).catch(
          (err): AccountQuotaData => ({
            available: false,
            source: 'none',
            cliInstalled: false,
            cliPath: null,
            fetchedAt: null,
            groups: [],
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
        this.getAccountsSnapshot(false),
        listLocalBrainSessions(paths).catch(() => []),
        getMessageQueueCounts(paths).catch(() => new Map<string, number>()),
        readQuotaFailoverStore(paths),
      ]);
      const runtimesSnap = await this.runtimeBroker.getFastCachedSnapshot(accounts);
      const activeRt = runtimesSnap.runtimes.find(
        (r) => r.runtimeId === runtimesSnap.activeRuntimeId,
      );
      const quota =
        activeRt && !activeRt.isPrimaryLocal && activeRt.quotaSnapshot?.available
          ? activeRt.quotaSnapshot
          : localQuota;

      const allAccountsQuota = await this.computeAllAccountsQuota({
        refresh: false,
        localQuota,
        accountsSnap: accounts,
        runtimesSnap,
      });

      const failoverPlan = evaluateFailoverCandidates({
        allQuota: allAccountsQuota,
        accountsSnap: accounts,
        runtimesSnap,
        policy: failoverStore.policy,
      });
      const quotaFailover = buildQuotaFailoverSnapshot(failoverStore, failoverPlan);

      return {
        timestamp: new Date().toISOString(),
        overview,
        projects,
        quota,
        allAccountsQuota,
        conversations: {
          lsConnected: overview.environment.lsConnected,
          conversations: [],
          localSessions:
            queueCounts.size > 0
              ? localSessions.map((s) => {
                  const qc = queueCounts.get(s.id);
                  return qc ? { ...s, queuedCount: qc } : s;
                })
              : localSessions,
        },
        accounts,
        quotaFailover,
      };
    }

    const paths = await this.getPaths();
    const [
      overview,
      projects,
      quota,
      allAccountsQuota,
      conversations,
      accounts,
      failoverStore,
    ] = await Promise.all([
      this.getOverview(),
      this.getProjectsAndSettings(),
      this.getAccountQuota(false),
      this.getAllAccountsQuota({ refresh: false }),
      this.listConversations({ pageSize: 100, includeArchived: false }),
      this.getAccountsSnapshot(false),
      readQuotaFailoverStore(paths),
    ]);
    const runtimesSnap = await this.runtimeBroker.getFastCachedSnapshot(accounts);

    const failoverPlan = evaluateFailoverCandidates({
      allQuota: allAccountsQuota,
      accountsSnap: accounts,
      runtimesSnap,
      policy: failoverStore.policy,
    });
    const quotaFailover = buildQuotaFailoverSnapshot(failoverStore, failoverPlan);

    return {
      timestamp: new Date().toISOString(),
      overview,
      projects,
      quota,
      allAccountsQuota,
      conversations,
      accounts,
      quotaFailover,
    };
  }

  async listConversations(
    options: {
      pageSize?: number;
      pageToken?: string;
      projectId?: string;
      tags?: string[];
      includeArchived?: boolean;
      runtimeId?: string;
    } = {},
  ) {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const sp = new URLSearchParams();
      if (options.pageSize) sp.set('pageSize', String(options.pageSize));
      if (options.includeArchived) sp.set('includeArchived', 'true');
      if (options.projectId) sp.set('projectId', options.projectId);
      if (options.runtimeId) sp.set('runtimeId', options.runtimeId);
      const qs = sp.toString();
      const proxied = await tryProxyGateway<ConversationListResult>(
        paths,
        'GET',
        `/api/v1/conversations${qs ? `?${qs}` : ''}`,
      ).catch(() => null);
      if (proxied && (proxied.lsConnected || options.runtimeId)) {
        return { ...proxied, viaGateway: true };
      }
    }
    return this.runtimeRouter.routeListConversations(options);
  }

  private async localListConversations(
    options: {
      pageSize?: number;
      pageToken?: string;
      projectId?: string;
      tags?: string[];
      includeArchived?: boolean;
    } = {},
  ) {
    const paths = await this.getPaths();
    const queueCounts = await getMessageQueueCounts(paths);
    if (this.api.isConfigured()) {
      const live = await listConversations(this.api, paths, options);
      if (queueCounts.size > 0) {
        live.conversations = live.conversations.map((c) => {
          const qc = queueCounts.get(c.id);
          return qc ? { ...c, queuedCount: qc } : c;
        });
      }
      return live;
    }
    const [fallback, localSessions] = await Promise.all([
      listConversations(this.api, paths, options),
      listLocalBrainSessions(paths),
    ]);
    return {
      ...fallback,
      localSessions:
        queueCounts.size > 0
          ? localSessions.map((s) => {
              const qc = queueCounts.get(s.id);
              return qc ? { ...s, queuedCount: qc } : s;
            })
          : localSessions,
    };
  }

  async saveConversationImageAttachment(
    input: {
      conversationId: string;
      fileName?: string;
      mimeType: string;
      dataBase64: string;
    },
    source = 'mcp',
  ): Promise<UploadedConversationImage> {
    const cleanCid = path.basename((input.conversationId || '').trim());
    if (!cleanCid || !/^[a-zA-Z0-9._-]+$/.test(cleanCid)) {
      throw new Error('Invalid conversation ID.');
    }

    const mimeMap: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/bmp': 'bmp',
      'image/avif': 'avif',
    };
    const normMime = (input.mimeType || '').split(';')[0].trim().toLowerCase();
    const ext = mimeMap[normMime];
    if (!ext) {
      throw new Error(`Unsupported image MIME type: ${input.mimeType}`);
    }

    const stripped = (input.dataBase64 || '')
      .replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '')
      .replace(/\s+/g, '');
    if (!stripped) {
      throw new Error('Empty image payload.');
    }
    const buf = Buffer.from(stripped, 'base64');
    const maxBytes = 10 * 1024 * 1024;
    if (buf.length === 0 || buf.length > maxBytes) {
      throw new Error(
        `Image attachment size must be between 1 B and 10 MB (got ${buf.length} B).`,
      );
    }

    const paths = await this.getPaths();
    const uploadDir = path.join(
      paths.appDataDir,
      'brain',
      cleanCid,
      '.user_uploaded',
    );
    await fs.mkdir(uploadDir, { recursive: true });
    const rawBase = path
      .basename(input.fileName || `mobile_${Date.now()}.${ext}`)
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/\.[^.]+$/, '');
    const safeName = `${rawBase || 'mobile'}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
    const destPath = path.join(uploadDir, safeName);
    await fs.writeFile(destPath, buf);

    await this.emitEvent(
      'conversation.updated',
      source,
      `이미지 첨부 업로드: ${safeName}`,
      { conversationId: cleanCid, filePath: destPath },
      paths,
    ).catch(() => undefined);

    return {
      conversationId: cleanCid,
      filePath: destPath,
      fileName: safeName,
      mimeType: normMime,
      sizeBytes: buf.length,
    };
  }

  async getConversation(conversationId: string, runtimeId?: string) {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const q = runtimeId ? `?runtimeId=${encodeURIComponent(runtimeId)}` : '';
      const proxied = await tryProxyGateway<ConversationItem>(
        paths,
        'GET',
        `/api/v1/conversations/${encodeURIComponent(conversationId)}${q}`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.runtimeRouter.routeGetConversation(conversationId, runtimeId);
  }

  private async localGetConversation(conversationId: string) {
    const paths = await this.getPaths();
    return getConversation(this.api, paths, conversationId);
  }

  async getConversationTranscript(
    conversationId: string,
    limit = 120,
    runtimeId?: string,
  ) {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const q = runtimeId
        ? `&runtimeId=${encodeURIComponent(runtimeId)}`
        : '';
      const proxied = await tryProxyGateway<ConversationTranscriptResult>(
        paths,
        'GET',
        `/api/v1/conversations/${encodeURIComponent(conversationId)}/transcript?limit=${limit}${q}`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.runtimeRouter.routeGetTranscript(
      conversationId,
      limit,
      runtimeId,
    );
  }

  private async localGetConversationTranscript(
    conversationId: string,
    limit = 120,
  ) {
    const paths = await this.getPaths();
    const [tx, queue] = await Promise.all([
      getConversationTranscript(this.api, paths, conversationId, { limit }),
      getConversationMessageQueue(paths, conversationId),
    ]);
    tx.messageQueue = queue;
    if (
      !queue.paused &&
      queue.items.some((it) => it.status === 'queued') &&
      tx.runState !== 'RUN_STATE_RUNNING'
    ) {
      this.ensureQueueDrainTimer();
      void this.drainConversationQueue(conversationId).catch(() => undefined);
    }
    return tx;
  }

  async getMessageQueue(
    conversationId: string,
  ): Promise<ConversationMessageQueueState> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<ConversationMessageQueueState>(
        paths,
        'GET',
        `/api/v1/conversations/${encodeURIComponent(conversationId)}/queue`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return getConversationMessageQueue(paths, conversationId);
  }

  async enqueueConversationMessage(
    input: {
      conversationId: string;
      message: string;
      displayText?: string;
      model?: string;
      mode?: 'agent' | 'plan' | 'ask';
    },
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{
        item: unknown;
        queue: ConversationMessageQueueState;
      }>(
        paths,
        'POST',
        `/api/v1/conversations/${encodeURIComponent(input.conversationId)}/queue`,
        {
          message: input.message,
          displayText: input.displayText,
          model: input.model,
          mode: input.mode,
        },
        12_000,
      );
      if (proxied) return proxied;
    }

    const res = await enqueueConversationMessage(paths, input);
    await this.emitEvent(
      'conversation.queue_updated',
      source,
      `대기열 추가 (${res.queue.items.length}개): ${res.queue.conversationId}`,
      {
        conversationId: res.queue.conversationId,
        queue: res.queue,
      },
      paths,
    );
    this.ensureQueueDrainTimer();
    void this.drainConversationQueue(res.queue.conversationId).catch(
      () => undefined,
    );
    return res;
  }

  async manageMessageQueue(
    input: {
      conversationId: string;
      action: MessageQueueManageAction;
      itemId?: string;
      direction?: 'up' | 'down' | 'top' | 'bottom';
      message?: string;
      displayText?: string;
    },
    source = 'mcp',
  ): Promise<{
    queue: ConversationMessageQueueState;
    dispatched?: SendConversationMessageResult;
  }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{
        queue: ConversationMessageQueueState;
        dispatched?: SendConversationMessageResult;
      }>(
        paths,
        'PATCH',
        `/api/v1/conversations/${encodeURIComponent(input.conversationId)}/queue`,
        {
          action: input.action,
          itemId: input.itemId,
          direction: input.direction,
          message: input.message,
          displayText: input.displayText,
        },
        20_000,
      );
      if (proxied) return proxied;
    }

    if (input.action === 'send_now') {
      return this.drainConversationQueue(input.conversationId, {
        force: true,
        specificItemId: input.itemId,
        source,
      });
    }

    const queue = await manageConversationMessageQueue(paths, {
      ...input,
      action: input.action,
    });
    await this.emitEvent(
      'conversation.queue_updated',
      source,
      `대기열 업데이트 (${input.action}): ${queue.conversationId}`,
      {
        conversationId: queue.conversationId,
        action: input.action,
        queue,
      },
      paths,
    );
    if (
      (input.action === 'resume' || input.action === 'retry') &&
      queue.items.some((it) => it.status === 'queued')
    ) {
      this.ensureQueueDrainTimer();
      void this.drainConversationQueue(queue.conversationId).catch(
        () => undefined,
      );
    }
    return { queue };
  }

  private ensureQueueDrainTimer(): void {
    if (this.queueDrainTimer) return;
    this.queueDrainTimer = setInterval(() => {
      void this.sweepPendingMessageQueues().catch(() => undefined);
    }, 2_500);
    this.queueDrainTimer.unref();
  }

  private async sweepPendingMessageQueues(): Promise<void> {
    if (this.queueSweepInFlight) return;
    this.queueSweepInFlight = true;
    try {
      const paths = await this.getPaths();
      const pendingCids = await listActiveQueueConversationIds(paths);
      if (pendingCids.length === 0) {
        if (this.queueDrainTimer) {
          clearInterval(this.queueDrainTimer);
          this.queueDrainTimer = null;
        }
        return;
      }
      if (!this.api.isConfigured()) {
        return;
      }
      for (const cid of pendingCids) {
        await this.drainConversationQueue(cid).catch(() => undefined);
      }
    } finally {
      this.queueSweepInFlight = false;
    }
  }

  async drainConversationQueue(
    conversationId: string,
    options: {
      force?: boolean;
      specificItemId?: string;
      source?: string;
    } = {},
  ): Promise<{
    queue: ConversationMessageQueueState;
    dispatched?: SendConversationMessageResult;
  }> {
    const paths = await this.getPaths();
    if (this.queueDispatchInFlight.has(conversationId)) {
      return { queue: await getConversationMessageQueue(paths, conversationId) };
    }

    this.queueDispatchInFlight.add(conversationId);
    try {
      if (!options.force) {
        const lastAt = this.lastQueueDispatchAt.get(conversationId) ?? 0;
        if (Date.now() - lastAt < 3_500) {
          return {
            queue: await getConversationMessageQueue(paths, conversationId),
          };
        }
        if (!this.api.isConfigured()) {
          return {
            queue: await getConversationMessageQueue(paths, conversationId),
          };
        }
        const conv = await getConversation(
          this.api,
          paths,
          conversationId,
        ).catch(() => null);
        if (!conv || conv.runState === 'RUN_STATE_RUNNING') {
          return {
            queue: await getConversationMessageQueue(paths, conversationId),
          };
        }
      }

      const claimedRes = await claimNextQueuedMessage(paths, conversationId, {
        specificItemId: options.specificItemId,
        force: options.force,
      });
      if (!claimedRes.item) {
        return { queue: claimedRes.queue };
      }

      const claimed = claimedRes.item;
      await this.emitEvent(
        'conversation.queue_updated',
        options.source || 'queue-drain',
        `대기열 메시지 전송 시작: ${conversationId}`,
        { conversationId, queue: claimedRes.queue },
        paths,
      );

      let dispatched: SendConversationMessageResult;
      try {
        dispatched = await this.localSendConversationMessage(
          {
            conversationId,
            message: claimed.message,
            model: claimed.model,
            allowContinueFallback: false,
          },
          options.source || 'queue',
        );
      } catch (err) {
        dispatched = {
          ok: false,
          conversationId,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (
        !dispatched.ok &&
        dispatched.error &&
        isQuotaExhaustionErrorMessage(dispatched.error)
      ) {
        const recovered = await this.recoverSendFromQuotaError(
          paths,
          {
            conversationId,
            message: claimed.message,
            model: claimed.model,
          },
          dispatched.error,
          options.source || 'queue',
        ).catch(() => null);
        if (recovered?.ok) {
          dispatched = recovered;
        }
      }

      if (dispatched.ok) {
        this.lastQueueDispatchAt.set(conversationId, Date.now());
      }

      const finalQueue = await finishClaimedQueueMessage(
        paths,
        conversationId,
        claimed.id,
        dispatched.ok
          ? { ok: true }
          : { ok: false, error: dispatched.error || '메시지 전송 실패' },
      );

      await this.emitEvent(
        'conversation.queue_updated',
        options.source || 'queue-drain',
        dispatched.ok
          ? `대기열 메시지 전송 완료 (${finalQueue.items.length}개 남음)`
          : `대기열 메시지 전송 실패: ${dispatched.error || '오류'}`,
        {
          conversationId,
          queue: finalQueue,
          dispatchedOk: dispatched.ok,
          dispatchedError: dispatched.error ?? null,
          dispatchedPreview: claimed.message.slice(0, 80),
          remainingCount: finalQueue.items.length,
        },
        paths,
      );

      if (
        !finalQueue.paused &&
        finalQueue.items.some((it) => it.status === 'queued')
      ) {
        this.ensureQueueDrainTimer();
      }
      return { queue: finalQueue, dispatched };
    } finally {
      this.queueDispatchInFlight.delete(conversationId);
    }
  }

  async sendConversationMessage(
    input: {
      conversationId: string;
      message: string;
      model?: string;
      allowContinueFallback?: boolean;
      runtimeId?: string;
    },
    source = 'mcp',
  ): Promise<SendConversationMessageResult> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<SendConversationMessageResult>(
        paths,
        'POST',
        `/api/v1/conversations/${encodeURIComponent(input.conversationId)}/messages`,
        {
          message: input.message,
          model: input.model,
          allowContinueFallback: input.allowContinueFallback,
          runtimeId: input.runtimeId,
        },
        20_000,
      );
      if (proxied) return proxied;
    }

    let sendResult: SendConversationMessageResult | null = null;
    let sendThrown: unknown = null;
    try {
      sendResult = await this.runtimeRouter.routeSendMessage(input, source);
    } catch (err) {
      sendThrown = err;
    }

    const failedErr = sendThrown
      ? sendThrown instanceof Error
        ? sendThrown.message
        : String(sendThrown)
      : sendResult && !sendResult.ok
        ? sendResult.error || ''
        : '';

    if (
      !input.runtimeId &&
      failedErr &&
      isQuotaExhaustionErrorMessage(failedErr)
    ) {
      const recovered = await this.recoverSendFromQuotaError(
        paths,
        input,
        failedErr,
        source,
      ).catch(() => null);
      if (recovered) {
        return recovered;
      }
    }

    if (sendThrown) {
      throw sendThrown;
    }
    return sendResult!;
  }

  private async recoverSendFromQuotaError(
    paths: AntigravityPaths,
    input: {
      conversationId: string;
      message: string;
      model?: string;
      allowContinueFallback?: boolean;
    },
    failedErr: string,
    source: string,
  ): Promise<SendConversationMessageResult | null> {
    const store = await readQuotaFailoverStore(paths).catch(() => null);
    if (!store?.policy.enabled || !store.policy.switchOnQuotaError) {
      return null;
    }
    const routerStateBefore = await this.runtimeBroker.readRouterState(paths);
    const convBoundBefore =
      routerStateBefore.conversationBindings[input.conversationId] ??
      routerStateBefore.activeRuntimeId;
    const fo = await this.executeQuotaFailover({
      trigger: 'api_quota_error',
      reason: `메시지 전송 중 계정 할당량 소진 감지 (${failedErr.slice(0, 120)})`,
      failedError: failedErr,
    }).catch(() => null);
    if (!fo?.switched || !store.policy.retryFailedMessageAfterSwitch) {
      return null;
    }
    const afterRuntimeId = fo.snapshot.activeRuntimeId;
    const switchedEmail =
      fo.event?.toEmail || fo.snapshot.activeEmail || fo.event?.toRuntimeId || null;
    if (afterRuntimeId && afterRuntimeId !== convBoundBefore) {
      const prev = await this.runtimeRouter
        .routeGetTranscript(input.conversationId, 12)
        .catch(() => null);
      const recentContext = (prev?.turns ?? [])
        .slice(-6)
        .map(
          (t) =>
            `[${t.role === 'user' ? 'User' : 'Assistant'}]: ${t.text.slice(0, 500)}`,
        )
        .join('\n\n');
      const prompt = recentContext
        ? `이전 대화(${prev?.title || input.conversationId})의 계정 할당량이 소진되어 새 계정(${switchedEmail ?? afterRuntimeId})으로 자동 전환해 이어갑니다.\n\n--- 최근 맥락 ---\n${recentContext}\n\n--- 새 요청 ---\n${input.message}`
        : input.message;
      const continued = await this.runtimeRouter.routeCreateConversation(
        {
          title: prev?.title
            ? `[자동전환] ${prev.title}`
            : `[자동전환] ${input.message.slice(0, 32)}`,
          model: input.model,
          projectId: prev?.projectId || undefined,
          tags: ['quota-failover-continued'],
          prompt,
        },
        source,
      );
      return {
        ok: true,
        conversationId: input.conversationId,
        mode: 'continued_conversation',
        newConversationId: continued.id,
        failoverSwitchedTo: switchedEmail,
      };
    }
    const retried = await this.runtimeRouter.routeSendMessage(input, source);
    return {
      ...retried,
      failoverSwitchedTo: switchedEmail,
    };
  }

  private async localSendConversationMessage(
    input: {
      conversationId: string;
      message: string;
      model?: string;
      allowContinueFallback?: boolean;
    },
    source = 'mcp',
  ): Promise<SendConversationMessageResult> {
    const paths = await this.getPaths();
    const res = await sendMessageToConversation(this.api, paths, input);
    if (res.ok) {
      await this.emitEvent(
        res.mode === 'continued_conversation'
          ? 'conversation.created'
          : 'conversation.updated',
        source,
        res.mode === 'continued_conversation'
          ? `대화 이어쓰기 시작: ${res.newConversationId}`
          : `대화에 메시지 전송: ${input.conversationId}`,
        {
          conversationId: res.newConversationId || input.conversationId,
          mode: res.mode,
        },
        paths,
      );
    }
    return res;
  }

  async listCustomizations(workspaceDir?: string) {
    const paths = await this.getPaths(workspaceDir ? [workspaceDir] : []);
    const local = await getCustomizationsInventory(this.api, paths);
    if (!local.lsPluginsAvailable && this.canProxyGateway()) {
      const q = workspaceDir
        ? `?workspaceDir=${encodeURIComponent(workspaceDir)}`
        : '';
      const proxied = await tryProxyGateway<CustomizationsInventory>(
        paths,
        'GET',
        `/api/v1/customizations${q}`,
      ).catch(() => null);
      if (proxied && proxied.lsPluginsAvailable) {
        return proxied;
      }
    }
    return local;
  }

  async getOrchestrationData(workspaceDir?: string) {
    const paths = await this.getPaths(workspaceDir ? [workspaceDir] : []);
    return getOrchestrationData(paths);
  }

  async getProjectsAndSettings() {
    const paths = await this.getPaths();
    return getProjectsAndSettings(paths);
  }

  async getAccountQuota(
    forceRefresh = false,
    runtimeId?: string,
  ): Promise<AccountQuotaData> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const sp = new URLSearchParams();
      if (forceRefresh) sp.set('refresh', 'true');
      if (runtimeId) sp.set('runtimeId', runtimeId);
      const qs = sp.toString();
      const proxied = await tryProxyGateway<AccountQuotaData>(
        paths,
        'GET',
        `/api/v1/quota${qs ? `?${qs}` : ''}`,
      ).catch(() => null);
      if (proxied && (proxied.available || runtimeId)) {
        return proxied;
      }
    }
    return this.runtimeRouter.routeGetAccountQuota(forceRefresh, runtimeId);
  }

  private async localGetAccountQuota(
    forceRefresh = false,
    cacheOnly = false,
  ): Promise<AccountQuotaData> {
    const paths = await this.getPaths();
    const quota = await getAccountQuota(paths, { forceRefresh, cacheOnly });
    if (quota.available && !cacheOnly) {
      await this.accountManager
        .recordUsageForActiveVerifiedAccount(quota)
        .catch(() => undefined);
    }
    return quota;
  }

  /**
   * Aggregates remaining quota across all registered accounts, connected runtimes/workers,
   * and discovered browser profiles onto one unified screen without fabricating unverified entries.
   */
  async getAllAccountsQuota(
    options: { refresh?: boolean } = {},
  ): Promise<AllAccountsQuotaSummary> {
    const refresh = Boolean(options.refresh);
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AllAccountsQuotaSummary>(
        paths,
        'GET',
        `/api/v1/quota/accounts${refresh ? '?refresh=true' : ''}`,
        undefined,
        refresh ? 50_000 : 12_000,
      ).catch(() => null);
      if (proxied && Array.isArray(proxied.accounts)) {
        return proxied;
      }
    }

    const localQuota = await this.localGetAccountQuota(refresh).catch(
      (err): AccountQuotaData => ({
        available: false,
        source: 'none',
        cliInstalled: false,
        cliPath: null,
        fetchedAt: null,
        groups: [],
        error: err instanceof Error ? err.message : String(err),
      }),
    );

    const [accountsSnap, runtimesSnap] = await Promise.all([
      this.accountManager.getSnapshot(refresh),
      this.runtimeBroker.getSnapshot(refresh),
    ]);

    return this.computeAllAccountsQuota({
      refresh,
      localQuota,
      accountsSnap,
      runtimesSnap,
    });
  }

  private async computeAllAccountsQuota(params: {
    refresh: boolean;
    localQuota: AccountQuotaData;
    accountsSnap: AccountsSystemSnapshot;
    runtimesSnap: RuntimeBrokerSnapshot;
  }): Promise<AllAccountsQuotaSummary> {
    const { localQuota, accountsSnap, runtimesSnap } = params;
    const nowMs = Date.now();

    const items: AccountQuotaSummaryItem[] = [];
    const seenEmailMap = new Map<string, number>();
    const seenRuntimeIds = new Set<string>();
    const browserProfilesList = accountsSnap.browserProfiles ?? [];
    const browserById = new Map(
      browserProfilesList.map((bp) => [bp.id, bp] as const),
    );
    const activeSessionEmailLower =
      accountsSnap.activeSession.email?.trim().toLowerCase() || null;
    const isLocalRuntimeActive =
      runtimesSnap.activeRuntimeId === LOCAL_PRIMARY_RUNTIME_ID;

    const addOrMerge = (
      acc: AccountProfile | null,
      rt: RuntimeDescriptor | null,
      bp: BrowserProfileRecord | null,
      fallbackSourceKind: AccountQuotaSummaryItem['sourceKind'],
    ) => {
      const item = buildQuotaSummaryItem({
        acc,
        rt,
        bp,
        fallbackSourceKind,
        activeAccountId: accountsSnap.activeAccountId,
        isLocalRuntimeActive,
        activeSessionEmailLower,
        activeSessionValid: accountsSnap.activeSession.hasValidAuth,
        localQuota,
        nowMs,
        fallbackIndex: items.length,
      });
      if (rt) seenRuntimeIds.add(rt.runtimeId);

      const emailLower = item.email?.toLowerCase() ?? null;
      if (emailLower && seenEmailMap.has(emailLower)) {
        const idx = seenEmailMap.get(emailLower)!;
        const prev = items[idx];
        const score = (x: AccountQuotaSummaryItem) =>
          (x.isActive ? 4 : 0) +
          (x.freshness === 'live' ? 2 : 0) +
          (x.buckets.length > 0 ? 1 : 0);
        const winner = score(item) >= score(prev) ? item : prev;
        const loser = score(item) >= score(prev) ? prev : item;
        items[idx] = {
          ...winner,
          accountId: winner.accountId ?? loser.accountId,
          runtimeId: winner.runtimeId ?? loser.runtimeId,
          browserProfileId: winner.browserProfileId ?? loser.browserProfileId,
          supportsAutoSwitch: winner.supportsAutoSwitch || loser.supportsAutoSwitch,
        };
        return;
      }
      if (emailLower) seenEmailMap.set(emailLower, items.length);
      items.push(item);
    };

    for (const acc of accountsSnap.accounts) {
      const accEmail = acc.email?.trim().toLowerCase();
      const rt =
        runtimesSnap.runtimes.find(
          (r) =>
            (acc.linkedWorkerId && r.workerId === acc.linkedWorkerId) ||
            (acc.id && r.accountId === acc.id) ||
            (accEmail &&
              (r.verifiedEmail?.toLowerCase() === accEmail ||
                r.expectedEmail?.toLowerCase() === accEmail)),
        ) ?? null;
      const bp = acc.linkedBrowserProfileId
        ? (browserById.get(acc.linkedBrowserProfileId) ?? null)
        : null;
      addOrMerge(acc, rt, bp, 'registered-profile');
    }

    for (const rt of runtimesSnap.runtimes) {
      if (seenRuntimeIds.has(rt.runtimeId)) continue;
      if (rt.isPrimaryLocal && !rt.verifiedEmail && items.some((i) => i.isActive)) {
        continue;
      }
      addOrMerge(
        null,
        rt,
        null,
        rt.isPrimaryLocal ? 'active-local' : 'isolated-runtime',
      );
    }

    for (const bp of browserProfilesList) {
      const emailLower = bp.detectedEmail?.trim().toLowerCase();
      if (!emailLower || seenEmailMap.has(emailLower)) continue;
      addOrMerge(null, null, bp, 'browser-profile');
    }

    if (items.length === 0 && localQuota.available) {
      addOrMerge(
        null,
        runtimesSnap.runtimes.find((r) => r.isPrimaryLocal) ?? null,
        null,
        'active-local',
      );
    }

    let bestAccountKey: string | null = null;
    let bestTuple: [number, number, number] | null = null;
    let soonestResetAccountKey: string | null = null;
    let soonestResetTime: string | null = null;
    let soonestMs = Number.POSITIVE_INFINITY;

    for (const item of items) {
      if (
        item.fiveHourRemainingPercent !== null ||
        item.weeklyRemainingPercent !== null
      ) {
        const tuple: [number, number, number] = [
          item.fiveHourRemainingPercent ?? -1,
          item.weeklyRemainingPercent ?? -1,
          item.freshness === 'live' ? 2 : item.freshness === 'cached' ? 1 : 0,
        ];
        if (
          !bestTuple ||
          tuple[0] > bestTuple[0] ||
          (tuple[0] === bestTuple[0] && tuple[1] > bestTuple[1]) ||
          (tuple[0] === bestTuple[0] &&
            tuple[1] === bestTuple[1] &&
            tuple[2] > bestTuple[2])
        ) {
          bestTuple = tuple;
          bestAccountKey = item.key;
        }
      }

      for (const resetTime of [item.fiveHourResetTime, item.weeklyResetTime]) {
        if (!resetTime) continue;
        const ts = Date.parse(resetTime);
        if (Number.isFinite(ts) && ts > nowMs && ts < soonestMs) {
          soonestMs = ts;
          soonestResetTime = resetTime;
          soonestResetAccountKey = item.key;
        }
      }
    }

    items.sort((a, b) => {
      const aHas =
        a.fiveHourRemainingPercent !== null || a.weeklyRemainingPercent !== null
          ? 1
          : 0;
      const bHas =
        b.fiveHourRemainingPercent !== null || b.weeklyRemainingPercent !== null
          ? 1
          : 0;
      if (aHas !== bHas) return bHas - aHas;
      const aFive = a.fiveHourRemainingPercent ?? -1;
      const bFive = b.fiveHourRemainingPercent ?? -1;
      if (aFive !== bFive) return bFive - aFive;
      const aWeek = a.weeklyRemainingPercent ?? -1;
      const bWeek = b.weeklyRemainingPercent ?? -1;
      if (aWeek !== bWeek) return bWeek - aWeek;
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return a.alias.localeCompare(b.alias);
    });

    return {
      generatedAt: new Date(nowMs).toISOString(),
      totalAccounts: items.length,
      liveAccountsCount: items.filter((i) => i.freshness === 'live').length,
      fetchedAccountsCount: items.filter((i) => i.freshness !== 'unfetched').length,
      bestAccountKey,
      soonestResetAccountKey,
      soonestResetTime,
      accounts: items,
    };
  }

  async ingestStatusLineQuota(
    payload: Record<string, unknown>,
  ): Promise<AccountQuotaData> {
    const paths = await this.getPaths();
    const quota = await saveStatusLineQuota(paths, payload);
    const hasLowBucket = quota.groups.some((g) =>
      g.buckets.some((b) => b.remainingPercent <= 50),
    );
    if (hasLowBucket && !this.disposed) {
      void this.monitorQuotaFailoverSweep({
        forceEval: true,
        allowRefresh: false,
      }).catch(() => undefined);
    }
    return quota;
  }

  async getUsageMetrics(
    range: UsageRange = 'all',
    options: { refreshQuota?: boolean; runtimeId?: string } = {},
  ): Promise<UsageMetricsData> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const sp = new URLSearchParams({ range });
      if (options.refreshQuota) sp.set('refreshQuota', 'true');
      if (options.runtimeId) sp.set('runtimeId', options.runtimeId);
      const proxied = await tryProxyGateway<UsageMetricsData>(
        paths,
        'GET',
        `/api/v1/usage?${sp.toString()}`,
      ).catch(() => null);
      if (proxied && (proxied.quota?.available || options.runtimeId)) {
        return proxied;
      }
    }
    return this.runtimeRouter.routeGetUsageMetrics(range, options);
  }

  private async localGetUsageMetrics(
    range: UsageRange = 'all',
    options: { refreshQuota?: boolean } = {},
  ): Promise<UsageMetricsData> {
    const paths = await this.getPaths();
    const [convs, quota] = await Promise.all([
      this.localListConversations({
        pageSize: 100,
        includeArchived: true,
      }).catch(() => null),
      getAccountQuota(paths, { forceRefresh: Boolean(options.refreshQuota) }).catch(
        (err): AccountQuotaData => ({
          available: false,
          source: 'none',
          cliInstalled: false,
          cliPath: null,
          fetchedAt: null,
          groups: [],
          error: err instanceof Error ? err.message : String(err),
        }),
      ),
    ]);
    const metrics = await getUsageMetrics(paths, {
      range,
      conversationsMeta: convs?.lsConnected ? convs.conversations : [],
    });
    if (quota.available) {
      await this.accountManager
        .recordUsageForActiveVerifiedAccount(quota)
        .catch(() => undefined);
    }
    return {
      ...metrics,
      quota,
    };
  }

  async listModels(runtimeId?: string): Promise<string[]> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const q = runtimeId ? `?runtimeId=${encodeURIComponent(runtimeId)}` : '';
      const proxied = await tryProxyGateway<{ models?: string[] }>(
        paths,
        'GET',
        `/api/v1/models${q}`,
      ).catch(() => null);
      if (proxied?.models) return proxied.models;
    }
    return this.runtimeRouter.routeListModels(runtimeId);
  }

  async notifyUsageSnapshot(
    range: UsageRange = 'today',
    source = 'mcp-app',
    refreshQuota = true,
  ): Promise<{ event: AgyEvent; usage: UsageMetricsData }> {
    const paths = await this.getPaths();
    const usage = await this.getUsageMetrics(range, { refreshQuota });
    const quotaText = formatQuotaCompactSummary(usage.quota);
    const tokStr = formatCompactTokens(usage.totals.totalTokens);
    const summary = `[사용량 스냅샷 (${range})] ${quotaText} · 누적 ${tokStr} 토큰 (캐시 ${usage.totals.cacheHitRatio}% · ${usage.totals.turns}턴)`;
    const event = await this.emitEvent(
      'usage.snapshot',
      source,
      summary,
      {
        range,
        remainingQuota: quotaText,
        turns: usage.totals.turns,
        totalTokens: tokStr,
        cacheHitRatio: `${usage.totals.cacheHitRatio}%`,
        toolCalls: usage.totals.toolCalls,
        topModel: usage.byModel[0]?.model ?? 'N/A',
      },
      paths,
    );
    return { event, usage };
  }

  // --- Conversation Mutations ---

  async createConversation(
    input: {
      title?: string;
      model?: string;
      tags?: string[];
      projectId?: string;
      prompt?: string;
      runtimeId?: string;
    },
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<ConversationItem>(
        paths,
        'POST',
        '/api/v1/conversations',
        input,
        10000,
      );
      if (proxied) return proxied;
    }
    // Proactive pre-check: if active account is already below threshold and an auto-target exists, switch before starting new task
    if (!input.runtimeId && !this.quotaFailoverInFlight) {
      const store = await readQuotaFailoverStore(paths).catch(() => null);
      if (store?.policy.enabled) {
        const snap = await this.getQuotaFailoverSnapshot({
          evaluate: true,
          refresh: false,
        }).catch(() => null);
        if (
          snap &&
          snap.isBelowThreshold &&
          snap.eligibleAutoTargetsCount > 0 &&
          snap.cooldownRemainingSec === 0
        ) {
          await this.executeQuotaFailover({
            trigger: 'threshold_low',
            reason: `새 대화 시작 전 잔여 할당량(${snap.activeRemainingPercent ?? '-'}%) 임계치(${snap.policy.thresholdPercent}%) 이하 감지`,
          }).catch(() => null);
        }
      }
    }

    try {
      return await this.runtimeRouter.routeCreateConversation(
        { ...input, prompt: input.prompt ?? '' },
        source,
      );
    } catch (err) {
      if (!input.runtimeId && isQuotaExhaustionErrorMessage(err)) {
        const store = await readQuotaFailoverStore(paths).catch(() => null);
        if (store?.policy.enabled && store.policy.switchOnQuotaError) {
          const fo = await this.executeQuotaFailover({
            trigger: 'api_quota_error',
            reason: '새 대화 생성 중 계정 할당량 소진 감지',
            failedError: err instanceof Error ? err.message : String(err),
          }).catch(() => null);
          if (fo?.switched && store.policy.retryFailedMessageAfterSwitch) {
            return await this.runtimeRouter.routeCreateConversation(
              { ...input, prompt: input.prompt ?? '' },
              source,
            );
          }
        }
      }
      throw err;
    }
  }

  private async localCreateConversation(
    input: {
      title?: string;
      model?: string;
      tags?: string[];
      projectId?: string;
      prompt?: string;
    },
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const conv = await createConversation(this.api, paths, input);
    await this.emitEvent(
      'conversation.created',
      source,
      `새 대화 시작: ${conv.title || conv.id}`,
      { id: conv.id, title: conv.title, projectId: conv.projectId },
      paths,
    );
    return conv;
  }

  async updateConversation(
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
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const { conversationId, ...patch } = input;
      const proxied = await tryProxyGateway<ConversationItem>(
        paths,
        'PATCH',
        `/api/v1/conversations/${encodeURIComponent(conversationId)}`,
        patch,
        10000,
      );
      if (proxied) return proxied;
    }
    return this.runtimeRouter.routeUpdateConversation(input, source);
  }

  private async localUpdateConversation(
    input: {
      conversationId: string;
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      starred?: boolean;
      tags?: string[];
      conversationGroupId?: string;
    },
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const conv = await updateConversation(this.api, paths, input);
    await this.emitEvent(
      'conversation.updated',
      source,
      `대화 업데이트: ${conv.title || conv.id}`,
      { id: conv.id, archived: conv.archived, pinned: conv.pinned },
      paths,
    );
    return conv;
  }

  async deleteConversation(
    conversationId: string,
    source = 'mcp',
    runtimeId?: string,
  ) {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const q = runtimeId ? `?runtimeId=${encodeURIComponent(runtimeId)}` : '';
      const proxied = await tryProxyGateway<{
        deleted: true;
        conversationId: string;
      }>(
        paths,
        'DELETE',
        `/api/v1/conversations/${encodeURIComponent(conversationId)}${q}`,
        undefined,
        10000,
      );
      if (proxied) return proxied;
    }
    return this.runtimeRouter.routeDeleteConversation(
      conversationId,
      source,
      runtimeId,
    );
  }

  private async localDeleteConversation(
    conversationId: string,
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const res = await deleteConversation(this.api, conversationId);
    await this.emitEvent(
      'conversation.deleted',
      source,
      `대화 삭제: ${conversationId}`,
      { conversationId },
      paths,
    );
    return res;
  }

  async dispatchBatch(
    tasks: Array<{
      title?: string;
      model?: string;
      tags?: string[];
      projectId?: string;
      prompt: string;
    }>,
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{
        results: Array<{
          ok: boolean;
          title?: string;
          conversation?: ConversationItem;
          error?: string;
        }>;
      }>(
        paths,
        'POST',
        '/api/v1/orchestration/dispatch',
        { tasks },
        15000,
      );
      if (proxied) return proxied;
    }
    const res = await dispatchBatchConversations(this.api, paths, tasks);
    const okCount = res.results.filter((r) => r.ok).length;
    await this.emitEvent(
      'batch.dispatched',
      source,
      `병렬 작업 배치 실행: ${okCount}/${res.results.length}건 성공`,
      { total: res.results.length, succeeded: okCount },
      paths,
    );
    return res;
  }

  // --- Customization Mutations ---

  async saveSkill(
    input: Parameters<typeof saveSkill>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths(
      input.workspaceDir ? [input.workspaceDir] : [],
    );
    const res = await saveSkill(paths, input);
    await this.emitEvent(
      'skill.saved',
      source,
      `스킬 저장: ${input.id} (${input.scope})`,
      { id: input.id, scope: input.scope },
      paths,
    );
    return res;
  }

  async deleteSkill(filePath: string, source = 'mcp') {
    const paths = await this.getPaths();
    const res = await deleteSkill(paths, filePath);
    await this.emitEvent(
      'skill.deleted',
      source,
      `스킬 삭제: ${path.basename(path.dirname(filePath))}`,
      { filePath },
      paths,
    );
    return res;
  }

  async saveRule(
    input: Parameters<typeof saveRule>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths(
      input.workspaceDir ? [input.workspaceDir] : [],
    );
    const res = await saveRule(paths, input);
    await this.emitEvent(
      'rule.saved',
      source,
      `규칙 저장: ${path.basename(res.filePath)} (${res.sizeBytes} B)`,
      { filePath: res.filePath, sizeBytes: res.sizeBytes },
      paths,
    );
    return res;
  }

  async saveHook(
    input: Parameters<typeof saveHook>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths(
      input.workspaceDir ? [input.workspaceDir] : [],
    );
    const res = await saveHook(paths, input);
    await this.emitEvent(
      'hook.updated',
      source,
      `훅 저장: ${input.hookName} (${input.event})`,
      { hookName: input.hookName, event: input.event },
      paths,
    );
    return res;
  }

  async toggleHook(
    input: Parameters<typeof toggleHook>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const res = await toggleHook(paths, input);
    await this.emitEvent(
      'hook.updated',
      source,
      `훅 상태 변경: ${input.hookName} -> ${input.enabled ? '활성' : '비활성'}`,
      { hookName: input.hookName, enabled: input.enabled },
      paths,
    );
    return res;
  }

  async deleteHook(
    input: Parameters<typeof deleteHook>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const res = await deleteHook(paths, input);
    await this.emitEvent(
      'hook.updated',
      source,
      `훅 삭제: ${input.hookName}`,
      { hookName: input.hookName },
      paths,
    );
    return res;
  }

  async saveMcpServer(
    input: Parameters<typeof saveMcpServer>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const res = await saveMcpServer(paths, input);
    await this.emitEvent(
      'mcp.updated',
      source,
      `MCP 서버 저장: ${input.name} (${input.transport})`,
      { name: input.name, transport: input.transport },
      paths,
    );
    return res;
  }

  async toggleMcpServer(
    input: Parameters<typeof toggleMcpServer>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const res = await toggleMcpServer(paths, input);
    await this.emitEvent(
      'mcp.updated',
      source,
      `MCP 서버 ${input.name} ${input.disabled ? '비활성화' : '활성화'}`,
      { name: input.name, disabled: input.disabled },
      paths,
    );
    return res;
  }

  async deleteMcpServer(name: string, source = 'mcp') {
    const paths = await this.getPaths();
    const res = await deleteMcpServer(paths, name);
    await this.emitEvent(
      'mcp.updated',
      source,
      `MCP 서버 삭제: ${name}`,
      { name },
      paths,
    );
    return res;
  }

  async refreshMcpServer(serverName: string, source = 'mcp') {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{
        refreshed: true;
        serverName: string;
      }>(
        paths,
        'POST',
        `/api/v1/customizations/mcp/${encodeURIComponent(serverName)}/refresh`,
        {},
        10000,
      );
      if (proxied) return proxied;
    }
    const res = await refreshMcpServer(this.api, serverName);
    await this.emitEvent(
      'mcp.updated',
      source,
      `MCP 서버 재시작: ${serverName}`,
      { serverName },
      paths,
    );
    return res;
  }

  async scaffoldPlugin(
    input: Parameters<typeof scaffoldPlugin>[2],
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const res = await scaffoldPlugin(this.api, paths, input);
    await this.emitEvent(
      'plugin.scaffolded',
      source,
      `새 플러그인 생성: ${res.dir}`,
      { dir: res.dir, pluginDir: res.pluginDir },
      paths,
    );
    return res;
  }

  // --- Orchestration Mutations ---

  async saveAutomation(
    input: Parameters<typeof saveAutomation>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const res = await saveAutomation(paths, input);
    await this.emitEvent(
      'automation.saved',
      source,
      `자동화 저장: ${res.displayName} (${res.id})`,
      { id: res.id, displayName: res.displayName },
      paths,
    );
    return res;
  }

  async deleteAutomation(id: string, source = 'mcp') {
    const paths = await this.getPaths();
    const res = await deleteAutomation(paths, id);
    await this.emitEvent(
      'automation.deleted',
      source,
      `자동화 삭제: ${id}`,
      { id },
      paths,
    );
    return res;
  }

  async readSidecarLog(sidecarId: string, fileName: string) {
    const paths = await this.getPaths();
    return readSidecarLog(paths, sidecarId, fileName);
  }

  async saveCustomAgent(
    input: Parameters<typeof saveCustomAgent>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths(
      input.workspaceDir ? [input.workspaceDir] : [],
    );
    const res = await saveCustomAgent(paths, input);
    await this.emitEvent(
      'template.saved',
      source,
      `커스텀 에이전트 저장: ${input.id}`,
      { id: input.id },
      paths,
    );
    return res;
  }

  async saveTemplate(
    input: Parameters<typeof saveTemplate>[1],
    source = 'mcp',
  ) {
    const paths = await this.getPaths();
    const templates = await saveTemplate(paths, input);
    await this.emitEvent(
      'template.saved',
      source,
      `프롬프트 템플릿 저장: ${input.name}`,
      { name: input.name },
      paths,
    );
    return { templates };
  }

  async deleteTemplate(id: string) {
    const paths = await this.getPaths();
    const templates = await deleteTemplate(paths, id);
    return { templates };
  }

  // --- Multi-Platform Integrations, Gateway & Command Router ---

  async executeCommand(
    commandInput: string,
    source = 'external',
  ): Promise<CommandExecutionResult> {
    return executeCommand(this, commandInput, source);
  }

  private resolveGatewayScriptPath(): string {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(here, 'gateway.mjs');
  }

  private resolveConnectHost(host: string): string {
    return host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  }

  private getLanIpv4Addresses(): string[] {
    const nets = os.networkInterfaces();
    const out: string[] = [];
    for (const iface of Object.values(nets)) {
      if (!iface) continue;
      for (const addr of iface) {
        if (addr.family === 'IPv4' && !addr.internal) {
          out.push(addr.address);
        }
      }
    }
    return out;
  }

  async getIntegrationsData(): Promise<IntegrationsData> {
    const paths = await this.getPaths();
    const [gw, webhooks, globalConfig, tunnel] = await Promise.all([
      getOrCreateGatewayConfig(paths),
      listStoredWebhooks(paths),
      readGlobalConfigReadOnly(paths),
      getExternalTunnelStatus(paths),
    ]);

    const connectHost = this.resolveConnectHost(gw.host);
    const baseUrl = `http://${connectHost}:${gw.port}`;
    const externalPort = gw.externalPort ?? DEFAULT_EXTERNAL_PORT;
    const lanAddresses = this.getLanIpv4Addresses();
    let running = false;
    try {
      const res = await fetch(`${baseUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(1200),
      });
      running = res.ok;
    } catch {
      running = false;
    }

    const sidecarPath = path.join(
      paths.configDir,
      'sidecars',
      'agy-control-gateway',
      'sidecar.json',
    );
    const sidecarRegistered = await pathExists(sidecarPath);
    const sidecarEnabled = Boolean(
      globalConfig.sidecars?.['agy-control-gateway']?.enabled,
    );

    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidateGateway = path.resolve(here, 'gateway.mjs');
    const gatewayScriptPath = (await pathExists(candidateGateway))
      ? candidateGateway
      : this.resolveGatewayScriptPath();

    const effectiveExternalHost =
      (tunnel.running && tunnel.publicUrl ? tunnel.publicUrl : undefined) ??
      gw.externalHost;

    return {
      gateway: {
        host: gw.host,
        port: gw.port,
        baseUrl,
        externalPort,
        externalHost: effectiveExternalHost ?? null,
        externalUrl: formatExternalUrl(effectiveExternalHost, externalPort),
        lanAddresses,
        mcpUrl: `${baseUrl}/mcp`,
        sseUrl: `${baseUrl}/api/v1/events`,
        commandsUrl: `${baseUrl}/api/v1/commands`,
        tokenPreview: maskToken(gw.token),
        running,
        sidecarRegistered,
        sidecarEnabled,
        gatewayScriptPath,
        tunnel,
      },
      webhooks: webhooks.map(toWebhookSummary),
      supportedEvents: ALL_EVENT_TYPES,
      availableCommands: AVAILABLE_COMMANDS,
    };
  }

  async revealGatewayToken(): Promise<{ token: string; baseUrl: string }> {
    const paths = await this.getPaths();
    const gw = await getOrCreateGatewayConfig(paths);
    return {
      token: gw.token,
      baseUrl: `http://${this.resolveConnectHost(gw.host)}:${gw.port}`,
    };
  }

  async updateGatewayNetwork(input: {
    host?: string;
    port?: number;
    externalPort?: number;
    externalHost?: string;
  }) {
    const paths = await this.getPaths();
    const updated = await updateGatewayNetworkConfig(paths, input);
    const externalPort = updated.externalPort ?? DEFAULT_EXTERNAL_PORT;
    const externalUrl = formatExternalUrl(updated.externalHost, externalPort);
    const lanOrigins = this.getLanIpv4Addresses().map(
      (ip) => `http://${ip}:${updated.port}`,
    );
    await this.emitEvent(
      'gateway.network_updated',
      'gateway',
      '게이트웨이 접속 경로가 업데이트되었습니다.',
      {
        host: updated.host,
        port: updated.port,
        externalPort,
        externalHost: updated.externalHost ?? null,
        externalUrl,
        lanOrigins,
      },
      paths,
    );
    return {
      host: updated.host,
      port: updated.port,
      externalPort,
      externalHost: updated.externalHost ?? null,
      externalUrl,
    };
  }

  async startGatewayTunnel(
    provider: ExternalTunnelProvider = 'auto',
  ): Promise<ExternalTunnelState> {
    const paths = await this.getPaths();
    const gw = await getOrCreateGatewayConfig(paths);
    const state = await startExternalTunnel({
      paths,
      localPort: gw.port,
      provider,
    });
    if (state.publicUrl) {
      await updateGatewayNetworkConfig(paths, {
        externalHost: state.publicUrl,
      });
      await this.emitEvent(
        'gateway.network_updated',
        'gateway',
        `외부 HTTPS 터널(${state.provider})이 시작되었습니다: ${state.publicUrl}`,
        {
          host: gw.host,
          port: gw.port,
          externalPort: gw.externalPort ?? DEFAULT_EXTERNAL_PORT,
          externalHost: state.publicUrl,
          externalUrl: state.publicUrl,
          lanOrigins: this.getLanIpv4Addresses().map(
            (ip) => `http://${ip}:${gw.port}`,
          ),
        },
        paths,
      );
    }
    return state;
  }

  async stopGatewayTunnel(): Promise<ExternalTunnelState> {
    const paths = await this.getPaths();
    const gw = await getOrCreateGatewayConfig(paths);
    const { stoppedUrl, state } = await stopExternalTunnel(paths);
    if (
      stoppedUrl &&
      gw.externalHost?.trim().replace(/\/+$/, '') === stoppedUrl.replace(/\/+$/, '')
    ) {
      await updateGatewayNetworkConfig(paths, { externalHost: '' });
      await this.emitEvent(
        'gateway.network_updated',
        'gateway',
        '외부 HTTPS 터널이 중지되었습니다.',
        {
          host: gw.host,
          port: gw.port,
          externalPort: gw.externalPort ?? DEFAULT_EXTERNAL_PORT,
          externalHost: null,
          externalUrl: null,
          lanOrigins: this.getLanIpv4Addresses().map(
            (ip) => `http://${ip}:${gw.port}`,
          ),
        },
        paths,
      );
    }
    return state;
  }

  async rotateGatewayToken(): Promise<{
    token: string;
    tokenPreview: string;
    previousTokenExpiresAt?: string;
  }> {
    const paths = await this.getPaths();
    const gw = await rotateGatewayToken(paths);
    const externalUrl = formatExternalUrl(
      gw.externalHost,
      gw.externalPort ?? DEFAULT_EXTERNAL_PORT,
    );
    const lanOrigins = this.getLanIpv4Addresses().map(
      (ip) => `http://${ip}:${gw.port}`,
    );
    await this.emitEvent(
      'gateway.token_rotated',
      'gateway',
      '게이트웨이 인증 토큰이 재발급되어 실시간 동기화되었습니다.',
      {
        token: gw.token,
        tokenPreview: maskToken(gw.token),
        previousTokenExpiresAt: gw.previousTokenExpiresAt,
        externalUrl,
        lanOrigins,
      },
      paths,
    );
    return {
      token: gw.token,
      tokenPreview: maskToken(gw.token),
      previousTokenExpiresAt: gw.previousTokenExpiresAt,
    };
  }

  async registerGatewaySidecar(): Promise<{ filePath: string }> {
    const paths = await this.getPaths();
    const pluginGateway = path.join(
      paths.configDir,
      'plugins',
      'agy-control',
      'dist',
      'gateway.mjs',
    );
    const scriptPath = (await pathExists(pluginGateway))
      ? pluginGateway
      : path.resolve(process.cwd(), 'dist', 'gateway.mjs');

    const sidecarPath = path.join(
      paths.configDir,
      'sidecars',
      'agy-control-gateway',
      'sidecar.json',
    );
    const { writeJsonAtomic } = await import('../server/paths.js');
    await writeJsonAtomic(sidecarPath, {
      display_name: 'AGY Control Gateway',
      description:
        'External REST, SSE, and Streamable HTTP MCP gateway for Discord bots and standalone apps.',
      command: 'node',
      args: [scriptPath],
      restart_policy: 'always',
    });
    return { filePath: sidecarPath };
  }

  async saveWebhook(input: {
    id?: string;
    name: string;
    platform: WebhookPlatform;
    url?: string;
    events: AgyEventType[];
    enabled?: boolean;
    secret?: string;
  }): Promise<WebhookSummary[]> {
    const paths = await this.getPaths();
    const updated = await saveStoredWebhook(paths, input);
    return updated.map(toWebhookSummary);
  }

  async toggleWebhook(id: string, enabled: boolean): Promise<WebhookSummary[]> {
    const paths = await this.getPaths();
    const updated = await toggleStoredWebhook(paths, id, enabled);
    return updated.map(toWebhookSummary);
  }

  async deleteWebhook(id: string): Promise<WebhookSummary[]> {
    const paths = await this.getPaths();
    const updated = await deleteStoredWebhook(paths, id);
    return updated.map(toWebhookSummary);
  }

  async testWebhook(id: string): Promise<{
    ok: boolean;
    status?: number;
    error?: string;
    webhooks: WebhookSummary[];
  }> {
    const paths = await this.getPaths();
    const list = await listStoredWebhooks(paths);
    const target = list.find((w) => w.id === id);
    if (!target) {
      throw new Error(`Webhook '${id}' not found.`);
    }
    const pingEvent: AgyEvent = {
      id: crypto.randomUUID(),
      type: 'test.ping',
      timestamp: new Date().toISOString(),
      source: 'agy-control-ui',
      summary: `AGY Control 웹훅 연결 테스트 (${target.name})`,
      payload: {
        webhookId: target.id,
        platform: target.platform,
        status: 'connected',
      },
    };
    const delivery = await deliverWebhook(paths, target, pingEvent);
    const refreshed = await listStoredWebhooks(paths);
    return {
      ...delivery,
      webhooks: refreshed.map(toWebhookSummary),
    };
  }

  private detectPreviewMediaMeta(filePath: string): {
    isImage: boolean;
    isPdf: boolean;
    isSvg: boolean;
    mimeType: string;
  } {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
      case '.png':
        return { isImage: true, isPdf: false, isSvg: false, mimeType: 'image/png' };
      case '.jpg':
      case '.jpeg':
        return { isImage: true, isPdf: false, isSvg: false, mimeType: 'image/jpeg' };
      case '.webp':
        return { isImage: true, isPdf: false, isSvg: false, mimeType: 'image/webp' };
      case '.gif':
        return { isImage: true, isPdf: false, isSvg: false, mimeType: 'image/gif' };
      case '.bmp':
        return { isImage: true, isPdf: false, isSvg: false, mimeType: 'image/bmp' };
      case '.ico':
        return { isImage: true, isPdf: false, isSvg: false, mimeType: 'image/x-icon' };
      case '.avif':
        return { isImage: true, isPdf: false, isSvg: false, mimeType: 'image/avif' };
      case '.apng':
        return { isImage: true, isPdf: false, isSvg: false, mimeType: 'image/apng' };
      case '.svg':
        return { isImage: true, isPdf: false, isSvg: true, mimeType: 'image/svg+xml' };
      case '.pdf':
        return { isImage: false, isPdf: true, isSvg: false, mimeType: 'application/pdf' };
      case '.html':
      case '.htm':
        return { isImage: false, isPdf: false, isSvg: false, mimeType: 'text/html; charset=utf-8' };
      case '.md':
      case '.markdown':
        return { isImage: false, isPdf: false, isSvg: false, mimeType: 'text/markdown; charset=utf-8' };
      case '.json':
        return { isImage: false, isPdf: false, isSvg: false, mimeType: 'application/json; charset=utf-8' };
      case '.mp4':
        return { isImage: false, isPdf: false, isSvg: false, mimeType: 'video/mp4' };
      case '.webm':
        return { isImage: false, isPdf: false, isSvg: false, mimeType: 'video/webm' };
      default:
        return { isImage: false, isPdf: false, isSvg: false, mimeType: 'text/plain; charset=utf-8' };
    }
  }

  private async resolveSafePreviewFile(
    filePath: string,
    conversationId?: string,
  ): Promise<{
    resolved: string;
    sizeBytes: number;
    meta: {
      isImage: boolean;
      isPdf: boolean;
      isSvg: boolean;
      mimeType: string;
    };
  }> {
    const paths = await this.getPaths();
    const norm = (p: string) =>
      process.platform === 'win32' ? p.toLowerCase() : p;
    const allowedRoots = [paths.geminiDir, ...paths.workspaceDirs].map((r) =>
      path.resolve(r),
    );

    const decodedInput = uriToLocalPath(filePath).trim();
    if (!decodedInput) {
      throw new Error('File path is required.');
    }

    let candidate = decodedInput;
    // Strip optional `#L10-L20` line suffix from markdown file links if passed raw
    if (!/^[A-Za-z]:\\?#/.test(candidate) && candidate.includes('#L')) {
      candidate = candidate.replace(/#L\d+(?:-L?\d+)?$/i, '');
    }

    let resolved = path.resolve(candidate);
    if (!path.isAbsolute(candidate)) {
      const searchCandidates: string[] = [];
      if (conversationId) {
        const cleanCid = path.basename(conversationId.trim());
        if (cleanCid && /^[a-zA-Z0-9._-]+$/.test(cleanCid)) {
          searchCandidates.push(
            path.resolve(paths.appDataDir, 'brain', cleanCid, candidate),
            path.resolve(paths.appDataDir, 'brain', cleanCid, '.user_uploaded', path.basename(candidate)),
            path.resolve(paths.appDataDir, 'brain', cleanCid, 'scratch', path.basename(candidate)),
          );
        }
      }
      for (const wsDir of paths.workspaceDirs) {
        searchCandidates.push(path.resolve(wsDir, candidate));
      }
      for (const cand of searchCandidates) {
        if (await pathExists(cand)) {
          resolved = cand;
          break;
        }
      }
    }

    const insideAllowed = allowedRoots.some((root) => {
      const rel = path.relative(norm(root), norm(resolved));
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });
    if (!insideAllowed) {
      throw new Error(
        'Access denied: only ~/.gemini and registered workspace files can be previewed.',
      );
    }

    const base = path.basename(resolved).toLowerCase();
    if (
      base === 'gateway.json' ||
      base === 'integrations.json' ||
      base === 'mcp_config.json' ||
      base === 'runtime-secrets.json' ||
      base === 'runtimes-registry.json' ||
      base === 'runtime-router-state.json' ||
      base === 'worker-secrets.json' ||
      base === 'workers-registry.json' ||
      base === '.env' ||
      base.startsWith('.env.')
    ) {
      throw new Error(`Access denied: '${base}' contains protected settings/secrets.`);
    }

    const stat = await fs.stat(resolved);
    if (!stat.isFile()) {
      throw new Error('Target path is not a regular file.');
    }

    return {
      resolved,
      sizeBytes: stat.size,
      meta: this.detectPreviewMediaMeta(resolved),
    };
  }

  async readFilePreview(
    filePath: string,
    conversationId?: string,
  ): Promise<{
    filePath: string;
    fileName: string;
    content: string;
    sizeBytes: number;
    kind: 'text' | 'image' | 'pdf';
    mimeType: string;
    dataUrl?: string;
  }> {
    const { resolved, sizeBytes, meta } = await this.resolveSafePreviewFile(
      filePath,
      conversationId,
    );

    if (meta.isImage || meta.isPdf) {
      const maxMediaBytes = 10 * 1024 * 1024;
      if (sizeBytes > maxMediaBytes) {
        throw new Error(
          `Preview limit exceeded: file is ${Math.round(sizeBytes / (1024 * 1024))} MB (max 10 MB inline preview).`,
        );
      }
      const buf = await fs.readFile(resolved);
      const dataUrl = `data:${meta.mimeType};base64,${buf.toString('base64')}`;
      const content =
        meta.isSvg && sizeBytes <= 200 * 1024 ? buf.toString('utf8') : '';
      return {
        filePath: resolved,
        fileName: path.basename(resolved),
        content,
        sizeBytes,
        kind: meta.isPdf ? 'pdf' : 'image',
        mimeType: meta.mimeType,
        dataUrl,
      };
    }

    const maxBytes = 200 * 1024;
    const raw = await fs.readFile(resolved, 'utf8');
    const content =
      sizeBytes > maxBytes
        ? `${raw.slice(0, maxBytes)}\n\n... [truncated after 200 KB]`
        : raw;

    return {
      filePath: resolved,
      fileName: path.basename(resolved),
      content,
      sizeBytes,
      kind: 'text',
      mimeType: meta.mimeType,
    };
  }

  async readFileRaw(
    filePath: string,
    conversationId?: string,
  ): Promise<{
    filePath: string;
    fileName: string;
    mimeType: string;
    isSvg: boolean;
    sizeBytes: number;
    buffer: Buffer;
  }> {
    const { resolved, sizeBytes, meta } = await this.resolveSafePreviewFile(
      filePath,
      conversationId,
    );
    const maxRawBytes = 25 * 1024 * 1024;
    if (sizeBytes > maxRawBytes) {
      throw new Error('File exceeds 25 MB raw transfer limit.');
    }
    const buffer = await fs.readFile(resolved);
    return {
      filePath: resolved,
      fileName: path.basename(resolved),
      mimeType: meta.mimeType,
      isSvg: meta.isSvg,
      sizeBytes,
      buffer,
    };
  }

  // --- Accounts & Multi-Mode Authentication ---

  async getAccountsSnapshot(
    verifyLive = true,
  ): Promise<AccountsSystemSnapshot> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AccountsSystemSnapshot>(
        paths,
        'GET',
        `/api/v1/accounts?verifyLive=${verifyLive ? 'true' : 'false'}`,
      ).catch(() => null);
      if (proxied && proxied.activeSession.lsConnected) {
        return proxied;
      }
    }
    return this.accountManager.getSnapshot(verifyLive);
  }

  async verifyAccountSessionAndUsage(
    refreshUsage = true,
  ): Promise<AccountsSystemSnapshot> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AccountsSystemSnapshot>(
        paths,
        'POST',
        '/api/v1/accounts/verify',
        { refreshUsage },
        15_000,
      ).catch(() => null);
      if (proxied && proxied.activeSession.lsConnected) {
        return proxied;
      }
    }
    return this.accountManager.verifyActiveSessionAndUsage(refreshUsage);
  }

  async addAccountProfile(input: {
    alias: string;
    authMethod: AuthMethodId;
    expectedEmail?: string;
    envVarRef?: string;
    gcpProject?: string;
    gcpLocation?: string;
    workspaceDir?: string;
    isolateStorage?: boolean;
    preferredSwitchMode?: AccountPreferredSwitchMode;
    linkedBrowserProfileId?: string | null;
    linkedWorkerId?: string | null;
  }): Promise<AccountProfile> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AccountProfile>(
        paths,
        'POST',
        '/api/v1/accounts',
        input,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.addAccountProfile(input);
  }

  async updateAccountAlias(
    accountId: string,
    patch: {
      alias?: string;
      envVarRef?: string;
      gcpProject?: string;
      gcpLocation?: string;
      preferredSwitchMode?: AccountPreferredSwitchMode;
      linkedBrowserProfileId?: string | null;
      linkedWorkerId?: string | null;
      expectedEmail?: string | null;
    },
  ): Promise<AccountProfile> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AccountProfile>(
        paths,
        'PATCH',
        `/api/v1/accounts/${encodeURIComponent(accountId)}`,
        patch,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.updateAccountAlias(accountId, patch);
  }

  async deleteAccountProfile(
    accountId: string,
  ): Promise<{ deletedId: string }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{ deletedId: string }>(
        paths,
        'DELETE',
        `/api/v1/accounts/${encodeURIComponent(accountId)}`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.deleteAccountProfile(accountId);
  }

  async startAccountSwitch(input: {
    operation?: 'switch' | 'reauth' | 'logout' | 'add_oauth';
    targetAccountId?: string;
    authMethod?: AuthMethodId;
    expectedEmail?: string;
    confirmed?: boolean;
    ignoreConflicts?: boolean;
    forceManualLoginWait?: boolean;
    switchMode?: AccountPreferredSwitchMode;
    browserProfileId?: string | null;
    useOobTargetBrowser?: boolean;
    requireLinkedBrowserProfile?: boolean;
  }): Promise<AuthSwitchSession> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AuthSwitchSession>(
        paths,
        'POST',
        '/api/v1/accounts/switch',
        input,
        25_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.startSwitch(input);
  }

  async submitAccountSwitchCode(input: string): Promise<{ accepted: boolean }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{ accepted: boolean }>(
        paths,
        'POST',
        '/api/v1/accounts/switch/submit-code',
        { input },
      ).catch(() => null);
      if (proxied) return proxied;
    }
    const accepted = this.accountManager.submitSwitchCode(input);
    if (!accepted) {
      throw new Error('현재 코드 입력을 대기 중인 OOB 브라우저 인증 세션이 없습니다.');
    }
    return { accepted: true };
  }

  async scanBrowserProfiles(): Promise<{
    progId: string | null;
    browsers: InstalledBrowserBinary[];
    profiles: BrowserProfileRecord[];
    oauthCapabilities: BrowserOAuthCapabilityReport;
  }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{
        progId: string | null;
        browsers: InstalledBrowserBinary[];
        profiles: BrowserProfileRecord[];
        oauthCapabilities: BrowserOAuthCapabilityReport;
      }>(paths, 'POST', '/api/v1/accounts/browser-profiles/scan', {}).catch(() => null);
      if (proxied) return proxied;
    }
    const [scan, caps] = await Promise.all([
      this.accountManager.browserProfiles.scanAndSyncProfiles(paths),
      this.accountManager.getCapabilities(false),
    ]);
    const oauthCapabilities =
      await this.accountManager.browserProfiles.getOAuthCapabilities(caps.agyVersion);
    return { ...scan, oauthCapabilities };
  }

  async registerBrowserProfile(input: {
    engine: BrowserEngineType;
    displayName: string;
    profileDirectory: string;
    userDataDir?: string;
    executablePath?: string;
    detectedEmail?: string;
    linkedAccountId?: string;
  }): Promise<BrowserProfileRecord> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<BrowserProfileRecord>(
        paths,
        'POST',
        '/api/v1/accounts/browser-profiles',
        input,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.browserProfiles.registerProfile(input);
  }

  async deleteBrowserProfile(
    profileId: string,
  ): Promise<{ deletedProfileId: string }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{ deletedProfileId: string }>(
        paths,
        'DELETE',
        `/api/v1/accounts/browser-profiles/${encodeURIComponent(profileId)}`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.browserProfiles.deleteProfile(profileId);
  }

  async linkAccountBrowserProfile(
    accountId: string,
    browserProfileId: string | null,
    preferredSwitchMode?: AccountPreferredSwitchMode,
  ): Promise<{ accountId: string; browserProfileId: string | null }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{
        accountId: string;
        browserProfileId: string | null;
      }>(
        paths,
        'POST',
        `/api/v1/accounts/${encodeURIComponent(accountId)}/link-browser`,
        { browserProfileId, preferredSwitchMode },
      ).catch(() => null);
      if (proxied) return proxied;
    }
    if (preferredSwitchMode) {
      await this.accountManager.updateAccountAlias(accountId, {
        preferredSwitchMode,
        linkedBrowserProfileId: browserProfileId,
      });
      return { accountId, browserProfileId };
    }
    return this.accountManager.browserProfiles.linkAccountToProfile(
      accountId,
      browserProfileId,
    );
  }

  async launchAccountBrowserProfile(input: {
    accountId?: string;
    browserProfileId?: string;
    url?: string;
  }): Promise<{ launched: boolean; profileId: string | null; message: string }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway() && input.accountId) {
      const proxied = await tryProxyGateway<{
        launched: boolean;
        profileId: string | null;
        message: string;
      }>(
        paths,
        'POST',
        `/api/v1/accounts/${encodeURIComponent(input.accountId)}/launch-browser`,
        { browserProfileId: input.browserProfileId, url: input.url },
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.launchBrowserForTarget(input);
  }

  async confirmAccountSwitch(options?: {
    sessionId?: string;
    ignoreConflicts?: boolean;
    forceManualLoginWait?: boolean;
  }): Promise<AuthSwitchSession> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AuthSwitchSession>(
        paths,
        'POST',
        '/api/v1/accounts/switch/confirm',
        options ?? {},
        25_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.confirmSwitch(options);
  }

  async cancelAccountSwitch(sessionId?: string): Promise<AuthSwitchSession> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AuthSwitchSession>(
        paths,
        'POST',
        '/api/v1/accounts/switch/cancel',
        { sessionId },
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.cancelSwitch(sessionId);
  }

  async recoverAccountSwitch(
    action: 'recheck' | 'accept_actual' | 'retry_auth' | 'reset',
  ): Promise<AuthSwitchSession> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AuthSwitchSession>(
        paths,
        'POST',
        '/api/v1/accounts/switch/recover',
        { action },
        25_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.recoverSwitch(action);
  }

  async manageIsolatedRuntime(
    accountId: string,
    action: 'start' | 'stop' | 'status',
  ): Promise<{ runtime: IsolatedRuntimeStatus | null; stopped?: boolean }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{
        runtime: IsolatedRuntimeStatus | null;
        stopped?: boolean;
      }>(
        paths,
        'POST',
        `/api/v1/accounts/${encodeURIComponent(accountId)}/runtime`,
        { action },
        15_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.accountManager.manageIsolatedRuntime(accountId, action);
  }

  async shutdownAccounts(): Promise<void> {
    await this.accountManager.shutdown();
  }

  // --- Automatic Quota Failover Policy, Evaluation & Execution ---

  async getQuotaFailoverSnapshot(
    options: { evaluate?: boolean; refresh?: boolean } = {},
  ): Promise<QuotaFailoverSnapshot> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const qs = options.refresh ? '?refresh=true' : '';
      const proxied = await tryProxyGateway<QuotaFailoverSnapshot>(
        paths,
        'GET',
        `/api/v1/accounts/failover${qs}`,
        undefined,
        options.refresh ? 50_000 : 12_000,
      ).catch(() => null);
      if (proxied && proxied.policy) {
        return proxied;
      }
    }

    const refresh = Boolean(options.refresh);
    const [store, allQuota, accountsSnap] = await Promise.all([
      readQuotaFailoverStore(paths),
      this.getAllAccountsQuota({ refresh }),
      this.accountManager.getSnapshot(refresh),
    ]);
    const runtimesSnap = refresh
      ? await this.runtimeBroker.getSnapshot(true)
      : await this.runtimeBroker.getFastCachedSnapshot(accountsSnap);

    if (options.evaluate !== false) {
      store.lastEvaluatedAt = new Date().toISOString();
      await writeQuotaFailoverStore(paths, store).catch(() => undefined);
    }

    const plan = evaluateFailoverCandidates({
      allQuota,
      accountsSnap,
      runtimesSnap,
      policy: store.policy,
    });
    return buildQuotaFailoverSnapshot(store, plan);
  }

  async updateQuotaFailoverPolicy(
    patch: Partial<QuotaFailoverPolicy>,
  ): Promise<QuotaFailoverSnapshot> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<QuotaFailoverSnapshot>(
        paths,
        'PATCH',
        '/api/v1/accounts/failover/policy',
        patch,
      ).catch(() => null);
      if (proxied && proxied.policy) {
        return proxied;
      }
    }

    const updatedStore = await updateQuotaFailoverPolicyStore(paths, patch);
    await this.emitEvent(
      'account.updated',
      'quota-failover',
      `자동 계정 전환 정책 저장 (활성=${updatedStore.policy.enabled ? 'ON' : 'OFF'}, 임계값=${updatedStore.policy.thresholdPercent}%)`,
      { failoverPolicy: updatedStore.policy },
      paths,
    );
    return this.getQuotaFailoverSnapshot({ evaluate: true, refresh: false });
  }

  async executeQuotaFailover(
    options: {
      trigger?: QuotaFailoverTrigger;
      targetKey?: string;
      force?: boolean;
      reason?: string;
      failedError?: string;
    } = {},
  ): Promise<QuotaFailoverExecuteResult> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<QuotaFailoverExecuteResult>(
        paths,
        'POST',
        '/api/v1/accounts/failover/execute',
        options,
        35_000,
      ).catch(() => null);
      if (proxied && proxied.snapshot) {
        return proxied;
      }
    }

    const trigger: QuotaFailoverTrigger = options.trigger ?? 'manual_failover';
    const force = Boolean(options.force);
    const reason =
      options.reason?.trim() ||
      (trigger === 'api_quota_error'
        ? 'API 할당량 소진 오류 감지'
        : trigger === 'threshold_low'
          ? '남은 토큰 할당량이 설정 임계치 이하로 하락'
          : '사용자 수동 여유 계정 전환 요청');

    if (this.quotaFailoverInFlight) {
      const snapshot = await this.getQuotaFailoverSnapshot({
        evaluate: false,
        refresh: false,
      });
      return {
        ok: false,
        switched: false,
        actionTaken: 'skipped',
        mode: 'runtime_auto',
        message: '이미 자동 계정 전환 작업이 진행 중입니다.',
        event: null,
        snapshot,
      };
    }

    this.quotaFailoverInFlight = true;
    try {
      const shouldRefresh =
        trigger === 'api_quota_error' || trigger === 'manual_failover';
      const [store, allQuota, accountsSnap, runtimesSnap] = await Promise.all([
        readQuotaFailoverStore(paths),
        this.getAllAccountsQuota({ refresh: shouldRefresh }).catch(() =>
          this.getAllAccountsQuota({ refresh: false }),
        ),
        this.accountManager.getSnapshot(shouldRefresh),
        this.runtimeBroker.getSnapshot(shouldRefresh),
      ]);

      const plan = evaluateFailoverCandidates({
        allQuota,
        accountsSnap,
        runtimesSnap,
        policy: store.policy,
        trigger,
        explicitTargetKey: options.targetKey,
      });
      const currentSnapshot = buildQuotaFailoverSnapshot(store, plan);

      if (!store.policy.enabled && !(trigger === 'manual_failover' && force)) {
        return {
          ok: false,
          switched: false,
          actionTaken: 'skipped',
          mode: 'runtime_auto',
          message: '자동 계정 전환 기능이 비활성화되어 있습니다.',
          event: null,
          snapshot: currentSnapshot,
        };
      }

      if (
        trigger === 'threshold_low' &&
        !force &&
        !plan.isBelowThreshold
      ) {
        return {
          ok: true,
          switched: false,
          actionTaken: 'skipped',
          mode: 'runtime_auto',
          message: `현재 잔여량(${plan.activeRemainingPercent ?? '-'}%)이 임계치(${store.policy.thresholdPercent}%)보다 여유 있어 전환하지 않았습니다.`,
          event: null,
          snapshot: currentSnapshot,
        };
      }

      const lastSwitchMs = store.lastSwitchAt ? Date.parse(store.lastSwitchAt) : 0;
      const elapsedSinceLastSwitchSec =
        lastSwitchMs > 0 ? (Date.now() - lastSwitchMs) / 1000 : Infinity;
      const effectiveCooldownSec =
        trigger === 'api_quota_error'
          ? Math.min(15, store.policy.cooldownSeconds)
          : store.policy.cooldownSeconds;

      if (
        !force &&
        trigger !== 'manual_failover' &&
        elapsedSinceLastSwitchSec < effectiveCooldownSec
      ) {
        return {
          ok: true,
          switched: false,
          actionTaken: 'skipped',
          mode: 'runtime_auto',
          message: `쿨다운(${Math.ceil(effectiveCooldownSec - elapsedSinceLastSwitchSec)}초 남음) 중이라 중복 전환을 건너뜁니다.`,
          event: null,
          snapshot: currentSnapshot,
        };
      }

      const allPool = [...plan.autoCandidates, ...plan.chromeCandidates];
      const chosen = options.targetKey
        ? (allPool.find((c) => c.key === options.targetKey) ?? null)
        : (plan.autoCandidates[0] ??
          (trigger === 'manual_failover' || store.policy.chromeFallbackMode !== 'off'
            ? (plan.chromeCandidates[0] ?? null)
            : null));

      if (!chosen) {
        const msg =
          '전환 가능한 여유 계정이 없습니다. 다른 계정을 추가하거나 리셋 시각을 기다려 주세요.';
        const { store: nextStore, record } = await appendQuotaFailoverHistory(paths, {
          trigger,
          reason,
          fromAccountId: plan.activeAccountId,
          fromRuntimeId: plan.activeRuntimeId,
          fromEmail: plan.activeEmail,
          fromRemainingPercent: plan.activeRemainingPercent,
          toAccountId: null,
          toRuntimeId: null,
          toEmail: null,
          toRemainingPercent: null,
          mode: 'notify_recommendation',
          outcome: 'skipped',
          error: options.failedError ?? msg,
        });
        return {
          ok: false,
          switched: false,
          actionTaken: 'skipped',
          mode: 'notify_recommendation',
          message: msg,
          event: record,
          snapshot: buildQuotaFailoverSnapshot(nextStore, plan),
        };
      }

      // Path 1: Zero-Click Isolated Runtime Switch (Worker / Local Primary / Peer)
      if (chosen.switchMechanism === 'runtime_auto' && chosen.runtimeId) {
        try {
          const report = await this.runtimeRouter.switchActiveRuntime(
            chosen.runtimeId,
          );
          if (report.ok) {
            const toEmail = report.targetEmail ?? chosen.email;
            const summary = `토큰 부족 자동 전환 완료: ${
              plan.activeEmail ?? plan.activeRuntimeId ?? '현재 계정'
            }(${plan.activeRemainingPercent ?? '--'}%) -> ${
              toEmail ?? chosen.alias
            }(${chosen.effectiveRemainingPercent ?? '--'}%)`;
            const { store: nextStore, record } = await appendQuotaFailoverHistory(
              paths,
              {
                trigger,
                reason,
                fromAccountId: plan.activeAccountId,
                fromRuntimeId: plan.activeRuntimeId,
                fromEmail: plan.activeEmail,
                fromRemainingPercent: plan.activeRemainingPercent,
                toAccountId: chosen.accountId,
                toRuntimeId: chosen.runtimeId,
                toEmail,
                toRemainingPercent: chosen.effectiveRemainingPercent,
                mode: 'runtime_auto',
                outcome: 'switched',
                retriedPrompt: trigger === 'api_quota_error' && store.policy.retryFailedMessageAfterSwitch,
              },
              { markSwitched: true },
            );
            const postSnap = await this.getQuotaFailoverSnapshot({
              evaluate: false,
              refresh: false,
            }).catch(() => buildQuotaFailoverSnapshot(nextStore, plan));
            await this.emitEvent(
              'account.quota_failover',
              'quota-failover',
              summary,
              {
                outcome: 'switched',
                mode: 'runtime_auto',
                trigger,
                fromEmail: plan.activeEmail,
                fromRemainingPercent: plan.activeRemainingPercent,
                toEmail,
                toRuntimeId: chosen.runtimeId,
                toRemainingPercent: chosen.effectiveRemainingPercent,
                targetKey: chosen.key,
              },
              paths,
            );
            return {
              ok: true,
              switched: true,
              actionTaken: 'switched',
              mode: 'runtime_auto',
              message: summary,
              event: record,
              snapshot: postSnap,
            };
          }

          const errMsg =
            report.errorMessage || `런타임 자동 전환 실패 (${report.errorCode})`;
          const { store: nextStore, record } = await appendQuotaFailoverHistory(
            paths,
            {
              trigger,
              reason,
              fromAccountId: plan.activeAccountId,
              fromRuntimeId: plan.activeRuntimeId,
              fromEmail: plan.activeEmail,
              fromRemainingPercent: plan.activeRemainingPercent,
              toAccountId: chosen.accountId,
              toRuntimeId: chosen.runtimeId,
              toEmail: chosen.email,
              toRemainingPercent: chosen.effectiveRemainingPercent,
              mode: 'runtime_auto',
              outcome: 'failed',
              error: errMsg,
            },
          );
          await this.emitEvent(
            'account.quota_failover',
            'quota-failover',
            `자동 계정 전환 실패: ${errMsg}`,
            {
              outcome: 'failed',
              mode: 'runtime_auto',
              trigger,
              toEmail: chosen.email,
              toRuntimeId: chosen.runtimeId,
              error: errMsg,
            },
            paths,
          );
          return {
            ok: false,
            switched: false,
            actionTaken: 'failed',
            mode: 'runtime_auto',
            message: errMsg,
            event: record,
            snapshot: buildQuotaFailoverSnapshot(nextStore, plan),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const { store: nextStore, record } = await appendQuotaFailoverHistory(
            paths,
            {
              trigger,
              reason,
              fromAccountId: plan.activeAccountId,
              fromRuntimeId: plan.activeRuntimeId,
              fromEmail: plan.activeEmail,
              fromRemainingPercent: plan.activeRemainingPercent,
              toAccountId: chosen.accountId,
              toRuntimeId: chosen.runtimeId,
              toEmail: chosen.email,
              toRemainingPercent: chosen.effectiveRemainingPercent,
              mode: 'runtime_auto',
              outcome: 'failed',
              error: msg,
            },
          );
          return {
            ok: false,
            switched: false,
            actionTaken: 'failed',
            mode: 'runtime_auto',
            message: msg,
            event: record,
            snapshot: buildQuotaFailoverSnapshot(nextStore, plan),
          };
        }
      }

      // Path 2: Isolated API Key / Vertex ADC Automatic Account Switch
      if (chosen.switchMechanism === 'isolated_env' && chosen.accountId) {
        const targetAcc = accountsSnap.accounts.find(
          (a) => a.id === chosen.accountId,
        );
        if (targetAcc) {
          const session = await this.accountManager.startSwitch({
            operation: 'switch',
            targetAccountId: targetAcc.id,
            authMethod: targetAcc.authMethod,
            confirmed: true,
            ignoreConflicts: true,
          });
          const ok = session.state === 'COMPLETED';
          const summary = ok
            ? `토큰 부족으로 격리 프로필 '${targetAcc.alias}'로 자동 전환 완료`
            : `격리 프로필 전환 실패: ${session.errorMessage || session.state}`;
          const { store: nextStore, record } = await appendQuotaFailoverHistory(
            paths,
            {
              trigger,
              reason,
              fromAccountId: plan.activeAccountId,
              fromRuntimeId: plan.activeRuntimeId,
              fromEmail: plan.activeEmail,
              fromRemainingPercent: plan.activeRemainingPercent,
              toAccountId: targetAcc.id,
              toRuntimeId: chosen.runtimeId,
              toEmail: targetAcc.email,
              toRemainingPercent: chosen.effectiveRemainingPercent,
              mode: 'isolated_env',
              outcome: ok ? 'switched' : 'failed',
              error: ok ? null : session.errorMessage ?? session.state,
            },
            ok ? { markSwitched: true } : undefined,
          );
          const postSnap = ok
            ? await this.getQuotaFailoverSnapshot({
                evaluate: false,
                refresh: false,
              }).catch(() => buildQuotaFailoverSnapshot(nextStore, plan))
            : buildQuotaFailoverSnapshot(nextStore, plan);
          await this.emitEvent(
            'account.quota_failover',
            'quota-failover',
            summary,
            {
              outcome: ok ? 'switched' : 'failed',
              mode: 'isolated_env',
              trigger,
              toAccountId: targetAcc.id,
              toAlias: targetAcc.alias,
            },
            paths,
          );
          return {
            ok,
            switched: ok,
            actionTaken: ok ? 'switched' : 'failed',
            mode: 'isolated_env',
            message: summary,
            event: record,
            snapshot: postSnap,
          };
        }
      }

      // Path 3: Chrome / Local Browser Profile Fallback
      const shouldLaunchChrome =
        trigger === 'manual_failover' ||
        store.policy.chromeFallbackMode === 'launch_chrome';

      if (shouldLaunchChrome) {
        const session = await this.accountManager.startSwitch({
          operation: 'switch',
          targetAccountId: chosen.accountId ?? undefined,
          authMethod: 'oauth-personal',
          expectedEmail: chosen.email ?? undefined,
          switchMode: 'browser-semi-auto',
          browserProfileId: chosen.browserProfileId ?? undefined,
          confirmed: true,
          ignoreConflicts: true,
        });
        const isDone = session.state === 'COMPLETED';
        const outcome: QuotaFailoverExecuteResult['actionTaken'] = isDone
          ? 'switched'
          : session.state === 'FAILED' || session.state === 'CANCELLED'
            ? 'failed'
            : 'pending_user_action';
        const summary = isDone
          ? `여유 계정 '${chosen.alias}'(${chosen.effectiveRemainingPercent ?? '--'}%) 전환 완료`
          : outcome === 'pending_user_action'
            ? `할당량 부족 — '${chosen.alias}'(${chosen.effectiveRemainingPercent ?? '--'}%) Chrome 창에서 '계속' 클릭 대기 중`
            : `Chrome 전환 실패: ${session.errorMessage || session.state}`;
        const { store: nextStore, record } = await appendQuotaFailoverHistory(
          paths,
          {
            trigger,
            reason,
            fromAccountId: plan.activeAccountId,
            fromRuntimeId: plan.activeRuntimeId,
            fromEmail: plan.activeEmail,
            fromRemainingPercent: plan.activeRemainingPercent,
            toAccountId: chosen.accountId,
            toRuntimeId: null,
            toEmail: chosen.email,
            toRemainingPercent: chosen.effectiveRemainingPercent,
            mode: 'chrome_handoff',
            outcome,
            error: outcome === 'failed' ? session.errorMessage ?? session.state : null,
          },
          isDone
            ? { markSwitched: true }
            : {
                recommendationKey: `${plan.activeRuntimeId ?? 'local'}:${plan.activeEmail ?? ''}=>${chosen.key}`,
              },
        );
        await this.emitEvent(
          'account.quota_failover',
          'quota-failover',
          summary,
          {
            outcome,
            mode: 'chrome_handoff',
            trigger,
            actionRequired: outcome === 'pending_user_action',
            toEmail: chosen.email,
            toAlias: chosen.alias,
            toRemainingPercent: chosen.effectiveRemainingPercent,
            targetKey: chosen.key,
          },
          paths,
        );
        return {
          ok: outcome !== 'failed',
          switched: isDone,
          actionTaken: outcome,
          mode: 'chrome_handoff',
          message: summary,
          event: record,
          snapshot: buildQuotaFailoverSnapshot(nextStore, plan),
        };
      }

      // Chrome notify-only recommendation (deduplicated per cooldown window)
      const recKey = `${plan.activeRuntimeId ?? 'local'}:${plan.activeEmail ?? ''}=>${chosen.key}`;
      const lastRecMs = store.lastNotifiedRecommendationAt
        ? Date.parse(store.lastNotifiedRecommendationAt)
        : 0;
      if (
        !force &&
        store.lastNotifiedRecommendationKey === recKey &&
        lastRecMs > 0 &&
        Date.now() - lastRecMs < store.policy.cooldownSeconds * 1000
      ) {
        return {
          ok: true,
          switched: false,
          actionTaken: 'skipped',
          mode: 'notify_recommendation',
          message: '동일한 여유 계정 전환 권장 알림을 이미 전송했습니다.',
          event: null,
          snapshot: currentSnapshot,
        };
      }

      const recSummary = `할당량 부족 (${plan.activeRemainingPercent ?? '--'}%) · 여유 계정 '${chosen.alias}'(${chosen.effectiveRemainingPercent ?? '--'}%)으로 전환할 수 있습니다.`;
      const { store: recStore, record } = await appendQuotaFailoverHistory(
        paths,
        {
          trigger,
          reason,
          fromAccountId: plan.activeAccountId,
          fromRuntimeId: plan.activeRuntimeId,
          fromEmail: plan.activeEmail,
          fromRemainingPercent: plan.activeRemainingPercent,
          toAccountId: chosen.accountId,
          toRuntimeId: null,
          toEmail: chosen.email,
          toRemainingPercent: chosen.effectiveRemainingPercent,
          mode: 'notify_recommendation',
          outcome: 'recommended',
        },
        { recommendationKey: recKey },
      );
      await this.emitEvent(
        'account.quota_failover',
        'quota-failover',
        recSummary,
        {
          outcome: 'recommended',
          mode: 'notify_recommendation',
          notifyOnly: true,
          trigger,
          fromEmail: plan.activeEmail,
          fromRemainingPercent: plan.activeRemainingPercent,
          toEmail: chosen.email,
          toAlias: chosen.alias,
          toRemainingPercent: chosen.effectiveRemainingPercent,
          targetKey: chosen.key,
          accountId: chosen.accountId,
          browserProfileId: chosen.browserProfileId,
        },
        paths,
      );
      return {
        ok: true,
        switched: false,
        actionTaken: 'recommended',
        mode: 'notify_recommendation',
        message: recSummary,
        event: record,
        snapshot: buildQuotaFailoverSnapshot(recStore, plan),
      };
    } finally {
      this.quotaFailoverInFlight = false;
    }
  }

  private async monitorQuotaFailoverSweep(
    options: { forceEval?: boolean; allowRefresh?: boolean } = {},
  ): Promise<void> {
    if (this.disposed || this.quotaFailoverInFlight) return;
    const now = Date.now();
    if (!options.forceEval && now - this.lastQuotaMonitorAt < 40_000) {
      return;
    }
    this.lastQuotaMonitorAt = now;

    const run = (async () => {
      const paths = await this.getPaths();
      if (this.disposed) return;
      const store = await readQuotaFailoverStore(paths).catch(() => null);
      if (!store?.policy.enabled || this.disposed) return;

      const doRefresh =
        Boolean(options.allowRefresh) &&
        now - this.lastQuotaMonitorForceAt >= 90_000;
      if (doRefresh) {
        this.lastQuotaMonitorForceAt = now;
      }

      const [allQuota, accountsSnap, runtimesSnap] = await Promise.all([
        this.getAllAccountsQuota({ refresh: doRefresh }),
        this.accountManager.getSnapshot(false),
        this.runtimeBroker.getSnapshot(false),
      ]);
      if (this.disposed) return;

      const plan = evaluateFailoverCandidates({
        allQuota,
        accountsSnap,
        runtimesSnap,
        policy: store.policy,
        trigger: 'threshold_low',
      });

      if (
        !this.disposed &&
        plan.isBelowThreshold &&
        (plan.autoCandidates.length > 0 ||
          (store.policy.chromeFallbackMode !== 'off' &&
            plan.chromeCandidates.length > 0))
      ) {
        await this.executeQuotaFailover({
          trigger: 'threshold_low',
          reason: `주기 감시 중 잔여 할당량(${plan.activeRemainingPercent ?? '-'}%) 임계치(${store.policy.thresholdPercent}%) 이하 감지`,
        }).catch(() => undefined);
      }
    })();

    this.activeQuotaSweepPromise = run;
    try {
      await run;
    } finally {
      if (this.activeQuotaSweepPromise === run) {
        this.activeQuotaSweepPromise = null;
      }
    }
  }

  // --- Runtime Broker & Multi-Runtime Router ---

  async getLocalWorkerIdentity(): Promise<RuntimeWorkerIdentity> {
    return this.runtimeBroker.buildLocalWorkerIdentity();
  }

  async getRuntimesSnapshot(probeAll = false): Promise<RuntimeBrokerSnapshot> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<RuntimeBrokerSnapshot>(
        paths,
        'GET',
        `/api/v1/runtimes?probe=${probeAll ? 'true' : 'false'}`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.runtimeBroker.getSnapshot(probeAll);
  }

  async probeRuntime(runtimeId: string): Promise<RuntimeDescriptor> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<RuntimeDescriptor>(
        paths,
        'POST',
        `/api/v1/runtimes/${encodeURIComponent(runtimeId)}/probe`,
        {},
        15_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.runtimeBroker.probeRuntime(runtimeId);
  }

  async registerRuntime(input: {
    alias: string;
    driver: RuntimeIsolationDriver;
    expectedEmail?: string;
    peerUrl?: string;
    peerToken?: string;
    envVarRef?: string;
    osUser?: string;
    hostname?: string;
    gcpProject?: string;
    gcpLocation?: string;
    workspaceDir?: string;
  }): Promise<RuntimeDescriptor> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<RuntimeDescriptor>(
        paths,
        'POST',
        '/api/v1/runtimes',
        input,
        15_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.runtimeBroker.registerRuntime(input);
  }

  async startRuntime(runtimeId: string): Promise<RuntimeDescriptor> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<RuntimeDescriptor>(
        paths,
        'POST',
        `/api/v1/runtimes/${encodeURIComponent(runtimeId)}/start`,
        {},
        20_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.runtimeBroker.startRuntime(runtimeId);
  }

  async stopRuntime(runtimeId: string): Promise<RuntimeDescriptor> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<RuntimeDescriptor>(
        paths,
        'POST',
        `/api/v1/runtimes/${encodeURIComponent(runtimeId)}/stop`,
        {},
        15_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.runtimeBroker.stopRuntime(runtimeId);
  }

  async deleteRuntime(
    runtimeId: string,
  ): Promise<{ deletedRuntimeId: string }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{ deletedRuntimeId: string }>(
        paths,
        'DELETE',
        `/api/v1/runtimes/${encodeURIComponent(runtimeId)}`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.runtimeBroker.deleteRuntime(runtimeId);
  }

  async switchActiveRuntime(
    targetRuntimeId: string,
  ): Promise<AutoSwitchExecutionReport> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<AutoSwitchExecutionReport>(
        paths,
        'POST',
        '/api/v1/runtimes/switch',
        { targetRuntimeId },
        25_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.runtimeRouter.switchActiveRuntime(targetRuntimeId);
  }

  // --- Self-Worker Telemetry, Headless Prompt & Official OAuth Endpoints ---

  async getSelfWorkerTelemetry(
    coordinatorVersion?: string,
  ): Promise<WorkerTelemetrySnapshot> {
    const paths = await this.getPaths();
    return collectSelfWorkerTelemetry(paths, coordinatorVersion);
  }

  async verifySelfWorkerModel(input?: {
    prompt?: string;
    model?: string;
  }): Promise<WorkerVerifyModelResult> {
    const paths = await this.getPaths();
    return verifySelfWorkerModel(paths, this.api, input);
  }

  async runHeadlessPrompt(input: {
    prompt: string;
    model?: string;
    timeoutMs?: number;
  }) {
    const paths = await this.getPaths();
    return runAgyHeadlessPrompt(paths, input);
  }

  async startSelfWorkerAuthLogin(
    workerId?: string,
  ): Promise<WorkerAuthLoginSession> {
    const paths = await this.getPaths();
    return this.selfOAuthLogin.start(paths, workerId);
  }

  getSelfWorkerAuthStatus(workerId?: string): WorkerAuthLoginSession {
    return this.selfOAuthLogin.getStatus(workerId);
  }

  async submitSelfWorkerAuthCode(input: {
    workerId?: string;
    input: string;
  }): Promise<WorkerAuthLoginSession> {
    const ok = this.selfOAuthLogin.submitCode(input.input);
    const status = this.selfOAuthLogin.getStatus(input.workerId);
    if (!ok) {
      throw new Error('현재 대기 중인 OAuth 로그인 입력 프로세스가 없습니다.');
    }
    return status;
  }

  // --- Coordinator Automatic Worker Provisioning & Lifecycle ---

  async getHostProvisioningDiagnostics(
    forceRefresh = false,
  ): Promise<HostProvisioningDiagnostics> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<HostProvisioningDiagnostics>(
        paths,
        'GET',
        `/api/v1/workers/diagnostics?refresh=${forceRefresh ? '1' : '0'}`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.getDiagnostics(forceRefresh);
  }

  async getWorkersSnapshot(
    refreshDiagnostics = false,
  ): Promise<WorkerLifecycleSnapshot> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<WorkerLifecycleSnapshot>(
        paths,
        'GET',
        `/api/v1/workers?refresh=${refreshDiagnostics ? '1' : '0'}`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.getSnapshot(refreshDiagnostics);
  }

  async provisionWorker(input: {
    alias: string;
    envType: WorkerEnvironmentType;
    targetOsUser?: string;
    targetDistroOrHost?: string;
    peerToken?: string;
    expectedEmail?: string;
    envVarRef?: string;
    gcpProject?: string;
    gcpLocation?: string;
    autoStartAtBoot?: boolean;
    lazyStart?: boolean;
    idleTimeoutMinutes?: number;
    launchUac?: boolean;
  }): Promise<ManagedWorkerRecord> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<ManagedWorkerRecord>(
        paths,
        'POST',
        '/api/v1/workers/provision',
        input,
        25_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.provisionWorker(input);
  }

  async launchWorkerElevation(workerId: string): Promise<{
    launched: boolean;
    message: string;
    scriptPath: string | null;
  }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{
        launched: boolean;
        message: string;
        scriptPath: string | null;
      }>(
        paths,
        'POST',
        `/api/v1/workers/${encodeURIComponent(workerId)}/launch-elevation`,
        {},
        15_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.launchWorkerElevation(workerId);
  }

  async checkWorkerActivation(workerId: string): Promise<ManagedWorkerRecord> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<ManagedWorkerRecord>(
        paths,
        'POST',
        `/api/v1/workers/${encodeURIComponent(workerId)}/check-activation`,
        {},
        15_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.checkWorkerActivation(workerId);
  }

  async startWorkerAuth(workerId: string): Promise<WorkerAuthLoginSession> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<WorkerAuthLoginSession>(
        paths,
        'POST',
        `/api/v1/workers/${encodeURIComponent(workerId)}/auth/start`,
        {},
        20_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.startWorkerAuth(workerId);
  }

  async getWorkerAuthStatus(workerId: string): Promise<WorkerAuthLoginSession> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<WorkerAuthLoginSession>(
        paths,
        'GET',
        `/api/v1/workers/${encodeURIComponent(workerId)}/auth/status`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.getWorkerAuthStatus(workerId);
  }

  async submitWorkerAuthCode(
    workerId: string,
    codeInput: string,
  ): Promise<WorkerAuthLoginSession> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<WorkerAuthLoginSession>(
        paths,
        'POST',
        `/api/v1/workers/${encodeURIComponent(workerId)}/auth/submit`,
        { input: codeInput },
        15_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.submitWorkerAuthCode(workerId, codeInput);
  }

  async verifyWorkerAndRegister(
    workerId: string,
    opts?: { model?: string; prompt?: string },
  ): Promise<{
    worker: ManagedWorkerRecord;
    runtime: RuntimeDescriptor | null;
    modelCheck: WorkerVerifyModelResult | null;
  }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{
        worker: ManagedWorkerRecord;
        runtime: RuntimeDescriptor | null;
        modelCheck: WorkerVerifyModelResult | null;
      }>(
        paths,
        'POST',
        `/api/v1/workers/${encodeURIComponent(workerId)}/verify`,
        opts ?? {},
        60_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.verifyWorkerAndRegister(workerId, opts);
  }

  async startManagedWorker(workerId: string): Promise<ManagedWorkerRecord> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<ManagedWorkerRecord>(
        paths,
        'POST',
        `/api/v1/workers/${encodeURIComponent(workerId)}/start`,
        {},
        20_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.startWorker(workerId);
  }

  async stopManagedWorker(
    workerId: string,
    opts?: { force?: boolean },
  ): Promise<ManagedWorkerRecord> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<ManagedWorkerRecord>(
        paths,
        'POST',
        `/api/v1/workers/${encodeURIComponent(workerId)}/stop`,
        opts ?? {},
        20_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.stopWorker(workerId, opts);
  }

  async restartManagedWorker(workerId: string): Promise<ManagedWorkerRecord> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<ManagedWorkerRecord>(
        paths,
        'POST',
        `/api/v1/workers/${encodeURIComponent(workerId)}/restart`,
        {},
        25_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.restartWorker(workerId);
  }

  async syncManagedWorkerVersion(
    workerId: string,
  ): Promise<ManagedWorkerRecord> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<ManagedWorkerRecord>(
        paths,
        'POST',
        `/api/v1/workers/${encodeURIComponent(workerId)}/sync-version`,
        {},
        25_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.syncWorkerVersion(workerId);
  }

  async updateManagedWorkerConfig(
    workerId: string,
    patch: {
      autoStartAtBoot?: boolean;
      lazyStart?: boolean;
      idleTimeoutMinutes?: number;
      expectedEmail?: string;
    },
  ): Promise<ManagedWorkerRecord> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<ManagedWorkerRecord>(
        paths,
        'PATCH',
        `/api/v1/workers/${encodeURIComponent(workerId)}/config`,
        patch,
        15_000,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.updateWorkerConfig(workerId, patch);
  }

  async removeManagedWorker(
    workerId: string,
  ): Promise<{ removedWorkerId: string }> {
    const paths = await this.getPaths();
    if (!this.api.isConfigured() && this.canProxyGateway()) {
      const proxied = await tryProxyGateway<{ removedWorkerId: string }>(
        paths,
        'DELETE',
        `/api/v1/workers/${encodeURIComponent(workerId)}`,
      ).catch(() => null);
      if (proxied) return proxied;
    }
    return this.workerLifecycle.removeWorker(workerId);
  }

  /**
   * Proactively monitors host LAN network interfaces and IDE/CLI session state
   * so mobile/web clients receive seamless updates when IP or Google auth changes.
   */
  async reconcileHostSessionAndNetwork(): Promise<void> {
    if (this.hostSweepInFlight) return;
    this.hostSweepInFlight = true;
    try {
      const paths = await this.getPaths();
      const gw = await getOrCreateGatewayConfig(paths);
      const lanAddresses = this.getLanIpv4Addresses();
      const lanKey = lanAddresses.join(',');
      if (this.lastObservedLanKey !== null && lanKey !== this.lastObservedLanKey) {
        const externalUrl = formatExternalUrl(
          gw.externalHost,
          gw.externalPort ?? DEFAULT_EXTERNAL_PORT,
        );
        await this.emitEvent(
          'gateway.network_updated',
          'host-monitor',
          '호스트 LAN IP 변경 감지 — 접속 경로를 자동 갱신했습니다.',
          {
            port: gw.port,
            externalUrl,
            lanOrigins: lanAddresses.map((ip) => `http://${ip}:${gw.port}`),
          },
          paths,
        ).catch(() => undefined);
      }
      this.lastObservedLanKey = lanKey;

      if (this.api.isConfigured()) {
        const session = await this.accountManager
          .inspectLiveSession(paths)
          .catch(() => null);
        if (session) {
          const nextKey = `${session.lsConnected}::${session.email ?? ''}::${session.hasValidAuth}::${session.expiredDetected}`;
          if (
            this.lastObservedSessionKey !== null &&
            nextKey !== this.lastObservedSessionKey
          ) {
            await this.accountManager
              .syncActiveAccountMetadata(paths, { refreshUsage: false })
              .catch(() => undefined);
            await this.emitEvent(
              'account.auth_state',
              'host-monitor',
              session.email
                ? `활성 세션 상태 변경 감지 (${session.email})`
                : '활성 세션 인증 상태가 변경되었습니다.',
              {
                email: session.email,
                hasValidAuth: session.hasValidAuth,
                expiredDetected: session.expiredDetected,
                lsConnected: session.lsConnected,
              },
              paths,
            ).catch(() => undefined);
          }
          this.lastObservedSessionKey = nextKey;
        }

        const convList = await listConversations(this.api, paths, {
          pageSize: 15,
        }).catch(() => null);
        if (convList?.lsConnected && Array.isArray(convList.conversations)) {
          const nextConvSig = convList.conversations
            .map((c) => `${c.id}:${c.runState}:${c.updateTime}`)
            .join('|');
          for (const c of convList.conversations) {
            const prevRunState = this.lastObservedRunStates.get(c.id);
            if (
              prevRunState === 'RUN_STATE_RUNNING' &&
              c.runState !== 'RUN_STATE_RUNNING'
            ) {
              const title = c.title || c.summary || c.id.slice(0, 8);
              await this.emitEvent(
                'conversation.completed',
                'host-monitor',
                `작업 완료: ${title}`,
                {
                  conversationId: c.id,
                  title,
                  previousRunState: prevRunState,
                  runState: c.runState,
                  completedAt: new Date().toISOString(),
                },
                paths,
              ).catch(() => undefined);
            }
            this.lastObservedRunStates.set(c.id, c.runState);
          }
          if (
            this.lastObservedConvSig !== null &&
            nextConvSig !== this.lastObservedConvSig
          ) {
            const changed = convList.conversations.find(
              (c) =>
                !this.lastObservedConvSig!.includes(
                  `${c.id}:${c.runState}:${c.updateTime}`,
                ),
            );
            await this.emitEvent(
              'conversation.updated',
              'host-monitor',
              changed
                ? `대화 상태 변경 감지: ${changed.title || changed.id.slice(0, 8)}`
                : '대화 목록 변경 감지',
              changed
                ? {
                    conversationId: changed.id,
                    title: changed.title || changed.summary || '',
                    runState: changed.runState,
                  }
                : {},
              paths,
            ).catch(() => undefined);
          }
          this.lastObservedConvSig = nextConvSig;
        }
      }

      await this.monitorQuotaFailoverSweep({ allowRefresh: true }).catch(
        () => undefined,
      );
    } finally {
      this.hostSweepInFlight = false;
    }
  }

  /**
   * Watches ~/.gemini/antigravity/brain for external IDE or subagent writes
   * (transcript.jsonl, task.md, artifacts, images) and pushes live SSE updates.
   */
  async startBrainActivityWatcher(): Promise<void> {
    if (this.brainWatcher) return;
    const paths = await this.getPaths();
    const brainDir = path.join(paths.appDataDir, 'brain');
    if (!(await pathExists(brainDir))) return;

    try {
      const watcher = fsWatch(
        brainDir,
        { recursive: true },
        (_eventType, rawName) => {
          const rel = typeof rawName === 'string' ? rawName : '';
          if (!rel || /\.tmp\b/i.test(rel)) return;
          const parts = rel.split(/[\\/]/).filter(Boolean);
          const cid = parts[0]?.trim();
          if (!cid || !/^[a-zA-Z0-9._-]+$/.test(cid)) return;
          const leaf = parts[parts.length - 1]?.toLowerCase() ?? '';
          const relevant =
            leaf === 'transcript.jsonl' ||
            leaf === 'transcript_full.jsonl' ||
            leaf === 'task.md' ||
            /\.(?:html?|md|png|jpe?g|webp|gif|svg|avif|bmp)$/i.test(leaf);
          if (!relevant) return;

          const existing = this.brainWatchDebounce.get(cid);
          if (existing) clearTimeout(existing);
          const timer = setTimeout(() => {
            this.brainWatchDebounce.delete(cid);
            void (async () => {
              await this.emitEvent(
                'conversation.updated',
                'brain-watcher',
                `대화 실시간 변경 감지: ${cid.slice(0, 8)}`,
                { conversationId: cid, file: rel.replace(/\\/g, '/') },
                paths,
              ).catch(() => undefined);
              if (leaf === 'transcript.jsonl' && !this.api.isConfigured()) {
                try {
                  const txPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
                  const fh = await fs.open(txPath, 'r');
                  try {
                    const st = await fh.stat();
                    const readLen = Math.min(st.size, 8192);
                    if (readLen > 0) {
                      const buf = Buffer.alloc(readLen);
                      await fh.read(buf, 0, readLen, st.size - readLen);
                      const lines = buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim());
                      const lastLine = lines[lines.length - 1];
                      if (lastLine) {
                        const parsed = JSON.parse(lastLine) as {
                          type?: string;
                          step_index?: number;
                          content?: string;
                        };
                        const stepIdx = typeof parsed.step_index === 'number' ? parsed.step_index : -1;
                        if (
                          parsed.type === 'PLANNER_RESPONSE' &&
                          stepIdx > (this.lastCompletedStepByCid.get(cid) ?? -1)
                        ) {
                          this.lastCompletedStepByCid.set(cid, stepIdx);
                          const preview = (parsed.content || '')
                            .replace(/<[^>]+>/g, ' ')
                            .replace(/\s+/g, ' ')
                            .trim()
                            .slice(0, 100);
                          await this.emitEvent(
                            'conversation.completed',
                            'brain-watcher',
                            preview
                              ? `응답 도착: ${preview}`
                              : `작업 응답 도착 (${cid.slice(0, 8)})`,
                            {
                              conversationId: cid,
                              preview,
                              stepIndex: stepIdx,
                              completedAt: new Date().toISOString(),
                            },
                            paths,
                          ).catch(() => undefined);
                        }
                      }
                    }
                  } finally {
                    await fh.close();
                  }
                } catch {
                  // Ignore partial transcript reads
                }
              }
              await this.drainConversationQueue(cid).catch(() => undefined);
            })();
          }, 260);
          timer.unref?.();
          this.brainWatchDebounce.set(cid, timer);
        },
      );
      watcher.on('error', () => {
        // Ignore transient OS watch errors cleanly
      });
      watcher.unref?.();
      this.brainWatcher = watcher;
    } catch {
      // Platforms without recursive fs.watch gracefully rely on sweep + client polling
    }
  }

  startRuntimeHealthMonitor(intervalMs?: number): void {
    this.runtimeBroker.startHealthMonitor(intervalMs);
    if (process.env.AGY_WORKER_ROLE !== 'worker') {
      this.workerLifecycle.startMonitor(intervalMs ?? 25_000);
    }
    void this.startBrainActivityWatcher().catch(() => undefined);
    if (!this.hostMonitorTimer) {
      const sweepMs = intervalMs ?? 10_000;
      this.hostMonitorTimer = setInterval(() => {
        void this.reconcileHostSessionAndNetwork().catch(() => undefined);
      }, sweepMs);
      this.hostMonitorTimer.unref();
    }
  }

  async shutdownRuntimes(): Promise<void> {
    this.disposed = true;
    if (this.brainWatcher) {
      this.brainWatcher.close();
      this.brainWatcher = null;
    }
    for (const t of this.brainWatchDebounce.values()) {
      clearTimeout(t);
    }
    this.brainWatchDebounce.clear();
    if (this.queueDrainTimer) {
      clearInterval(this.queueDrainTimer);
      this.queueDrainTimer = null;
    }
    if (this.hostMonitorTimer) {
      clearInterval(this.hostMonitorTimer);
      this.hostMonitorTimer = null;
    }
    this.workerLifecycle.stopMonitor();
    this.selfOAuthLogin.stop();
    await Promise.allSettled([
      this.activeQuotaSweepPromise ?? Promise.resolve(),
      this.runtimeBroker.shutdown(),
    ]);
  }
}
