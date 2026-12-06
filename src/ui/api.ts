import type { App } from '@modelcontextprotocol/ext-apps/react-with-deps';
import type {
  AccountPreferredSwitchMode,
  AccountProfile,
  AccountsSystemSnapshot,
  AllAccountsQuotaSummary,
  AuthMethodId,
  AuthSwitchSession,
  BrowserEngineType,
  BrowserOAuthCapabilityReport,
  BrowserProfileRecord,
  InstalledBrowserBinary,
} from '../shared/types.js';

export interface FilePreviewPayload {
  filePath: string;
  fileName: string;
  content: string;
  sizeBytes: number;
}

export interface AgyUiBridge {
  mode: 'mcp-app' | 'standalone';
  callTool<T = unknown>(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<T>;
  openFile(
    localPath: string,
  ): Promise<{ opened: boolean; reason?: string }>;
  sendToHostChat?(
    text: string,
    options?: { newBackgroundConversation?: boolean },
  ): Promise<void>;
  attachContext?(text: string): Promise<void>;
}

export type AppOrBridge = App | AgyUiBridge;

interface RawToolResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
}

function isBridge(target: AppOrBridge): target is AgyUiBridge {
  return 'mode' in target && typeof target.callTool === 'function';
}

function extractToolResult<T>(result: RawToolResult, toolName: string): T {
  if (result.isError) {
    const errText =
      result.content
        ?.map((c) => c.text ?? '')
        .filter(Boolean)
        .join('\n') || `Tool '${toolName}' failed`;
    throw new Error(errText);
  }

  if (result.structuredContent !== undefined) {
    return result.structuredContent as T;
  }

  const text = result.content
    ?.map((c) => c.text ?? '')
    .filter(Boolean)
    .join('\n');
  if (text) {
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }
  return {} as T;
}

const DEFAULT_READ_TIMEOUT_MS = 12_000;
const SLOW_OPERATION_TIMEOUT_MS = 45_000;

const SLOW_TOOLS = new Set([
  'verify_account_session',
  'start_account_switch',
  'confirm_account_switch',
  'scan_browser_profiles',
  'send_conversation_message',
]);

const ALWAYS_RETRYABLE_READ_TOOLS = new Set([
  'get_system_overview',
  'get_projects_and_settings',
  'get_accounts_status',
  'list_conversations',
  'get_conversation_transcript',
  'list_customizations',
  'get_orchestration_data',
  'app_get_integrations',
  'app_list_runtimes',
]);

function isRetryableReadTool(
  name: string,
  args: Record<string, unknown>,
): boolean {
  if (ALWAYS_RETRYABLE_READ_TOOLS.has(name)) {
    return !(name === 'get_accounts_status' && args.verifyLive === true);
  }
  if (name === 'get_account_quota') return !args.forceRefresh;
  if (name === 'get_all_accounts_quota') return !args.refresh;
  if (name === 'get_usage_metrics') return !args.refreshQuota;
  return false;
}

function resolveToolTimeoutMs(
  name: string,
  args: Record<string, unknown>,
): number {
  if (
    SLOW_TOOLS.has(name) ||
    (name === 'get_account_quota' && Boolean(args.forceRefresh)) ||
    (name === 'get_all_accounts_quota' && Boolean(args.refresh)) ||
    (name === 'get_accounts_status' && Boolean(args.verifyLive))
  ) {
    return SLOW_OPERATION_TIMEOUT_MS;
  }
  return DEFAULT_READ_TIMEOUT_MS;
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => globalThis.setTimeout(resolve, ms));
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label: string,
): Promise<Response> {
  const ac = new AbortController();
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      cache: 'no-store',
      signal: ac.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new Error(
        `요청 시간이 초과되었습니다 (${label}, ${Math.round(timeoutMs / 1000)}초) — 네트워크 연결을 확인해 주세요.`,
      );
    }
    throw err;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

export async function checkGatewayAuth(
  baseUrl: string,
  token: string,
  timeoutMs = 8_000,
): Promise<{
  ok: boolean;
  latencyMs: number;
  status?: number;
  error?: string;
}> {
  const cleanUrl = baseUrl.trim().replace(/\/+$/, '');
  const started = performance.now();
  const headers = { Authorization: `Bearer ${token.trim()}` };
  try {
    let res = await fetchWithTimeout(
      `${cleanUrl}/api/v1/auth/check`,
      { headers },
      timeoutMs,
      'auth/check',
    );
    // Fallback cleanly when connecting to a pre-1.4.2 gateway
    if (res.status === 404) {
      res = await fetchWithTimeout(
        `${cleanUrl}/api/v1/overview`,
        { headers },
        timeoutMs,
        'overview',
      );
    }
    const latencyMs = Math.max(1, Math.round(performance.now() - started));
    if (res.ok) {
      return { ok: true, latencyMs, status: res.status };
    }
    return {
      ok: false,
      latencyMs,
      status: res.status,
      error:
        res.status === 401
          ? 'Bearer 토큰이 올바르지 않습니다.'
          : `서버 응답 오류 (HTTP ${res.status})`,
    };
  } catch (err) {
    const latencyMs = Math.max(1, Math.round(performance.now() - started));
    const rawMsg = err instanceof Error ? err.message : String(err);
    const friendly =
      rawMsg.includes('Failed to fetch') || rawMsg.includes('NetworkError')
        ? '게이트웨이 서버에 연결할 수 없습니다. URL과 동일 네트워크/포트 상태를 확인해 주세요.'
        : rawMsg;
    return { ok: false, latencyMs, error: friendly };
  }
}

export function createStandaloneBridge(options: {
  baseUrl: string;
  token: string;
  onUnauthorized?: () => void;
  onOpenFilePreview?: (file: FilePreviewPayload) => void;
}): AgyUiBridge {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const token = options.token;

  async function callToolHttp<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (name === '__gateway_bootstrap') {
      const qs = args.fast ? '?fast=1' : '';
      const maxAttempts = 2;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const res = await fetchWithTimeout(
            `${baseUrl}/api/v1/bootstrap${qs}`,
            {
              method: 'GET',
              headers: { Authorization: `Bearer ${token}` },
            },
            DEFAULT_READ_TIMEOUT_MS,
            'bootstrap',
          );
          if (res.status === 401) {
            options.onUnauthorized?.();
            throw new Error('인증 토큰이 유효하지 않거나 만료되었습니다.');
          }
          if (res.status === 404) {
            return null as unknown as T;
          }
          if (
            (res.status === 502 || res.status === 503 || res.status === 504) &&
            attempt + 1 < maxAttempts
          ) {
            await sleepMs(250);
            continue;
          }
          if (!res.ok) {
            throw new Error(`Bootstrap failed (${res.status})`);
          }
          return (await res.json()) as T;
        } catch (err) {
          if (attempt + 1 >= maxAttempts) throw err;
          await sleepMs(250);
        }
      }
      return null as unknown as T;
    }

    const timeoutMs = resolveToolTimeoutMs(name, args);
    const canRetry = isRetryableReadTool(name, args);
    const maxAttempts = canRetry ? 3 : 1;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let res: Response;
      try {
        res = await fetchWithTimeout(
          `${baseUrl}/api/v1/tools/${encodeURIComponent(name)}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(args),
          },
          timeoutMs,
          name,
        );
      } catch (err) {
        if (canRetry && attempt + 1 < maxAttempts) {
          await sleepMs(250 * (attempt + 1) + Math.floor(Math.random() * 120));
          continue;
        }
        throw err;
      }

      if (res.status === 401) {
        options.onUnauthorized?.();
        throw new Error('인증 토큰이 유효하지 않거나 만료되었습니다.');
      }

      if (
        canRetry &&
        (res.status === 502 || res.status === 503 || res.status === 504) &&
        attempt + 1 < maxAttempts
      ) {
        await sleepMs(250 * (attempt + 1) + Math.floor(Math.random() * 120));
        continue;
      }

      const bodyText = await res.text();
      let parsed: Record<string, unknown> = {};
      if (bodyText) {
        try {
          parsed = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          throw new Error(bodyText);
        }
      }

      if (!res.ok) {
        throw new Error(
          typeof parsed.error === 'string'
            ? parsed.error
            : `Request to '${name}' failed (${res.status})`,
        );
      }

      return extractToolResult<T>(parsed as unknown as RawToolResult, name);
    }

    throw new Error(`Request to '${name}' exhausted retries.`);
  }

  return {
    mode: 'standalone',
    callTool: callToolHttp,
    async openFile(localPath: string) {
      try {
        const preview = await callToolHttp<FilePreviewPayload>(
          'app_read_file_preview',
          { filePath: localPath },
        );
        options.onOpenFilePreview?.(preview);
        return { opened: true };
      } catch (err) {
        return {
          opened: false,
          reason: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}

export async function callTool<T = unknown>(
  app: AppOrBridge,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  if (isBridge(app)) {
    return app.callTool<T>(name, args);
  }

  const result = await app.callServerTool({
    name,
    arguments: args,
  });
  return extractToolResult<T>(result as RawToolResult, name);
}

export function localPathToFileUri(localPath: string): string {
  const normalized = localPath.replace(/\\/g, '/');
  if (/^[A-Za-z]:\//.test(normalized)) {
    return encodeURI(`file:///${normalized}`);
  }
  if (normalized.startsWith('/')) {
    return encodeURI(`file://${normalized}`);
  }
  return encodeURI(`file:///${normalized}`);
}

export async function openFileInAuxPane(
  app: AppOrBridge,
  localPath: string,
): Promise<{ opened: boolean; reason?: string }> {
  if (isBridge(app)) {
    return app.openFile(localPath);
  }

  const uri = localPathToFileUri(localPath);
  try {
    const res = (await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      undefined as any,
    )) as { isError?: boolean } | undefined;

    if (res?.isError) {
      return {
        opened: false,
        reason: '현재 화면(전체 페이지 등)에서는 사이드 패널 파일 뷰어를 열 수 없습니다.',
      };
    }
    return { opened: true };
  } catch (err) {
    return {
      opened: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function sendChatMessage(
  app: AppOrBridge,
  text: string,
  options?: { newBackgroundConversation?: boolean },
): Promise<void> {
  if (isBridge(app)) {
    if (app.sendToHostChat) {
      await app.sendToHostChat(text, options);
      return;
    }
    throw new Error('독립 앱 모드에서는 대화 관리 탭에서 직접 대화를 실행할 수 있습니다.');
  }

  const params: Record<string, unknown> = {
    role: 'user',
    content: [{ type: 'text', text }],
  };
  if (options?.newBackgroundConversation) {
    params._meta = {
      'com.google.antigravity/message': { target: 'new' },
    };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await app.sendMessage(params as any);
}

export async function attachModelContext(
  app: AppOrBridge,
  text: string,
): Promise<void> {
  if (isBridge(app)) {
    if (app.attachContext) {
      await app.attachContext(text);
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      await navigator.clipboard.writeText(text);
      return;
    }
    throw new Error('컨텍스트 첨부를 지원하지 않는 환경입니다.');
  }

  await app.updateModelContext({
    content: [{ type: 'text', text }],
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatRelativeTime(iso: string): string {
  if (!iso) return '-';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec < 60) return `${Math.max(0, diffSec)}초 전`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}시간 전`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}일 전`;
  return new Date(ts).toLocaleDateString('ko-KR');
}

export async function verifyAccountSession(
  app: AppOrBridge,
  refreshUsage = true,
): Promise<AccountsSystemSnapshot> {
  return callTool<AccountsSystemSnapshot>(app, 'app_verify_account_session', {
    refreshUsage,
  });
}

export async function addAccountProfile(
  app: AppOrBridge,
  input: {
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
  },
): Promise<AccountProfile> {
  return callTool<AccountProfile>(app, 'app_add_account', input);
}

export async function updateAccountAlias(
  app: AppOrBridge,
  input: {
    accountId: string;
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
  return callTool<AccountProfile>(app, 'app_update_account', input);
}

export async function startAccountSwitch(
  app: AppOrBridge,
  input: {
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
  },
): Promise<AuthSwitchSession> {
  return callTool<AuthSwitchSession>(app, 'app_switch_account', input);
}

export async function confirmAccountSwitch(
  app: AppOrBridge,
  options?: {
    sessionId?: string;
    ignoreConflicts?: boolean;
    forceManualLoginWait?: boolean;
  },
): Promise<AuthSwitchSession> {
  return callTool<AuthSwitchSession>(app, 'app_confirm_account_switch', options ?? {});
}

export async function cancelAccountSwitch(
  app: AppOrBridge,
  sessionId?: string,
): Promise<AuthSwitchSession> {
  return callTool<AuthSwitchSession>(app, 'app_cancel_account_switch', { sessionId });
}

export async function recoverAccountSwitch(
  app: AppOrBridge,
  action: 'recheck' | 'accept_actual' | 'retry_auth' | 'reset',
): Promise<AuthSwitchSession> {
  return callTool<AuthSwitchSession>(app, 'app_recover_account_switch', { action });
}

export async function scanBrowserProfiles(app: AppOrBridge): Promise<{
  progId: string | null;
  browsers: InstalledBrowserBinary[];
  profiles: BrowserProfileRecord[];
  oauthCapabilities: BrowserOAuthCapabilityReport;
}> {
  return callTool(app, 'app_scan_browser_profiles', {});
}

export async function registerBrowserProfile(
  app: AppOrBridge,
  input: {
    engine: BrowserEngineType;
    displayName: string;
    profileDirectory: string;
    userDataDir?: string;
    executablePath?: string;
    detectedEmail?: string;
    linkedAccountId?: string;
  },
): Promise<BrowserProfileRecord> {
  return callTool<BrowserProfileRecord>(app, 'app_register_browser_profile', input);
}

export async function deleteBrowserProfile(
  app: AppOrBridge,
  profileId: string,
): Promise<{ deletedProfileId: string }> {
  return callTool<{ deletedProfileId: string }>(app, 'app_delete_browser_profile', {
    profileId,
  });
}

export async function linkAccountBrowserProfile(
  app: AppOrBridge,
  input: {
    accountId: string;
    browserProfileId: string | null;
    preferredSwitchMode?: AccountPreferredSwitchMode;
  },
): Promise<{ accountId: string; browserProfileId: string | null }> {
  return callTool(app, 'app_link_account_browser_profile', input);
}

export async function launchAccountBrowserProfile(
  app: AppOrBridge,
  input: {
    accountId?: string;
    browserProfileId?: string;
    url?: string;
  },
): Promise<{ launched: boolean; profileId: string | null; message: string }> {
  return callTool(app, 'app_launch_account_browser_profile', input);
}

export async function submitAccountSwitchCode(
  app: AppOrBridge,
  input: string,
): Promise<{ accepted: boolean }> {
  return callTool<{ accepted: boolean }>(app, 'app_submit_account_switch_code', {
    input,
  });
}

export async function getAllAccountsQuota(
  app: AppOrBridge,
  refresh = false,
): Promise<AllAccountsQuotaSummary> {
  return callTool<AllAccountsQuotaSummary>(app, 'app_get_all_accounts_quota', {
    refresh,
  });
}
