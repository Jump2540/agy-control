import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Edit3,
  KeyRound,
  LogOut,
  Play,
  Plus,
  RefreshCw,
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
  AccountProfile,
  AccountsSystemSnapshot,
  AuthFsmState,
  AuthMethodId,
  AuthSwitchSession,
  ManagedWorkerRecord,
  RuntimeBrokerSnapshot,
  WorkerLifecycleSnapshot,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  callTool,
  formatRelativeTime,
} from '../api.js';
import { AccountWizardModal } from './AccountWizardModal.js';
import { RuntimeBrokerSection } from './RuntimeBrokerSection.js';
import { Modal } from './UiPrimitives.js';

const ALL_FSM_STATES: AuthFsmState[] = [
  'IDLE',
  'CHECKING_SESSION',
  'AWAITING_CONFIRMATION',
  'SAVING_STATE',
  'STOPPING_AGENTS',
  'LOGGING_OUT',
  'STARTING_AUTH',
  'AWAITING_USER_LOGIN',
  'VERIFYING_ACCOUNT',
  'RECONNECTING',
  'REFRESHING_USAGE',
  'COMPLETED',
  'CANCELLED',
  'TIMEOUT',
  'FAILED',
  'RECOVERY_REQUIRED',
];

const TRANSIENT_STATES = new Set<AuthFsmState>([
  'CHECKING_SESSION',
  'AWAITING_CONFIRMATION',
  'SAVING_STATE',
  'STOPPING_AGENTS',
  'LOGGING_OUT',
  'STARTING_AUTH',
  'AWAITING_USER_LOGIN',
  'VERIFYING_ACCOUNT',
  'RECONNECTING',
  'REFRESHING_USAGE',
]);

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
    state === 'TIMEOUT'
  ) {
    return 'pill-danger';
  }
  if (
    state === 'AWAITING_CONFIRMATION' ||
    state === 'AWAITING_USER_LOGIN' ||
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

  // Add account modal fields
  const [newAlias, setNewAlias] = useState('');
  const [newAuthMethod, setNewAuthMethod] = useState<AuthMethodId>('oauth-personal');
  const [newExpectedEmail, setNewExpectedEmail] = useState('');
  const [newEnvVarRef, setNewEnvVarRef] = useState('GEMINI_API_KEY');
  const [newWorkspaceDir, setNewWorkspaceDir] = useState('');
  const [newIsolateStorage, setNewIsolateStorage] = useState(true);

  const fsm = snapshot?.fsm ?? null;
  const activeSession = snapshot?.activeSession ?? null;
  const accounts = snapshot?.accounts ?? [];
  const capabilities = snapshot?.capabilities ?? null;
  const isolatedRuntimes = snapshot?.isolatedRuntimes ?? [];

  // Poll FSM snapshot automatically while in a transient state
  useEffect(() => {
    if (!fsm || !TRANSIENT_STATES.has(fsm.state)) return;
    const timer = setInterval(() => {
      void onRefreshSnapshot(true);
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
      await callTool<AccountsSystemSnapshot>(app, 'app_verify_account_session', {
        refreshUsage: true,
      });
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
      await callTool<AccountProfile>(app, 'app_add_account', {
        alias: newAlias.trim(),
        authMethod: newAuthMethod,
        expectedEmail: newExpectedEmail.trim() || undefined,
        envVarRef:
          newAuthMethod === 'gemini-api-key' && newEnvVarRef.trim()
            ? newEnvVarRef.trim()
            : undefined,
        workspaceDir: newWorkspaceDir.trim() || undefined,
        isolateStorage: newIsolateStorage,
      });
      setAddOpen(false);
      setNewAlias('');
      setNewExpectedEmail('');
      setNewWorkspaceDir('');
      await onRefreshSnapshot(true);
      onToast('success', '새 계정 프로필을 등록했습니다.');
    });
  }

  async function handleSaveAlias(accountId: string) {
    if (!aliasDraft.trim()) return;
    await runAction(`alias-${accountId}`, async () => {
      await callTool<AccountProfile>(app, 'app_update_account', {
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
      const next = await callTool<AuthSwitchSession>(app, 'app_switch_account', {
        operation,
        targetAccountId: acc?.id,
        authMethod: acc?.authMethod ?? 'oauth-personal',
        expectedEmail: acc?.email ?? undefined,
      });
      await onRefreshSnapshot(false);
      if (next.state === 'AWAITING_CONFIRMATION') {
        onToast('info', '실행 중인 작업 또는 로그아웃 확인이 필요합니다.');
      } else if (next.state === 'AWAITING_USER_LOGIN') {
        onToast('info', '공식 로그인 절차가 시작되었습니다. Google 계정을 선택해 주세요.');
      } else if (next.state === 'COMPLETED') {
        onToast('success', '계정 인증 상태 동기화를 완료했습니다.');
        await onAfterAccountMutation();
      }
    });
  }

  async function handleConfirmSwitch(ignoreConflicts = false) {
    await runAction('confirm', async () => {
      await callTool<AuthSwitchSession>(app, 'app_confirm_account_switch', {
        sessionId: fsm?.id ?? undefined,
        ignoreConflicts,
      });
      await onAfterAccountMutation();
    });
  }

  async function handleCancelSwitch() {
    await runAction('cancel', async () => {
      await callTool<AuthSwitchSession>(app, 'app_cancel_account_switch', {
        sessionId: fsm?.id ?? undefined,
      });
      await onRefreshSnapshot(false);
      onToast('info', '계정 전환 작업을 취소했습니다.');
    });
  }

  async function handleRecoverSwitch(
    action: 'recheck' | 'accept_actual' | 'retry_auth' | 'reset',
  ) {
    await runAction(`recover-${action}`, async () => {
      const res = await callTool<AuthSwitchSession>(app, 'app_recover_account_switch', {
        action,
      });
      await onAfterAccountMutation();
      if (res.state === 'COMPLETED' || res.state === 'IDLE') {
        onToast('success', '계정 상태 복구가 완료되었습니다.');
      }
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
            Runtime Broker 다중 독립 런타임 무중단 자동 전환(12단계)과 동일 OS 호스트 반자동 OAuth 전환(15단계)을 함께 관리합니다.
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
            <strong>인증 공유 범위 안내:</strong> Antigravity App · CLI · IDE · SDK는 OS 자격 증명 저장소(Keyring)를 통해 <strong>단일 OAuth 세션</strong>을 공유합니다. 다른 Google 계정으로 전환할 때는 공식 로그아웃 후 브라우저에서 새 계정을 직접 선택해야 하며, 환경 변수 기반(<span className="mono">gemini-api-key</span>) 프로필만 완전 독립 프로세스로 동시 실행할 수 있습니다.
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

      {/* 16-State / 15-Step Switch FSM Card */}
      {fsm && (fsm.state !== 'IDLE' || showFsmDetails) && (
        <div className="card account-fsm-card">
          <div className="item-title-row" style={{ marginBottom: 8 }}>
            <div className="row">
              <RefreshCw
                size={15}
                className={TRANSIENT_STATES.has(fsm.state) ? 'spin-icon' : undefined}
              />
              <strong>계정 전환 상태 머신 (16상태 · 15단계)</strong>
              <span className={`pill ${fsmBadgeClass(fsm.state)}`}>
                {fsm.state}
              </span>
              {fsm.operation !== 'none' && (
                <span className="pill">{fsm.mode}</span>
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
                fsm.state === 'FAILED' || fsm.state === 'RECOVERY_REQUIRED'
                  ? 'danger'
                  : fsm.state === 'AWAITING_USER_LOGIN' ||
                      fsm.state === 'AWAITING_CONFIRMATION'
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
          </div>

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

          {/* Interactive AWAITING_USER_LOGIN */}
          {fsm.state === 'AWAITING_USER_LOGIN' && (
            <div className="notice warning" style={{ marginBottom: 10 }}>
              <div style={{ width: '100%' }}>
                <div style={{ fontWeight: 600, marginBottom: 4 }}>
                  사용자 직접 Google 로그인 대기 중 (자동 완료 감지 활성)
                </div>
                <div style={{ fontSize: 12.5, marginBottom: 8 }}>
                  {fsm.authInstructions ||
                    '브라우저 또는 Antigravity 로그인 창에서 원하는 Google 계정을 선택하고 인증을 완료하세요.'}
                </div>
                {fsm.terminalLoginCommand && (
                  <div className="account-cmd-box mono">
                    {fsm.terminalLoginCommand}
                  </div>
                )}
                <div className="row" style={{ marginTop: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={Boolean(busyAction)}
                    onClick={() => void handleVerifySessionAndUsage()}
                  >
                    <RefreshCw size={13} />
                    로그인 완료 후 지금 검증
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
            전환 상태 머신(16상태) &amp; 이력 보기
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
                      {renderIndependenceBadge(acc.independenceLevel)}
                    </div>

                    <div className="row">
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
                      <span className="muted">마지막 사용/검증: </span>
                      <span>{formatTimestampOrUnverified(acc.lastVerifiedAt ?? acc.lastUsedAt)}</span>
                    </div>
                  </div>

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

      {/* Capabilities Investigation Matrix */}
      {capabilities && (
        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 10 }}>
            <div className="row">
              <Cpu size={16} />
              <strong>공식 인터페이스 &amp; 프로필 독립성 검증 결과</strong>
            </div>
            <span className="muted mono" style={{ fontSize: 11 }}>
              CLI {capabilities.agyVersion ?? '미확인'} · ACP{' '}
              {capabilities.acpSupported ? '지원' : '미지원'}
            </span>
          </div>

          <div className="row" style={{ marginBottom: 10 }}>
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
          </div>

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
