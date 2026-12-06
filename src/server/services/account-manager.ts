import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AccountPreferredSwitchMode,
  AccountProfile,
  AccountQuotaData,
  AccountsSystemSnapshot,
  AccountUsageHistoryEntry,
  ActiveSessionState,
  AgyEventType,
  AuthFsmState,
  AuthMethodId,
  AuthSwitchErrorCode,
  AuthSwitchSession,
  AutoSwitchExecutionReport,
  BrowserProfileRecord,
  BrowserSwitchHistoryEntry,
  InterfaceCapabilitiesSnapshot,
  IsolatedRuntimeStatus,
  ModelQuotaSnapshot,
  SwitchConflictReport,
} from '../../shared/types.js';
import type { AntigravityApiClient, LsUserStatusResponse } from '../antigravity-api.js';
import type { AntigravityPaths } from '../paths.js';
import { readJsonFile, writeJsonAtomic } from '../paths.js';
import {
  appendAccountUsageSnapshot,
  appendSwitchHistoryStore,
  createIdleSwitchSession,
  deleteAccountIsolatedFiles,
  normalizeAccountId,
  readAccountsRegistry,
  readSwitchHistoryStore,
  recoverInterruptedSwitchSessionOnBoot,
  savePreSwitchBackup,
  TRANSIENT_FSM_STATES,
  writeAccountsRegistry,
  writeSwitchSession,
} from './account-store.js';
import {
  AcpClientService,
  buildIsolatedEnv,
  type OobLoginHandle,
} from './acp-client.js';
import {
  BrowserProfileManager,
  type BrowserLaunchResult,
} from './browser-profiles.js';
import { listConversations } from './conversations.js';
import { getCustomizationsInventory } from './customizations.js';
import { getAccountQuota, listAgyModels, resolveAgyCliBinary } from './quota.js';

export interface SwitchTimingOptions {
  checkingMs?: number;
  confirmationMs?: number;
  savingMs?: number;
  stoppingMs?: number;
  logoutMs?: number;
  startingAuthMs?: number;
  awaitingLoginMs?: number;
  loginPollMs?: number;
  consentWatchMs?: number;
  oobWaitUrlMs?: number;
  verifyingMs?: number;
  reconnectingMs?: number;
  refreshingUsageMs?: number;
}

const DEFAULT_TIMINGS: Required<SwitchTimingOptions> = {
  checkingMs: 10_000,
  confirmationMs: 180_000,
  savingMs: 10_000,
  stoppingMs: 15_000,
  logoutMs: 20_000,
  startingAuthMs: 15_000,
  awaitingLoginMs: 300_000,
  loginPollMs: 1_500,
  consentWatchMs: 3_500,
  oobWaitUrlMs: 50_000,
  verifyingMs: 20_000,
  reconnectingMs: 20_000,
  refreshingUsageMs: 25_000,
};

function mergeTimings(custom?: SwitchTimingOptions): Required<SwitchTimingOptions> {
  return { ...DEFAULT_TIMINGS, ...custom };
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  timeoutMessage: string,
): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      const err = new Error(timeoutMessage);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function classifyNetworkOrProcessError(err: unknown): {
  code: AuthSwitchErrorCode;
  message: string;
} {
  const msg = err instanceof Error ? err.message : String(err);
  const lower = msg.toLowerCase();
  if (lower.includes('access_denied') || lower.includes('denied in the browser')) {
    return { code: 'OAUTH_ACCESS_DENIED', message: msg };
  }
  if (lower.includes('consent_required')) {
    return { code: 'CONSENT_REQUIRED', message: msg };
  }
  if (lower.includes('invalid_grant') || lower.includes('login_required') || lower.includes('reauth')) {
    return { code: 'REAUTH_REQUIRED', message: msg };
  }
  if (err instanceof Error && (err.name === 'TimeoutError' || lower.includes('timed out'))) {
    return { code: 'AUTH_TIMEOUT', message: msg };
  }
  if (err instanceof Error && (err.name === 'AbortError' || lower.includes('aborted') || lower.includes('cancel'))) {
    return { code: 'AUTH_CANCELLED', message: msg };
  }
  if (lower.includes('fetch failed') || lower.includes('econnrefused') || lower.includes('network') || lower.includes('etimedout')) {
    return { code: 'NETWORK_ERROR', message: msg };
  }
  if (lower.includes('not available') || lower.includes('language server')) {
    return { code: 'LS_DISCONNECTED', message: msg };
  }
  if (lower.includes('exited') || lower.includes('spawn') || lower.includes('enoent')) {
    return { code: 'PROCESS_CRASH', message: msg };
  }
  return { code: 'PROCESS_CRASH', message: msg };
}

function summarizeOAuthUrlSafe(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}?client_id=${u.searchParams.get('client_id') || 'unknown'}&prompt=${u.searchParams.get('prompt') || 'none'}`;
  } catch {
    return 'https://accounts.google.com/o/oauth2/auth';
  }
}

function extractModelQuotas(us: LsUserStatusResponse['userStatus']): ModelQuotaSnapshot[] {
  const list = us?.cascadeModelConfigData?.clientModelConfigs ?? [];
  return list.map((m) => {
    const rawFrac = m.quotaInfo?.remainingFraction;
    const clamped =
      typeof rawFrac === 'number' && Number.isFinite(rawFrac)
        ? Math.max(0, Math.min(1, rawFrac))
        : null;
    return {
      modelId: String(m.modelId || m.modelOrAlias?.model || m.label || 'unknown'),
      label: String(m.label || m.modelId || 'Unknown Model'),
      remainingFraction: clamped,
      remainingPercent: clamped !== null ? Math.round(clamped * 1000) / 10 : null,
      resetTime: typeof m.quotaInfo?.resetTime === 'string' ? m.quotaInfo.resetTime : null,
    };
  });
}

function normalizeSafeAvatar(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (trimmed.startsWith('data:image/') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  return null;
}

export class AccountManager {
  readonly acp: AcpClientService;
  readonly browserProfiles: BrowserProfileManager;
  private readonly api: AntigravityApiClient;
  private readonly getPathsFn: () => Promise<AntigravityPaths>;
  private readonly emitEventFn: (
    type: AgyEventType,
    summary: string,
    payload?: Record<string, unknown>,
  ) => Promise<void>;
  private readonly timings: Required<SwitchTimingOptions>;

  private bootRecovered = false;
  private cachedCapabilities: InterfaceCapabilitiesSnapshot | null = null;
  private capabilitiesInflight: Promise<InterfaceCapabilitiesSnapshot> | null = null;
  private fsmLock = false;
  private activeAbortController: AbortController | null = null;
  private activeConfirmationTimer: NodeJS.Timeout | null = null;
  private activeAuthPromise: Promise<unknown> | null = null;
  private activeOobHandle: OobLoginHandle | null = null;
  private activeOAuthUrl: string | null = null;
  private activeBrowserLaunch: BrowserLaunchResult | null = null;
  private workerSwitchHandler:
    | ((acc: AccountProfile) => Promise<AutoSwitchExecutionReport | null>)
    | null = null;
  private lastKnownModels: string[] = [];

  constructor(options: {
    api: AntigravityApiClient;
    acp?: AcpClientService;
    browserProfiles?: BrowserProfileManager;
    getPaths: () => Promise<AntigravityPaths>;
    emitEvent: (
      type: AgyEventType,
      summary: string,
      payload?: Record<string, unknown>,
    ) => Promise<void>;
    timings?: SwitchTimingOptions;
  }) {
    this.api = options.api;
    this.acp = options.acp ?? new AcpClientService();
    this.getPathsFn = options.getPaths;
    this.emitEventFn = options.emitEvent;
    this.browserProfiles =
      options.browserProfiles ??
      new BrowserProfileManager({
        getPaths: options.getPaths,
        emitEvent: options.emitEvent,
      });
    this.timings = mergeTimings(options.timings);
  }

  setWorkerSwitchHandler(
    handler: (acc: AccountProfile) => Promise<AutoSwitchExecutionReport | null>,
  ): void {
    this.workerSwitchHandler = handler;
  }

  getActiveOAuthUrl(): string | null {
    return this.activeOAuthUrl;
  }

  async ensureBootRecovery(): Promise<AuthSwitchSession> {
    const paths = await this.getPathsFn();
    if (!this.bootRecovered) {
      this.bootRecovered = true;
      return recoverInterruptedSwitchSessionOnBoot(paths);
    }
    return this.getSwitchSession(paths);
  }

  private async getSwitchSession(paths: AntigravityPaths): Promise<AuthSwitchSession> {
    const cur = await readJsonSession(paths);
    return cur;
  }

  async getCapabilities(forceRefresh = false): Promise<InterfaceCapabilitiesSnapshot> {
    if (this.cachedCapabilities && !forceRefresh) {
      return this.cachedCapabilities;
    }
    if (this.capabilitiesInflight && !forceRefresh) {
      return this.capabilitiesInflight;
    }
    const task = (async (): Promise<InterfaceCapabilitiesSnapshot> => {
      const paths = await this.getPathsFn();
      const cliPath = await resolveAgyCliBinary(paths);
      const acpProbe = await this.acp.probeCapabilities(paths);
      const health = await this.api.checkHealth();

      let lsAuthOk = false;
      let lsUserOk = false;
      if (health.ok && this.api.isConfigured()) {
        try {
          await this.api.getAuthStatus(3000);
          lsAuthOk = true;
        } catch {
          lsAuthOk = false;
        }
        try {
          await this.api.getUserStatus(3000);
          lsUserOk = true;
        } catch {
          lsUserOk = false;
        }
      }

      const snap: InterfaceCapabilitiesSnapshot = {
        checkedAt: new Date().toISOString(),
        agyCliInstalled: Boolean(cliPath),
        agyCliPath: cliPath,
        agyVersion: acpProbe.acpVersion,
        acpSupported: acpProbe.acpSupported,
        acpAuthLogout: acpProbe.acpAuthLogout,
        acpAuthMethods: acpProbe.authMethods,
        lsConnected: health.ok && this.api.isConfigured(),
        lsAuthStatusAvailable: lsAuthOk,
        lsUserStatusAvailable: lsUserOk,
        keyringSharedAcrossProfiles: true,
        storageIsolationSupported: true,
        isolatedApiKeyProfileSupported: true,
        isolatedAdcProfileSupported: true,
        unsupportedCapabilities: [
          '공식 무인증/무상호작용 백그라운드 Google OAuth 다중 계정 동시 유지 및 즉시 전환 API 없음 (OS 키링 단일 공유)',
          'OS 자격 증명 관리자/키체인 내 Google OAuth 토큰 직접 추출·백업·교체 금지 (보안 원칙)',
          'Antigravity Desktop IDE 프로세스 자체의 OAuth 세션 강제 핫스왑 API 없음 (LS /Login => 403, /Logout => 404)',
        ],
        manualUserSteps: [
          'Google 개인 계정(oauth-personal) 또는 Gemini Enterprise(oauth-business) 전환 시 브라우저/터미널에서 Google 계정 선택 및 OAuth 인증 승인 직접 수행 필요',
          'VS Code / Antigravity Desktop GUI 실행 중 전환 후 GUI 반영이 지연되면 앱 창 재연결 또는 재시작이 필요할 수 있음',
        ],
      };
      this.cachedCapabilities = snap;
      return snap;
    })().finally(() => {
      if (this.capabilitiesInflight === task) {
        this.capabilitiesInflight = null;
      }
    });
    this.capabilitiesInflight = task;
    return task;
  }

  /**
   * Queries official LS (`GetAuthStatus` + `GetUserStatus`) with truthful fallback when offline.
   */
  async inspectLiveSession(paths: AntigravityPaths): Promise<ActiveSessionState> {
    const now = new Date().toISOString();
    const conn = this.api.getConnectionInfo();
    if (!conn.addressConfigured || !conn.csrfConfigured) {
      return {
        hasValidAuth: null,
        email: null,
        displayName: null,
        planName: null,
        teamsTier: null,
        userTierId: null,
        userTierName: null,
        grantedScopes: [],
        availablePromptCredits: null,
        availableFlowCredits: null,
        lsConnected: false,
        source: 'none',
        checkedAt: now,
        expiredDetected: false,
        error: 'Language Server 연결 정보(ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN)가 없습니다.',
      };
    }

    try {
      const [authRes, userRes] = await Promise.all([
        this.api.getAuthStatus(4000).catch(() => null),
        this.api.getUserStatus(4000).catch(() => null),
      ]);

      if (!authRes && !userRes) {
        return {
          hasValidAuth: null,
          email: null,
          displayName: null,
          planName: null,
          teamsTier: null,
          userTierId: null,
          userTierName: null,
          grantedScopes: [],
          availablePromptCredits: null,
          availableFlowCredits: null,
          lsConnected: false,
          source: 'none',
          checkedAt: now,
          expiredDetected: false,
          error: 'Language Server 응답 없음 (미연결 또는 네트워크 오류)',
        };
      }

      const hasValidAuth =
        typeof authRes?.authResult?.hasValidAuth === 'boolean'
          ? authRes.authResult.hasValidAuth
          : userRes?.userStatus?.email
            ? true
            : false;

      const us = userRes?.userStatus;
      return {
        hasValidAuth,
        email: typeof us?.email === 'string' && us.email.trim() ? us.email.trim() : null,
        displayName: typeof us?.name === 'string' && us.name.trim() ? us.name.trim() : null,
        planName: us?.planStatus?.planInfo?.planName ?? null,
        teamsTier: us?.planStatus?.planInfo?.teamsTier ?? null,
        userTierId: us?.userTier?.id ?? null,
        userTierName: us?.userTier?.name ?? null,
        grantedScopes: Array.isArray(authRes?.authResult?.grantedScopes)
          ? authRes.authResult.grantedScopes
          : [],
        availablePromptCredits:
          typeof us?.planStatus?.availablePromptCredits === 'number'
            ? us.planStatus.availablePromptCredits
            : null,
        availableFlowCredits:
          typeof us?.planStatus?.availableFlowCredits === 'number'
            ? us.planStatus.availableFlowCredits
            : null,
        lsConnected: true,
        source: 'ls',
        checkedAt: now,
        expiredDetected: authRes?.authResult?.hasValidAuth === false,
      };
    } catch (err) {
      return {
        hasValidAuth: null,
        email: null,
        displayName: null,
        planName: null,
        teamsTier: null,
        userTierId: null,
        userTierName: null,
        grantedScopes: [],
        availablePromptCredits: null,
        availableFlowCredits: null,
        lsConnected: false,
        source: 'none',
        checkedAt: now,
        expiredDetected: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Synchronizes the active LS account metadata + model quota into the registry without fabricating unverified fields.
   */
  async syncActiveAccountMetadata(
    paths: AntigravityPaths,
    options?: { refreshUsage?: boolean; forceQuotaRefresh?: boolean; recordLoginTime?: boolean },
  ): Promise<{ activeSession: ActiveSessionState; activeAccountId: string | null }> {
    const reg = await readAccountsRegistry(paths);
    const activeSession = await this.inspectLiveSession(paths);

    let rawUserStatus: LsUserStatusResponse | null = null;
    if (activeSession.lsConnected && activeSession.hasValidAuth) {
      rawUserStatus = await this.api.getUserStatus(4500).catch(() => null);
    }

    const now = new Date().toISOString();
    let matchedId: string | null = reg.activeAccountId;

    if (activeSession.lsConnected) {
      if (activeSession.hasValidAuth && activeSession.email) {
        const emailLower = activeSession.email.toLowerCase();
        let existing = reg.accounts.find(
          (a) =>
            a.email?.toLowerCase() === emailLower &&
            (a.authMethod === 'oauth-personal' ||
              a.authMethod === 'oauth-business' ||
              a.authMethod === 'terminal-login'),
        );

        const inferredMethod: AuthMethodId =
          activeSession.teamsTier && activeSession.teamsTier.includes('ENTERPRISE')
            ? 'oauth-business'
            : 'oauth-personal';

        if (!existing) {
          const id = normalizeAccountId({
            email: activeSession.email,
            authMethod: inferredMethod,
          });
          existing = {
            id,
            alias: activeSession.displayName || activeSession.email,
            authMethod: inferredMethod,
            email: activeSession.email,
            displayName: activeSession.displayName,
            avatarUrl: normalizeSafeAvatar(rawUserStatus?.userStatus?.profilePictureUrl),
            planName: activeSession.planName,
            teamsTier: activeSession.teamsTier,
            userTierId: activeSession.userTierId,
            userTierName: activeSession.userTierName,
            grantedScopes: activeSession.grantedScopes,
            availablePromptCredits: activeSession.availablePromptCredits,
            availableFlowCredits: activeSession.availableFlowCredits,
            independenceLevel: 'storage-only-shared-auth',
            requiresReauthOnSwitch: true,
            isolatedPaths: null,
            envVarRef: null,
            gcpProject: null,
            gcpLocation: null,
            authStatus: 'active_verified',
            availableModels: [],
            lastLoginAt: options?.recordLoginTime ? now : null,
            lastUsedAt: now,
            lastVerifiedAt: now,
            quotaSnapshot: null,
            modelQuotas: [],
            usageHistory: [],
            createdAt: now,
            updatedAt: now,
          };
          reg.accounts.unshift(existing);
        } else {
          existing.email = activeSession.email;
          existing.displayName = activeSession.displayName ?? existing.displayName;
          const pic = normalizeSafeAvatar(rawUserStatus?.userStatus?.profilePictureUrl);
          if (pic) existing.avatarUrl = pic;
          existing.planName = activeSession.planName ?? existing.planName;
          existing.teamsTier = activeSession.teamsTier ?? existing.teamsTier;
          existing.userTierId = activeSession.userTierId ?? existing.userTierId;
          existing.userTierName = activeSession.userTierName ?? existing.userTierName;
          existing.grantedScopes = activeSession.grantedScopes;
          existing.availablePromptCredits = activeSession.availablePromptCredits;
          existing.availableFlowCredits = activeSession.availableFlowCredits;
          existing.authStatus = 'active_verified';
          if (options?.recordLoginTime) {
            existing.lastLoginAt = now;
            existing.lastAuthSuccessAt = now;
          }
          existing.lastUsedAt = now;
          existing.lastVerifiedAt = now;
          existing.updatedAt = now;
        }
        matchedId = existing.id;
        reg.activeAccountId = matchedId;

        // Mark any previously active OAuth accounts as inactive_cached cleanly (preserve their last verified data!)
        for (const acc of reg.accounts) {
          if (
            acc.id !== matchedId &&
            acc.authStatus === 'active_verified' &&
            acc.independenceLevel !== 'isolated-runtime-profile'
          ) {
            acc.authStatus = 'inactive_cached';
            acc.updatedAt = now;
          }
        }
      } else if (activeSession.expiredDetected || activeSession.hasValidAuth === false) {
        // Explicit auth expiry or logout detected on currently active OAuth account
        for (const acc of reg.accounts) {
          if (acc.id === reg.activeAccountId || acc.authStatus === 'active_verified') {
            acc.authStatus = activeSession.expiredDetected ? 'expired' : 'unauthenticated';
            acc.updatedAt = now;
          }
        }
        if (activeSession.hasValidAuth === false && !activeSession.email) {
          reg.activeAccountId = null;
          matchedId = null;
        }
      }
    }

    // Attach optional live quota & models strictly to active verified account
    if (matchedId && options?.refreshUsage && activeSession.hasValidAuth) {
      const idx = reg.accounts.findIndex((a) => a.id === matchedId);
      if (idx !== -1) {
        const acc = reg.accounts[idx];
        const [quota, cliModels] = await Promise.all([
          getAccountQuota(paths, { forceRefresh: Boolean(options?.forceQuotaRefresh) }).catch(() => null),
          listAgyModels(paths).catch(() => []),
        ]);
        const modelQuotas = extractModelQuotas(rawUserStatus?.userStatus);
        if (cliModels.length > 0) {
          acc.availableModels = cliModels;
        } else if (modelQuotas.length > 0) {
          acc.availableModels = modelQuotas.map((m) => m.modelId);
        }
        if (quota) {
          acc.quotaSnapshot = quota;
        }
        if (modelQuotas.length > 0) {
          acc.modelQuotas = modelQuotas;
        }
        const histEntry: AccountUsageHistoryEntry = {
          recordedAt: now,
          source: quota?.available
            ? quota.source === 'agy-cli'
              ? 'agy-cli'
              : 'cache'
            : modelQuotas.length > 0
              ? 'ls-user-status'
              : 'none',
          planTier: quota?.planTier ?? acc.userTierName,
          buckets: quota?.groups.flatMap((g) => g.buckets) ?? [],
          modelQuotas,
          error: quota && !quota.available ? quota.error : undefined,
        };
        acc.usageHistory = [...acc.usageHistory, histEntry].slice(-30);
        acc.updatedAt = now;
      }
    }

    await writeAccountsRegistry(paths, reg);
    return { activeSession, activeAccountId: reg.activeAccountId };
  }

  /**
   * Records an externally fetched quota snapshot cleanly into ONLY the active verified account.
   * Ensures cross-account isolation: refuses to overwrite if auth is invalid or mismatching.
   */
  async recordUsageForActiveVerifiedAccount(
    quota: AccountQuotaData,
  ): Promise<void> {
    const paths = await this.getPathsFn();
    const session = await this.inspectLiveSession(paths);
    if (!session.lsConnected || !session.hasValidAuth || !session.email) {
      return;
    }
    const { activeAccountId } = await this.syncActiveAccountMetadata(paths);
    if (!activeAccountId) return;

    const rawUs = await this.api.getUserStatus(3500).catch(() => null);
    const modelQuotas = extractModelQuotas(rawUs?.userStatus);
    const entry: AccountUsageHistoryEntry = {
      recordedAt: quota.fetchedAt || new Date().toISOString(),
      source: quota.source === 'agy-cli' ? 'agy-cli' : 'cache',
      planTier: quota.planTier ?? session.userTierName,
      buckets: quota.groups.flatMap((g) => g.buckets),
      modelQuotas,
      error: quota.available ? undefined : quota.error,
    };
    await appendAccountUsageSnapshot(paths, activeAccountId, entry, quota, modelQuotas);
  }

  async getSnapshot(verifyLive = true): Promise<AccountsSystemSnapshot> {
    const paths = await this.getPathsFn();
    const fsm = await this.ensureBootRecovery();
    const { activeSession, activeAccountId } = verifyLive
      ? await this.syncActiveAccountMetadata(paths, { refreshUsage: false })
      : {
          activeSession: await this.inspectLiveSession(paths),
          activeAccountId: (await readAccountsRegistry(paths)).activeAccountId,
        };
    const [browserSync, reg, capabilities, switchHistory] = await Promise.all([
      verifyLive
        ? this.browserProfiles.scanAndSyncProfiles(paths).catch(async () => ({
            progId: null,
            browsers: [],
            profiles: await this.browserProfiles.listProfiles(paths).catch(() => []),
          }))
        : (async () => ({
            progId: null,
            browsers: (await this.browserProfiles.detectInstalledBrowsers().catch(() => ({ browsers: [] }))).browsers,
            profiles: await this.browserProfiles.listProfiles(paths).catch(() => []),
          }))(),
      readAccountsRegistry(paths),
      this.getCapabilities(false),
      readSwitchHistoryStore(paths),
    ]);
    const isolatedRuntimes = this.acp.listIsolatedRuntimes();
    const oauthCapabilities = await this.browserProfiles.getOAuthCapabilities(
      capabilities.agyVersion,
    );

    return {
      activeAccountId: activeAccountId ?? reg.activeAccountId,
      activeSession,
      accounts: reg.accounts,
      fsm,
      capabilities,
      isolatedRuntimes,
      installedBrowsers: browserSync.browsers,
      browserProfiles: browserSync.profiles,
      oauthCapabilities,
      switchHistory,
    };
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
    const paths = await this.getPathsFn();
    const reg = await readAccountsRegistry(paths);
    const now = new Date().toISOString();

    const alias = input.alias.trim();
    if (!alias) {
      throw new Error('계정 별칭(alias)을 입력해야 합니다.');
    }

    const emailClean = input.expectedEmail?.trim() || null;
    if (emailClean) {
      const duplicate = reg.accounts.find(
        (a) =>
          a.email?.toLowerCase() === emailClean.toLowerCase() &&
          a.authMethod === input.authMethod,
      );
      if (duplicate) {
        throw new Error(`이미 동일한 이메일(${emailClean})과 인증 방식의 계정이 등록되어 있습니다.`);
      }
    }

    const isIsolatedAuth =
      input.authMethod === 'gemini-api-key' || input.authMethod === 'agent-platform';

    const id = normalizeAccountId({
      email: emailClean,
      authMethod: input.authMethod,
      alias,
    });

    const slug = id.replace(/[^a-z0-9_-]/gi, '_').slice(0, 40);
    const isolatedPaths =
      isIsolatedAuth || input.isolateStorage
        ? {
            geminiDir: path.join(paths.pluginDataDir, 'profiles', slug, '.gemini'),
            appDataDir: `profile-${slug}`,
            workspaceDir: input.workspaceDir?.trim() || undefined,
            cloudsdkConfigDir:
              input.authMethod === 'agent-platform'
                ? path.join(paths.pluginDataDir, 'profiles', slug, 'gcloud')
                : undefined,
          }
        : null;

    const envVarRef =
      input.authMethod === 'gemini-api-key'
        ? (input.envVarRef?.trim() || 'GEMINI_API_KEY')
        : null;

    const defaultSwitchMode: AccountPreferredSwitchMode =
      input.preferredSwitchMode ??
      (input.authMethod === 'gemini-api-key'
        ? 'api-key'
        : input.authMethod === 'agent-platform'
          ? 'adc'
          : input.authMethod === 'terminal-login'
            ? 'browser-semi-auto'
            : 'browser-auto');

    const profile: AccountProfile = {
      id,
      alias,
      authMethod: input.authMethod,
      email: emailClean,
      displayName: null,
      avatarUrl: null,
      planName: null,
      teamsTier: null,
      userTierId: null,
      userTierName: null,
      grantedScopes: [],
      availablePromptCredits: null,
      availableFlowCredits: null,
      independenceLevel: isIsolatedAuth
        ? 'isolated-runtime-profile'
        : 'storage-only-shared-auth',
      requiresReauthOnSwitch: !isIsolatedAuth,
      isolatedPaths,
      envVarRef,
      gcpProject: input.gcpProject?.trim() || null,
      gcpLocation: input.gcpLocation?.trim() || null,
      authStatus: 'unverified',
      availableModels: [],
      lastLoginAt: null,
      lastUsedAt: null,
      lastVerifiedAt: null,
      lastAuthSuccessAt: null,
      preferredSwitchMode: defaultSwitchMode,
      linkedBrowserProfileId: input.linkedBrowserProfileId ?? null,
      linkedWorkerId: input.linkedWorkerId ?? null,
      browserSessionState: input.linkedBrowserProfileId ? 'unknown' : 'unmapped',
      browserAutoSwitchSupported: true,
      browserAutoSwitchNote: null,
      quotaSnapshot: null,
      modelQuotas: [],
      usageHistory: [],
      createdAt: now,
      updatedAt: now,
    };

    if (profile.isolatedPaths) {
      await this.acp.ensureIsolatedStorageDirs(profile);
    }

    reg.accounts.push(profile);
    await writeAccountsRegistry(paths, reg);
    if (input.linkedBrowserProfileId) {
      await this.browserProfiles
        .linkAccountToProfile(profile.id, input.linkedBrowserProfileId)
        .catch(() => {});
    }
    await this.emitEventFn('account.updated', `계정 프로필 추가: ${profile.alias}`, {
      accountId: profile.id,
      authMethod: profile.authMethod,
    });
    return profile;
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
    const paths = await this.getPathsFn();
    const reg = await readAccountsRegistry(paths);
    const acc = reg.accounts.find((a) => a.id === accountId);
    if (!acc) {
      throw new Error(`계정을 찾을 수 없습니다: ${accountId}`);
    }
    if (patch.alias !== undefined && patch.alias.trim()) {
      acc.alias = patch.alias.trim();
    }
    if (patch.envVarRef !== undefined && acc.authMethod === 'gemini-api-key') {
      acc.envVarRef = patch.envVarRef.trim() || 'GEMINI_API_KEY';
    }
    if (patch.gcpProject !== undefined) {
      acc.gcpProject = patch.gcpProject.trim() || null;
    }
    if (patch.gcpLocation !== undefined) {
      acc.gcpLocation = patch.gcpLocation.trim() || null;
    }
    if (patch.preferredSwitchMode !== undefined) {
      acc.preferredSwitchMode = patch.preferredSwitchMode;
    }
    if (patch.linkedWorkerId !== undefined) {
      acc.linkedWorkerId = patch.linkedWorkerId;
    }
    if (patch.expectedEmail !== undefined) {
      acc.email = patch.expectedEmail?.trim() || null;
    }
    acc.updatedAt = new Date().toISOString();
    await writeAccountsRegistry(paths, reg);
    if (patch.linkedBrowserProfileId !== undefined) {
      await this.browserProfiles.linkAccountToProfile(
        acc.id,
        patch.linkedBrowserProfileId,
      );
      const updatedReg = await readAccountsRegistry(paths);
      const reloaded = updatedReg.accounts.find((a) => a.id === accountId);
      if (reloaded) return reloaded;
    }
    await this.emitEventFn('account.updated', `계정 별칭/설정 수정: ${acc.alias}`, {
      accountId: acc.id,
    });
    return acc;
  }

  async deleteAccountProfile(accountId: string): Promise<{ deletedId: string }> {
    if (this.fsmLock) {
      throw new Error('계정 전환이 진행 중일 때는 계정을 삭제할 수 없습니다.');
    }
    const paths = await this.getPathsFn();
    const reg = await readAccountsRegistry(paths);
    const idx = reg.accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) {
      throw new Error(`계정을 찾을 수 없습니다: ${accountId}`);
    }
    const removed = reg.accounts[idx];
    this.acp.stopIsolatedRuntime(accountId);
    reg.accounts.splice(idx, 1);
    if (reg.activeAccountId === accountId) {
      reg.activeAccountId = null;
    }
    await writeAccountsRegistry(paths, reg);
    await deleteAccountIsolatedFiles(paths, accountId);
    await this.emitEventFn('account.updated', `계정 프로필 삭제: ${removed.alias}`, {
      accountId,
    });
    return { deletedId: accountId };
  }

  /**
   * Steps 2 & 3: Check running conversations, trajectories, and isolated runtimes for switch conflicts.
   */
  async detectConflicts(paths: AntigravityPaths): Promise<SwitchConflictReport> {
    const convRes = await listConversations(this.api, paths, {
      pageSize: 100,
      includeArchived: false,
    }).catch(() => ({
      lsConnected: false,
      conversations: [],
    }));
    const runningConversations = (convRes.conversations ?? [])
      .filter((c) => c.runState === 'RUN_STATE_RUNNING')
      .map((c) => ({
        id: c.id,
        title: c.title || c.summary || c.id.slice(0, 8),
        runState: c.runState,
      }));

    let activeTrajectoriesCount = 0;
    try {
      const traj = await this.api.getAllCascadeTrajectories(3000);
      const summaries = Object.values(traj.trajectorySummaries ?? {});
      activeTrajectoriesCount = summaries.filter((s) =>
        String(s.status || '').toUpperCase().includes('RUNNING'),
      ).length;
    } catch {
      activeTrajectoriesCount = runningConversations.length;
    }

    const runningIsolatedRuntimes = this.acp
      .listIsolatedRuntimes()
      .map((r) => r.alias);

    const hasConflicts =
      runningConversations.length > 0 ||
      activeTrajectoriesCount > 0 ||
      runningIsolatedRuntimes.length > 0;

    return {
      runningConversations,
      activeTrajectoriesCount,
      runningIsolatedRuntimes,
      hasConflicts,
      requiresConfirmation: hasConflicts,
      confirmationReason: hasConflicts
        ? `현재 실행 중인 에이전트 작업(${Math.max(
            runningConversations.length,
            activeTrajectoriesCount,
          )}개) 또는 격리 런타임(${runningIsolatedRuntimes.length}개)이 감지되었습니다.`
        : null,
    };
  }

  private async transitionFsm(
    paths: AntigravityPaths,
    session: AuthSwitchSession,
    nextState: AuthFsmState,
    stepNumber: number,
    stepLabel: string,
    message: string,
    patch: Partial<AuthSwitchSession> = {},
  ): Promise<AuthSwitchSession> {
    const now = new Date().toISOString();
    const updated: AuthSwitchSession = {
      ...session,
      ...patch,
      state: nextState,
      currentStep: stepNumber,
      stepLabel,
      updatedAt: now,
      stateEnteredAt: now,
      history: [
        ...session.history,
        {
          timestamp: now,
          fromState: session.state,
          toState: nextState,
          stepNumber,
          message,
        },
      ].slice(-40),
    };
    await writeSwitchSession(paths, updated);
    await this.emitEventFn('account.auth_state', `[인증 FSM] ${nextState}: ${message}`, {
      sessionId: updated.id,
      state: nextState,
      stepNumber,
      stepLabel,
      errorCode: updated.errorCode,
    });
    return updated;
  }

  /**
   * Starts the unified 17-step / 21-state Account Switch Orchestrator across
   * Browser-Linked OAuth (auto/semi-auto), Workers (Windows/Remote), API Key, and ADC.
   */
  async startSwitch(input: {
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
    const paths = await this.getPathsFn();
    await this.ensureBootRecovery();
    const cur = await readJsonSession(paths);

    // Concurrency & duplicate switch lock check
    if (this.fsmLock || TRANSIENT_FSM_STATES.has(cur.state)) {
      if (cur.state === 'AWAITING_CONFIRMATION') {
        throw new Error('이미 사용자 확인을 대기 중인 계정 전환 작업이 있습니다. 먼저 확인하거나 취소해 주세요.');
      }
      if (
        cur.state === 'AWAITING_USER_LOGIN' ||
        cur.state === 'AWAITING_AUTH_RESULT' ||
        cur.state === 'USER_ACTION_REQUIRED' ||
        cur.state === 'CONSENT_REQUIRED'
      ) {
        throw new Error('이미 Google 로그인 완료를 대기 중입니다. 인증을 마치거나 취소해 주세요.');
      }
      const err = new Error('DUPLICATE_SWITCH: 이미 다른 계정 전환/인증 작업이 실행 중입니다.');
      err.name = 'DuplicateSwitchError';
      throw err;
    }

    if (cur.state === 'RECOVERY_REQUIRED' || cur.state === 'ACCOUNT_MISMATCH' || cur.state === 'REAUTH_REQUIRED') {
      throw new Error(`이전 작업의 복구(${cur.state})가 필요합니다. 먼저 재시도/확정 또는 초기화를 진행해 주세요.`);
    }

    this.fsmLock = true;
    const ac = new AbortController();
    this.activeAbortController = ac;
    this.activeOAuthUrl = null;
    this.activeOobHandle = null;
    this.activeBrowserLaunch = null;

    try {
      const reg = await readAccountsRegistry(paths);
      const operation = input.operation ?? 'switch';
      let target: AccountProfile | undefined = input.targetAccountId
        ? reg.accounts.find((a) => a.id === input.targetAccountId)
        : undefined;

      if (input.targetAccountId && !target) {
        throw new Error(`대상 계정을 찾을 수 없습니다: ${input.targetAccountId}`);
      }

      const authMethod: AuthMethodId =
        input.authMethod ?? target?.authMethod ?? 'oauth-personal';
      const expectedEmail = input.expectedEmail?.trim() || target?.email || null;

      // Resolve effective switch mode (Section 7)
      const resolvedSwitchMode: AccountPreferredSwitchMode | null =
        operation === 'logout'
          ? null
          : input.switchMode ??
            target?.preferredSwitchMode ??
            (authMethod === 'gemini-api-key'
              ? 'api-key'
              : authMethod === 'agent-platform'
                ? 'adc'
                : operation === 'switch'
                  ? 'browser-auto'
                  : null);

      const useBrowserOrchestrator =
        resolvedSwitchMode === 'browser-auto' ||
        resolvedSwitchMode === 'browser-semi-auto';

      const mode: 'automatic' | 'semi-automatic' | 'manual' =
        authMethod === 'gemini-api-key' ||
        authMethod === 'agent-platform' ||
        resolvedSwitchMode === 'windows-worker' ||
        resolvedSwitchMode === 'remote-worker' ||
        resolvedSwitchMode === 'browser-auto'
          ? 'automatic'
          : authMethod === 'terminal-login' && !useBrowserOrchestrator
            ? 'manual'
            : 'semi-automatic';

      const prevAcc = reg.accounts.find((a) => a.id === reg.activeAccountId) ?? null;
      const sessionId = `auth-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
      const now = new Date().toISOString();

      let session: AuthSwitchSession = {
        ...createIdleSwitchSession(),
        id: sessionId,
        operation,
        mode,
        switchModeUsed: resolvedSwitchMode,
        oauthFlow:
          resolvedSwitchMode === 'windows-worker' || resolvedSwitchMode === 'remote-worker'
            ? 'worker'
            : authMethod === 'gemini-api-key' || authMethod === 'agent-platform'
              ? 'isolated-env'
              : input.useOobTargetBrowser
                ? 'oob-login'
                : authMethod === 'terminal-login' && !useBrowserOrchestrator
                  ? 'manual'
                  : 'loopback',
        state: 'IDLE',
        targetAccountId: target?.id ?? null,
        expectedEmail,
        previousAccountId: prevAcc?.id ?? null,
        previousEmail: prevAcc?.email ?? null,
        authMethod,
        browserProfileId: input.browserProfileId ?? target?.linkedBrowserProfileId ?? null,
        startedAt: now,
        updatedAt: now,
        stateEnteredAt: now,
        timeoutMs: this.timings.checkingMs,
      };

      // Step 1: CHECKING_SESSION
      session = await this.transitionFsm(
        paths,
        session,
        'CHECKING_SESSION',
        1,
        '1단계: 현재 세션 및 작업 충돌 검사',
        '현재 인증 상태와 실행 중인 작업을 점검합니다.',
        { timeoutMs: this.timings.checkingMs },
      );

      const [{ activeSession }, conflicts] = await withTimeout(
        Promise.all([
          this.syncActiveAccountMetadata(paths, { refreshUsage: false }),
          this.detectConflicts(paths),
        ]),
        this.timings.checkingMs,
        '세션 및 작업 충돌 검사 시간 초과',
      );

      const previousAccRefreshed = (await readAccountsRegistry(paths)).accounts.find(
        (a) => a.id === (session.previousAccountId || reg.activeAccountId),
      );
      if (previousAccRefreshed) {
        session.previousAccountId = previousAccRefreshed.id;
        session.previousEmail = previousAccRefreshed.email;
      } else if (activeSession.email) {
        session.previousEmail = activeSession.email;
      }

      session.conflicts = conflicts;

      // Worker delegation mode (`windows-worker` / `remote-worker`)
      if (
        target &&
        (resolvedSwitchMode === 'windows-worker' || resolvedSwitchMode === 'remote-worker') &&
        this.workerSwitchHandler
      ) {
        session = await this.transitionFsm(
          paths,
          session,
          'PREPARING_SWITCH',
          3,
          '3단계: 독립 Worker 자동 전환 준비',
          `독립 Worker('${target.alias}') 자동 전환을 요청합니다.`,
        );
        const workerReport = await this.workerSwitchHandler(target);
        if (workerReport?.ok) {
          session = await this.transitionFsm(
            paths,
            session,
            'REFRESHING_DATA',
            15,
            '15단계: Worker 모델 · 사용량 · 대화 동기화',
            `독립 Worker('${workerReport.targetEmail || target.alias}') 자동 전환이 완료되었습니다.`,
            {
              actualVerifiedEmail: workerReport.targetEmail,
              errorCode: 'NONE',
              authActionRequired: false,
            },
          );
          this.fsmLock = false;
          this.activeAbortController = null;
          const done = await this.transitionFsm(
            paths,
            session,
            'COMPLETED',
            17,
            '17단계: 독립 Worker 자동 전환 완료',
            `브라우저 재로그인 없이 '${workerReport.targetEmail || target.alias}' Worker로 즉시 전환되었습니다.`,
          );
          await this.recordHistory(paths, done);
          return done;
        }
        if (workerReport?.reauthRequired) {
          session = await this.transitionFsm(
            paths,
            session,
            'REAUTH_REQUIRED',
            9,
            'Worker 인증 만료 — 재인증 또는 브라우저 폴백 필요',
            workerReport.errorMessage || 'Worker의 Google OAuth 세션이 만료되어 재인증이 필요합니다.',
            {
              errorCode: 'REAUTH_REQUIRED',
              errorMessage: workerReport.errorMessage,
              authActionRequired: true,
              autoFallbackToSemiAuto: true,
              autoFallbackReason: 'Worker 인증 만료 감지',
              recoveryHint: 'Worker 재인증을 진행하거나 브라우저 연동 전환으로 전환하세요.',
            },
          );
          this.fsmLock = false;
          this.activeAbortController = null;
          await this.recordHistory(paths, session);
          return session;
        }
        // If no linked worker exists or worker unavailable, fall through cleanly to browser fallback if user wants or fail
        if (workerReport && !workerReport.ok) {
          this.fsmLock = false;
          this.activeAbortController = null;
          const failed = await this.transitionFsm(
            paths,
            session,
            'FAILED',
            3,
            '독립 Worker 전환 실패',
            workerReport.errorMessage || '연결된 독립 Worker 전환에 실패했습니다.',
            {
              errorCode: 'LS_DISCONNECTED',
              errorMessage: workerReport.errorMessage || 'Worker 미연결',
              recoveryHint: 'Worker 상태를 확인하거나 브라우저 연동 모드로 전환하세요.',
            },
          );
          await this.recordHistory(paths, failed);
          return failed;
        }
      }

      // Step 2: CHECKING_BROWSER_PROFILE (when browser-linked orchestrator is active)
      let resolvedProfile: BrowserProfileRecord | null = null;
      if (useBrowserOrchestrator && operation !== 'logout') {
        session = await this.transitionFsm(
          paths,
          session,
          'CHECKING_BROWSER_PROFILE',
          2,
          '2단계: 대상 브라우저 프로필 확인',
          `${expectedEmail || target?.alias || '대상 계정'}에 연결된 Chrome/Edge 프로필 존재 여부를 확인합니다.`,
          { timeoutMs: this.timings.checkingMs },
        );

        await this.browserProfiles.scanAndSyncProfiles(paths).catch(() => null);
        resolvedProfile = await this.browserProfiles.resolveProfileForAccount(paths, {
          browserProfileId: session.browserProfileId,
          accountId: target?.id ?? null,
          expectedEmail,
        });

        if (resolvedProfile) {
          const profileCheck = await this.browserProfiles.verifyProfileReady(resolvedProfile);
          if (!profileCheck.ok) {
            this.fsmLock = false;
            this.activeAbortController = null;
            const errCode = profileCheck.errorCode ?? 'PROFILE_MISSING';
            const failed = await this.transitionFsm(
              paths,
              session,
              'FAILED',
              2,
              '브라우저 프로필 검증 실패',
              profileCheck.reason || '연결된 브라우저 또는 프로필 폴더를 찾을 수 없습니다.',
              {
                browserProfileId: resolvedProfile.id,
                browserProfileName: resolvedProfile.displayName,
                browserEngine: resolvedProfile.engine,
                errorCode: errCode,
                errorMessage: profileCheck.reason || errCode,
                recoveryHint: '브라우저 프로필 연결을 다시 검색하거나 다른 프로필을 지정하세요.',
              },
            );
            await this.recordHistory(paths, failed);
            return failed;
          }
          session.browserProfileId = resolvedProfile.id;
          session.browserProfileName = resolvedProfile.displayName;
          session.browserEngine = resolvedProfile.engine;
          if (!resolvedProfile.isDefaultOsBrowserProfile && input.useOobTargetBrowser === undefined) {
            session.oauthFlow = 'oob-login';
          }
        } else if (input.requireLinkedBrowserProfile) {
          this.fsmLock = false;
          this.activeAbortController = null;
          const failed = await this.transitionFsm(
            paths,
            session,
            'FAILED',
            2,
            '연결된 브라우저 프로필 없음',
            '대상 계정에 매핑된 Chrome/Edge 프로필을 찾지 못했습니다.',
            {
              errorCode: 'PROFILE_MISSING',
              errorMessage: '계정과 연결된 Chrome/Edge 프로필이 없습니다.',
              recoveryHint: '계정 카드에서 Chrome 또는 Edge 프로필을 먼저 연결하세요.',
            },
          );
          await this.recordHistory(paths, failed);
          return failed;
        } else {
          session.autoFallbackToSemiAuto = true;
          session.autoFallbackReason =
            '매핑된 브라우저 프로필이 없어 OS 기본 브라우저 반자동 전환으로 진행합니다.';
        }

        session = await this.transitionFsm(
          paths,
          session,
          'PREPARING_SWITCH',
          3,
          '3단계: 전환 및 작업 안전 준비',
          resolvedProfile
            ? `브라우저 프로필 '${resolvedProfile.displayName}'(${resolvedProfile.detectedEmail || '이메일 미표시'}) 준비 완료`
            : '기본 브라우저 OAuth 전환을 준비합니다.',
        );
      }

      const needsConfirmation =
        !input.confirmed &&
        ((conflicts.hasConflicts && !input.ignoreConflicts) ||
          operation === 'logout' ||
          (!useBrowserOrchestrator && mode !== 'automatic'));

      if (needsConfirmation) {
        const confirmMsg = conflicts.hasConflicts
          ? `${conflicts.confirmationReason} 계속하면 기존 작업 상태를 저장한 뒤 진행합니다.`
          : operation === 'logout'
            ? '공식 인터페이스를 통해 현재 Antigravity 인증 세션에서 로그아웃합니다.'
            : `공유 OS 키링을 로그아웃한 후 ${
                expectedEmail ? `'${expectedEmail}'` : '새 Google 계정'
              }으로 직접 인증을 진행합니다.`;

        session = await this.transitionFsm(
          paths,
          session,
          'AWAITING_CONFIRMATION',
          5,
          '5단계: 전환 및 작업 중단 사용자 확인 대기',
          confirmMsg,
          {
            authActionRequired: true,
            authInstructions: confirmMsg,
            timeoutMs: this.timings.confirmationMs,
          },
        );

        // Start confirmation timeout watchdog cleanly
        this.armConfirmationTimeout(sessionId, this.timings.confirmationMs);
        this.fsmLock = false;
        return session;
      }

      // Proceed cleanly through Steps 4 -> 17
      return await this.continueConfirmedSwitch(paths, session, ac, {
        ignoreConflicts: Boolean(input.ignoreConflicts),
        forceManualLoginWait: Boolean(input.forceManualLoginWait),
        resolvedProfile,
        useBrowserOrchestrator,
      });
    } catch (err) {
      this.fsmLock = false;
      this.activeAbortController = null;
      const pathsNow = await this.getPathsFn();
      const latest = await readJsonSession(pathsNow);
      const classified = classifyNetworkOrProcessError(err);
      const terminalState: AuthFsmState =
        classified.code === 'AUTH_TIMEOUT'
          ? 'TIMEOUT'
          : classified.code === 'AUTH_CANCELLED'
            ? 'CANCELLED'
            : 'FAILED';
      const done = await this.transitionFsm(
        pathsNow,
        latest,
        terminalState,
        latest.currentStep || 1,
        '계정 전환 오류',
        classified.message,
        {
          errorCode: classified.code,
          errorMessage: classified.message,
          recoveryHint: '네트워크 및 Antigravity 실행 상태를 확인한 후 다시 시도하세요.',
        },
      );
      await this.recordHistory(pathsNow, done);
      return done;
    }
  }

  private armConfirmationTimeout(sessionId: string, ms: number): void {
    if (this.activeConfirmationTimer) {
      clearTimeout(this.activeConfirmationTimer);
    }
    this.activeConfirmationTimer = setTimeout(() => {
      void (async () => {
        const paths = await this.getPathsFn();
        const cur = await readJsonSession(paths);
        if (cur.id === sessionId && cur.state === 'AWAITING_CONFIRMATION') {
          await this.transitionFsm(
            paths,
            cur,
            'TIMEOUT',
            cur.currentStep,
            '확인 대기 시간 초과',
            '사용자 확인 대기 시간이 만료되었습니다.',
            {
              errorCode: 'AUTH_TIMEOUT',
              errorMessage: '사용자 확인 대기 시간이 만료되었습니다.',
              authActionRequired: false,
            },
          );
        }
      })();
    }, ms);
  }

  async confirmSwitch(options?: {
    sessionId?: string;
    ignoreConflicts?: boolean;
    forceManualLoginWait?: boolean;
  }): Promise<AuthSwitchSession> {
    const paths = await this.getPathsFn();
    const session = await readJsonSession(paths);
    if (session.state !== 'AWAITING_CONFIRMATION') {
      throw new Error(`확인 대기 상태가 아닙니다 (현재: ${session.state}).`);
    }
    if (options?.sessionId && session.id !== options.sessionId) {
      throw new Error('요청한 전환 세션 ID가 일치하지 않습니다.');
    }
    if (this.activeConfirmationTimer) {
      clearTimeout(this.activeConfirmationTimer);
      this.activeConfirmationTimer = null;
    }

    this.fsmLock = true;
    const ac = new AbortController();
    this.activeAbortController = ac;

    const useBrowserOrchestrator =
      session.switchModeUsed === 'browser-auto' ||
      session.switchModeUsed === 'browser-semi-auto';
    const resolvedProfile = useBrowserOrchestrator
      ? await this.browserProfiles.resolveProfileForAccount(paths, {
          browserProfileId: session.browserProfileId,
          accountId: session.targetAccountId,
          expectedEmail: session.expectedEmail,
        })
      : null;

    return this.continueConfirmedSwitch(paths, session, ac, {
      ignoreConflicts: Boolean(options?.ignoreConflicts),
      forceManualLoginWait: Boolean(options?.forceManualLoginWait),
      resolvedProfile,
      useBrowserOrchestrator,
    });
  }

  private async continueConfirmedSwitch(
    paths: AntigravityPaths,
    sessionInput: AuthSwitchSession,
    ac: AbortController,
    opts: {
      ignoreConflicts: boolean;
      forceManualLoginWait: boolean;
      resolvedProfile?: BrowserProfileRecord | null;
      useBrowserOrchestrator?: boolean;
    },
  ): Promise<AuthSwitchSession> {
    let session = { ...sessionInput, authActionRequired: false };
    let loggedOutApplied = false;
    const useBrowser = Boolean(opts.useBrowserOrchestrator);

    try {
      // Step 4: SAVING_STATE
      session = await this.transitionFsm(
        paths,
        session,
        'SAVING_STATE',
        4,
        '4단계: 기존 세션 및 작업 상태 보존',
        '현재 계정 할당량 캐시와 실행 중인 대화 스냅샷을 안전하게 백업합니다.',
        { timeoutMs: this.timings.savingMs },
      );

      const snapshotId = await withTimeout(
        (async () => {
          const reg = await readAccountsRegistry(paths);
          const prevProfile = reg.accounts.find(
            (a) => a.id === session.previousAccountId,
          );
          const sid = `snap-${Date.now().toString(36)}`;
          await savePreSwitchBackup(paths, {
            snapshotId: sid,
            createdAt: new Date().toISOString(),
            previousAccountId: session.previousAccountId,
            previousEmail: session.previousEmail,
            activeConversationsCount:
              session.conflicts?.runningConversations.length ?? 0,
            runningConversationIds:
              session.conflicts?.runningConversations.map((c) => c.id) ?? [],
            isolatedRuntimesStopped: [],
            previousQuotaSnapshot: prevProfile?.quotaSnapshot ?? null,
          });
          return sid;
        })(),
        this.timings.savingMs,
        '상태 백업 시간 초과',
      );
      session.savedStateSnapshotId = snapshotId;

      // Step 2/3 conflict handling: STOPPING_AGENTS
      const hasAgents =
        (session.conflicts?.runningIsolatedRuntimes.length ?? 0) > 0 ||
        (session.conflicts?.runningConversations.length ?? 0) > 0;
      if (hasAgents) {
        session = await this.transitionFsm(
          paths,
          session,
          'STOPPING_AGENTS',
          3,
          '2~3단계: 관리 중인 에이전트 안전 종료 및 충돌 정리',
          '관리 중인 격리 런타임을 안전하게 종료하고 작업 충돌을 정리합니다.',
          { timeoutMs: this.timings.stoppingMs },
        );

        const stoppedIds = this.acp.stopAllIsolatedRuntimes();
        if (
          (session.conflicts?.runningConversations.length ?? 0) > 0 &&
          !opts.ignoreConflicts
        ) {
          return this.transitionFsm(
            paths,
            session,
            'FAILED',
            3,
            '실행 중인 에이전트 작업 충돌로 중단',
            `Antigravity 내 실행 중인 대화(${session.conflicts?.runningConversations.length}개)는 외부 강제 종료 API가 없어 자동 중단할 수 없습니다. 작업 완료 후 진행하거나 '충돌 무시하고 계속'을 선택하세요.`,
            {
              errorCode: 'BUSY_AGENT_CONFLICT',
              errorMessage: '실행 중인 대화가 있어 안전을 위해 전환을 중단했습니다.',
              recoveryHint: '실행 중인 대화가 끝난 뒤 다시 시도하거나 충돌 무시 옵션을 사용하세요.',
            },
          );
        }
        if (stoppedIds.length > 0) {
          session.history.push({
            timestamp: new Date().toISOString(),
            fromState: 'STOPPING_AGENTS',
            toState: 'STOPPING_AGENTS',
            stepNumber: 3,
            message: `격리 ACP 런타임 ${stoppedIds.length}개 종료 완료`,
          });
        }
      }

      const authMethod: AuthMethodId = session.authMethod ?? 'oauth-personal';
      const isIsolatedMode =
        authMethod === 'gemini-api-key' || authMethod === 'agent-platform';

      // Step 5/6: LOGGING_OUT (official ACP logout interface for OS keyring sessions)
      if (!isIsolatedMode) {
        session = await this.transitionFsm(
          paths,
          session,
          'LOGGING_OUT',
          useBrowser ? 5 : 6,
          useBrowser
            ? '5단계: 공식 로그아웃 인터페이스 실행 (ACP logout)'
            : '6단계: 공식 로그아웃 인터페이스 실행 (ACP logout)',
          'Antigravity ACP 공식 logout 메서드로 현재 키링 인증 세션을 해제합니다.',
          { timeoutMs: this.timings.logoutMs },
        );

        await this.acp.invokeLogout(paths, {
          timeoutMs: this.timings.logoutMs,
          signal: ac.signal,
        });
        loggedOutApplied = true;

        // Mark previous OAuth account as unauthenticated cleanly
        const regAfterLogout = await readAccountsRegistry(paths);
        for (const a of regAfterLogout.accounts) {
          if (a.id === session.previousAccountId || a.authStatus === 'active_verified') {
            a.authStatus = 'unauthenticated';
            a.updatedAt = new Date().toISOString();
          }
        }
        regAfterLogout.activeAccountId = null;
        await writeAccountsRegistry(paths, regAfterLogout);

        if (session.operation === 'logout') {
          await this.emitEventFn('account.logout', '공식 ACP 로그아웃 완료', {
            previousEmail: session.previousEmail,
          });
          this.fsmLock = false;
          this.activeAbortController = null;
          return this.transitionFsm(
            paths,
            session,
            'COMPLETED',
            15,
            '로그아웃 완료',
            'OS 키링 인증 세션이 공식 인터페이스로 해제되었습니다.',
            { authActionRequired: false, errorCode: 'NONE' },
          );
        }
      } else {
        // Isolated API Key / ADC mode does not destroy shared OS keyring
        session = await this.transitionFsm(
          paths,
          session,
          'LOGGING_OUT',
          6,
          '6단계: 기존 격리 런타임 세션 정리',
          `격리 프로필(${authMethod}) 전환을 위해 공유 OS 키링은 유지하고 격리 런타임만 정리합니다.`,
          { timeoutMs: 3000 },
        );
      }

      // Step 7: STARTING_AUTH (for legacy / isolated modes; Browser Orchestrator uses STARTING_OAUTH -> OPENING_BROWSER)
      if (!useBrowser || isIsolatedMode) {
        session = await this.transitionFsm(
          paths,
          session,
          'STARTING_AUTH',
          7,
          '7단계: 공식 로그인 인터페이스 실행',
          `${authMethod} 인증 인터페이스를 시작합니다.`,
          { timeoutMs: this.timings.startingAuthMs },
        );
      }

      if (isIsolatedMode) {
        // Automatic isolated profile verification without browser OAuth!
        const reg = await readAccountsRegistry(paths);
        const target = reg.accounts.find((a) => a.id === session.targetAccountId);
        if (!target) {
          throw new Error('전환 대상 격리 프로필을 찾을 수 없습니다.');
        }
        const rt = await this.acp.startIsolatedRuntime(paths, target);
        if (rt.status !== 'running') {
          return this.transitionFsm(
            paths,
            session,
            'FAILED',
            10,
            '격리 프로필 인증/실행 실패',
            rt.error || '격리 런타임 시작 실패',
            {
              errorCode: 'AUTH_EXPIRED',
              errorMessage: rt.error || '격리 프로필 자격 증명을 확인할 수 없습니다.',
              recoveryHint: `환경 변수(${target.envVarRef || 'GEMINI_API_KEY / ADC'}) 설정 여부를 확인해 주세요.`,
            },
          );
        }

        const nowIso = new Date().toISOString();
        target.authStatus = 'active_verified';
        target.availableModels = rt.activeModels;
        target.userTierName = rt.userTierName ?? target.userTierName;
        target.lastLoginAt = nowIso;
        target.lastUsedAt = nowIso;
        target.lastVerifiedAt = nowIso;
        target.updatedAt = nowIso;
        await writeAccountsRegistry(paths, reg);

        session = await this.transitionFsm(
          paths,
          session,
          'VERIFYING_ACCOUNT',
          10,
          '10단계: 격리 프로필 활성 검증',
          `격리 런타임 '${target.alias}' (PID ${rt.pid ?? '-'}) 검증 완료`,
        );

        session = await this.transitionFsm(
          paths,
          session,
          'RECONNECTING',
          12,
          '11~12단계: 런타임 · MCP 연결 재검증',
          '시스템 상태 및 MCP 구성을 재검증합니다.',
        );
        await getCustomizationsInventory(this.api, paths).catch(() => null);

        session = await this.transitionFsm(
          paths,
          session,
          'REFRESHING_USAGE',
          14,
          '13~14단계: 모델 목록 및 상태 동기화',
          `사용 가능 모델 ${rt.activeModels.length}개 확인 완료 (API 키 모드는 계량 할당량 미지원)`,
        );

        this.fsmLock = false;
        this.activeAbortController = null;
        await this.emitEventFn('account.switched', `격리 런타임 활성화: ${target.alias}`, {
          accountId: target.id,
          mode: 'automatic',
        });
        const done = await this.transitionFsm(
          paths,
          session,
          'COMPLETED',
          17,
          '17단계: 격리 프로필 전환 완료',
          `격리 런타임 '${target.alias}' 전환 및 동기화를 완료했습니다.`,
          { errorCode: 'NONE', authActionRequired: false },
        );
        await this.recordHistory(paths, done);
        return done;
      }

      // Browser-Linked Auto / Semi-Auto OAuth Orchestrator (Sections 4, 5, 6, 7)
      const isTerminal = authMethod === 'terminal-login' && !useBrowser;
      const terminalCmd = 'agy acp --login';

      if (!useBrowser) {
        // Legacy semi-automatic / terminal path preserved cleanly
        const authMsg = isTerminal
          ? `터미널에서 '${terminalCmd}'를 실행해 표시된 URL 인증 코드를 입력한 뒤 '인증 완료 확인'을 눌러 주세요.`
          : `새로 열린 Google 로그인 브라우저 창에서 ${
              session.expectedEmail ? `'${session.expectedEmail}'` : '전환할'
            } 계정을 선택해 로그인을 완료해 주세요.`;

        session = await this.transitionFsm(
          paths,
          session,
          'AWAITING_USER_LOGIN',
          8,
          '8~9단계: Google 계정 선택 및 사용자 인증 대기',
          authMsg,
          {
            authActionRequired: true,
            authInstructions: authMsg,
            terminalLoginCommand: isTerminal ? terminalCmd : null,
            timeoutMs: this.timings.awaitingLoginMs,
          },
        );

        const authTask = !isTerminal
          ? this.acp
              .invokeAuthenticate(paths, authMethod, {
                timeoutMs: this.timings.awaitingLoginMs,
                signal: ac.signal,
              })
              .catch((err) => ({ err }))
          : Promise.resolve(null);

        this.activeAuthPromise = authTask;
        void this.monitorUserLoginAndFinish(
          paths,
          session.id!,
          authTask,
          ac,
          opts.forceManualLoginWait,
          false,
        );
        return session;
      }

      // Unified Browser Orchestrator (Loopback targeted profile OR OOB URL targeting)
      const prof = opts.resolvedProfile ?? null;
      const targetFlow =
        session.oauthFlow === 'oob-login' ? 'oob-login' : 'loopback';

      session = await this.transitionFsm(
        paths,
        session,
        'STARTING_OAUTH',
        6,
        '6단계: 공식 OAuth 인증 요청 초기화',
        prof
          ? `프로필 '${prof.displayName}'(${prof.detectedEmail || 'Google 세션'})으로 공식 OAuth 인증(${targetFlow})을 시작합니다.`
          : 'OS 기본 브라우저로 공식 Google OAuth 인증을 시작합니다.',
        { timeoutMs: this.timings.startingAuthMs },
      );

      let browserClosedEarlyErr: string | null = null;

      if (targetFlow === 'oob-login') {
        // OOB exact URL capture (`agy acp --login`) -> launch exact Chrome/Edge profile directly with unmodified URL
        let capturedUrl: string | null = null;
        let urlResolve!: (u: string | null) => void;
        const urlPromise = new Promise<string | null>((r) => {
          urlResolve = r;
        });
        const oobHandle = await this.acp.startOobLogin(paths, {
          signal: ac.signal,
          onAuthUrl: (u) => {
            if (!capturedUrl) {
              capturedUrl = u;
              this.activeOAuthUrl = u;
              urlResolve(u);
            }
          },
        });
        this.activeOobHandle = oobHandle;

        const firstUrl = await Promise.race([
          urlPromise,
          new Promise<null>((r) =>
            setTimeout(() => r(null), this.timings.oobWaitUrlMs),
          ),
        ]);

        if (!firstUrl) {
          oobHandle.kill();
          this.activeOobHandle = null;
          throw new Error('agy acp --login 에서 공식 Google OAuth URL을 수신하지 못했습니다.');
        }

        const safeUrlPreview = summarizeOAuthUrlSafe(firstUrl);
        session = await this.transitionFsm(
          paths,
          session,
          'OPENING_BROWSER',
          7,
          '7단계: 지정 브라우저 프로필에서 공식 OAuth URL 열기',
          prof
            ? `${prof.engine.toUpperCase()} 프로필 '${prof.displayName}'에서 Google OAuth 인증 페이지를 엽니다.`
            : '브라우저에서 공식 OAuth 인증 페이지를 엽니다.',
          { oauthUrlPreview: safeUrlPreview },
        );

        if (prof) {
          const launchRes = await this.browserProfiles.launchBrowserProfile(prof, {
            url: firstUrl,
            onProcessClose: (code, _sig, earlyHandoff) => {
              if (!earlyHandoff && code !== null && code !== 0) {
                browserClosedEarlyErr = `대상 브라우저 창이 비정상 종료(코드 ${code})되었습니다.`;
              }
            },
          });
          this.activeBrowserLaunch = launchRes;
          if (!launchRes.ok) {
            oobHandle.kill();
            this.activeOobHandle = null;
            const errCode = launchRes.errorCode || 'BROWSER_LAUNCH_FAILED';
            const failed = await this.transitionFsm(
              paths,
              session,
              'RECOVERY_REQUIRED',
              7,
              '브라우저 실행 실패',
              launchRes.errorMessage || '브라우저 실행 실패',
              {
                errorCode: errCode,
                errorMessage: launchRes.errorMessage || errCode,
                authActionRequired: true,
                recoveryHint: '브라우저 설치 상태 및 프로필 경로를 확인한 후 다시 시도하세요.',
              },
            );
            this.fsmLock = false;
            this.activeAbortController = null;
            await this.browserProfiles
              .recordAuthOutcome(paths, prof.id, {
                ok: false,
                errorMessage: launchRes.errorMessage || errCode,
              })
              .catch(() => {});
            await this.recordHistory(paths, failed);
            return failed;
          }
        }

        const oobMsg = prof
          ? `${prof.engine.toUpperCase()} '${prof.displayName}' 창에 열린 Google OAuth에서 ${
              session.expectedEmail || '대상 계정'
            }을 승인한 뒤, 리디렉션된 URL 또는 인증 코드를 아래에 붙여넣어 주세요.`
          : '열린 브라우저에서 Google 인증을 완료한 뒤 인증 코드를 입력해 주세요.';

        session = await this.transitionFsm(
          paths,
          session,
          'USER_ACTION_REQUIRED',
          9,
          '9단계: 사용자 인증 승인 및 콜백 코드 입력 대기',
          oobMsg,
          {
            authActionRequired: true,
            userActionKind: 'oob_code',
            authInstructions: oobMsg,
            oauthUrlPreview: safeUrlPreview,
            autoFallbackToSemiAuto: true,
            autoFallbackReason:
              session.autoFallbackReason ||
              'OOB 타겟 브라우저 모드: 리디렉션 코드 붙여넣기 1회 필요',
            timeoutMs: this.timings.awaitingLoginMs,
          },
        );
        await this.emitEventFn('account.user_action_required', oobMsg, {
          accountId: session.targetAccountId,
          browserProfileId: prof?.id ?? null,
          kind: 'oob_code',
        });

        const oobAuthTask = oobHandle.done.then((res) =>
          res.ok ? res : { err: new Error(res.error || 'OOB 인증 실패') },
        );
        this.activeAuthPromise = oobAuthTask;
        void this.monitorUserLoginAndFinish(
          paths,
          session.id!,
          oobAuthTask,
          ac,
          opts.forceManualLoginWait,
          true,
          () => browserClosedEarlyErr,
        );
        return session;
      }

      // Default Loopback Browser Orchestrator: activate exact Chrome/Edge profile window before `agy` invokes OS handler
      session = await this.transitionFsm(
        paths,
        session,
        'OPENING_BROWSER',
        7,
        '7단계: 대상 계정의 브라우저 프로필 창 활성화',
        prof
          ? `'${prof.displayName}'(${prof.detectedEmail || prof.profileDirectory}) 브라우저 프로필 창을 전면에 활성화합니다.`
          : 'OS 기본 브라우저로 OAuth 인증 창 실행을 준비합니다.',
      );

      if (prof) {
        const launchRes = await this.browserProfiles.launchBrowserProfile(prof, {
          url: 'about:blank',
          onProcessClose: (code, _sig, earlyHandoff) => {
            if (!earlyHandoff && code !== null && code !== 0) {
              browserClosedEarlyErr = `브라우저 창이 인증 완료 전에 비정상 종료(코드 ${code})되었습니다.`;
            }
          },
        });
        this.activeBrowserLaunch = launchRes;
        if (!launchRes.ok) {
          const errCode = launchRes.errorCode || 'BROWSER_LAUNCH_FAILED';
          const failed = await this.transitionFsm(
            paths,
            session,
            'RECOVERY_REQUIRED',
            7,
            '브라우저 프로필 실행 실패',
            launchRes.errorMessage || '브라우저 실행 실패',
            {
              errorCode: errCode,
              errorMessage: launchRes.errorMessage || errCode,
              authActionRequired: true,
              recoveryHint: 'Chrome/Edge 실행 경로와 프로필 존재 여부를 확인하세요.',
            },
          );
          this.fsmLock = false;
          this.activeAbortController = null;
          await this.browserProfiles
            .recordAuthOutcome(paths, prof.id, {
              ok: false,
              errorMessage: launchRes.errorMessage || errCode,
            })
            .catch(() => {});
          await this.recordHistory(paths, failed);
          return failed;
        }
      }

      session = await this.transitionFsm(
        paths,
        session,
        'REUSING_BROWSER_SESSION',
        8,
        '8단계: 기존 브라우저 Google 로그인 세션 활용 OAuth 요청',
        prof
          ? `활성화된 '${prof.displayName}' 세션에 공식 OAuth URL을 전달하고 기존 Google 로그인 상태를 활용합니다.`
          : '기존 Google 로그인 세션으로 공식 OAuth 인증을 진행합니다.',
      );

      session = await this.transitionFsm(
        paths,
        session,
        'AWAITING_AUTH_RESULT',
        9,
        '9단계: 공식 OAuth 인증 콜백 대기',
        'Google OAuth 응답(무인 완료 또는 사용자 승인 대기)을 감지하고 있습니다.',
        {
          authActionRequired: false,
          authInstructions: prof
            ? `'${prof.displayName}' 브라우저 창에서 인증 진행 중입니다.`
            : '브라우저에서 인증 진행 중입니다.',
          timeoutMs: this.timings.awaitingLoginMs,
        },
      );

      const authTask = this.acp
        .invokeAuthenticate(paths, authMethod, {
          timeoutMs: this.timings.awaitingLoginMs,
          signal: ac.signal,
        })
        .catch((err) => ({ err }));

      this.activeAuthPromise = authTask;
      void this.monitorUserLoginAndFinish(
        paths,
        session.id!,
        authTask,
        ac,
        opts.forceManualLoginWait,
        true,
        () => browserClosedEarlyErr,
      );
      return session;
    } catch (err) {
      this.fsmLock = false;
      this.activeAbortController = null;
      const classified = classifyNetworkOrProcessError(err);
      if (loggedOutApplied) {
        const recov = await this.transitionFsm(
          paths,
          session,
          'RECOVERY_REQUIRED',
          session.currentStep,
          '인증 중 오류 — 복구 필요',
          classified.message,
          {
            errorCode: classified.code,
            errorMessage: classified.message,
            authActionRequired: true,
            recoveryHint: '이미 로그아웃된 상태입니다. 로그인 재시도 또는 현재 세션 재확인을 진행하세요.',
          },
        );
        await this.recordHistory(paths, recov);
        return recov;
      }
      const nextState: AuthFsmState =
        classified.code === 'AUTH_TIMEOUT'
          ? 'TIMEOUT'
          : classified.code === 'AUTH_CANCELLED'
            ? 'CANCELLED'
            : 'FAILED';
      const failed = await this.transitionFsm(
        paths,
        session,
        nextState,
        session.currentStep,
        '전환 실패',
        classified.message,
        {
          errorCode: classified.code,
          errorMessage: classified.message,
          authActionRequired: false,
        },
      );
      await this.recordHistory(paths, failed);
      return failed;
    }
  }

  private async monitorUserLoginAndFinish(
    paths: AntigravityPaths,
    sessionId: string,
    authTask: Promise<unknown>,
    ac: AbortController,
    forceManualWait = false,
    isBrowserOrchestrator = false,
    getBrowserErr?: () => string | null,
  ): Promise<void> {
    const startedAt = Date.now();
    const deadline = startedAt + this.timings.awaitingLoginMs;
    const waitStates = new Set<AuthFsmState>([
      'AWAITING_USER_LOGIN',
      'AWAITING_AUTH_RESULT',
      'CONSENT_REQUIRED',
      'USER_ACTION_REQUIRED',
      'REAUTH_REQUIRED',
    ]);
    let escalatedToUserAction = false;

    try {
      const acpStatus: { finished: boolean; error: string | null } = {
        finished: false,
        error: null,
      };
      void authTask.then((res) => {
        if (res && typeof res === 'object' && 'err' in res) {
          acpStatus.error =
            res.err instanceof Error ? res.err.message : String((res as { err: unknown }).err);
        } else if (res !== null) {
          acpStatus.finished = true;
        }
      });

      while (Date.now() < deadline) {
        if (ac.signal.aborted) {
          return;
        }
        const cur = await readJsonSession(paths);
        if (cur.id !== sessionId || !waitStates.has(cur.state)) {
          return;
        }

        const browserErr = getBrowserErr?.() ?? null;
        if (browserErr) {
          const recov = await this.transitionFsm(
            paths,
            cur,
            'RECOVERY_REQUIRED',
            cur.currentStep,
            '브라우저 종료 감지 — 복구 필요',
            browserErr,
            {
              errorCode: 'BROWSER_CLOSED',
              errorMessage: browserErr,
              authActionRequired: true,
              recoveryHint: '브라우저 창을 다시 열어 로그인을 마무리하거나 인증을 재시도하세요.',
            },
          );
          await this.browserProfiles
            .recordAuthOutcome(paths, cur.browserProfileId, { ok: false, errorMessage: browserErr })
            .catch(() => {});
          await this.recordHistory(paths, recov);
          return;
        }

        if (acpStatus.error) {
          const authErr = acpStatus.error;
          const classified = classifyNetworkOrProcessError(new Error(authErr));
          if (classified.code === 'AUTH_CANCELLED') {
            const cancelled = await this.transitionFsm(
              paths,
              cur,
              'CANCELLED',
              9,
              '사용자 인증 취소됨',
              'OAuth 로그인이 취소되었습니다.',
              {
                errorCode: 'AUTH_CANCELLED',
                errorMessage: authErr,
                authActionRequired: false,
              },
            );
            await this.recordHistory(paths, cancelled);
          } else if (classified.code === 'AUTH_TIMEOUT') {
            const timedOut = await this.transitionFsm(
              paths,
              cur,
              'TIMEOUT',
              9,
              '사용자 로그인 대기 시간 초과',
              '제한 시간 내에 Google 로그인이 완료되지 않았습니다.',
              {
                errorCode: 'AUTH_TIMEOUT',
                errorMessage: authErr,
                authActionRequired: true,
                recoveryHint: '복구 메뉴에서 인증을 재시도하거나 로그인 후 재확인하세요.',
              },
            );
            await this.browserProfiles
              .recordAuthOutcome(paths, cur.browserProfileId, { ok: false, errorMessage: authErr })
              .catch(() => {});
            await this.recordHistory(paths, timedOut);
          } else if (
            isBrowserOrchestrator &&
            (classified.code === 'CONSENT_REQUIRED' ||
              classified.code === 'REAUTH_REQUIRED' ||
              classified.code === 'OAUTH_ACCESS_DENIED')
          ) {
            const targetState: AuthFsmState =
              classified.code === 'REAUTH_REQUIRED' ? 'REAUTH_REQUIRED' : 'CONSENT_REQUIRED';
            const updated = await this.transitionFsm(
              paths,
              cur,
              targetState,
              9,
              targetState === 'REAUTH_REQUIRED'
                ? '9단계: 브라우저 재인증 필요 (REAUTH_REQUIRED)'
                : '9단계: Google 권한 동의 거부/요구 (CONSENT_REQUIRED)',
              authErr,
              {
                errorCode: classified.code,
                errorMessage: authErr,
                authActionRequired: true,
                autoFallbackToSemiAuto: true,
                autoFallbackReason: authErr,
                recoveryHint: '브라우저 프로필에서 다시 Google 로그인/동의를 승인한 뒤 재시도하세요.',
              },
            );
            await this.browserProfiles
              .recordAuthOutcome(paths, cur.browserProfileId, { ok: false, errorMessage: authErr })
              .catch(() => {});
            await this.recordHistory(paths, updated);
          } else {
            const recov = await this.transitionFsm(
              paths,
              cur,
              'RECOVERY_REQUIRED',
              9,
              '인증 프로세스 오류 — 복구 필요',
              authErr,
              {
                errorCode: classified.code,
                errorMessage: authErr,
                authActionRequired: true,
                recoveryHint: '다시 로그인하거나 수동 인증 완료 후 "현재 세션 재확인"을 실행하세요.',
              },
            );
            await this.browserProfiles
              .recordAuthOutcome(paths, cur.browserProfileId, { ok: false, errorMessage: authErr })
              .catch(() => {});
            await this.recordHistory(paths, recov);
          }
          return;
        }

        // Check if LS shows newly signed-in user (or ACP authenticate resolved)
        if (!forceManualWait || acpStatus.finished) {
          const live = await this.inspectLiveSession(paths);
          const lsAuthenticatedWithAccount =
            live.lsConnected &&
            live.hasValidAuth === true &&
            Boolean(live.email) &&
            (acpStatus.finished ||
              !cur.previousEmail ||
              live.email!.toLowerCase() !== cur.previousEmail.toLowerCase());

          if (acpStatus.finished || lsAuthenticatedWithAccount) {
            await this.completeLoginPostSteps(paths, cur, ac);
            return;
          }
        }

        // In browser-auto mode: if OAuth did not auto-complete within consentWatchMs (e.g. prompt=consent, 2FA, CAPTCHA, expired login),
        // seamlessly surface CONSENT_REQUIRED / USER_ACTION_REQUIRED while keeping loopback listener alive!
        if (
          isBrowserOrchestrator &&
          !escalatedToUserAction &&
          cur.state === 'AWAITING_AUTH_RESULT' &&
          Date.now() - startedAt >= this.timings.consentWatchMs
        ) {
          escalatedToUserAction = true;
          const profNote = cur.browserProfileName
            ? `'${cur.browserProfileName}'`
            : '브라우저';
          const reasonMsg = `${profNote} 창에서 Google 동의(prompt=consent)·본인 확인(비밀번호/2단계 인증/CAPTCHA) 클릭을 기다리고 있습니다.`;
          await this.transitionFsm(
            paths,
            cur,
            'CONSENT_REQUIRED',
            10,
            '10단계: Google 동의/사용자 직접 조작 대기 (CONSENT_REQUIRED)',
            reasonMsg,
            {
              authActionRequired: true,
              userActionKind: 'consent',
              authInstructions: `${profNote} 창에서 Google 계정의 '계속 / 허용' 버튼을 클릭하면 나머지 단계가 자동으로 완료됩니다.`,
              autoFallbackToSemiAuto: true,
              autoFallbackReason: 'agy.exe OAuth URL의 prompt=consent 정책 또는 Google 추가 본인 확인 대기',
            },
          );
          await this.emitEventFn('account.user_action_required', reasonMsg, {
            accountId: cur.targetAccountId,
            browserProfileId: cur.browserProfileId ?? null,
            kind: 'consent',
          });
        }

        await new Promise<void>((resolve) => {
          if (ac.signal.aborted) {
            resolve();
            return;
          }
          const t = setTimeout(() => {
            ac.signal.removeEventListener('abort', onAbort);
            resolve();
          }, this.timings.loginPollMs);
          const onAbort = () => {
            clearTimeout(t);
            resolve();
          };
          ac.signal.addEventListener('abort', onAbort, { once: true });
        });
      }

      // Timed out awaiting user browser login
      const curAtTimeout = await readJsonSession(paths);
      if (curAtTimeout.id === sessionId && waitStates.has(curAtTimeout.state)) {
        ac.abort();
        const timedOut = await this.transitionFsm(
          paths,
          curAtTimeout,
          'TIMEOUT',
          10,
          '사용자 로그인 대기 시간 초과',
          '제한 시간 내에 Google 로그인이 완료되지 않았습니다.',
          {
            errorCode: 'AUTH_TIMEOUT',
            errorMessage: 'Google OAuth 인증 제한 시간이 초과되었습니다.',
            authActionRequired: true,
            recoveryHint: '복구 메뉴에서 인증을 재시도하거나 로그인 후 재확인하세요.',
          },
        );
        await this.browserProfiles
          .recordAuthOutcome(paths, curAtTimeout.browserProfileId, {
            ok: false,
            errorMessage: 'OAuth 제한 시간 초과',
          })
          .catch(() => {});
        await this.recordHistory(paths, timedOut);
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        const curErr = await readJsonSession(paths).catch(() => null);
        if (curErr && curErr.id === sessionId && waitStates.has(curErr.state)) {
          const classified = classifyNetworkOrProcessError(err);
          const recov = await this.transitionFsm(
            paths,
            curErr,
            'RECOVERY_REQUIRED',
            curErr.currentStep,
            '로그인 감시 중 오류 발생 — 복구 필요',
            classified.message,
            {
              errorCode: classified.code,
              errorMessage: classified.message,
              authActionRequired: true,
              recoveryHint: '현재 세션 재확인 또는 인증 재시도를 실행하세요.',
            },
          ).catch(() => curErr);
          await this.recordHistory(paths, recov).catch(() => {});
        }
      }
    } finally {
      if (this.activeAbortController === ac) {
        this.activeAbortController = null;
      }
      if (this.activeOobHandle) {
        this.activeOobHandle.kill();
        this.activeOobHandle = null;
      }
      this.activeOAuthUrl = null;
      this.activeAuthPromise = null;
      this.fsmLock = false;
    }
  }

  submitSwitchCode(codeOrUrl: string): boolean {
    if (!this.activeOobHandle) return false;
    return this.activeOobHandle.submitCode(codeOrUrl);
  }

  /**
   * Executes verification, mismatch check, reconnect, data refresh, and completion after Google auth succeeds.
   */
  async completeLoginPostSteps(
    paths: AntigravityPaths,
    sessionInput: AuthSwitchSession,
    _ac?: AbortController,
    acceptMismatch = false,
  ): Promise<AuthSwitchSession> {
    const isBrowserOrch =
      sessionInput.switchModeUsed === 'browser-auto' ||
      sessionInput.switchModeUsed === 'browser-semi-auto';

    let session = await this.transitionFsm(
      paths,
      sessionInput,
      'VERIFYING_ACCOUNT',
      isBrowserOrch ? 12 : 10,
      isBrowserOrch ? '12단계: 실제 활성 계정 검증' : '10단계: 실제 활성 계정 검증',
      '인증 완료 후 실제 로그인된 계정 이메일과 권한 상태를 검증합니다.',
      { authActionRequired: false, timeoutMs: this.timings.verifyingMs },
    );

    const { activeSession, activeAccountId } = await withTimeout(
      this.syncActiveAccountMetadata(paths, { refreshUsage: false, recordLoginTime: true }),
      this.timings.verifyingMs,
      '활성 계정 검증 시간 초과',
    );

    if (!activeSession.lsConnected && !activeSession.hasValidAuth) {
      const acpCap = !this.api.isConfigured() ? await this.acp.probeCapabilities(paths) : null;
      if (!acpCap?.acpSupported) {
        const recov = await this.transitionFsm(
          paths,
          session,
          'RECOVERY_REQUIRED',
          session.currentStep,
          '활성 계정 검증 실패 (런타임 미연결)',
          activeSession.error || 'Language Server 및 ACP에서 활성 세션을 확인할 수 없습니다.',
          {
            errorCode: 'LS_DISCONNECTED',
            errorMessage: activeSession.error || 'LS 미연결',
            authActionRequired: true,
            recoveryHint: 'Antigravity 앱 또는 CLI 연결 후 "현재 세션 재확인"으로 복구하세요.',
          },
        );
        await this.recordHistory(paths, recov);
        return recov;
      }
    }

    if (activeSession.hasValidAuth === false) {
      const targetErrState: AuthFsmState = isBrowserOrch ? 'REAUTH_REQUIRED' : 'RECOVERY_REQUIRED';
      const recov = await this.transitionFsm(
        paths,
        session,
        targetErrState,
        session.currentStep,
        '인증이 완료되지 않았습니다',
        '런타임이 아직 미인증(hasValidAuth=false) 상태입니다.',
        {
          errorCode: isBrowserOrch ? 'REAUTH_REQUIRED' : 'AUTH_EXPIRED',
          errorMessage: '유효한 인증 세션이 감지되지 않았습니다.',
          authActionRequired: true,
          recoveryHint: '로그인을 완료한 뒤 다시 확인하거나 재인증을 시작하세요.',
        },
      );
      await this.recordHistory(paths, recov);
      return recov;
    }

    const actualEmail = activeSession.email;
    session.actualVerifiedEmail = actualEmail;

    // Account Mismatch Guard
    if (
      !acceptMismatch &&
      session.expectedEmail &&
      actualEmail &&
      session.expectedEmail.toLowerCase() !== actualEmail.toLowerCase()
    ) {
      const mismatchState: AuthFsmState = isBrowserOrch
        ? 'ACCOUNT_MISMATCH'
        : 'RECOVERY_REQUIRED';
      const suggestedProf = await this.browserProfiles
        .resolveProfileForAccount(paths, { expectedEmail: actualEmail })
        .catch(() => null);
      const mismatchHint = suggestedProf
        ? `'${actualEmail}' 계정을 확정하거나(연결 프로필 '${suggestedProf.displayName}' 확인), 다시 '${session.expectedEmail}' 프로필 창에서 재인증하세요.`
        : `'${actualEmail}' 계정을 그대로 사용하거나, 다시 로그아웃 후 '${session.expectedEmail}'로 로그인하세요.`;

      const mismatchSession = await this.transitionFsm(
        paths,
        session,
        mismatchState,
        session.currentStep,
        '계정 불일치 감지 (ACCOUNT_MISMATCH)',
        `요청된 계정(${session.expectedEmail})이 아니라 '${actualEmail}' 계정으로 로그인되었습니다.`,
        {
          errorCode: 'ACCOUNT_MISMATCH',
          errorMessage: `계정 불일치: 기대 '${session.expectedEmail}' / 실제 '${actualEmail}'`,
          userActionKind: 'mismatch',
          authActionRequired: true,
          recoveryHint: mismatchHint,
        },
      );
      await this.browserProfiles
        .recordAuthOutcome(paths, session.browserProfileId, {
          ok: false,
          errorMessage: `기대 계정(${session.expectedEmail})과 다른 '${actualEmail}'로 인증됨`,
        })
        .catch(() => {});
      await this.recordHistory(paths, mismatchSession);
      return mismatchSession;
    }

    // Reconnect Gateway & MCP
    session = await this.transitionFsm(
      paths,
      session,
      'RECONNECTING',
      isBrowserOrch ? 13 : 11,
      isBrowserOrch ? '13~14단계: Gateway 재연결 및 MCP 상태 갱신' : '11~12단계: 런타임 · Gateway 연결 갱신 및 MCP 재검증',
      'Gateway 연결 상태와 MCP 서버 구성을 재검증합니다.',
      { timeoutMs: this.timings.reconnectingMs },
    );

    await withTimeout(
      Promise.all([
        this.api.checkHealth(),
        getCustomizationsInventory(this.api, paths).catch(() => null),
      ]),
      this.timings.reconnectingMs,
      'Gateway/MCP 재검증 시간 초과',
    );

    // Refresh models, quota, conversations
    const refreshState: AuthFsmState = isBrowserOrch ? 'REFRESHING_DATA' : 'REFRESHING_USAGE';
    session = await this.transitionFsm(
      paths,
      session,
      refreshState,
      isBrowserOrch ? 15 : 13,
      isBrowserOrch ? '15~16단계: 모델 · 사용량 · 대화 목록 갱신' : '13~14단계: 모델 목록 · 사용량 · 대화 목록 즉시 재조회',
      '전환된 계정의 모델 목록, 남은 할당량 및 대화 목록을 새로 불러옵니다.',
      { timeoutMs: this.timings.refreshingUsageMs },
    );

    const [{ activeAccountId: verifiedAccId }, convs] = await withTimeout(
      Promise.all([
        this.syncActiveAccountMetadata(paths, {
          refreshUsage: true,
          forceQuotaRefresh: true,
          recordLoginTime: true,
        }),
        listConversations(this.api, paths, { pageSize: 100, includeArchived: false }).catch(
          () => ({ conversations: [], lsConnected: false }),
        ),
      ]),
      this.timings.refreshingUsageMs,
      '사용량 및 대화 목록 재조회 시간 초과',
    );

    // Update linked browser profile lastAuthSuccessAt cleanly
    if (session.browserProfileId) {
      await this.browserProfiles
        .recordAuthOutcome(paths, session.browserProfileId, {
          ok: true,
          verifiedEmail: actualEmail,
        })
        .catch(() => {});
    }

    const completedMsg = `${actualEmail || verifiedAccId || activeAccountId || '계정'} 검증 완료 · 대화 ${
      convs.conversations?.length ?? 0
    }건 동기화`;

    await this.emitEventFn('account.switched', `계정 전환 완료: ${completedMsg}`, {
      previousEmail: session.previousEmail,
      actualEmail,
      activeAccountId: verifiedAccId ?? activeAccountId,
    });
    await this.emitEventFn('account.quota_updated', '전환 후 계정 사용량 즉시 갱신 완료', {
      accountId: verifiedAccId ?? activeAccountId,
    });

    const completed = await this.transitionFsm(
      paths,
      session,
      'COMPLETED',
      isBrowserOrch ? 17 : 15,
      isBrowserOrch ? '17단계: 계정 전환 및 전체 동기화 완료' : '15단계: 전체 시스템 상태 동기화 완료',
      completedMsg,
      {
        errorCode: 'NONE',
        errorMessage: null,
        recoveryHint: null,
        userActionKind: null,
        authActionRequired: false,
      },
    );
    await this.recordHistory(paths, completed);
    return completed;
  }

  private async recordHistory(
    paths: AntigravityPaths,
    session: AuthSwitchSession,
  ): Promise<void> {
    if (!session.id || session.operation === 'none' || session.operation === 'logout') return;
    const started = session.startedAt ? Date.parse(session.startedAt) : Date.now();
    const completedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.now() - (Number.isFinite(started) ? started : Date.now()));
    const entry: BrowserSwitchHistoryEntry = {
      id: session.id,
      startedAt: session.startedAt || completedAt,
      completedAt,
      durationMs,
      targetAccountId: session.targetAccountId,
      targetEmail: session.expectedEmail,
      actualEmail: session.actualVerifiedEmail,
      browserProfileId: session.browserProfileId ?? null,
      modeUsed: session.switchModeUsed || 'browser-semi-auto',
      oauthFlow: session.oauthFlow || 'loopback',
      userActionRequired: Boolean(session.autoFallbackToSemiAuto || session.userActionKind),
      userActionReason: session.autoFallbackReason || session.authInstructions || null,
      finalState: session.state,
      ok: session.state === 'COMPLETED',
      errorCode: session.errorCode,
      errorMessage: session.errorMessage,
    };
    await appendSwitchHistoryStore(paths, entry).catch(() => {});
  }

  /**
   * Cancels an active switch session cleanly, aborting any pending auth process.
   */
  async cancelSwitch(sessionId?: string): Promise<AuthSwitchSession> {
    const paths = await this.getPathsFn();
    const cur = await readJsonSession(paths);
    if (sessionId && cur.id !== sessionId) {
      throw new Error('취소할 전환 세션 ID가 일치하지 않습니다.');
    }
    if (this.activeConfirmationTimer) {
      clearTimeout(this.activeConfirmationTimer);
      this.activeConfirmationTimer = null;
    }
    if (this.activeOobHandle) {
      this.activeOobHandle.kill();
      this.activeOobHandle = null;
    }
    this.activeOAuthUrl = null;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.fsmLock = false;

    if (cur.state === 'IDLE' || cur.state === 'COMPLETED') {
      return cur;
    }

    const postLogoutStates: ReadonlySet<AuthFsmState> = new Set([
      'LOGGING_OUT',
      'STARTING_AUTH',
      'STARTING_OAUTH',
      'OPENING_BROWSER',
      'REUSING_BROWSER_SESSION',
      'AWAITING_AUTH_RESULT',
      'AWAITING_USER_LOGIN',
      'USER_ACTION_REQUIRED',
      'CONSENT_REQUIRED',
    ]);
    const wasLoggedOut = postLogoutStates.has(cur.state);

    const cancelled = await this.transitionFsm(
      paths,
      cur,
      'CANCELLED',
      cur.currentStep,
      '사용자 요청으로 계정 전환 취소됨',
      wasLoggedOut
        ? '로그아웃 이후 단계에서 취소되었습니다. 필요 시 재인증하거나 현재 세션을 재확인하세요.'
        : '진행 중이던 계정 전환을 안전하게 취소했습니다.',
      {
        errorCode: 'AUTH_CANCELLED',
        errorMessage: '사용자가 계정 전환을 취소했습니다.',
        recoveryHint: wasLoggedOut
          ? '이미 OS 키링 로그아웃이 실행되었을 수 있습니다. 다시 로그인하거나 세션을 재확인하세요.'
          : null,
        authActionRequired: false,
      },
    );
    await this.recordHistory(paths, cancelled);
    return cancelled;
  }

  /**
   * Handles explicit recovery actions from RECOVERY_REQUIRED, ACCOUNT_MISMATCH, REAUTH_REQUIRED, CONSENT_REQUIRED, TIMEOUT, FAILED, CANCELLED.
   */
  async recoverSwitch(
    action: 'recheck' | 'accept_actual' | 'retry_auth' | 'reset',
  ): Promise<AuthSwitchSession> {
    const paths = await this.getPathsFn();
    const cur = await readJsonSession(paths);

    if (action === 'reset') {
      if (this.activeAbortController) {
        this.activeAbortController.abort();
        this.activeAbortController = null;
      }
      if (this.activeOobHandle) {
        this.activeOobHandle.kill();
        this.activeOobHandle = null;
      }
      this.activeOAuthUrl = null;
      if (this.activeConfirmationTimer) {
        clearTimeout(this.activeConfirmationTimer);
        this.activeConfirmationTimer = null;
      }
      this.fsmLock = false;
      const idle = createIdleSwitchSession();
      await writeSwitchSession(paths, idle);
      await this.emitEventFn('account.auth_state', '인증 FSM 상태를 IDLE로 초기화했습니다.', {
        state: 'IDLE',
      });
      return idle;
    }

    if (action === 'recheck' || action === 'accept_actual') {
      if (this.activeAbortController) {
        this.activeAbortController.abort();
        this.activeAbortController = null;
      }
      if (this.activeOobHandle) {
        this.activeOobHandle.kill();
        this.activeOobHandle = null;
      }
      this.fsmLock = true;
      try {
        return await this.completeLoginPostSteps(
          paths,
          cur,
          undefined,
          action === 'accept_actual',
        );
      } finally {
        this.fsmLock = false;
      }
    }

    if (action === 'retry_auth') {
      if (this.activeAbortController) {
        this.activeAbortController.abort();
        this.activeAbortController = null;
      }
      if (this.activeOobHandle) {
        this.activeOobHandle.kill();
        this.activeOobHandle = null;
      }
      this.activeOAuthUrl = null;
      this.fsmLock = false;
      const targetId = cur.targetAccountId ?? undefined;
      const method = cur.authMethod ?? 'oauth-personal';
      const expected = cur.expectedEmail ?? undefined;
      const prevMode = cur.switchModeUsed ?? undefined;
      const prevProf = cur.browserProfileId ?? undefined;
      const resetSession = createIdleSwitchSession();
      await writeSwitchSession(paths, resetSession);
      return this.startSwitch({
        operation: cur.operation === 'none' ? 'switch' : cur.operation,
        targetAccountId: targetId,
        authMethod: method,
        expectedEmail: expected,
        switchMode: prevMode,
        browserProfileId: prevProf,
        confirmed: true,
        ignoreConflicts: true,
      });
    }

    throw new Error(`지원되지 않는 복구 액션입니다: ${action}`);
  }

  async verifyActiveSessionAndUsage(
    refreshUsage = true,
  ): Promise<AccountsSystemSnapshot> {
    const paths = await this.getPathsFn();
    await this.syncActiveAccountMetadata(paths, {
      refreshUsage,
      forceQuotaRefresh: refreshUsage,
    });
    return this.getSnapshot(false);
  }

  async manageIsolatedRuntime(
    accountId: string,
    action: 'start' | 'stop' | 'status',
  ): Promise<{ runtime: IsolatedRuntimeStatus | null; stopped?: boolean }> {
    const paths = await this.getPathsFn();
    const reg = await readAccountsRegistry(paths);
    const acc = reg.accounts.find((a) => a.id === accountId);
    if (!acc) {
      throw new Error(`계정을 찾을 수 없습니다: ${accountId}`);
    }
    if (action === 'stop') {
      const stopped = this.acp.stopIsolatedRuntime(accountId);
      return { runtime: null, stopped };
    }
    if (action === 'status') {
      const found =
        this.acp.listIsolatedRuntimes().find((r) => r.accountId === accountId) ?? null;
      return { runtime: found };
    }
    const runtime = await this.acp.startIsolatedRuntime(paths, acc);
    if (runtime.status === 'running') {
      const now = new Date().toISOString();
      acc.authStatus = 'active_verified';
      acc.availableModels = runtime.activeModels;
      acc.userTierName = runtime.userTierName ?? acc.userTierName;
      acc.lastUsedAt = now;
      acc.lastVerifiedAt = now;
      acc.updatedAt = now;
      await writeAccountsRegistry(paths, reg);
    }
    return { runtime };
  }

  /**
   * Non-secret diagnostic helper verifying env vars configured on an isolated profile exist without exposing secrets.
   */
  async checkIsolatedEnvReady(accountId: string): Promise<{
    ready: boolean;
    reason?: string;
  }> {
    const paths = await this.getPathsFn();
    const reg = await readAccountsRegistry(paths);
    const acc = reg.accounts.find((a) => a.id === accountId);
    if (!acc) return { ready: false, reason: '계정 없음' };
    if (acc.independenceLevel !== 'isolated-runtime-profile') {
      return { ready: false, reason: '공유 OS 키링 계정' };
    }
    const { missingCredentialReason } = buildIsolatedEnv(acc);
    return missingCredentialReason
      ? { ready: false, reason: missingCredentialReason }
      : { ready: true };
  }

  async launchBrowserForTarget(input: {
    accountId?: string;
    browserProfileId?: string;
    url?: string;
  }): Promise<{ launched: boolean; profileId: string | null; message: string }> {
    const paths = await this.getPathsFn();
    const prof = await this.browserProfiles.resolveProfileForAccount(paths, {
      browserProfileId: input.browserProfileId,
      accountId: input.accountId,
    });
    if (!prof) {
      return {
        launched: false,
        profileId: null,
        message: '연결된 브라우저 프로필을 찾을 수 없습니다.',
      };
    }
    const targetUrl =
      input.url?.trim() || this.activeOAuthUrl || 'https://accounts.google.com';
    const res = await this.browserProfiles.launchBrowserProfile(prof, {
      url: targetUrl,
    });
    if (!res.ok) {
      return {
        launched: false,
        profileId: prof.id,
        message: res.errorMessage || res.errorCode || '브라우저 실행 실패',
      };
    }
    return {
      launched: true,
      profileId: prof.id,
      message: `${prof.engine.toUpperCase()} 프로필 '${prof.displayName}'을(를) 실행했습니다.`,
    };
  }

  async shutdown(): Promise<void> {
    if (this.activeConfirmationTimer) {
      clearTimeout(this.activeConfirmationTimer);
      this.activeConfirmationTimer = null;
    }
    if (this.activeOobHandle) {
      this.activeOobHandle.kill();
      this.activeOobHandle = null;
    }
    this.activeOAuthUrl = null;
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.acp.stopAllIsolatedRuntimes();
  }
}

async function readJsonSession(paths: AntigravityPaths): Promise<AuthSwitchSession> {
  const f = path.join(paths.pluginDataDir, 'accounts', 'switch-fsm.json');
  const raw = await readJsonFile<AuthSwitchSession | null>(f, null);
  if (!raw || !raw.state) return createIdleSwitchSession();
  return {
    ...createIdleSwitchSession(),
    ...raw,
    history: Array.isArray(raw.history) ? raw.history : [],
  };
}
