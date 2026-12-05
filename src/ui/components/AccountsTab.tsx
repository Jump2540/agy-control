import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Edit3,
  ExternalLink,
  Globe,
  History,
  KeyRound,
  Link2,
  LogOut,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  UserCheck,
  Users,
  XCircle,
} from 'lucide-react';
import {
  formatQuotaCountdown,
  formatQuotaResetLocal,
  formatQuotaWindowLabel,
} from '../../shared/quota-utils.js';
import type {
  AccountIndependenceLevel,
  AccountPreferredSwitchMode,
  AccountProfile,
  AccountsSystemSnapshot,
  AuthFsmState,
  AuthMethodId,
  AuthSwitchSession,
  BrowserEngineType,
  ManagedWorkerRecord,
  RuntimeBrokerSnapshot,
  WorkerLifecycleSnapshot,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  addAccountProfile,
  callTool,
  cancelAccountSwitch,
  confirmAccountSwitch,
  deleteBrowserProfile,
  formatRelativeTime,
  launchAccountBrowserProfile,
  linkAccountBrowserProfile,
  recoverAccountSwitch,
  registerBrowserProfile,
  scanBrowserProfiles,
  startAccountSwitch,
  submitAccountSwitchCode,
  updateAccountAlias,
  verifyAccountSession,
} from '../api.js';
import { AccountWizardModal } from './AccountWizardModal.js';
import { RuntimeBrokerSection } from './RuntimeBrokerSection.js';
import { Modal } from './UiPrimitives.js';

const ALL_FSM_STATES: AuthFsmState[] = [
  'IDLE',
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
  'REAUTH_REQUIRED',
  'CONSENT_REQUIRED',
  'VERIFYING_ACCOUNT',
  'ACCOUNT_MISMATCH',
  'RECONNECTING',
  'REFRESHING_DATA',
  'REFRESHING_USAGE',
  'COMPLETED',
  'CANCELLED',
  'TIMEOUT',
  'FAILED',
  'RECOVERY_REQUIRED',
];

const TRANSIENT_STATES = new Set<AuthFsmState>([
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

function switchModeLabel(mode?: AccountPreferredSwitchMode | null): string {
  switch (mode) {
    case 'browser-auto':
      return '브라우저 자동 (프로필 지정)';
    case 'browser-semi-auto':
      return '브라우저 반자동 (선택·로그인)';
    case 'windows-worker':
      return '독립 Windows Worker (무개입)';
    case 'remote-worker':
      return '원격·VM Worker (무개입)';
    case 'api-key':
      return 'Gemini API Key (독립 프로세스)';
    case 'adc':
      return 'Vertex / ADC (독립 프로세스)';
    default:
      return '브라우저 반자동 (기본)';
  }
}

function browserSessionBadge(state?: AccountProfile['browserSessionState']) {
  if (state === 'active_session') {
    return <span className="pill pill-success">브라우저 세션 확인</span>;
  }
  if (state === 'reauth_needed') {
    return <span className="pill pill-danger">재인증 필요</span>;
  }
  if (state === 'unmapped') {
    return <span className="pill pill-warning">브라우저 미연결</span>;
  }
  return <span className="pill">브라우저 상태 미확인</span>;
}

function formatTimestampOrUnverified(iso: string | null): string {
  if (!iso) return '미확인';
  try {
    return `${formatRelativeTime(iso)} (${new Date(iso).toLocaleString('ko-KR', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })})`;
  } catch {
    return iso;
  }
}

function renderIndependenceBadge(level: AccountIndependenceLevel) {
  if (level === 'isolated-runtime-profile') {
    return (
      <span className="pill pill-success" title="환경 변수 기반 독립 ACP 프로세스 및 별도 저장소 사용 가능">
        <ShieldCheck size={11} />
        독립 런타임 (Env 격리)
      </span>
    );
  }
  if (level === 'storage-only-shared-auth') {
    return (
      <span
        className="pill pill-warning"
        title="저장소 경로(--gemini-dir/--app-data-dir)만 분리되며 Google OAuth 인증은 OS 키링을 통해 공유됩니다."
      >
        <ShieldAlert size={11} />
        저장소 분리 · OAuth 키링 공유
      </span>
    );
  }
  return <span className="pill">독립성 미확인</span>;
}

function fsmBadgeClass(state: AuthFsmState): string {
  if (state === 'COMPLETED') return 'pill-success';
  if (
    state === 'FAILED' ||
    state === 'RECOVERY_REQUIRED' ||
    state === 'TIMEOUT' ||
    state === 'ACCOUNT_MISMATCH' ||
    state === 'REAUTH_REQUIRED'
  ) {
    return 'pill-danger';
  }
  if (
    state === 'AWAITING_CONFIRMATION' ||
    state === 'AWAITING_USER_LOGIN' ||
    state === 'USER_ACTION_REQUIRED' ||
    state === 'CONSENT_REQUIRED' ||
    state === 'CANCELLED'
  ) {
    return 'pill-warning';
  }
  if (state === 'IDLE') return '';
  return 'pill-info';
}

export function AccountsTab({
  app,
  snapshot,
  runtimeSnapshot,
  workersSnapshot,
  loading,
  onRefreshSnapshot,
  onRefreshRuntimes,
  onRefreshWorkers,
  onAfterAccountMutation,
  onToast,
}: {
  app: AppOrBridge;
  snapshot: AccountsSystemSnapshot | null;
  runtimeSnapshot?: RuntimeBrokerSnapshot | null;
  workersSnapshot?: WorkerLifecycleSnapshot | null;
  loading: boolean;
  onRefreshSnapshot: (verifyLive?: boolean) => Promise<void> | void;
  onRefreshRuntimes?: (probeAll?: boolean) => Promise<void> | void;
  onRefreshWorkers?: (refreshDiag?: boolean) => Promise<void> | void;
  onAfterAccountMutation: () => Promise<void> | void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardResumeWorker, setWizardResumeWorker] = useState<ManagedWorkerRecord | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
  const [showFsmDetails, setShowFsmDetails] = useState(false);
  const [browserAddOpen, setBrowserAddOpen] = useState(false);
  const [oobCodeDraft, setOobCodeDraft] = useState('');

  // Add account modal fields
  const [newAlias, setNewAlias] = useState('');
  const [newAuthMethod, setNewAuthMethod] = useState<AuthMethodId>('oauth-personal');
  const [newExpectedEmail, setNewExpectedEmail] = useState('');
  const [newEnvVarRef, setNewEnvVarRef] = useState('GEMINI_API_KEY');
  const [newWorkspaceDir, setNewWorkspaceDir] = useState('');
  const [newIsolateStorage, setNewIsolateStorage] = useState(true);
  const [newSwitchMode, setNewSwitchMode] =
    useState<AccountPreferredSwitchMode>('browser-auto');
  const [newLinkedBrowserProfileId, setNewLinkedBrowserProfileId] = useState('');

  // Manual browser profile modal fields
  const [bpEngine, setBpEngine] = useState<BrowserEngineType>('chrome');
  const [bpDisplayName, setBpDisplayName] = useState('');
  const [bpProfileDir, setBpProfileDir] = useState('Profile 1');
  const [bpUserDataDir, setBpUserDataDir] = useState('');
  const [bpExecPath, setBpExecPath] = useState('');
  const [bpDetectedEmail, setBpDetectedEmail] = useState('');

  const fsm = snapshot?.fsm ?? null;
  const activeSession = snapshot?.activeSession ?? null;
  const accounts = snapshot?.accounts ?? [];
  const capabilities = snapshot?.capabilities ?? null;
  const isolatedRuntimes = snapshot?.isolatedRuntimes ?? [];
  const installedBrowsers = snapshot?.installedBrowsers ?? [];
  const browserProfiles = snapshot?.browserProfiles ?? [];
  const oauthCapabilities = snapshot?.oauthCapabilities ?? null;
  const switchHistory = snapshot?.switchHistory ?? [];

  // Poll FSM snapshot automatically while in a transient state
  useEffect(() => {
    if (!fsm || !TRANSIENT_STATES.has(fsm.state)) return;
    const timer = setInterval(() => {
      void onRefreshSnapshot(false);
    }, 1500);
    return () => clearInterval(timer);
  }, [fsm?.state, fsm?.updatedAt, onRefreshSnapshot]);

  async function runAction(label: string, fn: () => Promise<void>) {
    try {
      setBusyAction(label);
      await fn();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleVerifySessionAndUsage() {
    await runAction('verify', async () => {
      await verifyAccountSession(app, true);
      await onAfterAccountMutation();
      onToast('success', '현재 활성 계정 세션과 실시간 할당량을 재검증했습니다.');
    });
  }

  async function handleAddAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!newAlias.trim()) {
      onToast('error', '계정 별칭을 입력하세요.');
      return;
    }
    await runAction('add', async () => {
      await addAccountProfile(app, {
        alias: newAlias.trim(),
        authMethod: newAuthMethod,
        expectedEmail: newExpectedEmail.trim() || undefined,
        envVarRef:
          newAuthMethod === 'gemini-api-key' && newEnvVarRef.trim()
            ? newEnvVarRef.trim()
            : undefined,
        workspaceDir: newWorkspaceDir.trim() || undefined,
        isolateStorage: newIsolateStorage,
        preferredSwitchMode: newSwitchMode,
        linkedBrowserProfileId: newLinkedBrowserProfileId || null,
      });
      setAddOpen(false);
      setNewAlias('');
      setNewExpectedEmail('');
      setNewWorkspaceDir('');
      setNewLinkedBrowserProfileId('');
      await onRefreshSnapshot(true);
      onToast('success', '새 계정 프로필을 등록했습니다.');
    });
  }

  async function handleSaveAlias(accountId: string) {
    if (!aliasDraft.trim()) return;
    await runAction(`alias-${accountId}`, async () => {
      await updateAccountAlias(app, {
        accountId,
        alias: aliasDraft.trim(),
      });
      setEditingId(null);
      await onRefreshSnapshot(false);
      onToast('success', '계정 별칭을 수정했습니다.');
    });
  }

  async function handleDeleteAccount(accountId: string) {
    await runAction(`delete-${accountId}`, async () => {
      await callTool(app, 'app_delete_account', { accountId });
      setConfirmDeleteId(null);
      await onRefreshSnapshot(false);
      onToast('success', '계정 프로필과 격리 캐시를 삭제했습니다.');
    });
  }

  async function handleStartSwitch(
    operation: 'switch' | 'reauth' | 'logout' | 'add_oauth',
    acc?: AccountProfile,
  ) {
    await runAction(`switch-${operation}-${acc?.id ?? 'global'}`, async () => {
      const next = await startAccountSwitch(app, {
        operation,
        targetAccountId: acc?.id,
        authMethod: acc?.authMethod ?? 'oauth-personal',
        expectedEmail: acc?.email ?? undefined,
        switchMode: acc?.preferredSwitchMode,
        browserProfileId: acc?.linkedBrowserProfileId ?? undefined,
      });
      await onRefreshSnapshot(false);
      if (next.state === 'AWAITING_CONFIRMATION') {
        onToast('info', '실행 중인 작업 또는 로그아웃 확인이 필요합니다.');
      } else if (
        next.state === 'AWAITING_USER_LOGIN' ||
        next.state === 'CONSENT_REQUIRED' ||
        next.state === 'USER_ACTION_REQUIRED'
      ) {
        onToast(
          'info',
          next.authInstructions ||
            '브라우저에서 대상 Google 계정 확인 및 동의/로그인을 완료해 주세요.',
        );
      } else if (next.state === 'COMPLETED') {
        onToast('success', '계정 전환 및 상태 동기화를 완료했습니다.');
        await onAfterAccountMutation();
      } else if (next.state === 'FAILED' || next.state === 'RECOVERY_REQUIRED') {
        onToast('error', next.errorMessage || '계정 전환 중 오류가 발생했습니다.');
      }
    });
  }

  async function handleConfirmSwitch(ignoreConflicts = false) {
    await runAction('confirm', async () => {
      await confirmAccountSwitch(app, {
        sessionId: fsm?.id ?? undefined,
        ignoreConflicts,
      });
      await onAfterAccountMutation();
    });
  }

  async function handleCancelSwitch() {
    await runAction('cancel', async () => {
      await cancelAccountSwitch(app, fsm?.id ?? undefined);
      await onRefreshSnapshot(false);
      onToast('info', '계정 전환 작업을 취소했습니다.');
    });
  }

  async function handleRecoverSwitch(
    action: 'recheck' | 'accept_actual' | 'retry_auth' | 'reset',
  ) {
    await runAction(`recover-${action}`, async () => {
      const res = await recoverAccountSwitch(app, action);
      await onAfterAccountMutation();
      if (res.state === 'COMPLETED' || res.state === 'IDLE') {
        onToast('success', '계정 상태 복구가 완료되었습니다.');
      }
    });
  }

  async function handleScanBrowsers() {
    await runAction('scan-browsers', async () => {
      const res = await scanBrowserProfiles(app);
      await onRefreshSnapshot(false);
      onToast(
        'success',
        `브라우저 ${res.browsers.length}개 · 프로필 ${res.profiles.length}개를 감지했습니다.`,
      );
    });
  }

  async function handleRegisterBrowserProfile(e: React.FormEvent) {
    e.preventDefault();
    if (!bpDisplayName.trim() || !bpProfileDir.trim()) {
      onToast('error', '표시 이름과 프로필 디렉터리(예: Default, Profile 2)를 입력하세요.');
      return;
    }
    await runAction('reg-browser', async () => {
      await registerBrowserProfile(app, {
        engine: bpEngine,
        displayName: bpDisplayName.trim(),
        profileDirectory: bpProfileDir.trim(),
        userDataDir: bpUserDataDir.trim() || undefined,
        executablePath: bpExecPath.trim() || undefined,
        detectedEmail: bpDetectedEmail.trim() || undefined,
      });
      setBrowserAddOpen(false);
      setBpDisplayName('');
      setBpDetectedEmail('');
      await onRefreshSnapshot(false);
      onToast('success', '브라우저 프로필을 수동 등록했습니다.');
    });
  }

  async function handleDeleteBrowserProfile(profileId: string) {
    await runAction(`del-browser-${profileId}`, async () => {
      await deleteBrowserProfile(app, profileId);
      await onRefreshSnapshot(false);
      onToast('info', '브라우저 프로필 등록을 제거했습니다.');
    });
  }

  async function handleLinkBrowserAndMode(
    accountId: string,
    browserProfileId: string | null,
    preferredSwitchMode?: AccountPreferredSwitchMode,
  ) {
    await runAction(`link-browser-${accountId}`, async () => {
      await linkAccountBrowserProfile(app, {
        accountId,
        browserProfileId,
        preferredSwitchMode,
      });
      await onRefreshSnapshot(false);
      onToast('success', '계정의 브라우저 프로필 연결을 저장했습니다.');
    });
  }

  async function handleChangeSwitchMode(
    accountId: string,
    preferredSwitchMode: AccountPreferredSwitchMode,
  ) {
    await runAction(`mode-${accountId}`, async () => {
      await updateAccountAlias(app, {
        accountId,
        preferredSwitchMode,
      });
      await onRefreshSnapshot(false);
      onToast('success', `전환 모드를 '${switchModeLabel(preferredSwitchMode)}'로 변경했습니다.`);
    });
  }

  async function handleLaunchBrowser(accountId?: string, browserProfileId?: string) {
    await runAction(`launch-browser-${accountId ?? browserProfileId ?? 'target'}`, async () => {
      const res = await launchAccountBrowserProfile(app, { accountId, browserProfileId });
      onToast(res.launched ? 'success' : 'error', res.message);
    });
  }

  async function handleSubmitOobCode(e: React.FormEvent) {
    e.preventDefault();
    if (!oobCodeDraft.trim()) return;
    await runAction('submit-oob-code', async () => {
      await submitAccountSwitchCode(app, oobCodeDraft.trim());
      setOobCodeDraft('');
      await onRefreshSnapshot(false);
      onToast('success', '인증 코드/콜백 URL을 전달했습니다. 인증 검증을 기다립니다...');
    });
  }

  async function handleIsolatedRuntime(
    accountId: string,
    action: 'start' | 'stop' | 'status',
  ) {
    await runAction(`runtime-${accountId}-${action}`, async () => {
      await callTool(app, 'app_manage_isolated_runtime', { accountId, action });
      await onRefreshSnapshot(false);
      onToast(
        'success',
        action === 'start'
          ? '격리 ACP 런타임을 시작했습니다.'
          : action === 'stop'
            ? '격리 ACP 런타임을 중지했습니다.'
            : '격리 런타임 상태를 확인했습니다.',
      );
    });
  }

  if (!snapshot && loading) {
    return (
      <div className="empty-state">
        Antigravity 계정, 인증 인터페이스(CLI · ACP · Language Server) 상태를 점검하는 중...
      </div>
    );
  }

  const pctProgress = fsm
    ? Math.min(100, Math.max(0, Math.round((fsm.currentStep / Math.max(1, fsm.totalSteps)) * 100)))
    : 0;

  return (
    <div className="list-stack" style={{ gap: 14 }}>
      {/* Page Header */}
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="page-title">계정 관리 &amp; 전환 시스템</h1>
          <p className="page-subtitle">
            Runtime Broker 다중 독립 런타임(12단계 무개입 전환)과 Chrome/Edge 브라우저 프로필 연동 OAuth 오케스트레이터(17단계 · 27상태)를 함께 관리합니다.
          </p>
        </div>
        <div className="row account-header-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={Boolean(busyAction)}
            onClick={() => void handleVerifySessionAndUsage()}
          >
            <RefreshCw size={13} />
            세션·할당량 재검증
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={Boolean(busyAction)}
            onClick={() => setAddOpen(true)}
          >
            <Plus size={13} />
            로컬 프로필 추가
          </button>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={Boolean(busyAction)}
            onClick={() => {
              setWizardResumeWorker(null);
              setWizardOpen(true);
            }}
          >
            <KeyRound size={13} />
            + Google 계정 추가 (마법사)
          </button>
        </div>
      </div>

      {/* Independent Runtimes & 12-Step Zero-Interaction Auto-Switch Broker */}
      <RuntimeBrokerSection
        app={app}
        snapshot={runtimeSnapshot ?? null}
        workersSnapshot={workersSnapshot ?? null}
        loading={loading}
        onRefreshRuntimes={(probe) =>
          onRefreshRuntimes
            ? onRefreshRuntimes(probe)
            : onRefreshSnapshot(Boolean(probe))
        }
        onRefreshWorkers={onRefreshWorkers}
        onOpenWizard={(w) => {
          setWizardResumeWorker(w ?? null);
          setWizardOpen(true);
        }}
        onAfterRuntimeSwitch={onAfterAccountMutation}
        onToast={onToast}
      />

      {/* Active Session Card */}
      <div className="card account-active-card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row">
            <UserCheck size={16} />
            <strong>현재 활성 Google Antigravity 세션</strong>
            {activeSession?.hasValidAuth ? (
              <span className="pill pill-success">인증 유효</span>
            ) : activeSession?.expiredDetected ? (
              <span className="pill pill-danger">만료됨 / 재인증 필요</span>
            ) : activeSession?.lsConnected ? (
              <span className="pill pill-warning">미인증 상태</span>
            ) : (
              <span className="pill pill-warning">LS 미연결 (미확인)</span>
            )}
          </div>
          <div className="row">
            {activeSession?.checkedAt && (
              <span className="muted" style={{ fontSize: 11 }}>
                검증: {formatRelativeTime(activeSession.checkedAt)}
              </span>
            )}
          </div>
        </div>

        <div className="account-active-grid">
          <div className="account-kv">
            <span className="muted">활성 이메일</span>
            <strong className="mono">{activeSession?.email ?? '미확인'}</strong>
          </div>
          <div className="account-kv">
            <span className="muted">표시 이름 / 티어</span>
            <strong>
              {activeSession?.displayName ?? '미확인'} ·{' '}
              {activeSession?.userTierName ?? activeSession?.planName ?? '플랜 미확인'}
            </strong>
          </div>
          <div className="account-kv">
            <span className="muted">프롬프트 / 플로우 크레딧</span>
            <strong className="mono">
              {activeSession?.availablePromptCredits ?? '미확인'} /{' '}
              {activeSession?.availableFlowCredits ?? '미확인'}
            </strong>
          </div>
          <div className="account-kv">
            <span className="muted">조회 소스 · 권한 스코프</span>
            <strong>
              {activeSession?.source ?? 'none'} ·{' '}
              {activeSession?.grantedScopes.length ?? 0}개 스코프
            </strong>
          </div>
        </div>

        {activeSession?.error && (
          <div className="notice warning" style={{ marginTop: 10 }}>
            {activeSession.error}
          </div>
        )}

        <div className="notice" style={{ marginTop: 10, fontSize: 12 }}>
          <div>
            <strong>인증 공유 및 브라우저 연동 안내:</strong> Antigravity App · CLI · IDE · SDK는 OS 자격 증명 저장소(Keyring)를 통해 <strong>단일 OAuth 세션</strong>을 공유합니다. Chrome/Edge 프로필을 계정에 연결하면 대상 프로필 창을 자동 지정하여 계정 선택 단계를 최소화하며, 공식 <span className="mono">agy.exe</span> 제약(<span className="mono">prompt=consent</span> 고정)으로 동의/재인증이 필요할 때는 즉시 <span className="mono">CONSENT_REQUIRED / USER_ACTION_REQUIRED</span> 상태로 전환되어 안내합니다. 완전 무개입 전환은 <strong>Worker · API Key · ADC</strong>에서 지원됩니다.
          </div>
        </div>

        <div className="row" style={{ marginTop: 12, justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={Boolean(busyAction)}
            onClick={() => void handleStartSwitch('add_oauth')}
          >
            <KeyRound size={13} />
            다른 Google 계정으로 전환 / 로그인
          </button>
          <button
            type="button"
            className="btn btn-sm btn-danger"
            disabled={Boolean(busyAction)}
            onClick={() => void handleStartSwitch('logout')}
          >
            <LogOut size={13} />
            공식 로그아웃
          </button>
        </div>
      </div>

      {/* 27-State / 17-Step Browser & Worker Orchestrator FSM Card */}
      {fsm && (fsm.state !== 'IDLE' || showFsmDetails) && (
        <div className="card account-fsm-card">
          <div className="item-title-row" style={{ marginBottom: 8 }}>
            <div className="row">
              <RefreshCw
                size={15}
                className={TRANSIENT_STATES.has(fsm.state) ? 'spin-icon' : undefined}
              />
              <strong>계정 전환 오케스트레이터 (27상태 · 17단계)</strong>
              <span className={`pill ${fsmBadgeClass(fsm.state)}`}>
                {fsm.state}
              </span>
              {fsm.operation !== 'none' && (
                <span className="pill">{fsm.mode}</span>
              )}
              {fsm.switchModeUsed && (
                <span className="pill mono">{fsm.switchModeUsed}</span>
              )}
              {fsm.oauthFlow && (
                <span className="pill mono">{fsm.oauthFlow}</span>
              )}
            </div>
            <div className="row">
              <span className="mono muted" style={{ fontSize: 12 }}>
                단계 {fsm.currentStep} / {fsm.totalSteps}
              </span>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setShowFsmDetails((v) => !v)}
              >
                {showFsmDetails ? '로그 접기' : '전체 상태 보기'}
              </button>
            </div>
          </div>

          <div className="progress-track" style={{ marginBottom: 8 }}>
            <div
              className={`progress-fill ${
                fsm.state === 'FAILED' ||
                fsm.state === 'RECOVERY_REQUIRED' ||
                fsm.state === 'ACCOUNT_MISMATCH' ||
                fsm.state === 'REAUTH_REQUIRED'
                  ? 'danger'
                  : fsm.state === 'AWAITING_USER_LOGIN' ||
                      fsm.state === 'AWAITING_CONFIRMATION' ||
                      fsm.state === 'CONSENT_REQUIRED' ||
                      fsm.state === 'USER_ACTION_REQUIRED'
                    ? 'warn'
                    : ''
              }`}
              style={{ width: `${pctProgress}%` }}
            />
          </div>

          <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 8 }}>
            {fsm.stepLabel}
            {fsm.expectedEmail && (
              <span className="muted"> · 목표: {fsm.expectedEmail}</span>
            )}
            {fsm.browserProfileName && (
              <span className="muted">
                {' '}
                · 브라우저: {fsm.browserEngine ?? 'chrome'} / {fsm.browserProfileName}
              </span>
            )}
          </div>

          {fsm.autoFallbackToSemiAuto && fsm.autoFallbackReason && (
            <div className="notice" style={{ marginBottom: 8, fontSize: 12 }}>
              <AlertTriangle size={14} />
              <span>
                <strong>반자동 폴백:</strong> {fsm.autoFallbackReason}
              </span>
            </div>
          )}

          {/* Interactive AWAITING_CONFIRMATION */}
          {fsm.state === 'AWAITING_CONFIRMATION' && (
            <div className="notice warning" style={{ marginBottom: 10 }}>
              <div style={{ width: '100%' }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  사용자 확인 대기 중
                </div>
                <div style={{ fontSize: 12.5, marginBottom: 8 }}>
                  {fsm.conflicts?.confirmationReason ||
                    '공식 로그아웃 및 새 Google 계정 로그인 절차를 진행할지 확인해 주세요.'}
                </div>
                {fsm.conflicts?.runningConversations &&
                  fsm.conflicts.runningConversations.length > 0 && (
                    <div style={{ fontSize: 12, marginBottom: 8 }}>
                      실행 중인 대화:{' '}
                      {fsm.conflicts.runningConversations
                        .map((c) => c.title)
                        .join(', ')}
                    </div>
                  )}
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleConfirmSwitch(true)}
                  >
                    <CheckCircle2 size={13} />
                    상태 보존 후 전환 진행
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleCancelSwitch()}
                  >
                    <XCircle size={13} />
                    전환 취소
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Interactive AWAITING_USER_LOGIN / CONSENT_REQUIRED / USER_ACTION_REQUIRED / REAUTH_REQUIRED */}
          {(fsm.state === 'AWAITING_USER_LOGIN' ||
            fsm.state === 'CONSENT_REQUIRED' ||
            fsm.state === 'USER_ACTION_REQUIRED' ||
            fsm.state === 'REAUTH_REQUIRED') && (
            <div className="notice warning" style={{ marginBottom: 10 }}>
              <div style={{ width: '100%' }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  {fsm.state === 'CONSENT_REQUIRED'
                    ? 'Google 1회 동의(Continue) 클릭 대기 중'
                    : fsm.state === 'REAUTH_REQUIRED'
                      ? 'Google 재인증(비밀번호 / 2단계 인증) 필요'
                      : fsm.userActionKind === 'oob_code'
                        ? 'OOB 인증 코드 또는 리다이렉트 콜백 URL 입력 대기 중'
                        : '사용자 브라우저 인증 대기 중 (자동 완료 감지 활성)'}
                </div>
                <div style={{ fontSize: 12.5, marginBottom: 8 }}>
                  {fsm.authInstructions ||
                    '지정된 브라우저 프로필 창에서 대상 Google 계정 확인 및 동의(Continue)를 완료하세요.'}
                </div>
                {fsm.oauthUrlPreview && (
                  <div className="account-cmd-box mono" style={{ marginBottom: 8 }}>
                    OAuth URL: {fsm.oauthUrlPreview}
                  </div>
                )}
                {fsm.terminalLoginCommand && (
                  <div className="account-cmd-box mono" style={{ marginBottom: 8 }}>
                    {fsm.terminalLoginCommand}
                  </div>
                )}
                {fsm.oauthFlow === 'oob-login' && (
                  <form
                    className="row"
                    style={{ marginBottom: 8, gap: 6, flexWrap: 'wrap' }}
                    onSubmit={handleSubmitOobCode}
                  >
                    <input
                      className="input mono"
                      style={{ flex: '1 1 220px', minWidth: 0 }}
                      placeholder="브라우저 콜백 URL 또는 인증 코드 붙여넣기"
                      value={oobCodeDraft}
                      onChange={(e) => setOobCodeDraft(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="btn btn-sm btn-primary"
                      disabled={Boolean(busyAction) || !oobCodeDraft.trim()}
                    >
                      <Send size={12} />
                      코드 전달
                    </button>
                  </form>
                )}
                <div className="row" style={{ marginTop: 8, flexWrap: 'wrap', gap: 6 }}>
                  {(fsm.browserProfileId || fsm.targetAccountId) && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={Boolean(busyAction)}
                      onClick={() =>
                        void handleLaunchBrowser(
                          fsm.targetAccountId ?? undefined,
                          fsm.browserProfileId ?? undefined,
                        )
                      }
                    >
                      <ExternalLink size={13} />
                      대상 브라우저 열기
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleVerifySessionAndUsage()}
                  >
                    <RefreshCw size={13} />
                    동의·로그인 완료 후 지금 검증
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleCancelSwitch()}
                  >
                    <XCircle size={13} />
                    취소
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Error / Mismatch / Recovery Panel */}
          {(fsm.state === 'RECOVERY_REQUIRED' ||
            fsm.state === 'ACCOUNT_MISMATCH' ||
            fsm.state === 'FAILED' ||
            fsm.state === 'TIMEOUT') && (
            <div className="notice danger" style={{ marginBottom: 10 }}>
              <div style={{ width: '100%' }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  {fsm.errorCode}: {fsm.errorMessage || '전환 중 오류 발생'}
                </div>
                {fsm.actualVerifiedEmail && (
                  <div style={{ fontSize: 12, marginBottom: 4 }}>
                    실제 감지된 계정: <span className="mono">{fsm.actualVerifiedEmail}</span>
                  </div>
                )}
                {fsm.recoveryHint && (
                  <div style={{ fontSize: 12, marginBottom: 8 }}>
                    {fsm.recoveryHint}
                  </div>
                )}
                <div className="row">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleRecoverSwitch('recheck')}
                  >
                    현재 세션 재확인
                  </button>
                  {fsm.errorCode === 'ACCOUNT_MISMATCH' && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={Boolean(busyAction)}
                      onClick={() => void handleRecoverSwitch('accept_actual')}
                    >
                      실제 계정으로 확정
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleRecoverSwitch('retry_auth')}
                  >
                    인증 다시 시도
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleRecoverSwitch('reset')}
                  >
                    안전 초기화
                  </button>
                </div>
              </div>
            </div>
          )}

          {showFsmDetails && (
            <div className="list-stack" style={{ gap: 8, marginTop: 8 }}>
              <div className="fsm-state-grid">
                {ALL_FSM_STATES.map((st) => (
                  <span
                    key={st}
                    className={`pill mono ${
                      fsm.state === st ? fsmBadgeClass(st) || 'pill-info' : ''
                    }`}
                    style={{
                      opacity: fsm.state === st ? 1 : 0.55,
                      fontSize: 10,
                    }}
                  >
                    {st}
                  </span>
                ))}
              </div>
              {fsm.history.length > 0 && (
                <div className="list-stack" style={{ gap: 4 }}>
                  {fsm.history
                    .slice()
                    .reverse()
                    .slice(0, 8)
                    .map((h, i) => (
                      <div
                        key={`${h.timestamp}-${i}`}
                        className="row"
                        style={{
                          justifyContent: 'space-between',
                          fontSize: 11.5,
                        }}
                      >
                        <span className="mono">
                          [{h.stepNumber}/15] {h.fromState} → {h.toState}
                        </span>
                        <span className="muted" style={{ flex: 1 }}>
                          {h.message}
                        </span>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {fsm && fsm.state === 'IDLE' && !showFsmDetails && (
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setShowFsmDetails(true)}
          >
            전환 상태 머신(27상태 · 17단계) &amp; 이력 보기
          </button>
        </div>
      )}

      {/* Saved Accounts List */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row">
            <Users size={16} />
            <strong>등록된 계정 프로필 ({accounts.length})</strong>
          </div>
          <span className="muted" style={{ fontSize: 11.5 }}>
            각 계정의 할당량·사용 이력·캐시는 계정 ID별로 완전 분리 보관됩니다.
          </span>
        </div>

        {accounts.length === 0 ? (
          <div className="empty-state">
            아직 저장된 계정이 없습니다. 상단 &quot;세션·할당량 재검증&quot; 또는 &quot;프로필 추가&quot;로 등록하세요.
          </div>
        ) : (
          <div className="list-stack" style={{ gap: 10 }}>
            {accounts.map((acc) => {
              const isActive = acc.id === snapshot?.activeAccountId;
              const isIsolatedApi = acc.authMethod === 'gemini-api-key';
              const runningRt = isolatedRuntimes.find((r) => r.accountId === acc.id);
              const buckets = acc.quotaSnapshot?.groups.flatMap((g) => g.buckets) ?? [];

              return (
                <div
                  key={acc.id}
                  className={`list-item account-profile-card ${
                    isActive ? 'account-profile-active' : ''
                  }`}
                >
                  <div className="item-title-row">
                    <div className="row">
                      {editingId === acc.id ? (
                        <div className="row">
                          <input
                            className="input"
                            style={{ width: 170, padding: '4px 8px', fontSize: 13 }}
                            value={aliasDraft}
                            onChange={(e) => setAliasDraft(e.target.value)}
                          />
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={() => void handleSaveAlias(acc.id)}
                          >
                            저장
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setEditingId(null)}
                          >
                            취소
                          </button>
                        </div>
                      ) : (
                        <>
                          <strong>{acc.alias}</strong>
                          <button
                            type="button"
                            className="icon-btn"
                            title="별칭 수정"
                            onClick={() => {
                              setEditingId(acc.id);
                              setAliasDraft(acc.alias);
                            }}
                          >
                            <Edit3 size={13} />
                          </button>
                        </>
                      )}
                      {isActive && <span className="pill pill-success">활성 계정</span>}
                      <span className="pill mono">{acc.authMethod}</span>
                      {acc.preferredSwitchMode && (
                        <span className="pill pill-info">
                          {acc.preferredSwitchMode}
                        </span>
                      )}
                      {browserSessionBadge(acc.browserSessionState)}
                      {acc.browserAutoSwitchSupported ? (
                        <span className="pill pill-success">브라우저 프로필 준비</span>
                      ) : null}
                      {renderIndependenceBadge(acc.independenceLevel)}
                    </div>

                    <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                      {acc.linkedBrowserProfileId && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={Boolean(busyAction)}
                          title="연결된 Chrome/Edge 프로필 창 열기"
                          onClick={() =>
                            void handleLaunchBrowser(acc.id, acc.linkedBrowserProfileId ?? undefined)
                          }
                        >
                          <ExternalLink size={12} />
                          브라우저 열기
                        </button>
                      )}
                      {isIsolatedApi ? (
                        runningRt?.status === 'running' ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleIsolatedRuntime(acc.id, 'stop')}
                          >
                            <Square size={12} />
                            격리 런타임 중지 (PID {runningRt.pid})
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleIsolatedRuntime(acc.id, 'start')}
                          >
                            <Play size={12} />
                            독립 런타임 시작
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={Boolean(busyAction)}
                          onClick={() =>
                            void handleStartSwitch(isActive ? 'reauth' : 'switch', acc)
                          }
                        >
                          <KeyRound size={12} />
                          {isActive ? '재인증' : '이 계정으로 전환'}
                        </button>
                      )}

                      {confirmDeleteId === acc.id ? (
                        <div className="row">
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleDeleteAccount(acc.id)}
                          >
                            삭제 확정
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            취소
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          title="프로필 삭제"
                          onClick={() => setConfirmDeleteId(acc.id)}
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Metadata */}
                  <div className="account-meta-grid">
                    <div>
                      <span className="muted">이메일: </span>
                      <span className="mono">{acc.email ?? '미확인'}</span>
                    </div>
                    <div>
                      <span className="muted">티어/플랜: </span>
                      <span>{acc.userTierName ?? acc.planName ?? '미확인'}</span>
                    </div>
                    <div>
                      <span className="muted">마지막 로그인: </span>
                      <span>{formatTimestampOrUnverified(acc.lastLoginAt)}</span>
                    </div>
                    <div>
                      <span className="muted">마지막 인증 성공: </span>
                      <span>
                        {formatTimestampOrUnverified(
                          acc.lastAuthSuccessAt ?? acc.lastVerifiedAt ?? acc.lastUsedAt,
                        )}
                      </span>
                    </div>
                  </div>

                  {/* Per-Account Preferred Switch Mode & Browser Profile Selector */}
                  <div className="account-binding-row">
                    <div className="account-binding-field">
                      <label className="muted" style={{ fontSize: 11 }}>
                        선호 전환 방식
                      </label>
                      <select
                        className="select select-sm"
                        value={acc.preferredSwitchMode ?? 'browser-semi-auto'}
                        disabled={Boolean(busyAction)}
                        onChange={(e) =>
                          void handleChangeSwitchMode(
                            acc.id,
                            e.target.value as AccountPreferredSwitchMode,
                          )
                        }
                      >
                        <option value="browser-auto">브라우저 자동 (연동 프로필)</option>
                        <option value="browser-semi-auto">브라우저 반자동 (선택/로그인)</option>
                        <option value="windows-worker">독립 Windows Worker</option>
                        <option value="remote-worker">원격/VM Worker</option>
                        <option value="api-key">Gemini API Key</option>
                        <option value="adc">Vertex / ADC</option>
                      </select>
                    </div>
                    <div className="account-binding-field">
                      <label className="muted" style={{ fontSize: 11 }}>
                        연결 Chrome / Edge 프로필
                      </label>
                      <select
                        className="select select-sm"
                        value={acc.linkedBrowserProfileId ?? ''}
                        disabled={Boolean(busyAction)}
                        onChange={(e) =>
                          void handleLinkBrowserAndMode(
                            acc.id,
                            e.target.value ? e.target.value : null,
                            e.target.value ? 'browser-auto' : undefined,
                          )
                        }
                      >
                        <option value="">미연결 (수동 브라우저 선택)</option>
                        {browserProfiles.map((bp) => (
                          <option key={bp.id} value={bp.id}>
                            [{bp.engine}] {bp.displayName} (
                            {bp.detectedEmail ?? bp.profileDirectory})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {acc.browserAutoSwitchNote && (
                    <div className="muted" style={{ fontSize: 11.5 }}>
                      <Link2 size={11} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                      {acc.browserAutoSwitchNote}
                    </div>
                  )}

                  {/* Isolated Storage / Env Info */}
                  {(acc.envVarRef || acc.isolatedPaths) && (
                    <div className="muted mono" style={{ fontSize: 11, marginTop: 4 }}>
                      {acc.envVarRef && <span>ENV 참조: ${acc.envVarRef} · </span>}
                      {acc.isolatedPaths && (
                        <span>격리 데이터 경로: {acc.isolatedPaths.appDataDir}</span>
                      )}
                    </div>
                  )}

                  {/* Per-Account Quota + Cache Freshness */}
                  <div className="account-quota-strip">
                    <div className="row" style={{ gap: 6, marginBottom: 4 }}>
                      <Clock size={12} className="muted" />
                      <span style={{ fontSize: 12, fontWeight: 500 }}>
                        할당량 스냅샷
                      </span>
                      <span
                        className={`pill ${
                          isActive && !acc.quotaSnapshot?.stale
                            ? 'pill-success'
                            : 'pill-warning'
                        }`}
                      >
                        {isActive && !acc.quotaSnapshot?.stale
                          ? '실시간 검증 데이터'
                          : acc.quotaSnapshot
                            ? '비활성 계정 마지막 캐시'
                            : '미확인'}
                      </span>
                      {acc.quotaSnapshot?.fetchedAt && (
                        <span className="muted" style={{ fontSize: 11 }}>
                          기록: {formatRelativeTime(acc.quotaSnapshot.fetchedAt)}
                        </span>
                      )}
                    </div>

                    {buckets.length > 0 || acc.modelQuotas.length > 0 ? (
                      <div className="row">
                        {buckets.map((b) => (
                          <span key={b.id} className="pill mono">
                            {formatQuotaWindowLabel(b)}: {b.remainingPercent}% (
                            {formatQuotaCountdown(b.resetTime)} ·{' '}
                            {formatQuotaResetLocal(b.resetTime)})
                          </span>
                        ))}
                        {acc.modelQuotas.slice(0, 4).map((m) => (
                          <span key={m.modelId} className="pill mono">
                            {m.label}:{' '}
                            {m.remainingPercent !== null
                              ? `${m.remainingPercent}%`
                              : '미확인'}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <div className="muted" style={{ fontSize: 12 }}>
                        이 계정의 사용량/할당량 이력이 아직 없습니다 (미확인).
                      </div>
                    )}

                    {acc.usageHistory.length > 0 && (
                      <div style={{ marginTop: 6 }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() =>
                            setExpandedHistoryId((cur) =>
                              cur === acc.id ? null : acc.id,
                            )
                          }
                        >
                          사용량 변화 이력 ({acc.usageHistory.length}건)
                        </button>
                        {expandedHistoryId === acc.id && (
                          <div className="list-stack" style={{ gap: 4, marginTop: 6 }}>
                            {acc.usageHistory
                              .slice()
                              .reverse()
                              .slice(0, 6)
                              .map((h, i) => (
                                <div
                                  key={`${h.recordedAt}-${i}`}
                                  className="row"
                                  style={{ fontSize: 11 }}
                                >
                                  <span className="mono muted">
                                    {new Date(h.recordedAt).toLocaleString('ko-KR')}
                                  </span>
                                  <span className="pill">{h.source}</span>
                                  {h.buckets.map((b) => (
                                    <span key={b.id} className="mono">
                                      {formatQuotaWindowLabel(b)} {b.remainingPercent}%
                                    </span>
                                  ))}
                                </div>
                              ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Browser Profile Manager Card */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row">
            <Globe size={16} />
            <strong>브라우저 프로필 관리자 (Chrome / Edge 연동 · {browserProfiles.length})</strong>
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(busyAction)}
              onClick={() => void handleScanBrowsers()}
            >
              <RefreshCw size={12} />
              프로필 스캔
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={Boolean(busyAction)}
              onClick={() => setBrowserAddOpen(true)}
            >
              <Plus size={12} />
              수동 등록
            </button>
          </div>
        </div>

        <div className="row" style={{ marginBottom: 10, gap: 6, flexWrap: 'wrap' }}>
          {installedBrowsers.length === 0 ? (
            <span className="muted" style={{ fontSize: 12 }}>
              감지된 Chrome/Edge 실행 파일 정보가 없습니다. &quot;프로필 스캔&quot;을 실행하세요.
            </span>
          ) : (
            installedBrowsers.map((b) => (
              <span
                key={`${b.engine}-${b.executablePath}`}
                className={`pill ${b.exists ? 'pill-info' : 'pill-danger'}`}
                title={b.executablePath}
              >
                {b.displayName} {b.isOsDefaultHttpsHandler ? '· OS 기본 브라우저' : ''}
              </span>
            ))
          )}
        </div>

        <div className="notice" style={{ fontSize: 11.5, marginBottom: 10 }}>
          <span>
            Chrome/Edge <span className="mono">Local State</span>의 비비밀 메타데이터(프로필 이름·표시 이메일)만 읽어 계정과 연결하며, 쿠키·비밀번호·토큰은 절대 추출하지 않습니다.
          </span>
        </div>

        {browserProfiles.length === 0 ? (
          <div className="empty-state">
            등록된 브라우저 프로필이 없습니다. &quot;프로필 스캔&quot;을 눌러 Chrome/Edge 프로필을 불러오세요.
          </div>
        ) : (
          <div className="browser-profile-grid">
            {browserProfiles.map((bp) => {
              const linkedAcc = accounts.find((a) => a.id === bp.linkedAccountId);
              return (
                <div key={bp.id} className="browser-profile-item">
                  <div className="item-title-row" style={{ marginBottom: 4 }}>
                    <div className="row" style={{ gap: 6, minWidth: 0 }}>
                      <span className="pill mono">{bp.engine}</span>
                      <strong style={{ fontSize: 12.5 }}>{bp.displayName}</strong>
                      {bp.isDefaultOsBrowserProfile && (
                        <span className="pill pill-info">기본 핸들러</span>
                      )}
                      {!bp.profileExists && (
                        <span className="pill pill-danger">경로 없음</span>
                      )}
                    </div>
                    <div className="row" style={{ gap: 4 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={Boolean(busyAction) || !bp.profileExists}
                        onClick={() => void handleLaunchBrowser(undefined, bp.id)}
                      >
                        <ExternalLink size={11} />
                        열기
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        title="등록 제거"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handleDeleteBrowserProfile(bp.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                  <div className="muted mono" style={{ fontSize: 11 }}>
                    디렉터리: {bp.profileDirectory} · 이메일: {bp.detectedEmail ?? '미감지'}
                  </div>
                  <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>
                    연결 계정: <strong>{linkedAcc ? linkedAcc.alias : '미연결'}</strong> · 최근 성공:{' '}
                    {formatTimestampOrUnverified(bp.lastAuthSuccessAt)}
                  </div>
                  {bp.lastAuthError && (
                    <div style={{ fontSize: 11, color: 'var(--fg-danger)', marginTop: 2 }}>
                      최근 오류: {bp.lastAuthError}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Browser Switch History */}
      {switchHistory.length > 0 && (
        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 10 }}>
            <div className="row">
              <History size={16} />
              <strong>계정 전환 실행 이력 ({switchHistory.length})</strong>
            </div>
            <span className="muted" style={{ fontSize: 11.5 }}>
              모드 · OAuth 경로 · 사용자 개입 여부 · 소요 시간 기록
            </span>
          </div>
          <div className="list-stack" style={{ gap: 6 }}>
            {switchHistory.slice(0, 8).map((entry) => (
              <div key={entry.id} className="list-item" style={{ padding: '8px 10px' }}>
                <div className="item-title-row">
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <span className={`pill ${entry.ok ? 'pill-success' : 'pill-danger'}`}>
                      {entry.ok ? '성공' : entry.errorCode}
                    </span>
                    <span className="mono" style={{ fontSize: 12 }}>
                      {entry.targetEmail ?? entry.targetAccountId ?? '미지정'} →{' '}
                      {entry.actualEmail ?? '미확인'}
                    </span>
                    <span className="pill mono">{entry.modeUsed}</span>
                    <span className="pill">{entry.oauthFlow}</span>
                    {entry.userActionRequired && (
                      <span className="pill pill-warning">사용자 인증/동의 포함</span>
                    )}
                  </div>
                  <span className="muted mono" style={{ fontSize: 11 }}>
                    {entry.durationMs}ms · {formatRelativeTime(entry.completedAt)}
                  </span>
                </div>
                {(entry.userActionReason || entry.errorMessage) && (
                  <div className="muted" style={{ fontSize: 11.5, marginTop: 4 }}>
                    {entry.errorMessage ?? entry.userActionReason}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Capabilities Investigation Matrix & OAuth Technical Boundary */}
      {capabilities && (
        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 10 }}>
            <div className="row">
              <Cpu size={16} />
              <strong>공식 인터페이스 · OAuth 경계 &amp; 프로필 독립성 검증 결과</strong>
            </div>
            <span className="muted mono" style={{ fontSize: 11 }}>
              CLI {capabilities.agyVersion ?? '미확인'} · ACP{' '}
              {capabilities.acpSupported ? '지원' : '미지원'}
            </span>
          </div>

          <div className="row" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 6 }}>
            <span
              className={`pill ${
                capabilities.acpAuthLogout ? 'pill-success' : 'pill-warning'
              }`}
            >
              ACP auth.logout: {capabilities.acpAuthLogout ? '지원' : '미지원'}
            </span>
            <span
              className={`pill ${
                capabilities.lsUserStatusAvailable ? 'pill-success' : 'pill-warning'
              }`}
            >
              LS GetUserStatus: {capabilities.lsUserStatusAvailable ? '사용 가능' : '미확인'}
            </span>
            <span
              className={`pill ${
                capabilities.storageIsolationSupported ? 'pill-success' : 'pill-warning'
              }`}
            >
              저장소 경로 격리: {capabilities.storageIsolationSupported ? '검증됨' : '미확인'}
            </span>
            <span
              className={`pill ${
                capabilities.isolatedApiKeyProfileSupported ? 'pill-success' : 'pill-warning'
              }`}
            >
              API Key 독립 프로세스:{' '}
              {capabilities.isolatedApiKeyProfileSupported ? '지원' : '미확인'}
            </span>
            <span className="pill pill-warning">
              OAuth 키링 공유: {capabilities.keyringSharedAcrossProfiles ? '예 (공식 구조)' : '아니오'}
            </span>
            {oauthCapabilities && (
              <>
                <span className="pill pill-info">
                  OOB URL 추출: {oauthCapabilities.oobUrlExtractionSupported ? '검증됨' : '미지원'}
                </span>
                <span className="pill pill-warning">
                  agy prompt=consent 고정: {oauthCapabilities.hardcodedPromptConsent ? '예' : '아니오'}
                </span>
                <span className="pill pill-warning">
                  agy login_hint/prompt=none:{' '}
                  {oauthCapabilities.supportsLoginHintInAgyCli ||
                  oauthCapabilities.supportsPromptNoneInAgyCli
                    ? '지원'
                    : '미지원'}
                </span>
              </>
            )}
          </div>

          {oauthCapabilities && (
            <div className="list-stack" style={{ gap: 8, marginBottom: 10, fontSize: 12 }}>
              <div className="notice" style={{ fontSize: 12 }}>
                <span>
                  <strong>실증 요약 ({oauthCapabilities.osDefaultHttpsProgId ?? 'Windows HTTPS'}):</strong>{' '}
                  {oauthCapabilities.technicalFinding}
                </span>
              </div>
              <div className="oauth-boundary-grid">
                <div className="oauth-boundary-box">
                  <strong style={{ fontSize: 12, color: 'var(--fg-success)' }}>
                    자동 전환 충족 조건
                  </strong>
                  <ul className="oauth-boundary-list">
                    {oauthCapabilities.autoSwitchConditions.map((c, idx) => (
                      <li key={idx}>{c}</li>
                    ))}
                  </ul>
                </div>
                <div className="oauth-boundary-box">
                  <strong style={{ fontSize: 12, color: 'var(--fg-warning)' }}>
                    사용자 직접 인증이 필요한 조건
                  </strong>
                  <ul className="oauth-boundary-list">
                    {oauthCapabilities.manualInteractionConditions.map((c, idx) => (
                      <li key={idx}>{c}</li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          )}

          {capabilities.unsupportedCapabilities.length > 0 && (
            <div className="list-stack" style={{ gap: 4, fontSize: 12 }}>
              <strong style={{ fontSize: 12.5 }}>공식 미지원 / 제약 사항:</strong>
              {capabilities.unsupportedCapabilities.map((item, idx) => (
                <div key={idx} className="muted row" style={{ alignItems: 'flex-start' }}>
                  <AlertTriangle size={12} style={{ marginTop: 2, flexShrink: 0 }} />
                  <span>{item}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Add Account Modal */}
      {addOpen && (
        <Modal open={addOpen} title="새 계정 / 런타임 프로필 추가" onClose={() => setAddOpen(false)}>
          <form className="list-stack" style={{ gap: 12 }} onSubmit={handleAddAccount}>
            <div className="notice" style={{ fontSize: 12 }}>
              보안 정책상 OAuth 토큰·비밀번호·인증 코드·실제 API 키 문자열은 절대 입력받거나 저장하지 않습니다. API Key 방식은 환경 변수 이름(예: <span className="mono">GEMINI_API_KEY</span>)만 참조합니다.
            </div>

            <div className="field">
              <label className="label">프로필 별칭 *</label>
              <input
                className="input"
                placeholder="예: 개인 구글 계정, 회사 Workspace, Gemini API 격리"
                value={newAlias}
                onChange={(e) => setNewAlias(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label className="label">공식 인증 방식</label>
              <select
                className="select"
                value={newAuthMethod}
                onChange={(e) => setNewAuthMethod(e.target.value as AuthMethodId)}
              >
                <option value="oauth-personal">Google OAuth (개인 계정 · 키링 공유 + 전환 재인증)</option>
                <option value="oauth-business">Google OAuth (Workspace / Enterprise · 키링 공유)</option>
                <option value="gemini-api-key">Gemini API Key (환경 변수 참조 · 완전 독립 프로세스)</option>
                <option value="agent-platform">Antigravity Agent Platform API</option>
                <option value="terminal-login">CLI 대화형 터미널 로그인 (--login)</option>
              </select>
            </div>

            {newAuthMethod !== 'gemini-api-key' ? (
              <div className="field">
                <label className="label">예상 Google 이메일 (선택 · 불일치 검증용)</label>
                <input
                  className="input"
                  type="email"
                  placeholder="user@gmail.com"
                  value={newExpectedEmail}
                  onChange={(e) => setNewExpectedEmail(e.target.value)}
                />
              </div>
            ) : (
              <div className="field">
                <label className="label">API 키 환경 변수 이름 (값 아님)</label>
                <input
                  className="input mono"
                  placeholder="GEMINI_API_KEY"
                  value={newEnvVarRef}
                  onChange={(e) => setNewEnvVarRef(e.target.value)}
                />
              </div>
            )}

            <div className="field">
              <label className="label">작업 공간 디렉터리 (선택)</label>
              <input
                className="input mono"
                placeholder="비워두면 기본 워크스페이스 사용"
                value={newWorkspaceDir}
                onChange={(e) => setNewWorkspaceDir(e.target.value)}
              />
            </div>

            <div className="field">
              <label className="label">선호 전환 방식</label>
              <select
                className="select"
                value={newSwitchMode}
                onChange={(e) => setNewSwitchMode(e.target.value as AccountPreferredSwitchMode)}
              >
                <option value="browser-auto">브라우저 연동 자동 (Chrome/Edge 프로필 지정)</option>
                <option value="browser-semi-auto">브라우저 반자동 (선택 · 로그인 대기)</option>
                <option value="windows-worker">독립 Windows Worker (무개입 전환)</option>
                <option value="remote-worker">원격 · VM Worker (무개입 전환)</option>
                <option value="api-key">Gemini API Key (완전 독립 프로세스)</option>
                <option value="adc">Vertex / ADC (완전 독립 프로세스)</option>
              </select>
            </div>

            {newAuthMethod !== 'gemini-api-key' && (
              <div className="field">
                <label className="label">연결할 브라우저 프로필 (선택)</label>
                <select
                  className="select"
                  value={newLinkedBrowserProfileId}
                  onChange={(e) => setNewLinkedBrowserProfileId(e.target.value)}
                >
                  <option value="">미연결</option>
                  {browserProfiles.map((bp) => (
                    <option key={bp.id} value={bp.id}>
                      [{bp.engine}] {bp.displayName} ({bp.detectedEmail ?? bp.profileDirectory})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <label className="row" style={{ fontSize: 13, alignItems: 'flex-start', flexWrap: 'nowrap', gap: 8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={newIsolateStorage}
                onChange={(e) => setNewIsolateStorage(e.target.checked)}
                style={{ width: 16, height: 16, marginTop: 2, flexShrink: 0 }}
              />
              <span>계정별 대화·설정·로그 저장소 디렉터리(--gemini-dir / --app-data-dir) 분리</span>
            </label>

            <div className="row" style={{ justifyContent: 'flex-end', marginTop: 4 }}>
              <button
                type="button"
                className="btn"
                onClick={() => setAddOpen(false)}
              >
                취소
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={Boolean(busyAction)}
              >
                프로필 등록
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Manual Browser Profile Registration Modal */}
      {browserAddOpen && (
        <Modal
          open={browserAddOpen}
          title="Chrome / Edge 브라우저 프로필 수동 등록"
          onClose={() => setBrowserAddOpen(false)}
        >
          <form className="list-stack" style={{ gap: 12 }} onSubmit={handleRegisterBrowserProfile}>
            <div className="field">
              <label className="label">브라우저 엔진</label>
              <select
                className="select"
                value={bpEngine}
                onChange={(e) => setBpEngine(e.target.value as BrowserEngineType)}
              >
                <option value="chrome">Google Chrome</option>
                <option value="edge">Microsoft Edge</option>
                <option value="other">기타 Chromium 계열</option>
              </select>
            </div>
            <div className="field">
              <label className="label">프로필 표시 이름</label>
              <input
                className="input"
                placeholder="예: Chrome Work / 보조 계정"
                value={bpDisplayName}
                onChange={(e) => setBpDisplayName(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label className="label">프로필 디렉터리 (--profile-directory)</label>
              <input
                className="input mono"
                placeholder="Default 또는 Profile 2"
                value={bpProfileDir}
                onChange={(e) => setBpProfileDir(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label className="label">감지/예상 Google 이메일 (선택)</label>
              <input
                className="input"
                type="email"
                placeholder="account@gmail.com"
                value={bpDetectedEmail}
                onChange={(e) => setBpDetectedEmail(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="label">User Data 디렉터리 (선택 · 비우면 기본 경로)</label>
              <input
                className="input mono"
                placeholder="C:\Users\...\Google\Chrome\User Data"
                value={bpUserDataDir}
                onChange={(e) => setBpUserDataDir(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="label">브라우저 실행 파일 경로 (선택)</label>
              <input
                className="input mono"
                placeholder="C:\Program Files\Google\Chrome\Application\chrome.exe"
                value={bpExecPath}
                onChange={(e) => setBpExecPath(e.target.value)}
              />
            </div>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn"
                onClick={() => setBrowserAddOpen(false)}
              >
                취소
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={Boolean(busyAction)}
              >
                브라우저 프로필 등록
              </button>
            </div>
          </form>
        </Modal>
      )}

      <AccountWizardModal
        app={app}
        open={wizardOpen}
        initialDiagnostics={workersSnapshot?.diagnostics ?? null}
        resumeWorker={wizardResumeWorker}
        onClose={() => {
          setWizardOpen(false);
          setWizardResumeWorker(null);
        }}
        onCompleted={async () => {
          await onAfterAccountMutation();
          if (onRefreshWorkers) await onRefreshWorkers(false);
        }}
        onToast={onToast}
      />
    </div>
  );
}
