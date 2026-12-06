import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  Send,
  XCircle,
} from 'lucide-react';
import { triggerHaptic } from '../feedback.js';
import type { AuthFsmState, AuthSwitchSession } from '../../shared/types.js';
import {
  type AppOrBridge,
  cancelAccountSwitch,
  confirmAccountSwitch,
  launchAccountBrowserProfile,
  recoverAccountSwitch,
  startAccountSwitch,
  submitAccountSwitchCode,
  verifyAccountSession,
} from '../api.js';
import { CopyField } from './UiPrimitives.js';

export const TRANSIENT_SWITCH_STATES = new Set<AuthFsmState>([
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

export interface ChromeSwitchTarget {
  accountId?: string;
  email?: string | null;
  browserProfileId?: string | null;
}

export function useChromeSwitch({
  app,
  fsm,
  onRefreshSnapshot,
  onAfterAccountMutation,
  onToast,
}: {
  app: AppOrBridge;
  fsm: AuthSwitchSession | null;
  onRefreshSnapshot: (verifyLive?: boolean) => Promise<void> | void;
  onAfterAccountMutation: () => Promise<void> | void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [busyAction, setBusyAction] = useState<string | null>(null);

  async function runAction(label: string, fn: () => Promise<void>) {
    try {
      setBusyAction(label);
      triggerHaptic('medium');
      await fn();
    } catch (err) {
      triggerHaptic('error');
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function startChromeSwitch(
    operation: 'switch' | 'reauth' | 'logout' | 'add_oauth',
    target?: ChromeSwitchTarget,
  ) {
    await runAction(
      `switch-${operation}-${target?.accountId ?? target?.email ?? 'chrome'}`,
      async () => {
        const next = await startAccountSwitch(app, {
          operation,
          targetAccountId: target?.accountId,
          authMethod: 'oauth-personal',
          expectedEmail: target?.email ?? undefined,
          switchMode: 'browser-semi-auto',
          browserProfileId: target?.browserProfileId ?? undefined,
        });
        await onRefreshSnapshot(false);
        if (next.state === 'AWAITING_CONFIRMATION') {
          onToast('info', '전환 전 확인이 필요합니다.');
        } else if (
          next.state === 'AWAITING_USER_LOGIN' ||
          next.state === 'CONSENT_REQUIRED' ||
          next.state === 'USER_ACTION_REQUIRED'
        ) {
          onToast(
            'info',
            next.authInstructions ||
              'Chrome 창에서 Google 계정 선택 및 동의를 완료해 주세요.',
          );
        } else if (next.state === 'COMPLETED') {
          onToast('success', 'Chrome 계정 전환 및 잔여량 동기화를 완료했습니다.');
          await onAfterAccountMutation();
        } else if (next.state === 'FAILED' || next.state === 'RECOVERY_REQUIRED') {
          onToast('error', next.errorMessage || '계정 전환 중 오류가 발생했습니다.');
        }
      },
    );
  }

  async function verifySessionAndUsage() {
    await runAction('verify', async () => {
      await verifyAccountSession(app, true);
      await onAfterAccountMutation();
      onToast('success', '현재 활성 Google 계정 및 할당량을 갱신했습니다.');
    });
  }

  async function launchChromeProfile(accountId?: string, browserProfileId?: string) {
    await runAction(
      `launch-chrome-${accountId ?? browserProfileId ?? 'target'}`,
      async () => {
        const res = await launchAccountBrowserProfile(app, {
          accountId,
          browserProfileId,
        });
        onToast(res.launched ? 'success' : 'error', res.message);
      },
    );
  }

  return {
    busyAction,
    runAction,
    startChromeSwitch,
    verifySessionAndUsage,
    launchChromeProfile,
  };
}

/**
 * Unified inline Chrome Semi-Automatic Account Switch controller bar.
 * Renders cleanly in place without navigating away from the current screen.
 */
export function ChromeSwitchBanner({
  app,
  fsm,
  busyAction,
  runAction,
  onVerifySession,
  onLaunchChrome,
  onRefreshSnapshot,
  onAfterAccountMutation,
  onToast,
}: {
  app: AppOrBridge;
  fsm: AuthSwitchSession | null;
  busyAction: string | null;
  runAction: (label: string, fn: () => Promise<void>) => Promise<void>;
  onVerifySession: () => Promise<void>;
  onLaunchChrome: (accountId?: string, browserProfileId?: string) => Promise<void>;
  onRefreshSnapshot: (verifyLive?: boolean) => Promise<void> | void;
  onAfterAccountMutation: () => Promise<void> | void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [oobCodeDraft, setOobCodeDraft] = useState('');

  useEffect(() => {
    if (!fsm || !TRANSIENT_SWITCH_STATES.has(fsm.state)) return;
    const timer = window.setInterval(() => {
      void onRefreshSnapshot(false);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [fsm?.state, fsm?.updatedAt, onRefreshSnapshot]);

  if (
    !fsm ||
    fsm.state === 'IDLE' ||
    fsm.state === 'COMPLETED' ||
    fsm.state === 'CANCELLED'
  ) {
    return null;
  }

  const pct = Math.min(
    100,
    Math.max(0, Math.round((fsm.currentStep / Math.max(1, fsm.totalSteps)) * 100)),
  );
  const isError =
    fsm.state === 'RECOVERY_REQUIRED' ||
    fsm.state === 'ACCOUNT_MISMATCH' ||
    fsm.state === 'FAILED' ||
    fsm.state === 'TIMEOUT';
  const isWaitingUser =
    fsm.state === 'AWAITING_USER_LOGIN' ||
    fsm.state === 'CONSENT_REQUIRED' ||
    fsm.state === 'USER_ACTION_REQUIRED' ||
    fsm.state === 'REAUTH_REQUIRED';

  async function handleConfirm() {
    await runAction('confirm-switch', async () => {
      await confirmAccountSwitch(app, {
        sessionId: fsm?.id ?? undefined,
        ignoreConflicts: false,
      });
      await onAfterAccountMutation();
    });
  }

  async function handleCancel() {
    await runAction('cancel-switch', async () => {
      await cancelAccountSwitch(app, fsm?.id ?? undefined);
      await onRefreshSnapshot(false);
      onToast('info', 'Chrome 계정 전환을 취소했습니다.');
    });
  }

  async function handleRecover(
    action: 'recheck' | 'accept_actual' | 'retry_auth' | 'reset',
  ) {
    await runAction(`recover-${action}`, async () => {
      const res = await recoverAccountSwitch(app, action);
      await onAfterAccountMutation();
      if (res.state === 'COMPLETED' || res.state === 'IDLE') {
        onToast('success', '계정 상태를 복구했습니다.');
      }
    });
  }

  async function handleSubmitOob(e: React.FormEvent) {
    e.preventDefault();
    if (!oobCodeDraft.trim()) return;
    await runAction('submit-oob', async () => {
      await submitAccountSwitchCode(app, oobCodeDraft.trim());
      setOobCodeDraft('');
      await onRefreshSnapshot(false);
      onToast('success', '인증 코드/URL을 전달했습니다.');
    });
  }

  return (
    <div
      className={`card view-enter ${
        isError ? 'notice danger' : isWaitingUser || fsm.state === 'AWAITING_CONFIRMATION' ? 'notice warning' : ''
      }`}
      style={{ borderWidth: 1 }}
    >
      <div className="item-title-row" style={{ marginBottom: 8, alignItems: 'center' }}>
        <div className="row" style={{ gap: 8 }}>
          <RefreshCw
            size={14}
            className={TRANSIENT_SWITCH_STATES.has(fsm.state) ? 'spin' : undefined}
          />
          <strong>Chrome 반자동 계정 전환</strong>
          {fsm.expectedEmail && (
            <span className="pill mono">{fsm.expectedEmail}</span>
          )}
          {fsm.browserProfileName && (
            <span className="pill">Chrome · {fsm.browserProfileName}</span>
          )}
        </div>
        <span className="mono muted" style={{ fontSize: 11.5 }}>
          {fsm.currentStep} / {fsm.totalSteps} 단계
        </span>
      </div>

      <div className="progress-track" style={{ marginBottom: 8 }}>
        <div
          className={`progress-fill ${
            isError ? 'danger' : isWaitingUser || fsm.state === 'AWAITING_CONFIRMATION' ? 'warn' : 'success'
          }`}
          style={{ width: `${pct}%` }}
        />
      </div>

      <div style={{ fontSize: 12.5, fontWeight: 500, marginBottom: 8 }}>
        {fsm.stepLabel}
      </div>

      {/* Step A: Confirm Switch */}
      {fsm.state === 'AWAITING_CONFIRMATION' && (
        <div className="list-stack" style={{ gap: 8 }}>
          <div className="muted" style={{ fontSize: 12 }}>
            {fsm.conflicts?.confirmationReason ||
              '현재 세션을 로그아웃하고 Chrome에서 대상 Google 계정으로 로그인을 진행합니다.'}
          </div>
          {fsm.conflicts?.runningConversations &&
            fsm.conflicts.runningConversations.length > 0 && (
              <div className="row" style={{ fontSize: 11.5 }}>
                <AlertTriangle size={12} style={{ color: 'var(--fg-warning)' }} />
                <span>
                  실행 중 대화:{' '}
                  {fsm.conflicts.runningConversations
                    .map((c) => c.title)
                    .join(', ')}
                </span>
              </div>
            )}
          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={Boolean(busyAction)}
              onClick={() => void handleConfirm()}
            >
              {busyAction === 'confirm-switch' ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <CheckCircle2 size={12} />
              )}
              {busyAction === 'confirm-switch' ? '진행 중...' : 'Chrome 로그인 계속'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(busyAction)}
              onClick={() => void handleCancel()}
            >
              {busyAction === 'cancel-switch' ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <XCircle size={12} />
              )}
              {busyAction === 'cancel-switch' ? '취소 중...' : '취소'}
            </button>
          </div>
        </div>
      )}

      {/* Step B: Waiting Chrome Login / Consent */}
      {isWaitingUser && (
        <div className="list-stack" style={{ gap: 8 }}>
          <div className="muted" style={{ fontSize: 12 }}>
            {fsm.authInstructions ||
              '열린 Chrome 프로필 창에서 대상 Google 계정 선택 및 계속(Continue)을 누른 뒤 아래 완료 버튼을 눌러주세요.'}
          </div>

          {fsm.oauthUrlPreview && (
            <CopyField label="인증 URL" value={fsm.oauthUrlPreview} />
          )}

          {fsm.oauthFlow === 'oob-login' && (
            <form
              className="row"
              style={{ gap: 6, flexWrap: 'wrap' }}
              onSubmit={handleSubmitOob}
            >
              <input
                className="input mono"
                style={{ flex: '1 1 200px', minWidth: 0 }}
                placeholder="Chrome 리다이렉트 URL 또는 인증 코드 붙여넣기"
                value={oobCodeDraft}
                onChange={(e) => setOobCodeDraft(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-sm btn-primary"
                disabled={Boolean(busyAction) || !oobCodeDraft.trim()}
              >
                {busyAction === 'submit-oob' ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <Send size={12} />
                )}
                {busyAction === 'submit-oob' ? '전달 중...' : '전달'}
              </button>
            </form>
          )}

          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {(fsm.browserProfileId || fsm.targetAccountId) && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(busyAction)}
                onClick={() =>
                  void onLaunchChrome(
                    fsm.targetAccountId ?? undefined,
                    fsm.browserProfileId ?? undefined,
                  )
                }
              >
                {busyAction === 'launch-chrome' ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <ExternalLink size={12} />
                )}
                {busyAction === 'launch-chrome' ? '여는 중...' : 'Chrome 열기'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={Boolean(busyAction)}
              onClick={() => void onVerifySession()}
            >
              {busyAction === 'verify' ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <CheckCircle2 size={12} />
              )}
              {busyAction === 'verify' ? '검증 중...' : '로그인 완료 · 지금 검증'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(busyAction)}
              onClick={() => void handleCancel()}
            >
              {busyAction === 'cancel-switch' && <Loader2 size={12} className="spin" />}
              {busyAction === 'cancel-switch' ? '취소 중...' : '취소'}
            </button>
          </div>
        </div>
      )}

      {/* Step C: Transient waiting */}
      {!isWaitingUser && !isError && fsm.state !== 'AWAITING_CONFIRMATION' && (
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn btn-sm"
            disabled={Boolean(busyAction)}
            onClick={() => void handleCancel()}
          >
            취소
          </button>
        </div>
      )}

      {/* Step D: Error / Mismatch Recovery */}
      {isError && (
        <div className="list-stack" style={{ gap: 8 }}>
          <div style={{ fontSize: 12 }}>
            {fsm.errorMessage || fsm.errorCode || '전환 중 문제가 발생했습니다.'}
            {fsm.actualVerifiedEmail && (
              <div className="muted mono" style={{ marginTop: 3 }}>
                감지된 계정: {fsm.actualVerifiedEmail}
              </div>
            )}
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={Boolean(busyAction)}
              onClick={() => void handleRecover('recheck')}
            >
              세션 재확인
            </button>
            {fsm.errorCode === 'ACCOUNT_MISMATCH' && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(busyAction)}
                onClick={() => void handleRecover('accept_actual')}
              >
                실제 계정으로 확정
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(busyAction)}
              onClick={() => void handleRecover('retry_auth')}
            >
              다시 시도
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={Boolean(busyAction)}
              onClick={() => void handleRecover('reset')}
            >
              초기화
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
