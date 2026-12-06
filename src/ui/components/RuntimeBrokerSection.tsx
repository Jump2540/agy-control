import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Cpu,
  HardDrive,
  KeyRound,
  Layers,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  Wand2,
  WifiOff,
  XCircle,
  Zap,
} from 'lucide-react';
import {
  formatQuotaCountdown,
  formatQuotaWindowLabel,
} from '../../shared/quota-utils.js';
import type {
  AutoSwitchExecutionReport,
  ManagedWorkerRecord,
  RuntimeBrokerSnapshot,
  RuntimeDescriptor,
  RuntimeIsolationDriver,
  RuntimeWorkerStatus,
  WorkerLifecycleSnapshot,
} from '../../shared/types.js';
import { type AppOrBridge, callTool, formatRelativeTime } from '../api.js';
import { AccountAvatar, CopyField, InfoDisclosure, Modal } from './UiPrimitives.js';

function driverLabel(driver: RuntimeIsolationDriver): string {
  switch (driver) {
    case 'local-host-oauth':
      return '로컬 기본 OAuth';
    case 'os-user-worker':
      return 'OS 사용자 Peer Worker';
    case 'vm-peer-worker':
      return 'VM / WSL2 Peer Worker';
    case 'isolated-api-key':
      return 'Gemini API Key (격리)';
    case 'isolated-adc':
      return 'Vertex AI / ADC (격리)';
  }
}

function renderStatusPill(status: RuntimeWorkerStatus, authExpired: boolean) {
  if (status === 'online') {
    return <span className="pill pill-success">온라인 · 인증 유효</span>;
  }
  if (status === 'auth_expired' || authExpired) {
    return <span className="pill pill-danger">재인증 필요 (만료)</span>;
  }
  if (status === 'unauthenticated') {
    return <span className="pill pill-warning">미인증 상태</span>;
  }
  if (status === 'unreachable') {
    return (
      <span className="pill pill-danger">
        <WifiOff size={10} /> 연결 오류
      </span>
    );
  }
  if (status === 'starting') {
    return <span className="pill pill-info">시작 중</span>;
  }
  if (status === 'error') {
    return <span className="pill pill-danger">런타임 오류</span>;
  }
  return <span className="pill">정지됨</span>;
}

export function RuntimeBrokerSection({
  app,
  snapshot,
  workersSnapshot,
  loading,
  onRefreshRuntimes,
  onRefreshWorkers,
  onAfterRuntimeSwitch,
  onOpenWizard,
  onToast,
}: {
  app: AppOrBridge;
  snapshot: RuntimeBrokerSnapshot | null;
  workersSnapshot?: WorkerLifecycleSnapshot | null;
  loading: boolean;
  onRefreshRuntimes: (probeAll?: boolean) => Promise<void> | void;
  onRefreshWorkers?: (refreshDiag?: boolean) => Promise<void> | void;
  onAfterRuntimeSwitch: () => Promise<void> | void;
  onOpenWizard?: (resumeWorker?: ManagedWorkerRecord | null) => void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmRemoveWorkerId, setConfirmRemoveWorkerId] = useState<string | null>(null);
  const [forceStopWorkerId, setForceStopWorkerId] = useState<string | null>(null);
  const [showAuditDetails, setShowAuditDetails] = useState(false);
  const [lastReportOverride, setLastReportOverride] =
    useState<AutoSwitchExecutionReport | null>(null);

  // Registration form
  const [alias, setAlias] = useState('');
  const [driver, setDriver] = useState<RuntimeIsolationDriver>('vm-peer-worker');
  const [expectedEmail, setExpectedEmail] = useState('');
  const [peerUrl, setPeerUrl] = useState('http://127.0.0.1:3001');
  const [peerToken, setPeerToken] = useState('');
  const [envVarRef, setEnvVarRef] = useState('');
  const [osUser, setOsUser] = useState('');
  const [hostname, setHostname] = useState('');
  const [gcpProject, setGcpProject] = useState('');
  const [gcpLocation, setGcpLocation] = useState('us-central1');
  const [workspaceDir, setWorkspaceDir] = useState('');

  const runtimes = snapshot?.runtimes ?? [];
  const oauthRuntimes = runtimes.filter((r) => r.authCategory === 'google-oauth');
  const apiAdcRuntimes = runtimes.filter((r) => r.authCategory !== 'google-oauth');
  const lastSwitch = lastReportOverride ?? snapshot?.lastSwitch ?? null;
  const audit = snapshot?.audit ?? null;
  const autoSwitchCount = runtimes.filter((r) => r.supportsAutoSwitch).length;

  async function withBusy(key: string, fn: () => Promise<void>) {
    try {
      setBusyId(key);
      await fn();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleAutoSwitch(rt: RuntimeDescriptor) {
    await withBusy(`switch-${rt.runtimeId}`, async () => {
      const report = await callTool<AutoSwitchExecutionReport>(
        app,
        'switch_active_runtime',
        { targetRuntimeId: rt.runtimeId },
      );
      setLastReportOverride(report);
      await onAfterRuntimeSwitch();
      if (report.ok) {
        onToast(
          'success',
          `무중단 자동 전환 완료 -> ${rt.alias} (${report.targetEmail ?? '인증 유효'}, ${report.durationMs}ms)`,
        );
      } else if (report.reauthRequired) {
        onToast(
          'error',
          `${rt.alias} 런타임 재인증이 필요합니다: ${report.errorMessage || report.errorCode}`,
        );
      } else {
        onToast(
          'error',
          `자동 전환 중단 (${report.errorCode}): ${report.errorMessage || '상태 확인 필요'}`,
        );
      }
    });
  }

  async function handleProbe(rt: RuntimeDescriptor) {
    await withBusy(`probe-${rt.runtimeId}`, async () => {
      const next = await callTool<RuntimeDescriptor>(app, 'app_probe_runtime', {
        runtimeId: rt.runtimeId,
      });
      await onRefreshRuntimes(false);
      onToast(
        next.status === 'online' ? 'success' : 'info',
        `${next.alias}: ${next.status} (${next.verifiedEmail ?? '미확인'})`,
      );
    });
  }

  async function handleStartStop(rt: RuntimeDescriptor, action: 'start' | 'stop') {
    await withBusy(`${action}-${rt.runtimeId}`, async () => {
      await callTool<RuntimeDescriptor>(
        app,
        action === 'start' ? 'app_start_runtime' : 'app_stop_runtime',
        { runtimeId: rt.runtimeId },
      );
      await onRefreshRuntimes(false);
      onToast(
        'success',
        `${rt.alias} 런타임을 ${action === 'start' ? '시작/연결' : '중지'}했습니다.`,
      );
    });
  }

  async function handleDelete(rt: RuntimeDescriptor) {
    await withBusy(`delete-${rt.runtimeId}`, async () => {
      await callTool(app, 'app_delete_runtime', { runtimeId: rt.runtimeId });
      setConfirmDeleteId(null);
      await onAfterRuntimeSwitch();
      onToast('success', `${rt.alias} 런타임을 Broker에서 제거했습니다.`);
    });
  }

  async function handleRegisterSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!alias.trim()) {
      onToast('error', '런타임 별칭을 입력하세요.');
      return;
    }
    const isPeer = driver === 'os-user-worker' || driver === 'vm-peer-worker';
    if (isPeer && !peerUrl.trim()) {
      onToast('error', 'Peer Gateway URL(예: http://127.0.0.1:3001)을 입력하세요.');
      return;
    }

    await withBusy('register', async () => {
      const created = await callTool<RuntimeDescriptor>(app, 'app_register_runtime', {
        alias: alias.trim(),
        driver,
        expectedEmail: expectedEmail.trim() || undefined,
        peerUrl: isPeer ? peerUrl.trim() : undefined,
        peerToken: isPeer && peerToken.trim() ? peerToken.trim() : undefined,
        envVarRef:
          !isPeer
            ? envVarRef.trim() || (driver === 'isolated-adc' ? 'GOOGLE_APPLICATION_CREDENTIALS' : 'GEMINI_API_KEY')
            : envVarRef.trim() || undefined,
        osUser: isPeer && osUser.trim() ? osUser.trim() : undefined,
        hostname: isPeer && hostname.trim() ? hostname.trim() : undefined,
        gcpProject: driver === 'isolated-adc' && gcpProject.trim() ? gcpProject.trim() : undefined,
        gcpLocation: driver === 'isolated-adc' && gcpLocation.trim() ? gcpLocation.trim() : undefined,
        workspaceDir: workspaceDir.trim() || undefined,
      });
      setRegisterOpen(false);
      setAlias('');
      setPeerToken('');
      setExpectedEmail('');
      await onRefreshRuntimes(false);
      onToast(
        created.supportsAutoSwitch ? 'success' : 'info',
        `${created.alias} 등록 완료 · ${created.autoSwitchReason}`,
      );
    });
  }

  function renderRuntimeCard(rt: RuntimeDescriptor) {
    const isActive = rt.runtimeId === snapshot?.activeRuntimeId || rt.isActive;
    const isPeer = rt.driver === 'os-user-worker' || rt.driver === 'vm-peer-worker';
    const isIsolatedEnv =
      rt.driver === 'isolated-api-key' || rt.driver === 'isolated-adc';
    const buckets = rt.quotaSnapshot?.groups.flatMap((g) => g.buckets) ?? [];
    const endpointStr = rt.peerUrl
      ? rt.peerUrl
      : rt.envVarRef
        ? `$${rt.envVarRef}`
        : rt.geminiDir || 'Host Keyring';

    return (
      <div
        key={rt.runtimeId}
        className={`list-item runtime-card ${isActive ? 'runtime-card-active' : ''}`}
      >
        <div className="item-title-row" style={{ alignItems: 'center', marginBottom: 8 }}>
          <div className="row" style={{ gap: 10, minWidth: 0, flex: 1, flexWrap: 'nowrap' }}>
            <AccountAvatar
              name={rt.verifiedEmail || rt.alias}
              size={34}
              status={
                rt.authExpired || rt.status === 'auth_expired'
                  ? 'danger'
                  : rt.status === 'online'
                    ? 'online'
                    : 'warn'
              }
            />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <strong className="line-clamp-1">{rt.alias}</strong>
                {isActive && <span className="pill pill-success">활성</span>}
                <span className="pill">{driverLabel(rt.driver)}</span>
                {renderStatusPill(rt.status, rt.authExpired)}
              </div>
              <div className="muted mono line-clamp-1" style={{ fontSize: 11, marginTop: 1 }}>
                {rt.verifiedEmail ?? '미확인'} · {rt.osUser || '-'}@{rt.hostname || '-'}
              </div>
            </div>
          </div>

          {rt.supportsAutoSwitch ? (
            <span className="pill pill-success" title={rt.autoSwitchReason}>
              <Zap size={10} /> 자동 전환
            </span>
          ) : (
            <span className="pill pill-warning" title={rt.autoSwitchReason}>
              <ShieldAlert size={10} /> 수동 전환
            </span>
          )}
        </div>

        {/* Clean Visual Metric Tiles */}
        <div className="runtime-stat-row">
          <div className="runtime-stat-tile">
            <div className="muted" style={{ fontSize: 10.5 }}>플랜 · 인증</div>
            <div className="line-clamp-1" style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>
              {rt.userTierName ?? rt.planName ?? rt.authCategory}
            </div>
          </div>
          <div className="runtime-stat-tile">
            <div className="muted" style={{ fontSize: 10.5 }}>대화 · 작업</div>
            <div className="mono" style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>
              {rt.activeConversationsCount}개 · 실행 {rt.runningConversationsCount}
            </div>
          </div>
          <div className="runtime-stat-tile">
            <div className="muted" style={{ fontSize: 10.5 }}>최근 검증</div>
            <div className="line-clamp-1" style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>
              {rt.lastVerifiedAt ? formatRelativeTime(rt.lastVerifiedAt) : '미확인'}
              {rt.restartCount > 0 ? ` · 복구 ${rt.restartCount}` : ''}
            </div>
          </div>
        </div>

        <div style={{ marginTop: 8 }}>
          <CopyField label="엔드포인트" value={endpointStr} />
        </div>

        {rt.errorMessage && (
          <div className="notice warning" style={{ marginTop: 8, fontSize: 11.5 }}>
            {rt.errorMessage}
          </div>
        )}

        {(buckets.length > 0 || rt.availableModels.length > 0 || rt.autoSwitchReason) && (
          <div style={{ marginTop: 8 }}>
            <div className="row" style={{ gap: 5, marginBottom: 6 }}>
              {buckets.map((b) => (
                <span key={b.id} className="pill pill-info mono" style={{ fontSize: 10.5 }}>
                  {formatQuotaWindowLabel(b)} {b.remainingPercent}% ({formatQuotaCountdown(b.resetTime)})
                </span>
              ))}
              {rt.availableModels.slice(0, 3).map((m) => (
                <span key={m} className="model-mini-chip">
                  {m}
                </span>
              ))}
            </div>
            <InfoDisclosure label="라우팅 · 모델 상세">
              <div>{rt.autoSwitchReason}</div>
              {rt.availableModels.length > 3 && (
                <div className="row" style={{ gap: 5, marginTop: 6 }}>
                  {rt.availableModels.map((m) => (
                    <span key={m} className="model-mini-chip">
                      {m}
                    </span>
                  ))}
                </div>
              )}
            </InfoDisclosure>
          </div>
        )}

        {/* Action Buttons */}
        <div className="row" style={{ marginTop: 10, justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={Boolean(busyId)}
            onClick={() => void handleProbe(rt)}
          >
            <RefreshCw size={12} />
            점검
          </button>

          {(isPeer || isIsolatedEnv) && (
            rt.status === 'online' ? (
              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(busyId)}
                onClick={() => void handleStartStop(rt, 'stop')}
              >
                <Square size={12} />
                중지
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(busyId)}
                onClick={() => void handleStartStop(rt, 'start')}
              >
                <Play size={12} />
                시작
              </button>
            )
          )}

          {!isActive && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={Boolean(busyId) || (!rt.supportsAutoSwitch && rt.status !== 'auth_expired')}
              title={
                rt.supportsAutoSwitch
                  ? '브라우저/로그인 없이 즉시 활성 런타임 전환'
                  : rt.autoSwitchReason
              }
              onClick={() => void handleAutoSwitch(rt)}
            >
              <Zap size={12} />
              {rt.status === 'auth_expired' ? '재인증 전환' : '즉시 전환'}
            </button>
          )}

          {!rt.isPrimaryLocal && (
            confirmDeleteId === rt.runtimeId ? (
              <div className="row" style={{ gap: 4 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={Boolean(busyId)}
                  onClick={() => void handleDelete(rt)}
                >
                  삭제 확인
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
                title="런타임 제거"
                onClick={() => setConfirmDeleteId(rt.runtimeId)}
              >
                <Trash2 size={12} />
              </button>
            )
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="list-stack" style={{ gap: 12 }}>
      {/* Broker Overview Card */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 8 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <Layers size={16} />
            <strong>Runtime Broker &amp; 다중 독립 런타임 라우터</strong>
            <span className={`pill ${autoSwitchCount >= 2 ? 'pill-success' : 'pill-info'}`}>
              {snapshot
                ? `자동 전환 가능 ${autoSwitchCount} / 전체 ${runtimes.length}`
                : '런타임 상태 점검 중...'}
            </span>
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(busyId) || loading}
              onClick={() => {
                void onRefreshRuntimes(true);
                if (onRefreshWorkers) void onRefreshWorkers(true);
              }}
            >
              <RefreshCw size={12} />
              전체 점검
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(busyId)}
              onClick={() => setRegisterOpen(true)}
            >
              <Plus size={12} />
              수동 Peer 등록
            </button>
          </div>
        </div>

        <InfoDisclosure label="다중 런타임 무중단 전환 원리">
          단일 OS 사용자(<span className="mono">{audit?.hostOsUser ?? '현재 호스트'}</span>
          )는 키링(<span className="mono">gemini:antigravity</span>)을 공유합니다.
          별도 OS 사용자 · WSL2 · VM Peer Worker로 2개 이상 연결 시 로그아웃 없이
          12단계 즉시 자동 전환이 활성화됩니다.
        </InfoDisclosure>

        {/* Group 1: Google OAuth (Prioritized) */}
        <div style={{ marginTop: 12 }}>
          <div className="row" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
            <strong style={{ fontSize: 13 }}>
              1. Google AI Pro / Ultra (OAuth) 런타임 ({oauthRuntimes.length})
            </strong>
            <span className="muted" style={{ fontSize: 11.5 }}>
              구독 기반 우선 런타임 (로컬 기본 + OS-User/VM Peer)
            </span>
          </div>
          <div className="list-stack" style={{ gap: 8 }}>
            {oauthRuntimes.map(renderRuntimeCard)}
          </div>
        </div>

        {/* Group 2: API Key & Vertex ADC (Separated Option) */}
        <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid var(--border-secondary)' }}>
          <div className="row" style={{ marginBottom: 8, justifyContent: 'space-between' }}>
            <strong style={{ fontSize: 13 }}>
              2. Gemini API Key &amp; Vertex ADC 독립 런타임 ({apiAdcRuntimes.length})
            </strong>
            <span className="muted" style={{ fontSize: 11.5 }}>
              Google AI Pro/Ultra 구독과 별개 인증 옵션
            </span>
          </div>
          {apiAdcRuntimes.length === 0 ? (
            <div className="muted" style={{ fontSize: 12 }}>
              등록된 API Key / Vertex ADC 독립 런타임이 없습니다. 필요 시 상단 &quot;독립 런타임 등록&quot;으로 추가할 수 있습니다.
            </div>
          ) : (
            <div className="list-stack" style={{ gap: 8 }}>
              {apiAdcRuntimes.map(renderRuntimeCard)}
            </div>
          )}
        </div>
      </div>

      {/* Automatic Worker Provisioner & Worker Lifecycle Manager */}
      {workersSnapshot && (
        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 10 }}>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Cpu size={16} />
              <strong>자동 Worker 프로비저닝 &amp; 생명주기 관리</strong>
              <span className="pill">
                Worker {workersSnapshot.workers.length}개
              </span>
              <span className="pill pill-info">
                호스트: {workersSnapshot.diagnostics.isAdmin ? '관리자' : '표준 사용자'} · VMP:{' '}
                {workersSnapshot.diagnostics.virtualMachinePlatformState}
              </span>
            </div>
            {onRefreshWorkers && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(busyId)}
                onClick={() => void onRefreshWorkers(true)}
              >
                <RefreshCw size={12} /> 환경·Worker 새로고침
              </button>
            )}
          </div>

          {workersSnapshot.workers.length === 0 ? (
            <div className="notice" style={{ fontSize: 12 }}>
              <div>
                프로비저닝된 독립 Worker가 아직 없습니다. 상단의 <strong>&quot;독립 계정 추가 마법사&quot;</strong>를 누르면 호스트 진단(1순위:{' '}
                <span className="mono">
                  {workersSnapshot.diagnostics.environments[0]?.label ?? 'Windows 로컬 사용자'}
                </span>
                ), UAC/원격 구성, 공식 <span className="mono">agy acp --login</span>, 3관문(인증·독립·모델 호출) 검증까지 12단계로 안내합니다.
              </div>
            </div>
          ) : (
            <div className="list-stack" style={{ gap: 8 }}>
              {workersSnapshot.workers.map((w) => {
                const t = w.telemetry;
                const ramMb = t ? Math.round(t.memoryRssBytes / (1024 * 1024)) : null;
                const diskMb = t ? (t.diskBytes / (1024 * 1024)).toFixed(1) : null;
                return (
                  <div key={w.workerId} className="list-item runtime-card">
                    <div className="item-title-row" style={{ marginBottom: 6 }}>
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        <strong>{w.alias}</strong>
                        <span className="pill">{w.envType}</span>
                        <span
                          className={`pill ${
                            w.lifecycleState === 'online'
                              ? 'pill-success'
                              : w.lifecycleState === 'reauth_required' ||
                                  w.lifecycleState === 'auth_expired' ||
                                  w.lifecycleState === 'error'
                                ? 'pill-danger'
                                : 'pill-warning'
                          }`}
                        >
                          {w.lifecycleState}
                        </span>
                        {w.supportsAutoSwitch ? (
                          <span className="pill pill-success">
                            <ShieldCheck size={10} /> 자동전환 인증됨
                          </span>
                        ) : (
                          <span className="pill pill-warning">
                            <ShieldAlert size={10} /> 미검증
                          </span>
                        )}
                      </div>
                      <span className="mono muted" style={{ fontSize: 11 }}>
                        {w.workerUrl || 'stdio'} · {w.osUser ?? '-'} @ {w.distroOrHost ?? '-'}
                      </span>
                    </div>

                    <div className="gate-pill-row" style={{ marginBottom: 6 }}>
                      <span className={`pill ${w.authVerified ? 'pill-success' : 'pill-danger'}`}>
                        인증: {w.authVerified ? (w.verifiedEmail ?? '유효') : '미완료'}
                      </span>
                      <span className={`pill ${w.isolationVerified ? 'pill-success' : 'pill-danger'}`}>
                        격리: {w.isolationVerified ? '독립 검증' : '미검증'}
                      </span>
                      <span className={`pill ${w.modelCallVerified ? 'pill-success' : 'pill-danger'}`}>
                        모델호출: {w.modelCallVerified ? '통과' : '미확인'}
                      </span>
                      {t && !t.versionCompatible && (
                        <span className="pill pill-warning">
                          버전 불일치 ({t.workerVersion} ≠ {t.coordinatorVersion})
                        </span>
                      )}
                    </div>

                    {t && (
                      <div className="worker-telemetry-grid" style={{ marginBottom: 8 }}>
                        <span className="mono muted">
                          CPU: {t.cpuPercent !== null ? `${t.cpuPercent}%` : '-'}
                        </span>
                        <span className="mono muted">RAM: {ramMb}MB</span>
                        <span className="mono muted">
                          <HardDrive size={10} style={{ display: 'inline', verticalAlign: 'middle' }} /> 디스크:{' '}
                          {diskMb}MB
                        </span>
                        <span className="mono muted">버전: v{t.workerVersion}</span>
                        <span className="mono muted">토큰: {t.tokenRefreshState}</span>
                        <span className="mono muted">재시작: {w.restartCount}회</span>
                      </div>
                    )}

                    {w.lastError && (
                      <div className="muted" style={{ fontSize: 11.5, color: 'var(--fg-warning)', marginBottom: 6 }}>
                        사유: {w.lastError}
                      </div>
                    )}

                    <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                      <div className="row" style={{ gap: 8, fontSize: 11.5, flexWrap: 'wrap' }}>
                        <label className="row" style={{ gap: 4 }}>
                          <input
                            type="checkbox"
                            checked={w.autoStartAtBoot}
                            disabled={Boolean(busyId)}
                            onChange={(e) =>
                              void withBusy(`cfg-${w.workerId}`, async () => {
                                await callTool(app, 'app_update_worker_config', {
                                  workerId: w.workerId,
                                  autoStartAtBoot: e.target.checked,
                                });
                                if (onRefreshWorkers) await onRefreshWorkers(false);
                              })
                            }
                          />
                          부팅 자동시작
                        </label>
                        <label className="row" style={{ gap: 4 }}>
                          <input
                            type="checkbox"
                            checked={w.lazyStart}
                            disabled={Boolean(busyId)}
                            onChange={(e) =>
                              void withBusy(`cfg-${w.workerId}`, async () => {
                                await callTool(app, 'app_update_worker_config', {
                                  workerId: w.workerId,
                                  lazyStart: e.target.checked,
                                });
                                if (onRefreshWorkers) await onRefreshWorkers(false);
                              })
                            }
                          />
                          지연 시작
                        </label>
                      </div>

                      <div className="row" style={{ gap: 5, flexWrap: 'wrap' }}>
                        {onOpenWizard && (
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={Boolean(busyId)}
                            onClick={() => onOpenWizard(w)}
                          >
                            <Wand2 size={11} />
                            {w.lifecycleState === 'reauth_required'
                              ? '재인증 마법사'
                              : !w.supportsAutoSwitch
                                ? '마법사 계속'
                                : '검증·설정'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={Boolean(busyId)}
                          onClick={() =>
                            void withBusy(`start-${w.workerId}`, async () => {
                              await callTool(app, 'app_start_worker', { workerId: w.workerId });
                              await onAfterRuntimeSwitch();
                              if (onRefreshWorkers) await onRefreshWorkers(false);
                            })
                          }
                        >
                          <Play size={11} /> 시작
                        </button>
                        {forceStopWorkerId === w.workerId ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={Boolean(busyId)}
                            onClick={() =>
                              void withBusy(`stop-${w.workerId}`, async () => {
                                await callTool(app, 'app_stop_worker', {
                                  workerId: w.workerId,
                                  force: true,
                                });
                                setForceStopWorkerId(null);
                                await onAfterRuntimeSwitch();
                                if (onRefreshWorkers) await onRefreshWorkers(false);
                              })
                            }
                          >
                            작업 중지 확인(Force)
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={Boolean(busyId)}
                            onClick={async () => {
                              try {
                                setBusyId(`stop-${w.workerId}`);
                                await callTool(app, 'app_stop_worker', {
                                  workerId: w.workerId,
                                  force: false,
                                });
                                await onAfterRuntimeSwitch();
                                if (onRefreshWorkers) await onRefreshWorkers(false);
                              } catch (err) {
                                const msg = err instanceof Error ? err.message : String(err);
                                if (msg.includes('진행 중인 작업 보호')) {
                                  setForceStopWorkerId(w.workerId);
                                }
                                onToast('error', msg);
                              } finally {
                                setBusyId(null);
                              }
                            }}
                          >
                            <Square size={11} /> 중지
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={Boolean(busyId)}
                          onClick={() =>
                            void withBusy(`restart-${w.workerId}`, async () => {
                              await callTool(app, 'app_restart_worker', { workerId: w.workerId });
                              await onAfterRuntimeSwitch();
                              if (onRefreshWorkers) await onRefreshWorkers(false);
                            })
                          }
                        >
                          <RotateCcw size={11} /> 재시작
                        </button>
                        {t && !t.versionCompatible && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={Boolean(busyId)}
                            onClick={() =>
                              void withBusy(`sync-${w.workerId}`, async () => {
                                await callTool(app, 'app_sync_worker_version', { workerId: w.workerId });
                                if (onRefreshWorkers) await onRefreshWorkers(false);
                              })
                            }
                          >
                            <ArrowUpCircle size={11} /> 버전 동기화
                          </button>
                        )}
                        {confirmRemoveWorkerId === w.workerId ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={Boolean(busyId)}
                            onClick={() =>
                              void withBusy(`rm-${w.workerId}`, async () => {
                                await callTool(app, 'app_remove_worker', { workerId: w.workerId });
                                setConfirmRemoveWorkerId(null);
                                await onAfterRuntimeSwitch();
                                if (onRefreshWorkers) await onRefreshWorkers(false);
                                onToast('success', `${w.alias} Worker를 정리·삭제했습니다.`);
                              })
                            }
                          >
                            삭제 확정
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={Boolean(busyId)}
                            onClick={() => setConfirmRemoveWorkerId(w.workerId)}
                          >
                            <Trash2 size={11} /> 제거
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 12-Step Auto-Switch Execution Report */}
      {lastSwitch && (
        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 8 }}>
            <div className="row" style={{ gap: 8 }}>
              <Activity size={15} />
              <strong>최근 12단계 자동 런타임 전환 리포트</strong>
              <span
                className={`pill ${
                  lastSwitch.ok
                    ? 'pill-success'
                    : lastSwitch.reauthRequired
                      ? 'pill-warning'
                      : 'pill-danger'
                }`}
              >
                {lastSwitch.ok
                  ? `완료 (${lastSwitch.durationMs}ms)`
                  : lastSwitch.errorCode}
              </span>
            </div>
            <span className="muted mono" style={{ fontSize: 11 }}>
              {lastSwitch.previousRuntimeId} → {lastSwitch.targetRuntimeId} · 보존 실행 작업{' '}
              {lastSwitch.preservedRunningConversations}건
            </span>
          </div>

          {lastSwitch.errorMessage && (
            <div className="notice warning" style={{ marginBottom: 8, fontSize: 12 }}>
              {lastSwitch.errorMessage}
            </div>
          )}

          <div className="runtime-steps-grid">
            {lastSwitch.steps.map((st) => (
              <div key={st.step} className="runtime-step-chip">
                {st.status === 'done' ? (
                  <CheckCircle2 size={12} style={{ color: 'var(--fg-success)', flexShrink: 0 }} />
                ) : st.status === 'failed' ? (
                  <XCircle size={12} style={{ color: 'var(--fg-danger)', flexShrink: 0 }} />
                ) : (
                  <AlertTriangle size={12} style={{ color: 'var(--fg-tertiary)', flexShrink: 0 }} />
                )}
                <span className="nav-title-ellipsis" style={{ fontSize: 11.5 }}>
                  {st.label}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Exhaustive Host Investigation Findings Toggle */}
      {audit && (
        <div className="card">
          <div className="item-title-row">
            <div className="row" style={{ gap: 8 }}>
              <Cpu size={15} />
              <strong>현 호스트 인증·런타임 전수 실측 진단</strong>
              <span className="pill mono">{audit.hostOsUser}</span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setShowAuditDetails((v) => !v)}
            >
              {showAuditDetails ? '접기' : '실측 상세 보기'}
            </button>
          </div>
          {showAuditDetails && (
            <div className="list-stack" style={{ gap: 6, marginTop: 10, fontSize: 12 }}>
              <div>
                <strong>OS / CLI:</strong>{' '}
                <span className="mono">{audit.osEditionHost}</span> · agy{' '}
                <span className="mono">{audit.cliVersion ?? '미확인'}</span>
              </div>
              <div>
                <strong>Windows 키링 대상:</strong>{' '}
                <span className="mono">{audit.credentialManagerTarget}</span>
              </div>
              <div>
                <strong>Headless Standalone Language Server 검증:</strong>{' '}
                <span className="muted">{audit.standaloneHeadlessLsFinding}</span>
              </div>
              <div className="list-stack" style={{ gap: 3 }}>
                {audit.policyNotes.map((n, i) => (
                  <div key={i} className="muted">
                    • {n}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Register Independent Runtime Modal */}
      {registerOpen && (
        <Modal
          open={registerOpen}
          title="독립 Antigravity 런타임 등록"
          onClose={() => setRegisterOpen(false)}
        >
          <form className="list-stack" style={{ gap: 11 }} onSubmit={handleRegisterSubmit}>
            <div className="notice" style={{ fontSize: 12 }}>
              <strong>보안 원칙:</strong> OAuth 토큰 추출/복제·자격 증명 저장소 조작·비밀번호 수집 없이 공식 런타임 프로세스 또는 Peer AGY Control Gateway 엔드포인트만 연결합니다.
            </div>

            <div className="field">
              <label className="label">런타임 격리 드라이버</label>
              <select
                className="select"
                value={driver}
                onChange={(e) => {
                  const next = e.target.value as RuntimeIsolationDriver;
                  setDriver(next);
                  setEnvVarRef('');
                }}
              >
                <option value="vm-peer-worker">
                  [Google OAuth 우선] VM / WSL2 / 원격 호스트 Peer Worker
                </option>
                <option value="os-user-worker">
                  [Google OAuth 우선] 별도 Windows/OS 사용자 Peer Worker
                </option>
                <option value="isolated-api-key">
                  [API 분리 옵션] Gemini API Key 독립 프로세스 (Env 참조)
                </option>
                <option value="isolated-adc">
                  [API 분리 옵션] Vertex AI / ADC 독립 프로세스 (GCP 프로젝트)
                </option>
              </select>
            </div>

            <div className="field">
              <label className="label">런타임 별칭 *</label>
              <input
                className="input"
                placeholder="예: 계정 B (WSL2 Ubuntu), 회사 계정 (VM)"
                value={alias}
                onChange={(e) => setAlias(e.target.value)}
                required
              />
            </div>

            {(driver === 'vm-peer-worker' || driver === 'os-user-worker') ? (
              <>
                <div className="field">
                  <label className="label">Peer Gateway URL *</label>
                  <input
                    className="input mono"
                    placeholder="http://127.0.0.1:3001"
                    value={peerUrl}
                    onChange={(e) => setPeerUrl(e.target.value)}
                    required
                  />
                </div>
                <div className="field">
                  <label className="label">
                    Peer Bearer 토큰 (비공개 파일 저장) 또는 토큰 환경 변수 이름
                  </label>
                  <input
                    className="input mono"
                    type="password"
                    placeholder="Peer Gateway의 gateway.json token (선택 · envVarRef 사용 가능)"
                    value={peerToken}
                    onChange={(e) => setPeerToken(e.target.value)}
                  />
                </div>
                <div className="grid-two">
                  <div className="field">
                    <label className="label">토큰 환경 변수명 (선택)</label>
                    <input
                      className="input mono"
                      placeholder="AGY_PEER_B_TOKEN"
                      value={envVarRef}
                      onChange={(e) => setEnvVarRef(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label className="label">예상 Google 이메일 (선택)</label>
                    <input
                      className="input"
                      type="email"
                      placeholder="account2@gmail.com"
                      value={expectedEmail}
                      onChange={(e) => setExpectedEmail(e.target.value)}
                    />
                  </div>
                </div>
                <div className="notice" style={{ fontSize: 11.5 }}>
                  <div>
                    <strong>Peer Worker 실행 방법 (예: WSL2 또는 별도 Windows 사용자):</strong>
                    <div className="mono" style={{ marginTop: 4, userSelect: 'all' }}>
                      AGY_GATEWAY_HOST=127.0.0.1 AGY_GATEWAY_PORT=3001 node dist/gateway.mjs
                    </div>
                    <div className="muted" style={{ marginTop: 3 }}>
                      등록 직후 <span className="mono">/api/v1/runtime/identity</span>로 실제 OS 사용자·호스트 격리 여부를 자동 검증합니다.
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="field">
                  <label className="label">
                    {driver === 'isolated-adc'
                      ? 'GOOGLE_APPLICATION_CREDENTIALS 환경 변수명'
                      : 'GEMINI_API_KEY 환경 변수명'}
                  </label>
                  <input
                    className="input mono"
                    placeholder={
                      driver === 'isolated-adc'
                        ? 'GOOGLE_APPLICATION_CREDENTIALS'
                        : 'GEMINI_API_KEY'
                    }
                    value={envVarRef}
                    onChange={(e) => setEnvVarRef(e.target.value)}
                  />
                </div>
                {driver === 'isolated-adc' && (
                  <div className="grid-two">
                    <div className="field">
                      <label className="label">GCP Project ID</label>
                      <input
                        className="input mono"
                        placeholder="my-gcp-project"
                        value={gcpProject}
                        onChange={(e) => setGcpProject(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label className="label">GCP Location</label>
                      <input
                        className="input mono"
                        placeholder="us-central1"
                        value={gcpLocation}
                        onChange={(e) => setGcpLocation(e.target.value)}
                      />
                    </div>
                  </div>
                )}
              </>
            )}

            <div className="field">
              <label className="label">전용 작업 공간 디렉터리 (선택)</label>
              <input
                className="input mono"
                placeholder="비워두면 기본 워크스페이스 경로 사용"
                value={workspaceDir}
                onChange={(e) => setWorkspaceDir(e.target.value)}
              />
            </div>

            <div className="row" style={{ justifyContent: 'flex-end', marginTop: 4 }}>
              <button
                type="button"
                className="btn"
                onClick={() => setRegisterOpen(false)}
              >
                취소
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={Boolean(busyId)}
              >
                <KeyRound size={13} />
                독립 런타임 등록 및 검증
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
