import React, { useState } from 'react';
import {
  Bell,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  Smartphone,
  Terminal,
  Trash2,
  Webhook,
} from 'lucide-react';
import type { AppUpdateCheckResult } from '../../shared/version.js';
import type {
  AgyEventType,
  CommandExecutionResult,
  IntegrationsData,
  WebhookPlatform,
  WebhookSummary,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  buildGatewayPairingLinks,
  callTool,
  formatBytes,
  formatRelativeTime,
  sendChatMessage,
} from '../api.js';
import {
  getAutoUpdateEnabled,
  getConfiguredGithubRepo,
  getInstalledAppVersion,
  openExternalReleasePage,
  setAutoUpdateEnabled,
  setConfiguredGithubRepo,
} from '../updater.js';
import {
  type AppNotificationPermission,
  type AppNotificationPrefs,
  isNativeAndroidNotifications,
  openOsNotificationSettings,
} from '../notifications.js';
import { CopyField, Modal, TecoPageHeader, ToggleSwitch } from './UiPrimitives.js';

export function IntegrationsTab({
  app,
  data,
  loading,
  canMessage,
  updateResult,
  checkingUpdate,
  updateProgress,
  onCheckUpdate,
  onInstallUpdate,
  notifPrefs,
  notifPermission,
  unreadNotifCount,
  onUpdateNotifPrefs,
  onRequestNotifPermission,
  onTestNotification,
  onOpenNotifCenter,
  onReload,
  onToast,
}: {
  app: AppOrBridge;
  data: IntegrationsData | null;
  loading: boolean;
  canMessage: boolean;
  updateResult?: AppUpdateCheckResult | null;
  checkingUpdate?: boolean;
  updateProgress?: { phase: string; progress?: number; message?: string } | null;
  onCheckUpdate?: (repo?: string) => void;
  onInstallUpdate?: () => void;
  notifPrefs?: AppNotificationPrefs;
  notifPermission?: AppNotificationPermission;
  unreadNotifCount?: number;
  onUpdateNotifPrefs?: (patch: Partial<AppNotificationPrefs>) => void;
  onRequestNotifPermission?: () => void;
  onTestNotification?: () => void;
  onOpenNotifCenter?: () => void;
  onReload: () => void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [copyingPairing, setCopyingPairing] = useState<'app' | 'web' | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [extHostInput, setExtHostInput] = useState<string | null>(null);
  const [extPortInput, setExtPortInput] = useState<string | null>(null);
  const [savingNet, setSavingNet] = useState(false);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [repoInput, setRepoInput] = useState(() => getConfiguredGithubRepo());
  const [autoUpdateOn, setAutoUpdateOn] = useState(() => getAutoUpdateEnabled());
  const appInfo = getInstalledAppVersion();

  // Webhook Modal
  const [hookModal, setHookModal] = useState(false);
  const [whName, setWhName] = useState('');
  const [whPlatform, setWhPlatform] = useState<WebhookPlatform>('discord');
  const [whUrl, setWhUrl] = useState('');
  const [whSecret, setWhSecret] = useState('');
  const [whEvents, setWhEvents] = useState<AgyEventType[]>([
    'conversation.created',
    'automation.saved',
    'mcp.updated',
    'test.ping',
  ]);

  // Command simulator
  const [cmdInput, setCmdInput] = useState('status');
  const [cmdResult, setCmdResult] = useState<CommandExecutionResult | null>(
    null,
  );
  const [runningCmd, setRunningCmd] = useState(false);

  const gw = data?.gateway;

  async function copyText(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1800);
      onToast('success', '클립보드에 복사했습니다.');
    } catch {
      onToast('error', '클립보드 복사에 실패했습니다.');
    }
  }

  async function handleRevealToken() {
    if (revealedToken) {
      setRevealedToken(null);
      return;
    }
    try {
      const res = await callTool<{ token: string }>(
        app,
        'app_reveal_gateway_token',
      );
      setRevealedToken(res.token);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRotateToken() {
    if (rotatingToken) return;
    try {
      setRotatingToken(true);
      const res = await callTool<{ token: string }>(
        app,
        'app_rotate_gateway_token',
      );
      setRevealedToken(res.token);
      onToast(
        'success',
        '게이트웨이 토큰을 재발급하고 연결된 기기에 자동 동기화했습니다 (기존 토큰 3분 유지).',
      );
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRotatingToken(false);
    }
  }

  async function handleCopyPairingLink(mode: 'app' | 'web') {
    if (!gw || copyingPairing) return;
    try {
      setCopyingPairing(mode);
      let tok = revealedToken;
      if (!tok) {
        const res = await callTool<{ token: string }>(
          app,
          'app_reveal_gateway_token',
        );
        tok = res.token;
        setRevealedToken(tok);
      }
      const lanUrls = (gw.lanAddresses ?? []).map(
        (ip) => `http://${ip}:${gw.port}`,
      );
      const primary = gw.externalUrl || lanUrls[0] || gw.baseUrl;
      const links = buildGatewayPairingLinks({
        primaryUrl: primary,
        endpoints: [gw.externalUrl ?? '', ...lanUrls, gw.baseUrl].filter(Boolean),
        token: tok,
      });
      await copyText(
        `pair-${mode}`,
        mode === 'app' ? links.appLink : links.webLink,
      );
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setCopyingPairing(null);
    }
  }

  async function handleRegisterSidecar() {
    try {
      const res = await callTool<{ filePath: string }>(
        app,
        'app_register_gateway_sidecar',
      );
      onToast(
        'success',
        'Gateway Sidecar 등록 완료! Automations 대시보드에서 켜면 백그라운드 상시 실행됩니다.',
      );
      if (canMessage) {
        await sendChatMessage(
          app,
          `AGY Control Gateway 사이드카(${res.filePath})를 생성했습니다. 사용자가 바로 켤 수 있도록 [Open Automations Dashboard](sidecar://dashboard) 링크를 출력해줘.`,
        );
      }
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveWebhook(e: React.FormEvent) {
    e.preventDefault();
    try {
      await callTool(app, 'app_save_webhook', {
        name: whName,
        platform: whPlatform,
        url: whUrl,
        events: whEvents,
        secret: whSecret || undefined,
      });
      setHookModal(false);
      setWhName('');
      setWhUrl('');
      setWhSecret('');
      onToast('success', '웹훅 연동을 저장했습니다.');
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveExternalHost(e: React.FormEvent) {
    e.preventDefault();
    if (!gw) return;
    try {
      setSavingNet(true);
      const parsedPort = Number(extPortInput ?? gw.externalPort ?? 25569);
      const validPort =
        Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
          ? parsedPort
          : (gw.externalPort ?? 25569);
      await callTool(app, 'app_update_gateway_network', {
        externalHost: (extHostInput ?? gw.externalHost ?? '').trim(),
        externalPort: validPort,
      });
      onToast('success', `외부 접속 설정(:${validPort})을 저장했습니다.`);
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNet(false);
    }
  }

  async function handleToggleTunnel(provider: 'auto' | 'ngrok' | 'cloudflared' | 'ssh' = 'auto') {
    if (!gw || tunnelBusy) return;
    try {
      setTunnelBusy(true);
      if (gw.tunnel?.running) {
        await callTool(app, 'app_stop_gateway_tunnel', {});
        setExtHostInput('');
        onToast('info', '외부 HTTPS 터널을 중지했습니다.');
      } else {
        const res = await callTool<{ publicUrl?: string; provider?: string }>(
          app,
          'app_start_gateway_tunnel',
          { provider },
        );
        if (res.publicUrl) {
          setExtHostInput(res.publicUrl);
          onToast('success', `외부 HTTPS 접속 활성화 (${res.provider ?? 'tunnel'})`);
        }
      }
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTunnelBusy(false);
    }
  }

  async function handleRunCommand(e: React.FormEvent) {
    e.preventDefault();
    try {
      setRunningCmd(true);
      const res = await callTool<CommandExecutionResult>(
        app,
        'app_execute_command',
        { command: cmdInput, source: 'ui-playground' },
      );
      setCmdResult(res);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRunningCmd(false);
    }
  }

  const sdkSnippet = gw
    ? `import { AgyControlClient } from './dist/sdk.mjs';

const agy = new AgyControlClient({
  baseUrl: '${gw.baseUrl}',
  token: process.env.AGY_GATEWAY_TOKEN,
});

const overview = await agy.getOverview();
const unsubscribe = agy.subscribeEvents((ev) => {
  console.log(ev.type, ev.summary);
});`
    : '';

  const discordWebhookLabel =
    whPlatform === 'discord'
      ? 'Discord Webhook URL'
      : whPlatform === 'slack'
        ? 'Slack Incoming Webhook URL'
        : 'HTTP Endpoint URL';

  return (
    <div className="list-stack" style={{ gap: 14 }}>
      <TecoPageHeader
        kicker="SYSTEM · NOTIFICATIONS · APK"
        title="연동 · 앱 업데이트"
        subtitle="Android APK 자동 업데이트 · API 게이트웨이 · Discord 웹훅"
        actions={
          <button className="btn btn-sm" onClick={onReload} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            새로고침
          </button>
        }
      />

      {/* Mobile & Web App Notifications Card */}
      {notifPrefs && onUpdateNotifPrefs && (
        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 10 }}>
            <div className="row" style={{ gap: 6 }}>
              <Bell size={15} />
              <strong>작업 · 시스템 푸시 알림</strong>
            </div>
            <span
              className={`pill ${
                notifPermission === 'granted'
                  ? 'pill-success'
                  : notifPermission === 'denied'
                    ? 'pill-danger'
                    : 'pill-warning'
              }`}
            >
              {notifPermission === 'granted'
                ? 'OS 권한 허용됨'
                : notifPermission === 'denied'
                  ? 'OS 권한 차단됨'
                  : notifPermission === 'unsupported'
                    ? '미지원 환경'
                    : '권한 요청 전'}
            </span>
          </div>

          <div className="list-stack" style={{ gap: 10 }}>
            <div className="v6-notif-summary-bar">
              <div className="v6-notif-summary-stats">
                <span className="v6-notif-summary-chip">
                  상태: <strong>{notifPrefs.enabled ? '수신 중' : '일시 중지'}</strong>
                </span>
                <span className="v6-notif-summary-chip">
                  상단 배너: <strong>{notifPrefs.inAppBanners ? 'ON' : 'OFF'}</strong>
                </span>
                <span className="v6-notif-summary-chip mono">
                  안 읽음 {unreadNotifCount ?? 0}건
                </span>
              </div>
            </div>

            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {notifPermission !== 'granted' && notifPermission !== 'unsupported' && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onRequestNotifPermission?.()}
                >
                  <Bell size={12} />
                  알림 권한 허용하기
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onTestNotification?.()}
              >
                <Send size={12} />
                테스트 알림 보내기
              </button>
              {onOpenNotifCenter && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={onOpenNotifCenter}
                >
                  알림 내역{unreadNotifCount ? ` (${unreadNotifCount})` : ''}
                </button>
              )}
              {isNativeAndroidNotifications() && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    if (!openOsNotificationSettings()) {
                      onToast('info', 'Android 알림 설정에서만 열 수 있습니다.');
                    }
                  }}
                >
                  OS 알림 설정
                </button>
              )}
            </div>

            <div className="v6-notif-groups">
              <div className="v6-notif-group">
                <div className="v6-notif-group-title">기본 설정</div>
                <ToggleSwitch
                  checked={notifPrefs.enabled}
                  label="앱 알림 전체 활성화"
                  hint="작업 완료, 대기열 및 시스템 알림 수신"
                  onChange={(v) => onUpdateNotifPrefs({ enabled: v })}
                />
              </div>

              <div className="v6-notif-group">
                <div className="v6-notif-group-title">수신 알림 유형</div>
                <ToggleSwitch
                  checked={notifPrefs.taskCompleted}
                  disabled={!notifPrefs.enabled}
                  label="작업 완료 · 응답 도착"
                  onChange={(v) => onUpdateNotifPrefs({ taskCompleted: v })}
                />
                <ToggleSwitch
                  checked={notifPrefs.queueUpdates}
                  disabled={!notifPrefs.enabled}
                  label="대기열 전송 · 실패 알림"
                  onChange={(v) => onUpdateNotifPrefs({ queueUpdates: v })}
                />
                <ToggleSwitch
                  checked={notifPrefs.accountAlerts}
                  disabled={!notifPrefs.enabled}
                  label="계정 인증 만료 · 할당량 20% 이하"
                  onChange={(v) => onUpdateNotifPrefs({ accountAlerts: v })}
                />
                <ToggleSwitch
                  checked={notifPrefs.systemAlerts}
                  disabled={!notifPrefs.enabled}
                  label="워커 · 앱 업데이트 알림"
                  onChange={(v) => onUpdateNotifPrefs({ systemAlerts: v })}
                />
              </div>

              <div className="v6-notif-group">
                <div className="v6-notif-group-title">인앱 배너 · 피드백</div>
                <ToggleSwitch
                  checked={notifPrefs.inAppBanners}
                  disabled={!notifPrefs.enabled}
                  label="인앱 상단 팝업 배너 표시"
                  hint="앱 사용 중 상단에 인터랙티브 알림 배너 표시"
                  onChange={(v) => onUpdateNotifPrefs({ inAppBanners: v })}
                />
                <ToggleSwitch
                  checked={notifPrefs.onlyWhenInactive}
                  disabled={!notifPrefs.enabled}
                  label="현재 보고 있는 대화는 배너 생략"
                  onChange={(v) => onUpdateNotifPrefs({ onlyWhenInactive: v })}
                />
                <ToggleSwitch
                  checked={notifPrefs.sound}
                  disabled={!notifPrefs.enabled}
                  label="알림 소리"
                  onChange={(v) => onUpdateNotifPrefs({ sound: v })}
                />
                <ToggleSwitch
                  checked={notifPrefs.vibrate}
                  disabled={!notifPrefs.enabled}
                  label="진동 햅틱"
                  onChange={(v) => onUpdateNotifPrefs({ vibrate: v })}
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Android APK & GitHub Auto-Update Card */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row" style={{ gap: 6 }}>
            <Smartphone size={15} />
            <strong>Android APK · GitHub 자동 업데이트</strong>
          </div>
          <span className="pill pill-info mono">
            v{appInfo.versionName} ({appInfo.isNativeAndroid ? 'Android APK' : 'Web/Desktop'})
          </span>
        </div>

        <div className="list-stack" style={{ gap: 8 }}>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <input
              className="input mono"
              style={{ flex: '1 1 180px', minWidth: 160 }}
              value={repoInput}
              onChange={(e) => setRepoInput(e.target.value)}
              placeholder="owner/repo (예: Jump2540/agy-control)"
            />
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                const saved = setConfiguredGithubRepo(repoInput);
                setRepoInput(saved);
                onToast('success', `GitHub 저장소 '${saved}'를 저장했습니다.`);
              }}
            >
              저장소 설정
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={checkingUpdate}
              onClick={() => {
                const saved = setConfiguredGithubRepo(repoInput);
                setRepoInput(saved);
                onCheckUpdate?.(saved);
              }}
            >
              <RefreshCw size={12} />
              {checkingUpdate ? '확인 중...' : '업데이트 확인'}
            </button>
          </div>

          <div className="v6-notif-group">
            <ToggleSwitch
              checked={autoUpdateOn}
              label="실행 시 GitHub Releases 자동 업데이트 확인"
              onChange={(checked) => {
                setAutoUpdateOn(checked);
                setAutoUpdateEnabled(checked);
              }}
            />
          </div>
          {gw && (
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <a
                className="btn btn-sm"
                href={`${gw.baseUrl}/download/latest.apk`}
                target="_blank"
                rel="noopener noreferrer"
                style={{ textDecoration: 'none' }}
              >
                <Download size={12} />
                로컬 서버 APK 다운로드
              </a>
            </div>
          )}

          {updateResult && (
            <div
              className={`notice ${
                updateResult.error
                  ? 'warning'
                  : updateResult.updateAvailable
                    ? 'info'
                    : ''
              }`}
            >
              {updateResult.error ? (
                <div>{updateResult.error}</div>
              ) : updateResult.updateAvailable ? (
                <div className="list-stack" style={{ gap: 6 }}>
                  <div className="item-title-row">
                    <strong>
                      새 버전 출시: v{updateResult.latestVersion} (현재 v{updateResult.currentVersion})
                    </strong>
                    {updateResult.apkAsset && (
                      <span className="pill mono">
                        {formatBytes(updateResult.apkAsset.size)}
                      </span>
                    )}
                  </div>
                  {updateResult.releaseNotes && (
                    <div className="muted" style={{ whiteSpace: 'pre-wrap' }}>
                      {updateResult.releaseNotes}
                    </div>
                  )}
                  <div className="row">
                    {updateResult.apkAsset && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={onInstallUpdate}
                      >
                        <Download size={12} />
                        {appInfo.isNativeAndroid
                          ? '지금 자동 다운로드 및 설치'
                          : 'APK 다운로드'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => openExternalReleasePage(updateResult.htmlUrl)}
                    >
                      GitHub Release 열기
                    </button>
                  </div>
                </div>
              ) : (
                <div>
                  최신 버전입니다 (v{updateResult.currentVersion} · {updateResult.repo}).
                </div>
              )}
            </div>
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
        </div>
      </div>

      {/* HTTP / SSE / Streamable MCP Gateway Card */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row" style={{ gap: 6 }}>
            <Globe size={15} />
            <strong>외부 API 게이트웨이 (REST · SSE · Streamable MCP)</strong>
          </div>
          <div className="row">
            <span
              className={`pill ${gw?.running ? 'pill-success' : 'pill-warning'}`}
            >
              <span className={`dot ${gw?.running ? 'green' : 'amber'}`} />
              {gw?.running ? '실행 중' : '대기 중 (미실행)'}
            </span>
          </div>
        </div>

        {gw ? (
          <div className="list-stack" style={{ gap: 10 }}>
            <div className="endpoint-stack">
              <CopyField label="Socket" value={`${gw.host}:${gw.port}`} />
              <CopyField
                label="Forward"
                value={`외부 :${gw.externalPort ?? 25569} → 내부 :${gw.port} / :${gw.externalPort ?? 25569}`}
              />
              <CopyField label="Web App" value={`${gw.baseUrl}/`} />
              <CopyField label="REST" value={`${gw.baseUrl}/api/v1`} />
              <CopyField label="SSE" value={gw.sseUrl} />
              <CopyField label="MCP" value={gw.mcpUrl} />
              {gw.lanAddresses &&
                gw.lanAddresses.map((ip) => (
                  <CopyField
                    key={ip}
                    label="LAN"
                    value={`http://${ip}:${gw.port}/`}
                  />
                ))}
              <CopyField
                label="외부"
                value={
                  gw.externalUrl
                    ? `${gw.externalUrl}/`
                    : `http://<공인IP 또는 도메인>:${gw.externalPort ?? 25569}/`
                }
              />
            </div>

            <form
              onSubmit={handleSaveExternalHost}
              className="row"
              style={{ gap: 6, flexWrap: 'wrap' }}
            >
              <input
                className="input mono"
                style={{ flex: '1 1 180px', minWidth: 160 }}
                value={extHostInput ?? gw.externalHost ?? ''}
                onChange={(e) => setExtHostInput(e.target.value)}
                placeholder="공인 IP 또는 DDNS 도메인 (예: 118.217.18.105)"
              />
              <input
                className="input mono"
                type="number"
                min={1}
                max={65535}
                style={{ width: 92 }}
                aria-label="외부 포트"
                value={extPortInput ?? String(gw.externalPort ?? 25569)}
                onChange={(e) => setExtPortInput(e.target.value)}
                placeholder="25569"
              />
              <button
                type="submit"
                className="btn btn-sm"
                disabled={savingNet}
              >
                {savingNet ? '저장 중...' : '외부 호스트·포트 저장'}
              </button>
              <button
                type="button"
                className={`btn btn-sm ${gw.tunnel?.running ? 'btn-danger' : 'btn-primary'}`}
                disabled={tunnelBusy}
                onClick={() => void handleToggleTunnel('auto')}
              >
                {tunnelBusy ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <Globe size={12} />
                )}
                {tunnelBusy
                  ? '터널 연결 중...'
                  : gw.tunnel?.running
                    ? `터널 중지 (${gw.tunnel.provider})`
                    : '외부 터널 켜기 (HTTPS)'}
              </button>
              {gw.externalUrl && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => copyText('ext-url', `${gw.externalUrl}/`)}
                >
                  <Copy size={12} />
                  외부 URL 복사
                </button>
              )}
            </form>

            {gw.tunnel?.running && gw.tunnel.publicUrl && (
              <div className="notice" style={{ padding: '8px 10px' }}>
                <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 12 }}>
                    <strong>HTTPS 터널 활성</strong> ({gw.tunnel.provider}) · 외부 4G/5G에서도 아래 링크로 즉시 접속됩니다.
                  </span>
                  <span className="pill pill-success">LIVE</span>
                </div>
              </div>
            )}

            <div
              className="row"
              style={{
                padding: '8px 10px',
                borderRadius: 8,
                background: 'var(--bg-primary)',
                border: '1px solid var(--border-secondary)',
                justifyContent: 'space-between',
              }}
            >
              <div className="row" style={{ minWidth: 0, flex: '1 1 180px' }}>
                <KeyRound size={13} style={{ flexShrink: 0 }} />
                <span className="muted" style={{ flexShrink: 0 }}>Bearer Token:</span>
                <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                  {revealedToken ?? gw.tokenPreview}
                </span>
              </div>
              <div className="row">
                <button className="btn btn-sm" onClick={handleRevealToken}>
                  {revealedToken ? <EyeOff size={12} /> : <Eye size={12} />}
                  {revealedToken ? '숨기기' : '토큰 보기'}
                </button>
                {revealedToken && (
                  <button
                    className="btn btn-sm"
                    onClick={() => copyText('token', revealedToken)}
                  >
                    {copiedKey === 'token' ? (
                      <Check size={12} />
                    ) : (
                      <Copy size={12} />
                    )}
                    복사
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={rotatingToken}
                  onClick={handleRotateToken}
                >
                  {rotatingToken && <Loader2 size={12} className="spin" />}
                  {rotatingToken ? '동기화 중...' : '재발급'}
                </button>
              </div>
            </div>

            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={Boolean(copyingPairing)}
                onClick={() => void handleCopyPairingLink('app')}
              >
                {copyingPairing === 'app' ? (
                  <Loader2 size={12} className="spin" />
                ) : copiedKey === 'pair-app' ? (
                  <Check size={12} />
                ) : (
                  <Link2 size={12} />
                )}
                {copiedKey === 'pair-app' ? '앱 링크 복사됨' : '모바일 1탭 동기화 링크'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(copyingPairing)}
                onClick={() => void handleCopyPairingLink('web')}
              >
                {copyingPairing === 'web' ? (
                  <Loader2 size={12} className="spin" />
                ) : copiedKey === 'pair-web' ? (
                  <Check size={12} />
                ) : (
                  <Link2 size={12} />
                )}
                {copiedKey === 'pair-web' ? '웹 링크 복사됨' : '웹 자동 연결 URL'}
              </button>
            </div>

            <CopyField
              label="실행 명령"
              value={`node "${gw.gatewayScriptPath}"`}
              actionSlot={
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={handleRegisterSidecar}
                >
                  <Terminal size={12} />
                  {gw.sidecarRegistered
                    ? gw.sidecarEnabled
                      ? 'Sidecar 활성'
                      : 'Sidecar 갱신'
                    : 'Sidecar 등록'}
                </button>
              }
            />
          </div>
        ) : (
          <div className="muted">게이트웨이 정보를 불러오는 중...</div>
        )}
      </div>

      {/* Webhooks (Discord / Slack / Custom App) */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row" style={{ gap: 6 }}>
            <Webhook size={15} />
            <strong>웹훅 알림 · Discord · Slack ({data?.webhooks.length ?? 0})</strong>
          </div>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => setHookModal(true)}
          >
            <Plus size={13} />웹훅 추가
          </button>
        </div>

        {!data || data.webhooks.length === 0 ? (
          <div className="empty-state">
            등록된 웹훅이 없습니다. Discord 채널 웹훅 URL을 추가해 실시간 알림을 받아보세요.
          </div>
        ) : (
          <div className="list-stack">
            {data.webhooks.map((w: WebhookSummary) => (
              <div
                key={w.id}
                className="item-card"
                style={{ background: 'var(--bg-primary)' }}
              >
                <div className="item-title-row">
                  <div>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="item-title">{w.name}</span>
                      <span className="pill pill-info">{w.platform}</span>
                      <span
                        className={`pill ${
                          w.enabled ? 'pill-success' : 'pill-warning'
                        }`}
                      >
                        {w.enabled ? '활성' : '중지'}
                      </span>
                      {w.hasSecret && <span className="pill">HMAC 서명</span>}
                    </div>
                    <div className="mono muted" style={{ marginTop: 3 }}>
                      {w.urlMasked}
                    </div>
                  </div>

                  <div className="row">
                    <button
                      className="btn btn-sm"
                      onClick={async () => {
                        try {
                          const res = await callTool<{
                            ok: boolean;
                            status?: number;
                            error?: string;
                          }>(app, 'app_test_webhook', { id: w.id });
                          onToast(
                            res.ok ? 'success' : 'error',
                            res.ok
                              ? `테스트 전송 성공 (HTTP ${res.status})`
                              : `전송 실패: ${res.error}`,
                          );
                          onReload();
                        } catch (err) {
                          onToast(
                            'error',
                            err instanceof Error ? err.message : String(err),
                          );
                        }
                      }}
                    >
                      <Send size={12} />
                      테스트
                    </button>
                    <button
                      className="btn btn-sm"
                      onClick={async () => {
                        await callTool(app, 'app_toggle_webhook', {
                          id: w.id,
                          enabled: !w.enabled,
                        });
                        onReload();
                      }}
                    >
                      {w.enabled ? '끄기' : '켜기'}
                    </button>
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={async () => {
                        await callTool(app, 'app_delete_webhook', { id: w.id });
                        onToast('success', '웹훅을 삭제했습니다.');
                        onReload();
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>

                <div className="row" style={{ fontSize: 11 }}>
                  {w.events.map((ev) => (
                    <span key={ev} className="pill mono">
                      {ev}
                    </span>
                  ))}
                  {w.lastSentAt && (
                    <span className="muted" style={{ marginLeft: 'auto', overflowWrap: 'anywhere' }}>
                      최근 전송: {formatRelativeTime(w.lastSentAt)} (
                      {w.lastError
                        ? `오류: ${w.lastError}`
                        : `HTTP ${w.lastStatus ?? 200}`}
                      )
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Unified Command Router Tester & SDK Snippets */}
      <div className="grid-two">
        <div className="card">
          <strong style={{ display: 'block', marginBottom: 6 }}>
            양방향 커맨드 라우터 테스트 (<span className="mono">!agy ...</span>)
          </strong>
          <p className="page-subtitle" style={{ marginBottom: 8 }}>
            Discord 봇이나 외부 앱에서 <span className="mono">/api/v1/commands</span>로 보내는 명령을 미리 검증합니다.
          </p>
          <form onSubmit={handleRunCommand} className="row" style={{ marginBottom: 8 }}>
            <input
              className="input mono"
              style={{ flex: '1 1 160px', minWidth: 160 }}
              value={cmdInput}
              onChange={(e) => setCmdInput(e.target.value)}
              placeholder="status | convs | skills | automations | run <prompt>"
            />
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={runningCmd}
            >
              실행
            </button>
          </form>
          <div className="row" style={{ marginBottom: 8 }}>
            {['status', 'usage', 'skills', 'plugins', 'automations', 'projects'].map(
              (preset) => (
                <button
                  key={preset}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setCmdInput(preset)}
                >
                  {preset}
                </button>
              ),
            )}
          </div>
          {cmdResult && (
            <pre className="code-block" style={{ maxHeight: 200 }}>
              {JSON.stringify(
                {
                  title: cmdResult.title,
                  summary: cmdResult.summary,
                  fields: cmdResult.fields,
                },
                null,
                2,
              )}
            </pre>
          )}
        </div>

        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 6 }}>
            <strong>자체 앱 / Discord 연동 코드 (SDK)</strong>
            <button
              className="btn btn-sm"
              onClick={() => copyText('sdk', sdkSnippet)}
            >
              <Copy size={12} />
              복사
            </button>
          </div>
          <pre className="code-block" style={{ maxHeight: 240 }}>
            {sdkSnippet}
          </pre>
          <div className="muted" style={{ fontSize: 11, marginTop: 8 }}>
            Discord 봇 전체 예제는 워크스페이스의{' '}
            <span className="mono">examples/discord-bot.mjs</span>에 준비되어 있습니다.
          </div>
        </div>
      </div>

      {/* Webhook Modal */}
      <Modal
        open={hookModal}
        title="외부 웹훅 연동 추가"
        onClose={() => setHookModal(false)}
      >
        <form onSubmit={handleSaveWebhook} className="form-grid">
          <div className="grid-two">
            <div>
              <label className="field-label">이름</label>
              <input
                className="input"
                placeholder="예: 내 디스코드 알림 채널"
                value={whName}
                onChange={(e) => setWhName(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="field-label">플랫폼</label>
              <select
                className="select"
                value={whPlatform}
                onChange={(e) =>
                  setWhPlatform(e.target.value as WebhookPlatform)
                }
              >
                <option value="discord">Discord Webhook</option>
                <option value="slack">Slack Incoming Webhook</option>
                <option value="generic">Generic JSON (자체 서버)</option>
              </select>
            </div>
          </div>
          <div>
            <label className="field-label">{discordWebhookLabel}</label>
            <input
              className="input mono"
              placeholder={
                whPlatform === 'discord'
                  ? 'https://discord.com/api/webhooks/...'
                  : 'https://...'
              }
              value={whUrl}
              onChange={(e) => setWhUrl(e.target.value)}
              required
            />
          </div>
          {whPlatform === 'generic' && (
            <div>
              <label className="field-label">
                HMAC-SHA256 서명 시크릿 (선택)
              </label>
              <input
                className="input mono"
                type="password"
                value={whSecret}
                onChange={(e) => setWhSecret(e.target.value)}
              />
            </div>
          )}
          <div>
            <label className="field-label">구독 이벤트</label>
            <div className="row">
              {(data?.supportedEvents ?? []).map((ev) => {
                const checked = whEvents.includes(ev);
                return (
                  <label
                    key={ev}
                    className="pill"
                    style={{ cursor: 'pointer' }}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setWhEvents((prev) =>
                          e.target.checked
                            ? [...prev, ev]
                            : prev.filter((x) => x !== ev),
                        )
                      }
                    />
                    <span className="mono">{ev}</span>
                  </label>
                );
              })}
            </div>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setHookModal(false)}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              저장
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
