import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AccountProfile,
  AccountUsageHistoryEntry,
  AuthFsmState,
  AuthSwitchSession,
  BrowserProfileRecord,
  BrowserSwitchHistoryEntry,
  ModelQuotaSnapshot,
  AccountQuotaData,
} from '../../shared/types.js';
import type { AntigravityPaths } from '../paths.js';
import {
  pathExists,
  readJsonFile,
  sanitizeSlug,
  writeJsonAtomic,
} from '../paths.js';

export const TRANSIENT_FSM_STATES: ReadonlySet<AuthFsmState> = new Set([
  'CHECKING_SESSION',
  'CHECKING_BROWSER_PROFILE',
  'PREPARING_SWITCH',
  'AWAITING_CONFIRMATION',
  'SAVING_STATE',
  'STOPPING_AGENTS',
  'LOGGING_OUT',
  'STARTING_OAUTH',
  'STARTING_AUTH',
  'OPENING_BROWSER',
  'REUSING_BROWSER_SESSION',
  'AWAITING_AUTH_RESULT',
  'AWAITING_USER_LOGIN',
  'USER_ACTION_REQUIRED',
  'CONSENT_REQUIRED',
  'VERIFYING_ACCOUNT',
  'RECONNECTING',
  'REFRESHING_DATA',
  'REFRESHING_USAGE',
]);

interface AccountsRegistryFile {
  activeAccountId: string | null;
  accounts: AccountProfile[];
}

export interface PreSwitchStateBackup {
  snapshotId: string;
  createdAt: string;
  previousAccountId: string | null;
  previousEmail: string | null;
  activeConversationsCount: number;
  runningConversationIds: string[];
  isolatedRuntimesStopped: string[];
  previousQuotaSnapshot: AccountQuotaData | null;
}

interface AccountIsolatedSnapshotFile {
  accountId: string;
  updatedAt: string;
  quotaSnapshot: AccountQuotaData | null;
  modelQuotas: ModelQuotaSnapshot[];
  usageHistory: AccountUsageHistoryEntry[];
}

const MAX_USAGE_HISTORY = 30;
const MAX_FSM_HISTORY = 40;

/**
 * Redacts potential OAuth tokens, API keys, CSRF tokens, or auth codes before persisting/logging.
 */
export function sanitizeAuthMessage(raw: string): string {
  return String(raw || '')
    .replace(/ya29\.[A-Za-z0-9\-_]+/g, 'ya29.***')
    .replace(/1\/\/[A-Za-z0-9\-_]+/g, '1//***')
    .replace(/AIza[0-9A-Za-z\-_]{16,}/g, 'AIza***')
    .replace(/agy_[0-9a-f]{12,}/gi, 'agy_***')
    .replace(/(code|access_token|refresh_token|id_token|token)=[^&\s"']+/gi, '$1=***')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1***');
}

export function createIdleSwitchSession(): AuthSwitchSession {
  return {
    id: null,
    operation: 'none',
    mode: 'semi-automatic',
    switchModeUsed: null,
    oauthFlow: null,
    state: 'IDLE',
    currentStep: 0,
    totalSteps: 17,
    stepLabel: '대기 중',
    targetAccountId: null,
    expectedEmail: null,
    previousAccountId: null,
    previousEmail: null,
    authMethod: null,
    browserProfileId: null,
    browserProfileName: null,
    browserEngine: null,
    oauthUrlPreview: null,
    conflicts: null,
    savedStateSnapshotId: null,
    authActionRequired: false,
    userActionKind: null,
    authInstructions: null,
    terminalLoginCommand: null,
    autoFallbackToSemiAuto: false,
    autoFallbackReason: null,
    actualVerifiedEmail: null,
    errorCode: 'NONE',
    errorMessage: null,
    recoveryHint: null,
    startedAt: null,
    updatedAt: null,
    stateEnteredAt: null,
    timeoutMs: 0,
    retryCount: 0,
    history: [],
  };
}

function accountsRootDir(paths: AntigravityPaths): string {
  return path.join(paths.pluginDataDir, 'accounts');
}

function registryFilePath(paths: AntigravityPaths): string {
  return path.join(accountsRootDir(paths), 'accounts-registry.json');
}

function fsmFilePath(paths: AntigravityPaths): string {
  return path.join(accountsRootDir(paths), 'switch-fsm.json');
}

function browserProfilesFilePath(paths: AntigravityPaths): string {
  return path.join(accountsRootDir(paths), 'browser-profiles.json');
}

function switchHistoryFilePath(paths: AntigravityPaths): string {
  return path.join(accountsRootDir(paths), 'browser-switch-history.json');
}

function snapshotFilePath(paths: AntigravityPaths, accountId: string): string {
  const hash = crypto.createHash('sha256').update(accountId).digest('hex').slice(0, 12);
  const slug = sanitizeSlug(accountId).slice(0, 32) || 'acct';
  return path.join(accountsRootDir(paths), 'snapshots', `${slug}-${hash}.json`);
}

function backupFilePath(paths: AntigravityPaths, snapshotId: string): string {
  const safeId = sanitizeSlug(snapshotId) || 'backup';
  return path.join(accountsRootDir(paths), 'pre-switch', `${safeId}.json`);
}

export function normalizeAccountId(input: {
  email?: string | null;
  authMethod: string;
  alias?: string;
}): string {
  const cleanEmail = input.email?.trim().toLowerCase();
  if (
    cleanEmail &&
    (input.authMethod === 'oauth-personal' ||
      input.authMethod === 'oauth-business' ||
      input.authMethod === 'terminal-login')
  ) {
    return `${input.authMethod}:${cleanEmail}`;
  }
  const slug = sanitizeSlug(input.alias || input.authMethod || 'account') || 'account';
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${input.authMethod}:${slug}-${suffix}`;
}

export async function readAccountsRegistry(
  paths: AntigravityPaths,
): Promise<AccountsRegistryFile> {
  const raw = await readJsonFile<AccountsRegistryFile>(registryFilePath(paths), {
    activeAccountId: null,
    accounts: [],
  });
  const accounts = Array.isArray(raw.accounts) ? raw.accounts : [];
  // Hydrate per-account isolated usage snapshots strictly by accountId
  const hydrated = await Promise.all(
    accounts.map(async (acc) => {
      const snap = await readJsonFile<AccountIsolatedSnapshotFile | null>(
        snapshotFilePath(paths, acc.id),
        null,
      );
      if (snap && snap.accountId === acc.id) {
        return {
          ...acc,
          quotaSnapshot: snap.quotaSnapshot ?? acc.quotaSnapshot ?? null,
          modelQuotas: Array.isArray(snap.modelQuotas)
            ? snap.modelQuotas
            : acc.modelQuotas ?? [],
          usageHistory: Array.isArray(snap.usageHistory)
            ? snap.usageHistory
            : acc.usageHistory ?? [],
        };
      }
      return {
        ...acc,
        modelQuotas: Array.isArray(acc.modelQuotas) ? acc.modelQuotas : [],
        usageHistory: Array.isArray(acc.usageHistory) ? acc.usageHistory : [],
      };
    }),
  );
  return {
    activeAccountId:
      typeof raw.activeAccountId === 'string' ? raw.activeAccountId : null,
    accounts: hydrated,
  };
}

export async function writeAccountsRegistry(
  paths: AntigravityPaths,
  registry: AccountsRegistryFile,
): Promise<void> {
  await writeJsonAtomic(registryFilePath(paths), registry);
  // Keep per-account snapshot files isolated and synchronized
  for (const acc of registry.accounts) {
    const snap: AccountIsolatedSnapshotFile = {
      accountId: acc.id,
      updatedAt: acc.updatedAt,
      quotaSnapshot: acc.quotaSnapshot,
      modelQuotas: acc.modelQuotas,
      usageHistory: acc.usageHistory.slice(-MAX_USAGE_HISTORY),
    };
    await writeJsonAtomic(snapshotFilePath(paths, acc.id), snap);
  }
}

export async function appendAccountUsageSnapshot(
  paths: AntigravityPaths,
  accountId: string,
  entry: AccountUsageHistoryEntry,
  quotaSnapshot: AccountQuotaData | null,
  modelQuotas: ModelQuotaSnapshot[],
): Promise<AccountProfile | null> {
  const reg = await readAccountsRegistry(paths);
  const idx = reg.accounts.findIndex((a) => a.id === accountId);
  if (idx === -1) return null;

  const existing = reg.accounts[idx];
  const nextHistory = [...existing.usageHistory, entry].slice(-MAX_USAGE_HISTORY);
  const updated: AccountProfile = {
    ...existing,
    quotaSnapshot: quotaSnapshot ?? existing.quotaSnapshot,
    modelQuotas: modelQuotas.length > 0 ? modelQuotas : existing.modelQuotas,
    usageHistory: nextHistory,
    lastUsedAt: entry.recordedAt,
    updatedAt: entry.recordedAt,
  };
  reg.accounts[idx] = updated;
  await writeAccountsRegistry(paths, reg);
  return updated;
}

export async function deleteAccountIsolatedFiles(
  paths: AntigravityPaths,
  accountId: string,
): Promise<void> {
  const sp = snapshotFilePath(paths, accountId);
  if (await pathExists(sp)) {
    await fs.rm(sp, { force: true }).catch(() => {});
  }
}

export async function savePreSwitchBackup(
  paths: AntigravityPaths,
  backup: PreSwitchStateBackup,
): Promise<void> {
  await writeJsonAtomic(backupFilePath(paths, backup.snapshotId), backup);
}

export async function readPreSwitchBackup(
  paths: AntigravityPaths,
  snapshotId: string,
): Promise<PreSwitchStateBackup | null> {
  return readJsonFile<PreSwitchStateBackup | null>(
    backupFilePath(paths, snapshotId),
    null,
  );
}

export async function readSwitchSession(
  paths: AntigravityPaths,
): Promise<AuthSwitchSession> {
  const raw = await readJsonFile<AuthSwitchSession | null>(fsmFilePath(paths), null);
  if (!raw || !raw.state) {
    return createIdleSwitchSession();
  }
  return {
    ...createIdleSwitchSession(),
    ...raw,
    history: Array.isArray(raw.history) ? raw.history.slice(-MAX_FSM_HISTORY) : [],
  };
}

export async function writeSwitchSession(
  paths: AntigravityPaths,
  session: AuthSwitchSession,
): Promise<void> {
  const sanitized: AuthSwitchSession = {
    ...session,
    errorMessage: session.errorMessage
      ? sanitizeAuthMessage(session.errorMessage)
      : null,
    authInstructions: session.authInstructions
      ? sanitizeAuthMessage(session.authInstructions)
      : null,
    history: session.history.slice(-MAX_FSM_HISTORY).map((h) => ({
      ...h,
      message: sanitizeAuthMessage(h.message),
    })),
  };
  await writeJsonAtomic(fsmFilePath(paths), sanitized);
}

/**
 * Recovers an interrupted switch session when the Gateway / MCP process restarts mid-transition.
 */
export async function recoverInterruptedSwitchSessionOnBoot(
  paths: AntigravityPaths,
): Promise<AuthSwitchSession> {
  const current = await readSwitchSession(paths);
  if (!TRANSIENT_FSM_STATES.has(current.state)) {
    return current;
  }

  const now = new Date().toISOString();
  const recovered: AuthSwitchSession = {
    ...current,
    state: 'RECOVERY_REQUIRED',
    stepLabel: '비정상 종료/재시작 감지 — 상태 복구 필요',
    errorCode: 'PROCESS_CRASH',
    errorMessage: `이전 계정 작업(${current.state}, 단계 ${current.currentStep}/15) 도중 프로세스가 재시작되어 중단되었습니다.`,
    recoveryHint:
      '현재 세션 재확인으로 실제 로그인 계정을 동기화하거나, 인증을 재시도 또는 안전 초기화를 진행하세요.',
    authActionRequired: true,
    updatedAt: now,
    stateEnteredAt: now,
    history: [
      ...current.history,
      {
        timestamp: now,
        fromState: current.state,
        toState: 'RECOVERY_REQUIRED' as AuthFsmState,
        stepNumber: current.currentStep,
        message: '애플리케이션 재시작 중 미완료 전환 상태가 감지되어 RECOVERY_REQUIRED로 전이했습니다.',
      },
    ].slice(-MAX_FSM_HISTORY),
  };
  await writeSwitchSession(paths, recovered);
  return recovered;
}

export async function readBrowserProfilesStore(
  paths: AntigravityPaths,
): Promise<BrowserProfileRecord[]> {
  const raw = await readJsonFile<{ profiles?: BrowserProfileRecord[] }>(
    browserProfilesFilePath(paths),
    { profiles: [] },
  );
  return Array.isArray(raw.profiles) ? raw.profiles : [];
}

export async function writeBrowserProfilesStore(
  paths: AntigravityPaths,
  profiles: BrowserProfileRecord[],
): Promise<void> {
  await writeJsonAtomic(browserProfilesFilePath(paths), { profiles });
}

export async function readSwitchHistoryStore(
  paths: AntigravityPaths,
): Promise<BrowserSwitchHistoryEntry[]> {
  const raw = await readJsonFile<{ history?: BrowserSwitchHistoryEntry[] }>(
    switchHistoryFilePath(paths),
    { history: [] },
  );
  return Array.isArray(raw.history) ? raw.history : [];
}

export async function appendSwitchHistoryStore(
  paths: AntigravityPaths,
  entry: BrowserSwitchHistoryEntry,
): Promise<BrowserSwitchHistoryEntry[]> {
  const existing = await readSwitchHistoryStore(paths);
  const next = [entry, ...existing].slice(0, 100);
  await writeJsonAtomic(switchHistoryFilePath(paths), { history: next });
  return next;
}
