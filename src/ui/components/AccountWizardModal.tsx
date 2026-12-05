import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wand2,
  XCircle,
} from 'lucide-react';
import type {
  HostIsolationComparisonItem,
  HostProvisioningDiagnostics,
  ManagedWorkerRecord,
  RuntimeDescriptor,
  WorkerAuthLoginSession,
  WorkerEnvironmentType,
  WorkerVerifyModelResult,
} from '../../shared/types.js';
import { type AppOrBridge, callTool } from '../api.js';
import { Modal } from './UiPrimitives.js';

const WIZARD_STEPS = [
  '1. 호스트 진단',
  '2. 환경 선택',
  '3. 권한·옵션',
  '4. 환경 구성',
  '5. 런타임 준비',
  '6. Gateway 연결',
  '7. Google 로그인',
  '8. 인증 검증',
  '9. 독립성 검증',
  '10. 모델 호출',
  '11. Broker 등록',
  '12. 자동전환 확정',
] as const;

function mapEnvIdToWorkerType(id: HostIsolationComparisonItem['id']): WorkerEnvironmentType {
  switch (id) {
    case 'windows-local-user':
      return 'windows-local-user';
    case 'wsl2-linux':
      return 'wsl2-distro';
    case 'remote-peer':
      return 'remote-peer';
    case 'hyperv-vm':
      return 'hyperv-vm';
    case 'docker-or-vm':
      return 'remote-peer';
  }
}

export function AccountWizardModal({
  app,
  open,
  initialDiagnostics,
  resumeWorker,
  onClose,
  onCompleted,
  onToast,
}: {
  app: AppOrBridge;
  open: boolean;
  initialDiagnostics: HostProvisioningDiagnostics | null;
  resumeWorker?: ManagedWorkerRecord | null;
  onClose: () => void;
  onCompleted: () => Promise<void> | void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [diag, setDiag] = useState<HostProvisioningDiagnostics | null>(initialDiagnostics);
  const [diagLoading, setDiagLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  // Selected environment & form parameters
  const [envType, setEnvType] = useState<WorkerEnvironmentType>('windows-local-user');
  const [alias, setAlias] = useState('');
  const [expectedEmail, setExpectedEmail] = useState('');
  const [targetOsUser, setTargetOsUser] = useState('agy_worker_b');
  const [targetDistroOrHost, setTargetDistroOrHost] = useState('');
  const [peerToken, setPeerToken] = useState('');
  const [envVarRef, setEnvVarRef] = useState('GEMINI_API_KEY');
  const [gcpProject, setGcpProject] = useState('');
  const [gcpLocation, setGcpLocation] = useState('us-central1');
  const [autoStartAtBoot, setAutoStartAtBoot] = useState(true);
  const [lazyStart, setLazyStart] = useState(false);
  const [idleTimeoutMinutes, setIdleTimeoutMinutes] = useState(0);

  // Live worker provisioning / auth / 3-gate certification state
  const [worker, setWorker] = useState<ManagedWorkerRecord | null>(null);
  const [authSession, setAuthSession] = useState<WorkerAuthLoginSession | null>(null);
  const [manualAuthInput, setManualAuthInput] = useState('');
  const [verifyModel, setVerifyModel] = useState('');
  const [verifyResult, setVerifyResult] = useState<{
    worker: ManagedWorkerRecord;
    runtime: RuntimeDescriptor | null;
    modelCheck: WorkerVerifyModelResult | null;
  } | null>(null);
  const [phase, setPhase] = useState<
    'select_env' | 'configure' | 'setup_runtime' | 'oauth' | 'verify' | 'done'
  >('select_env');

  // Sync diagnostics & resume state when opened
  useEffect(() => {
    if (!open) return;
    setDiag(initialDiagnostics);
    setVerifyResult(null);
    setAuthSession(null);
    setManualAuthInput('');

    if (resumeWorker) {
      setWorker(resumeWorker);
      setAlias(resumeWorker.alias);
      setEnvType(resumeWorker.envType);
      setExpectedEmail(resumeWorker.expectedEmail ?? '');
      setTargetOsUser(resumeWorker.osUser ?? 'agy_worker_b');
      setTargetDistroOrHost(resumeWorker.distroOrHost ?? '');
      setAutoStartAtBoot(resumeWorker.autoStartAtBoot);
      setLazyStart(resumeWorker.lazyStart);
      setIdleTimeoutMinutes(resumeWorker.idleTimeoutMinutes);
      if (
        resumeWorker.lifecycleState === 'awaiting_admin_approval' ||
        resumeWorker.lifecycleState === 'provisioning' ||
        resumeWorker.lifecycleState === 'unreachable'
      ) {
        setPhase('setup_runtime');
      } else if (
        resumeWorker.lifecycleState === 'awaiting_oauth' ||
        resumeWorker.lifecycleState === 'reauth_required' ||
        resumeWorker.lifecycleState === 'auth_expired'
      ) {
        setPhase('oauth');
      } else if (!resumeWorker.supportsAutoSwitch) {
        setPhase('verify');
      } else {
        setPhase('done');
      }
      return;
    }

    setWorker(null);
    setAlias('');
    setExpectedEmail('');
    setPeerToken('');
    setPhase('select_env');
    void refreshDiagnostics(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, resumeWorker?.workerId]);

  async function refreshDiagnostics(forceRefresh = true) {
    try {
      setDiagLoading(true);
      const next = await callTool<HostProvisioningDiagnostics>(
        app,
        'app_get_host_provisioning_diagnostics',
        { refresh: forceRefresh },
      );
      setDiag(next);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDiagLoading(false);
    }
  }

  // Poll official OAuth status while browser authentication is awaiting user login
  useEffect(() => {
    if (!open || !worker || phase !== 'oauth') return;
    if (
      authSession?.status !== 'starting' &&
      authSession?.status !== 'awaiting_user_login'
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const s = await callTool<WorkerAuthLoginSession>(
            app,
            'app_get_worker_auth_status',
            { workerId: worker.workerId },
          );
          setAuthSession(s);
          if (s.status === 'completed') {
            onToast('success', 'Worker에서 Google OAuth 인증 완료를 감지했습니다! 3단계 최종 검증으로 이동합니다.');
            setPhase('verify');
          }
        } catch {
          // ignore transient poll error while user completes browser login
        }
      })();
    }, 2200);
    return () => window.clearInterval(timer);
  }, [open, worker, phase, authSession?.status, app, onToast]);

  const activeStepNumber = useMemo(() => {
    if (phase === 'select_env') return diag ? 2 : 1;
    if (phase === 'configure') return 3;
    if (phase === 'setup_runtime') {
      if (worker?.lifecycleState === 'online') return 6;
      return worker?.plan ? 5 : 4;
    }
    if (phase === 'oauth') return 7;
    if (phase === 'verify') {
      if (verifyResult) return verifyResult.worker.supportsAutoSwitch ? 12 : 10;
      return 8;
    }
    return 12;
  }, [phase, diag, worker, verifyResult]);

  async function withBusy(key: string, fn: () => Promise<void>) {
    try {
      setBusy(key);
      await fn();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function copyText(label: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      onToast('success', `${label} 클립보드에 복사했습니다.`);
    } catch {
      onToast('error', '클립보드 복사 권한이 없습니다.');
    }
  }

  async function handleProvisionCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!alias.trim()) {
      onToast('error', '계정/Worker 별칭을 입력하세요.');
      return;
    }
    await withBusy('provision', async () => {
      const created = await callTool<ManagedWorkerRecord>(
        app,
        'app_provision_worker',
        {
          alias: alias.trim(),
          envType,
          targetOsUser: envType === 'windows-local-user' ? targetOsUser.trim() : undefined,
          targetDistroOrHost:
            envType === 'wsl2-distro' || envType === 'remote-peer'
              ? targetDistroOrHost.trim() || undefined
              : undefined,
          peerToken: envType === 'remote-peer' ? peerToken.trim() || undefined : undefined,
          expectedEmail: expectedEmail.trim() || undefined,
          envVarRef:
            envType === 'isolated-api-key' || envType === 'isolated-adc'
              ? envVarRef.trim() || undefined
              : undefined,
          gcpProject: envType === 'isolated-adc' ? gcpProject.trim() || undefined : undefined,
          gcpLocation: envType === 'isolated-adc' ? gcpLocation.trim() || undefined : undefined,
          autoStartAtBoot,
          lazyStart,
          idleTimeoutMinutes,
        },
      );
      setWorker(created);
      await onCompleted();
      if (envType === 'isolated-api-key' || envType === 'isolated-adc') {
        setPhase('verify');
      } else if (envType === 'remote-peer') {
        setPhase('setup_runtime');
        onToast('info', '원격 Peer 연결 정보를 등록했습니다. 연결/활성화를 점검하세요.');
      } else {
        setPhase('setup_runtime');
        onToast('success', '독립 실행 환경 구성 계획을 생성했습니다. 관리자 승인 단계를 확인하세요.');
      }
    });
  }

  async function handleLaunchUac() {
    if (!worker) return;
    await withBusy('uac', async () => {
      const res = await callTool<{ launched: boolean; message: string; scriptPath: string | null }>(
        app,
        'app_launch_worker_elevation',
        { workerId: worker.workerId },
      );
      onToast('info', res.message);
    });
  }

  async function handleCheckActivation() {
    if (!worker) return;
    await withBusy('check-activation', async () => {
      const updated = await callTool<ManagedWorkerRecord>(
        app,
        'app_check_worker_activation',
        { workerId: worker.workerId },
      );
      setWorker(updated);
      await onCompleted();
      if (updated.lifecycleState === 'online') {
        onToast('success', `Worker 연결 및 이미 인증된 세션 확인 (${updated.verifiedEmail ?? updated.osUser}). 검증으로 이동합니다.`);
        setPhase('verify');
      } else if (updated.lifecycleState === 'awaiting_oauth' || updated.lifecycleState === 'reauth_required') {
        onToast('success', 'Worker Gateway 연결 확인 완료! 이제 최초 Google 로그인을 진행하세요.');
        setPhase('oauth');
      } else {
        onToast('info', updated.lastError || `현재 상태: ${updated.lifecycleState}`);
      }
    });
  }

  async function handleStartOAuth() {
    if (!worker) return;
    await withBusy('start-oauth', async () => {
      const s = await callTool<WorkerAuthLoginSession>(
        app,
        'app_start_worker_auth',
        { workerId: worker.workerId },
      );
      setAuthSession(s);
      if (s.status === 'completed') {
        setPhase('verify');
      }
    });
  }

  async function handleSubmitManualCode(e: React.FormEvent) {
    e.preventDefault();
    if (!worker || !manualAuthInput.trim()) return;
    await withBusy('submit-code', async () => {
      const s = await callTool<WorkerAuthLoginSession>(
        app,
        'app_submit_worker_auth_code',
        { workerId: worker.workerId, input: manualAuthInput.trim() },
      );
      setAuthSession(s);
      setManualAuthInput('');
      onToast('info', '인증 입력을 Worker 터미널에 전달했습니다.');
    });
  }

  async function handleVerify3Gate() {
    if (!worker) return;
    await withBusy('verify', async () => {
      const res = await callTool<{
        worker: ManagedWorkerRecord;
        runtime: RuntimeDescriptor | null;
        modelCheck: WorkerVerifyModelResult | null;
      }>(app, 'app_verify_worker_register', {
        workerId: worker.workerId,
        model: verifyModel.trim() || undefined,
      });
      setWorker(res.worker);
      setVerifyResult(res);
      await onCompleted();
      if (res.worker.supportsAutoSwitch) {
        onToast('success', `3관문 검증 통과! '${res.worker.alias}' 자동 전환 활성화 완료.`);
        setPhase('done');
      } else {
        onToast('error', res.worker.lastError || '자동 전환 자격 요건 중 일부가 충족되지 않았습니다.');
      }
    });
  }

  const chosenComparison = useMemo(() => {
    const mapBack: Record<WorkerEnvironmentType, HostIsolationComparisonItem['id'] | null> = {
      'windows-local-user': 'windows-local-user',
      'wsl2-distro': 'wsl2-linux',
      'remote-peer': 'remote-peer',
      'hyperv-vm': 'hyperv-vm',
      'isolated-api-key': null,
      'isolated-adc': null,
    };
    const cid = mapBack[envType];
    return diag?.environments.find((e) => e.id === cid) ?? null;
  }, [diag, envType]);

  return (
    <Modal
      open={open}
      title="Google Antigravity 독립 계정 추가 마법사 (12단계)"
      onClose={onClose}
    >
      <div className="list-stack" style={{ gap: 12 }}>
        {/* 12-Step Visual Stepper */}
        <div className="wizard-stepper" aria-label="12단계 계정 추가 진행률">
          {WIZARD_STEPS.map((label, idx) => {
            const num = idx + 1;
            const isDone =
              phase === 'done'
                ? true
                : num < activeStepNumber ||
                  (num === 12 && Boolean(worker?.supportsAutoSwitch));
            const isCurrent = !isDone && num === activeStepNumber;
            return (
              <div
                key={label}
                className={`wizard-step-chip ${isDone ? 'done' : isCurrent ? 'current' : ''}`}
              >
                {isDone ? (
                  <CheckCircle2 size={11} />
                ) : isCurrent ? (
                  <Loader2 size={11} className={busy ? 'spin' : ''} />
                ) : (
                  <span style={{ opacity: 0.45 }}>○</span>
                )}
                <span>{label}</span>
              </div>
            );
          })}
        </div>

        {/* Phase 1: Host Diagnostics & Isolation Environment Selection (Steps 1-2) */}
        {phase === 'select_env' && (
          <div className="list-stack" style={{ gap: 10 }}>
            <div className="item-title-row">
              <strong style={{ fontSize: 13 }}>
                Step 1–2. 호스트 환경 진단 및 최소 리소스 독립 환경 선택
              </strong>
              <button
                type="button"
                className="btn btn-sm"
                disabled={diagLoading}
                onClick={() => void refreshDiagnostics(true)}
              >
                <RefreshCw size={12} className={diagLoading ? 'spin' : ''} />
                호스트 재진단
              </button>
            </div>

            {diag && (
              <div className="notice" style={{ fontSize: 12 }}>
                <div>
                  <strong>실측 호스트:</strong> {diag.osCaption} (Build {diag.osBuild}) · 여유 RAM{' '}
                  {diag.freeRamMb.toLocaleString()}MB / 전체 {diag.totalRamMb.toLocaleString()}MB · 여유 디스크{' '}
                  {diag.freeDiskGb}GB · 관리자 권한:{' '}
                  <span className="mono">{diag.isAdmin ? 'Admin' : '표준 사용자(Standard)'}</span> · VMP:{' '}
                  <span className="mono">{diag.virtualMachinePlatformState}</span> · 공식 CLI:{' '}
                  <span className="mono">{diag.cliVersion ?? (diag.cliInstalled ? '설치됨' : '미설치')}</span>
                </div>
              </div>
            )}

            <div className="list-stack" style={{ gap: 8 }}>
              {(diag?.environments ?? []).map((item) => {
                const mappedType = mapEnvIdToWorkerType(item.id);
                const selected = envType === mappedType && item.id !== 'docker-or-vm';
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`wizard-env-card ${selected ? 'selected' : ''}`}
                    onClick={() => {
                      setEnvType(mappedType);
                      if (item.id === 'windows-local-user' && diag) {
                        const existing = diag.existingLocalUsers[0];
                        setTargetOsUser(existing || 'agy_worker_b');
                      }
                    }}
                  >
                    <div className="item-title-row" style={{ marginBottom: 4 }}>
                      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                        <span className="pill">#{item.rank}</span>
                        <strong>{item.label}</strong>
                        {item.recommended && (
                          <span className="pill pill-success">권장 1순위</span>
                        )}
                        {item.availableNow ? (
                          <span className="pill pill-success">즉시 사용 가능</span>
                        ) : item.requiresReboot ? (
                          <span className="pill pill-warning">UAC + 1회 재부팅 필요</span>
                        ) : item.requiresAdmin ? (
                          <span className="pill pill-warning">1회 UAC 승인 필요</span>
                        ) : (
                          <span className="pill">구성 필요</span>
                        )}
                      </div>
                      <span className="mono muted" style={{ fontSize: 11 }}>
                        유휴 ~{item.estimatedIdleRamMb}MB / 활성 ~{item.estimatedActiveRamMb}MB · {item.estimatedDiskMb}MB
                      </span>
                    </div>
                    <div className="muted" style={{ fontSize: 12, textAlign: 'left' }}>
                      {item.officialSupportNote}
                    </div>
                    {item.blockers.length > 0 && (
                      <div style={{ fontSize: 11.5, color: 'var(--fg-warning)', marginTop: 4, textAlign: 'left' }}>
                        현재 제약: {item.blockers.join(' · ')}
                      </div>
                    )}
                  </button>
                );
              })}

              {/* Separate non-OAuth option */}
              <div className="row" style={{ gap: 8, flexWrap: 'wrap', paddingTop: 4 }}>
                <button
                  type="button"
                  className={`btn btn-sm ${envType === 'isolated-api-key' ? 'btn-primary' : ''}`}
                  onClick={() => setEnvType('isolated-api-key')}
                >
                  <KeyRound size={12} /> Gemini API Key 독립 프로세스
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${envType === 'isolated-adc' ? 'btn-primary' : ''}`}
                  onClick={() => setEnvType('isolated-adc')}
                >
                  <Server size={12} /> Vertex AI / ADC 독립 프로세스
                </button>
              </div>
            </div>

            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn" onClick={onClose}>
                닫기
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setPhase('configure')}
              >
                다음 (Step 3: 권한·세부 설정)
              </button>
            </div>
          </div>
        )}

        {/* Phase 2: Details, Permissions & Lifecycle Policy (Step 3) */}
        {phase === 'configure' && (
          <form className="list-stack" style={{ gap: 10 }} onSubmit={(e) => void handleProvisionCreate(e)}>
            <div className="item-title-row">
              <strong style={{ fontSize: 13 }}>
                Step 3. 실행 환경 세부 구성 및 권한·생명주기 정책 ({envType})
              </strong>
              <button type="button" className="btn btn-sm" onClick={() => setPhase('select_env')}>
                환경 다시 선택
              </button>
            </div>

            {chosenComparison && (
              <div className="notice" style={{ fontSize: 12 }}>
                <div>
                  <strong>보안·격리 원칙:</strong> Worker Gateway는 기본적으로 <span className="mono">127.0.0.1</span>{' '}
                  루프백으로만 바인딩되며, Coordinator 관리 API 호출 권한이 차단(<span className="mono">403</span>)됩니다. OAuth 토큰을 추출·복제하지 않으며 Windows 평문 비밀번호도 디스크에 저장하지 않습니다.
                </div>
              </div>
            )}

            <div className="grid-two">
              <div className="field">
                <label className="label">계정 별칭 *</label>
                <input
                  className="input"
                  placeholder="예: Google Pro 계정 B"
                  value={alias}
                  onChange={(e) => setAlias(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label className="label">기대 Google 이메일 (검증용, 선택)</label>
                <input
                  className="input mono"
                  placeholder="account-b@gmail.com"
                  value={expectedEmail}
                  onChange={(e) => setExpectedEmail(e.target.value)}
                />
              </div>
            </div>

            {envType === 'windows-local-user' && (
              <div className="field">
                <label className="label">독립 Windows 로컬 사용자 이름 *</label>
                <input
                  className="input mono"
                  placeholder="agy_worker_b"
                  value={targetOsUser}
                  onChange={(e) => setTargetOsUser(e.target.value)}
                  required
                />
                <span className="muted" style={{ fontSize: 11 }}>
                  기존에 만들어 둔 사용자가 있으면 그 이름을 입력하고, 없으면 1회 UAC 관리자 창에서 안전하게 새 사용자를 생성합니다 (재부팅 불필요).
                </span>
              </div>
            )}

            {envType === 'wsl2-distro' && (
              <div className="field">
                <label className="label">대상 WSL2 배포판 이름</label>
                <input
                  className="input mono"
                  placeholder="Ubuntu-24.04"
                  value={targetDistroOrHost}
                  onChange={(e) => setTargetDistroOrHost(e.target.value)}
                />
              </div>
            )}

            {envType === 'remote-peer' && (
              <div className="grid-two">
                <div className="field">
                  <label className="label">원격/SSH 터널 Worker URL *</label>
                  <input
                    className="input mono"
                    placeholder="http://127.0.0.1:3101"
                    value={targetDistroOrHost}
                    onChange={(e) => setTargetDistroOrHost(e.target.value)}
                    required
                  />
                </div>
                <div className="field">
                  <label className="label">원격 Worker Bearer 토큰 *</label>
                  <input
                    className="input mono"
                    type="password"
                    placeholder="원격 gateway.json 토큰"
                    value={peerToken}
                    onChange={(e) => setPeerToken(e.target.value)}
                    required
                  />
                </div>
              </div>
            )}

            {(envType === 'isolated-api-key' || envType === 'isolated-adc') && (
              <>
                <div className="field">
                  <label className="label">인증 환경 변수 이름 (값은 호스트 환경 변수에서만 참조)</label>
                  <input
                    className="input mono"
                    value={envVarRef}
                    onChange={(e) => setEnvVarRef(e.target.value)}
                  />
                </div>
                {envType === 'isolated-adc' && (
                  <div className="grid-two">
                    <div className="field">
                      <label className="label">GCP Project ID</label>
                      <input
                        className="input mono"
                        value={gcpProject}
                        onChange={(e) => setGcpProject(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label className="label">GCP Location</label>
                      <input
                        className="input mono"
                        value={gcpLocation}
                        onChange={(e) => setGcpLocation(e.target.value)}
                      />
                    </div>
                  </div>
                )}
              </>
            )}

            <div className="grid-two">
              <label className="row" style={{ gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={autoStartAtBoot}
                  onChange={(e) => setAutoStartAtBoot(e.target.checked)}
                />
                PC 부팅/게이트웨이 시작 시 Worker 자동 기동·복구
              </label>
              <label className="row" style={{ gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={lazyStart}
                  onChange={(e) => setLazyStart(e.target.checked)}
                />
                계정 전환 시 필요하면 자동 기동 (Lazy Start)
              </label>
            </div>

            <div className="field">
              <label className="label">유휴 자동 중지 시간 (분, 0=항상 상시 유지, 활성/진행 중 작업은 절대 중지 안 함)</label>
              <select
                className="input"
                value={idleTimeoutMinutes}
                onChange={(e) => setIdleTimeoutMinutes(Number(e.target.value))}
              >
                <option value={0}>0분 (상시 유지)</option>
                <option value={15}>15분 유휴 시 자동 절전</option>
                <option value={30}>30분 유휴 시 자동 절전</option>
                <option value={60}>60분 유휴 시 자동 절전</option>
              </select>
            </div>

            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn" onClick={() => setPhase('select_env')}>
                이전
              </button>
              <button type="submit" className="btn btn-primary" disabled={Boolean(busy)}>
                <Wand2 size={13} />
                {busy === 'provision' ? '구성 생성 중...' : 'Step 4–6. 프로비저닝 스크립트·토큰 생성'}
              </button>
            </div>
          </form>
        )}

        {/* Phase 3: Admin Approval / OS Setup / Loopback Connection Verification (Steps 4-6) */}
        {phase === 'setup_runtime' && worker && (
          <div className="list-stack" style={{ gap: 10 }}>
            <div className="item-title-row">
              <strong style={{ fontSize: 13 }}>
                Step 4–6. 독립 실행 환경 구성 · Gateway 연결 검증 ({worker.alias})
              </strong>
              <span className="pill pill-info">{worker.lifecycleState}</span>
            </div>

            {worker.plan && (
              <div className="notice" style={{ fontSize: 12 }}>
                <div>
                  <strong>할당된 루프백 Worker Gateway:</strong>{' '}
                  <span className="mono">{worker.workerUrl}</span> · 토큰 지문:{' '}
                  <span className="mono">{worker.tokenPreview}</span>
                  {worker.taskName && (
                    <>
                      {' '}
                      · Task: <span className="mono">{worker.taskName}</span>
                    </>
                  )}
                </div>
                {worker.plan.adminApprovalReason && (
                  <div style={{ marginTop: 4, color: 'var(--fg-warning)' }}>
                    <strong>관리자(UAC) 승인 사유:</strong> {worker.plan.adminApprovalReason}
                  </div>
                )}
              </div>
            )}

            {worker.lastError && (
              <div className="notice warning" style={{ fontSize: 12 }}>
                <AlertTriangle size={14} />
                <span>{worker.lastError}</span>
              </div>
            )}

            {worker.plan?.scriptPreview && (
              <div className="field">
                <div className="item-title-row">
                  <label className="label">생성된 공식 프로비저닝 스크립트 ({worker.plan.scriptPath ?? '가이드'})</label>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void copyText('스크립트', worker.plan?.scriptPreview ?? '')}
                  >
                    <Copy size={11} /> 스크립트 복사
                  </button>
                </div>
                <pre className="code-block" style={{ maxHeight: 200, overflow: 'auto', fontSize: 11 }}>
                  {worker.plan.scriptPreview}
                </pre>
              </div>
            )}

            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                {worker.plan?.scriptPath && worker.envType !== 'remote-peer' && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={Boolean(busy)}
                    onClick={() => void handleLaunchUac()}
                  >
                    <Terminal size={13} />
                    {busy === 'uac' ? 'UAC 창 여는 중...' : '1회 UAC 관리자 승인 실행'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-success"
                  disabled={Boolean(busy)}
                  onClick={() => void handleCheckActivation()}
                >
                  <RefreshCw size={13} className={busy === 'check-activation' ? 'spin' : ''} />
                  {busy === 'check-activation' ? '연결 확인 중...' : '활성화·Gateway 연결 확인'}
                </button>
              </div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setPhase('oauth')}
              >
                수동으로 다음 (Step 7 OAuth)
              </button>
            </div>
          </div>
        )}

        {/* Phase 4: Official Google OAuth inside Isolated Worker (Step 7) */}
        {phase === 'oauth' && worker && (
          <div className="list-stack" style={{ gap: 10 }}>
            <div className="item-title-row">
              <strong style={{ fontSize: 13 }}>
                Step 7. 격리 Worker 내부 최초 Google OAuth 로그인 ({worker.alias})
              </strong>
              <span className="pill pill-info">{authSession?.status ?? worker.lifecycleState}</span>
            </div>

            <div className="notice" style={{ fontSize: 12 }}>
              <div>
                <strong>중요:</strong> 이 로그인은 선택하신 독립 실행 환경(
                <span className="mono">{worker.osUser ?? worker.workerUrl}</span>) 내부에서 공식{' '}
                <span className="mono">agy acp --login</span>을 직접 실행합니다. 호스트 기본 계정의 세션·키링과는 완전히 분리됩니다. 로그인 완료 후에는 브라우저 재실행 없이 자동 전환됩니다.
              </div>
            </div>

            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={Boolean(busy)}
                onClick={() => void handleStartOAuth()}
              >
                <KeyRound size={13} />
                {busy === 'start-oauth' ? 'OAuth URL 발급 중...' : '공식 Google OAuth URL 생성/재시작'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={Boolean(busy)}
                onClick={() => void handleCheckActivation()}
              >
                <RefreshCw size={12} /> 로그인 완료 즉시 확인
              </button>
            </div>

            {authSession?.authUrl && (
              <div className="card" style={{ padding: 10 }}>
                <div className="item-title-row" style={{ marginBottom: 6 }}>
                  <strong style={{ fontSize: 12.5 }}>발급된 Google 인증 URL</strong>
                  <div className="row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void copyText('OAuth URL', authSession.authUrl ?? '')}
                    >
                      <Copy size={11} /> 복사
                    </button>
                    <a
                      className="btn btn-sm btn-primary"
                      href={authSession.authUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <ExternalLink size={11} /> 브라우저에서 계정 B 로그인
                    </a>
                  </div>
                </div>
                <div className="mono muted" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                  {authSession.authUrl}
                </div>
              </div>
            )}

            {authSession && (
              <form className="row" style={{ gap: 6 }} onSubmit={(e) => void handleSubmitManualCode(e)}>
                <input
                  className="input mono"
                  placeholder="로컬 콜백이 자동 전달되지 않으면 리디렉션 URL 또는 인증 코드를 붙여넣으세요"
                  value={manualAuthInput}
                  onChange={(e) => setManualAuthInput(e.target.value)}
                />
                <button type="submit" className="btn btn-sm" disabled={!manualAuthInput.trim() || Boolean(busy)}>
                  코드 전달
                </button>
              </form>
            )}

            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn" onClick={() => setPhase('setup_runtime')}>
                이전 단계
              </button>
              <button type="button" className="btn btn-primary" onClick={() => setPhase('verify')}>
                Step 8–12. 3관문 검증으로 이동
              </button>
            </div>
          </div>
        )}

        {/* Phase 5 & 6: 3-Gate Certification & Final Status (Steps 8-12) */}
        {(phase === 'verify' || phase === 'done') && worker && (
          <div className="list-stack" style={{ gap: 10 }}>
            <div className="item-title-row">
              <strong style={{ fontSize: 13 }}>
                Step 8–12. 인증·독립성·실제 모델 호출 3관문 검증 및 Broker 자동 등록
              </strong>
              {worker.supportsAutoSwitch ? (
                <span className="pill pill-success">
                  <ShieldCheck size={12} /> 자동 전환 준비 완료
                </span>
              ) : (
                <span className="pill pill-warning">
                  <ShieldAlert size={12} /> 검증 대기 / 차단됨
                </span>
              )}
            </div>

            <div className="gate-pill-row">
              <span className={`pill ${worker.authVerified ? 'pill-success' : 'pill-danger'}`}>
                {worker.authVerified ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                1) 공식 인증 유효 ({worker.verifiedEmail ?? '미확인'})
              </span>
              <span className={`pill ${worker.isolationVerified ? 'pill-success' : 'pill-danger'}`}>
                {worker.isolationVerified ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                2) OS·키링 독립 ({worker.osUser ?? '-'} @ {worker.distroOrHost ?? '-'})
              </span>
              <span className={`pill ${worker.modelCallVerified ? 'pill-success' : 'pill-danger'}`}>
                {worker.modelCallVerified ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                3) 실제 모델 호출 성공
              </span>
            </div>

            {worker.lastError && (
              <div className="notice warning" style={{ fontSize: 12 }}>
                <AlertTriangle size={14} />
                <span>{worker.lastError}</span>
              </div>
            )}

            {verifyResult?.modelCheck && (
              <div className="card" style={{ padding: 10, fontSize: 12 }}>
                <div className="item-title-row" style={{ marginBottom: 4 }}>
                  <strong>실제 모델 호출 응답 ({verifyResult.modelCheck.model})</strong>
                  <span className="mono muted">
                    {verifyResult.modelCheck.latencyMs}ms · {verifyResult.modelCheck.source}
                  </span>
                </div>
                <div className="mono" style={{ fontSize: 11.5 }}>
                  {verifyResult.modelCheck.ok
                    ? `응답: ${verifyResult.modelCheck.responsePreview || 'OK'}`
                    : `실패: ${verifyResult.modelCheck.error}`}
                </div>
              </div>
            )}

            <div className="field">
              <label className="label">테스트 모델 지정 (비워두면 Worker 기본 모델 사용)</label>
              <input
                className="input mono"
                placeholder="예: gemini-4-hydrogen-low"
                value={verifyModel}
                onChange={(e) => setVerifyModel(e.target.value)}
              />
            </div>

            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={Boolean(busy)}
                onClick={() => void handleVerify3Gate()}
              >
                <ShieldCheck size={13} />
                {busy === 'verify' ? '실제 모델 호출 및 3관문 검증 중...' : '3관문 통합 검증 및 자동 전환 활성화'}
              </button>
              <button type="button" className="btn" onClick={onClose}>
                닫기
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
