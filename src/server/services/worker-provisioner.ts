import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  HostIsolationComparisonItem,
  HostProvisioningDiagnostics,
  WorkerEnvironmentType,
  WorkerProvisioningPlan,
} from '../../shared/types.js';
import type { AntigravityPaths } from '../paths.js';
import { pathExists, sanitizeSlug, writeJsonAtomic } from '../paths.js';
import { resolveAgyCliBinary } from './quota.js';

const execFileAsync = promisify(execFile);

export const LINUX_CLI_INSTALLER_URL = 'https://antigravity.google/cli/install.sh';
const LINUX_CLI_MANIFEST_URL =
  'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json';

const SYSTEM_WINDOWS_ACCOUNTS = new Set([
  'administrator',
  'defaultaccount',
  'defaultuser0',
  'guest',
  'wdagutilityaccount',
  'wsiaccount',
  'codexsandboxoffline',
  'codexsandboxonline',
]);

async function runPowerShell(script: string, timeoutMs = 10_000): Promise<string> {
  if (process.platform !== 'win32') return '';
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
  );
  return stdout.trim();
}

async function checkIsAdmin(): Promise<boolean> {
  if (process.platform !== 'win32') {
    return typeof process.getuid === 'function' ? process.getuid() === 0 : false;
  }
  try {
    const out = await runPowerShell(
      '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)',
      6000,
    );
    return /^true$/i.test(out);
  } catch {
    return false;
  }
}

async function isPortFreeOnLoopback(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

export async function allocateFreeLoopbackPort(
  reservedPorts: Iterable<number>,
  startPort = 3101,
  endPort = 3199,
): Promise<number> {
  const used = new Set<number>(reservedPorts);
  for (let port = startPort; port <= endPort; port++) {
    if (used.has(port)) continue;
    if (await isPortFreeOnLoopback(port)) {
      return port;
    }
  }
  throw new Error(`사용 가능한 로컬 루프백 포트(${startPort}-${endPort})를 찾을 수 없습니다.`);
}

async function listWslDistros(): Promise<
  Array<{ name: string; state: string; version: number }>
> {
  if (process.platform !== 'win32') return [];
  try {
    const raw = await execFileAsync('wsl.exe', ['-l', '-v'], {
      timeout: 5000,
      windowsHide: true,
      encoding: 'buffer',
    });
    const text = raw.stdout.toString('utf16le').replace(/\0/g, '');
    const items: Array<{ name: string; state: string; version: number }> = [];
    for (const line of text.split(/\r?\n/)) {
      const cleaned = line.replace(/^\s*\*?\s*/, '').trim();
      if (!cleaned || cleaned.startsWith('NAME')) continue;
      const m = cleaned.match(/^(.+?)\s{2,}(Running|Stopped)\s{2,}(\d+)/i);
      if (m) {
        items.push({
          name: m[1].trim(),
          state: m[2].trim(),
          version: Number.parseInt(m[3], 10) || 2,
        });
      }
    }
    return items;
  } catch {
    return [];
  }
}

async function getFreeDiskGb(targetPath: string): Promise<number> {
  try {
    const stat = await fs.statfs(targetPath);
    const bytes = Number(stat.bavail) * Number(stat.bsize);
    return Math.round((bytes / (1024 ** 3)) * 10) / 10;
  } catch {
    return 0;
  }
}

/**
 * Empirically inspects host hardware, OS features, users, virtualization,
 * and official CLI support to compare independent runtime architectures.
 */
export async function probeHostProvisioningDiagnostics(
  paths: AntigravityPaths,
): Promise<HostProvisioningDiagnostics> {
  const checkedAt = new Date().toISOString();
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
  const [cliPath, freeDiskGb, isAdmin] = await Promise.all([
    resolveAgyCliBinary(paths),
    getFreeDiskGb(paths.homeDir),
    checkIsAdmin(),
  ]);

  let cliVersion: string | null = null;
  if (cliPath) {
    try {
      const isNode = cliPath.endsWith('.mjs') || cliPath.endsWith('.js');
      const { stdout } = await execFileAsync(
        isNode ? process.execPath : cliPath,
        isNode ? [cliPath, '--version'] : ['--version'],
        { timeout: 6000, windowsHide: true },
      );
      cliVersion = stdout.trim().split(/\r?\n/)[0] || null;
    } catch {
      cliVersion = null;
    }
  }

  let osCaption = `${os.type()} ${os.release()}`;
  let osBuild = os.release();
  let hypervisorPresent = false;
  let virtualMachinePlatformState: 'enabled' | 'disabled' | 'unknown' = 'unknown';
  let wslSubsystemState: 'enabled' | 'disabled' | 'unknown' = 'unknown';
  let hyperVState: 'enabled' | 'disabled' | 'unknown' = 'unknown';
  let seclogonRunning = false;
  let taskSchedulerRunning = false;
  let dockerAvailable = false;
  let dockerRunning = false;
  let existingLocalUsers: string[] = [];
  let existingWslDistros: Array<{ name: string; state: string; version: number }> = [];

  if (process.platform === 'win32' && process.env.AGY_FAST_DIAGNOSTICS !== '1') {
    const [psData, wslList] = await Promise.all([
      runPowerShell(
        `
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
        $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue
        $feats = Get-CimInstance Win32_OptionalFeature -ErrorAction SilentlyContinue |
          Where-Object { $_.Name -in @('VirtualMachinePlatform','Microsoft-Windows-Subsystem-Linux','Microsoft-Hyper-V-All') } |
          Select-Object Name, InstallState
        $sec = (Get-Service seclogon -ErrorAction SilentlyContinue).Status
        $sch = (Get-Service Schedule -ErrorAction SilentlyContinue).Status
        $dckSvc = (Get-Service com.docker.service -ErrorAction SilentlyContinue).Status
        $dckCmd = Get-Command docker.exe -ErrorAction SilentlyContinue
        $users = Get-LocalUser -ErrorAction SilentlyContinue | Where-Object { $_.Enabled } | Select-Object -ExpandProperty Name
        [pscustomobject]@{
          caption = $os.Caption
          build = $os.BuildNumber
          hypervisor = [bool]$cs.HypervisorPresent
          seclogon = [string]$sec
          schedule = [string]$sch
          dockerCmd = [bool]$dckCmd
          dockerSvc = [string]$dckSvc
          users = @($users)
          features = @($feats)
        } | ConvertTo-Json -Compress -Depth 4
        `,
        9000,
      ).catch(() => ''),
      listWslDistros(),
    ]);
    existingWslDistros = wslList;

    if (psData) {
      try {
        const parsed = JSON.parse(psData) as {
          caption?: string;
          build?: string;
          hypervisor?: boolean;
          seclogon?: string;
          schedule?: string;
          dockerCmd?: boolean;
          dockerSvc?: string;
          users?: string[];
          features?: Array<{ Name?: string; InstallState?: number }>;
        };
        if (parsed.caption) osCaption = parsed.caption;
        if (parsed.build) osBuild = String(parsed.build);
        hypervisorPresent = Boolean(parsed.hypervisor);
        seclogonRunning = /^running$/i.test(parsed.seclogon ?? '');
        taskSchedulerRunning = /^running$/i.test(parsed.schedule ?? '');
        dockerAvailable = Boolean(parsed.dockerCmd);
        dockerRunning = /^running$/i.test(parsed.dockerSvc ?? '');
        existingLocalUsers = (parsed.users ?? []).filter(
          (u) =>
            u &&
            !SYSTEM_WINDOWS_ACCOUNTS.has(u.toLowerCase()) &&
            u.toLowerCase() !== os.userInfo().username.toLowerCase(),
        );
        for (const f of parsed.features ?? []) {
          const state =
            f.InstallState === 1
              ? 'enabled'
              : f.InstallState === 2
                ? 'disabled'
                : 'unknown';
          if (f.Name === 'VirtualMachinePlatform') virtualMachinePlatformState = state;
          if (f.Name === 'Microsoft-Windows-Subsystem-Linux') wslSubsystemState = state;
          if (f.Name === 'Microsoft-Hyper-V-All') hyperVState = state;
        }
      } catch {
        // fallback cleanly
      }
    }
  } else {
    taskSchedulerRunning = true;
  }

  const hasSecondWinUser = existingLocalUsers.length > 0;
  const usableWslDistros = existingWslDistros.filter(
    (d) => !d.name.toLowerCase().startsWith('docker-desktop'),
  );
  const wsl2ReadyNow =
    process.platform === 'win32' &&
    virtualMachinePlatformState === 'enabled' &&
    usableWslDistros.length > 0;

  const winBlockers: string[] = [];
  if (process.platform !== 'win32') {
    winBlockers.push('현재 호스트는 Windows가 아닙니다.');
  } else {
    if (!hasSecondWinUser) {
      winBlockers.push(
        `추가 계정이 아직 없습니다 (활성 일반 사용자: ${os.userInfo().username} 1개). 계정 생성에는 1회 관리자 UAC 승인이 필요합니다.`,
      );
    }
    if (!isAdmin && !hasSecondWinUser) {
      winBlockers.push('현재 프로세스 권한: 표준 사용자 (IsAdmin=false).');
    }
  }

  const wslBlockers: string[] = [];
  if (process.platform !== 'win32') {
    wslBlockers.push('Linux 호스트에서는 별도 OS 사용자 계정 분리가 더 직접적입니다.');
  } else {
    if (virtualMachinePlatformState !== 'enabled') {
      wslBlockers.push(
        'Windows 선택적 기능 "VirtualMachinePlatform"이 비활성화되어 있습니다 (관리자 승인 + PC 재부팅 1회 필요).',
      );
    }
    if (usableWslDistros.length === 0) {
      wslBlockers.push(
        '작업용 Linux 배포판(예: Ubuntu-24.04)이 아직 설치되지 않았습니다 (docker-desktop 내부 배포판만 존재).',
      );
    }
  }

  const hvBlockers: string[] = [];
  if (hyperVState !== 'enabled') {
    hvBlockers.push('Hyper-V 기능(Microsoft-Hyper-V-All)이 비활성화되어 있습니다 (관리자 승인 + 재부팅 필요).');
  }
  if (freeDiskGb < 20) {
    hvBlockers.push(`여유 디스크가 부족할 수 있습니다 (${freeDiskGb} GB).`);
  }

  const dockerBlockers: string[] = [];
  if (!dockerAvailable) {
    dockerBlockers.push('Docker CLI가 설치되어 있지 않습니다.');
  } else if (!dockerRunning) {
    dockerBlockers.push('Docker Desktop 서비스(com.docker.service)가 중지되어 있으며 WSL2/Hyper-V에 의존합니다.');
  }

  const environments: HostIsolationComparisonItem[] = [
    {
      id: 'windows-local-user',
      label: 'Windows 로컬 사용자 격리',
      rank: 1,
      recommended: true,
      availableNow: process.platform === 'win32' && hasSecondWinUser && taskSchedulerRunning,
      requiresAdmin: !isAdmin,
      requiresReboot: false,
      authIndependenceVerified: false,
      estimatedIdleRamMb: 55,
      estimatedActiveRamMb: 280,
      estimatedDiskMb: 60,
      officialSupportNote:
        'Windows SID별 Credential Manager(gemini:antigravity) + DPAPI 마스터 키 완전 격리. 기설치된 공식 agy.exe(Windows) 재사용 가능. 재부팅 불필요.',
      blockers: winBlockers,
      setupSteps: [
        '1회 UAC 관리자 승인으로 전용 로컬 Windows 사용자(예: agy_worker_b) 생성',
        'NTFS ACL 격리 및 루프백(127.0.0.1) 전용 Worker Gateway + Task Scheduler 등록',
        'agy acp --login으로 계정 B 최초 Google OAuth 인증 1회 수행 후 모델 호출 검증',
      ],
    },
    {
      id: 'wsl2-linux',
      label: 'WSL2 Linux 배포판 격리',
      rank: 2,
      recommended: false,
      availableNow: wsl2ReadyNow,
      requiresAdmin: virtualMachinePlatformState !== 'enabled' && !isAdmin,
      requiresReboot: virtualMachinePlatformState !== 'enabled',
      authIndependenceVerified: false,
      estimatedIdleRamMb: 450,
      estimatedActiveRamMb: 750,
      estimatedDiskMb: 1200,
      officialSupportNote: `공식 Linux CLI 설치기(${LINUX_CLI_INSTALLER_URL}, SHA-512 검증) 지원. Linux 사용자별 $HOME/세션이 Windows 키링과 완전 분리됨.`,
      blockers: wslBlockers,
      setupSteps: [
        virtualMachinePlatformState !== 'enabled'
          ? '관리자 승인으로 wsl --install --no-distribution 실행 후 PC 1회 재부팅'
          : 'VirtualMachinePlatform 이미 활성화됨',
        'Ubuntu-24.04 설치 및 Linux 사용자(agy_worker) 생성',
        '공식 agy Linux CLI 설치 및 127.0.0.1 루프백 Worker Gateway 구동 -> OAuth 로그인',
      ],
    },
    {
      id: 'remote-peer',
      label: '원격 호스트 / SSH 터널 Peer',
      rank: 3,
      recommended: false,
      availableNow: true,
      requiresAdmin: false,
      requiresReboot: false,
      authIndependenceVerified: false,
      estimatedIdleRamMb: 0,
      estimatedActiveRamMb: 0,
      estimatedDiskMb: 0,
      officialSupportNote:
        '로컬 PC 관리자 권한·재부팅·RAM/디스크 소모 없이 별도 PC/Mac/클라우드 VM의 AGY Control Worker를 SSH 터널 또는 TLS+Bearer로 즉시 연결.',
      blockers: [],
      setupSteps: [
        '원격 호스트에서 공식 agy 로그인 및 agy-control Worker(127.0.0.1:3001) 실행',
        'SSH 포트 포워딩(ssh -N -L 3101:127.0.0.1:3001 user@host) 또는 HTTPS 경로 연결',
        '계정 추가 마법사에서 연결·신원·실제 모델 호출 검증 후 자동 등록',
      ],
    },
    {
      id: 'hyperv-vm',
      label: 'Hyper-V 게스트 VM',
      rank: 4,
      recommended: false,
      availableNow: process.platform === 'win32' && hyperVState === 'enabled',
      requiresAdmin: true,
      requiresReboot: hyperVState !== 'enabled',
      authIndependenceVerified: false,
      estimatedIdleRamMb: 2048,
      estimatedActiveRamMb: 3500,
      estimatedDiskMb: 18000,
      officialSupportNote:
        '게스트 OS 전체 하드웨어 가상화 격리. 안정성이 높으나 VM당 2-4GB RAM 및 15-25GB 디스크 필요.',
      blockers: hvBlockers,
      setupSteps: [
        'Hyper-V 기능 활성화(관리자 + 재부팅)',
        'Linux/Windows 게스트 VM 생성 및 공식 agy 설치·Google OAuth 로그인',
        '게스트 내부 agy-control Worker에 호스트 포트 포워딩 연결',
      ],
    },
    {
      id: 'docker-or-vm',
      label: 'Docker Desktop 컨테이너',
      rank: 5,
      recommended: false,
      availableNow: dockerAvailable && dockerRunning,
      requiresAdmin: false,
      requiresReboot: virtualMachinePlatformState !== 'enabled',
      authIndependenceVerified: false,
      estimatedIdleRamMb: 550,
      estimatedActiveRamMb: 950,
      estimatedDiskMb: 1500,
      officialSupportNote:
        'Windows에서는 Docker Desktop이 내부적으로 WSL2/Hyper-V에 의존합니다. Linux 컨테이너 내 공식 agy CLI 설치·볼륨 영속화 필요.',
      blockers: dockerBlockers,
      setupSteps: [
        'WSL2 또는 Hyper-V 활성화 후 Docker Desktop 실행',
        '영속 볼륨과 공식 Linux agy CLI가 포함된 Worker 컨테이너 기동 및 --login 인증',
      ],
    },
  ];

  return {
    checkedAt,
    platform: process.platform,
    osCaption,
    osBuild,
    isAdmin,
    totalRamMb,
    freeRamMb,
    freeDiskGb,
    hypervisorPresent,
    virtualMachinePlatformState,
    wslSubsystemState,
    hyperVState,
    seclogonRunning,
    taskSchedulerRunning,
    dockerAvailable,
    dockerRunning,
    existingLocalUsers,
    existingWslDistros,
    cliInstalled: Boolean(cliPath),
    cliPath,
    cliVersion,
    linuxCliManifestUrl: LINUX_CLI_MANIFEST_URL,
    environments,
  };
}

function workerBaseDir(paths: AntigravityPaths, workerId: string): string {
  return path.join(paths.pluginDataDir, 'workers', workerId);
}

export function windowsProgramDataWorkerDir(workerId: string): string {
  const progData = process.env.ProgramData?.trim() || 'C:\\ProgramData';
  return path.join(progData, 'AGYControl', 'workers', workerId);
}

/**
 * Generates provisioning artifacts, strict 127.0.0.1 Gateway config, high-entropy
 * worker Bearer token, UAC elevation script (when OS/WSL feature changes are needed),
 * and clean uninstall script without ever touching OAuth tokens or storing OS passwords.
 */
async function resolveWorkerNodeBinary(): Promise<string> {
  const envNode = process.env.AGY_NODE_BIN?.trim();
  if (envNode && (await pathExists(envNode))) {
    return envNode;
  }

  const execBase = path.basename(process.execPath).toLowerCase();
  const isRealNodeExec = execBase === 'node' || execBase === 'node.exe';
  if (process.platform !== 'win32') {
    return isRealNodeExec ? process.execPath : 'node';
  }

  // Never prefer Electron/Antigravity.exe or a per-user C:\Users\<host>\... binary when a system Node exists
  if (isRealNodeExec && !/^c:\\users\\/i.test(process.execPath)) {
    return process.execPath;
  }

  const systemCandidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
  ];
  for (const candidate of systemCandidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }

  if (process.env.AGY_FAST_DIAGNOSTICS !== '1') {
    try {
      const { stdout } = await execFileAsync('where.exe', ['node'], {
        timeout: 3000,
        windowsHide: true,
      });
      const first = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.toLowerCase().endsWith('node.exe'));
      if (first && (await pathExists(first))) {
        return first;
      }
    } catch {
      // fall through cleanly
    }
  }

  return process.execPath;
}

export async function createWorkerProvisioningArtifacts(
  paths: AntigravityPaths,
  input: {
    workerId: string;
    alias: string;
    envType: WorkerEnvironmentType;
    targetOsUser?: string;
    targetDistroOrHost?: string;
    port: number;
    autoStartAtBoot?: boolean;
    gatewayScriptPath: string;
    uiHtmlPath: string;
    agyCliPath: string | null;
    diagnostics: HostProvisioningDiagnostics;
  },
): Promise<{
  plan: WorkerProvisioningPlan;
  bearerToken: string;
}> {
  const dir = workerBaseDir(paths, input.workerId);
  const pluginDataSubdir = path.join(dir, 'plugin_data');
  const homeSubdir = path.join(dir, 'profile');
  await fs.mkdir(pluginDataSubdir, { recursive: true });
  await fs.mkdir(homeSubdir, { recursive: true });

  // Strict security default: workers ALWAYS bind loopback 127.0.0.1 only
  const bindHost = '127.0.0.1';
  const bearerToken = `agyw_${crypto.randomBytes(32).toString('hex')}`;
  const workerUrl =
    input.envType === 'remote-peer'
      ? (input.targetDistroOrHost ?? '').trim().replace(/\/+$/, '')
      : `http://${bindHost}:${input.port}`;

  const safeSlug = sanitizeSlug(input.targetOsUser || input.alias).slice(0, 20) || 'w';
  const osUser =
    input.envType === 'windows-local-user'
      ? (input.targetOsUser?.trim() || `agy_${safeSlug}`)
      : input.targetOsUser?.trim() || null;
  const taskName =
    input.envType === 'windows-local-user'
      ? `AGYControl-Worker-${sanitizeSlug(osUser || safeSlug)}`
      : null;

  // Stage Worker Gateway config cleanly with strict loopback bind & worker role metadata
  const stagedGatewayJsonPath = path.join(pluginDataSubdir, 'gateway.json');
  await writeJsonAtomic(stagedGatewayJsonPath, {
    host: bindHost,
    port: input.port,
    token: bearerToken,
    workerRole: 'worker',
    workerId: input.workerId,
  });

  const setupScriptPath = path.join(dir, 'setup-worker.ps1');
  const uninstallScriptPath = path.join(dir, 'uninstall-worker.ps1');
  let scriptPreview = '';
  let requiresAdminApproval = false;
  let requiresReboot = false;
  let adminApprovalReason: string | null = null;
  let elevationCommand: string | null = null;

  if (input.envType === 'windows-local-user') {
    const userExists = input.diagnostics.existingLocalUsers.some(
      (u) => u.toLowerCase() === (osUser ?? '').toLowerCase(),
    );
    requiresAdminApproval = !input.diagnostics.isAdmin;
    adminApprovalReason = userExists
      ? `기존 Windows 사용자 '${osUser}' 전용 작업 스케줄러 등록 및 NTFS 폴더 격리 권한 부여에 1회 관리자(UAC) 승인이 필요합니다.`
      : `새 독립 Windows 사용자 '${osUser}' 생성, ProgramData 전용 프로필 ACL 격리 및 백그라운드 실행 작업 등록에 1회 관리자(UAC) 승인이 필요합니다 (재부팅 불필요).`;

    const nodeBin = await resolveWorkerNodeBinary();
    const localCliSrc = input.agyCliPath || '';
    const progDataRoot = windowsProgramDataWorkerDir(input.workerId);
    const progDataBase = path.dirname(path.dirname(progDataRoot));
    const sharedDistDir = path.join(progDataBase, 'shared-dist');
    const sharedCliDir = path.join(progDataBase, 'shared-cli');
    const bootTriggerBlock = input.autoStartAtBoot
      ? `$trStart = New-ScheduledTaskTrigger -AtStartup\n$triggers = @($trStart)`
      : `$triggers = @()`;

    scriptPreview = `# AGY Control v1.5.17 — Windows 독립 사용자 Worker 프로비저닝 스크립트
# 1. OAuth 토큰·키링 복제 없음 / OS 평문 비밀번호 디스크 저장 없음 (Task Scheduler LSA 직접 암호화)
# 2. C:\\ProgramData\\AGYControl 하위 전용 ACL 격리 (호스트 사용자 홈 디렉터리 접근 차단 유지)
# 3. Worker Gateway는 오직 127.0.0.1:${input.port} 루프백으로만 바인딩됩니다.
$ErrorActionPreference = 'Stop'
$WorkerUser        = '${osUser}'
$StagingDir        = '${dir.replace(/'/g, "''")}'
$StagedGatewayJson = '${stagedGatewayJsonPath.replace(/'/g, "''")}'
$WorkerRoot        = '${progDataRoot.replace(/'/g, "''")}'
$WorkerPluginData  = Join-Path $WorkerRoot 'plugin_data'
$SharedDistDir     = '${sharedDistDir.replace(/'/g, "''")}'
$SharedUiDir       = Join-Path $SharedDistDir 'ui'
$SharedCliDir      = '${sharedCliDir.replace(/'/g, "''")}'
$TaskName          = '${taskName}'
$NodeSource        = '${nodeBin.replace(/'/g, "''")}'

function New-RandomWorkerPassword {
  $upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ'
  $lower = 'abcdefghijkmnopqrstuvwxyz'
  $digits = '23456789'
  $sym = '!@#$%^&*_-+'
  $all = $upper + $lower + $digits + $sym
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $bytes = New-Object byte[] 24
    $rng.GetBytes($bytes)
    $chars = @(
      $upper[$bytes[0] % $upper.Length],
      $lower[$bytes[1] % $lower.Length],
      $digits[$bytes[2] % $digits.Length],
      $sym[$bytes[3] % $sym.Length]
    )
    for ($i = 4; $i -lt 24; $i++) {
      $chars += $all[$bytes[$i] % $all.Length]
    }
    $shuf = New-Object byte[] 24
    $rng.GetBytes($shuf)
    for ($i = $chars.Count - 1; $i -gt 0; $i--) {
      $j = $shuf[$i] % ($i + 1)
      $tmp = $chars[$i]; $chars[$i] = $chars[$j]; $chars[$j] = $tmp
    }
    $sec = New-Object System.Security.SecureString
    foreach ($c in $chars) { $sec.AppendChar($c) }
    $sec.MakeReadOnly()
    return $sec
  } finally {
    $rng.Dispose()
  }
}

function Test-SecureStringMatch([System.Security.SecureString]$a, [System.Security.SecureString]$b) {
  $bstrA = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($a)
  $bstrB = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($b)
  try {
    return ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstrA) -ceq [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstrB))
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrA)
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstrB)
  }
}

$existingUser = Get-LocalUser -Name $WorkerUser -ErrorAction SilentlyContinue
if (-not $existingUser) {
  Write-Host "[1/6] 새 Windows 독립 사용자 '$WorkerUser'의 비밀번호를 입력하거나 Enter를 눌러 자동 보안 암호를 생성하세요 (LSA 보안 저장):"
  $pw = $null
  for ($try = 0; $try -lt 3; $try++) {
    $p1 = Read-Host -Prompt "Password for $WorkerUser (Enter = 24자리 보안 암호 자동 생성)" -AsSecureString
    if ($p1.Length -eq 0) {
      $pw = New-RandomWorkerPassword
      Write-Host "  -> 24자리 임의 보안 암호를 메모리에서 생성해 Windows LSA에만 저장합니다."
      break
    }
    $p2 = Read-Host -Prompt "Confirm password for $WorkerUser" -AsSecureString
    if (Test-SecureStringMatch $p1 $p2) {
      $pw = $p1
      break
    }
    Write-Warning "비밀번호가 일치하지 않습니다. 다시 입력하세요."
  }
  if (-not $pw) { throw "비밀번호 입력 확인에 실패했습니다." }
  New-LocalUser -Name $WorkerUser -Password $pw -FullName "AGY Control Worker ($WorkerUser)" -Description "Isolated Google Antigravity Worker Account" -PasswordNeverExpires | Out-Null
} else {
  Write-Host "[1/6] 기존 Windows 사용자 '$WorkerUser' 감지 — Scheduled Task 실행 자격을 확인합니다."
  $pw = Read-Host -Prompt "Confirm password for $WorkerUser (Enter = 새 24자리 보안 암호로 자동 재설정)" -AsSecureString
  if ($pw.Length -eq 0) {
    $pw = New-RandomWorkerPassword
    Set-LocalUser -Name $WorkerUser -Password $pw -PasswordNeverExpires $true
    Enable-LocalUser -Name $WorkerUser -ErrorAction SilentlyContinue
    Write-Host "  -> '$WorkerUser' 암호를 새 24자리 보안 암호로 재설정했습니다 (LSA 전용 저장)."
  }
}
$cred = New-Object System.Management.Automation.PSCredential("$($env:COMPUTERNAME)\\$WorkerUser", $pw)

Write-Host "[2/6] 공용 읽기 전용 Worker 런타임 번들 준비 (shared-dist / shared-cli)..."
New-Item -ItemType Directory -Path $SharedUiDir -Force | Out-Null
New-Item -ItemType Directory -Path $SharedCliDir -Force | Out-Null
Copy-Item -Path '${input.gatewayScriptPath.replace(/'/g, "''")}' -Destination (Join-Path $SharedDistDir 'gateway.mjs') -Force
if (Test-Path '${input.uiHtmlPath.replace(/'/g, "''")}') {
  Copy-Item -Path '${input.uiHtmlPath.replace(/'/g, "''")}' -Destination (Join-Path $SharedUiDir 'index.html') -Force
}
$RuntimeExe = $NodeSource
if (-not (Test-Path $RuntimeExe) -or ([IO.Path]::GetFileName($RuntimeExe) -notmatch '^node(\\.exe)?$')) {
  $sysNode = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -First 1
  if (-not $sysNode -and (Test-Path "$env:ProgramFiles\\nodejs\\node.exe")) {
    $sysNode = "$env:ProgramFiles\\nodejs\\node.exe"
  }
  if ($sysNode -and (Test-Path $sysNode)) {
    $RuntimeExe = $sysNode
  }
}
if (([IO.Path]::GetFileName($RuntimeExe) -match '^node\\.exe$') -and ($RuntimeExe -like 'C:\\Users\\*')) {
  Copy-Item -Path $RuntimeExe -Destination (Join-Path $SharedDistDir 'node.exe') -Force
  $RuntimeExe = Join-Path $SharedDistDir 'node.exe'
}
$ElectronEnvLine = if ([IO.Path]::GetFileName($RuntimeExe) -match '^node(\\.exe)?$') { '' } else { 'set ELECTRON_RUN_AS_NODE=1' }
icacls $SharedDistDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" "Users:(OI)(CI)RX" | Out-Null

Write-Host "[3/6] 공식 agy.exe CLI 구성 (사용자 홈 사전 생성 없이 공용 경로 배치)..."
if ('${localCliSrc.replace(/'/g, "''")}' -and (Test-Path '${localCliSrc.replace(/'/g, "''")}')) {
  Copy-Item -Path '${localCliSrc.replace(/'/g, "''")}' -Destination (Join-Path $SharedCliDir 'agy.exe') -Force
}
icacls $SharedCliDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" "Users:(OI)(CI)RX" | Out-Null
# 이전 버전 스크립트가 프로필 로드 전 생성한 빈 C:\\Users\\$WorkerUser\\AppData\\Local\\agy 폴더 정리 (ProfileList 미등록 상태인 경우만)
$uObj = Get-LocalUser -Name $WorkerUser -ErrorAction SilentlyContinue
if ($uObj -and $uObj.SID) {
  $profKey = "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\$($uObj.SID.Value)"
  $orphanDir = "C:\\Users\\$WorkerUser"
  if ((-not (Test-Path $profKey)) -and (Test-Path $orphanDir)) {
    $topItems = @(Get-ChildItem -Path $orphanDir -Force -ErrorAction SilentlyContinue)
    if (($topItems.Count -eq 0) -or (($topItems.Count -eq 1) -and ($topItems[0].Name -ieq 'AppData') -and (Test-Path (Join-Path $orphanDir 'AppData\\Local\\agy')))) {
      Remove-Item -Path $orphanDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

Write-Host "[4/6] Worker 전용 NTFS ACL 격리 디렉터리 및 게이트웨이 토큰 구성..."
New-Item -ItemType Directory -Path $WorkerPluginData -Force | Out-Null
icacls $WorkerRoot /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "Administrators:(OI)(CI)F" "\${WorkerUser}:(OI)(CI)F" | Out-Null
$DestGatewayJson = Join-Path $WorkerPluginData 'gateway.json'
if (Test-Path $StagedGatewayJson) {
  Copy-Item -Path $StagedGatewayJson -Destination $DestGatewayJson -Force
}
if (-not (Test-Path $DestGatewayJson)) {
  throw "Worker Gateway 설정 파일($DestGatewayJson)을 찾을 수 없습니다. 마법사에서 Worker를 다시 생성해 주세요."
}

Write-Host "[5/6] Worker 기동 런처 작성..."
$CliEnvLine = if (Test-Path (Join-Path $SharedCliDir 'agy.exe')) { "set AGY_CLI_BIN=$SharedCliDir\\agy.exe" } else { '' }
$RunnerCmd = @"
@echo off
set AGY_WORKER_MODE=1
set AGY_WORKER_ROLE=worker
set AGY_GATEWAY_HOST=127.0.0.1
set AGY_GATEWAY_PORT=${input.port}
set PLUGIN_DATA=$WorkerPluginData
set AGY_CONTROL_APP_HTML=$SharedUiDir\\index.html
$CliEnvLine
$ElectronEnvLine
set PATH=$SharedCliDir;%PATH%
"$RuntimeExe" "$SharedDistDir\\gateway.mjs"
"@
Set-Content -Path (Join-Path $WorkerRoot 'run-worker.cmd') -Value $RunnerCmd -Encoding Ascii
$LaunchCmd = @'
@echo off
call "%~dp0run-worker.cmd" > "%~dp0worker.log" 2>&1
'@
Set-Content -Path (Join-Path $WorkerRoot 'launch-worker.cmd') -Value $LaunchCmd -Encoding Ascii

Write-Host "[6/6] Task Scheduler 등록 (LSA 보안 자격 · 실패 자동 복구)..."
$action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/d /c \`"$WorkerRoot\\launch-worker.cmd\`"" -WorkingDirectory $WorkerRoot
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Days 0)
${bootTriggerBlock}
$taskParams = @{
  TaskName = $TaskName
  Action   = $action
  Settings = $settings
  User     = $cred.UserName
  Password = $cred.GetNetworkCredential().Password
  RunLevel = 'Limited'
  Force    = $true
}
if ($triggers.Count -gt 0) {
  $taskParams['Trigger'] = $triggers
}
try {
  Register-ScheduledTask @taskParams | Out-Null
} catch {
  $errMsg = $_.Exception.Message
  $fqid = [string]$_.FullyQualifiedErrorId
  if ($errMsg -match '0x8007052e|암호|사용자 이름|password|logon' -or $fqid -match '0x8007052e') {
    Write-Warning "Windows 자격 검증(0x8007052e) 실패 — '$WorkerUser' 암호를 현재 입력/생성한 LSA 암호로 동기화한 후 재시도합니다..."
    Enable-LocalUser -Name $WorkerUser -ErrorAction SilentlyContinue
    if ($pw.Length -eq 0) {
      $pw = New-RandomWorkerPassword
    }
    Set-LocalUser -Name $WorkerUser -Password $pw -PasswordNeverExpires $true
    $cred = New-Object System.Management.Automation.PSCredential("$($env:COMPUTERNAME)\\$WorkerUser", $pw)
    $taskParams['User'] = $cred.UserName
    $taskParams['Password'] = $cred.GetNetworkCredential().Password
    Register-ScheduledTask @taskParams | Out-Null
  } else {
    throw
  }
}
Start-ScheduledTask -TaskName $TaskName
if (Test-Path $StagedGatewayJson) {
  Remove-Item -Path $StagedGatewayJson -Force -ErrorAction SilentlyContinue
}
$healthOk = $false
for ($attempt = 0; $attempt -lt 10; $attempt++) {
  Start-Sleep -Milliseconds 500
  try {
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:${input.port}/api/v1/health" -TimeoutSec 2 -ErrorAction Stop
    if ($res.ok) { $healthOk = $true; break }
  } catch {}
}
if ($healthOk) {
  Write-Host "DONE: Worker '$TaskName' started and healthy on 127.0.0.1:${input.port} (under $WorkerUser)"
} else {
  Write-Warning "Task '$TaskName'는 시작되었으나 http://127.0.0.1:${input.port}/api/v1/health 응답을 아직 받지 못했습니다."
  $workerLog = Join-Path $WorkerRoot 'worker.log'
  if (Test-Path $workerLog) {
    Write-Host "--- worker.log ---"
    Get-Content -Path $workerLog -Tail 25
  }
}
`;

    const uninstallPreview = `# AGY Control — Worker 제거 및 정리 스크립트
$ErrorActionPreference = 'SilentlyContinue'
Stop-ScheduledTask -TaskName '${taskName}'
Unregister-ScheduledTask -TaskName '${taskName}' -Confirm:$false
if (Test-Path '${progDataRoot.replace(/'/g, "''")}') {
  Remove-Item -Path '${progDataRoot.replace(/'/g, "''")}' -Recurse -Force
}
if (Test-Path '${dir.replace(/'/g, "''")}') {
  Remove-Item -Path '${dir.replace(/'/g, "''")}' -Recurse -Force
}
# 선택: Windows 사용자 계정 자체를 삭제하려면 아래 주석을 해제하세요:
# Remove-LocalUser -Name '${osUser}'
Write-Host "Uninstalled Worker '${taskName}' cleanly."
`;
    await fs.writeFile(setupScriptPath, '\uFEFF' + scriptPreview, 'utf8');
    await fs.writeFile(uninstallScriptPath, '\uFEFF' + uninstallPreview, 'utf8');
    elevationCommand = `Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoExit','-ExecutionPolicy','Bypass','-File','"${setupScriptPath}"'`;
  } else if (input.envType === 'wsl2-distro') {
    const distro = input.targetDistroOrHost?.trim() || 'Ubuntu-24.04';
    const wslNeedsFeature = input.diagnostics.virtualMachinePlatformState !== 'enabled';
    requiresAdminApproval = wslNeedsFeature && !input.diagnostics.isAdmin;
    requiresReboot = wslNeedsFeature;
    adminApprovalReason = wslNeedsFeature
      ? 'VirtualMachinePlatform 기능이 비활성화되어 있어 관리자 승인으로 활성화한 뒤 PC 1회 재부팅이 필요합니다.'
      : null;

    const wslSh = `#!/usr/bin/env bash
set -euo pipefail
GATEWAY_SRC="$1"
UI_SRC="$2"
CONFIG_SRC="$3"
WORKER_HOME="$HOME/.agy-control-worker"
mkdir -p "$WORKER_HOME/dist/ui" "$WORKER_HOME/plugin_data"

if ! command -v node >/dev/null 2>&1; then
  echo "[1/4] Node.js 22 설치 중..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

if ! command -v agy >/dev/null 2>&1; then
  echo "[2/4] 공식 Antigravity Linux CLI 설치 중..."
  curl -fsSL ${LINUX_CLI_INSTALLER_URL} | bash
fi
export PATH="$HOME/.local/bin:$PATH"
agy --version || true

echo "[3/4] AGY Control Worker 번들 및 루프백 보안 설정 복사 중..."
cp "$GATEWAY_SRC" "$WORKER_HOME/dist/gateway.mjs"
if [ -f "$UI_SRC" ]; then cp "$UI_SRC" "$WORKER_HOME/dist/ui/index.html"; fi
cp "$CONFIG_SRC" "$WORKER_HOME/plugin_data/gateway.json"
chmod 600 "$WORKER_HOME/plugin_data/gateway.json"

cat > "$WORKER_HOME/start-worker.sh" <<'EOF'
#!/usr/bin/env bash
export PATH="$HOME/.local/bin:$PATH"
export AGY_WORKER_MODE=1
export AGY_WORKER_ROLE=worker
export AGY_GATEWAY_HOST=127.0.0.1
export AGY_GATEWAY_PORT=${input.port}
export PLUGIN_DATA="$HOME/.agy-control-worker/plugin_data"
export AGY_CONTROL_APP_HTML="$HOME/.agy-control-worker/dist/ui/index.html"
exec node "$HOME/.agy-control-worker/dist/gateway.mjs"
EOF
chmod +x "$WORKER_HOME/start-worker.sh"

echo "[4/4] 백그라운드 WSL2 Worker Gateway 시작 중 (127.0.0.1:${input.port})..."
nohup "$WORKER_HOME/start-worker.sh" > "$WORKER_HOME/worker.log" 2>&1 &
sleep 1
echo "DONE: WSL2 Worker started on 127.0.0.1:${input.port}"
`;
    const wslShPath = path.join(dir, 'setup-wsl.sh');
    await fs.writeFile(wslShPath, wslSh, 'utf8');
    scriptPreview = `# AGY Control v1.5.17 — WSL2 Worker 통합 설정 스크립트 (${distro})
$ErrorActionPreference = 'Stop'
${wslNeedsFeature ? 'wsl.exe --install --no-distribution\n# [주의] VirtualMachinePlatform 활성화 후 PC 재부팅 1회가 필요합니다.' : '# VirtualMachinePlatform 활성화됨'}
wsl.exe --install -d ${distro}
$GwWsl = (wsl.exe -d ${distro} wslpath -a '${input.gatewayScriptPath.replace(/'/g, "''")}').Trim()
$UiWsl = (wsl.exe -d ${distro} wslpath -a '${input.uiHtmlPath.replace(/'/g, "''")}').Trim()
$CfgWsl = (wsl.exe -d ${distro} wslpath -a '${stagedGatewayJsonPath.replace(/'/g, "''")}').Trim()
$ShWsl = (wsl.exe -d ${distro} wslpath -a '${wslShPath.replace(/'/g, "''")}').Trim()
wsl.exe -d ${distro} bash "$ShWsl" "$GwWsl" "$UiWsl" "$CfgWsl"
`;
    await fs.writeFile(setupScriptPath, '\uFEFF' + scriptPreview, 'utf8');
    await fs.writeFile(
      uninstallScriptPath,
      `\uFEFF# Stop & remove WSL worker\nwsl.exe -d ${distro} bash -lc 'pkill -f "agy-control-worker/dist/gateway.mjs" || true; rm -rf "$HOME/.agy-control-worker"'\nRemove-Item -Path '${dir.replace(/'/g, "''")}' -Recurse -Force -ErrorAction SilentlyContinue\n`,
      'utf8',
    );
    elevationCommand = wslNeedsFeature
      ? `Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoExit','-ExecutionPolicy','Bypass','-File','"${setupScriptPath}"'`
      : `powershell.exe -ExecutionPolicy Bypass -File "${setupScriptPath}"`;
  } else {
    scriptPreview = `# Remote Peer / Hyper-V / Isolated Profile Worker Config\n# Bind: 127.0.0.1:${input.port}\n`;
    await fs.writeFile(setupScriptPath, '\uFEFF' + scriptPreview, 'utf8');
    await fs.writeFile(uninstallScriptPath, '\uFEFF# No OS-level task created.\n', 'utf8');
  }

  const securityNotes = [
    `Worker Gateway는 루프백(${bindHost}:${input.port})에만 바인딩되며 외부 네트워크에 노출되지 않습니다.`,
    'Worker 전용 256-bit Bearer 토큰은 Worker 비밀 파일과 Coordinator 비공개 저장소에만 저장되며 UI·로그로 노출되지 않습니다.',
    'OAuth 토큰 추출·키링 복사 없이 해당 독립 실행 환경의 공식 Antigravity 런타임이 직접 인증을 보관·갱신합니다.',
  ];
  if (
    input.envType === 'remote-peer' &&
    workerUrl.startsWith('http://') &&
    !workerUrl.startsWith('http://127.0.0.1') &&
    !workerUrl.startsWith('http://localhost')
  ) {
    securityNotes.push(
      '[보안 권장] 원격 호스트 평문 HTTP 대신 SSH 포트 포워딩(ssh -N -L 3101:127.0.0.1:3001) 또는 HTTPS 리버스 프록시 사용을 권장합니다.',
    );
  }

  return {
    bearerToken,
    plan: {
      planId: `plan-${crypto.randomBytes(4).toString('hex')}`,
      workerId: input.workerId,
      alias: input.alias,
      envType: input.envType,
      targetOsUser: osUser,
      targetDistroOrHost: input.targetDistroOrHost?.trim() || null,
      bindHost,
      port: input.port,
      workerUrl,
      taskName,
      dataDir: dir,
      requiresAdminApproval,
      requiresReboot,
      adminApprovalReason,
      elevationCommand,
      scriptPath: setupScriptPath,
      uninstallScriptPath,
      scriptPreview,
      securityNotes,
      createdAt: new Date().toISOString(),
    },
  };
}

/**
 * Queries whether a provisioned Windows local user & Scheduled Task already exist on the host.
 */
export async function probeWindowsUserAndTaskState(
  osUser: string | null,
  taskName: string | null,
): Promise<{
  userExists: boolean;
  taskExists: boolean;
  taskRunning: boolean;
}> {
  if (process.platform !== 'win32' || !osUser) {
    return { userExists: false, taskExists: false, taskRunning: false };
  }
  try {
    const out = await runPowerShell(
      `
      $u = Get-LocalUser -Name '${osUser.replace(/'/g, "''")}' -ErrorAction SilentlyContinue
      $t = ${taskName ? `Get-ScheduledTask -TaskName '${taskName.replace(/'/g, "''")}' -ErrorAction SilentlyContinue` : '$null'}
      [pscustomobject]@{
        userExists = [bool]$u
        taskExists = [bool]$t
        taskRunning = ($t -and ($t.State -eq 'Running'))
      } | ConvertTo-Json -Compress
      `,
      7000,
    );
    const parsed = JSON.parse(out) as {
      userExists?: boolean;
      taskExists?: boolean;
      taskRunning?: boolean;
    };
    return {
      userExists: Boolean(parsed.userExists),
      taskExists: Boolean(parsed.taskExists),
      taskRunning: Boolean(parsed.taskRunning),
    };
  } catch {
    return { userExists: false, taskExists: false, taskRunning: false };
  }
}

export async function controlWindowsScheduledTask(
  taskName: string,
  action: 'start' | 'stop' | 'unregister',
): Promise<void> {
  if (process.platform !== 'win32' || !taskName) return;
  const escaped = taskName.replace(/'/g, "''");
  if (action === 'start') {
    await runPowerShell(`Start-ScheduledTask -TaskName '${escaped}'`, 8000);
  } else if (action === 'stop') {
    await runPowerShell(`Stop-ScheduledTask -TaskName '${escaped}'`, 8000);
  } else {
    await runPowerShell(
      `Stop-ScheduledTask -TaskName '${escaped}' -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName '${escaped}' -Confirm:$false -ErrorAction SilentlyContinue`,
      8000,
    );
  }
}

export async function launchElevatedSetupPrompt(scriptPath: string): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error('Windows UAC elevation prompt is only supported on Windows hosts.');
  }
  if (!(await pathExists(scriptPath))) {
    throw new Error(`프로비저닝 스크립트를 찾을 수 없습니다: ${scriptPath}`);
  }
  const escaped = scriptPath.replace(/'/g, "''");
  await runPowerShell(
    `Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoExit','-ExecutionPolicy','Bypass','-File','"${escaped}"'`,
    8000,
  );
}
