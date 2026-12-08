import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AccountProfile,
  AccountQuotaData,
  AgyEventType,
  AuthMethodId,
  AutoSwitchExecutionReport,
  RuntimeArchitectureAudit,
  RuntimeAuthCategory,
  RuntimeBrokerSnapshot,
  RuntimeDescriptor,
  RuntimeIsolationDriver,
  RuntimeWorkerIdentity,
} from '../../shared/types.js';

interface AccountsSystemSnapshotLike {
  activeAccountId: string | null;
  accounts: AccountProfile[];
  activeSession?: {
    lsConnected?: boolean;
    hasValidAuth?: boolean | null;
    expiredDetected?: boolean;
    email?: string | null;
    userTierName?: string | null;
    planName?: string | null;
    error?: string | null;
  };
}
import type { AntigravityApiClient } from '../antigravity-api.js';
import type { AntigravityPaths } from '../paths.js';
import { readJsonFile, sanitizeSlug, writeJsonAtomic } from '../paths.js';
import { maskToken } from '../../integrations/store.js';
import { APP_VERSION } from '../../shared/version.js';
import type { AccountManager } from './account-manager.js';
import {
  normalizeAccountId,
  readAccountsRegistry,
  writeAccountsRegistry,
} from './account-store.js';
import { buildIsolatedEnv, type AcpClientService } from './acp-client.js';
import { listConversations } from './conversations.js';
import {
  getAccountQuota,
  listAgyModels,
  resolveAgyCliBinary,
} from './quota.js';

export const LOCAL_PRIMARY_RUNTIME_ID = 'local-primary';

interface RuntimesRegistryFile {
  runtimes: RuntimeDescriptor[];
}

interface RuntimeSecretsFile {
  peerTokens: Record<string, string>;
}

export interface RuntimeRouterStateFile {
  activeRuntimeId: string;
  conversationBindings: Record<string, string>;
  lastSwitch: AutoSwitchExecutionReport | null;
}

const RUNTIMES_FILE = 'runtimes-registry.json';
const SECRETS_FILE = 'runtime-secrets.json';
const ROUTER_STATE_FILE = 'runtime-router-state.json';
const MAX_AUTO_RESTARTS = 5;

function accountsPath(paths: AntigravityPaths, name: string): string {
  return path.join(paths.pluginDataDir, 'accounts', name);
}

function driverAuthCategory(driver: RuntimeIsolationDriver): RuntimeAuthCategory {
  if (driver === 'isolated-api-key') return 'gemini-api-key';
  if (driver === 'isolated-adc') return 'vertex-adc';
  return 'google-oauth';
}

function driverAuthMethod(
  driver: RuntimeIsolationDriver,
  explicit?: AuthMethodId,
): AuthMethodId {
  if (explicit) return explicit;
  if (driver === 'isolated-api-key') return 'gemini-api-key';
  if (driver === 'isolated-adc') return 'agent-platform';
  return 'oauth-personal';
}

function osKeyringKey(osUser: string | null, hostname: string | null): string | null {
  const u = osUser?.trim().toLowerCase();
  const h = hostname?.trim().toLowerCase();
  if (!u || !h) return null;
  return `${u}@${h}`;
}

/**
 * Coordinates lifecycle, authentication monitoring, crash recovery, and
 * isolation truthfulness verification across multiple Antigravity runtimes.
 */
export class RuntimeBroker {
  private readonly api: AntigravityApiClient;
  private readonly acp: AcpClientService;
  private readonly accountManager: AccountManager;
  private readonly getPathsFn: () => Promise<AntigravityPaths>;
  private readonly emitEventFn: (
    type: AgyEventType,
    summary: string,
    payload?: Record<string, unknown>,
  ) => Promise<void>;

  private healthTimer: NodeJS.Timeout | null = null;
  private readonly desiredRunningIsolated = new Set<string>();
  private readonly pausedPeers = new Set<string>();
  private cachedAudit: RuntimeArchitectureAudit | null = null;
  private cachedLocalModels: string[] = [];
  private localModelsLoaded = false;
  private cachedRunningCount = 0;
  private cachedActiveCount = 0;
  private cachedRunningCountAt = 0;

  constructor(options: {
    api: AntigravityApiClient;
    acp: AcpClientService;
    accountManager: AccountManager;
    getPaths: () => Promise<AntigravityPaths>;
    emitEvent: (
      type: AgyEventType,
      summary: string,
      payload?: Record<string, unknown>,
    ) => Promise<void>;
  }) {
    this.api = options.api;
    this.acp = options.acp;
    this.accountManager = options.accountManager;
    this.getPathsFn = options.getPaths;
    this.emitEventFn = options.emitEvent;
  }

  async readRouterState(paths?: AntigravityPaths): Promise<RuntimeRouterStateFile> {
    const p = paths ?? (await this.getPathsFn());
    const raw = await readJsonFile<Partial<RuntimeRouterStateFile>>(
      accountsPath(p, ROUTER_STATE_FILE),
      {},
    );
    return {
      activeRuntimeId:
        typeof raw.activeRuntimeId === 'string' && raw.activeRuntimeId.trim()
          ? raw.activeRuntimeId.trim()
          : LOCAL_PRIMARY_RUNTIME_ID,
      conversationBindings:
        raw.conversationBindings && typeof raw.conversationBindings === 'object'
          ? raw.conversationBindings
          : {},
      lastSwitch: raw.lastSwitch ?? null,
    };
  }

  async writeRouterState(
    state: RuntimeRouterStateFile,
    paths?: AntigravityPaths,
  ): Promise<void> {
    const p = paths ?? (await this.getPathsFn());
    await writeJsonAtomic(accountsPath(p, ROUTER_STATE_FILE), state);
  }

  private async readSecrets(paths: AntigravityPaths): Promise<RuntimeSecretsFile> {
    const raw = await readJsonFile<Partial<RuntimeSecretsFile>>(
      accountsPath(paths, SECRETS_FILE),
      {},
    );
    return {
      peerTokens:
        raw.peerTokens && typeof raw.peerTokens === 'object' ? raw.peerTokens : {},
    };
  }

  private async writeSecrets(
    paths: AntigravityPaths,
    secrets: RuntimeSecretsFile,
  ): Promise<void> {
    await writeJsonAtomic(accountsPath(paths, SECRETS_FILE), secrets);
  }

  async resolvePeerAuth(
    paths: AntigravityPaths,
    runtime: RuntimeDescriptor,
  ): Promise<{ peerUrl: string; peerToken: string } | null> {
    if (!runtime.peerUrl) return null;
    const secrets = await this.readSecrets(paths);
    const storedToken = secrets.peerTokens[runtime.runtimeId];
    const envToken = runtime.envVarRef
      ? process.env[runtime.envVarRef]?.trim()
      : undefined;
    const token = envToken || storedToken || '';
    if (!token) return null;
    return {
      peerUrl: runtime.peerUrl.replace(/\/+$/, ''),
      peerToken: token,
    };
  }

  async peerFetch<T>(
    paths: AntigravityPaths,
    runtime: RuntimeDescriptor,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    apiPath: string,
    body?: unknown,
    timeoutMs = 10_000,
  ): Promise<T> {
    const auth = await this.resolvePeerAuth(paths, runtime);
    if (!auth) {
      throw new Error(
        `런타임 '${runtime.alias}'의 Peer URL 또는 인증 토큰이 설정되어 있지 않습니다.`,
      );
    }

    const res = await fetch(`${auth.peerUrl}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${auth.peerToken}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new Error(
          `Peer '${runtime.alias}' returned non-JSON (${res.status}) for ${apiPath}`,
        );
      }
    }

    if (!res.ok) {
      const errMsg =
        typeof parsed.error === 'string'
          ? parsed.error
          : `Peer '${runtime.alias}' ${method} ${apiPath} failed (${res.status})`;
      const err = new Error(errMsg);
      if (res.status === 401 || res.status === 403) {
        err.name = 'PeerUnauthorizedError';
      }
      throw err;
    }

    return parsed as T;
  }

  async getArchitectureAudit(forceRefresh = false): Promise<RuntimeArchitectureAudit> {
    if (this.cachedAudit && !forceRefresh) {
      return this.cachedAudit;
    }
    const paths = await this.getPathsFn();
    const caps = await this.accountManager.getCapabilities(forceRefresh);
    const username = os.userInfo().username;
    const audit: RuntimeArchitectureAudit = {
      checkedAt: new Date().toISOString(),
      osEditionHost: `${os.type()} ${os.release()} (${os.arch()})`,
      hostOsUser: `${username}@${os.hostname()}`,
      credentialManagerTarget: 'LegacyGeneric:target=gemini:antigravity',
      cliVersion: caps.agyVersion,
      supportsInProcessMultiOAuth: false,
      supportsStandaloneHeadlessLsOAuth: false,
      standaloneHeadlessLsFinding:
        '실측 검증: language_server --standalone --headless는 interactive auth를 거부합니다 (failed_precondition: only supported in antigravity-hub mode; GetUserStatus 401 UNAUTHENTICATED). 같은 OS 사용자의 --gemini-dir 분리는 LegacyGeneric:target=gemini:antigravity 단일 키링을 공유합니다.',
      supportsOsUserIsolation: true,
      supportsVmPeerIsolation: true,
      supportsApiKeyAndAdcIsolation: true,
      policyNotes: [
        '공식 다중 OAuth 프로필 전환 API 없음 -> 동일 OS 사용자 내 OAuth 자동 전환 미지원',
        'OS 사용자/WSL2/VM/원격 호스트별 독립 AGY Control Worker 연결 시 무인증·무로그아웃 즉시 전환 가능',
        'OAuth 토큰 추출·키링 복제·할당량 회피 목적 자동 순환 금지',
      ],
    };
    this.cachedAudit = audit;
    void paths;
    return audit;
  }

  /**
   * Builds live local worker identity served by `GET /api/v1/runtime/identity`
   * so any Peer or Broker can verify real OS user & host isolation without trusting hints.
   */
  async buildLocalWorkerIdentity(): Promise<RuntimeWorkerIdentity> {
    const paths = await this.getPathsFn();
    const snap = await this.accountManager.getSnapshot(true);
    const activeProfile = snap.accounts.find((a) => a.id === snap.activeAccountId);
    const convs = await listConversations(this.api, paths, {
      pageSize: 100,
      includeArchived: false,
    }).catch(() => ({ conversations: [] as Array<{ runState: string }> }));

    const runningCount = (convs.conversations ?? []).filter(
      (c) => c.runState === 'RUN_STATE_RUNNING',
    ).length;

    let hasValidAuth = snap.activeSession.hasValidAuth;
    let authExpired = snap.activeSession.expiredDetected;
    let userTierName = snap.activeSession.userTierName;
    let planName = snap.activeSession.planName;
    let cliModels = activeProfile?.availableModels?.length
      ? activeProfile.availableModels
      : await listAgyModels(paths).catch(() => []);

    // When Antigravity GUI LS is not running (e.g., headless OS-user / WSL2 / SSH Worker),
    // verify real auth validity via official `agy usage --json` + `agy acp session/new`.
    if (!snap.activeSession.lsConnected) {
      const cliBin = await resolveAgyCliBinary(paths);
      if (cliBin) {
        const [quotaRes, acpProbe] = await Promise.all([
          getAccountQuota(paths, { forceRefresh: true }).catch(() => null),
          this.acp.probeModelsAndTier(paths).catch(() => null),
        ]);
        const errText = `${quotaRes?.error ?? ''} ${acpProbe?.error ?? ''}`.toLowerCase();
        if (acpProbe && acpProbe.models.length > 0 && quotaRes?.available) {
          hasValidAuth = true;
          authExpired = false;
          userTierName = acpProbe.tierName ?? quotaRes.planTier ?? userTierName;
          planName = acpProbe.tierName ?? quotaRes.planTier ?? planName;
          cliModels = acpProbe.models;
        } else if (
          errText.includes('unauthenticated') ||
          errText.includes('expired') ||
          errText.includes('login') ||
          errText.includes('unauthorized') ||
          errText.includes('401')
        ) {
          hasValidAuth = false;
          authExpired = errText.includes('expired');
        }
      }
    }

    return {
      workerId: `worker-${os.hostname()}-${os.userInfo().username}`.toLowerCase(),
      service: 'agy-control-runtime-worker',
      version: APP_VERSION,
      osUser: os.userInfo().username,
      hostname: os.hostname(),
      platform: os.platform(),
      geminiDir: paths.geminiDir,
      appDataDir: paths.appDataDir,
      lsConnected: snap.activeSession.lsConnected,
      hasValidAuth,
      authExpired,
      verifiedEmail: snap.activeSession.email,
      userTierName,
      planName,
      authMethod: activeProfile?.authMethod ?? 'oauth-personal',
      availableModels: cliModels,
      runningConversationsCount: runningCount,
      checkedAt: new Date().toISOString(),
    };
  }

  private async readPersistedRuntimes(
    paths: AntigravityPaths,
  ): Promise<RuntimeDescriptor[]> {
    const raw = await readJsonFile<RuntimesRegistryFile>(
      accountsPath(paths, RUNTIMES_FILE),
      { runtimes: [] },
    );
    return Array.isArray(raw.runtimes) ? raw.runtimes : [];
  }

  private async writePersistedRuntimes(
    paths: AntigravityPaths,
    runtimes: RuntimeDescriptor[],
  ): Promise<void> {
    await writeJsonAtomic(accountsPath(paths, RUNTIMES_FILE), { runtimes });
  }

  /**
   * Lightweight target lookup for read routes — resolves active/bound/requested
   * runtime descriptor from router-state & persisted registry without spawning LS/CLI probes.
   */
  async resolveFastRouting(options?: {
    runtimeId?: string;
    conversationId?: string;
    enforceAffinity?: boolean;
  }): Promise<{
    runtime: RuntimeDescriptor;
    boundRuntimeId: string | null;
  }> {
    const paths = await this.getPathsFn();
    const [state, list, reg] = await Promise.all([
      this.readRouterState(paths),
      this.readPersistedRuntimes(paths),
      readAccountsRegistry(paths),
    ]);
    const boundId = options?.conversationId
      ? state.conversationBindings[options.conversationId] ?? null
      : null;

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

    const chosenId =
      options?.runtimeId?.trim() || boundId || state.activeRuntimeId;
    const matched = list.find((r) => r.runtimeId === chosenId);
    if (matched) {
      return { runtime: matched, boundRuntimeId: boundId };
    }

    const activeProfile = reg.accounts.find((a) => a.id === reg.activeAccountId);
    const now = new Date().toISOString();
    const localDescriptor: RuntimeDescriptor = {
      runtimeId: LOCAL_PRIMARY_RUNTIME_ID,
      accountId: reg.activeAccountId ?? 'local-primary',
      alias: activeProfile?.alias || '로컬 기본 Antigravity',
      driver: 'local-host-oauth',
      authCategory: 'google-oauth',
      authMethod: activeProfile?.authMethod ?? 'oauth-personal',
      status: 'online',
      supportsAutoSwitch: true,
      autoSwitchReason: '기본 로컬 런타임',
      independenceLevel: 'storage-only-shared-auth',
      isPrimaryLocal: true,
      isActive: state.activeRuntimeId === LOCAL_PRIMARY_RUNTIME_ID,
      osUser: os.userInfo().username,
      hostname: os.hostname(),
      platform: os.platform(),
      workerId: `local-${os.hostname()}-${os.userInfo().username}`.toLowerCase(),
      peerUrl: null,
      tokenPreview: null,
      envVarRef: null,
      adcCredentialsPath: null,
      gcpProject: null,
      gcpLocation: null,
      geminiDir: paths.geminiDir,
      appDataDir: paths.appDataDir,
      verifiedEmail: activeProfile?.email ?? null,
      expectedEmail: activeProfile?.email ?? null,
      userTierName: activeProfile?.userTierName ?? null,
      planName: activeProfile?.planName ?? null,
      hasValidAuth: true,
      authExpired: false,
      lsConnected: this.api.isConfigured(),
      acpConnected: true,
      availableModels:
        activeProfile?.availableModels?.length
          ? activeProfile.availableModels
          : this.cachedLocalModels,
      quotaSnapshot: activeProfile?.quotaSnapshot ?? null,
      runningConversationsCount: this.cachedRunningCount,
      activeConversationsCount: Math.max(
        this.cachedActiveCount,
        Object.values(state.conversationBindings).filter(
          (rid) => rid === LOCAL_PRIMARY_RUNTIME_ID,
        ).length,
      ),
      pid: process.pid,
      restartCount: 0,
      autoRestartEnabled: false,
      lastHeartbeatAt: now,
      lastVerifiedAt: now,
      errorMessage: null,
      createdAt: activeProfile?.createdAt ?? now,
      updatedAt: now,
    };
    return { runtime: localDescriptor, boundRuntimeId: boundId };
  }

  /**
   * Computes local-primary descriptor from live local host state.
   */
  private async buildLocalPrimaryDescriptor(
    paths: AntigravityPaths,
    activeRuntimeId: string,
    bindings: Record<string, string>,
    verifyLocalLive = false,
  ): Promise<RuntimeDescriptor> {
    const now = new Date().toISOString();
    const accSnap = await this.accountManager.getSnapshot(verifyLocalLive);
    const s = accSnap.activeSession;
    const activeProfile = accSnap.accounts.find((a) => a.id === accSnap.activeAccountId);

    let runningConversationsCount = this.cachedRunningCount;
    let activeConversationsBaseCount = this.cachedActiveCount;
    if (verifyLocalLive) {
      const convs = await listConversations(this.api, paths, {
        pageSize: 100,
        includeArchived: false,
      }).catch(() => ({ conversations: [] }));
      runningConversationsCount = (convs.conversations ?? []).filter(
        (c) => c.runState === 'RUN_STATE_RUNNING',
      ).length;
      activeConversationsBaseCount = convs.conversations?.length ?? 0;
      this.cachedRunningCount = runningConversationsCount;
      this.cachedActiveCount = activeConversationsBaseCount;
      this.cachedRunningCountAt = Date.now();
    }

    const status =
      s.expiredDetected
        ? 'auth_expired'
        : s.hasValidAuth === true
          ? 'online'
          : s.hasValidAuth === false
            ? 'unauthenticated'
            : s.lsConnected
              ? 'unauthenticated'
              : accSnap.capabilities.acpSupported
                ? 'online'
                : 'unreachable';

    if (activeProfile?.availableModels?.length) {
      this.cachedLocalModels = activeProfile.availableModels;
      this.localModelsLoaded = true;
    } else if (verifyLocalLive || !this.localModelsLoaded) {
      this.cachedLocalModels = await listAgyModels(paths).catch(() => []);
      this.localModelsLoaded = true;
    }
    const models = this.cachedLocalModels;

    return {
      runtimeId: LOCAL_PRIMARY_RUNTIME_ID,
      accountId: accSnap.activeAccountId ?? 'local-primary',
      alias: activeProfile?.alias || s.email || '로컬 기본 Antigravity',
      driver: 'local-host-oauth',
      authCategory: 'google-oauth',
      authMethod: activeProfile?.authMethod ?? 'oauth-personal',
      status,
      supportsAutoSwitch: Boolean(s.hasValidAuth),
      autoSwitchReason: s.hasValidAuth
        ? '기본 로컬 런타임(OS 사용자 키링) — 독립 Peer와 상호 즉시 전환 가능'
        : '현재 로컬 런타임 미인증/만료 상태',
      independenceLevel: 'storage-only-shared-auth',
      isPrimaryLocal: true,
      isActive: activeRuntimeId === LOCAL_PRIMARY_RUNTIME_ID,
      osUser: os.userInfo().username,
      hostname: os.hostname(),
      platform: os.platform(),
      workerId: `local-${os.hostname()}-${os.userInfo().username}`.toLowerCase(),
      peerUrl: null,
      tokenPreview: null,
      envVarRef: null,
      adcCredentialsPath: null,
      gcpProject: null,
      gcpLocation: null,
      geminiDir: paths.geminiDir,
      appDataDir: paths.appDataDir,
      verifiedEmail: s.email,
      expectedEmail: activeProfile?.email ?? null,
      userTierName: s.userTierName,
      planName: s.planName,
      hasValidAuth: s.hasValidAuth,
      authExpired: s.expiredDetected,
      lsConnected: s.lsConnected,
      acpConnected: accSnap.capabilities.acpSupported,
      availableModels: models,
      quotaSnapshot: activeProfile?.quotaSnapshot ?? null,
      runningConversationsCount,
      activeConversationsCount: Math.max(
        activeConversationsBaseCount,
        Object.values(bindings).filter((rid) => rid === LOCAL_PRIMARY_RUNTIME_ID).length,
      ),
      pid: process.pid,
      restartCount: 0,
      autoRestartEnabled: false,
      lastHeartbeatAt: now,
      lastVerifiedAt: s.hasValidAuth ? now : activeProfile?.lastVerifiedAt ?? null,
      errorMessage: s.error ?? null,
      createdAt: activeProfile?.createdAt ?? now,
      updatedAt: now,
    };
  }

  /**
   * Re-evaluates truthful `supportsAutoSwitch` across ALL OAuth and non-OAuth runtimes.
   * Ensures shared-OS-user OAuth profiles NEVER claim independent automatic switching.
   */
  private applyTruthfulEligibility(
    allRuntimes: RuntimeDescriptor[],
    activeRuntimeId: string,
  ): RuntimeDescriptor[] {
    const oauthKeyCounts = new Map<string, number>();
    for (const rt of allRuntimes) {
      if (rt.authCategory !== 'google-oauth') continue;
      const key = osKeyringKey(rt.osUser, rt.hostname);
      if (key) {
        oauthKeyCounts.set(key, (oauthKeyCounts.get(key) ?? 0) + 1);
      }
    }

    return allRuntimes.map((rt) => {
      const updated = { ...rt, isActive: rt.runtimeId === activeRuntimeId };

      if (updated.authCategory === 'gemini-api-key' || updated.authCategory === 'vertex-adc') {
        const hasCred =
          updated.driver === 'isolated-api-key'
            ? Boolean(updated.envVarRef && process.env[updated.envVarRef]?.trim())
            : Boolean(
                updated.gcpProject ||
                  (updated.envVarRef && process.env[updated.envVarRef]?.trim()) ||
                  process.env.GOOGLE_APPLICATION_CREDENTIALS,
              );
        updated.supportsAutoSwitch = hasCred && updated.status !== 'auth_expired';
        updated.autoSwitchReason = hasCred
          ? `독립 프로세스 (${updated.authCategory === 'gemini-api-key' ? 'API Key' : 'Vertex ADC'}) — 무로그인 즉시 전환 가능`
          : `자격 증명 환경 변수(${updated.envVarRef ?? 'GEMINI_API_KEY / ADC'}) 미설정`;
        return updated;
      }

      // Google OAuth runtimes: enforce strict OS/VM credential isolation
      if (
        updated.status === 'stopped' &&
        (updated.driver === 'os-user-worker' || updated.driver === 'vm-peer-worker')
      ) {
        updated.supportsAutoSwitch = false;
        updated.autoSwitchReason = '사용자에 의해 중지됨 (필요 시 자동 시작 또는 시작 버튼으로 재연결)';
        return updated;
      }
      if (updated.status === 'unreachable') {
        updated.supportsAutoSwitch = false;
        updated.autoSwitchReason = updated.errorMessage || 'Worker 런타임 연결 끊김 (오프라인)';
        return updated;
      }
      if (updated.status === 'auth_expired' || updated.hasValidAuth === false) {
        updated.supportsAutoSwitch = false;
        updated.autoSwitchReason = '이 런타임의 Google OAuth 인증 만료 — 이 런타임만 재인증 필요';
        return updated;
      }
      if (updated.status === 'unauthenticated' || updated.hasValidAuth !== true) {
        updated.supportsAutoSwitch = false;
        updated.autoSwitchReason = '최초 Google OAuth 로그인이 완료되지 않음';
        return updated;
      }

      const key = osKeyringKey(updated.osUser, updated.hostname);
      if (!key) {
        updated.supportsAutoSwitch = false;
        updated.autoSwitchReason = 'OS 사용자/호스트 신원 미검증 — 독립성 확인 불가';
        return updated;
      }

      if ((oauthKeyCounts.get(key) ?? 0) > 1) {
        updated.supportsAutoSwitch = false;
        updated.autoSwitchReason = `공유 키링 감지(${key}) — 두 OAuth 런타임이 동일 OS 사용자 자격 증명 저장소를 공유하므로 무인증 자동 전환 불가`;
        return updated;
      }

      updated.supportsAutoSwitch = true;
      updated.autoSwitchReason = updated.isPrimaryLocal
        ? `로컬 호스트 독립 OAuth(${key}) 검증 완료`
        : `원격/격리 OS·VM OAuth(${key}) 검증 완료 — 무로그인 즉시 전환 가능`;
      return updated;
    });
  }

  /**
   * Probes a single registered runtime (Peer Worker or Isolated Env ACP) and updates persisted metadata.
   */
  async probeRuntime(
    runtimeId: string,
    options?: { silent?: boolean },
  ): Promise<RuntimeDescriptor> {
    const paths = await this.getPathsFn();
    const state = await this.readRouterState(paths);
    if (runtimeId === LOCAL_PRIMARY_RUNTIME_ID) {
      const local = await this.buildLocalPrimaryDescriptor(
        paths,
        state.activeRuntimeId,
        state.conversationBindings,
        true,
      );
      const list = await this.readPersistedRuntimes(paths);
      const all = this.applyTruthfulEligibility([local, ...list], state.activeRuntimeId);
      return all[0];
    }

    const list = await this.readPersistedRuntimes(paths);
    const idx = list.findIndex((r) => r.runtimeId === runtimeId);
    if (idx === -1) {
      throw new Error(`런타임을 찾을 수 없습니다: ${runtimeId}`);
    }

    const rt = { ...list[idx] };
    const prevStatus = rt.status;
    const now = new Date().toISOString();

    if (rt.driver === 'os-user-worker' || rt.driver === 'vm-peer-worker') {
      try {
        const identity = await this.peerFetch<RuntimeWorkerIdentity>(
          paths,
          rt,
          'GET',
          '/api/v1/runtime/identity',
          undefined,
          6000,
        );
        const quota = await this.peerFetch<AccountQuotaData>(
          paths,
          rt,
          'GET',
          '/api/v1/quota',
          undefined,
          6000,
        ).catch(() => rt.quotaSnapshot);
        const convsRes = await this.peerFetch<{
          conversations?: Array<{ id: string; runState: string }>;
        }>(paths, rt, 'GET', '/api/v1/conversations?pageSize=100', undefined, 6000).catch(
          () => null,
        );

        rt.workerId = identity.workerId;
        rt.osUser = identity.osUser;
        rt.hostname = identity.hostname;
        rt.platform = identity.platform;
        rt.geminiDir = identity.geminiDir;
        rt.appDataDir = identity.appDataDir;
        rt.verifiedEmail = identity.verifiedEmail;
        rt.userTierName = identity.userTierName;
        rt.planName = identity.planName;
        rt.hasValidAuth = identity.hasValidAuth;
        rt.authExpired = identity.authExpired;
        rt.lsConnected = identity.lsConnected;
        rt.availableModels =
          identity.availableModels?.length > 0
            ? identity.availableModels
            : rt.availableModels;
        rt.quotaSnapshot = quota ?? rt.quotaSnapshot;
        rt.runningConversationsCount =
          convsRes?.conversations?.filter((c) => c.runState === 'RUN_STATE_RUNNING')
            .length ?? identity.runningConversationsCount;
        rt.activeConversationsCount =
          convsRes?.conversations?.length ?? rt.activeConversationsCount;

        if (identity.authExpired || identity.hasValidAuth === false) {
          rt.status = 'auth_expired';
          rt.errorMessage = '이 런타임의 Google 인증이 만료되었거나 로그아웃되었습니다.';
        } else if (identity.hasValidAuth === true) {
          rt.status = 'online';
          rt.lastVerifiedAt = now;
          rt.errorMessage = null;
        } else {
          rt.status = 'unauthenticated';
          rt.errorMessage = 'Peer Worker가 아직 Google OAuth에 로그인되지 않았습니다.';
        }
        rt.lastHeartbeatAt = now;
        rt.updatedAt = now;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isAuthHttp =
          err instanceof Error && err.name === 'PeerUnauthorizedError';
        rt.status = isAuthHttp ? 'error' : 'unreachable';
        rt.errorMessage = isAuthHttp
          ? `Peer 게이트웨이 토큰 오류: ${msg}`
          : `Peer 런타임 연결 불가 (${rt.peerUrl}): ${msg}`;
        rt.lastHeartbeatAt = now;
        rt.updatedAt = now;
      }
    } else if (rt.driver === 'isolated-api-key' || rt.driver === 'isolated-adc') {
      const alive = this.acp.isRuntimeAlive(rt.accountId);
      const isoList = this.acp.listIsolatedRuntimes();
      const matched = isoList.find((x) => x.accountId === rt.accountId);
      if (alive && matched) {
        rt.status = 'online';
        rt.pid = matched.pid;
        rt.availableModels =
          matched.activeModels.length > 0
            ? matched.activeModels
            : rt.availableModels;
        rt.userTierName = matched.userTierName ?? rt.userTierName;
        rt.hasValidAuth = true;
        rt.authExpired = false;
        rt.acpConnected = true;
        rt.lastHeartbeatAt = now;
        rt.lastVerifiedAt = now;
        rt.errorMessage = null;
      } else {
        rt.pid = null;
        rt.acpConnected = false;
        if (this.desiredRunningIsolated.has(rt.accountId) && rt.autoRestartEnabled) {
          rt.status = 'error';
          rt.errorMessage = '격리 ACP 프로세스가 비정상 종료되었습니다.';
        } else {
          rt.status = 'stopped';
        }
      }
      rt.updatedAt = now;
    }

    list[idx] = rt;
    await this.writePersistedRuntimes(paths, list);

    if (!options?.silent && prevStatus !== rt.status) {
      await this.emitEventFn(
        'runtime.status',
        `런타임 '${rt.alias}' 상태 변경: ${prevStatus} -> ${rt.status}`,
        { runtimeId: rt.runtimeId, prevStatus, status: rt.status },
      ).catch(() => undefined);
    }

    const local = await this.buildLocalPrimaryDescriptor(
      paths,
      state.activeRuntimeId,
      state.conversationBindings,
      false,
    );
    const evaluated = this.applyTruthfulEligibility([local, ...list], state.activeRuntimeId);
    return evaluated.find((r) => r.runtimeId === rt.runtimeId) ?? rt;
  }

  async getFastCachedSnapshot(
    accountsSnap?: AccountsSystemSnapshotLike,
  ): Promise<RuntimeBrokerSnapshot> {
    const paths = await this.getPathsFn();
    const [state, list, reg] = await Promise.all([
      this.readRouterState(paths),
      this.readPersistedRuntimes(paths),
      readAccountsRegistry(paths),
    ]);
    const activeId = accountsSnap?.activeAccountId ?? reg.activeAccountId;
    const activeProfile =
      (accountsSnap?.accounts ?? reg.accounts).find((a) => a.id === activeId) ?? null;
    const sess = accountsSnap?.activeSession;
    const now = new Date().toISOString();
    const local: RuntimeDescriptor = {
      runtimeId: LOCAL_PRIMARY_RUNTIME_ID,
      accountId: activeId ?? 'local-primary',
      alias: activeProfile?.alias || sess?.email || '로컬 기본 Antigravity',
      driver: 'local-host-oauth',
      authCategory: 'google-oauth',
      authMethod: activeProfile?.authMethod ?? 'oauth-personal',
      status: sess?.expiredDetected
        ? 'auth_expired'
        : sess?.hasValidAuth === false
          ? 'unauthenticated'
          : 'online',
      supportsAutoSwitch: sess ? Boolean(sess.hasValidAuth) : true,
      autoSwitchReason: '기본 로컬 런타임',
      independenceLevel: 'storage-only-shared-auth',
      isPrimaryLocal: true,
      isActive: state.activeRuntimeId === LOCAL_PRIMARY_RUNTIME_ID,
      osUser: os.userInfo().username,
      hostname: os.hostname(),
      platform: os.platform(),
      workerId: `local-${os.hostname()}-${os.userInfo().username}`.toLowerCase(),
      peerUrl: null,
      tokenPreview: null,
      envVarRef: null,
      adcCredentialsPath: null,
      gcpProject: null,
      gcpLocation: null,
      geminiDir: paths.geminiDir,
      appDataDir: paths.appDataDir,
      verifiedEmail: sess?.email ?? activeProfile?.email ?? null,
      expectedEmail: activeProfile?.email ?? null,
      userTierName: sess?.userTierName ?? activeProfile?.userTierName ?? null,
      planName: sess?.planName ?? activeProfile?.planName ?? null,
      hasValidAuth: sess?.hasValidAuth ?? true,
      authExpired: Boolean(sess?.expiredDetected),
      lsConnected: sess?.lsConnected ?? this.api.isConfigured(),
      acpConnected: true,
      availableModels:
        activeProfile?.availableModels?.length
          ? activeProfile.availableModels
          : this.cachedLocalModels,
      quotaSnapshot: activeProfile?.quotaSnapshot ?? null,
      runningConversationsCount: this.cachedRunningCount,
      activeConversationsCount: Math.max(
        this.cachedActiveCount,
        Object.values(state.conversationBindings).filter(
          (rid) => rid === LOCAL_PRIMARY_RUNTIME_ID,
        ).length,
      ),
      pid: process.pid,
      restartCount: 0,
      autoRestartEnabled: false,
      lastHeartbeatAt: now,
      lastVerifiedAt: activeProfile?.lastVerifiedAt ?? now,
      errorMessage: sess?.error ?? null,
      createdAt: activeProfile?.createdAt ?? now,
      updatedAt: now,
    };

    const runtimes = this.applyTruthfulEligibility(
      [local, ...list],
      state.activeRuntimeId,
    );
    const activeRt =
      runtimes.find((r) => r.runtimeId === state.activeRuntimeId) ?? local;
    return {
      activeRuntimeId: activeRt.runtimeId,
      activeAccountId: activeRt.accountId,
      runtimes,
      conversationBindings: state.conversationBindings,
      lastSwitch: state.lastSwitch,
      audit:
        this.cachedAudit ?? {
          checkedAt: now,
          osEditionHost: `${os.type()} ${os.release()} (${os.arch()})`,
          hostOsUser: `${os.userInfo().username}@${os.hostname()}`,
          credentialManagerTarget: 'LegacyGeneric:target=gemini:antigravity',
          cliVersion: null,
          supportsInProcessMultiOAuth: false,
          supportsStandaloneHeadlessLsOAuth: false,
          standaloneHeadlessLsFinding: '',
          supportsOsUserIsolation: true,
          supportsVmPeerIsolation: true,
          supportsApiKeyAndAdcIsolation: true,
          policyNotes: [],
        },
    };
  }

  async getSnapshot(probeAll = false): Promise<RuntimeBrokerSnapshot> {
    const paths = await this.getPathsFn();
    const state = await this.readRouterState(paths);
    let list = await this.readPersistedRuntimes(paths);

    if (probeAll && list.length > 0) {
      await Promise.allSettled(
        list.map((r) => this.probeRuntime(r.runtimeId, { silent: true })),
      );
      list = await this.readPersistedRuntimes(paths);
    }

    const local = await this.buildLocalPrimaryDescriptor(
      paths,
      state.activeRuntimeId,
      state.conversationBindings,
      probeAll,
    );
    const runtimes = this.applyTruthfulEligibility(
      [local, ...list],
      state.activeRuntimeId,
    );
    const audit = await this.getArchitectureAudit(false);

    const activeRt =
      runtimes.find((r) => r.runtimeId === state.activeRuntimeId) ?? local;

    return {
      activeRuntimeId: activeRt.runtimeId,
      activeAccountId: activeRt.accountId,
      runtimes,
      conversationBindings: state.conversationBindings,
      lastSwitch: state.lastSwitch,
      audit,
    };
  }

  async registerRuntime(input: {
    alias: string;
    driver: RuntimeIsolationDriver;
    peerUrl?: string;
    peerToken?: string;
    peerTokenEnvVar?: string;
    expectedEmail?: string;
    envVarRef?: string;
    gcpProject?: string;
    gcpLocation?: string;
    workspaceDir?: string;
    autoRestartEnabled?: boolean;
  }): Promise<RuntimeDescriptor> {
    const paths = await this.getPathsFn();
    const alias = input.alias.trim();
    if (!alias) {
      throw new Error('런타임 별칭(alias)을 입력해야 합니다.');
    }
    if (input.driver === 'local-host-oauth') {
      throw new Error(
        '로컬 호스트 기본 OAuth 런타임은 자동 등록되며 동일 OS 사용자로 중복 생성할 수 없습니다.',
      );
    }

    const now = new Date().toISOString();
    const authMethod = driverAuthMethod(input.driver);
    const authCategory = driverAuthCategory(input.driver);
    const runtimeId = `rt-${sanitizeSlug(alias).slice(0, 20) || 'worker'}-${crypto
      .randomBytes(3)
      .toString('hex')}`;

    const isPeer =
      input.driver === 'os-user-worker' || input.driver === 'vm-peer-worker';
    if (isPeer) {
      const cleanUrl = input.peerUrl?.trim().replace(/\/+$/, '');
      if (!cleanUrl || (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://'))) {
        throw new Error('Peer Worker URL (http:// 또는 https://)을 입력해야 합니다.');
      }
      const peerEnvVar = (input.peerTokenEnvVar ?? input.envVarRef)?.trim();
      if (!input.peerToken?.trim() && !peerEnvVar) {
        throw new Error(
          'Peer 인증 토큰(peerToken) 또는 환경 변수명(envVarRef)을 입력해야 합니다.',
        );
      }

      // Persist token strictly inside private secrets file (never returned unmasked)
      if (input.peerToken?.trim()) {
        const secrets = await this.readSecrets(paths);
        secrets.peerTokens[runtimeId] = input.peerToken.trim();
        await this.writeSecrets(paths, secrets);
      }

      const tokenForPreview =
        input.peerToken?.trim() ||
        (peerEnvVar ? process.env[peerEnvVar]?.trim() : '') ||
        '';

      const desc: RuntimeDescriptor = {
        runtimeId,
        accountId: normalizeAccountId({
          email: input.expectedEmail ?? null,
          authMethod,
          alias,
        }),
        alias,
        driver: input.driver,
        authCategory,
        authMethod,
        status: 'starting',
        supportsAutoSwitch: false,
        autoSwitchReason: 'Peer Worker 검증 중...',
        independenceLevel: 'isolated-runtime-profile',
        isPrimaryLocal: false,
        isActive: false,
        osUser: null,
        hostname: null,
        platform: null,
        workerId: null,
        peerUrl: cleanUrl,
        tokenPreview: tokenForPreview
          ? maskToken(tokenForPreview)
          : peerEnvVar
            ? `$${peerEnvVar}`
            : null,
        envVarRef: peerEnvVar || null,
        adcCredentialsPath: null,
        gcpProject: input.gcpProject?.trim() || null,
        gcpLocation: input.gcpLocation?.trim() || null,
        geminiDir: null,
        appDataDir: null,
        verifiedEmail: null,
        expectedEmail: input.expectedEmail?.trim() || null,
        userTierName: null,
        planName: null,
        hasValidAuth: null,
        authExpired: false,
        lsConnected: false,
        acpConnected: false,
        availableModels: [],
        quotaSnapshot: null,
        runningConversationsCount: 0,
        activeConversationsCount: 0,
        pid: null,
        restartCount: 0,
        autoRestartEnabled: Boolean(input.autoRestartEnabled),
        lastHeartbeatAt: null,
        lastVerifiedAt: null,
        errorMessage: null,
        createdAt: now,
        updatedAt: now,
      };

      const list = await this.readPersistedRuntimes(paths);
      list.push(desc);
      await this.writePersistedRuntimes(paths, list);

      const probed = await this.probeRuntime(runtimeId, { silent: true });
      await this.emitEventFn(
        'runtime.registered',
        `독립 Peer 런타임 등록: ${probed.alias} (${probed.driver})`,
        {
          runtimeId: probed.runtimeId,
          driver: probed.driver,
          supportsAutoSwitch: probed.supportsAutoSwitch,
        },
      );
      return probed;
    }

    // Isolated Env Profile (`isolated-api-key` | `isolated-adc`)
    const accProfile: AccountProfile = await this.accountManager.addAccountProfile({
      alias,
      authMethod,
      expectedEmail: input.expectedEmail,
      envVarRef:
        input.envVarRef?.trim() ||
        (input.driver === 'isolated-api-key' ? 'GEMINI_API_KEY' : undefined),
      gcpProject: input.gcpProject,
      gcpLocation: input.gcpLocation,
      workspaceDir: input.workspaceDir,
      isolateStorage: true,
    });

    const desc: RuntimeDescriptor = {
      runtimeId,
      accountId: accProfile.id,
      alias: accProfile.alias,
      driver: input.driver,
      authCategory,
      authMethod,
      status: 'stopped',
      supportsAutoSwitch: false,
      autoSwitchReason: '시작 대기 중',
      independenceLevel: 'isolated-runtime-profile',
      isPrimaryLocal: false,
      isActive: false,
      osUser: os.userInfo().username,
      hostname: os.hostname(),
      platform: os.platform(),
      workerId: runtimeId,
      peerUrl: null,
      tokenPreview: null,
      envVarRef: accProfile.envVarRef,
      adcCredentialsPath: null,
      gcpProject: accProfile.gcpProject,
      gcpLocation: accProfile.gcpLocation,
      geminiDir: accProfile.isolatedPaths?.geminiDir ?? null,
      appDataDir: accProfile.isolatedPaths?.appDataDir ?? null,
      verifiedEmail: null,
      expectedEmail: accProfile.email,
      userTierName: accProfile.userTierName,
      planName: accProfile.planName,
      hasValidAuth: null,
      authExpired: false,
      lsConnected: false,
      acpConnected: false,
      availableModels: accProfile.availableModels,
      quotaSnapshot: accProfile.quotaSnapshot,
      runningConversationsCount: 0,
      activeConversationsCount: 0,
      pid: null,
      restartCount: 0,
      autoRestartEnabled: input.autoRestartEnabled !== false,
      lastHeartbeatAt: null,
      lastVerifiedAt: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };

    const list = await this.readPersistedRuntimes(paths);
    list.push(desc);
    await this.writePersistedRuntimes(paths, list);

    const probed = await this.probeRuntime(runtimeId, { silent: true });
    await this.emitEventFn(
      'runtime.registered',
      `독립 환경 런타임 등록: ${probed.alias} (${probed.driver})`,
      {
        runtimeId: probed.runtimeId,
        driver: probed.driver,
        supportsAutoSwitch: probed.supportsAutoSwitch,
      },
    );
    return probed;
  }

  async startRuntime(runtimeId: string): Promise<RuntimeDescriptor> {
    if (runtimeId === LOCAL_PRIMARY_RUNTIME_ID) {
      return this.probeRuntime(LOCAL_PRIMARY_RUNTIME_ID);
    }
    const paths = await this.getPathsFn();
    const list = await this.readPersistedRuntimes(paths);
    const rt = list.find((r) => r.runtimeId === runtimeId);
    if (!rt) throw new Error(`런타임을 찾을 수 없습니다: ${runtimeId}`);

    if (rt.driver === 'os-user-worker' || rt.driver === 'vm-peer-worker') {
      this.pausedPeers.delete(runtimeId);
      return this.probeRuntime(runtimeId);
    }

    // Spawn isolated ACP child process
    const reg = await readAccountsRegistry(paths);
    let profile = reg.accounts.find((a) => a.id === rt.accountId);
    if (!profile) {
      throw new Error(`연결된 계정 프로필 '${rt.accountId}'이(가) 없습니다.`);
    }

    const res = await this.acp.startIsolatedRuntime(paths, profile);
    if (res.status === 'running') {
      this.desiredRunningIsolated.add(rt.accountId);
      profile.availableModels = res.activeModels;
      profile.userTierName = res.userTierName;
      profile.authStatus = 'active_verified';
      profile.lastVerifiedAt = new Date().toISOString();
      await writeAccountsRegistry(paths, reg);
    }
    return this.probeRuntime(runtimeId);
  }

  async stopRuntime(runtimeId: string): Promise<RuntimeDescriptor> {
    if (runtimeId === LOCAL_PRIMARY_RUNTIME_ID) {
      throw new Error('로컬 기본 호스트 런타임은 안전상 여기서 중지할 수 없습니다.');
    }
    const paths = await this.getPathsFn();
    const list = await this.readPersistedRuntimes(paths);
    const rt = list.find((r) => r.runtimeId === runtimeId);
    if (!rt) throw new Error(`런타임을 찾을 수 없습니다: ${runtimeId}`);

    if (rt.driver === 'isolated-api-key' || rt.driver === 'isolated-adc') {
      this.desiredRunningIsolated.delete(rt.accountId);
      this.acp.stopIsolatedRuntime(rt.accountId);
    } else if (rt.driver === 'os-user-worker' || rt.driver === 'vm-peer-worker') {
      this.pausedPeers.add(runtimeId);
      const idx = list.findIndex((r) => r.runtimeId === runtimeId);
      if (idx !== -1) {
        list[idx] = {
          ...list[idx],
          status: 'stopped',
          supportsAutoSwitch: false,
          autoSwitchReason: '사용자에 의해 일시 중지됨 (시작/연결로 재활성화 가능)',
          updatedAt: new Date().toISOString(),
        };
        await this.writePersistedRuntimes(paths, list);
      }
    }

    // If active, fall back cleanly to local-primary without dropping conversations
    const state = await this.readRouterState(paths);
    if (state.activeRuntimeId === runtimeId) {
      state.activeRuntimeId = LOCAL_PRIMARY_RUNTIME_ID;
      await this.writeRouterState(state, paths);
    }

    if (rt.driver === 'os-user-worker' || rt.driver === 'vm-peer-worker') {
      const snap = await this.getSnapshot(false);
      return snap.runtimes.find((r) => r.runtimeId === runtimeId) ?? list[list.findIndex((r) => r.runtimeId === runtimeId)];
    }

    return this.probeRuntime(runtimeId);
  }

  async deleteRuntime(runtimeId: string): Promise<{ deletedRuntimeId: string }> {
    if (runtimeId === LOCAL_PRIMARY_RUNTIME_ID) {
      throw new Error('로컬 기본 호스트 런타임은 삭제할 수 없습니다.');
    }
    const paths = await this.getPathsFn();
    const list = await this.readPersistedRuntimes(paths);
    const target = list.find((r) => r.runtimeId === runtimeId);
    if (!target) throw new Error(`런타임을 찾을 수 없습니다: ${runtimeId}`);

    if (target.driver === 'isolated-api-key' || target.driver === 'isolated-adc') {
      this.desiredRunningIsolated.delete(target.accountId);
      this.acp.stopIsolatedRuntime(target.accountId);
      await this.accountManager
        .deleteAccountProfile(target.accountId)
        .catch(() => undefined);
    }

    const next = list.filter((r) => r.runtimeId !== runtimeId);
    await this.writePersistedRuntimes(paths, next);

    const secrets = await this.readSecrets(paths);
    if (runtimeId in secrets.peerTokens) {
      delete secrets.peerTokens[runtimeId];
      await this.writeSecrets(paths, secrets);
    }

    const state = await this.readRouterState(paths);
    if (state.activeRuntimeId === runtimeId) {
      state.activeRuntimeId = LOCAL_PRIMARY_RUNTIME_ID;
      await this.writeRouterState(state, paths);
    }

    return { deletedRuntimeId: runtimeId };
  }

  /**
   * Periodic health & crash recovery sweep:
   * - Detects unexpected termination of isolated ACP workers and auto-restarts (bounded)
   * - Detects Peer Worker disconnections / reconnections & auth expiry
   */
  async reconcileHealth(): Promise<void> {
    const paths = await this.getPathsFn();
    const list = await this.readPersistedRuntimes(paths);
    for (let i = 0; i < list.length; i++) {
      const rt = list[i];
      if (
        (rt.driver === 'isolated-api-key' || rt.driver === 'isolated-adc') &&
        this.desiredRunningIsolated.has(rt.accountId) &&
        !this.acp.isRuntimeAlive(rt.accountId) &&
        rt.autoRestartEnabled &&
        rt.restartCount < MAX_AUTO_RESTARTS
      ) {
        const reg = await readAccountsRegistry(paths);
        const profile = reg.accounts.find((a) => a.id === rt.accountId);
        if (profile) {
          const { missingCredentialReason } = buildIsolatedEnv(profile);
          if (!missingCredentialReason) {
            const restarted = await this.acp
              .startIsolatedRuntime(paths, profile)
              .catch(() => null);
            const curList = await this.readPersistedRuntimes(paths);
            const target = curList.find((r) => r.runtimeId === rt.runtimeId);
            if (target) {
              target.restartCount += 1;
              target.updatedAt = new Date().toISOString();
              if (restarted?.status === 'running') {
                target.status = 'online';
                target.pid = restarted.pid;
                target.errorMessage = null;
                await this.writePersistedRuntimes(paths, curList);
                await this.emitEventFn(
                  'runtime.restarted',
                  `격리 런타임 '${target.alias}' 비정상 종료 감지 후 자동 재시작 완료 (#${target.restartCount})`,
                  {
                    runtimeId: target.runtimeId,
                    restartCount: target.restartCount,
                    pid: restarted.pid,
                  },
                ).catch(() => undefined);
                continue;
              }
              await this.writePersistedRuntimes(paths, curList);
            }
          }
        }
      }

      if (
        (rt.driver === 'os-user-worker' || rt.driver === 'vm-peer-worker') &&
        !this.pausedPeers.has(rt.runtimeId)
      ) {
        await this.probeRuntime(rt.runtimeId).catch(() => undefined);
      }
    }
  }

  startHealthMonitor(intervalMs = 20_000): void {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      void this.reconcileHealth().catch(() => undefined);
    }, intervalMs);
    this.healthTimer.unref();
  }

  stopHealthMonitor(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  async shutdown(): Promise<void> {
    this.stopHealthMonitor();
    this.desiredRunningIsolated.clear();
  }
}

export async function verifyCliBinaryInstalled(paths: AntigravityPaths): Promise<boolean> {
  const cli = await resolveAgyCliBinary(paths);
  return Boolean(cli && (await fs.access(cli).then(() => true).catch(() => false)));
}
