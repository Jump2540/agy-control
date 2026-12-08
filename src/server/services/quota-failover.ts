import crypto from 'node:crypto';
import path from 'node:path';
import type {
  AccountProfile,
  AccountQuotaSummaryItem,
  AccountsSystemSnapshot,
  AllAccountsQuotaSummary,
  QuotaFailoverCandidate,
  QuotaFailoverChromeFallbackMode,
  QuotaFailoverHistoryEntry,
  QuotaFailoverMetric,
  QuotaFailoverPolicy,
  QuotaFailoverSnapshot,
  QuotaFailoverTrigger,
  RuntimeBrokerSnapshot,
  RuntimeDescriptor,
} from '../../shared/types.js';
import type { AntigravityPaths } from '../paths.js';
import { readJsonFile, writeJsonAtomic } from '../paths.js';

export const DEFAULT_QUOTA_FAILOVER_POLICY: QuotaFailoverPolicy = {
  enabled: true,
  thresholdPercent: 15,
  hysteresisMarginPercent: 10,
  preferMetric: 'min_both',
  cooldownSeconds: 90,
  switchOnQuotaError: true,
  retryFailedMessageAfterSwitch: true,
  chromeFallbackMode: 'notify',
  autoWakeStoppedWorkers: true,
};

export interface QuotaFailoverStoreFile {
  policy: QuotaFailoverPolicy;
  lastEvaluatedAt: string | null;
  lastSwitchAt: string | null;
  lastNotifiedRecommendationKey: string | null;
  lastNotifiedRecommendationAt: string | null;
  history: QuotaFailoverHistoryEntry[];
}

const FAILOVER_STORE_FILE = 'quota-failover.json';
const MAX_FAILOVER_HISTORY = 30;

function failoverStorePath(paths: AntigravityPaths): string {
  return path.join(paths.pluginDataDir, 'accounts', FAILOVER_STORE_FILE);
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function sanitizeQuotaFailoverPolicy(
  patch: Partial<QuotaFailoverPolicy> | undefined,
  base: QuotaFailoverPolicy = DEFAULT_QUOTA_FAILOVER_POLICY,
): QuotaFailoverPolicy {
  if (!patch || typeof patch !== 'object') {
    return { ...base };
  }
  const preferMetric: QuotaFailoverMetric =
    patch.preferMetric === 'min_both' ||
    patch.preferMetric === 'five_hour' ||
    patch.preferMetric === 'weekly'
      ? patch.preferMetric
      : base.preferMetric;

  const chromeFallbackMode: QuotaFailoverChromeFallbackMode =
    patch.chromeFallbackMode === 'notify' ||
    patch.chromeFallbackMode === 'launch_chrome' ||
    patch.chromeFallbackMode === 'off'
      ? patch.chromeFallbackMode
      : base.chromeFallbackMode;

  return {
    enabled:
      typeof patch.enabled === 'boolean' ? patch.enabled : base.enabled,
    thresholdPercent: clampInt(
      patch.thresholdPercent,
      base.thresholdPercent,
      1,
      50,
    ),
    hysteresisMarginPercent: clampInt(
      patch.hysteresisMarginPercent,
      base.hysteresisMarginPercent,
      0,
      50,
    ),
    preferMetric,
    cooldownSeconds: clampInt(
      patch.cooldownSeconds,
      base.cooldownSeconds,
      10,
      3600,
    ),
    switchOnQuotaError:
      typeof patch.switchOnQuotaError === 'boolean'
        ? patch.switchOnQuotaError
        : base.switchOnQuotaError,
    retryFailedMessageAfterSwitch:
      typeof patch.retryFailedMessageAfterSwitch === 'boolean'
        ? patch.retryFailedMessageAfterSwitch
        : base.retryFailedMessageAfterSwitch,
    chromeFallbackMode,
    autoWakeStoppedWorkers:
      typeof patch.autoWakeStoppedWorkers === 'boolean'
        ? patch.autoWakeStoppedWorkers
        : base.autoWakeStoppedWorkers,
  };
}

export async function readQuotaFailoverStore(
  paths: AntigravityPaths,
): Promise<QuotaFailoverStoreFile> {
  const raw = await readJsonFile<Partial<QuotaFailoverStoreFile>>(
    failoverStorePath(paths),
    {},
  );
  return {
    policy: sanitizeQuotaFailoverPolicy(raw.policy, DEFAULT_QUOTA_FAILOVER_POLICY),
    lastEvaluatedAt:
      typeof raw.lastEvaluatedAt === 'string' ? raw.lastEvaluatedAt : null,
    lastSwitchAt:
      typeof raw.lastSwitchAt === 'string' ? raw.lastSwitchAt : null,
    lastNotifiedRecommendationKey:
      typeof raw.lastNotifiedRecommendationKey === 'string'
        ? raw.lastNotifiedRecommendationKey
        : null,
    lastNotifiedRecommendationAt:
      typeof raw.lastNotifiedRecommendationAt === 'string'
        ? raw.lastNotifiedRecommendationAt
        : null,
    history: Array.isArray(raw.history)
      ? raw.history.slice(0, MAX_FAILOVER_HISTORY)
      : [],
  };
}

export async function writeQuotaFailoverStore(
  paths: AntigravityPaths,
  data: QuotaFailoverStoreFile,
): Promise<void> {
  await writeJsonAtomic(failoverStorePath(paths), {
    ...data,
    history: data.history.slice(0, MAX_FAILOVER_HISTORY),
  });
}

export async function updateQuotaFailoverPolicyStore(
  paths: AntigravityPaths,
  patch: Partial<QuotaFailoverPolicy>,
): Promise<QuotaFailoverStoreFile> {
  const cur = await readQuotaFailoverStore(paths);
  cur.policy = sanitizeQuotaFailoverPolicy(patch, cur.policy);
  await writeQuotaFailoverStore(paths, cur);
  return cur;
}

export async function appendQuotaFailoverHistory(
  paths: AntigravityPaths,
  entry: Omit<QuotaFailoverHistoryEntry, 'id' | 'timestamp'> & {
    id?: string;
    timestamp?: string;
  },
  options?: { markSwitched?: boolean; recommendationKey?: string | null },
): Promise<{
  store: QuotaFailoverStoreFile;
  record: QuotaFailoverHistoryEntry;
}> {
  const cur = await readQuotaFailoverStore(paths);
  const nowIso = entry.timestamp ?? new Date().toISOString();
  const record: QuotaFailoverHistoryEntry = {
    id: entry.id ?? `qfo-${crypto.randomBytes(4).toString('hex')}`,
    timestamp: nowIso,
    trigger: entry.trigger,
    reason: entry.reason,
    fromAccountId: entry.fromAccountId,
    fromRuntimeId: entry.fromRuntimeId,
    fromEmail: entry.fromEmail,
    fromRemainingPercent: entry.fromRemainingPercent,
    toAccountId: entry.toAccountId,
    toRuntimeId: entry.toRuntimeId,
    toEmail: entry.toEmail,
    toRemainingPercent: entry.toRemainingPercent,
    mode: entry.mode,
    outcome: entry.outcome,
    retriedPrompt: entry.retriedPrompt,
    error: entry.error ?? null,
  };
  cur.lastEvaluatedAt = nowIso;
  if (options?.markSwitched) {
    cur.lastSwitchAt = nowIso;
    cur.lastNotifiedRecommendationKey = null;
    cur.lastNotifiedRecommendationAt = null;
  }
  if (options?.recommendationKey) {
    cur.lastNotifiedRecommendationKey = options.recommendationKey;
    cur.lastNotifiedRecommendationAt = nowIso;
  }
  cur.history = [record, ...cur.history].slice(0, MAX_FAILOVER_HISTORY);
  await writeQuotaFailoverStore(paths, cur);
  return { store: cur, record };
}

/**
 * Classifies Antigravity LS / ACP / Gemini CLI quota or rate-limit exhaustion errors
 * without false positives on project affinity, missing files, or auth cancellation.
 */
export function isQuotaExhaustionErrorMessage(rawError: unknown): boolean {
  const msg = rawError instanceof Error ? rawError.message : String(rawError ?? '');
  const trimmed = msg.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();

  if (
    lower.includes('does not match target project_id') ||
    lower.includes('affinity_mismatch') ||
    lower.includes('invalid_grant') ||
    lower.includes('login_required') ||
    lower.includes('csrf')
  ) {
    return false;
  }

  return (
    /resource[_\s-]*exhausted/i.test(trimmed) ||
    /insufficient[_\s-]*quota/i.test(trimmed) ||
    /quota[\s_-]*(exceeded|exhausted|limit|depleted)/i.test(trimmed) ||
    /rate[\s_-]*limit[\s_-]*(exceeded|reached|hit)/i.test(trimmed) ||
    /too many requests/i.test(trimmed) ||
    /status\s*[:=]?\s*429\b|\bhttp\s*429\b|\berror\s*429\b/i.test(trimmed) ||
    /usage\s+limit\s+reached/i.test(trimmed) ||
    /credit\s+balance\s+is\s+too\s+low/i.test(trimmed) ||
    /model\s+capacity\s+exhausted/i.test(trimmed) ||
    /할당량\s*(초과|소진|부족|만료)/.test(trimmed) ||
    /토큰\s*(이\s*)?(부족|소진|초과)/.test(trimmed) ||
    /사용량\s*한도\s*(도달|초과)/.test(trimmed)
  );
}

export function computeEffectiveRemainingPercent(
  item: Pick<
    AccountQuotaSummaryItem,
    'fiveHourRemainingPercent' | 'weeklyRemainingPercent' | 'modelQuotas'
  >,
  metric: QuotaFailoverMetric = 'min_both',
): number | null {
  const five =
    typeof item.fiveHourRemainingPercent === 'number' &&
    Number.isFinite(item.fiveHourRemainingPercent)
      ? item.fiveHourRemainingPercent
      : null;
  const week =
    typeof item.weeklyRemainingPercent === 'number' &&
    Number.isFinite(item.weeklyRemainingPercent)
      ? item.weeklyRemainingPercent
      : null;

  if (metric === 'five_hour') {
    if (five !== null) return five;
    if (week !== null) return week;
  } else if (metric === 'weekly') {
    if (week !== null) return week;
    if (five !== null) return five;
  } else {
    const vals = [five, week].filter((v): v is number => v !== null);
    if (vals.length > 0) return Math.min(...vals);
  }

  const modelVals = (item.modelQuotas ?? [])
    .map((m) => m.remainingPercent)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (modelVals.length > 0) {
    return Math.min(...modelVals);
  }
  return null;
}

function hasValidIsolatedEnvCredential(acc: AccountProfile): boolean {
  if (acc.authMethod === 'gemini-api-key') {
    const varName = acc.envVarRef?.trim() || 'GEMINI_API_KEY';
    return Boolean(process.env[varName]?.trim());
  }
  if (acc.authMethod === 'agent-platform') {
    return Boolean(
      acc.gcpProject?.trim() ||
        process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
        process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim() ||
        acc.isolatedPaths?.cloudsdkConfigDir,
    );
  }
  return false;
}

function isRuntimeAutoEligible(
  rt: RuntimeDescriptor,
  policy: QuotaFailoverPolicy,
): boolean {
  if (rt.supportsAutoSwitch) return true;
  if (
    policy.autoWakeStoppedWorkers &&
    (rt.driver === 'os-user-worker' || rt.driver === 'vm-peer-worker') &&
    rt.status === 'stopped' &&
    rt.hasValidAuth !== false &&
    !rt.authExpired
  ) {
    return true;
  }
  return false;
}

export interface EvaluatedFailoverPlan {
  activeItem: AccountQuotaSummaryItem | null;
  activeAccountId: string | null;
  activeRuntimeId: string | null;
  activeEmail: string | null;
  activeRemainingPercent: number | null;
  isBelowThreshold: boolean;
  autoCandidates: QuotaFailoverCandidate[];
  chromeCandidates: QuotaFailoverCandidate[];
  recommendedTarget: QuotaFailoverCandidate | null;
  statusNote: string;
}

export function evaluateFailoverCandidates(params: {
  allQuota: AllAccountsQuotaSummary;
  accountsSnap: AccountsSystemSnapshot;
  runtimesSnap: RuntimeBrokerSnapshot;
  policy: QuotaFailoverPolicy;
  trigger?: QuotaFailoverTrigger;
  explicitTargetKey?: string;
}): EvaluatedFailoverPlan {
  const { allQuota, accountsSnap, runtimesSnap, policy } = params;
  const trigger = params.trigger ?? 'threshold_low';
  const activeRuntimeId = runtimesSnap.activeRuntimeId ?? null;
  const activeAccountId = accountsSnap.activeAccountId ?? null;
  const activeRt =
    runtimesSnap.runtimes.find((r) => r.runtimeId === activeRuntimeId) ?? null;

  const activeItem =
    allQuota.accounts.find((a) => a.isActive) ??
    allQuota.accounts.find(
      (a) =>
        (activeRuntimeId && a.runtimeId === activeRuntimeId) ||
        (activeAccountId && a.accountId === activeAccountId),
    ) ??
    null;

  const activeEmail =
    activeItem?.email ??
    activeRt?.verifiedEmail ??
    accountsSnap.activeSession.email ??
    null;

  const activeRemainingPercent = activeItem
    ? computeEffectiveRemainingPercent(activeItem, policy.preferMetric)
    : null;

  const isBelowThreshold =
    activeRemainingPercent !== null &&
    activeRemainingPercent <= policy.thresholdPercent;

  const runtimeById = new Map(
    runtimesSnap.runtimes.map((r) => [r.runtimeId, r] as const),
  );
  const accountById = new Map(
    accountsSnap.accounts.map((a) => [a.id, a] as const),
  );

  interface ScoredCandidate extends QuotaFailoverCandidate {
    freshnessRank: number;
    resetRecovered: boolean;
    mechRank: number;
  }

  const autoScored: ScoredCandidate[] = [];
  const chromeScored: ScoredCandidate[] = [];
  const seenKeys = new Set<string>();
  let otherConfiguredCount = 0;

  const scoreFreshness = (item: AccountQuotaSummaryItem | null): number => {
    if (!item) return 0;
    if (item.freshness === 'live') return 3;
    if (item.freshness === 'cached') return 2;
    if (item.freshness === 'reset_elapsed') return 1;
    return 0;
  };

  const acceptCandidateQuota = (
    pct: number | null,
    resetRecovered: boolean,
    isIsolatedBackup: boolean,
  ): boolean => {
    if (trigger === 'manual_failover') {
      if (isIsolatedBackup) return true;
      if (pct === null) return true;
      return pct > 0 || resetRecovered;
    }
    if (trigger === 'api_quota_error') {
      if (isIsolatedBackup) return true;
      if (pct === null) return true;
      return pct > 0 || resetRecovered;
    }
    // Proactive threshold_low requires strictly healthier quota + hysteresis guard
    if (isIsolatedBackup) {
      return activeRemainingPercent !== null && activeRemainingPercent <= 5;
    }
    if (resetRecovered && (pct === null || pct === 0)) {
      return (activeRemainingPercent ?? 100) <= 5;
    }
    if (pct === null) {
      // Allow an online/wakeable isolated Worker with unqueried quota only when current is critically low (<= 5%)
      return activeRemainingPercent !== null && activeRemainingPercent <= 5;
    }
    const minMargin =
      activeRemainingPercent !== null && activeRemainingPercent <= 5
        ? Math.min(5, policy.hysteresisMarginPercent)
        : policy.hysteresisMarginPercent;
    const required = Math.min(
      100,
      Math.max(policy.thresholdPercent + 0.1, (activeRemainingPercent ?? 0) + minMargin),
    );
    return pct >= required;
  };

  for (const item of allQuota.accounts) {
    const isSameActive =
      item.isActive ||
      (activeRuntimeId && item.runtimeId === activeRuntimeId) ||
      (activeAccountId && item.accountId === activeAccountId) ||
      (activeEmail &&
        item.email &&
        item.email.toLowerCase() === activeEmail.toLowerCase());
    if (isSameActive) continue;

    const rt = item.runtimeId ? (runtimeById.get(item.runtimeId) ?? null) : null;
    const acc = item.accountId ? (accountById.get(item.accountId) ?? null) : null;
    const effPct = computeEffectiveRemainingPercent(item, policy.preferMetric);
    const resetRecovered = Boolean(
      item.fiveHourResetElapsed || item.weeklyResetElapsed,
    );

    if (rt && isRuntimeAutoEligible(rt, policy)) {
      otherConfiguredCount += 1;
      const isIso =
        rt.driver === 'isolated-api-key' || rt.driver === 'isolated-adc';
      if (
        !acceptCandidateQuota(effPct, resetRecovered, isIso) &&
        params.explicitTargetKey !== item.key
      ) {
        continue;
      }
      seenKeys.add(item.key);
      autoScored.push({
        key: item.key,
        accountId: item.accountId ?? rt.accountId ?? null,
        runtimeId: rt.runtimeId,
        browserProfileId: item.browserProfileId ?? null,
        alias: item.alias || rt.alias,
        email: item.email ?? rt.verifiedEmail ?? null,
        fiveHourRemainingPercent: item.fiveHourRemainingPercent,
        weeklyRemainingPercent: item.weeklyRemainingPercent,
        effectiveRemainingPercent: effPct,
        supportsAutoSwitch: true,
        switchMechanism: 'runtime_auto',
        reason:
          rt.status === 'stopped'
            ? `대기 Worker '${rt.alias}' 자동 기동 후 즉시 전환`
            : `독립 런타임 '${rt.alias}' 무클릭 즉시 전환`,
        freshnessRank: scoreFreshness(item),
        resetRecovered,
        mechRank: isIso ? 2 : 3,
      });
      continue;
    }

    if (
      acc &&
      (acc.authMethod === 'gemini-api-key' || acc.authMethod === 'agent-platform') &&
      hasValidIsolatedEnvCredential(acc)
    ) {
      otherConfiguredCount += 1;
      if (
        !acceptCandidateQuota(null, false, true) &&
        params.explicitTargetKey !== item.key
      ) {
        continue;
      }
      seenKeys.add(item.key);
      autoScored.push({
        key: item.key,
        accountId: acc.id,
        runtimeId: item.runtimeId ?? null,
        browserProfileId: null,
        alias: acc.alias,
        email: acc.email ?? null,
        fiveHourRemainingPercent: item.fiveHourRemainingPercent,
        weeklyRemainingPercent: item.weeklyRemainingPercent,
        effectiveRemainingPercent: effPct,
        supportsAutoSwitch: true,
        switchMechanism: 'isolated_env',
        reason:
          acc.authMethod === 'gemini-api-key'
            ? `API Key 프로필 '${acc.alias}' 즉시 전환`
            : `Vertex ADC 프로필 '${acc.alias}' 즉시 전환`,
        freshnessRank: 1,
        resetRecovered: false,
        mechRank: 2,
      });
      continue;
    }

    // Local Chrome / browser-linked OAuth candidate
    const hasChromeHandle = Boolean(
      item.accountId || item.browserProfileId || item.email,
    );
    if (!hasChromeHandle) continue;
    otherConfiguredCount += 1;
    if (
      !acceptCandidateQuota(effPct, resetRecovered, false) &&
      params.explicitTargetKey !== item.key
    ) {
      continue;
    }
    seenKeys.add(item.key);
    chromeScored.push({
      key: item.key,
      accountId: item.accountId,
      runtimeId: null,
      browserProfileId: item.browserProfileId,
      alias: item.alias,
      email: item.email,
      fiveHourRemainingPercent: item.fiveHourRemainingPercent,
      weeklyRemainingPercent: item.weeklyRemainingPercent,
      effectiveRemainingPercent: effPct,
      supportsAutoSwitch: false,
      switchMechanism: 'chrome_handoff',
      reason: item.browserProfileId
        ? `Chrome 연동 프로필 '${item.alias}' 전환`
        : `Chrome 계정 '${item.alias}' 반자동 전환`,
      freshnessRank: scoreFreshness(item),
      resetRecovered,
      mechRank: 1,
    });
  }

  // Also check any auto-switch-eligible runtimes that might not have appeared in allQuota
  for (const rt of runtimesSnap.runtimes) {
    if (rt.runtimeId === activeRuntimeId) continue;
    if (!isRuntimeAutoEligible(rt, policy)) continue;
    const rtKey = rt.verifiedEmail
      ? `email:${rt.verifiedEmail.toLowerCase()}`
      : `rt:${rt.runtimeId}`;
    if (seenKeys.has(rtKey) || seenKeys.has(`rt:${rt.runtimeId}`)) continue;
    otherConfiguredCount += 1;
    const isIso = rt.driver === 'isolated-api-key' || rt.driver === 'isolated-adc';
    if (!acceptCandidateQuota(null, false, isIso) && params.explicitTargetKey !== rtKey) {
      continue;
    }
    seenKeys.add(rtKey);
    autoScored.push({
      key: rtKey,
      accountId: rt.accountId ?? null,
      runtimeId: rt.runtimeId,
      browserProfileId: null,
      alias: rt.alias,
      email: rt.verifiedEmail ?? rt.expectedEmail ?? null,
      fiveHourRemainingPercent: null,
      weeklyRemainingPercent: null,
      effectiveRemainingPercent: null,
      supportsAutoSwitch: true,
      switchMechanism: 'runtime_auto',
      reason: `독립 런타임 '${rt.alias}' 무클릭 즉시 전환`,
      freshnessRank: 0,
      resetRecovered: false,
      mechRank: isIso ? 2 : 3,
    });
  }

  // Also check any isolated accounts not present in allQuota
  for (const acc of accountsSnap.accounts) {
    if (acc.id === activeAccountId) continue;
    if (acc.authMethod !== 'gemini-api-key' && acc.authMethod !== 'agent-platform') {
      continue;
    }
    if (!hasValidIsolatedEnvCredential(acc)) continue;
    const accKey = `acc:${acc.id}`;
    if (seenKeys.has(accKey)) continue;
    otherConfiguredCount += 1;
    if (!acceptCandidateQuota(null, false, true) && params.explicitTargetKey !== accKey) {
      continue;
    }
    seenKeys.add(accKey);
    autoScored.push({
      key: accKey,
      accountId: acc.id,
      runtimeId: null,
      browserProfileId: null,
      alias: acc.alias,
      email: acc.email,
      fiveHourRemainingPercent: null,
      weeklyRemainingPercent: null,
      effectiveRemainingPercent: null,
      supportsAutoSwitch: true,
      switchMechanism: 'isolated_env',
      reason: `격리 자격 증명 '${acc.alias}' 백업 전환`,
      freshnessRank: 0,
      resetRecovered: false,
      mechRank: 2,
    });
  }

  const compareScored = (a: ScoredCandidate, b: ScoredCandidate): number => {
    const aKnown = a.effectiveRemainingPercent !== null ? 1 : 0;
    const bKnown = b.effectiveRemainingPercent !== null ? 1 : 0;
    if (a.mechRank !== b.mechRank) return b.mechRank - a.mechRank;
    if (aKnown !== bKnown) return bKnown - aKnown;
    const ap = a.effectiveRemainingPercent ?? (a.resetRecovered ? 50 : -1);
    const bp = b.effectiveRemainingPercent ?? (b.resetRecovered ? 50 : -1);
    if (ap !== bp) return bp - ap;
    const aw = a.weeklyRemainingPercent ?? -1;
    const bw = b.weeklyRemainingPercent ?? -1;
    if (aw !== bw) return bw - aw;
    if (a.freshnessRank !== b.freshnessRank) return b.freshnessRank - a.freshnessRank;
    return a.alias.localeCompare(b.alias);
  };

  autoScored.sort(compareScored);
  chromeScored.sort(compareScored);

  const stripScore = ({
    freshnessRank: _f,
    resetRecovered: _r,
    mechRank: _m,
    ...rest
  }: ScoredCandidate): QuotaFailoverCandidate => rest;

  const autoCandidates = autoScored.map(stripScore);
  const chromeCandidates = chromeScored.map(stripScore);

  const recommendedTarget =
    autoCandidates[0] ??
    (policy.chromeFallbackMode !== 'off' ? chromeCandidates[0] ?? null : null);

  let statusNote = '할당량 여유 — 자동 전환 대기 중';
  if (!policy.enabled) {
    statusNote = '자동 계정 전환이 꺼져 있습니다.';
  } else if (isBelowThreshold) {
    if (autoCandidates.length > 0) {
      const top = autoCandidates[0];
      statusNote = `활성 계정 임계치(${policy.thresholdPercent}%) 이하 — '${top.alias}' 무클릭 전환 준비됨`;
    } else if (chromeCandidates.length > 0) {
      const top = chromeCandidates[0];
      statusNote = `할당량 부족 · '${top.alias}'(${top.effectiveRemainingPercent ?? '-'}%) Chrome 전환 가능`;
    } else {
      statusNote = '할당량 부족 상태이나 전환 가능한 여유 계정이 없습니다.';
    }
  } else if (autoCandidates.length > 0) {
    statusNote = `자동 보호 활성 (${policy.thresholdPercent}% 이하 시 '${autoCandidates[0].alias}'로 자동 전환)`;
  } else if (chromeCandidates.length > 0) {
    statusNote = `대기 보호 활성 (${policy.thresholdPercent}% 이하 시 여유 Chrome 계정 추천)`;
  } else if (otherConfiguredCount > 0) {
    statusNote = `현재 계정이 가장 여유롭습니다 (${activeRemainingPercent ?? '--'}% · 예비 계정 ${otherConfiguredCount}개 대기 중)`;
  } else {
    statusNote = '다른 여유 계정 또는 독립 Worker를 등록하면 부족 시 자동 전환됩니다.';
  }

  return {
    activeItem,
    activeAccountId,
    activeRuntimeId,
    activeEmail,
    activeRemainingPercent,
    isBelowThreshold,
    autoCandidates,
    chromeCandidates,
    recommendedTarget,
    statusNote,
  };
}

export function computeCooldownRemainingSec(
  lastSwitchAt: string | null,
  cooldownSeconds: number,
  nowMs = Date.now(),
): number {
  if (!lastSwitchAt) return 0;
  const ms = Date.parse(lastSwitchAt);
  if (!Number.isFinite(ms)) return 0;
  const elapsedSec = Math.floor((nowMs - ms) / 1000);
  if (elapsedSec < 0 || elapsedSec >= cooldownSeconds) return 0;
  return cooldownSeconds - elapsedSec;
}

export function buildQuotaFailoverSnapshot(
  store: QuotaFailoverStoreFile,
  plan: EvaluatedFailoverPlan,
  nowMs = Date.now(),
): QuotaFailoverSnapshot {
  return {
    policy: store.policy,
    lastEvaluatedAt: store.lastEvaluatedAt,
    lastSwitchAt: store.lastSwitchAt,
    cooldownRemainingSec: computeCooldownRemainingSec(
      store.lastSwitchAt,
      store.policy.cooldownSeconds,
      nowMs,
    ),
    activeAccountId: plan.activeAccountId,
    activeRuntimeId: plan.activeRuntimeId,
    activeEmail: plan.activeEmail,
    activeRemainingPercent: plan.activeRemainingPercent,
    isBelowThreshold: plan.isBelowThreshold,
    recommendedTarget: plan.recommendedTarget,
    eligibleAutoTargetsCount: plan.autoCandidates.length,
    chromeCandidatesCount: plan.chromeCandidates.length,
    statusNote: plan.statusNote,
    history: store.history,
  };
}
