import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Download,
  FolderGit2,
  KeyRound,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Plug,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  SquarePen,
  Sun,
  Users,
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
  CustomizationsInventory,
  IntegrationsData,
  OrchestrationData,
  ProjectsAndSettingsData,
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
  type FilePreviewPayload,
  callTool,
  createStandaloneBridge,
  checkGatewayAuth,
  formatBytes,
  getAllAccountsQuota,
  sendChatMessage,
} from './api.js';
import {
  type UpdaterProgressEvent,
  checkGitHubAppUpdate,
  getAutoUpdateEnabled,
  getConfiguredGithubRepo,
  getInstalledAppVersion,
  openExternalReleasePage,
  startNativeApkUpdate,
} from './updater.js';
import { AccountAvatar, Modal, Toast, ToastState } from './components/UiPrimitives.js';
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
    appInfo: { name: 'AGY Control', version: '1.4.2' },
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
  const [authError, setAuthError] = useState<string | null>(null);

  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (typeof window === 'undefined') return 'dark';
    return window.localStorage.getItem(STORAGE_THEME_KEY) === 'light'
      ? 'light'
      : 'dark';
  });

  const [toast, setToast] = useState<ToastState | null>(null);
  const [sseConnected, setSseConnected] = useState(false);
  const [lastSseEvent, setLastSseEvent] = useState<AgyEvent | null>(null);
  const [filePreview, setFilePreview] = useState<FilePreviewPayload | null>(
    null,
  );
  const lastEventIdRef = useRef<string | null>(null);
  const sseConnectedRef = useRef(false);
  const hadConnectedOnceRef = useRef(false);
  const lastSseActivityRef = useRef(0);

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

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    window.localStorage.setItem(STORAGE_THEME_KEY, theme);
    const android = (window as { AgyAndroid?: { setSystemBarTheme?: (isLight: boolean) => void } })
      .AgyAndroid;
    android?.setSystemBarTheme?.(theme === 'light');
  }, [theme]);

  const disconnect = useCallback((reason?: string) => {
    window.localStorage.removeItem(STORAGE_TOKEN_KEY);
    setCreds((c) => ({ ...c, token: '' }));
    setInputToken('');
    setSseConnected(false);
    if (reason) setAuthError(reason);
  }, []);

  const bridge: AgyUiBridge | null = useMemo(() => {
    if (!creds.token) return null;
    return createStandaloneBridge({
      baseUrl: creds.baseUrl,
      token: creds.token,
      onUnauthorized: () => {
        disconnect('Bearer 토큰이 거부되었거나 변경되었습니다. 다시 입력해 주세요.');
      },
      onOpenFilePreview: (file) => setFilePreview(file),
    });
  }, [creds.baseUrl, creds.token, disconnect]);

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
        hadConnectedOnceRef.current = true;
        sseConnectedRef.current = true;
        lastSseActivityRef.current = Date.now();
        setSseConnected(true);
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
                setLastSseEvent(ev);
                if (
                  ev.type === 'account.switched' ||
                  ev.type === 'account.logout' ||
                  ev.type === 'account.auth_state' ||
                  ev.type.startsWith('worker.')
                ) {
                  showToast('info', `[실시간] ${ev.summary}`);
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
        scheduleReconnect(false);
      }
    };

    const triggerWakeSync = (forceRecycle: boolean, notifyUser = false) => {
      if (disposed) return;
      window.dispatchEvent(new CustomEvent('agy:sync'));
      const staleSocket = Date.now() - lastSseActivityRef.current > 18_000;
      if (forceRecycle || !sseConnectedRef.current || staleSocket) {
        attempt = 0;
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

    const onOnline = () => triggerWakeSync(true);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerWakeSync(false);
      }
    };
    const onAppResume = () => triggerWakeSync(false);
    const onManualReconnect = () => triggerWakeSync(true, true);

    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('agy:app-resume', onAppResume);
    window.addEventListener('agy:manual-reconnect', onManualReconnect);

    void connectStream();

    return () => {
      disposed = true;
      clearTimers();
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('agy:app-resume', onAppResume);
      window.removeEventListener('agy:manual-reconnect', onManualReconnect);
      currentAc?.abort();
      sseConnectedRef.current = false;
      setSseConnected(false);
    };
  }, [creds.baseUrl, creds.token, disconnect, showToast]);

  async function handleConnect(e: React.FormEvent) {
    e.preventDefault();
    const cleanUrl = inputUrl.trim().replace(/\/+$/, '');
    const cleanToken = inputToken.trim();
    if (!cleanUrl || !cleanToken) {
      setAuthError('게이트웨이 URL과 Bearer 토큰을 입력하세요.');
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
      setCreds({ baseUrl: cleanUrl, token: cleanToken });
      showToast('success', `게이트웨이 연결 완료 (${probe.latencyMs}ms)`);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : String(err));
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
              <span className="brand-badge">AG</span>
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
              placeholder="http://<공인IP>:967 또는 http://192.168.45.113:3000"
              required
            />
            <div className="row" style={{ marginTop: 6, gap: 6 }}>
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
                  setInputUrl(`http://${host || '공인IP'}:967`);
                }}
              >
                외부 포트포워딩 (:967)
              </button>
            </div>
          </div>

          <div>
            <label className="field-label">Bearer 인증 토큰</label>
            <input
              className="input mono"
              type="password"
              value={inputToken}
              onChange={(e) => setInputToken(e.target.value)}
              placeholder="agy_..."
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

          <button
            type="submit"
            className="btn btn-primary"
            disabled={connecting}
            style={{ justifyContent: 'center', width: '100%', padding: '10px 14px' }}
          >
            <KeyRound size={15} />
            {connecting ? '연결 확인 중...' : '연결하기'}
          </button>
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
        onDisconnect={() => disconnect()}
        toast={toast}
        onDismissToast={() => setToast(null)}
        showToast={showToast}
      />

      {filePreview && (
        <Modal
          open={Boolean(filePreview)}
          title={`${filePreview.fileName} (${formatBytes(filePreview.sizeBytes)})`}
          onClose={() => setFilePreview(null)}
        >
          <div className="list-stack" style={{ gap: 8 }}>
            <div className="mono muted" style={{ fontSize: 11 }}>
              {filePreview.filePath}
            </div>
            <pre className="code-block" style={{ maxHeight: '64vh' }}>
              {filePreview.content}
            </pre>
          </div>
        </Modal>
      )}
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
  onDisconnect?: () => void;
  toast: ToastState | null;
  onDismissToast: () => void;
  showToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [activeTab, setActiveTab] = useState<TabId>(requestedTab ?? 'overview');
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [desktopCollapsed, setDesktopCollapsed] = useState(false);
  const [drawerSearch, setDrawerSearch] = useState('');

  const [overview, setOverview] = useState<SystemOverview | null>(
    initialOverview ?? null,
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
    useState<ProjectsAndSettingsData | null>(null);
  const [integrationsData, setIntegrationsData] =
    useState<IntegrationsData | null>(null);
  const [accountsData, setAccountsData] =
    useState<AccountsSystemSnapshot | null>(null);
  const [usageData, setUsageData] = useState<UsageMetricsData | null>(null);
  const [allAccountsQuota, setAllAccountsQuota] =
    useState<AllAccountsQuotaSummary | null>(null);
  const [quotaBadge, setQuotaBadge] = useState<AccountQuotaData | null>(null);
  const [usageRange, setUsageRange] = useState<UsageRange>('all');
  const [loadingTab, setLoadingTab] = useState<Record<string, boolean>>({});
  const bootstrappedRef = useRef(false);
  const accountsSyncedAtRef = useRef(0);

  // GitHub Auto-Update State
  const appMeta = useMemo(() => getInstalledAppVersion(), []);
  const [updateResult, setUpdateResult] =
    useState<AppUpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateProgress, setUpdateProgress] =
    useState<UpdaterProgressEvent | null>(null);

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
      if (mobileDrawerOpen) {
        setMobileDrawerOpen(false);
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
  }, [mobileDrawerOpen, updateModalOpen, activeTab, selectedChat]);

  const handleCheckUpdate = useCallback(
    async (customRepo?: string, silent = false) => {
      setCheckingUpdate(true);
      try {
        const res = await checkGitHubAppUpdate(customRepo);
        setUpdateResult(res);
        if (res.updateAvailable) {
          if (!silent) setUpdateModalOpen(true);
          showToast('info', `새 버전 출시: v${res.latestVersion}`);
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
    void handleCheckUpdate(getConfiguredGithubRepo(), true);
  }, [standalone, handleCheckUpdate]);

  const loadOverview = useCallback(async () => {
    setLoadingTab((p) => ({ ...p, overview: true }));
    try {
      const res = await callTool<SystemOverview>(bridge, 'get_system_overview');
      setOverview(res);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingTab((p) => ({ ...p, overview: false }));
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

  const loadConversations = useCallback(
    async (includeArchived = false) => {
      setLoadingTab((p) => ({ ...p, conversations: true }));
      try {
        const res = await callTool<ConversationListResult>(
          bridge,
          'list_conversations',
          { pageSize: 100, includeArchived },
        );
        setConversationsData(res);
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingTab((p) => ({ ...p, conversations: false }));
      }
    },
    [bridge, showToast],
  );

  const loadCustomizations = useCallback(async () => {
    setLoadingTab((p) => ({ ...p, customizations: true }));
    try {
      const res = await callTool<CustomizationsInventory>(
        bridge,
        'list_customizations',
      );
      setCustomizationsData(res);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingTab((p) => ({ ...p, customizations: false }));
    }
  }, [bridge, showToast]);

  const loadOrchestration = useCallback(async () => {
    setLoadingTab((p) => ({ ...p, orchestration: true }));
    try {
      const res = await callTool<OrchestrationData>(
        bridge,
        'get_orchestration_data',
      );
      setOrchestrationData(res);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingTab((p) => ({ ...p, orchestration: false }));
    }
  }, [bridge, showToast]);

  const loadProjects = useCallback(async () => {
    setLoadingTab((p) => ({ ...p, projects: true }));
    try {
      const res = await callTool<ProjectsAndSettingsData>(
        bridge,
        'get_projects_and_settings',
      );
      setProjectsData(res);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingTab((p) => ({ ...p, projects: false }));
    }
  }, [bridge, showToast]);

  const loadIntegrations = useCallback(async () => {
    setLoadingTab((p) => ({ ...p, integrations: true }));
    try {
      const res = await callTool<IntegrationsData>(
        bridge,
        'app_get_integrations',
      );
      setIntegrationsData(res);
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingTab((p) => ({ ...p, integrations: false }));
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

    const fallbackStagedLoad = () => {
      void loadOverview();
      void loadQuotaHeader(false);
      void loadConversations(false);
      void loadAccounts(false);
      window.setTimeout(() => {
        if (cancelled) return;
        void loadProjects();
        void loadAllAccountsQuota(false);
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
        accountsSyncedAtRef.current = Date.now();
        // Hydrate full live LS overview + conversations quietly without blocking initial render
        void loadOverview();
        void loadConversations(false);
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
            conversations: false,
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
    const onSync = () => {
      void loadOverview();
      void loadQuotaHeader(false);
      void loadConversations(false);
      if (activeTab === 'accounts') {
        void loadAccounts(false);
      } else if (activeTab === 'usage') {
        void loadAllAccountsQuota(false);
      }
    };
    window.addEventListener('agy:sync', onSync);
    return () => window.removeEventListener('agy:sync', onSync);
  }, [
    activeTab,
    loadOverview,
    loadQuotaHeader,
    loadConversations,
    loadAccounts,
    loadAllAccountsQuota,
  ]);

  // Debounced SSE event reaction to prevent connection bursts
  useEffect(() => {
    if (!lastSseEvent) return;
    const timer = window.setTimeout(() => {
      if (lastSseEvent.type.startsWith('conversation.')) {
        void loadOverview();
        void loadConversations(false);
      } else if (lastSseEvent.type === 'usage.snapshot' && usageData) {
        void loadUsage(usageRange, false);
        void loadAllAccountsQuota(false);
      } else if (lastSseEvent.type.startsWith('account.')) {
        void loadAccounts(false);
        void loadAllAccountsQuota(false);
        if (
          lastSseEvent.type === 'account.switched' ||
          lastSseEvent.type === 'account.logout' ||
          lastSseEvent.type === 'account.quota_updated'
        ) {
          void loadOverview();
          void loadConversations(false);
          void loadQuotaHeader(false);
          if (usageData) void loadUsage(usageRange, false);
        }
      }
    }, 140);
    return () => window.clearTimeout(timer);
  }, [
    lastSseEvent,
    usageData,
    usageRange,
    loadOverview,
    loadConversations,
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
      void loadConversations(false);
    }, 3500);
    return () => window.clearInterval(timer);
  }, [hasRunningConv, activeTab, selectedChat, loadConversations]);

  useEffect(() => {
    if (activeTab === 'conversations' && !conversationsData) {
      void loadConversations(false);
    } else if (activeTab === 'accounts') {
      const isStale = Date.now() - accountsSyncedAtRef.current > 20_000;
      if (!accountsData) {
        accountsSyncedAtRef.current = Date.now();
        void loadAccounts(false);
      } else if (isStale) {
        accountsSyncedAtRef.current = Date.now();
        void loadAccounts(true);
      }
    } else if (activeTab === 'customizations' && !customizationsData) {
      void loadCustomizations();
    } else if (activeTab === 'orchestration' && !orchestrationData) {
      void loadOrchestration();
    } else if (activeTab === 'projects' && !projectsData) {
      void loadProjects();
    } else if (activeTab === 'integrations' && !integrationsData) {
      void loadIntegrations();
    } else if (activeTab === 'usage') {
      if (!usageData) void loadUsage(usageRange, false);
      if (!allAccountsQuota) void loadAllAccountsQuota(false);
    }
  }, [
    activeTab,
    accountsData,
    conversationsData,
    customizationsData,
    orchestrationData,
    projectsData,
    integrationsData,
    usageData,
    allAccountsQuota,
    usageRange,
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
  }

  function openRecentChat(conv: ConversationItem) {
    setSelectedChat({
      id: conv.id,
      title: conv.title || conv.summary || conv.id.slice(0, 10),
    });
    setActiveTab('conversations');
    setMobileDrawerOpen(false);
  }

  const counts = overview?.counts;
  const projects = projectsData?.projects ?? [];
  const lsConnected = Boolean(overview?.environment.lsConnected);

  const navItems: Array<{
    id: TabId;
    label: string;
    icon: React.ComponentType<{ size?: number }>;
    badge?: string | number | null;
  }> = [
    { id: 'overview', label: '새 채팅 · 홈', icon: Sparkles },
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

  const isChatRoomOpen =
    activeTab === 'conversations' && Boolean(selectedChat);
  const isFullHeightChat = activeTab === 'overview' || isChatRoomOpen;

  return (
    <div className="chatgpt-app">
      {/* Mobile Slide-Over Backdrop */}
      <div
        className={`drawer-backdrop ${mobileDrawerOpen ? 'open' : ''}`}
        onClick={() => setMobileDrawerOpen(false)}
      />

      {/* ChatGPT Mobile Left Drawer / Desktop Sidebar */}
      <aside
        className={`nav-drawer ${mobileDrawerOpen ? 'mobile-open' : ''} ${
          desktopCollapsed ? 'desktop-collapsed' : ''
        }`}
      >
        <div className="drawer-top">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="brand-title">
              <span className="brand-badge">AG</span>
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
              {conversationsData?.lsConnected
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
              {standalone && (
                <button
                  type="button"
                  className={`icon-btn ${sseConnected ? '' : 'sse-reconnecting-pulse'}`}
                  onClick={() => window.dispatchEvent(new CustomEvent('agy:manual-reconnect'))}
                  title={
                    sseConnected
                      ? `실시간 연결 (${gatewayUrl}) · 탭하여 동기화`
                      : '재연결 중 · 탭하여 즉시 재연결'
                  }
                  aria-label="실시간 연결 상태 및 재동기화"
                >
                  <Radio
                    size={16}
                    style={{
                      color: sseConnected
                        ? 'var(--fg-success)'
                        : 'var(--fg-warning)',
                    }}
                  />
                </button>
              )}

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

        {/* Active View Surface */}
        <div
          className={`main-scroll ${isFullHeightChat ? 'no-outer-scroll' : ''}`}
        >
          {activeTab === 'overview' && (
            <div key="view-overview" className="view-enter view-enter-full">
              <OverviewTab
                overview={overview}
                quota={quotaBadge}
                accounts={accountsData}
                conversations={conversationsData?.conversations}
                loading={Boolean(loadingTab.overview)}
                canMessage={canMessage}
                standalone={standalone}
                onRefresh={() => {
                  void loadOverview();
                  void loadProjects();
                  void loadQuotaHeader(false);
                  void loadAccounts(true);
                }}
                onNavigate={navigateToTab}
                onOpenConversation={openRecentChat}
                onQuickPrompt={handleQuickPrompt}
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
                  onSelectChat={setSelectedChat}
                  onReload={(inc) => void loadConversations(inc)}
                  onToast={showToast}
                />
              )}

              {activeTab === 'accounts' && (
                <AccountsTab
                  app={bridge}
                  snapshot={accountsData}
                  loading={Boolean(loadingTab.accounts)}
                  onRefreshSnapshot={(verify = true) => loadAccounts(verify)}
                  onAfterAccountMutation={async () => {
                    await Promise.allSettled([
                      loadAccounts(true),
                      loadAllAccountsQuota(false),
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
                  }}
                  onRefreshQuota={() => {
                    void refreshQuotaOnly();
                    void loadAllAccountsQuota(true);
                  }}
                  onRefreshAllAccounts={(force) => {
                    void loadAllAccountsQuota(force);
                    if (force) void loadQuotaHeader(false);
                  }}
                  onRefreshAccounts={(verify = true) => loadAccounts(verify)}
                  onAfterAccountMutation={async () => {
                    await Promise.allSettled([
                      loadAccounts(true),
                      loadAllAccountsQuota(false),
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
                  onReload={() => void loadIntegrations()}
                  onToast={showToast}
                />
              )}
            </div>
          )}
        </div>
      </div>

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

      <Toast toast={toast} onClose={onDismissToast} />
    </div>
  );
}
