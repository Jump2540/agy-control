import type {
  AccountPreferredSwitchMode,
  AccountProfile,
  AccountQuotaData,
  AccountsSystemSnapshot,
  AgyEvent,
  AllAccountsQuotaSummary,
  AuthMethodId,
  AuthSwitchSession,
  AutoSwitchExecutionReport,
  BrowserEngineType,
  BrowserOAuthCapabilityReport,
  BrowserProfileRecord,
  BrowserSwitchHistoryEntry,
  CommandExecutionResult,
  ConversationItem,
  ConversationListResult,
  ConversationTranscriptResult,
  CustomizationsInventory,
  HostProvisioningDiagnostics,
  InstalledBrowserBinary,
  IntegrationsData,
  IsolatedRuntimeStatus,
  ManagedWorkerRecord,
  OrchestrationData,
  ProjectsAndSettingsData,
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
  UsageMetricsData,
  UsageRange,
  WorkerAuthLoginSession,
  WorkerEnvironmentType,
  WorkerLifecycleSnapshot,
  WorkerTelemetrySnapshot,
  WorkerVerifyModelResult,
} from '../shared/types.js';

export interface AgyControlClientOptions {
  baseUrl?: string;
  token: string;
}

/**
 * Lightweight, zero-dependency client SDK for integrating standalone apps,
 * Discord bots, or scripts with AGY Control Gateway.
 */
export class AgyControlClient {
  readonly baseUrl: string;
  private readonly token: string;

  constructor(options: AgyControlClientOptions) {
    this.baseUrl = (options.baseUrl ?? 'http://127.0.0.1:3000').replace(
      /\/+$/,
      '',
    );
    this.token = options.token;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      throw new Error(
        typeof parsed.error === 'string'
          ? parsed.error
          : `Request ${method} ${path} failed (${res.status})`,
      );
    }
    return parsed as T;
  }

  async health(): Promise<{ ok: boolean; service: string; version: string }> {
    const res = await fetch(`${this.baseUrl}/api/v1/health`);
    return (await res.json()) as {
      ok: boolean;
      service: string;
      version: string;
    };
  }

  getOverview(workspaceDir?: string, runtimeId?: string): Promise<SystemOverview> {
    const sp = new URLSearchParams();
    if (workspaceDir) sp.set('workspaceDir', workspaceDir);
    if (runtimeId) sp.set('runtimeId', runtimeId);
    const qs = sp.toString();
    return this.request('GET', `/api/v1/overview${qs ? `?${qs}` : ''}`);
  }

  listConversations(params?: {
    pageSize?: number;
    includeArchived?: boolean;
    projectId?: string;
    runtimeId?: string;
  }): Promise<ConversationListResult> {
    const sp = new URLSearchParams();
    if (params?.pageSize) sp.set('pageSize', String(params.pageSize));
    if (params?.includeArchived) sp.set('includeArchived', 'true');
    if (params?.projectId) sp.set('projectId', params.projectId);
    if (params?.runtimeId) sp.set('runtimeId', params.runtimeId);
    const qs = sp.toString();
    return this.request('GET', `/api/v1/conversations${qs ? `?${qs}` : ''}`);
  }

  createConversation(input: {
    title?: string;
    model?: string;
    tags?: string[];
    projectId?: string;
    prompt?: string;
    runtimeId?: string;
  }): Promise<ConversationItem> {
    return this.request('POST', '/api/v1/conversations', input);
  }

  updateConversation(
    conversationId: string,
    patch: {
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      starred?: boolean;
      tags?: string[];
      runtimeId?: string;
    },
  ): Promise<ConversationItem> {
    return this.request(
      'PATCH',
      `/api/v1/conversations/${encodeURIComponent(conversationId)}`,
      patch,
    );
  }

  getConversationTranscript(
    conversationId: string,
    limit = 120,
    runtimeId?: string,
  ): Promise<ConversationTranscriptResult> {
    const q = runtimeId ? `&runtimeId=${encodeURIComponent(runtimeId)}` : '';
    return this.request(
      'GET',
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/transcript?limit=${limit}${q}`,
    );
  }

  sendConversationMessage(
    conversationId: string,
    message: string,
    options?: {
      model?: string;
      allowContinueFallback?: boolean;
      runtimeId?: string;
    },
  ): Promise<SendConversationMessageResult> {
    return this.request(
      'POST',
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
      { message, ...options },
    );
  }

  listCustomizations(workspaceDir?: string): Promise<CustomizationsInventory> {
    const q = workspaceDir
      ? `?workspaceDir=${encodeURIComponent(workspaceDir)}`
      : '';
    return this.request('GET', `/api/v1/customizations${q}`);
  }

  getOrchestrationData(workspaceDir?: string): Promise<OrchestrationData> {
    const q = workspaceDir
      ? `?workspaceDir=${encodeURIComponent(workspaceDir)}`
      : '';
    return this.request('GET', `/api/v1/orchestration${q}`);
  }

  getProjectsAndSettings(): Promise<ProjectsAndSettingsData> {
    return this.request('GET', '/api/v1/projects');
  }

  getUsageMetrics(
    range: UsageRange = 'all',
    options?: { refreshQuota?: boolean; runtimeId?: string },
  ): Promise<UsageMetricsData> {
    const sp = new URLSearchParams({ range });
    if (options?.refreshQuota) sp.set('refreshQuota', 'true');
    if (options?.runtimeId) sp.set('runtimeId', options.runtimeId);
    return this.request('GET', `/api/v1/usage?${sp.toString()}`);
  }

  getAccountQuota(
    forceRefresh = false,
    runtimeId?: string,
  ): Promise<AccountQuotaData> {
    const sp = new URLSearchParams();
    if (forceRefresh) sp.set('refresh', 'true');
    if (runtimeId) sp.set('runtimeId', runtimeId);
    const qs = sp.toString();
    return this.request('GET', `/api/v1/quota${qs ? `?${qs}` : ''}`);
  }

  getAllAccountsQuota(refresh = false): Promise<AllAccountsQuotaSummary> {
    const qs = refresh ? '?refresh=true' : '';
    return this.request('GET', `/api/v1/quota/accounts${qs}`);
  }

  listModels(runtimeId?: string): Promise<{ models: string[] }> {
    const q = runtimeId ? `?runtimeId=${encodeURIComponent(runtimeId)}` : '';
    return this.request('GET', `/api/v1/models${q}`);
  }

  getWorkerIdentity(): Promise<RuntimeWorkerIdentity> {
    return this.request('GET', '/api/v1/runtime/identity');
  }

  getRuntimesSnapshot(probe = false): Promise<RuntimeBrokerSnapshot> {
    return this.request(
      'GET',
      `/api/v1/runtimes?probe=${probe ? 'true' : 'false'}`,
    );
  }

  registerRuntime(input: {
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
    return this.request('POST', '/api/v1/runtimes', input);
  }

  probeRuntime(runtimeId: string): Promise<RuntimeDescriptor> {
    return this.request(
      'POST',
      `/api/v1/runtimes/${encodeURIComponent(runtimeId)}/probe`,
      {},
    );
  }

  startRuntime(runtimeId: string): Promise<RuntimeDescriptor> {
    return this.request(
      'POST',
      `/api/v1/runtimes/${encodeURIComponent(runtimeId)}/start`,
      {},
    );
  }

  stopRuntime(runtimeId: string): Promise<RuntimeDescriptor> {
    return this.request(
      'POST',
      `/api/v1/runtimes/${encodeURIComponent(runtimeId)}/stop`,
      {},
    );
  }

  deleteRuntime(runtimeId: string): Promise<{ deletedRuntimeId: string }> {
    return this.request(
      'DELETE',
      `/api/v1/runtimes/${encodeURIComponent(runtimeId)}`,
    );
  }

  switchActiveRuntime(
    targetRuntimeId: string,
  ): Promise<AutoSwitchExecutionReport> {
    return this.request('POST', '/api/v1/runtimes/switch', {
      targetRuntimeId,
    });
  }

  getAccountsSnapshot(verifyLive = true): Promise<AccountsSystemSnapshot> {
    return this.request('GET', `/api/v1/accounts?verifyLive=${verifyLive ? 'true' : 'false'}`);
  }

  verifyAccountSession(refreshUsage = true): Promise<AccountsSystemSnapshot> {
    return this.request('POST', '/api/v1/accounts/verify', { refreshUsage });
  }

  getQuotaFailoverSnapshot(
    options: { evaluate?: boolean; refresh?: boolean } = {},
  ): Promise<QuotaFailoverSnapshot> {
    const sp = new URLSearchParams();
    if (options.refresh) sp.set('refresh', 'true');
    if (options.evaluate === false) sp.set('evaluate', 'false');
    const qs = sp.toString();
    return this.request('GET', `/api/v1/accounts/failover${qs ? `?${qs}` : ''}`);
  }

  updateQuotaFailoverPolicy(
    patch: Partial<QuotaFailoverPolicy>,
  ): Promise<QuotaFailoverSnapshot> {
    return this.request('PATCH', '/api/v1/accounts/failover/policy', patch);
  }

  executeQuotaFailover(
    options: {
      trigger?: QuotaFailoverTrigger;
      targetKey?: string;
      force?: boolean;
      reason?: string;
    } = {},
  ): Promise<QuotaFailoverExecuteResult> {
    return this.request('POST', '/api/v1/accounts/failover/execute', options);
  }

  addAccountProfile(input: {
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
    return this.request('POST', '/api/v1/accounts', input);
  }

  updateAccountAlias(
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
    return this.request('PATCH', `/api/v1/accounts/${encodeURIComponent(accountId)}`, patch);
  }

  deleteAccountProfile(accountId: string): Promise<{ deletedId: string }> {
    return this.request('DELETE', `/api/v1/accounts/${encodeURIComponent(accountId)}`);
  }

  startAccountSwitch(input: {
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
    return this.request('POST', '/api/v1/accounts/switch', input);
  }

  submitAccountSwitchCode(input: string): Promise<{ accepted: boolean }> {
    return this.request('POST', '/api/v1/accounts/switch/submit-code', { input });
  }

  getBrowserProfiles(): Promise<{
    installedBrowsers: InstalledBrowserBinary[];
    profiles: BrowserProfileRecord[];
    oauthCapabilities: BrowserOAuthCapabilityReport | null;
    history: BrowserSwitchHistoryEntry[];
  }> {
    return this.request('GET', '/api/v1/accounts/browser-profiles');
  }

  scanBrowserProfiles(): Promise<{
    progId: string | null;
    browsers: InstalledBrowserBinary[];
    profiles: BrowserProfileRecord[];
    oauthCapabilities: BrowserOAuthCapabilityReport;
  }> {
    return this.request('POST', '/api/v1/accounts/browser-profiles/scan', {});
  }

  registerBrowserProfile(input: {
    engine: BrowserEngineType;
    displayName: string;
    profileDirectory: string;
    userDataDir?: string;
    executablePath?: string;
    detectedEmail?: string;
    linkedAccountId?: string;
  }): Promise<BrowserProfileRecord> {
    return this.request('POST', '/api/v1/accounts/browser-profiles', input);
  }

  deleteBrowserProfile(profileId: string): Promise<{ deletedProfileId: string }> {
    return this.request(
      'DELETE',
      `/api/v1/accounts/browser-profiles/${encodeURIComponent(profileId)}`,
    );
  }

  linkAccountBrowserProfile(
    accountId: string,
    browserProfileId: string | null,
    preferredSwitchMode?: AccountPreferredSwitchMode,
  ): Promise<{ accountId: string; browserProfileId: string | null }> {
    return this.request(
      'POST',
      `/api/v1/accounts/${encodeURIComponent(accountId)}/link-browser`,
      { browserProfileId, preferredSwitchMode },
    );
  }

  launchAccountBrowserProfile(
    accountId: string,
    opts?: { browserProfileId?: string; url?: string },
  ): Promise<{ launched: boolean; profileId: string | null; message: string }> {
    return this.request(
      'POST',
      `/api/v1/accounts/${encodeURIComponent(accountId)}/launch-browser`,
      opts ?? {},
    );
  }

  confirmAccountSwitch(options?: {
    sessionId?: string;
    ignoreConflicts?: boolean;
    forceManualLoginWait?: boolean;
  }): Promise<AuthSwitchSession> {
    return this.request('POST', '/api/v1/accounts/switch/confirm', options ?? {});
  }

  cancelAccountSwitch(sessionId?: string): Promise<AuthSwitchSession> {
    return this.request('POST', '/api/v1/accounts/switch/cancel', { sessionId });
  }

  recoverAccountSwitch(
    action: 'recheck' | 'accept_actual' | 'retry_auth' | 'reset',
  ): Promise<AuthSwitchSession> {
    return this.request('POST', '/api/v1/accounts/switch/recover', { action });
  }

  logoutAccount(confirmed = false, ignoreConflicts = false): Promise<AuthSwitchSession> {
    return this.request('POST', '/api/v1/accounts/logout', { confirmed, ignoreConflicts });
  }

  manageIsolatedRuntime(
    accountId: string,
    action: 'start' | 'stop' | 'status',
  ): Promise<{ runtime: IsolatedRuntimeStatus | null; stopped?: boolean }> {
    return this.request(
      'POST',
      `/api/v1/accounts/${encodeURIComponent(accountId)}/runtime`,
      { action },
    );
  }

  getIntegrations(): Promise<IntegrationsData> {
    return this.request('GET', '/api/v1/integrations');
  }

  // --- Worker Provisioning & Lifecycle ---

  getHostProvisioningDiagnostics(
    refresh = false,
  ): Promise<HostProvisioningDiagnostics> {
    return this.request(
      'GET',
      `/api/v1/workers/diagnostics?refresh=${refresh ? '1' : '0'}`,
    );
  }

  listManagedWorkers(refresh = false): Promise<WorkerLifecycleSnapshot> {
    return this.request(
      'GET',
      `/api/v1/workers?refresh=${refresh ? '1' : '0'}`,
    );
  }

  provisionWorker(input: {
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
    return this.request('POST', '/api/v1/workers/provision', input);
  }

  checkWorkerActivation(workerId: string): Promise<ManagedWorkerRecord> {
    return this.request(
      'POST',
      `/api/v1/workers/${encodeURIComponent(workerId)}/check-activation`,
      {},
    );
  }

  startWorkerAuth(workerId: string): Promise<WorkerAuthLoginSession> {
    return this.request(
      'POST',
      `/api/v1/workers/${encodeURIComponent(workerId)}/auth/start`,
      {},
    );
  }

  getWorkerAuthStatus(workerId: string): Promise<WorkerAuthLoginSession> {
    return this.request(
      'GET',
      `/api/v1/workers/${encodeURIComponent(workerId)}/auth/status`,
    );
  }

  verifyWorkerAndRegister(
    workerId: string,
    opts?: { model?: string; prompt?: string },
  ): Promise<{
    worker: ManagedWorkerRecord;
    runtime: RuntimeDescriptor | null;
    modelCheck: WorkerVerifyModelResult | null;
  }> {
    return this.request(
      'POST',
      `/api/v1/workers/${encodeURIComponent(workerId)}/verify`,
      opts ?? {},
    );
  }

  startManagedWorker(workerId: string): Promise<ManagedWorkerRecord> {
    return this.request(
      'POST',
      `/api/v1/workers/${encodeURIComponent(workerId)}/start`,
      {},
    );
  }

  stopManagedWorker(
    workerId: string,
    force = false,
  ): Promise<ManagedWorkerRecord> {
    return this.request(
      'POST',
      `/api/v1/workers/${encodeURIComponent(workerId)}/stop`,
      { force },
    );
  }

  restartManagedWorker(workerId: string): Promise<ManagedWorkerRecord> {
    return this.request(
      'POST',
      `/api/v1/workers/${encodeURIComponent(workerId)}/restart`,
      {},
    );
  }

  removeManagedWorker(workerId: string): Promise<{ removedWorkerId: string }> {
    return this.request(
      'DELETE',
      `/api/v1/workers/${encodeURIComponent(workerId)}`,
    );
  }

  getSelfWorkerTelemetry(): Promise<WorkerTelemetrySnapshot> {
    return this.request('GET', '/api/v1/worker/telemetry');
  }

  executeCommand(
    command: string,
    source = 'sdk',
  ): Promise<CommandExecutionResult> {
    return this.request('POST', '/api/v1/commands', { command, source });
  }

  /**
   * Subscribe to real-time SSE events from AGY Control Gateway.
   * Works in both Node 22+ and browsers via fetch streaming.
   */
  subscribeEvents(
    onEvent: (event: AgyEvent) => void,
    onError?: (err: Error) => void,
  ): () => void {
    const ac = new AbortController();

    void (async () => {
      try {
        const res = await fetch(`${this.baseUrl}/api/v1/events`, {
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'text/event-stream',
          },
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`SSE connection failed (${res.status})`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLines = frame
              .split('\n')
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim());
            if (dataLines.length === 0) continue;
            const raw = dataLines.join('\n');
            try {
              const parsed = JSON.parse(raw) as AgyEvent;
              if (parsed.type && parsed.id) {
                onEvent(parsed);
              }
            } catch {
              // Ignore non-event keepalive/connected frames
            }
          }
        }
      } catch (err) {
        if (!ac.signal.aborted && onError) {
          onError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();

    return () => ac.abort();
  }
}
