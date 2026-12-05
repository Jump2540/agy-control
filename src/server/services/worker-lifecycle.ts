import crypto from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AgyEventType,
  HostProvisioningDiagnostics,
  ManagedWorkerRecord,
  RuntimeDescriptor,
  RuntimeWorkerIdentity,
  WorkerAuthLoginSession,
  WorkerEnvironmentType,
  WorkerLifecycleSnapshot,
  WorkerTelemetrySnapshot,
  WorkerVerifyModelResult,
} from '../../shared/types.js';
import { APP_VERSION, compareSemver } from '../../shared/version.js';
import type { AntigravityApiClient } from '../antigravity-api.js';
import {
  type AntigravityPaths,
  getDirectorySizeBytes,
  pathExists,
  readJsonFile,
  sanitizeSlug,
  writeJsonAtomic,
} from '../paths.js';
import { maskToken } from '../../integrations/store.js';
import { resolveAgyCliBinary, runAgyHeadlessPrompt } from './quota.js';
import type { RuntimeBroker } from './runtime-broker.js';
import {
  allocateFreeLoopbackPort,
  controlWindowsScheduledTask,
  createWorkerProvisioningArtifacts,
  launchElevatedSetupPrompt,
  probeHostProvisioningDiagnostics,
  probeWindowsUserAndTaskState,
  windowsProgramDataWorkerDir,
} from './worker-provisioner.js';

const execFileAsync = promisify(execFile);

async function sealWorkerToken(token: string): Promise<string> {
  if (process.platform === 'win32' && process.env.AGY_FAST_DIAGNOSTICS !== '1') {
    try {
      const b64 = Buffer.from(token, 'utf8').toString('base64');
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String('${b64}'); [Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser))`,
        ],
        { timeout: 6000, windowsHide: true },
      );
      const enc = stdout.trim();
      if (enc) return `dpapi:${enc}`;
    } catch {
      // fallback cleanly if DPAPI unavailable in current context
    }
  }
  return token;
}

async function unsealWorkerToken(stored: string): Promise<string> {
  if (!stored.startsWith('dpapi:')) return stored;
  const enc = stored.slice('dpapi:'.length).trim();
  if (process.platform !== 'win32' || !enc) return '';
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String('${enc}'); [Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser))`,
      ],
      { timeout: 6000, windowsHide: true },
    );
    return stdout.trim();
  } catch {
    return '';
  }
}

const WORKERS_FILE = 'workers-registry.json';
const WORKER_SECRETS_FILE = 'worker-secrets.json';

interface WorkersRegistryFile {
  workers: ManagedWorkerRecord[];
}

interface WorkerSecretsFile {
  tokens: Record<string, string>;
}

function accountsFile(paths: AntigravityPaths, name: string): string {
  return path.join(paths.pluginDataDir, 'accounts', name);
}

// Track CPU sample delta for honest process CPU% reporting
let lastCpuUsage = process.cpuUsage();
let lastCpuSampleMs = Date.now();

/**
 * Collects real CPU %, RSS memory, heap, disk usage, version compatibility,
 * and authentication freshness for this running Worker/Coordinator process.
 */
export async function collectSelfWorkerTelemetry(
  paths: AntigravityPaths,
  coordinatorVersion?: string,
  authCheck?: { hasValidAuth: boolean | null; authExpired: boolean },
): Promise<WorkerTelemetrySnapshot> {
  const nowMs = Date.now();
  const elapsedMs = Math.max(100, nowMs - lastCpuSampleMs);
  const deltaCpu = process.cpuUsage(lastCpuUsage);
  lastCpuUsage = process.cpuUsage();
  lastCpuSampleMs = nowMs;
  const cpuMs = (deltaCpu.user + deltaCpu.system) / 1000;
  const cpuPercent = Math.min(
    100,
    Math.round((cpuMs / elapsedMs / Math.max(1, os.cpus().length)) * 1000) / 10,
  );

  const mem = process.memoryUsage();
  const [brainBytes, cliBin] = await Promise.all([
    getDirectorySizeBytes(path.join(paths.appDataDir, 'brain'), 2).catch(() => 0),
    resolveAgyCliBinary(paths),
  ]);
  const pluginBytes = await getDirectorySizeBytes(paths.pluginDataDir, 2).catch(() => 0);

  const coordVer = coordinatorVersion?.trim() || APP_VERSION;
  const compatible = compareSemver(APP_VERSION, coordVer) >= 0;

  let tokenRefreshState: WorkerTelemetrySnapshot['tokenRefreshState'] = 'unknown';
  if (authCheck?.authExpired || authCheck?.hasValidAuth === false) {
    tokenRefreshState = 'reauth_required';
  } else if (authCheck?.hasValidAuth === true) {
    tokenRefreshState = 'valid';
  }

  return {
    checkedAt: new Date().toISOString(),
    workerVersion: APP_VERSION,
    coordinatorVersion: coordVer,
    versionCompatible: compatible,
    pid: process.pid,
    uptimeSeconds: Math.round(process.uptime()),
    cpuPercent,
    memoryRssBytes: mem.rss,
    memoryHeapUsedBytes: mem.heapUsed,
    diskBytes: brainBytes + pluginBytes,
    cliVersion: cliBin ? 'installed' : null,
    tokenRefreshState,
  };
}

/**
 * Runs an actual lightweight model inference check on this Worker runtime
 * via official `agy -p` (or configured LS) to prove functional OAuth capability.
 */
export async function verifySelfWorkerModel(
  paths: AntigravityPaths,
  _api: AntigravityApiClient,
  options?: { prompt?: string; model?: string },
): Promise<WorkerVerifyModelResult> {
  return runAgyHeadlessPrompt(paths, {
    prompt: options?.prompt?.trim() || 'Reply strictly with OK',
    model: options?.model?.trim() || undefined,
    timeoutMs: 45_000,
  });
}

/**
 * Manages official interactive OAuth terminal login (`agy acp --login`) on the local/Worker host.
 * Extracts ONLY official browser authorization URLs if printed; never extracts/reads OAuth tokens.
 */
export class SelfOAuthLoginManager {
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private session: WorkerAuthLoginSession = {
    workerId: 'local',
    status: 'idle',
    authUrl: null,
    outputTail: [],
    startedAt: null,
    completedAt: null,
    error: null,
  };

  getStatus(workerId = 'local'): WorkerAuthLoginSession {
    return { ...this.session, workerId };
  }

  async start(paths: AntigravityPaths, workerId = 'local'): Promise<WorkerAuthLoginSession> {
    this.stop();
    const cliBin = await resolveAgyCliBinary(paths);
    if (!cliBin) {
      this.session = {
        workerId,
        status: 'failed',
        authUrl: null,
        outputTail: [],
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        error: 'Antigravity CLI (`agy`)가 설치되어 있지 않습니다.',
      };
      return this.getStatus(workerId);
    }

    const now = new Date().toISOString();
    this.session = {
      workerId,
      status: 'starting',
      authUrl: null,
      outputTail: [],
      startedAt: now,
      completedAt: null,
      error: null,
    };

    const isNode = cliBin.endsWith('.mjs') || cliBin.endsWith('.js');
    const cmd = isNode ? process.execPath : cliBin;
    const args = isNode ? [cliBin, 'acp', '--login'] : ['acp', '--login'];

    const child = spawn(cmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.session.status = 'awaiting_user_login';

    const captureChunk = (raw: Buffer) => {
      const text = raw.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        const clean = line.trim();
        if (!clean) continue;
        // Redact any token/code query strings if echoed accidentally
        const redacted = clean.replace(/(token|secret|code)=([^&\s]+)/gi, '$1=***');
        this.session.outputTail.push(redacted.slice(0, 220));
        if (this.session.outputTail.length > 20) {
          this.session.outputTail.shift();
        }
        const urlMatch = clean.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i) ||
          clean.match(/https?:\/\/[^\s"'<>]+/i);
        if (urlMatch && !this.session.authUrl) {
          this.session.authUrl = urlMatch[0];
        }
      }
    };

    child.stdout?.on('data', captureChunk);
    child.stderr?.on('data', captureChunk);

    child.on('exit', (code) => {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.child = null;
      this.session.completedAt = new Date().toISOString();
      if (code === 0) {
        this.session.status = 'completed';
        this.session.error = null;
      } else if (this.session.status !== 'failed') {
        this.session.status = 'failed';
        this.session.error = `agy acp --login 종료 코드: ${String(code)}`;
      }
    });

    child.on('error', (err) => {
      this.child = null;
      this.session.status = 'failed';
      this.session.completedAt = new Date().toISOString();
      this.session.error = err.message;
    });

    // Hard timeout 5 minutes to avoid orphaned login children
    this.timer = setTimeout(() => {
      if (this.child) {
        this.child.kill();
        this.child = null;
        this.session.status = 'failed';
        this.session.completedAt = new Date().toISOString();
        this.session.error = 'OAuth 로그인 대기 시간(5분)이 초과되었습니다.';
      }
    }, 300_000);
    this.timer.unref();

    return this.getStatus(workerId);
  }

  submitCode(codeOrInput: string): boolean {
    if (!this.child || !this.child.stdin || this.child.killed) return false;
    this.child.stdin.write(`${codeOrInput.trim()}\n`);
    return true;
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        // ignore
      }
      this.child = null;
    }
  }
}

/**
 * Coordinates automatic provisioning, 3-gate verification (auth + independence + model call),
 * boot/lazy startup, idle suspension (protecting active tasks), telemetry, crash recovery,
 * and clean deprovisioning for isolated Workers.
 */
export class WorkerLifecycleManager {
  private readonly broker: RuntimeBroker;
  private readonly getPathsFn: () => Promise<AntigravityPaths>;
  private readonly emitEventFn: (
    type: AgyEventType,
    summary: string,
    payload?: Record<string, unknown>,
  ) => Promise<void>;

  private cachedDiagnostics: HostProvisioningDiagnostics | null = null;
  private readonly manuallyStoppedWorkers = new Set<string>();
  private healthTimer: NodeJS.Timeout | null = null;

  constructor(options: {
    broker: RuntimeBroker;
    getPaths: () => Promise<AntigravityPaths>;
    emitEvent: (
      type: AgyEventType,
      summary: string,
      payload?: Record<string, unknown>,
    ) => Promise<void>;
  }) {
    this.broker = options.broker;
    this.getPathsFn = options.getPaths;
    this.emitEventFn = options.emitEvent;
  }

  private async readWorkers(paths: AntigravityPaths): Promise<ManagedWorkerRecord[]> {
    const raw = await readJsonFile<WorkersRegistryFile>(
      accountsFile(paths, WORKERS_FILE),
      { workers: [] },
    );
    return Array.isArray(raw.workers) ? raw.workers : [];
  }

  private async writeWorkers(
    paths: AntigravityPaths,
    workers: ManagedWorkerRecord[],
  ): Promise<void> {
    await writeJsonAtomic(accountsFile(paths, WORKERS_FILE), { workers });
  }

  private async readWorkerTokens(paths: AntigravityPaths): Promise<Record<string, string>> {
    const raw = await readJsonFile<Partial<WorkerSecretsFile>>(
      accountsFile(paths, WORKER_SECRETS_FILE),
      {},
    );
    const map = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(map)) {
      if (typeof v === 'string' && v) {
        out[k] = await unsealWorkerToken(v);
      }
    }
    return out;
  }

  private async saveWorkerToken(
    paths: AntigravityPaths,
    workerId: string,
    token: string,
  ): Promise<void> {
    const raw = await readJsonFile<Partial<WorkerSecretsFile>>(
      accountsFile(paths, WORKER_SECRETS_FILE),
      {},
    );
    const existingRaw = raw.tokens && typeof raw.tokens === 'object' ? { ...raw.tokens } : {};
    existingRaw[workerId] = await sealWorkerToken(token);
    await writeJsonAtomic(accountsFile(paths, WORKER_SECRETS_FILE), { tokens: existingRaw });
  }

  private async deleteWorkerToken(paths: AntigravityPaths, workerId: string): Promise<void> {
    const raw = await readJsonFile<Partial<WorkerSecretsFile>>(
      accountsFile(paths, WORKER_SECRETS_FILE),
      {},
    );
    const existingRaw = raw.tokens && typeof raw.tokens === 'object' ? { ...raw.tokens } : {};
    if (workerId in existingRaw) {
      delete existingRaw[workerId];
      await writeJsonAtomic(accountsFile(paths, WORKER_SECRETS_FILE), { tokens: existingRaw });
    }
  }

  private async workerFetch<T>(
    paths: AntigravityPaths,
    worker: ManagedWorkerRecord,
    method: 'GET' | 'POST',
    apiPath: string,
    body?: unknown,
    timeoutMs = 10_000,
  ): Promise<T> {
    const tokens = await this.readWorkerTokens(paths);
    const token = tokens[worker.workerId] ?? '';
    if (!token) {
      throw new Error(`Worker '${worker.alias}'의 Bearer 토큰이 없습니다.`);
    }
    const res = await fetch(`${worker.workerUrl}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      throw new Error(
        typeof parsed.error === 'string'
          ? parsed.error
          : `Worker ${method} ${apiPath} failed (${res.status})`,
      );
    }
    return parsed as T;
  }

  async getDiagnostics(forceRefresh = false): Promise<HostProvisioningDiagnostics> {
    if (this.cachedDiagnostics && !forceRefresh) {
      return this.cachedDiagnostics;
    }
    const paths = await this.getPathsFn();
    const diag = await probeHostProvisioningDiagnostics(paths);
    this.cachedDiagnostics = diag;
    return diag;
  }

  async getSnapshot(refreshDiagnostics = false): Promise<WorkerLifecycleSnapshot> {
    const paths = await this.getPathsFn();
    const [diagnostics, workers] = await Promise.all([
      this.getDiagnostics(refreshDiagnostics),
      this.readWorkers(paths),
    ]);
    return {
      diagnostics,
      workers,
      updatedAt: new Date().toISOString(),
    };
  }

  private async resolveGatewayBundlePaths(paths: AntigravityPaths): Promise<{
    gatewayScriptPath: string;
    uiHtmlPath: string;
  }> {
    const pluginRoot = path.join(paths.configDir, 'plugins', 'agy-control', 'dist');
    const workspaceRoot = paths.workspaceDirs[0];
    const candidates = [
      path.join(pluginRoot, 'gateway.mjs'),
      ...(workspaceRoot ? [path.join(workspaceRoot, 'dist', 'gateway.mjs')] : []),
      path.resolve(process.cwd(), 'dist', 'gateway.mjs'),
    ];
    let gatewayScriptPath = candidates[0];
    for (const c of candidates) {
      if (await pathExists(c)) {
        gatewayScriptPath = c;
        break;
      }
    }
    const uiCandidates = [
      path.join(path.dirname(gatewayScriptPath), 'ui', 'index.html'),
      path.join(pluginRoot, 'ui', 'index.html'),
      path.resolve(process.cwd(), 'dist', 'ui', 'index.html'),
    ];
    let uiHtmlPath = uiCandidates[0];
    for (const c of uiCandidates) {
      if (await pathExists(c)) {
        uiHtmlPath = c;
        break;
      }
    }
    return { gatewayScriptPath, uiHtmlPath };
  }

  /**
   * Provisions an independent Worker environment (Windows local user, WSL2 distro,
   * remote peer, or isolated env process) cleanly with loopback-only security.
   */
  async provisionWorker(input: {
    alias: string;
    envType: WorkerEnvironmentType;
    targetOsUser?: string;
    targetDistroOrHost?: string;
    peerToken?: string;
    expectedEmail?: string;
    envVarRef?: string;
    gcpProject?: string;
    gcpLocation?: string;
    autoStartAtBoot?: boolean;
    lazyStart?: boolean;
    idleTimeoutMinutes?: number;
    launchUac?: boolean;
  }): Promise<ManagedWorkerRecord> {
    const alias = input.alias.trim();
    if (!alias) {
      throw new Error('Worker 별칭을 입력하세요.');
    }

    const paths = await this.getPathsFn();
    const existing = await this.readWorkers(paths);
    const diag = await this.getDiagnostics(true);

    // Handle isolated API-Key / ADC directly through RuntimeBroker + record ManagedWorker
    if (input.envType === 'isolated-api-key' || input.envType === 'isolated-adc') {
      const rt = await this.broker.registerRuntime({
        alias,
        driver: input.envType,
        expectedEmail: input.expectedEmail,
        envVarRef: input.envVarRef,
        gcpProject: input.gcpProject,
        gcpLocation: input.gcpLocation,
        autoRestartEnabled: true,
      });
      const now = new Date().toISOString();
      const rec: ManagedWorkerRecord = {
        workerId: `wrk-${sanitizeSlug(alias).slice(0, 18)}-${crypto.randomBytes(2).toString('hex')}`,
        runtimeId: rt.runtimeId,
        alias: rt.alias,
        envType: input.envType,
        osUser: os.userInfo().username,
        distroOrHost: os.hostname(),
        bindHost: 'stdio',
        port: 0,
        workerUrl: '',
        dataDir: rt.appDataDir || paths.pluginDataDir,
        taskName: null,
        autoStartAtBoot: Boolean(input.autoStartAtBoot),
        lazyStart: input.lazyStart !== false,
        idleTimeoutMinutes: input.idleTimeoutMinutes ?? 0,
        lifecycleState: rt.status === 'online' ? 'online' : 'stopped',
        authVerified: rt.supportsAutoSwitch,
        isolationVerified: true,
        modelCallVerified: false,
        supportsAutoSwitch: false,
        verifiedEmail: rt.verifiedEmail,
        expectedEmail: input.expectedEmail?.trim() || null,
        userTierName: rt.userTierName,
        lastModelCheckAt: null,
        lastModelResponsePreview: null,
        tokenPreview: null,
        telemetry: null,
        plan: null,
        lastIdleActiveAt: now,
        lastRestartAt: null,
        restartCount: 0,
        lastError: rt.errorMessage,
        createdAt: now,
        updatedAt: now,
      };
      existing.push(rec);
      await this.writeWorkers(paths, existing);
      await this.emitEventFn(
        'worker.provisioned',
        `독립 프로세스 Worker 등록: ${rec.alias} (${rec.envType})`,
        { workerId: rec.workerId, envType: rec.envType },
      );
      return rec;
    }

    const workerId = `wrk-${sanitizeSlug(alias).slice(0, 16) || 'worker'}-${crypto
      .randomBytes(3)
      .toString('hex')}`;
    const usedPorts = existing.map((w) => w.port).filter((p) => p > 0);
    const port =
      input.envType === 'remote-peer'
        ? (() => {
            try {
              const u = new URL((input.targetDistroOrHost ?? '').trim());
              return Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
            } catch {
              return 3101;
            }
          })()
        : await allocateFreeLoopbackPort(usedPorts);

    if (input.envType === 'remote-peer') {
      const cleanUrl = (input.targetDistroOrHost ?? '').trim().replace(/\/+$/, '');
      if (!cleanUrl || (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://'))) {
        throw new Error('원격 Worker URL(http:// 또는 https://)을 입력하세요.');
      }
      if (!input.peerToken?.trim()) {
        throw new Error('원격 Worker Bearer 토큰을 입력하세요.');
      }
    }

    const { gatewayScriptPath, uiHtmlPath } = await this.resolveGatewayBundlePaths(paths);
    const { plan, bearerToken } = await createWorkerProvisioningArtifacts(paths, {
      workerId,
      alias,
      envType: input.envType,
      targetOsUser: input.targetOsUser,
      targetDistroOrHost: input.targetDistroOrHost,
      port,
      autoStartAtBoot: Boolean(input.autoStartAtBoot),
      gatewayScriptPath,
      uiHtmlPath,
      agyCliPath: diag.cliPath,
      diagnostics: diag,
    });

    try {
      const effectiveToken =
        input.envType === 'remote-peer' && input.peerToken?.trim()
          ? input.peerToken.trim()
          : bearerToken;
      await this.saveWorkerToken(paths, workerId, effectiveToken);

      const now = new Date().toISOString();
      const rec: ManagedWorkerRecord = {
        workerId,
        runtimeId: null,
        alias,
        envType: input.envType,
        osUser: plan.targetOsUser,
        distroOrHost: plan.targetDistroOrHost,
        bindHost: plan.bindHost,
        port: plan.port,
        workerUrl: plan.workerUrl,
        dataDir: plan.dataDir,
        taskName: plan.taskName,
        autoStartAtBoot: Boolean(input.autoStartAtBoot),
        lazyStart: Boolean(input.lazyStart),
        idleTimeoutMinutes: input.idleTimeoutMinutes ?? 0,
        lifecycleState:
          input.envType === 'remote-peer'
            ? 'awaiting_oauth'
            : plan.requiresAdminApproval
              ? 'awaiting_admin_approval'
              : 'provisioning',
        authVerified: false,
        isolationVerified: false,
        modelCallVerified: false,
        supportsAutoSwitch: false,
        verifiedEmail: null,
        expectedEmail: input.expectedEmail?.trim() || null,
        userTierName: null,
        lastModelCheckAt: null,
        lastModelResponsePreview: null,
        tokenPreview: maskToken(effectiveToken),
        telemetry: null,
        plan,
        lastIdleActiveAt: now,
        lastRestartAt: null,
        restartCount: 0,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };

      existing.push(rec);
      await this.writeWorkers(paths, existing);

      await this.emitEventFn(
        'worker.provisioned',
        `Worker 프로비저닝 계획 생성: ${rec.alias} (${rec.envType}, ${rec.workerUrl})`,
        {
          workerId: rec.workerId,
          envType: rec.envType,
          requiresAdminApproval: plan.requiresAdminApproval,
        },
      );

      if (input.launchUac && plan.scriptPath) {
        await launchElevatedSetupPrompt(plan.scriptPath).catch((err) => {
          rec.lastError = `UAC 관리자 승인 취소 또는 실행 실패: ${
            err instanceof Error ? err.message : String(err)
          }`;
        });
      }

      if (input.envType === 'remote-peer') {
        return this.checkWorkerActivation(workerId).catch(() => rec);
      }

      return rec;
    } catch (err) {
      // Atomic rollback on provisioning failure before Worker record persists
      await this.deleteWorkerToken(paths, workerId).catch(() => undefined);
      await fs.rm(plan.dataDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Triggers Windows UAC elevation prompt explicitly approved by user for provisioning.
   */
  async launchWorkerElevation(
    workerId: string,
  ): Promise<{ launched: boolean; message: string; scriptPath: string | null }> {
    const paths = await this.getPathsFn();
    const workers = await this.readWorkers(paths);
    const worker = workers.find((w) => w.workerId === workerId);
    if (!worker?.plan?.scriptPath) {
      throw new Error('이 Worker에는 실행할 UAC 프로비저닝 스크립트가 없습니다.');
    }
    await launchElevatedSetupPrompt(worker.plan.scriptPath);
    return {
      launched: true,
      message: 'Windows UAC 관리자 승인 창을 열었습니다. 완료 후 활성 확인을 눌러주세요.',
      scriptPath: worker.plan.scriptPath,
    };
  }

  /**
   * Verifies OS user / task activation and probes Worker HTTP health & identity.
   */
  async checkWorkerActivation(workerId: string): Promise<ManagedWorkerRecord> {
    const paths = await this.getPathsFn();
    const workers = await this.readWorkers(paths);
    const idx = workers.findIndex((w) => w.workerId === workerId);
    if (idx === -1) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);

    const worker = { ...workers[idx] };
    const now = new Date().toISOString();

    if (worker.envType === 'windows-local-user' && worker.osUser) {
      const state = await probeWindowsUserAndTaskState(worker.osUser, worker.taskName);
      if (!state.userExists || !state.taskExists) {
        worker.lifecycleState = 'awaiting_admin_approval';
        worker.lastError = !state.userExists
          ? `Windows 사용자 '${worker.osUser}'가 아직 생성되지 않았습니다. UAC 승인으로 setup-worker.ps1을 실행해 주세요.`
          : `Scheduled Task '${worker.taskName}'가 아직 등록되지 않았습니다.`;
        worker.updatedAt = now;
        workers[idx] = worker;
        await this.writeWorkers(paths, workers);
        return worker;
      }
      if (!state.taskRunning && worker.taskName) {
        await controlWindowsScheduledTask(worker.taskName, 'start').catch(() => undefined);
        await new Promise((r) => setTimeout(r, 1500));
      }
    }

    try {
      const healthRes = await fetch(`${worker.workerUrl}/api/v1/health`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!healthRes.ok) {
        throw new Error(`HTTP ${healthRes.status}`);
      }
      const identity = await this.workerFetch<RuntimeWorkerIdentity>(
        paths,
        worker,
        'GET',
        '/api/v1/runtime/identity',
        undefined,
        8000,
      );
      worker.osUser = identity.osUser;
      worker.distroOrHost = identity.hostname;
      worker.verifiedEmail = identity.verifiedEmail ?? worker.verifiedEmail;
      worker.userTierName = identity.userTierName ?? identity.planName;
      worker.authVerified = identity.hasValidAuth === true && !identity.authExpired;
      worker.lifecycleState = identity.authExpired
        ? 'reauth_required'
        : identity.hasValidAuth === true
          ? 'online'
          : 'awaiting_oauth';
      worker.lastError = null;
      worker.lastIdleActiveAt = now;
    } catch (err) {
      worker.lifecycleState = 'unreachable';
      worker.lastError = `Worker HTTP 응답 없음 (${worker.workerUrl}): ${
        err instanceof Error ? err.message : String(err)
      }`;
    }

    worker.updatedAt = now;
    workers[idx] = worker;
    await this.writeWorkers(paths, workers);
    return worker;
  }

  async startWorkerAuth(workerId: string): Promise<WorkerAuthLoginSession> {
    const paths = await this.getPathsFn();
    const workers = await this.readWorkers(paths);
    const worker = workers.find((w) => w.workerId === workerId);
    if (!worker) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);
    return this.workerFetch<WorkerAuthLoginSession>(
      paths,
      worker,
      'POST',
      '/api/v1/worker/auth/login',
      { workerId },
      12_000,
    );
  }

  async getWorkerAuthStatus(workerId: string): Promise<WorkerAuthLoginSession> {
    const paths = await this.getPathsFn();
    const workers = await this.readWorkers(paths);
    const worker = workers.find((w) => w.workerId === workerId);
    if (!worker) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);
    return this.workerFetch<WorkerAuthLoginSession>(
      paths,
      worker,
      'GET',
      '/api/v1/worker/auth/status',
      undefined,
      6000,
    );
  }

  async submitWorkerAuthCode(
    workerId: string,
    codeInput: string,
  ): Promise<WorkerAuthLoginSession> {
    const paths = await this.getPathsFn();
    const workers = await this.readWorkers(paths);
    const worker = workers.find((w) => w.workerId === workerId);
    if (!worker) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);
    return this.workerFetch<WorkerAuthLoginSession>(
      paths,
      worker,
      'POST',
      '/api/v1/worker/auth/submit',
      { workerId, input: codeInput },
      8000,
    );
  }

  /**
   * Executes strict 3-gate certification (auth + OS/keyring isolation + real model invocation)
   * and registers the certified Worker with RuntimeBroker for automatic switching.
   */
  async verifyWorkerAndRegister(
    workerId: string,
    options?: { model?: string; prompt?: string },
  ): Promise<{
    worker: ManagedWorkerRecord;
    runtime: RuntimeDescriptor | null;
    modelCheck: WorkerVerifyModelResult | null;
  }> {
    const paths = await this.getPathsFn();
    let workers = await this.readWorkers(paths);
    const idx = workers.findIndex((w) => w.workerId === workerId);
    if (idx === -1) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);

    let worker = { ...workers[idx] };
    const now = new Date().toISOString();

    if (worker.envType === 'isolated-api-key' || worker.envType === 'isolated-adc') {
      if (!worker.runtimeId) {
        throw new Error('연결된 Runtime ID가 없습니다.');
      }
      const rt = await this.broker.startRuntime(worker.runtimeId);
      worker.lifecycleState = rt.status === 'online' ? 'online' : 'error';
      worker.authVerified = rt.supportsAutoSwitch;
      worker.isolationVerified = true;
      worker.modelCallVerified = rt.status === 'online';
      worker.supportsAutoSwitch = rt.supportsAutoSwitch;
      worker.lastError = rt.errorMessage;
      worker.updatedAt = now;
      workers[idx] = worker;
      await this.writeWorkers(paths, workers);
      return { worker, runtime: rt, modelCheck: null };
    }

    // 1. Live identity + telemetry probe
    const [identity, telemetry] = await Promise.all([
      this.workerFetch<RuntimeWorkerIdentity>(
        paths,
        worker,
        'GET',
        '/api/v1/runtime/identity',
        undefined,
        10_000,
      ),
      this.workerFetch<WorkerTelemetrySnapshot>(
        paths,
        worker,
        'GET',
        `/api/v1/worker/telemetry?coordinatorVersion=${encodeURIComponent(APP_VERSION)}`,
        undefined,
        8000,
      ).catch(() => null),
    ]);

    worker.osUser = identity.osUser;
    worker.distroOrHost = identity.hostname;
    worker.telemetry = telemetry;
    worker.verifiedEmail = identity.verifiedEmail ?? worker.verifiedEmail;
    worker.userTierName = identity.userTierName ?? identity.planName;

    const authOk = identity.hasValidAuth === true && !identity.authExpired;
    worker.authVerified = authOk;

    // 2. Compare real OS user@hostname vs local primary (never trust user hints alone)
    const hostIdentity = await this.broker.buildLocalWorkerIdentity();
    const sameOsUserHost =
      identity.osUser.trim().toLowerCase() === hostIdentity.osUser.trim().toLowerCase() &&
      identity.hostname.trim().toLowerCase() === hostIdentity.hostname.trim().toLowerCase();
    worker.isolationVerified = authOk && !sameOsUserHost;

    // 3. Execute ACTUAL model inference call on the Worker runtime
    let modelCheck: WorkerVerifyModelResult | null = null;
    if (authOk) {
      modelCheck = await this.workerFetch<WorkerVerifyModelResult>(
        paths,
        worker,
        'POST',
        '/api/v1/worker/verify-model',
        { model: options?.model, prompt: options?.prompt },
        50_000,
      );
      worker.modelCallVerified = Boolean(modelCheck.ok);
      worker.lastModelCheckAt = now;
      worker.lastModelResponsePreview = modelCheck.ok
        ? modelCheck.responsePreview || 'OK'
        : modelCheck.error || 'failed';
    } else {
      worker.modelCallVerified = false;
    }

    // 4. Register/refresh RuntimeBroker ONLY honestly matching verified isolation & auth
    const tokens = await this.readWorkerTokens(paths);
    const peerToken = tokens[worker.workerId];
    const brokerDriver =
      worker.envType === 'windows-local-user' ? 'os-user-worker' : 'vm-peer-worker';

    let rt: RuntimeDescriptor | null = null;
    if (worker.runtimeId) {
      rt = await this.broker.probeRuntime(worker.runtimeId).catch(() => null);
    }
    if (!rt && peerToken) {
      rt = await this.broker.registerRuntime({
        alias: worker.alias,
        driver: brokerDriver,
        peerUrl: worker.workerUrl,
        peerToken,
        expectedEmail: worker.expectedEmail ?? undefined,
      });
      worker.runtimeId = rt.runtimeId;
    }

    worker.supportsAutoSwitch = Boolean(
      worker.authVerified &&
        worker.isolationVerified &&
        worker.modelCallVerified &&
        rt?.supportsAutoSwitch,
    );
    worker.lifecycleState = identity.authExpired
      ? 'reauth_required'
      : !worker.authVerified
        ? 'awaiting_oauth'
        : worker.supportsAutoSwitch
          ? 'online'
          : sameOsUserHost
            ? 'error'
            : 'online';

    worker.lastError = sameOsUserHost
      ? '공유 OS 키링 감지: 동일 Windows 사용자/호스트에서는 독립 OAuth 인증이 성립하지 않습니다.'
      : !worker.authVerified
        ? '이 Worker에서 Google OAuth 로그인이 완료되지 않았거나 만료되었습니다.'
        : !worker.modelCallVerified
          ? `실제 모델 호출 검증 실패: ${modelCheck?.error ?? 'unknown error'}`
          : null;
    worker.updatedAt = now;

    workers = await this.readWorkers(paths);
    const curIdx = workers.findIndex((w) => w.workerId === workerId);
    if (curIdx !== -1) {
      workers[curIdx] = worker;
      await this.writeWorkers(paths, workers);
    }

    return { worker, runtime: rt, modelCheck };
  }

  async startWorker(workerId: string): Promise<ManagedWorkerRecord> {
    const paths = await this.getPathsFn();
    const workers = await this.readWorkers(paths);
    const idx = workers.findIndex((w) => w.workerId === workerId);
    if (idx === -1) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);
    const worker = { ...workers[idx] };
    this.manuallyStoppedWorkers.delete(workerId);

    if (worker.envType === 'windows-local-user' && worker.taskName) {
      await controlWindowsScheduledTask(worker.taskName, 'start');
      await new Promise((r) => setTimeout(r, 1500));
    } else if (
      (worker.envType === 'isolated-api-key' || worker.envType === 'isolated-adc') &&
      worker.runtimeId
    ) {
      await this.broker.startRuntime(worker.runtimeId);
    }

    const updated = await this.checkWorkerActivation(workerId);
    if (updated.runtimeId) {
      await this.broker.startRuntime(updated.runtimeId).catch(() => undefined);
    }
    await this.emitEventFn('worker.started', `Worker 시작됨: ${updated.alias}`, {
      workerId,
      lifecycleState: updated.lifecycleState,
    });
    return updated;
  }

  async stopWorker(
    workerId: string,
    options?: { force?: boolean },
  ): Promise<ManagedWorkerRecord> {
    const paths = await this.getPathsFn();
    const workers = await this.readWorkers(paths);
    const idx = workers.findIndex((w) => w.workerId === workerId);
    if (idx === -1) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);
    const worker = { ...workers[idx] };

    // Protect ongoing conversations before stopping unless explicit `force: true`
    if (worker.runtimeId && !options?.force) {
      const snap = await this.broker.getSnapshot(false);
      const rt = snap.runtimes.find((r) => r.runtimeId === worker.runtimeId);
      if (rt && rt.runningConversationsCount > 0) {
        throw new Error(
          `진행 중인 작업 보호: Worker '${worker.alias}'에서 ${rt.runningConversationsCount}개 대화가 실행 중입니다. 강제 중지하려면 force=true가 필요합니다.`,
        );
      }
    }

    this.manuallyStoppedWorkers.add(workerId);
    if (worker.envType === 'windows-local-user' && worker.taskName) {
      await controlWindowsScheduledTask(worker.taskName, 'stop').catch(() => undefined);
    }
    if (worker.runtimeId) {
      await this.broker.stopRuntime(worker.runtimeId).catch(() => undefined);
    }

    const latest = await this.readWorkers(paths);
    const wIdx = latest.findIndex((w) => w.workerId === workerId);
    if (wIdx !== -1) {
      latest[wIdx].lifecycleState = 'stopped';
      latest[wIdx].updatedAt = new Date().toISOString();
      await this.writeWorkers(paths, latest);
    }
    await this.emitEventFn('worker.stopped', `Worker 중지됨: ${worker.alias}`, { workerId });
    return latest[wIdx] ?? { ...worker, lifecycleState: 'stopped' };
  }

  async restartWorker(workerId: string): Promise<ManagedWorkerRecord> {
    await this.stopWorker(workerId, { force: true }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 400));
    const started = await this.startWorker(workerId);
    const paths = await this.getPathsFn();
    const list = await this.readWorkers(paths);
    const idx = list.findIndex((w) => w.workerId === workerId);
    if (idx !== -1) {
      list[idx].lastRestartAt = new Date().toISOString();
      list[idx].restartCount += 1;
      await this.writeWorkers(paths, list);
      return list[idx];
    }
    return started;
  }

  async updateWorkerConfig(
    workerId: string,
    patch: {
      autoStartAtBoot?: boolean;
      lazyStart?: boolean;
      idleTimeoutMinutes?: number;
      expectedEmail?: string;
    },
  ): Promise<ManagedWorkerRecord> {
    const paths = await this.getPathsFn();
    const list = await this.readWorkers(paths);
    const idx = list.findIndex((w) => w.workerId === workerId);
    if (idx === -1) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);

    const cur = { ...list[idx] };
    if (patch.autoStartAtBoot !== undefined) cur.autoStartAtBoot = patch.autoStartAtBoot;
    if (patch.lazyStart !== undefined) cur.lazyStart = patch.lazyStart;
    if (patch.idleTimeoutMinutes !== undefined) {
      cur.idleTimeoutMinutes = Math.max(0, Number(patch.idleTimeoutMinutes) || 0);
    }
    if (patch.expectedEmail !== undefined) {
      cur.expectedEmail = patch.expectedEmail.trim() || null;
    }
    cur.updatedAt = new Date().toISOString();
    list[idx] = cur;
    await this.writeWorkers(paths, list);
    return cur;
  }

  async removeWorker(workerId: string): Promise<{ removedWorkerId: string }> {
    const paths = await this.getPathsFn();
    const list = await this.readWorkers(paths);
    const worker = list.find((w) => w.workerId === workerId);
    if (!worker) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);

    this.manuallyStoppedWorkers.add(workerId);
    if (worker.taskName) {
      await controlWindowsScheduledTask(worker.taskName, 'unregister').catch(() => undefined);
    }
    if (worker.runtimeId) {
      await this.broker.deleteRuntime(worker.runtimeId).catch(() => undefined);
    }
    await this.deleteWorkerToken(paths, workerId);
    await writeJsonAtomic(accountsFile(paths, WORKERS_FILE), {
      workers: list.filter((w) => w.workerId !== workerId),
    });
    if (worker.dataDir && worker.dataDir.includes(`${path.sep}workers${path.sep}`)) {
      await fs.rm(worker.dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (worker.envType === 'windows-local-user') {
      await fs
        .rm(windowsProgramDataWorkerDir(worker.workerId), { recursive: true, force: true })
        .catch(() => undefined);
    }

    await this.emitEventFn('worker.removed', `Worker 제거됨: ${worker.alias}`, { workerId });
    return { removedWorkerId: workerId };
  }

  /**
   * Periodic Worker health, telemetry, idle suspension, crash restart & expiry monitor.
   */
  async reconcileWorkers(): Promise<void> {
    const paths = await this.getPathsFn();
    const list = await this.readWorkers(paths);
    if (list.length === 0) return;

    const snap = await this.broker.getSnapshot(false).catch(() => null);
    let dirty = false;

    for (let i = 0; i < list.length; i++) {
      const w = { ...list[i] };
      if (this.manuallyStoppedWorkers.has(w.workerId)) continue;
      if (w.lifecycleState === 'awaiting_admin_approval' || w.lifecycleState === 'awaiting_oauth') {
        continue;
      }

      if (w.envType === 'remote-peer' || w.envType === 'windows-local-user' || w.envType === 'wsl2-distro') {
        try {
          const telemetry = await this.workerFetch<WorkerTelemetrySnapshot>(
            paths,
            w,
            'GET',
            `/api/v1/worker/telemetry?coordinatorVersion=${encodeURIComponent(APP_VERSION)}`,
            undefined,
            5000,
          );
          w.telemetry = telemetry;
          if (telemetry.tokenRefreshState === 'reauth_required') {
            if (w.lifecycleState !== 'reauth_required') {
              await this.emitEventFn(
                'worker.reauth_required',
                `Worker '${w.alias}' 인증 만료 — 이 계정만 재인증 필요`,
                { workerId: w.workerId },
              ).catch(() => undefined);
            }
            w.lifecycleState = 'reauth_required';
            w.authVerified = false;
            w.supportsAutoSwitch = false;
          } else {
            w.lifecycleState = 'online';
          }
          w.lastError = null;
          w.updatedAt = new Date().toISOString();
          list[i] = w;
          dirty = true;

          // Idle check: strictly skip active runtime or any worker with running tasks!
          const rt = snap?.runtimes.find((r) => r.runtimeId === w.runtimeId);
          const isCoordinatorActive = snap?.activeRuntimeId === w.runtimeId;
          const hasRunning = (rt?.runningConversationsCount ?? 0) > 0;
          if (hasRunning || isCoordinatorActive) {
            list[i].lastIdleActiveAt = new Date().toISOString();
          } else if (w.idleTimeoutMinutes > 0 && w.lastIdleActiveAt) {
            const idleMs = Date.now() - Date.parse(w.lastIdleActiveAt);
            if (!Number.isNaN(idleMs) && idleMs >= w.idleTimeoutMinutes * 60_000) {
              await this.stopWorker(w.workerId, { force: false }).catch(() => undefined);
            }
          }
        } catch (err) {
          // Unexpected drop when autoStartAtBoot is enabled and not manually stopped -> recover
          if (w.autoStartAtBoot && w.envType === 'windows-local-user' && w.taskName && w.restartCount < 5) {
            await controlWindowsScheduledTask(w.taskName, 'start').catch(() => undefined);
            w.restartCount += 1;
            w.lastRestartAt = new Date().toISOString();
          }
          w.lifecycleState = 'unreachable';
          w.lastError = err instanceof Error ? err.message : String(err);
          w.updatedAt = new Date().toISOString();
          list[i] = w;
          dirty = true;
        }
      }
    }

    if (dirty) {
      await this.writeWorkers(paths, list);
    }
  }

  /**
   * Synchronizes/restarts a managed Worker so it runs the Coordinator's current version,
   * or updates its activation telemetry if already matching.
   */
  async syncWorkerVersion(workerId: string): Promise<ManagedWorkerRecord> {
    const paths = await this.getPathsFn();
    const list = await this.readWorkers(paths);
    const worker = list.find((w) => w.workerId === workerId);
    if (!worker) throw new Error(`Worker를 찾을 수 없습니다: ${workerId}`);
    if (worker.envType === 'windows-local-user') {
      const { gatewayScriptPath, uiHtmlPath } = await this.resolveGatewayBundlePaths(paths);
      const sharedDistDir = path.join(
        path.dirname(path.dirname(windowsProgramDataWorkerDir(workerId))),
        'shared-dist',
      );
      try {
        await fs.mkdir(path.join(sharedDistDir, 'ui'), { recursive: true });
        if (await pathExists(gatewayScriptPath)) {
          await fs.copyFile(gatewayScriptPath, path.join(sharedDistDir, 'gateway.mjs'));
        }
        if (await pathExists(uiHtmlPath)) {
          await fs.copyFile(uiHtmlPath, path.join(sharedDistDir, 'ui', 'index.html'));
        }
      } catch {
        // Admin-owned shared-dist may require UAC if ACL doesn't allow overwrite by standard user
      }
      return await this.restartWorker(workerId);
    }
    return await this.checkWorkerActivation(workerId);
  }

  /**
   * Called by RuntimeRouter before switching onto `runtimeId`:
   * wakes lazy-stopped managed workers and refreshes `lastIdleActiveAt`.
   */
  async ensureWorkerRunningByRuntimeId(runtimeId: string): Promise<void> {
    const paths = await this.getPathsFn();
    const list = await this.readWorkers(paths);
    const idx = list.findIndex((w) => w.runtimeId === runtimeId);
    if (idx === -1) return;

    const worker = { ...list[idx] };
    worker.lastIdleActiveAt = new Date().toISOString();
    worker.updatedAt = worker.lastIdleActiveAt;
    list[idx] = worker;
    await this.writeWorkers(paths, list);

    if (
      worker.lifecycleState === 'stopped' ||
      (worker.lazyStart && worker.lifecycleState === 'unreachable')
    ) {
      await this.startWorker(worker.workerId).catch(() => undefined);
    }
  }

  startMonitor(intervalMs = 25_000): void {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      void this.reconcileWorkers().catch(() => undefined);
    }, intervalMs);
    this.healthTimer.unref();
  }

  stopMonitor(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }
}
