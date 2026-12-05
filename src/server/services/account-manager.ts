import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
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
  createIdleSwitchSession,
  deleteAccountIsolatedFiles,
  normalizeAccountId,
  readAccountsRegistry,
  recoverInterruptedSwitchSessionOnBoot,
  savePreSwitchBackup,
  TRANSIENT_FSM_STATES,
  writeAccountsRegistry,
  writeSwitchSession,
} from './account-store.js';
import { AcpClientService, buildIsolatedEnv } from './acp-client.js';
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
  private fsmLock = false;
  private activeAbortController: AbortController | null = null;
  private activeConfirmationTimer: NodeJS.Timeout | null = null;
  private activeAuthPromise: Promise<unknown> | null = null;
  private lastKnownModels: string[] = [];

  constructor(options: {
    api: AntigravityApiClient;
    acp?: AcpClientService;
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
    this.timings = mergeTimings(options.timings);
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
    const reg = await readAccountsRegistry(paths);
    const capabilities = await this.getCapabilities(false);
    const isolatedRuntimes = this.acp.listIsolatedRuntimes();

    return {
      activeAccountId: activeAccountId ?? reg.activeAccountId,
      activeSession,
      accounts: reg.accounts,
      fsm,
      capabilities,
      isolatedRuntimes,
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
    await this.emitEventFn('account.updated', `계정 프로필 추가: ${profile.alias}`, {
      accountId: profile.id,
      authMethod: profile.authMethod,
    });
    return profile;
  }

  async updateAccountAlias(
    accountId: string,
    patch: { alias?: string; envVarRef?: string; gcpProject?: string; gcpLocation?: string },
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
    acc.updatedAt = new Date().toISOString();
    await writeAccountsRegistry(paths, reg);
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
   * Starts the 15-step / 16-state Account Switch, Reauth, or Logout FSM.
   */
  async startSwitch(input: {
    operation?: 'switch' | 'reauth' | 'logout' | 'add_oauth';
    targetAccountId?: string;
    authMethod?: AuthMethodId;
    expectedEmail?: string;
    confirmed?: boolean;
    ignoreConflicts?: boolean;
    forceManualLoginWait?: boolean;
  }): Promise<AuthSwitchSession> {
    const paths = await this.getPathsFn();
    await this.ensureBootRecovery();
    const cur = await readJsonSession(paths);

    // Concurrency & duplicate switch lock check
    if (this.fsmLock || TRANSIENT_FSM_STATES.has(cur.state)) {
      if (cur.state === 'AWAITING_CONFIRMATION') {
        throw new Error('이미 사용자 확인을 대기 중인 계정 전환 작업이 있습니다. 먼저 확인하거나 취소해 주세요.');
      }
      if (cur.state === 'AWAITING_USER_LOGIN') {
        throw new Error('이미 Google 로그인 완료를 대기 중입니다. 인증을 마치거나 취소해 주세요.');
      }
      const err = new Error('DUPLICATE_SWITCH: 이미 다른 계정 전환/인증 작업이 실행 중입니다.');
      err.name = 'DuplicateSwitchError';
      throw err;
    }

    if (cur.state === 'RECOVERY_REQUIRED') {
      throw new Error('이전 작업이 비정상 중단되어 복구(RECOVERY_REQUIRED)가 필요합니다.');
    }

    this.fsmLock = true;
    const ac = new AbortController();
    this.activeAbortController = ac;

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
      const mode: 'automatic' | 'semi-automatic' | 'manual' =
        authMethod === 'gemini-api-key' || authMethod === 'agent-platform'
          ? 'automatic'
          : authMethod === 'terminal-login'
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
        state: 'IDLE',
        targetAccountId: target?.id ?? null,
        expectedEmail,
        previousAccountId: prevAcc?.id ?? null,
        previousEmail: prevAcc?.email ?? null,
        authMethod,
        startedAt: now,
        updatedAt: now,
        stateEnteredAt: now,
        timeoutMs: this.timings.checkingMs,
      };

      // Step 1-3: CHECKING_SESSION
      session = await this.transitionFsm(
        paths,
        session,
        'CHECKING_SESSION',
        1,
        '1~3단계: 현재 세션 · 실행 중인 에이전트 · 작업 충돌 검사',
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

      const needsConfirmation =
        !input.confirmed &&
        ((conflicts.hasConflicts && !input.ignoreConflicts) ||
          operation === 'logout' ||
          mode !== 'automatic');

      session.conflicts = conflicts;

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

      // Already confirmed: continue Steps 4 -> 15
      return await this.continueConfirmedSwitch(paths, session, ac, {
        ignoreConflicts: Boolean(input.ignoreConflicts),
        forceManualLoginWait: Boolean(input.forceManualLoginWait),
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
      return this.transitionFsm(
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

    return this.continueConfirmedSwitch(paths, session, ac, {
      ignoreConflicts: Boolean(options?.ignoreConflicts),
      forceManualLoginWait: Boolean(options?.forceManualLoginWait),
    });
  }

  private async continueConfirmedSwitch(
    paths: AntigravityPaths,
    sessionInput: AuthSwitchSession,
    ac: AbortController,
    opts: { ignoreConflicts: boolean; forceManualLoginWait: boolean },
  ): Promise<AuthSwitchSession> {
    let session = { ...sessionInput, authActionRequired: false };
    let loggedOutApplied = false;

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

      // Step 6: LOGGING_OUT (official ACP logout interface for OS keyring sessions)
      if (!isIsolatedMode) {
        session = await this.transitionFsm(
          paths,
          session,
          'LOGGING_OUT',
          6,
          '6단계: 공식 로그아웃 인터페이스 실행 (ACP logout)',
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

      // Step 7: STARTING_AUTH
      session = await this.transitionFsm(
        paths,
        session,
        'STARTING_AUTH',
        7,
        '7단계: 공식 로그인 인터페이스 실행',
        `${authMethod} 인증 인터페이스를 시작합니다.`,
        { timeoutMs: this.timings.startingAuthMs },
      );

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
        return this.transitionFsm(
          paths,
          session,
          'COMPLETED',
          15,
          '15단계: 격리 프로필 전환 완료',
          `격리 런타임 '${target.alias}' 전환 및 동기화를 완료했습니다.`,
          { errorCode: 'NONE', authActionRequired: false },
        );
      }

      // Semi-automatic / Manual User OAuth Flow (Google Personal, Business SSO, or Terminal Login)
      const isTerminal = authMethod === 'terminal-login';
      const terminalCmd = 'agy acp --login';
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

      // Launch official ACP `authenticate` asynchronously (for oauth-personal / oauth-business)
      const authTask = !isTerminal
        ? this.acp
            .invokeAuthenticate(paths, authMethod, {
              timeoutMs: this.timings.awaitingLoginMs,
              signal: ac.signal,
            })
            .catch((err) => ({ err }))
        : Promise.resolve(null);

      this.activeAuthPromise = authTask;

      // Monitor authentication completion asynchronously so UI receives immediate status & transitions live
      void this.monitorUserLoginAndFinish(paths, session.id!, authTask, ac, opts.forceManualLoginWait);

      return session;
    } catch (err) {
      this.fsmLock = false;
      this.activeAbortController = null;
      const classified = classifyNetworkOrProcessError(err);
      if (loggedOutApplied) {
        return this.transitionFsm(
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
      }
      const nextState: AuthFsmState =
        classified.code === 'AUTH_TIMEOUT'
          ? 'TIMEOUT'
          : classified.code === 'AUTH_CANCELLED'
            ? 'CANCELLED'
            : 'FAILED';
      return this.transitionFsm(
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
    }
  }

  private async monitorUserLoginAndFinish(
    paths: AntigravityPaths,
    sessionId: string,
    authTask: Promise<unknown>,
    ac: AbortController,
    forceManualWait = false,
  ): Promise<void> {
    const deadline = Date.now() + this.timings.awaitingLoginMs;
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
        if (cur.id !== sessionId || cur.state !== 'AWAITING_USER_LOGIN') {
          return;
        }

        if (acpStatus.error) {
          const authErr = acpStatus.error;
          const lower = authErr.toLowerCase();
          if (lower.includes('cancel') || lower.includes('abort')) {
            await this.transitionFsm(
              paths,
              cur,
              'CANCELLED',
              8,
              '사용자 인증 취소됨',
              'OAuth 로그인이 취소되었습니다.',
              {
                errorCode: 'AUTH_CANCELLED',
                errorMessage: authErr,
                authActionRequired: false,
              },
            );
          } else {
            await this.transitionFsm(
              paths,
              cur,
              'RECOVERY_REQUIRED',
              8,
              '인증 프로세스 오류 — 복구 필요',
              authErr,
              {
                errorCode: classifyNetworkOrProcessError(new Error(authErr)).code,
                errorMessage: authErr,
                authActionRequired: true,
                recoveryHint: '다시 로그인하거나 수동 인증 완료 후 "현재 세션 재확인"을 실행하세요.',
              },
            );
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
      if (curAtTimeout.id === sessionId && curAtTimeout.state === 'AWAITING_USER_LOGIN') {
        ac.abort();
        await this.transitionFsm(
          paths,
          curAtTimeout,
          'TIMEOUT',
          9,
          '9단계: 사용자 로그인 대기 시간 초과',
          '제한 시간 내에 Google 로그인이 완료되지 않았습니다.',
          {
            errorCode: 'AUTH_TIMEOUT',
            errorMessage: 'Google OAuth 인증 제한 시간이 초과되었습니다.',
            authActionRequired: true,
            recoveryHint: '복구 메뉴에서 인증을 재시도하거나 로그인 후 재확인하세요.',
          },
        );
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        const curErr = await readJsonSession(paths).catch(() => null);
        if (curErr && curErr.id === sessionId && curErr.state === 'AWAITING_USER_LOGIN') {
          const classified = classifyNetworkOrProcessError(err);
          await this.transitionFsm(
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
          ).catch(() => undefined);
        }
      }
    } finally {
      if (this.activeAbortController === ac) {
        this.activeAbortController = null;
      }
      this.activeAuthPromise = null;
      this.fsmLock = false;
    }
  }

  /**
   * Executes Steps 10-15 after user Google authentication finishes (called automatically or manually on recovery/verify).
   */
  async completeLoginPostSteps(
    paths: AntigravityPaths,
    sessionInput: AuthSwitchSession,
    _ac?: AbortController,
    acceptMismatch = false,
  ): Promise<AuthSwitchSession> {
    let session = await this.transitionFsm(
      paths,
      sessionInput,
      'VERIFYING_ACCOUNT',
      10,
      '10단계: 실제 활성 계정 검증',
      '인증 완료 후 실제 로그인된 계정 이메일과 권한 상태를 검증합니다.',
      { authActionRequired: false, timeoutMs: this.timings.verifyingMs },
    );

    const { activeSession, activeAccountId } = await withTimeout(
      this.syncActiveAccountMetadata(paths, { refreshUsage: false, recordLoginTime: true }),
      this.timings.verifyingMs,
      '활성 계정 검증 시간 초과',
    );

    if (!activeSession.lsConnected && !activeSession.hasValidAuth) {
      // If LS is configured (`this.api.isConfigured()`), disconnect is a verifiable fault requiring recovery.
      // Only fall back to CLI/ACP verification when LS is completely unconfigured (CLI-only host).
      const acpCap = !this.api.isConfigured() ? await this.acp.probeCapabilities(paths) : null;
      if (!acpCap?.acpSupported) {
        return this.transitionFsm(
          paths,
          session,
          'RECOVERY_REQUIRED',
          10,
          '활성 계정 검증 실패 (런타임 미연결)',
          activeSession.error || 'Language Server 및 ACP에서 활성 세션을 확인할 수 없습니다.',
          {
            errorCode: 'LS_DISCONNECTED',
            errorMessage: activeSession.error || 'LS 미연결',
            authActionRequired: true,
            recoveryHint: 'Antigravity 앱 또는 CLI 연결 후 "현재 세션 재확인"으로 복구하세요.',
          },
        );
      }
    }

    if (activeSession.hasValidAuth === false) {
      return this.transitionFsm(
        paths,
        session,
        'RECOVERY_REQUIRED',
        10,
        '인증이 완료되지 않았습니다',
        '런타임이 아직 미인증(hasValidAuth=false) 상태입니다.',
        {
          errorCode: 'AUTH_EXPIRED',
          errorMessage: '유효한 인증 세션이 감지되지 않았습니다.',
          authActionRequired: true,
          recoveryHint: '로그인을 완료한 뒤 다시 확인하거나 재인증을 시작하세요.',
        },
      );
    }

    const actualEmail = activeSession.email;
    session.actualVerifiedEmail = actualEmail;

    // Account Mismatch Guard (Section 7)
    if (
      !acceptMismatch &&
      session.expectedEmail &&
      actualEmail &&
      session.expectedEmail.toLowerCase() !== actualEmail.toLowerCase()
    ) {
      return this.transitionFsm(
        paths,
        session,
        'RECOVERY_REQUIRED',
        10,
        '10단계: 계정 불일치 감지 (ACCOUNT_MISMATCH)',
        `요청된 계정(${session.expectedEmail})이 아니라 '${actualEmail}' 계정으로 로그인되었습니다.`,
        {
          errorCode: 'ACCOUNT_MISMATCH',
          errorMessage: `계정 불일치: 기대 '${session.expectedEmail}' / 실제 '${actualEmail}'`,
          authActionRequired: true,
          recoveryHint: `'${actualEmail}' 계정을 그대로 사용하거나, 다시 로그아웃 후 '${session.expectedEmail}'로 로그인하세요.`,
        },
      );
    }

    // Steps 11-12: RECONNECTING (Gateway health & MCP connectivity)
    session = await this.transitionFsm(
      paths,
      session,
      'RECONNECTING',
      11,
      '11~12단계: 런타임 · Gateway 연결 갱신 및 MCP 재검증',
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

    // Steps 13-14: REFRESHING_USAGE (Fresh quota, models, conversations)
    session = await this.transitionFsm(
      paths,
      session,
      'REFRESHING_USAGE',
      13,
      '13~14단계: 모델 목록 · 사용량 · 대화 목록 즉시 재조회',
      '전환된 계정의 모델 목록, 남은 할당량 및 대화 목록을 새로 불러옵니다.',
      { timeoutMs: this.timings.refreshingUsageMs },
    );

    const [, convs] = await withTimeout(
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

    const completedMsg = `${actualEmail || activeAccountId || '계정'} 검증 완료 · 대화 ${
      convs.conversations?.length ?? 0
    }건 동기화`;

    await this.emitEventFn('account.switched', `계정 전환 완료: ${completedMsg}`, {
      previousEmail: session.previousEmail,
      actualEmail,
      activeAccountId,
    });
    await this.emitEventFn('account.quota_updated', '전환 후 계정 사용량 즉시 갱신 완료', {
      accountId: activeAccountId,
    });

    return this.transitionFsm(
      paths,
      session,
      'COMPLETED',
      15,
      '15단계: 전체 시스템 상태 동기화 완료',
      completedMsg,
      {
        errorCode: 'NONE',
        errorMessage: null,
        recoveryHint: null,
        authActionRequired: false,
      },
    );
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
      'AWAITING_USER_LOGIN',
    ]);
    const wasLoggedOut = postLogoutStates.has(cur.state);

    return this.transitionFsm(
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
  }

  /**
   * Handles explicit recovery actions from RECOVERY_REQUIRED, TIMEOUT, FAILED, CANCELLED, or AWAITING_USER_LOGIN.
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
      const targetId = cur.targetAccountId ?? undefined;
      const method = cur.authMethod ?? 'oauth-personal';
      const expected = cur.expectedEmail ?? undefined;
      const resetSession = createIdleSwitchSession();
      await writeSwitchSession(paths, resetSession);
      return this.startSwitch({
        operation: cur.operation === 'none' ? 'switch' : cur.operation,
        targetAccountId: targetId,
        authMethod: method,
        expectedEmail: expected,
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

  async shutdown(): Promise<void> {
    if (this.activeConfirmationTimer) {
      clearTimeout(this.activeConfirmationTimer);
      this.activeConfirmationTimer = null;
    }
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
