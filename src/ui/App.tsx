import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bell,
  Bot,
  CheckCircle2,
  ClipboardPaste,
  Download,
  FolderGit2,
  Gauge,
  KeyRound,
  Loader2,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Plug,
  Radio,
  RefreshCw,
  Search,
  SlidersHorizontal,
  SquarePen,
  Sun,
  Users,
  Wifi,
  WifiOff,
  Wrench,
} from 'lucide-react';
import {
  useApp,
  useHostStyles,
} from '@modelcontextprotocol/ext-apps/react-with-deps';
import type {
  AccountQuotaData,
  AccountsSystemSnapshot,
  AgyEvent,
  AllAccountsQuotaSummary,
  ConversationItem,
  ConversationListResult,
  ConversationLiveTask,
  CustomizationsInventory,
  IntegrationsData,
  OrchestrationData,
  ProjectsAndSettingsData,
  QuotaFailoverSnapshot,
  SystemOverview,
  TabId,
  UsageMetricsData,
  UsageRange,
} from '../shared/types.js';
import type { AppUpdateCheckResult } from '../shared/version.js';
import { formatQuotaWindowLabel } from '../shared/quota-utils.js';
import {
  type AgyUiBridge,
  type AppOrBridge,
  type EndpointProbeResult,
  type FilePreviewPayload,
  type SavedEndpointRecord,
  callTool,
  checkGatewayAuth,
  clearCachedBootstrap,
  createStandaloneBridge,
  executeQuotaFailover,
  formatBytes,
  formatRelativeTime,
  getAllAccountsQuota,
  getQuotaFailover,
  parseGatewaySyncInput,
  probeGatewayEndpoints,
  readCachedBootstrap,
  readSavedEndpoints,
  recordSavedEndpoint,
  saveMediaToDevice,
  sendChatMessage,
  writeCachedBootstrap,
} from './api.js';
import {
  consumeAndroidDeepLink,
  readNativeNetworkState,
  spawnTapRipple,
  triggerHaptic,
} from './feedback.js';
import {
  type UpdaterProgressEvent,
  checkGitHubAppUpdate,
  getAutoUpdateEnabled,
  getConfiguredGithubRepo,
  getInstalledAppVersion,
  openExternalReleasePage,
  startNativeApkUpdate,
} from './updater.js';
import {
  type AppNotificationEntry,
  type AppNotificationPermission,
  type AppNotificationPrefs,
  type LiveProgressNotificationPayload,
  buildLiveProgressPayload,
  checkLowQuotaNotification,
  consumePendingAndroidNavTarget,
  fireOsNotification,
  getNotificationPermissionState,
  getNotifPromptDismissed,
  loadNotificationFeed,
  loadNotificationPrefs,
  loadPinnedProgressIds,
  mapSseEventToNotification,
  pinOsLiveProgress,
  requestAppNotificationPermission,
  saveNotificationFeed,
  saveNotificationPrefs,
  savePinnedProgressIds,
  setNotifPromptDismissed,
  shouldSendOsPopupForEntry,
  shouldShowInAppBannerForEntry,
  syncAndroidNotificationConfig,
  triggerNotificationFeedback,
  unpinOsLiveProgress,
  updateOsLiveProgress,
} from './notifications.js';
import {
  type InAppBannerItem,
  InAppBannerStack,
  NotificationCenterModal,
} from './components/NotificationCenter.js';
import {
  AccountAvatar,
  BrandGlyph,
  Modal,
  TabErrorBoundary,
  Toast,
  ToastState,
} from './components/UiPrimitives.js';
import { ImageLightbox } from './components/ImageLightbox.js';
import { OverviewTab } from './components/OverviewTab.js';
import { AccountsTab } from './components/AccountsTab.js';
import { ConversationsTab } from './components/ConversationsTab.js';
import { UsageTab } from './components/UsageTab.js';
import { CustomizationsTab } from './components/CustomizationsTab.js';
import { OrchestrationTab } from './components/OrchestrationTab.js';
import { ProjectsSettingsTab } from './components/ProjectsSettingsTab.js';
import { IntegrationsTab } from './components/IntegrationsTab.js';

const STORAGE_URL_KEY = 'agy_control_standalone_url';
const STORAGE_TOKEN_KEY = 'agy_control_standalone_token';
const STORAGE_THEME_KEY = 'agy_control_theme';

interface StandaloneCreds {
  baseUrl: string;
  token: string;
}

function defaultGatewayOrigin(): string {
  if (typeof window === 'undefined') return 'http://127.0.0.1:3000';
  const origin = window.location.origin;
  if (
    origin.startsWith('http://') ||
    (origin.startsWith('https://') &&
      !origin.includes('appassets.androidplatform.net'))
  ) {
    return origin;
  }
  return 'http://192.168.45.113:3000';
}

function readInitialStandaloneCreds(): StandaloneCreds {
  let baseUrl = defaultGatewayOrigin();
  let token = '';

  if (typeof window !== 'undefined') {
    const savedUrl = window.localStorage.getItem(STORAGE_URL_KEY);
    const savedToken = window.localStorage.getItem(STORAGE_TOKEN_KEY);
    if (savedUrl) baseUrl = savedUrl;
    if (savedToken) token = savedToken;

    const hash = window.location.hash.replace(/^#/, '');
    if (hash) {
      const params = new URLSearchParams(hash);
      const hashToken = params.get('token')?.trim();
      const hashApi = params.get('api')?.trim();
      if (hashApi) {
        baseUrl = hashApi.replace(/\/+$/, '');
        window.localStorage.setItem(STORAGE_URL_KEY, baseUrl);
      }
      if (hashToken) {
        token = hashToken;
        window.localStorage.setItem(STORAGE_TOKEN_KEY, token);
      }
      if (hashToken || hashApi) {
        window.history.replaceState(
          null,
          '',
          window.location.pathname + window.location.search,
        );
      }
    }
  }

  return { baseUrl: baseUrl.replace(/\/+$/, ''), token };
}

export function App() {
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      const control = target.closest<HTMLElement>(
        '.btn, .icon-btn, .nav-tab, .seg-btn, .topbar-title-pill, .connection-pill, .clickable',
      );
      if (!control) return;
      if (
        control.matches(':disabled, [aria-disabled="true"]') ||
        (control as HTMLButtonElement).disabled
      ) {
        return;
      }
      spawnTapRipple(control, e.clientX, e.clientY);
      triggerHaptic('light');
    };
    document.addEventListener('pointerdown', onPointerDown, { passive: true });
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, []);

  const isStandalone =
    typeof window !== 'undefined' &&
    window.parent === window &&
    !window.location.search.includes('mcp=1');

  return isStandalone ? <StandaloneAppShell /> : <McpAppShell />;
}

function McpAppShell() {
  const [requestedTab, setRequestedTab] = useState<TabId | undefined>(undefined);
  const [initialOverview, setInitialOverview] = useState<SystemOverview | null>(
    null,
  );
  const [toast, setToast] = useState<ToastState | null>(null);

  const showToast = useCallback(
    (kind: 'info' | 'success' | 'error', message: string) => {
      const id = Date.now();
      setToast({ id, kind, message });
      window.setTimeout(() => {
        setToast((cur) => (cur?.id === id ? null : cur));
      }, 4200);
    },
    [],
  );

  const { app, isConnected, error } = useApp({
    appInfo: { name: 'AGY Control', version: '1.5.3' },
    capabilities: {},
    onAppCreated: (createdApp) => {
      createdApp.ontoolinput = (input) => {
        const tab = input?.arguments?.tab as TabId | undefined;
        if (tab) setRequestedTab(tab);
      };

      createdApp.ontoolresult = (result) => {
        const sc = result?.structuredContent as
          | { initialTab?: TabId; overview?: SystemOverview }
          | undefined;
        if (sc?.initialTab) setRequestedTab(sc.initialTab);
        if (sc?.overview) setInitialOverview(sc.overview);
      };

      createdApp.onerror = (err) => {
        showToast('error', err.message || 'MCP App 브리지 오류가 발생했습니다.');
      };
    },
  });

  useHostStyles(app, app?.getHostContext());

  if (error) {
    return (
      <div style={{ padding: 20 }}>
        <div className="notice danger">
          <strong>호스트 연결 오류:</strong> {error.message}
        </div>
      </div>
    );
  }

  if (!isConnected || !app) {
    return (
      <div className="empty-state" style={{ margin: 20 }}>
        AGY Control 연결 중...
      </div>
    );
  }

  const hostCaps = app.getHostCapabilities();
  return (
    <DashboardWorkspace
      bridge={app}
      canMessage={Boolean(hostCaps?.message)}
      canUpdateContext={Boolean(hostCaps?.updateModelContext)}
      standalone={false}
      requestedTab={requestedTab}
      initialOverview={initialOverview}
      toast={toast}
      onDismissToast={() => setToast(null)}
      showToast={showToast}
    />
  );
}

function StandaloneAppShell() {
  const [creds, setCreds] = useState<StandaloneCreds>(() =>
    readInitialStandaloneCreds(),
  );
  const [inputUrl, setInputUrl] = useState(creds.baseUrl);
  const [inputToken, setInputToken] = useState(creds.token);
  const [rememberToken, setRememberToken] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [testingProbe, setTestingProbe] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [probeBadge, setProbeBadge] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [savedEndpoints, setSavedEndpoints] = useState<SavedEndpointRecord[]>(() =>
    readSavedEndpoints(),
  );

  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (typeof window === 'undefined') return 'dark';
    return window.localStorage.getItem(STORAGE_THEME_KEY) === 'light'
      ? 'light'
      : 'dark';
  });

  const [toast, setToast] = useState<ToastState | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [reconnectAttempt, setReconnectAttempt] = useState(0);
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [networkState, setNetworkState] = useState<{
    available: boolean;
    transport: string;
  }>(() => {
    const nativeNet = readNativeNetworkState();
    if (nativeNet) return nativeNet;
    const online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
    return { available: online, transport: online ? 'web' : 'none' };
  });
  const [lastSseEvent, setLastSseEvent] = useState<AgyEvent | null>(null);
  const [filePreview, setFilePreview] = useState<FilePreviewPayload | null>(
    null,
  );

  useEffect(() => {
    if (!filePreview || typeof window === 'undefined') return;
    const win = window as unknown as {
      __agyCloseActiveOverlay?: (() => boolean) | null;
    };
    const prev = win.__agyCloseActiveOverlay;
    win.__agyCloseActiveOverlay = () => {
      setFilePreview(null);
      return true;
    };
    return () => {
      if (win.__agyCloseActiveOverlay) {
        win.__agyCloseActiveOverlay = prev ?? null;
      }
    };
  }, [filePreview]);
  const lastEventIdRef = useRef<string | null>(null);
  const sseConnectedRef = useRef(false);
  const hadConnectedOnceRef = useRef(false);
  const lastSseActivityRef = useRef(0);
  const failoverInFlightRef = useRef(false);

  const toastSeqRef = useRef(0);
  const showToast = useCallback(
    (kind: 'info' | 'success' | 'error', message: string) => {
      if (kind === 'success') triggerHaptic('success');
      else if (kind === 'error') triggerHaptic('error');
      const id = ++toastSeqRef.current;
      setToast({ id, kind, message });
      window.setTimeout(() => {
        setToast((cur) => (cur?.id === id ? null : cur));
      }, 4200);
    },
    [],
  );

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    window.localStorage.setItem(STORAGE_THEME_KEY, theme);
    const android = (window as { AgyAndroid?: { setSystemBarTheme?: (isLight: boolean) => void } })
      .AgyAndroid;
    android?.setSystemBarTheme?.(theme === 'light');
  }, [theme]);

  const disconnect = useCallback((reason?: string) => {
    window.localStorage.removeItem(STORAGE_TOKEN_KEY);
    clearCachedBootstrap();
    setCreds((c) => ({ ...c, token: '' }));
    setInputToken('');
    setSseConnected(false);
    setReconnectAttempt(0);
    setLatencyMs(null);
    if (reason) setAuthError(reason);
  }, []);

  const persistWorkingEndpoints = useCallback(
    (
      primaryUrl: string,
      latency?: number,
      lanOrigins?: string[],
      externalUrl?: string | null,
    ) => {
      if (externalUrl && externalUrl !== primaryUrl) {
        recordSavedEndpoint(externalUrl, { label: '외부 접속 주소' });
      }
      if (lanOrigins && lanOrigins.length > 0) {
        for (const lanUrl of lanOrigins.slice(0, 5)) {
          if (lanUrl !== primaryUrl) {
            recordSavedEndpoint(lanUrl, { label: '자동 감지 LAN' });
          }
        }
      }
      const next = recordSavedEndpoint(primaryUrl, { latencyMs: latency });
      setSavedEndpoints(next);
    },
    [],
  );

  const applySyncPacket = useCallback(
    async (rawInput: string, autoConnect = true): Promise<boolean> => {
      const parsed = parseGatewaySyncInput(rawInput);
      if (!parsed) return false;
      const nextUrls = parsed.urls;
      const nextToken = parsed.token ?? inputToken.trim();
      for (const u of nextUrls) {
        recordSavedEndpoint(u, { label: '동기화 링크' });
      }
      if (nextUrls.length > 0) {
        setSavedEndpoints(readSavedEndpoints());
        setInputUrl(nextUrls[0]);
      }
      if (parsed.token) {
        setInputToken(parsed.token);
      }
      if (!autoConnect || !nextToken || nextUrls.length === 0) {
        setProbeBadge({
          ok: true,
          message: '동기화 정보를 입력란에 자동 채웠습니다.',
        });
        triggerHaptic('success');
        return true;
      }

      try {
        setConnecting(true);
        setAuthError(null);
        const results = await probeGatewayEndpoints(nextUrls, nextToken, 4_000);
        const winner = results.find((r) => r.ok);
        if (!winner) {
          throw new Error(
            results[0]?.error || '동기화 링크의 서버에 연결할 수 없습니다.',
          );
        }
        if (rememberToken) {
          window.localStorage.setItem(STORAGE_URL_KEY, winner.url);
          window.localStorage.setItem(STORAGE_TOKEN_KEY, nextToken);
        }
        persistWorkingEndpoints(
          winner.url,
          winner.latencyMs,
          winner.lanOrigins,
          winner.externalUrl,
        );
        setLatencyMs(winner.latencyMs);
        setLastSyncedAt(new Date().toISOString());
        setCreds({ baseUrl: winner.url, token: nextToken });
        showToast('success', `원클릭 동기화 연결 완료 (${winner.latencyMs}ms)`);
        return true;
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : String(err));
        triggerHaptic('error');
        return true;
      } finally {
        setConnecting(false);
      }
    },
    [inputToken, rememberToken, persistWorkingEndpoints, showToast],
  );

  // Auto-apply URL fragment (`#agy_sync=...`) and Android deep-link intents (`agycontrol://connect?...`)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.location.hash.includes('agy_sync=')) {
      const hashRaw = window.location.hash;
      try {
        window.history.replaceState(
          null,
          '',
          window.location.pathname + window.location.search,
        );
      } catch {
        // Ignore history restrictions
      }
      void applySyncPacket(hashRaw, true);
    }

    const pendingUri = consumeAndroidDeepLink();
    if (pendingUri) {
      void applySyncPacket(pendingUri, true);
    }

    const onDeepLink = (e: Event) => {
      const uri = (e as CustomEvent<{ uri?: string }>).detail?.uri;
      if (uri) {
        void applySyncPacket(uri, true);
      }
    };
    window.addEventListener('agy:deep-link', onDeepLink as EventListener);
    return () =>
      window.removeEventListener('agy:deep-link', onDeepLink as EventListener);
  }, [applySyncPacket]);

  const bridge: AgyUiBridge | null = useMemo(() => {
    if (!creds.token) return null;
    return createStandaloneBridge({
      baseUrl: creds.baseUrl,
      token: creds.token,
      onUnauthorized: () => {
        disconnect('Bearer 토큰이 거부되었거나 변경되었습니다. 다시 입력해 주세요.');
      },
      onOpenFilePreview: (file) => setFilePreview(file),
      onLatencySample: (ms) => {
        setLatencyMs(ms);
        setLastSyncedAt(new Date().toISOString());
      },
      onNetworkFailure: () => {
        setReconnectAttempt((n) => Math.max(n, 1));
      },
    });
  }, [creds.baseUrl, creds.token, disconnect]);

  // Sync native Android background SSE alert service with live gateway credentials
  useEffect(() => {
    syncAndroidNotificationConfig(loadNotificationPrefs(), {
      baseUrl: creds.baseUrl,
      token: creds.token,
    });
  }, [creds.baseUrl, creds.token]);

  // Resilient Auto-Reconnecting Gateway SSE Subscription (with heartbeat watchdog & wake recovery)
  useEffect(() => {
    if (!creds.token) return;
    let disposed = false;
    let attempt = 0;
    let streamSeq = 0;
    let currentAc: AbortController | null = null;
    let reconnectTimer: number | null = null;
    let watchdogTimer: number | null = null;

    const clearTimers = () => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (watchdogTimer !== null) {
        window.clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
    };

    const scheduleReconnect = (immediate = false) => {
      if (disposed) return;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      const delayMs = immediate
        ? 60
        : Math.min(
            15_000,
            Math.round(700 * Math.pow(1.8, attempt) + Math.random() * 250),
          );
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        void connectStream();
      }, delayMs);
    };

    const connectStream = async () => {
      if (disposed) return;
      const mySeq = ++streamSeq;
      if (currentAc) {
        currentAc.abort();
      }
      const ac = new AbortController();
      currentAc = ac;
      let handshakeDone = false;
      const connectTimeout = window.setTimeout(() => {
        if (!handshakeDone) ac.abort();
      }, 10_000);

      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${creds.token}`,
          Accept: 'text/event-stream',
        };
        if (lastEventIdRef.current) {
          headers['Last-Event-ID'] = lastEventIdRef.current;
        }
        const res = await fetch(`${creds.baseUrl}/api/v1/events`, {
          headers,
          cache: 'no-store',
          signal: ac.signal,
        });
        handshakeDone = true;
        window.clearTimeout(connectTimeout);
        if (disposed || mySeq !== streamSeq) return;

        if (res.status === 401) {
          sseConnectedRef.current = false;
          setSseConnected(false);
          disconnect('Bearer 토큰이 거부되었거나 변경되었습니다. 다시 입력해 주세요.');
          return;
        }
        if (!res.ok || !res.body) {
          throw new Error(`SSE stream HTTP ${res.status}`);
        }

        const wasDisconnected = !sseConnectedRef.current && hadConnectedOnceRef.current;
        attempt = 0;
        setReconnectAttempt(0);
        hadConnectedOnceRef.current = true;
        sseConnectedRef.current = true;
        lastSseActivityRef.current = Date.now();
        setSseConnected(true);
        setLastSyncedAt(new Date().toISOString());
        if (wasDisconnected) {
          window.dispatchEvent(new CustomEvent('agy:sync'));
        }

        if (watchdogTimer !== null) window.clearInterval(watchdogTimer);
        watchdogTimer = window.setInterval(() => {
          if (disposed || ac.signal.aborted) return;
          if (Date.now() - lastSseActivityRef.current > 42_000) {
            ac.abort();
          }
        }, 10_000);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!disposed) {
          const { done, value } = await reader.read();
          if (done) break;
          lastSseActivityRef.current = Date.now();
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const lines = frame.split('\n');
            const idLine = lines.find((l) => l.startsWith('id:'));
            if (idLine) {
              const idVal = idLine.slice(3).trim();
              if (idVal) lastEventIdRef.current = idVal;
            }
            const dataLines = lines
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim());
            if (dataLines.length === 0) continue;
            try {
              const ev = JSON.parse(dataLines.join('\n')) as AgyEvent;
              if (ev.id && ev.type) {
                lastEventIdRef.current = ev.id;
                if (ev.type === 'gateway.token_rotated') {
                  const nextTok =
                    typeof ev.payload?.token === 'string'
                      ? ev.payload.token.trim()
                      : '';
                  const nextExt =
                    typeof ev.payload?.externalUrl === 'string'
                      ? ev.payload.externalUrl
                      : null;
                  const nextLans = Array.isArray(ev.payload?.lanOrigins)
                    ? ev.payload.lanOrigins.filter(
                        (u): u is string => typeof u === 'string',
                      )
                    : undefined;
                  persistWorkingEndpoints(
                    creds.baseUrl,
                    undefined,
                    nextLans,
                    nextExt,
                  );
                  if (nextTok && nextTok !== creds.token) {
                    if (window.localStorage.getItem(STORAGE_TOKEN_KEY)) {
                      window.localStorage.setItem(STORAGE_TOKEN_KEY, nextTok);
                    }
                    setInputToken(nextTok);
                    setCreds((cur) => ({ ...cur, token: nextTok }));
                    showToast(
                      'success',
                      '새 게이트웨이 토큰이 자동으로 동기화되었습니다.',
                    );
                  }
                  continue;
                }
                if (ev.type === 'gateway.network_updated') {
                  const nextExt =
                    typeof ev.payload?.externalUrl === 'string'
                      ? ev.payload.externalUrl
                      : null;
                  const nextLans = Array.isArray(ev.payload?.lanOrigins)
                    ? ev.payload.lanOrigins.filter(
                        (u): u is string => typeof u === 'string',
                      )
                    : undefined;
                  persistWorkingEndpoints(
                    creds.baseUrl,
                    undefined,
                    nextLans,
                    nextExt,
                  );
                  continue;
                }
                setLastSseEvent(ev);
                if (
                  ev.type === 'account.switched' ||
                  ev.type === 'account.logout' ||
                  ev.type === 'account.quota_failover' ||
                  (ev.type.startsWith('worker.') && ev.type !== 'worker.reauth_required')
                ) {
                  const outcome =
                    typeof ev.payload?.outcome === 'string'
                      ? ev.payload.outcome
                      : '';
                  showToast(
                    ev.type === 'account.quota_failover'
                      ? outcome === 'switched'
                        ? 'success'
                        : outcome === 'failed'
                          ? 'error'
                          : 'info'
                      : 'info',
                    `[실시간] ${ev.summary}`,
                  );
                }
              }
            } catch {
              // keepalive or connected frame
            }
          }
        }
      } catch {
        // Handled cleanly below
      } finally {
        window.clearTimeout(connectTimeout);
        if (mySeq === streamSeq && watchdogTimer !== null) {
          window.clearInterval(watchdogTimer);
          watchdogTimer = null;
        }
      }

      if (!disposed && mySeq === streamSeq) {
        sseConnectedRef.current = false;
        setSseConnected(false);
        attempt += 1;
        setReconnectAttempt(attempt);
        if (attempt === 2 && !failoverInFlightRef.current) {
          const alts = readSavedEndpoints()
            .map((e) => e.url)
            .filter((u) => u !== creds.baseUrl);
          if (alts.length > 0) {
            failoverInFlightRef.current = true;
            void probeGatewayEndpoints(alts, creds.token, 2_200)
              .then((probes) => {
                if (disposed || sseConnectedRef.current) return;
                const winner = probes.find((p) => p.ok);
                if (winner) {
                  persistWorkingEndpoints(
                    winner.url,
                    winner.latencyMs,
                    winner.lanOrigins,
                    winner.externalUrl,
                  );
                  if (window.localStorage.getItem(STORAGE_TOKEN_KEY)) {
                    window.localStorage.setItem(STORAGE_URL_KEY, winner.url);
                  }
                  setCreds((cur) =>
                    cur.baseUrl === winner.url ? cur : { ...cur, baseUrl: winner.url },
                  );
                  setLatencyMs(winner.latencyMs);
                  showToast(
                    'info',
                    `응답 가능한 서버 경로(${winner.latencyMs}ms)로 자동 전환했습니다.`,
                  );
                }
              })
              .finally(() => {
                failoverInFlightRef.current = false;
              });
          }
        }
        scheduleReconnect(false);
      }
    };

    const triggerWakeSync = (forceRecycle: boolean, notifyUser = false) => {
      if (disposed) return;
      window.dispatchEvent(new CustomEvent('agy:sync'));
      const staleSocket = Date.now() - lastSseActivityRef.current > 18_000;
      if (forceRecycle || !sseConnectedRef.current || staleSocket) {
        attempt = 0;
        setReconnectAttempt(0);
        streamSeq += 1;
        if (currentAc) currentAc.abort();
        scheduleReconnect(true);
        if (notifyUser) {
          showToast('info', '서버 연결과 데이터를 다시 동기화합니다.');
        }
      } else if (notifyUser) {
        showToast('success', '실시간 연결 정상 · 최신 데이터를 동기화했습니다.');
      }
    };

    const onOnline = () => {
      setNetworkState((prev) => ({
        available: true,
        transport: prev.transport === 'none' ? 'web' : prev.transport,
      }));
      triggerWakeSync(true);
    };
    const onOffline = () => {
      setNetworkState({ available: false, transport: 'none' });
      sseConnectedRef.current = false;
      setSseConnected(false);
    };
    const onNativeNetwork = (e: Event) => {
      const detail = (e as CustomEvent<{ available?: boolean; transport?: string }>).detail;
      const available = detail?.available !== false;
      const transport = detail?.transport || (available ? 'unknown' : 'none');
      setNetworkState({ available, transport });
      if (available) {
        triggerWakeSync(true);
      } else {
        sseConnectedRef.current = false;
        setSseConnected(false);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerWakeSync(false);
      }
    };
    const onAppResume = () => triggerWakeSync(false);
    const onManualReconnect = () => triggerWakeSync(true, true);

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('agy:network-change', onNativeNetwork as EventListener);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('agy:app-resume', onAppResume);
    window.addEventListener('agy:manual-reconnect', onManualReconnect);

    void connectStream();

    return () => {
      disposed = true;
      clearTimers();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('agy:network-change', onNativeNetwork as EventListener);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('agy:app-resume', onAppResume);
      window.removeEventListener('agy:manual-reconnect', onManualReconnect);
      currentAc?.abort();
      sseConnectedRef.current = false;
      setSseConnected(false);
    };
  }, [creds.baseUrl, creds.token, disconnect, persistWorkingEndpoints, showToast]);

  async function handleTestConnection() {
    const cleanUrl = inputUrl.trim().replace(/\/+$/, '');
    const cleanToken = inputToken.trim();
    if (!cleanUrl || !cleanToken) {
      setAuthError('게이트웨이 URL과 Bearer 토큰을 입력하세요.');
      triggerHaptic('error');
      return;
    }
    try {
      setTestingProbe(true);
      setAuthError(null);
      setProbeBadge(null);
      const probe = await checkGatewayAuth(cleanUrl, cleanToken, 6_000);
      if (!probe.ok) {
        setProbeBadge({ ok: false, message: probe.error || '연결 실패' });
        triggerHaptic('error');
        return;
      }
      persistWorkingEndpoints(
        cleanUrl,
        probe.latencyMs,
        probe.lanOrigins,
        probe.externalUrl,
      );
      setProbeBadge({
        ok: true,
        message: `${probe.latencyMs}ms 응답 확인${probe.lsConnected ? ' · LS 연결됨' : ''}`,
      });
      triggerHaptic('success');
    } finally {
      setTestingProbe(false);
    }
  }

  async function handlePasteSyncClipboard() {
    try {
      const text = await navigator.clipboard.readText();
      const handled = await applySyncPacket(text, true);
      if (!handled) {
        showToast('error', '클립보드에서 동기화 링크나 토큰 정보를 찾지 못했습니다.');
      }
    } catch {
      showToast(
        'info',
        '클립보드 접근이 제한된 경우 URL 또는 토큰 입력칸에 직접 붙여넣으세요.',
      );
    }
  }

  async function handleAutoPickFastest() {
    const cleanToken = inputToken.trim();
    if (!cleanToken) {
      setAuthError('자동 탐색 전에 Bearer 토큰을 먼저 입력해 주세요.');
      triggerHaptic('error');
      return;
    }
    const candidates = Array.from(
      new Set([
        inputUrl.trim().replace(/\/+$/, ''),
        ...savedEndpoints.map((e) => e.url),
        'http://127.0.0.1:3000',
      ].filter(Boolean)),
    );
    try {
      setTestingProbe(true);
      setAuthError(null);
      const results = await probeGatewayEndpoints(candidates, cleanToken, 2_800);
      const best = results.find((r) => r.ok);
      if (!best) {
        setProbeBadge({ ok: false, message: '응답하는 저장 경로가 없습니다.' });
        triggerHaptic('error');
        return;
      }
      setInputUrl(best.url);
      persistWorkingEndpoints(
        best.url,
        best.latencyMs,
        best.lanOrigins,
        best.externalUrl,
      );
      setProbeBadge({
        ok: true,
        message: `최적 경로 선택: ${best.url} (${best.latencyMs}ms)`,
      });
      triggerHaptic('success');
    } finally {
      setTestingProbe(false);
    }
  }

  async function handleConnect(e: React.FormEvent) {
    e.preventDefault();
    const cleanUrl = inputUrl.trim().replace(/\/+$/, '');
    const cleanToken = inputToken.trim();
    if (!cleanUrl || !cleanToken) {
      setAuthError('게이트웨이 URL과 Bearer 토큰을 입력하세요.');
      triggerHaptic('error');
      return;
    }

    try {
      setConnecting(true);
      setAuthError(null);
      const probe = await checkGatewayAuth(cleanUrl, cleanToken, 8_000);
      if (!probe.ok) {
        throw new Error(probe.error || '서버 연결에 실패했습니다.');
      }
      if (rememberToken) {
        window.localStorage.setItem(STORAGE_URL_KEY, cleanUrl);
        window.localStorage.setItem(STORAGE_TOKEN_KEY, cleanToken);
      } else {
        window.localStorage.removeItem(STORAGE_TOKEN_KEY);
      }
      persistWorkingEndpoints(
        cleanUrl,
        probe.latencyMs,
        probe.lanOrigins,
        probe.externalUrl,
      );
      setLatencyMs(probe.latencyMs);
      setLastSyncedAt(new Date().toISOString());
      setCreds({ baseUrl: cleanUrl, token: cleanToken });
      showToast('success', `게이트웨이 연결 완료 (${probe.latencyMs}ms)`);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
      triggerHaptic('error');
    } finally {
      setConnecting(false);
    }
  }

  if (!bridge) {
    return (
      <div className="standalone-auth-wrap">
        <form className="standalone-auth-card" onSubmit={handleConnect}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="brand-title" style={{ fontSize: 16 }}>
              <span className="brand-badge" aria-hidden="true">
                <BrandGlyph size={16} />
              </span>
              <span>AGY Control 모바일·데스크톱</span>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              title="테마 전환"
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </div>

          <p className="page-subtitle">
            Antigravity 게이트웨이에 연결하면 대화 이어쓰기, 남은 할당량, 자동화, 스킬·MCP를 어디서나 제어할 수 있습니다.
          </p>

          {authError && (
            <div className="notice danger">
              <strong>연결 실패:</strong> {authError}
            </div>
          )}

          <div>
            <label className="field-label">서버 주소 (Gateway URL)</label>
            <input
              className="input mono"
              value={inputUrl}
              onChange={(e) => setInputUrl(e.target.value)}
              onPaste={(e) => {
                const pasted = e.clipboardData?.getData('text');
                if (pasted && parseGatewaySyncInput(pasted)) {
                  e.preventDefault();
                  void applySyncPacket(pasted, true);
                }
              }}
              placeholder="http://<공인IP>:25569 또는 동기화 링크 붙여넣기"
              required
            />
            <div className="row" style={{ marginTop: 6, gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handlePasteSyncClipboard()}
              >
                <ClipboardPaste size={11} />
                동기화 링크 붙여넣기
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setInputUrl('http://192.168.45.113:3000')}
              >
                내부 Wi-Fi (:3000)
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  const host = inputUrl
                    .replace(/^https?:\/\//i, '')
                    .split(':')[0]
                    .split('/')[0];
                  setInputUrl(`http://${host || '공인IP'}:25569`);
                }}
              >
                외부 포트포워딩 (:25569)
              </button>
              {savedEndpoints.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={testingProbe || connecting}
                  onClick={() => void handleAutoPickFastest()}
                >
                  {testingProbe ? (
                    <Loader2 size={11} className="spin" />
                  ) : (
                    <Wifi size={11} />
                  )}
                  빠른 경로 찾기
                </button>
              )}
            </div>
            {savedEndpoints.length > 0 && (
              <div className="row" style={{ marginTop: 6, gap: 5, flexWrap: 'wrap' }}>
                {savedEndpoints.slice(0, 3).map((ep) => (
                  <button
                    key={ep.url}
                    type="button"
                    className={`btn btn-sm ${
                      inputUrl.trim().replace(/\/+$/, '') === ep.url ? 'btn-primary' : 'btn-ghost'
                    }`}
                    onClick={() => setInputUrl(ep.url)}
                    title={ep.label ?? ep.url}
                  >
                    <span className="mono">{ep.url.replace(/^https?:\/\//, '')}</span>
                    {ep.lastLatencyMs ? (
                      <span className="pill mono">{ep.lastLatencyMs}ms</span>
                    ) : null}
                  </button>
                ))}
              </div>
            )}
            {probeBadge && (
              <div
                className={`notice ${probeBadge.ok ? 'success' : 'danger'}`}
                style={{ marginTop: 8, padding: '7px 10px', fontSize: 12 }}
              >
                <div className="row" style={{ gap: 6 }}>
                  {probeBadge.ok ? (
                    <CheckCircle2 size={14} style={{ color: 'var(--fg-success)' }} />
                  ) : (
                    <WifiOff size={14} style={{ color: 'var(--fg-danger)' }} />
                  )}
                  <span>{probeBadge.message}</span>
                </div>
              </div>
            )}
          </div>

          <div>
            <label className="field-label">Bearer 인증 토큰</label>
            <input
              className="input mono"
              type="password"
              value={inputToken}
              onChange={(e) => setInputToken(e.target.value)}
              onPaste={(e) => {
                const pasted = e.clipboardData?.getData('text');
                if (pasted && parseGatewaySyncInput(pasted)) {
                  e.preventDefault();
                  void applySyncPacket(pasted, true);
                }
              }}
              placeholder="agy_... 또는 동기화 링크"
              required
            />
            <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
              PC의 AGY Control → <strong>연동·API → 토큰 보기</strong>에서 복사해 붙여넣으세요.
            </div>
          </div>

          <label className="row" style={{ cursor: 'pointer', fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={rememberToken}
              onChange={(e) => setRememberToken(e.target.checked)}
            />
            이 기기에 접속 정보 저장
          </label>

          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn"
              disabled={connecting || testingProbe}
              onClick={() => void handleTestConnection()}
              style={{ padding: '10px 14px' }}
            >
              {testingProbe ? (
                <Loader2 size={14} className="spin" />
              ) : (
                <Wifi size={14} />
              )}
              {testingProbe ? '측정 중...' : '연결 테스트'}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={connecting || testingProbe}
              style={{ flex: 1, justifyContent: 'center', padding: '10px 14px' }}
            >
              {connecting ? (
                <Loader2 size={15} className="spin" />
              ) : (
                <KeyRound size={15} />
              )}
              {connecting ? '연결 확인 중...' : '연결하기'}
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <>
      <DashboardWorkspace
        bridge={bridge}
        canMessage={false}
        canUpdateContext={false}
        standalone
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        sseConnected={sseConnected}
        lastSseEvent={lastSseEvent}
        gatewayUrl={creds.baseUrl}
        connectionTelemetry={{
          latencyMs,
          lastSyncedAt,
          reconnectAttempt,
          networkAvailable: networkState.available,
          networkTransport: networkState.transport,
          savedEndpoints,
          onSwitchEndpoint: async (nextUrl: string) => {
            const probe = await checkGatewayAuth(nextUrl, creds.token, 5_000);
            if (!probe.ok) {
              throw new Error(probe.error || '선택한 주소에 연결할 수 없습니다.');
            }
            persistWorkingEndpoints(
              nextUrl,
              probe.latencyMs,
              probe.lanOrigins,
              probe.externalUrl,
            );
            if (window.localStorage.getItem(STORAGE_TOKEN_KEY)) {
              window.localStorage.setItem(STORAGE_URL_KEY, nextUrl);
            }
            setLatencyMs(probe.latencyMs);
            setLastSyncedAt(new Date().toISOString());
            setCreds((c) => ({ ...c, baseUrl: nextUrl }));
            showToast('success', `${nextUrl} 연결 전환 완료 (${probe.latencyMs}ms)`);
          },
          onProbeEndpoints: () =>
            probeGatewayEndpoints(
              Array.from(
                new Set([creds.baseUrl, ...savedEndpoints.map((e) => e.url)]),
              ),
              creds.token,
              2_800,
            ),
          onBackgroundSyncHealth: async () => {
            const probe = await checkGatewayAuth(creds.baseUrl, creds.token, 5_000);
            if (probe.ok) {
              persistWorkingEndpoints(
                creds.baseUrl,
                probe.latencyMs,
                probe.lanOrigins,
                probe.externalUrl,
              );
              setLatencyMs(probe.latencyMs);
              setLastSyncedAt(new Date().toISOString());
            } else if (probe.status === 401) {
              disconnect('Bearer 토큰이 만료되었거나 변경되었습니다. 다시 입력해 주세요.');
            }
          },
        }}
        onDisconnect={() => disconnect()}
        toast={toast}
        onDismissToast={() => setToast(null)}
        showToast={showToast}
      />

      {filePreview &&
        (filePreview.kind === 'image' && filePreview.dataUrl ? (
          <ImageLightbox
            items={[
              {
                src: filePreview.dataUrl,
                alt: filePreview.fileName,
                mimeType: filePreview.mimeType,
                sizeBytes: filePreview.sizeBytes,
              },
            ]}
            app={bridge ?? undefined}
            onToast={showToast}
            onClose={() => setFilePreview(null)}
          />
        ) : (
          <Modal
            open={Boolean(filePreview)}
            title={`${filePreview.fileName} (${formatBytes(filePreview.sizeBytes)})`}
            onClose={() => setFilePreview(null)}
          >
            <div className="list-stack" style={{ gap: 8 }}>
              <div className="row-between" style={{ gap: 8 }}>
                <div className="mono muted" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>
                  {filePreview.filePath}
                </div>
                {filePreview.dataUrl && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      void saveMediaToDevice(
                        filePreview.dataUrl!,
                        filePreview.fileName,
                        filePreview.mimeType || 'application/octet-stream',
                      ).then(() => showToast('success', `저장됨: ${filePreview.fileName}`))
                    }
                  >
                    다운로드
                  </button>
                )}
              </div>
              {filePreview.kind === 'pdf' && filePreview.dataUrl ? (
                <iframe
                  title={filePreview.fileName}
                  src={filePreview.dataUrl}
                  style={{
                    width: '100%',
                    height: '64vh',
                    border: '1px solid var(--border-primary)',
                    borderRadius: 10,
                    background: '#fff',
                  }}
                />
              ) : (
                <pre className="code-block" style={{ maxHeight: '64vh' }}>
                  {filePreview.content}
                </pre>
              )}
            </div>
          </Modal>
        ))}
    </>
  );
}

function DashboardWorkspace({
  bridge,
  canMessage,
  canUpdateContext,
  standalone,
  requestedTab,
  initialOverview,
  theme,
  onToggleTheme,
  sseConnected,
  lastSseEvent,
  gatewayUrl,
  connectionTelemetry,
  onDisconnect,
  toast,
  onDismissToast,
  showToast,
}: {
  bridge: AppOrBridge;
  canMessage: boolean;
  canUpdateContext: boolean;
  standalone: boolean;
  requestedTab?: TabId;
  initialOverview?: SystemOverview | null;
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
  sseConnected?: boolean;
  lastSseEvent?: AgyEvent | null;
  gatewayUrl?: string;
  connectionTelemetry?: {
    latencyMs: number | null;
    lastSyncedAt: string | null;
    reconnectAttempt: number;
    networkAvailable: boolean;
    networkTransport: string;
    savedEndpoints: SavedEndpointRecord[];
    onSwitchEndpoint: (nextUrl: string) => Promise<void>;
    onProbeEndpoints: () => Promise<EndpointProbeResult[]>;
    onBackgroundSyncHealth?: () => Promise<void>;
  };
  onDisconnect?: () => void;
  toast: ToastState | null;
  onDismissToast: () => void;
  showToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const initialCachedBoot = useMemo(() => {
    if (!standalone || !gatewayUrl) return null;
    return readCachedBootstrap<{
      overview?: SystemOverview;
      projects?: ProjectsAndSettingsData;
      quota?: AccountQuotaData;
      allAccountsQuota?: AllAccountsQuotaSummary;
      accounts?: AccountsSystemSnapshot;
    }>(gatewayUrl);
  }, [standalone, gatewayUrl]);

  const [activeTab, setActiveTab] = useState<TabId>(requestedTab ?? 'overview');
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [desktopCollapsed, setDesktopCollapsed] = useState(false);
  const [drawerSearch, setDrawerSearch] = useState('');
  const [drawerDragRatio, setDrawerDragRatio] = useState<number | null>(null);
  const drawerSwipeRef = useRef<{
    x: number;
    y: number;
    lastDx: number;
    mode: 'open' | 'close';
    active: boolean;
  } | null>(null);
  const [connModalOpen, setConnModalOpen] = useState(false);
  const [endpointProbes, setEndpointProbes] = useState<EndpointProbeResult[] | null>(
    null,
  );
  const [probingEndpoints, setProbingEndpoints] = useState(false);
  const [switchingUrl, setSwitchingUrl] = useState<string | null>(null);

  const [overview, setOverview] = useState<SystemOverview | null>(
    initialOverview ?? initialCachedBoot?.data.overview ?? null,
  );
  const [conversationsData, setConversationsData] =
    useState<ConversationListResult | null>(null);
  const [selectedChat, setSelectedChat] = useState<{
    id: string;
    title?: string;
  } | null>(null);
  const [customizationsData, setCustomizationsData] =
    useState<CustomizationsInventory | null>(null);
  const [orchestrationData, setOrchestrationData] =
    useState<OrchestrationData | null>(null);
  const [projectsData, setProjectsData] =
    useState<ProjectsAndSettingsData | null>(
      initialCachedBoot?.data.projects ?? null,
    );
  const [integrationsData, setIntegrationsData] =
    useState<IntegrationsData | null>(null);
  const [accountsData, setAccountsData] =
    useState<AccountsSystemSnapshot | null>(
      initialCachedBoot?.data.accounts ?? null,
    );
  const [usageData, setUsageData] = useState<UsageMetricsData | null>(null);
  const [allAccountsQuota, setAllAccountsQuota] =
    useState<AllAccountsQuotaSummary | null>(
      initialCachedBoot?.data.allAccountsQuota ?? null,
    );
  const [quotaFailover, setQuotaFailover] =
    useState<QuotaFailoverSnapshot | null>(
      (initialCachedBoot?.data as { quotaFailover?: QuotaFailoverSnapshot } | undefined)
        ?.quotaFailover ?? null,
    );
  const [failoverBusy, setFailoverBusy] = useState(false);
  const [quotaBadge, setQuotaBadge] = useState<AccountQuotaData | null>(
    initialCachedBoot?.data.quota ?? null,
  );
  const [usageRange, setUsageRange] = useState<UsageRange>('all');
  const [loadingTab, setLoadingTab] = useState<Record<string, boolean>>({});
  const bootstrappedRef = useRef(false);
  const accountsSyncedAtRef = useRef(0);
  const tabSyncedAtRef = useRef<Record<string, number>>({});
  const lastUpdateCheckAtRef = useRef(0);

  // GitHub Auto-Update State
  const appMeta = useMemo(() => getInstalledAppVersion(), []);
  const [updateResult, setUpdateResult] =
    useState<AppUpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateProgress, setUpdateProgress] =
    useState<UpdaterProgressEvent | null>(null);

  // App Notifications & Alert Feed State
  const [notifPrefs, setNotifPrefs] = useState<AppNotificationPrefs>(() =>
    loadNotificationPrefs(),
  );
  const [notifPerm, setNotifPerm] = useState<AppNotificationPermission>(() =>
    getNotificationPermissionState(),
  );
  const [notifPromptDismissed, setNotifPromptDismissedState] = useState(() =>
    getNotifPromptDismissed(),
  );
  const [notifFeed, setNotifFeed] = useState<AppNotificationEntry[]>(() =>
    loadNotificationFeed(),
  );
  const [notifModalOpen, setNotifModalOpen] = useState(false);
  const [inAppBanners, setInAppBanners] = useState<InAppBannerItem[]>([]);
  const [pinnedProgressIds, setPinnedProgressIds] = useState<string[]>(() =>
    loadPinnedProgressIds(),
  );
  const [activeChatLiveTask, setActiveChatLiveTask] = useState<{
    conversationId: string;
    title?: string;
    liveTask: ConversationLiveTask | null;
    isRunning?: boolean;
  } | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const [bootSplash, setBootSplash] = useState<'show' | 'leaving' | 'gone'>(() =>
    standalone ? 'show' : 'gone',
  );

  useEffect(() => {
    if (!standalone) return;
    const t1 = window.setTimeout(() => setBootSplash('leaving'), 260);
    const t2 = window.setTimeout(() => setBootSplash('gone'), 540);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [standalone]);
  const lastProgressSigRef = useRef<Map<string, string>>(new Map());
  const seenNotifIdsRef = useRef<Set<string>>(
    new Set(notifFeed.map((it) => it.id)),
  );
  const lastNotifiedSseIdRef = useRef<string | null>(null);
  const lastLowQuotaKeyRef = useRef<string | null>(null);
  const notifiedUpdateVerRef = useRef<string | null>(null);

  const dismissInAppBanner = useCallback((id: string) => {
    setInAppBanners((prev) => prev.filter((b) => b.id !== id));
  }, []);

  const markNotifReadAndNavigate = useCallback(
    (item: AppNotificationEntry) => {
      setNotifFeed((prev) => {
        const next = prev.map((x) =>
          x.id === item.id ? { ...x, read: true } : x,
        );
        saveNotificationFeed(next);
        return next;
      });
      dismissInAppBanner(item.id);
      setNotifModalOpen(false);
      if (item.conversationId) {
        const matched = conversationsData?.conversations?.find(
          (c) => c.id === item.conversationId,
        );
        setSelectedChat({
          id: item.conversationId,
          title:
            matched?.title ||
            matched?.summary ||
            item.conversationId.slice(0, 10),
        });
        setActiveTab('conversations');
        return;
      }
      if (item.tab) {
        setActiveTab(item.tab);
      }
    },
    [conversationsData, dismissInAppBanner],
  );

  const pushNotifEntry = useCallback(
    (
      entry: Omit<AppNotificationEntry, 'read'>,
      options?: { forceOs?: boolean; forceBanner?: boolean },
    ) => {
      if (seenNotifIdsRef.current.has(entry.id)) return;
      seenNotifIdsRef.current.add(entry.id);
      if (seenNotifIdsRef.current.size > 120) {
        const recent = Array.from(seenNotifIdsRef.current).slice(-60);
        seenNotifIdsRef.current = new Set(recent);
      }

      const fullEntry: AppNotificationEntry = { ...entry, read: false };
      setNotifFeed((prev) => {
        if (prev.some((it) => it.id === entry.id)) return prev;
        const next = [fullEntry, ...prev].slice(0, 30);
        saveNotificationFeed(next);
        return next;
      });

      const isVisible =
        typeof document === 'undefined' ||
        document.visibilityState === 'visible';
      const ctx = {
        activeTab,
        selectedChatId: selectedChat?.id ?? null,
        isVisible,
      };

      triggerNotificationFeedback(entry.kind, {
        vibrate: notifPrefs.vibrate,
        sound: notifPrefs.sound && isVisible,
      });

      if (
        options?.forceBanner ||
        shouldShowInAppBannerForEntry(entry, ctx, notifPrefs)
      ) {
        const durationMs = entry.kind === 'alert' ? 7600 : 5200;
        setInAppBanners((prev) =>
          [{ ...fullEntry, durationMs }, ...prev.filter((b) => b.id !== entry.id)].slice(
            0,
            3,
          ),
        );
      }

      const shouldOs =
        options?.forceOs ||
        shouldSendOsPopupForEntry(entry, ctx, notifPrefs);
      if (shouldOs) {
        fireOsNotification({
          kind: entry.kind,
          title: entry.title,
          body: entry.body,
          conversationId: entry.conversationId,
          tab: entry.tab,
          dedupeKey: entry.id,
          prefs: notifPrefs,
        });
      }
    },
    [activeTab, selectedChat?.id, notifPrefs],
  );

  const handleTogglePinProgress = useCallback(
    async (opts: {
      conversationId: string;
      title?: string;
      liveTask: ConversationLiveTask;
      isRunning?: boolean;
    }) => {
      const cid = opts.conversationId;
      if (!cid) return;
      if (pinnedProgressIds.includes(cid)) {
        const next = pinnedProgressIds.filter((id) => id !== cid);
        setPinnedProgressIds(next);
        savePinnedProgressIds(next);
        lastProgressSigRef.current.delete(cid);
        unpinOsLiveProgress(cid);
        triggerHaptic('light');
        showToast('info', '알림에서 진행상황 표시를 해제했습니다.');
        return;
      }

      let perm = getNotificationPermissionState();
      if (perm === 'default') {
        perm = await requestAppNotificationPermission();
        setNotifPerm(perm);
      }
      if (perm === 'denied') {
        showToast(
          'error',
          '알림 권한이 거부되어 있습니다. 기기 설정에서 알림을 허용해 주세요.',
        );
        return;
      }

      const payload = buildLiveProgressPayload(opts);
      const posted = pinOsLiveProgress(payload);
      if (!posted && perm !== 'granted') {
        showToast('info', '현재 브라우저 환경에서는 OS 알림 고정을 지원하지 않습니다.');
        return;
      }
      const next = Array.from(new Set([...pinnedProgressIds, cid]));
      setPinnedProgressIds(next);
      savePinnedProgressIds(next);
      lastProgressSigRef.current.set(cid, payload.signature);
      triggerHaptic('medium');
      showToast('success', '진행상황을 상단 알림에 표시합니다.');
    },
    [pinnedProgressIds, showToast],
  );

  const handleRequestNotifPermission = useCallback(async () => {
    const res = await requestAppNotificationPermission();
    setNotifPerm(res);
    setNotifPromptDismissed(true);
    setNotifPromptDismissedState(true);
    if (res === 'granted') {
      const next = saveNotificationPrefs({ ...notifPrefs, enabled: true });
      setNotifPrefs(next);
      showToast('success', '작업 완료·시스템 알림이 활성화되었습니다.');
    } else if (res === 'denied') {
      showToast(
        'error',
        'OS 알림 권한이 거부되었습니다. 기기 설정에서 허용할 수 있습니다.',
      );
    } else {
      showToast('info', '현재 환경은 OS 푸시 알림을 지원하지 않습니다.');
    }
  }, [notifPrefs, showToast]);

  const handleUpdateNotifPrefs = useCallback(
    (patch: Partial<AppNotificationPrefs>) => {
      setNotifPrefs((prev) => {
        const next = saveNotificationPrefs({ ...prev, ...patch });
        return next;
      });
    },
    [],
  );

  const handleSendTestNotification = useCallback(async () => {
    let perm = getNotificationPermissionState();
    if (perm === 'default') {
      perm = await requestAppNotificationPermission();
      setNotifPerm(perm);
    }
    const testEntry: Omit<AppNotificationEntry, 'read'> = {
      id: `test-${Date.now()}`,
      kind: 'task',
      title: 'AGY Control 테스트 알림',
      body: '작업 완료·대기열·계정 알림이 정상 작동 중입니다.',
      timestamp: new Date().toISOString(),
      tab: 'integrations',
    };
    pushNotifEntry(testEntry, { forceOs: true, forceBanner: true });
    if (!notifPrefs.enabled || !notifPrefs.inAppBanners) {
      showToast('info', '인앱 알림 내역에 테스트 알림을 추가했습니다.');
    }
  }, [pushNotifEntry, showToast, notifPrefs.enabled, notifPrefs.inAppBanners]);

  useEffect(() => {
    if (requestedTab) setActiveTab(requestedTab);
  }, [requestedTab]);

  useEffect(() => {
    if (initialOverview) setOverview(initialOverview);
  }, [initialOverview]);

  // Listen for native Android APK download/install events
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.__agyUpdaterEvent = (rawJson: string) => {
      try {
        const ev = JSON.parse(rawJson) as UpdaterProgressEvent;
        setUpdateProgress(ev);
        if (ev.phase === 'error' && ev.message) {
          showToast('error', ev.message);
        } else if (ev.phase === 'permission_required') {
          showToast(
            'info',
            '업데이트 설치를 위해 "출처를 알 수 없는 앱 설치" 권한을 허용해 주세요.',
          );
        } else if (ev.phase === 'installing') {
          showToast('success', '업데이트 APK 다운로드 완료! 설치 화면을 엽니다.');
        }
      } catch {
        // ignore malformed bridge event
      }
    };
    return () => {
      delete window.__agyUpdaterEvent;
    };
  }, [showToast]);

  // Android Hardware Back Button integration
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.__agyHandleBack = () => {
      const closeOverlay = (
        window as unknown as { __agyCloseActiveOverlay?: (() => boolean) | null }
      ).__agyCloseActiveOverlay;
      if (closeOverlay && closeOverlay()) {
        return 'handled';
      }
      if (connModalOpen) {
        setConnModalOpen(false);
        return 'handled';
      }
      if (mobileDrawerOpen) {
        setMobileDrawerOpen(false);
        return 'handled';
      }
      if (notifModalOpen) {
        setNotifModalOpen(false);
        return 'handled';
      }
      if (updateModalOpen) {
        setUpdateModalOpen(false);
        return 'handled';
      }
      if (activeTab === 'conversations' && selectedChat) {
        setSelectedChat(null);
        return 'handled';
      }
      if (activeTab !== 'overview') {
        setActiveTab('overview');
        return 'handled';
      }
      return 'exit';
    };
    return () => {
      delete window.__agyHandleBack;
    };
  }, [connModalOpen, mobileDrawerOpen, notifModalOpen, updateModalOpen, activeTab, selectedChat]);

  // Listen to native notification taps / web notification clicks & permission updates
  useEffect(() => {
    const applyNavTarget = (target: {
      conversationId?: string;
      tab?: TabId;
    } | null) => {
      if (!target) return;
      if (target.conversationId) {
        const matched = conversationsData?.conversations?.find(
          (c) => c.id === target.conversationId,
        );
        setSelectedChat({
          id: target.conversationId,
          title:
            matched?.title ||
            matched?.summary ||
            target.conversationId.slice(0, 10),
        });
        setActiveTab('conversations');
        setNotifModalOpen(false);
        setMobileDrawerOpen(false);
        return;
      }
      if (target.tab) {
        setActiveTab(target.tab);
        setNotifModalOpen(false);
        setMobileDrawerOpen(false);
      }
    };

    applyNavTarget(consumePendingAndroidNavTarget());

    const onNavigateEv = (e: Event) => {
      const detail = (
        e as CustomEvent<{ conversationId?: string; tab?: TabId }>
      ).detail;
      applyNavTarget(detail ?? null);
    };
    const onPermRefresh = () => {
      setNotifPerm(getNotificationPermissionState());
      setPinnedProgressIds(loadPinnedProgressIds());
      const pending = consumePendingAndroidNavTarget();
      if (pending) applyNavTarget(pending);
    };
    const onProgressUnpinned = (e: Event) => {
      const detail = (e as CustomEvent<{ conversationId?: string }>).detail;
      const cid = detail?.conversationId?.trim();
      if (!cid) return;
      lastProgressSigRef.current.delete(cid);
      setPinnedProgressIds((prev) => {
        const next = prev.filter((id) => id !== cid);
        savePinnedProgressIds(next);
        return next;
      });
    };

    window.addEventListener('agy:navigate', onNavigateEv as EventListener);
    window.addEventListener(
      'agy:android-notif-permission',
      onPermRefresh as EventListener,
    );
    window.addEventListener('agy:app-resume', onPermRefresh);
    window.addEventListener(
      'agy:progress-unpinned',
      onProgressUnpinned as EventListener,
    );
    return () => {
      window.removeEventListener('agy:navigate', onNavigateEv as EventListener);
      window.removeEventListener(
        'agy:android-notif-permission',
        onPermRefresh as EventListener,
      );
      window.removeEventListener('agy:app-resume', onPermRefresh);
      window.removeEventListener(
        'agy:progress-unpinned',
        onProgressUnpinned as EventListener,
      );
    };
  }, [conversationsData]);

  const pinnedProgressPayloads = useMemo(() => {
    if (pinnedProgressIds.length === 0) return [];
    const list: LiveProgressNotificationPayload[] = [];
    for (const cid of pinnedProgressIds) {
      let title: string | undefined;
      let liveTask: ConversationLiveTask | null | undefined;
      let isRunning = false;

      if (activeChatLiveTask?.conversationId === cid && activeChatLiveTask.liveTask) {
        title = activeChatLiveTask.title;
        liveTask = activeChatLiveTask.liveTask;
        isRunning = Boolean(activeChatLiveTask.isRunning);
      } else {
        const conv = conversationsData?.conversations?.find((c) => c.id === cid);
        if (conv?.liveTask) {
          title = conv.title || conv.summary;
          liveTask = conv.liveTask;
          isRunning = conv.runState === 'RUN_STATE_RUNNING';
        } else {
          const local = conversationsData?.localSessions?.find((s) => s.id === cid);
          if (local?.liveTask) {
            title = local.liveTask.focus || `로컬 세션 ${cid.slice(0, 8)}`;
            liveTask = local.liveTask;
            isRunning = local.liveTask.steps.some((st) => st.status === 'in_progress');
          }
        }
      }

      if (!liveTask) continue;
      list.push(
        buildLiveProgressPayload({
          conversationId: cid,
          title,
          liveTask,
          isRunning,
        }),
      );
    }
    return list;
  }, [pinnedProgressIds, conversationsData, activeChatLiveTask]);

  // Keep all pinned progress notifications synced in real time while foregrounded
  useEffect(() => {
    for (const payload of pinnedProgressPayloads) {
      const cid = payload.conversationId;
      if (lastProgressSigRef.current.get(cid) !== payload.signature) {
        lastProgressSigRef.current.set(cid, payload.signature);
        updateOsLiveProgress(payload);
      }
    }
  }, [pinnedProgressPayloads]);

  // Dispatch contextual notifications for incoming SSE events
  useEffect(() => {
    if (!lastSseEvent || lastSseEvent.id === lastNotifiedSseIdRef.current) {
      return;
    }
    lastNotifiedSseIdRef.current = lastSseEvent.id;
    const entry = mapSseEventToNotification(lastSseEvent, notifPrefs);
    if (entry) {
      pushNotifEntry(entry);
    }
  }, [lastSseEvent, notifPrefs, pushNotifEntry]);

  // Warn once per threshold when active account quota drops <= 20%
  useEffect(() => {
    if (!notifPrefs.enabled || !notifPrefs.accountAlerts) return;
    const low = checkLowQuotaNotification(
      quotaBadge,
      lastLowQuotaKeyRef.current,
      accountsData?.activeSession.email,
    );
    if (!low) return;
    lastLowQuotaKeyRef.current = low.key;
    pushNotifEntry({
      id: `low-quota-${low.key}`,
      kind: 'alert',
      title: low.title,
      body: low.body,
      timestamp: new Date().toISOString(),
      tab: 'usage',
    });
  }, [
    quotaBadge,
    accountsData?.activeSession.email,
    notifPrefs.enabled,
    notifPrefs.accountAlerts,
    pushNotifEntry,
  ]);

  const handleCheckUpdate = useCallback(
    async (customRepo?: string, silent = false) => {
      setCheckingUpdate(true);
      try {
        const res = await checkGitHubAppUpdate(customRepo);
        setUpdateResult(res);
        if (res.updateAvailable) {
          if (!silent) setUpdateModalOpen(true);
          showToast('info', `새 버전 출시: v${res.latestVersion}`);
          if (
            notifPrefs.enabled &&
            notifPrefs.systemAlerts &&
            notifiedUpdateVerRef.current !== res.latestVersion
          ) {
            notifiedUpdateVerRef.current = res.latestVersion;
            pushNotifEntry({
              id: `update-${res.latestVersion}`,
              kind: 'system',
              title: `새 버전 출시 · v${res.latestVersion}`,
              body: `AGY Control v${res.latestVersion} 업데이트를 설치할 수 있습니다.`,
              timestamp: new Date().toISOString(),
              tab: 'integrations',
            });
          }
        } else if (!silent) {
          if (res.error) showToast('error', res.error);
          else showToast('success', `최신 버전입니다 (v${res.currentVersion})`);
        }
      } finally {
        setCheckingUpdate(false);
      }
    },
    [showToast],
  );

  const handleInstallUpdate = useCallback(() => {
    if (!updateResult?.apkAsset) {
      if (updateResult?.htmlUrl) {
        openExternalReleasePage(updateResult.htmlUrl);
      }
      return;
    }
    const triggeredNative = startNativeApkUpdate(
      updateResult.apkAsset.downloadUrl,
      updateResult.latestVersion,
    );
    if (!triggeredNative) {
      openExternalReleasePage(updateResult.apkAsset.downloadUrl);
    }
  }, [updateResult]);

  // Auto-check GitHub Releases silently on launch
  useEffect(() => {
    if (!standalone || !getAutoUpdateEnabled()) return;
    lastUpdateCheckAtRef.current = Date.now();
    void handleCheckUpdate(getConfiguredGithubRepo(), true);
  }, [standalone, handleCheckUpdate]);

  const loadOverview = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) {
      setLoadingTab((p) => ({ ...p, overview: true }));
    }
    try {
      const res = await callTool<SystemOverview>(bridge, 'get_system_overview');
      setOverview(res);
      tabSyncedAtRef.current.overview = Date.now();
    } catch (err) {
      if (!opts?.silent) {
        showToast('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!opts?.silent) {
        setLoadingTab((p) => ({ ...p, overview: false }));
      }
    }
  }, [bridge, showToast]);

  const loadQuotaHeader = useCallback(
    async (forceRefresh = false) => {
      try {
        const q = await callTool<AccountQuotaData>(bridge, 'get_account_quota', {
          forceRefresh,
        });
        setQuotaBadge(q);
        setUsageData((prev) => (prev ? { ...prev, quota: q } : prev));
      } catch {
        // Fallback rendered cleanly
      }
    },
    [bridge],
  );

  const loadAllAccountsQuota = useCallback(
    async (refresh = false) => {
      setLoadingTab((p) => ({
        ...p,
        allQuota: true,
        ...(refresh ? { refreshingAllQuota: true } : {}),
      }));
      try {
        const summary = await getAllAccountsQuota(bridge, refresh);
        setAllAccountsQuota(summary);
        if (refresh) {
          showToast(
            'success',
            `전체 계정 잔여량 갱신: ${summary.fetchedAccountsCount}/${summary.totalAccounts}개 확인됨`,
          );
        }
      } catch (err) {
        if (refresh) {
          showToast('error', err instanceof Error ? err.message : String(err));
        }
      } finally {
        setLoadingTab((p) => ({
          ...p,
          allQuota: false,
          refreshingAllQuota: false,
        }));
      }
    },
    [bridge, showToast],
  );

  const loadAccounts = useCallback(
    async (verifyLive = true) => {
      setLoadingTab((p) => ({ ...p, accounts: true }));
      try {
        const snap = await callTool<AccountsSystemSnapshot>(
          bridge,
          'get_accounts_status',
          { verifyLive },
        );
        setAccountsData(snap);
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingTab((p) => ({ ...p, accounts: false }));
      }
    },
    [bridge, showToast],
  );

  const loadQuotaFailover = useCallback(
    async (refresh = false) => {
      try {
        const snap = await getQuotaFailover(bridge, refresh);
        setQuotaFailover(snap);
      } catch {
        // Fallback rendered cleanly
      }
    },
    [bridge],
  );

  const loadConversations = useCallback(
    async (includeArchived = false, opts?: { silent?: boolean }) => {
      if (!opts?.silent) {
        setLoadingTab((p) => ({ ...p, conversations: true }));
      }
      try {
        const res = await callTool<ConversationListResult>(
          bridge,
          'list_conversations',
          { pageSize: 100, includeArchived },
        );
        setConversationsData(res);
        tabSyncedAtRef.current.conversations = Date.now();
      } catch (err) {
        if (!opts?.silent) {
          showToast('error', err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!opts?.silent) {
          setLoadingTab((p) => ({ ...p, conversations: false }));
        }
      }
    },
    [bridge, showToast],
  );

  const handleExecuteQuickFailover = useCallback(
    async (targetKey?: string) => {
      if (failoverBusy) return;
      setFailoverBusy(true);
      try {
        const res = await executeQuotaFailover(bridge, {
          trigger: 'manual_failover',
          targetKey,
          force: true,
          reason: '홈 대시보드에서 여유 계정 전환 요청',
        });
        setQuotaFailover(res.snapshot);
        showToast(
          res.switched ? 'success' : res.ok ? 'info' : 'error',
          res.message,
        );
        await Promise.allSettled([
          loadAccounts(true),
          loadAllAccountsQuota(false),
          loadOverview({ silent: true }),
          loadQuotaHeader(false),
          loadConversations(false, { silent: true }),
        ]);
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : String(err));
      } finally {
        setFailoverBusy(false);
      }
    },
    [
      bridge,
      failoverBusy,
      loadAccounts,
      loadAllAccountsQuota,
      loadConversations,
      loadOverview,
      loadQuotaHeader,
      showToast,
    ],
  );

  const loadCustomizations = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) {
      setLoadingTab((p) => ({ ...p, customizations: true }));
    }
    try {
      const res = await callTool<CustomizationsInventory>(
        bridge,
        'list_customizations',
      );
      setCustomizationsData(res);
      tabSyncedAtRef.current.customizations = Date.now();
    } catch (err) {
      if (!opts?.silent) {
        showToast('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!opts?.silent) {
        setLoadingTab((p) => ({ ...p, customizations: false }));
      }
    }
  }, [bridge, showToast]);

  const loadOrchestration = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) {
      setLoadingTab((p) => ({ ...p, orchestration: true }));
    }
    try {
      const res = await callTool<OrchestrationData>(
        bridge,
        'get_orchestration_data',
      );
      setOrchestrationData(res);
      tabSyncedAtRef.current.orchestration = Date.now();
    } catch (err) {
      if (!opts?.silent) {
        showToast('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!opts?.silent) {
        setLoadingTab((p) => ({ ...p, orchestration: false }));
      }
    }
  }, [bridge, showToast]);

  const loadProjects = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) {
      setLoadingTab((p) => ({ ...p, projects: true }));
    }
    try {
      const res = await callTool<ProjectsAndSettingsData>(
        bridge,
        'get_projects_and_settings',
      );
      setProjectsData(res);
      tabSyncedAtRef.current.projects = Date.now();
    } catch (err) {
      if (!opts?.silent) {
        showToast('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!opts?.silent) {
        setLoadingTab((p) => ({ ...p, projects: false }));
      }
    }
  }, [bridge, showToast]);

  const loadIntegrations = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) {
      setLoadingTab((p) => ({ ...p, integrations: true }));
    }
    try {
      const res = await callTool<IntegrationsData>(
        bridge,
        'app_get_integrations',
      );
      setIntegrationsData(res);
      tabSyncedAtRef.current.integrations = Date.now();
    } catch (err) {
      if (!opts?.silent) {
        showToast('error', err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!opts?.silent) {
        setLoadingTab((p) => ({ ...p, integrations: false }));
      }
    }
  }, [bridge, showToast]);

  const loadUsage = useCallback(
    async (range: UsageRange, refreshQuota = false) => {
      setLoadingTab((p) => ({ ...p, usage: true }));
      try {
        const res = await callTool<UsageMetricsData>(
          bridge,
          'get_usage_metrics',
          { range, refreshQuota },
        );
        setUsageData(res);
        if (res.quota) setQuotaBadge(res.quota);
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingTab((p) => ({ ...p, usage: false }));
      }
    },
    [bridge, showToast],
  );

  const refreshQuotaOnly = useCallback(async () => {
    setLoadingTab((p) => ({ ...p, quota: true }));
    try {
      const q = await callTool<AccountQuotaData>(bridge, 'get_account_quota', {
        forceRefresh: true,
      });
      setQuotaBadge(q);
      setUsageData((prev) => (prev ? { ...prev, quota: q } : prev));
      if (q.available) {
        showToast('success', '실시간 남은 할당량을 갱신했습니다.');
      } else {
        showToast('error', q.error || '할당량 조회에 실패했습니다.');
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingTab((p) => ({ ...p, quota: false }));
    }
  }, [bridge, showToast]);

  // Fast batched initial load on standalone (1 round-trip), staged load on MCP App
  useEffect(() => {
    if (bootstrappedRef.current) return;
    bootstrappedRef.current = true;
    let cancelled = false;

    let conversationsStarted = false;
    const fallbackStagedLoad = () => {
      conversationsStarted = true;
      void loadOverview();
      void loadQuotaHeader(false);
      void loadConversations(false);
      void loadAccounts(false);
      window.setTimeout(() => {
        if (cancelled) return;
        void loadProjects();
        void loadAllAccountsQuota(false);
        void loadQuotaFailover(false);
      }, 120);
    };

    if (!standalone) {
      fallbackStagedLoad();
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      let hydrated = false;
      setLoadingTab((p) => ({
        ...p,
        overview: true,
        accounts: true,
        allQuota: true,
        conversations: true,
      }));
      try {
        const boot = await callTool<{
          overview: SystemOverview;
          projects: ProjectsAndSettingsData;
          quota: AccountQuotaData;
          allAccountsQuota: AllAccountsQuotaSummary;
          conversations: ConversationListResult;
          accounts: AccountsSystemSnapshot;
          quotaFailover?: QuotaFailoverSnapshot;
        } | null>(bridge, '__gateway_bootstrap', { fast: true });
        if (cancelled) return;
        if (!boot || !boot.overview) {
          hydrated = true;
          fallbackStagedLoad();
          return;
        }
        hydrated = true;
        setOverview(boot.overview);
        setProjectsData(boot.projects);
        setQuotaBadge(boot.quota);
        setAllAccountsQuota(boot.allAccountsQuota);
        setAccountsData(boot.accounts);
        if (boot.quotaFailover) {
          setQuotaFailover(boot.quotaFailover);
        }
        if (
          boot.conversations &&
          (boot.conversations.conversations.length > 0 ||
            (boot.conversations.localSessions?.length ?? 0) > 0)
        ) {
          setConversationsData(boot.conversations);
        }
        accountsSyncedAtRef.current = Date.now();
        if (gatewayUrl) {
          writeCachedBootstrap(gatewayUrl, {
            overview: boot.overview,
            projects: boot.projects,
            quota: boot.quota,
            allAccountsQuota: boot.allAccountsQuota,
            accounts: boot.accounts,
            quotaFailover: boot.quotaFailover,
          });
        }
        // Hydrate full live LS overview + conversations quietly without blocking initial render
        conversationsStarted = true;
        void loadOverview({ silent: true });
        void loadConversations(false);
        if (!boot.quota?.available || boot.quota?.stale) {
          void loadQuotaHeader(false);
          void loadAllAccountsQuota(false);
          void loadQuotaFailover(false);
        }
      } catch {
        if (!cancelled) {
          hydrated = true;
          fallbackStagedLoad();
        }
      } finally {
        if (cancelled && !hydrated) {
          bootstrappedRef.current = false;
        }
        if (!cancelled) {
          setLoadingTab((p) => ({
            ...p,
            overview: false,
            accounts: false,
            allQuota: false,
            ...(!conversationsStarted ? { conversations: false } : {}),
          }));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    standalone,
    bridge,
    loadOverview,
    loadProjects,
    loadQuotaHeader,
    loadAllAccountsQuota,
    loadConversations,
    loadAccounts,
  ]);

  // Silent foreground / SSE reconnect sync
  useEffect(() => {
    const syncActiveTab = (silent = true) => {
      void loadOverview({ silent });
      void loadQuotaHeader(false);
      void loadConversations(false, { silent });
      if (activeTab === 'accounts') {
        void loadAccounts(false);
      } else if (activeTab === 'usage') {
        void loadUsage(usageRange, false);
        void loadAllAccountsQuota(false);
      } else if (activeTab === 'customizations') {
        void loadCustomizations({ silent });
      } else if (activeTab === 'orchestration') {
        void loadOrchestration({ silent });
      } else if (activeTab === 'projects') {
        void loadProjects({ silent });
      } else if (activeTab === 'integrations') {
        void loadIntegrations({ silent });
      }
      if (
        standalone &&
        getAutoUpdateEnabled() &&
        Date.now() - lastUpdateCheckAtRef.current > 10 * 60_000
      ) {
        lastUpdateCheckAtRef.current = Date.now();
        void handleCheckUpdate(getConfiguredGithubRepo(), true);
      }
    };
    const onSync = () => syncActiveTab(true);
    window.addEventListener('agy:sync', onSync);
    return () => window.removeEventListener('agy:sync', onSync);
  }, [
    standalone,
    activeTab,
    usageRange,
    loadOverview,
    loadQuotaHeader,
    loadConversations,
    loadAccounts,
    loadUsage,
    loadAllAccountsQuota,
    loadCustomizations,
    loadOrchestration,
    loadProjects,
    loadIntegrations,
    handleCheckUpdate,
  ]);

  // Proactive periodic foreground sync for endpoints, conversations, overview & active tab
  const onBackgroundSyncHealth = connectionTelemetry?.onBackgroundSyncHealth;
  useEffect(() => {
    if (!standalone) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void onBackgroundSyncHealth?.();
      void loadOverview({ silent: true });
      void loadConversations(false, { silent: true });
      void loadQuotaHeader(false);
      if (activeTab === 'accounts') {
        void loadAccounts(false);
      } else if (activeTab === 'usage') {
        void loadAllAccountsQuota(false);
      } else if (activeTab === 'customizations') {
        void loadCustomizations({ silent: true });
      } else if (activeTab === 'orchestration') {
        void loadOrchestration({ silent: true });
      } else if (activeTab === 'projects') {
        void loadProjects({ silent: true });
      } else if (activeTab === 'integrations') {
        void loadIntegrations({ silent: true });
      }
    }, 20_000);
    return () => window.clearInterval(timer);
  }, [
    standalone,
    activeTab,
    onBackgroundSyncHealth,
    loadOverview,
    loadConversations,
    loadQuotaHeader,
    loadAccounts,
    loadAllAccountsQuota,
    loadCustomizations,
    loadOrchestration,
    loadProjects,
    loadIntegrations,
  ]);

  // Debounced SSE event reaction across all entity domains
  useEffect(() => {
    if (!lastSseEvent) return;
    const timer = window.setTimeout(() => {
      const t = lastSseEvent.type;
      if (t.startsWith('conversation.') || t === 'batch.dispatched') {
        void loadOverview({ silent: true });
        void loadConversations(false, { silent: true });
      } else if (
        t.startsWith('skill.') ||
        t.startsWith('rule.') ||
        t.startsWith('hook.') ||
        t.startsWith('mcp.') ||
        t.startsWith('plugin.')
      ) {
        void loadOverview({ silent: true });
        if (customizationsData || activeTab === 'customizations') {
          void loadCustomizations({ silent: true });
        }
      } else if (t.startsWith('automation.') || t.startsWith('template.')) {
        void loadOverview({ silent: true });
        if (orchestrationData || activeTab === 'orchestration') {
          void loadOrchestration({ silent: true });
        }
      } else if (t === 'usage.snapshot' && (usageData || activeTab === 'usage')) {
        void loadUsage(usageRange, false);
        void loadAllAccountsQuota(false);
      } else if (
        t.startsWith('account.') ||
        t.startsWith('runtime.') ||
        t.startsWith('worker.')
      ) {
        void loadAccounts(false);
        void loadAllAccountsQuota(false);
        void loadQuotaFailover(false);
        if (
          t === 'account.switched' ||
          t === 'account.logout' ||
          t === 'account.quota_updated' ||
          t === 'account.quota_failover' ||
          t.startsWith('worker.') ||
          t.startsWith('runtime.')
        ) {
          void loadOverview({ silent: true });
          void loadConversations(false, { silent: true });
          void loadQuotaHeader(false);
          if (usageData) void loadUsage(usageRange, false);
        }
      }
    }, 120);
    return () => window.clearTimeout(timer);
  }, [
    lastSseEvent,
    activeTab,
    usageData,
    usageRange,
    customizationsData,
    orchestrationData,
    loadOverview,
    loadConversations,
    loadCustomizations,
    loadOrchestration,
    loadQuotaHeader,
    loadAllAccountsQuota,
    loadUsage,
    loadAccounts,
  ]);

  const hasRunningConv = Boolean(
    conversationsData?.conversations?.some(
      (c) => c.runState === 'RUN_STATE_RUNNING',
    ),
  );

  useEffect(() => {
    if (!hasRunningConv) return;
    if (activeTab !== 'overview' && !(activeTab === 'conversations' && !selectedChat)) {
      return;
    }
    const timer = window.setInterval(() => {
      void loadConversations(false, { silent: true });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [hasRunningConv, activeTab, selectedChat, loadConversations]);

  useEffect(() => {
    const now = Date.now();
    const isTabStale = (tab: string, maxAgeMs = 8_000) =>
      now - (tabSyncedAtRef.current[tab] ?? 0) > maxAgeMs;

    if (activeTab === 'overview') {
      if (isTabStale('overview', 10_000)) {
        tabSyncedAtRef.current.overview = now;
        void loadOverview({ silent: Boolean(overview) });
      }
    } else if (activeTab === 'conversations') {
      if (!conversationsData || isTabStale('conversations', 6_000)) {
        tabSyncedAtRef.current.conversations = now;
        void loadConversations(false, { silent: Boolean(conversationsData) });
      }
    } else if (activeTab === 'accounts') {
      const isStale = now - accountsSyncedAtRef.current > 15_000;
      if (!accountsData) {
        accountsSyncedAtRef.current = now;
        void loadAccounts(false);
        void loadQuotaFailover(false);
      } else if (isStale) {
        accountsSyncedAtRef.current = now;
        void loadAccounts(true);
        void loadQuotaFailover(false);
      }
    } else if (activeTab === 'customizations') {
      if (!customizationsData || isTabStale('customizations')) {
        tabSyncedAtRef.current.customizations = now;
        void loadCustomizations({ silent: Boolean(customizationsData) });
      }
    } else if (activeTab === 'orchestration') {
      if (!orchestrationData || isTabStale('orchestration')) {
        tabSyncedAtRef.current.orchestration = now;
        void loadOrchestration({ silent: Boolean(orchestrationData) });
      }
    } else if (activeTab === 'projects') {
      if (!projectsData || isTabStale('projects')) {
        tabSyncedAtRef.current.projects = now;
        void loadProjects({ silent: Boolean(projectsData) });
      }
    } else if (activeTab === 'integrations') {
      if (!integrationsData || isTabStale('integrations')) {
        tabSyncedAtRef.current.integrations = now;
        void loadIntegrations({ silent: Boolean(integrationsData) });
      }
    } else if (activeTab === 'usage') {
      if (!usageData) void loadUsage(usageRange, false);
      if (!allAccountsQuota) void loadAllAccountsQuota(false);
      if (!quotaFailover) void loadQuotaFailover(false);
    }
  }, [
    activeTab,
    overview,
    accountsData,
    conversationsData,
    customizationsData,
    orchestrationData,
    projectsData,
    integrationsData,
    usageData,
    allAccountsQuota,
    usageRange,
    loadOverview,
    loadConversations,
    loadCustomizations,
    loadOrchestration,
    loadProjects,
    loadIntegrations,
    loadUsage,
    loadAllAccountsQuota,
    loadAccounts,
  ]);

  async function handleQuickPrompt(prompt: string, model: string) {
    try {
      if (!lsConnected && canMessage) {
        await sendChatMessage(bridge, prompt, { newBackgroundConversation: true });
        showToast('success', '백그라운드 대화를 시작했습니다.');
        return;
      }
      const created = await callTool<ConversationItem>(
        bridge,
        'app_create_conversation',
        { model, prompt },
      );
      showToast('success', '새 대화를 시작했습니다.');
      await loadConversations(false);
      if (created?.id) {
        setSelectedChat({
          id: created.id,
          title: created.title || created.summary || prompt.slice(0, 30),
        });
        setActiveTab('conversations');
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  function navigateToTab(tab: TabId) {
    setActiveTab(tab);
    if (tab !== 'conversations') {
      setSelectedChat(null);
    }
    setMobileDrawerOpen(false);
    if (mainScrollRef.current) {
      mainScrollRef.current.scrollTop = 0;
    }
  }

  function openRecentChat(conv: ConversationItem) {
    setSelectedChat({
      id: conv.id,
      title: conv.title || conv.summary || conv.id.slice(0, 10),
    });
    setActiveTab('conversations');
    setMobileDrawerOpen(false);
    if (mainScrollRef.current) {
      mainScrollRef.current.scrollTop = 0;
    }
  }

  const counts = overview?.counts;
  const projects = projectsData?.projects ?? [];
  const lsConnected = Boolean(overview?.environment?.lsConnected);
  const mobileDrawerOpenRef = useRef(mobileDrawerOpen);
  mobileDrawerOpenRef.current = mobileDrawerOpen;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const isScrollableHorizontally = (el: HTMLElement | null): boolean => {
      let cur: HTMLElement | null = el;
      let depth = 0;
      while (cur && depth < 5) {
        if (
          cur.matches(
            'pre, table, .chat-scrolltable, .subtabs, .toast-banner, .v6-inapp-banner, .image-lightbox-stage, input[type="range"], [role="dialog"], .modal-backdrop, .modal-panel',
          )
        ) {
          return true;
        }
        if (cur.scrollWidth > cur.clientWidth + 6) {
          const ox = window.getComputedStyle(cur).overflowX;
          if ((ox === 'auto' || ox === 'scroll') && cur.scrollLeft > 0) {
            return true;
          }
        }
        cur = cur.parentElement;
        depth += 1;
      }
      return false;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (window.innerWidth > 860) return;
      if (e.touches.length !== 1) {
        drawerSwipeRef.current = null;
        setDrawerDragRatio(null);
        return;
      }
      const win = window as unknown as { __agyCloseActiveOverlay?: unknown };
      if (win.__agyCloseActiveOverlay && !mobileDrawerOpenRef.current) return;
      const touch = e.touches[0];
      if (mobileDrawerOpenRef.current) {
        drawerSwipeRef.current = {
          x: touch.clientX,
          y: touch.clientY,
          lastDx: 0,
          mode: 'close',
          active: false,
        };
        return;
      }
      const target = e.target as HTMLElement | null;
      if (isScrollableHorizontally(target)) return;
      // Left-edge zone (0..72px) clears Android OS back edge (~0..20px) cleanly
      if (touch.clientX <= 72) {
        drawerSwipeRef.current = {
          x: touch.clientX,
          y: touch.clientY,
          lastDx: 0,
          mode: 'open',
          active: false,
        };
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      const swipe = drawerSwipeRef.current;
      if (!swipe || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const dx = touch.clientX - swipe.x;
      const dy = touch.clientY - swipe.y;
      if (!swipe.active) {
        if (Math.abs(dy) > 22 && Math.abs(dy) > Math.abs(dx)) {
          drawerSwipeRef.current = null;
          setDrawerDragRatio(null);
          return;
        }
        if (
          (swipe.mode === 'open' && dx > 10 && dx > Math.abs(dy) * 1.15) ||
          (swipe.mode === 'close' && dx < -10 && Math.abs(dx) > Math.abs(dy) * 1.15)
        ) {
          swipe.active = true;
        } else {
          return;
        }
      }
      swipe.lastDx = dx;
      const drawerW = Math.min(window.innerWidth * 0.84, 310);
      if (swipe.mode === 'open') {
        const ratio = Math.max(0, Math.min(1, dx / drawerW));
        setDrawerDragRatio(ratio);
      } else {
        const ratio = Math.max(0, Math.min(1, 1 + dx / drawerW));
        setDrawerDragRatio(ratio);
      }
    };

    const finishSwipe = () => {
      const swipe = drawerSwipeRef.current;
      drawerSwipeRef.current = null;
      setDrawerDragRatio(null);
      if (!swipe || !swipe.active) return;
      if (swipe.mode === 'open' && swipe.lastDx >= 44) {
        triggerHaptic('light');
        setMobileDrawerOpen(true);
      } else if (swipe.mode === 'close' && swipe.lastDx <= -44) {
        triggerHaptic('light');
        setMobileDrawerOpen(false);
      }
    };

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: true });
    window.addEventListener('touchend', finishSwipe, { passive: true });
    window.addEventListener('touchcancel', finishSwipe, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', finishSwipe);
      window.removeEventListener('touchcancel', finishSwipe);
    };
  }, []);

  const navItems: Array<{
    id: TabId;
    label: string;
    icon: React.ComponentType<{ size?: number }>;
    badge?: string | number | null;
  }> = [
    { id: 'overview', label: '새 채팅 · 홈', icon: BrandGlyph },
    {
      id: 'conversations',
      label: '대화 목록',
      icon: MessageSquare,
      badge: counts?.conversationsActive ?? null,
    },
    {
      id: 'usage',
      label: '계정별 잔여량',
      icon: Activity,
      badge:
        quotaBadge?.available && quotaBadge.groups[0]?.buckets[0]
          ? `${quotaBadge.groups[0].buckets[0].remainingPercent}%`
          : null,
    },
    {
      id: 'accounts',
      label: 'Chrome 계정 전환',
      icon: Users,
      badge:
        accountsData?.fsm.state &&
        accountsData.fsm.state !== 'IDLE' &&
        accountsData.fsm.state !== 'COMPLETED' &&
        accountsData.fsm.state !== 'CANCELLED'
          ? '전환 중'
          : accountsData?.accounts.length || null,
    },
    {
      id: 'customizations',
      label: '스킬 · 규칙 · MCP',
      icon: FolderGit2,
      badge: counts ? counts.skills + counts.plugins + counts.mcpServers : null,
    },
    {
      id: 'orchestration',
      label: '자동화 · 에이전트',
      icon: Bot,
      badge: counts?.automations ?? null,
    },
    {
      id: 'projects',
      label: '프로젝트 · 설정',
      icon: FolderGit2,
      badge: counts?.projects ?? null,
    },
    {
      id: 'integrations',
      label: '연동 · 앱 업데이트',
      icon: Plug,
      badge: updateResult?.updateAvailable ? 'NEW' : null,
    },
  ];

  const qLower = drawerSearch.trim().toLowerCase();
  const filteredNavItems = navItems.filter(
    (item) => !qLower || item.label.toLowerCase().includes(qLower),
  );
  const recentChats = (conversationsData?.conversations ?? [])
    .filter((c) => {
      if (!qLower) return true;
      return (
        c.title.toLowerCase().includes(qLower) ||
        c.summary.toLowerCase().includes(qLower)
      );
    })
    .slice(0, 14);

  const primaryBuckets = quotaBadge?.available
    ? quotaBadge.groups.flatMap((g) => g.buckets).slice(0, 2)
    : [];

  const unreadNotifCount = notifFeed.reduce(
    (sum, it) => sum + (it.read ? 0 : 1),
    0,
  );
  const isChatRoomOpen =
    activeTab === 'conversations' && Boolean(selectedChat);
  const isFullHeightChat = activeTab === 'overview' || isChatRoomOpen;

  return (
    <div className="chatgpt-app">
      {/* Mobile Slide-Over Backdrop */}
      <div
        className={`drawer-backdrop ${mobileDrawerOpen ? 'open' : ''}`}
        style={
          drawerDragRatio !== null
            ? {
                opacity: drawerDragRatio,
                pointerEvents: drawerDragRatio > 0.1 ? 'auto' : 'none',
                transition: 'none',
              }
            : undefined
        }
        onClick={() => setMobileDrawerOpen(false)}
      />

      {/* ChatGPT Mobile Left Drawer / Desktop Sidebar */}
      <aside
        className={`nav-drawer ${mobileDrawerOpen ? 'mobile-open' : ''} ${
          desktopCollapsed ? 'desktop-collapsed' : ''
        }`}
        style={
          drawerDragRatio !== null
            ? {
                transform: `translate3d(${((drawerDragRatio - 1) * 100).toFixed(2)}%, 0, 0)`,
                transition: 'none',
              }
            : undefined
        }
      >
        <div className="drawer-top">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="brand-title">
              <span className="brand-badge" aria-hidden="true">
                <BrandGlyph size={16} />
              </span>
              <span>AGY Control</span>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                setSelectedChat(null);
                navigateToTab('overview');
              }}
              title="새 채팅"
              aria-label="새 채팅"
            >
              <SquarePen size={17} />
            </button>
          </div>

          <div className="drawer-search-box">
            <Search size={14} className="muted" />
            <input
              className="drawer-search-input"
              value={drawerSearch}
              onChange={(e) => setDrawerSearch(e.target.value)}
              placeholder="검색"
            />
          </div>
        </div>

        <div className="drawer-scroll">
          <div className="drawer-section-label">워크스페이스</div>
          <button
            type="button"
            className="nav-tab"
            onClick={() => {
              setMobileDrawerOpen(false);
              setNotifModalOpen(true);
            }}
          >
            <Bell size={16} />
            <span>알림 센터</span>
            {unreadNotifCount > 0 && (
              <span className="nav-count">{unreadNotifCount}</span>
            )}
          </button>
          {filteredNavItems.map((item) => {
            const Icon = item.icon;
            const isSelected =
              activeTab === item.id &&
              !(item.id === 'conversations' && selectedChat);
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-tab ${isSelected ? 'active' : ''}`}
                onClick={() => navigateToTab(item.id)}
              >
                <Icon size={16} />
                <span>{item.label}</span>
                {item.badge !== undefined && item.badge !== null && (
                  <span className="nav-count">{item.badge}</span>
                )}
              </button>
            );
          })}

          <div className="drawer-section-label" style={{ marginTop: 6 }}>
            최근 대화
          </div>
          {recentChats.length === 0 ? (
            <div
              className="muted"
              style={{ padding: '6px 11px', fontSize: 12 }}
            >
              {loadingTab.conversations
                ? '불러오는 중...'
                : conversationsData?.lsConnected || lsConnected
                  ? '표시할 대화가 없습니다.'
                  : 'LS 연결 시 표시됩니다.'}
            </div>
          ) : (
            recentChats.map((c) => {
              const title = c.title || c.summary || `${c.id.slice(0, 8)}…`;
              const isActive =
                activeTab === 'conversations' && selectedChat?.id === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  className={`nav-tab nav-tab-sub ${isActive ? 'active' : ''}`}
                  onClick={() => openRecentChat(c)}
                >
                  {c.runState === 'RUN_STATE_RUNNING' && (
                    <span className="dot green" style={{ flexShrink: 0 }} />
                  )}
                  <span className="nav-title-ellipsis">{title}</span>
                </button>
              );
            })
          )}
        </div>

        {/* Drawer Bottom Footer: Active Google Account + Quota Summary + Version + Theme */}
        <div className="drawer-footer">
          {accountsData && (
            <button
              type="button"
              className="drawer-account-pill"
              onClick={() => navigateToTab('accounts')}
              title="Chrome 반자동 계정 전환 열기"
            >
              <AccountAvatar
                name={accountsData.activeSession.email || 'AG'}
                size={26}
                status={
                  accountsData.activeSession.expiredDetected
                    ? 'danger'
                    : accountsData.activeSession.hasValidAuth
                      ? 'online'
                      : 'warn'
                }
              />
              <span className="nav-title-ellipsis mono" style={{ flex: 1, textAlign: 'left' }}>
                {accountsData.activeSession.email ?? '계정 미인증'}
              </span>
              {accountsData.activeSession.expiredDetected && (
                <span className="pill pill-danger" style={{ fontSize: 10, padding: '1px 5px' }}>
                  만료
                </span>
              )}
            </button>
          )}
          {primaryBuckets.length > 0 && (
            <div
              onClick={() => navigateToTab('usage')}
              style={{ cursor: 'pointer', display: 'grid', gap: 4 }}
            >
              {primaryBuckets.map((b) => (
                <div
                  key={b.id}
                  className="row"
                  style={{
                    justifyContent: 'space-between',
                    fontSize: 11.5,
                  }}
                >
                  <span className="muted">{formatQuotaWindowLabel(b)}</span>
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {b.remainingPercent}%
                  </span>
                </div>
              ))}
            </div>
          )}

          <div
            className="row"
            style={{ justifyContent: 'space-between', fontSize: 11.5 }}
          >
            <span className="row" style={{ gap: 6 }}>
              <span className={`dot ${lsConnected ? 'green' : 'amber'}`} />
              <span className="mono muted">v{appMeta.versionName}</span>
            </span>
            <div className="row" style={{ gap: 4 }}>
              {standalone && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => void handleCheckUpdate(undefined, false)}
                  disabled={checkingUpdate}
                  title="GitHub 업데이트 확인"
                >
                  <Download size={12} />
                </button>
              )}
              {onToggleTheme && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={onToggleTheme}
                  title="테마 전환"
                >
                  {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
                </button>
              )}
              {onDisconnect && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={onDisconnect}
                  title="연결 해제"
                >
                  <LogOut size={13} />
                </button>
              )}
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content Stage */}
      <div className="chatgpt-main-stage">
        {/* Minimal ChatGPT Top Bar (hidden when inside a chat room, which renders the unified single bar) */}
        {!isChatRoomOpen && (
          <header className="chatgpt-topbar">
            <div className="topbar-left">
              <button
                type="button"
                className="icon-btn"
                aria-label="사이드바 열기"
                onClick={() => {
                  if (window.innerWidth <= 860) {
                    setMobileDrawerOpen((o) => !o);
                  } else {
                    setDesktopCollapsed((c) => !c);
                  }
                }}
              >
                <Menu size={20} />
              </button>

              <button
                type="button"
                className="topbar-title-pill"
                onClick={() => navigateToTab('usage')}
                title="남은 할당량 보기"
              >
                <span className="topbar-brand-name">AGY Control</span>
                {primaryBuckets[0] && (
                  <span className="pill pill-info mono topbar-quota-pill">
                    {formatQuotaWindowLabel(primaryBuckets[0])}{' '}
                    {primaryBuckets[0].remainingPercent}%
                  </span>
                )}
              </button>
            </div>

            <div className="topbar-right">
              {standalone && (() => {
                const netOk = connectionTelemetry?.networkAvailable ?? true;
                const connCls = !netOk
                  ? 'offline'
                  : sseConnected
                    ? 'online'
                    : 'reconnecting';
                const connLabel = !netOk
                  ? '오프라인'
                  : sseConnected
                    ? connectionTelemetry?.latencyMs
                      ? `${connectionTelemetry.latencyMs}ms`
                      : '연결'
                    : '재연결';
                return (
                  <button
                    type="button"
                    className={`connection-pill ${connCls}`}
                    onClick={() => setConnModalOpen(true)}
                    title={
                      !netOk
                        ? '네트워크 오프라인 · 탭하여 진단'
                        : sseConnected
                          ? `실시간 연결 (${gatewayUrl}) · 탭하여 연결 상태 및 전환`
                          : '재연결 중 · 탭하여 진단 및 즉시 재연결'
                    }
                    aria-label="실시간 연결 상태 및 진단"
                  >
                    <span className={`conn-dot ${connCls}`} />
                    <span className="mono">{connLabel}</span>
                  </button>
                );
              })()}

              {onToggleTheme && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={onToggleTheme}
                  title={theme === 'dark' ? '라이트 테마로 전환' : '다크 테마로 전환'}
                  aria-label="테마 전환"
                >
                  {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
                </button>
              )}

              <button
                type="button"
                className="icon-btn v6-bell-btn"
                onClick={() => setNotifModalOpen(true)}
                title="알림 센터"
                aria-label="알림 센터"
              >
                <Bell size={18} />
                {unreadNotifCount > 0 && (
                  <span className="v6-bell-count">
                    {unreadNotifCount > 9 ? '9+' : unreadNotifCount}
                  </span>
                )}
              </button>

              {updateResult?.updateAvailable && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setUpdateModalOpen(true)}
                  title={`새 버전 v${updateResult.latestVersion} 업데이트`}
                >
                  <Download size={18} style={{ color: 'var(--fg-success)' }} />
                  <span className="update-badge-dot" />
                </button>
              )}

              <button
                type="button"
                className="icon-btn"
                onClick={() => {
                  setSelectedChat(null);
                  setActiveTab('overview');
                }}
                title="새 채팅"
                aria-label="새 채팅"
              >
                <SquarePen size={18} />
              </button>
            </div>
          </header>
        )}

        {/* Degraded / Offline Recovery Banner (visible only during real disruption) */}
        {standalone &&
          ((connectionTelemetry && !connectionTelemetry.networkAvailable) ||
            (connectionTelemetry && connectionTelemetry.reconnectAttempt >= 2 && !sseConnected)) && (
            <div
              className={`conn-degraded-bar ${
                connectionTelemetry.networkAvailable ? '' : 'offline'
              }`}
            >
              <div className="row" style={{ gap: 6, minWidth: 0 }}>
                <WifiOff size={13} />
                <span className="line-clamp-1">
                  {connectionTelemetry.networkAvailable
                    ? `서버 재연결 시도 중 (#${connectionTelemetry.reconnectAttempt}) · 캐시 화면 유지`
                    : '네트워크 오프라인 · 마지막 동기화 데이터 표시 중'}
                </span>
              </div>
              <div className="row" style={{ gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => window.dispatchEvent(new CustomEvent('agy:manual-reconnect'))}
                >
                  <RefreshCw size={11} />
                  재연결
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setConnModalOpen(true)}
                >
                  진단
                </button>
              </div>
            </div>
          )}

        {/* Active View Surface */}
        <div
          ref={mainScrollRef}
          className={`main-scroll ${isFullHeightChat ? 'no-outer-scroll' : ''}`}
        >
          <TabErrorBoundary
            resetKey={`${activeTab}:${selectedChat?.id ?? ''}`}
            onGoHome={() => navigateToTab('overview')}
          >
          {activeTab === 'overview' && (
            <div key="view-overview" className="view-enter view-enter-full">
              <OverviewTab
                overview={overview}
                quota={quotaBadge}
                accounts={accountsData}
                quotaFailover={quotaFailover}
                failoverBusy={failoverBusy}
                onExecuteFailover={(key) => void handleExecuteQuickFailover(key)}
                conversations={conversationsData?.conversations}
                localSessions={conversationsData?.localSessions}
                loading={Boolean(loadingTab.overview)}
                canMessage={canMessage}
                standalone={standalone}
                notifPermission={notifPerm}
                notifPromptDismissed={notifPromptDismissed}
                onEnableNotifications={() => void handleRequestNotifPermission()}
                onDismissNotifPrompt={() => {
                  setNotifPromptDismissed(true);
                  setNotifPromptDismissedState(true);
                }}
                onRefresh={() => {
                  void loadOverview();
                  void loadProjects();
                  void loadQuotaHeader(false);
                  void loadAccounts(true);
                }}
                onNavigate={navigateToTab}
                onOpenConversation={openRecentChat}
                onQuickPrompt={handleQuickPrompt}
                pinnedProgressIds={pinnedProgressIds}
                onTogglePinProgress={(opts) => void handleTogglePinProgress(opts)}
              />
            </div>
          )}

          {activeTab === 'conversations' && selectedChat && (
            <div
              key={`view-chat-${selectedChat.id}`}
              className="view-enter view-enter-full"
            >
              <ConversationsTab
                app={bridge}
                data={conversationsData}
                projects={projects}
                loading={Boolean(loadingTab.conversations)}
                canMessage={canMessage}
                canUpdateContext={canUpdateContext}
                selectedChat={selectedChat}
                sseConnected={sseConnected}
                lastSseEvent={lastSseEvent}
                pinnedProgressIds={pinnedProgressIds}
                onTogglePinProgress={(opts) => void handleTogglePinProgress(opts)}
                onActiveLiveTaskChange={setActiveChatLiveTask}
                onSelectChat={setSelectedChat}
                onToggleSidebar={() => {
                  if (window.innerWidth <= 860) {
                    setMobileDrawerOpen((o) => !o);
                  } else {
                    setDesktopCollapsed((c) => !c);
                  }
                }}
                onNewChat={() => {
                  setSelectedChat(null);
                  setActiveTab('overview');
                }}
                onReload={(inc) => void loadConversations(inc)}
                onToast={showToast}
              />
            </div>
          )}

          {!isFullHeightChat && (
            <div key={`view-${activeTab}`} className="page-container view-enter">
              {activeTab === 'conversations' && !selectedChat && (
                <ConversationsTab
                  app={bridge}
                  data={conversationsData}
                  projects={projects}
                  loading={Boolean(loadingTab.conversations)}
                  canMessage={canMessage}
                  canUpdateContext={canUpdateContext}
                  selectedChat={selectedChat}
                  sseConnected={sseConnected}
                  lastSseEvent={lastSseEvent}
                  pinnedProgressIds={pinnedProgressIds}
                  onTogglePinProgress={(opts) => void handleTogglePinProgress(opts)}
                  onActiveLiveTaskChange={setActiveChatLiveTask}
                  onSelectChat={setSelectedChat}
                  onReload={(inc) => void loadConversations(inc)}
                  onToast={showToast}
                />
              )}

              {activeTab === 'accounts' && (
                <AccountsTab
                  app={bridge}
                  snapshot={accountsData}
                  quotaFailover={quotaFailover}
                  loading={Boolean(loadingTab.accounts)}
                  onRefreshSnapshot={(verify = true) => loadAccounts(verify)}
                  onQuotaFailoverChange={setQuotaFailover}
                  onAfterAccountMutation={async () => {
                    await Promise.allSettled([
                      loadAccounts(true),
                      loadAllAccountsQuota(false),
                      loadQuotaFailover(false),
                      loadOverview(),
                      loadQuotaHeader(false),
                      loadConversations(false),
                    ]);
                  }}
                  onToast={showToast}
                />
              )}

              {activeTab === 'usage' && (
                <UsageTab
                  app={bridge}
                  data={usageData}
                  accounts={accountsData}
                  allAccountsQuota={allAccountsQuota}
                  quotaFailover={quotaFailover}
                  onQuotaFailoverChange={setQuotaFailover}
                  loadingAllAccountsQuota={Boolean(loadingTab.allQuota)}
                  refreshingAllAccounts={Boolean(loadingTab.refreshingAllQuota)}
                  range={usageRange}
                  loading={Boolean(loadingTab.usage)}
                  refreshingQuota={Boolean(loadingTab.quota)}
                  onChangeRange={(r) => {
                    setUsageRange(r);
                    void loadUsage(r, false);
                  }}
                  onReload={() => {
                    void loadUsage(usageRange, false);
                    void loadAllAccountsQuota(false);
                    void loadQuotaFailover(false);
                  }}
                  onRefreshQuota={() => {
                    void refreshQuotaOnly();
                    void loadAllAccountsQuota(true);
                    void loadQuotaFailover(true);
                  }}
                  onRefreshAllAccounts={(force) => {
                    void loadAllAccountsQuota(force);
                    void loadQuotaFailover(force);
                    if (force) void loadQuotaHeader(false);
                  }}
                  onRefreshAccounts={(verify = true) => loadAccounts(verify)}
                  onAfterAccountMutation={async () => {
                    await Promise.allSettled([
                      loadAccounts(true),
                      loadAllAccountsQuota(false),
                      loadQuotaFailover(false),
                      loadOverview(),
                      loadQuotaHeader(false),
                      loadConversations(false),
                    ]);
                  }}
                  onToast={showToast}
                />
              )}

              {activeTab === 'customizations' && (
                <CustomizationsTab
                  app={bridge}
                  data={customizationsData}
                  projects={projects}
                  loading={Boolean(loadingTab.customizations)}
                  canMessage={canMessage}
                  lsConnected={lsConnected}
                  onReload={() => void loadCustomizations()}
                  onToast={showToast}
                />
              )}

              {activeTab === 'orchestration' && (
                <OrchestrationTab
                  app={bridge}
                  data={orchestrationData}
                  projects={projects}
                  loading={Boolean(loadingTab.orchestration)}
                  canMessage={canMessage}
                  lsConnected={lsConnected}
                  onReload={() => void loadOrchestration()}
                  onToast={showToast}
                />
              )}

              {activeTab === 'projects' && (
                <ProjectsSettingsTab
                  data={projectsData}
                  loading={Boolean(loadingTab.projects)}
                  onReload={() => void loadProjects()}
                />
              )}

              {activeTab === 'integrations' && (
                <IntegrationsTab
                  app={bridge}
                  data={integrationsData}
                  loading={Boolean(loadingTab.integrations)}
                  canMessage={canMessage}
                  updateResult={updateResult}
                  checkingUpdate={checkingUpdate}
                  updateProgress={updateProgress}
                  onCheckUpdate={(repo) => void handleCheckUpdate(repo, false)}
                  onInstallUpdate={handleInstallUpdate}
                  notifPrefs={notifPrefs}
                  notifPermission={notifPerm}
                  unreadNotifCount={unreadNotifCount}
                  onUpdateNotifPrefs={handleUpdateNotifPrefs}
                  onRequestNotifPermission={() => void handleRequestNotifPermission()}
                  onTestNotification={() => void handleSendTestNotification()}
                  onOpenNotifCenter={() => setNotifModalOpen(true)}
                  onReload={() => void loadIntegrations()}
                  onToast={showToast}
                />
              )}
            </div>
          )}
          </TabErrorBoundary>
        </div>
      </div>

      {/* Non-Blocking TECO Command Boot Splash (standalone launch reveal) */}
      {bootSplash !== 'gone' && (
        <div
          className={`teco-splash ${bootSplash === 'leaving' ? 'is-leaving' : ''}`}
          aria-hidden="true"
        >
          <div className="teco-splash-emblem">
            <BrandGlyph size={28} />
          </div>
          <div className="teco-splash-logo">AGY CONTROL</div>
          <div className="teco-splash-sub">ANTIGRAVITY ORCHESTRATION</div>
          <div className="teco-splash-track">
            <div className="teco-splash-bar" />
          </div>
        </div>
      )}

      {/* Unified Centered Top Alert & Toast Dock (zero overlap, symmetric viewport bounds) */}
      {(inAppBanners.length > 0 || toast) && (
        <div className="v6-top-alert-dock">
          <InAppBannerStack
            banners={inAppBanners}
            onOpenBanner={markNotifReadAndNavigate}
            onDismissBanner={dismissInAppBanner}
          />
          <Toast toast={toast} onClose={onDismissToast} />
        </div>
      )}

      {/* Notification Center & Quick Controls Modal */}
      {notifModalOpen && (
        <NotificationCenterModal
          open={notifModalOpen}
          onClose={() => setNotifModalOpen(false)}
          notifPerm={notifPerm}
          unreadCount={unreadNotifCount}
          notifFeed={notifFeed}
          pinnedEntries={pinnedProgressPayloads}
          onRequestPermission={() => void handleRequestNotifPermission()}
          onSendTest={() => void handleSendTestNotification()}
          onOpenSettings={() => {
            setNotifModalOpen(false);
            navigateToTab('integrations');
          }}
          onMarkAllRead={() => {
            setNotifFeed((prev) => {
              const next = prev.map((it) => ({ ...it, read: true }));
              saveNotificationFeed(next);
              return next;
            });
          }}
          onClearRead={() => {
            setNotifFeed((prev) => {
              const next = prev.filter((it) => !it.read);
              saveNotificationFeed(next);
              return next;
            });
          }}
          onClearAll={() => {
            setNotifFeed([]);
            saveNotificationFeed([]);
          }}
          onDeleteEntry={(id) => {
            setNotifFeed((prev) => {
              const next = prev.filter((it) => it.id !== id);
              saveNotificationFeed(next);
              return next;
            });
          }}
          onOpenEntry={markNotifReadAndNavigate}
          onOpenPinnedConversation={(cid, title) => {
            setNotifModalOpen(false);
            setSelectedChat({ id: cid, title: title || cid.slice(0, 10) });
            setActiveTab('conversations');
          }}
          onUnpinProgress={(cid) => {
            const next = pinnedProgressIds.filter((id) => id !== cid);
            setPinnedProgressIds(next);
            savePinnedProgressIds(next);
            lastProgressSigRef.current.delete(cid);
            unpinOsLiveProgress(cid);
            triggerHaptic('light');
            showToast('info', '알림에서 진행상황 표시를 해제했습니다.');
          }}
        />
      )}

      {/* GitHub Auto-Update Modal */}
      {updateModalOpen && updateResult && (
        <Modal
          open={updateModalOpen}
          title={`AGY Control 업데이트 (v${updateResult.latestVersion})`}
          onClose={() => setUpdateModalOpen(false)}
        >
          <div className="list-stack" style={{ gap: 10 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="pill mono">현재 v{updateResult.currentVersion}</span>
              <span className="pill pill-success mono">
                최신 v{updateResult.latestVersion}
              </span>
            </div>

            {updateResult.releaseNotes && (
              <pre className="code-block" style={{ maxHeight: 200 }}>
                {updateResult.releaseNotes}
              </pre>
            )}

            {updateProgress && (
              <div className="notice info">
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span>{updateProgress.message || updateProgress.phase}</span>
                  {typeof updateProgress.progress === 'number' && (
                    <span className="mono">{updateProgress.progress}%</span>
                  )}
                </div>
                {typeof updateProgress.progress === 'number' && (
                  <div className="progress-track" style={{ marginTop: 6 }}>
                    <div
                      className="progress-fill success"
                      style={{ width: `${updateProgress.progress}%` }}
                    />
                  </div>
                )}
              </div>
            )}

            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="btn"
                onClick={() => openExternalReleasePage(updateResult.htmlUrl)}
              >
                릴리즈 노트
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleInstallUpdate}
              >
                <Download size={13} />
                {appMeta.isNativeAndroid ? '지금 업데이트 설치' : 'APK 다운로드'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Connection Diagnostics & Endpoint Switcher Modal */}
      {standalone && connModalOpen && connectionTelemetry && (
        <Modal
          open={connModalOpen}
          title="연결 상태 및 경로 전환"
          onClose={() => setConnModalOpen(false)}
        >
          <div className="list-stack" style={{ gap: 12 }}>
            <div className="card" style={{ padding: 12 }}>
              <div className="item-title-row" style={{ alignItems: 'center' }}>
                <div className="row" style={{ gap: 8 }}>
                  <span
                    className={`conn-dot ${
                      !connectionTelemetry.networkAvailable
                        ? 'offline'
                        : sseConnected
                          ? 'online'
                          : 'reconnecting'
                    }`}
                  />
                  <strong>
                    {!connectionTelemetry.networkAvailable
                      ? '네트워크 오프라인'
                      : sseConnected
                        ? '실시간 스트림 연결됨'
                        : `재연결 중${connectionTelemetry.reconnectAttempt > 0 ? ` (#${connectionTelemetry.reconnectAttempt})` : ''}`}
                  </strong>
                </div>
                <span className="pill mono">
                  {connectionTelemetry.latencyMs ? `${connectionTelemetry.latencyMs}ms` : '--'}
                </span>
              </div>
              <div className="muted mono" style={{ fontSize: 11.5, marginTop: 6 }}>
                현재 서버: {gatewayUrl}
              </div>
              <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                <span className="pill">
                  네트워크: {connectionTelemetry.networkTransport.toUpperCase()}
                </span>
                <span className={`pill ${lsConnected ? 'pill-success' : 'pill-warning'}`}>
                  LS: {lsConnected ? '연결됨' : '로컬 모드'}
                </span>
                {connectionTelemetry.lastSyncedAt && (
                  <span className="pill">
                    동기화: {formatRelativeTime(connectionTelemetry.lastSyncedAt)}
                  </span>
                )}
              </div>
            </div>

            <div className="row" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1, justifyContent: 'center' }}
                disabled={probingEndpoints}
                onClick={async () => {
                  window.dispatchEvent(new CustomEvent('agy:manual-reconnect'));
                  setProbingEndpoints(true);
                  try {
                    const probes = await connectionTelemetry.onProbeEndpoints();
                    setEndpointProbes(probes);
                    triggerHaptic('success');
                  } finally {
                    setProbingEndpoints(false);
                  }
                }}
              >
                {probingEndpoints ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <RefreshCw size={14} />
                )}
                {probingEndpoints ? '진단 중...' : '지금 재연결 · 전체 속도 측정'}
              </button>
              {onDisconnect && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => {
                    setConnModalOpen(false);
                    onDisconnect();
                  }}
                >
                  <LogOut size={14} />
                  연결 해제
                </button>
              )}
            </div>

            {connectionTelemetry.savedEndpoints.length > 0 && (
              <div className="list-stack" style={{ gap: 6 }}>
                <div className="muted" style={{ fontSize: 11.5, fontWeight: 600 }}>
                  저장 및 자동 감지된 서버 경로 ({connectionTelemetry.savedEndpoints.length})
                </div>
                {connectionTelemetry.savedEndpoints.map((ep) => {
                  const isCurrent = gatewayUrl === ep.url;
                  const liveProbe = endpointProbes?.find((p) => p.url === ep.url);
                  const ms = liveProbe ? liveProbe.latencyMs : ep.lastLatencyMs;
                  const failed = liveProbe && !liveProbe.ok;
                  return (
                    <div
                      key={ep.url}
                      className={`endpoint-row ${isCurrent ? 'active' : ''}`}
                    >
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="mono line-clamp-1" style={{ fontSize: 12 }}>
                          {ep.url}
                        </div>
                        <div className="muted" style={{ fontSize: 10.5, marginTop: 1 }}>
                          {ep.label || (isCurrent ? '현재 활성 경로' : '저장된 경로')}
                          {ms ? ` · ${ms}ms` : ''}
                          {failed ? ` · ${liveProbe.error || '응답 없음'}` : ''}
                        </div>
                      </div>
                      {isCurrent ? (
                        <span className="pill pill-success">사용 중</span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={Boolean(switchingUrl)}
                          onClick={async () => {
                            try {
                              setSwitchingUrl(ep.url);
                              await connectionTelemetry.onSwitchEndpoint(ep.url);
                              setConnModalOpen(false);
                            } catch (err) {
                              showToast(
                                'error',
                                err instanceof Error ? err.message : String(err),
                              );
                            } finally {
                              setSwitchingUrl(null);
                            }
                          }}
                        >
                          {switchingUrl === ep.url ? (
                            <Loader2 size={11} className="spin" />
                          ) : (
                            <Activity size={11} />
                          )}
                          {switchingUrl === ep.url ? '전환 중...' : '전환'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
