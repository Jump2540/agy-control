import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  History,
  Loader2,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import type {
  QuotaFailoverChromeFallbackMode,
  QuotaFailoverMetric,
  QuotaFailoverPolicy,
  QuotaFailoverSnapshot,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  executeQuotaFailover,
  formatRelativeTime,
  updateQuotaFailoverPolicy,
} from '../api.js';
import { triggerHaptic } from '../feedback.js';
import { SegmentedControl, ToggleSwitch } from './UiPrimitives.js';

const THRESHOLD_PRESETS = [10, 15, 20, 30] as const;

export function QuotaFailoverCard({
  app,
  snapshot,
  onSnapshotChange,
  onAfterFailover,
  onToast,
  compact = false,
}: {
  app: AppOrBridge;
  snapshot: QuotaFailoverSnapshot | null;
  onSnapshotChange: (next: QuotaFailoverSnapshot) => void;
  onAfterFailover?: () => Promise<void> | void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
  compact?: boolean;
}) {
  const [busy, setBusy] = useState<'policy' | 'execute' | null>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  if (!snapshot) {
    return null;
  }

  const { policy, recommendedTarget, isBelowThreshold } = snapshot;

  async function handlePatch(patch: Partial<QuotaFailoverPolicy>) {
    if (busy) return;
    setBusy('policy');
    triggerHaptic('light');
    try {
      const next = await updateQuotaFailoverPolicy(app, patch);
      onSnapshotChange(next);
      if (typeof patch.enabled === 'boolean') {
        onToast(
          patch.enabled ? 'success' : 'info',
          patch.enabled
            ? `토큰 부족 자동 계정 전환을 켰습니다 (${next.policy.thresholdPercent}% 이하 시 동작).`
            : '토큰 부족 자동 계정 전환을 껐습니다.',
        );
      } else {
        onToast('success', '자동 계정 전환 정책을 저장했습니다.');
      }
    } catch (err) {
      triggerHaptic('error');
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleExecuteNow(targetKey?: string) {
    if (busy) return;
    setBusy('execute');
    triggerHaptic('medium');
    try {
      const res = await executeQuotaFailover(app, {
        trigger: 'manual_failover',
        targetKey,
        force: true,
        reason: '사용자 수동 여유 계정 자동 전환 실행',
      });
      onSnapshotChange(res.snapshot);
      if (res.switched) {
        triggerHaptic('success');
        onToast('success', res.message);
        await onAfterFailover?.();
      } else if (res.actionTaken === 'pending_user_action') {
        onToast('info', res.message);
        await onAfterFailover?.();
      } else {
        onToast(res.ok ? 'info' : 'error', res.message);
      }
    } catch (err) {
      triggerHaptic('error');
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  const mechanismBadge =
    snapshot.eligibleAutoTargetsCount > 0 ? (
      <span className="pill pill-success">
        <Zap size={10} /> 무클릭 전환 가능 {snapshot.eligibleAutoTargetsCount}개
      </span>
    ) : snapshot.chromeCandidatesCount > 0 ? (
      <span className="pill pill-info">
        Chrome 전환 가능 {snapshot.chromeCandidatesCount}개
      </span>
    ) : snapshot.statusNote.includes('예비 계정') ? (
      <span className="pill pill-success">최고 여유 사용 중</span>
    ) : (
      <span className="pill">대체 계정 미등록</span>
    );

  return (
    <section
      className={`card teco-failover-card ${isBelowThreshold ? 'is-low' : ''}`}
      aria-label="토큰 부족 시 자동 계정 전환"
    >
      <div className="teco-failover-head">
        <div className="teco-failover-title-wrap">
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <ShieldCheck size={15} />
            <strong style={{ fontSize: 13.5 }}>토큰 부족 시 자동 계정 전환</strong>
            <span className={`pill ${policy.enabled ? 'pill-success' : ''}`}>
              {policy.enabled ? `${policy.thresholdPercent}% 이하 자동` : '꺼짐'}
            </span>
            {mechanismBadge}
          </div>
          <div className="muted line-clamp-2" style={{ fontSize: 11.5, marginTop: 3 }}>
            {snapshot.statusNote}
          </div>
        </div>

        <div className="teco-failover-head-ctrl">
          <ToggleSwitch
            label={policy.enabled ? '자동 켜짐' : '자동 꺼짐'}
            checked={policy.enabled}
            disabled={busy !== null}
            onChange={(checked) => void handlePatch({ enabled: checked })}
          />
        </div>
      </div>

      {/* Recommended Next Target Strip */}
      <div className="teco-failover-target-row">
        <div className="teco-failover-target-info">
          <span className="teco-failover-mini-kicker mono">
            {isBelowThreshold ? 'FAILOVER READY' : 'NEXT STANDBY'}
          </span>
          {recommendedTarget ? (
            <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 2 }}>
              {isBelowThreshold ? (
                <AlertTriangle size={13} style={{ flexShrink: 0 }} />
              ) : (
                <Sparkles size={13} style={{ flexShrink: 0 }} />
              )}
              <strong className="line-clamp-1" style={{ fontSize: 12.5 }}>
                {recommendedTarget.alias}
              </strong>
              {recommendedTarget.email && (
                <span className="muted mono line-clamp-1" style={{ fontSize: 11 }}>
                  {recommendedTarget.email}
                </span>
              )}
              {recommendedTarget.effectiveRemainingPercent !== null && (
                <span className="pill pill-info mono">
                  잔여 {recommendedTarget.effectiveRemainingPercent}%
                </span>
              )}
              <span className="pill">
                {recommendedTarget.switchMechanism === 'runtime_auto'
                  ? '독립 자동'
                  : recommendedTarget.switchMechanism === 'isolated_env'
                    ? 'API/ADC 자동'
                    : 'Chrome 반자동'}
              </span>
            </div>
          ) : (
            <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>
              더 여유 있는 대체 계정이나 독립 Worker가 연결되면 여기에 자동 추천됩니다.
            </div>
          )}
        </div>

        <div className="teco-failover-actions">
          {recommendedTarget && (
            <button
              type="button"
              className={`btn btn-sm ${isBelowThreshold ? 'btn-primary' : ''}`}
              disabled={busy !== null}
              onClick={() => void handleExecuteNow(recommendedTarget.key)}
            >
              {busy === 'execute' ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <ArrowRightLeft size={12} />
              )}
              {busy === 'execute'
                ? '전환 중...'
                : recommendedTarget.supportsAutoSwitch
                  ? '지금 자동 전환'
                  : '여유 계정 전환'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setConfigOpen((v) => !v)}
            aria-expanded={configOpen}
          >
            {configOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            <span>기준 설정</span>
          </button>
          {!compact && snapshot.history.length > 0 && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setHistoryOpen((v) => !v)}
              aria-expanded={historyOpen}
            >
              <History size={12} />
              <span>이력 ({snapshot.history.length})</span>
            </button>
          )}
        </div>
      </div>

      {/* Policy Settings Drawer */}
      {configOpen && (
        <div className="teco-failover-config">
          <div className="teco-failover-cfg-block">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <strong style={{ fontSize: 12 }}>발동 임계 잔여량</strong>
              <span className="mono pill">{policy.thresholdPercent}% 이하</span>
            </div>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              {THRESHOLD_PRESETS.map((pct) => (
                <button
                  key={pct}
                  type="button"
                  className={`btn btn-sm ${
                    policy.thresholdPercent === pct ? 'btn-primary' : 'btn-ghost'
                  }`}
                  disabled={busy !== null}
                  onClick={() => void handlePatch({ thresholdPercent: pct })}
                >
                  {pct}% 이하
                </button>
              ))}
            </div>
          </div>

          <div className="teco-failover-cfg-block">
            <strong style={{ fontSize: 12, display: 'block', marginBottom: 6 }}>
              비교 한도 기준
            </strong>
            <SegmentedControl
              value={policy.preferMetric}
              onChange={(val) =>
                void handlePatch({ preferMetric: val as QuotaFailoverMetric })
              }
              options={[
                { id: 'min_both', label: '5h·주간 최소' },
                { id: 'five_hour', label: '5시간 기준' },
                { id: 'weekly', label: '주간 기준' },
              ]}
            />
          </div>

          <div className="teco-failover-cfg-block">
            <strong style={{ fontSize: 12, display: 'block', marginBottom: 6 }}>
              Chrome 전용 환경일 때 (무클릭 Worker 없을 때)
            </strong>
            <SegmentedControl
              value={policy.chromeFallbackMode}
              onChange={(val) =>
                void handlePatch({
                  chromeFallbackMode: val as QuotaFailoverChromeFallbackMode,
                })
              }
              options={[
                { id: 'notify', label: '알림으로 추천' },
                { id: 'launch_chrome', label: 'Chrome 자동 열기' },
                { id: 'off', label: '안 함' },
              ]}
            />
          </div>

          <div className="teco-failover-toggles">
            <ToggleSwitch
              label="할당량 429·소진 오류 시 즉시 전환"
              hint="대화·큐 실행 중 한도 오류 발생 시 바로 대체 계정으로 전환"
              checked={policy.switchOnQuotaError}
              disabled={busy !== null}
              onChange={(checked) =>
                void handlePatch({ switchOnQuotaError: checked })
              }
            />
            <ToggleSwitch
              label="전환 직후 실패한 프롬프트 자동 재전송"
              hint="새 계정 전환 성공 시 방금 실패한 요청을 이어서 자동 실행"
              checked={policy.retryFailedMessageAfterSwitch}
              disabled={busy !== null}
              onChange={(checked) =>
                void handlePatch({ retryFailedMessageAfterSwitch: checked })
              }
            />
            <ToggleSwitch
              label="중지된 독립 Worker 자동 기동 후 전환"
              hint="절전 대기(stopped) Worker가 있으면 자동으로 깨워서 전환"
              checked={policy.autoWakeStoppedWorkers}
              disabled={busy !== null}
              onChange={(checked) =>
                void handlePatch({ autoWakeStoppedWorkers: checked })
              }
            />
          </div>
        </div>
      )}

      {/* Recent Failover Events */}
      {historyOpen && snapshot.history.length > 0 && (
        <div className="teco-failover-history">
          {snapshot.history.slice(0, 6).map((h) => (
            <div key={h.id} className="teco-failover-hist-row">
              <div className="row" style={{ gap: 6, minWidth: 0, flex: 1 }}>
                {h.outcome === 'switched' ? (
                  <CheckCircle2 size={13} style={{ flexShrink: 0 }} />
                ) : (
                  <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                )}
                <div style={{ minWidth: 0 }}>
                  <div className="line-clamp-1" style={{ fontSize: 12, fontWeight: 600 }}>
                    {h.fromEmail || h.fromRuntimeId || '현재 계정'} (
                    {h.fromRemainingPercent ?? '--'}%) →{' '}
                    {h.toEmail || h.toRuntimeId || '추천 계정'} (
                    {h.toRemainingPercent ?? '--'}%)
                  </div>
                  <div className="muted line-clamp-1" style={{ fontSize: 11 }}>
                    {h.reason} · {formatRelativeTime(h.timestamp)}
                  </div>
                </div>
              </div>
              <span
                className={`pill ${
                  h.outcome === 'switched'
                    ? 'pill-success'
                    : h.outcome === 'failed'
                      ? 'pill-danger'
                      : 'pill-info'
                }`}
              >
                {h.outcome === 'switched'
                  ? '전환됨'
                  : h.outcome === 'pending_user_action'
                    ? '클릭대기'
                    : h.outcome === 'recommended'
                      ? '알림추천'
                      : h.outcome === 'failed'
                        ? '실패'
                        : '건너뜀'}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
