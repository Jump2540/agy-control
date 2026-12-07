import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AntigravityPaths } from '../server/paths.js';
import { pathExists, readJsonFile, writeJsonAtomic } from '../server/paths.js';

const execFileAsync = promisify(execFile);

export type ExternalTunnelProvider = 'auto' | 'ngrok' | 'cloudflared' | 'ssh';
export type ActiveTunnelProvider = 'ngrok' | 'cloudflared' | 'ssh';

export interface ExternalTunnelState {
  running: boolean;
  provider?: ActiveTunnelProvider;
  publicUrl?: string | null;
  localPort?: number;
  pid?: number;
  startedAt?: string;
  availableProviders: ActiveTunnelProvider[];
  lastError?: string | null;
}

interface StoredTunnelRecord {
  pid: number;
  provider: ActiveTunnelProvider;
  publicUrl: string;
  localPort: number;
  startedAt: string;
}

function tunnelFile(paths: AntigravityPaths): string {
  return path.join(paths.pluginDataDir, 'gateway-tunnel.json');
}

function isProcessAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function terminateProcessTree(pid: number): Promise<void> {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/F', '/T', '/PID', String(pid)], {
      windowsHide: true,
    }).catch(() => undefined);
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already exited
    }
  }
}

async function resolveExecutable(candidates: string[]): Promise<string | null> {
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  for (const name of candidates) {
    try {
      if (path.isAbsolute(name)) {
        await fs.access(name);
        return name;
      }
      const { stdout } = await execFileAsync(finder, [name], {
        windowsHide: true,
        timeout: 2000,
      });
      const firstLine = stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (firstLine) return firstLine;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export async function resolveTunnelExecutables(): Promise<
  Partial<Record<ActiveTunnelProvider, string>>
> {
  const home = os.homedir();
  const [ngrok, cloudflared, ssh] = await Promise.all([
    resolveExecutable([
      'ngrok',
      path.join(home, 'Downloads', 'ngrok-v3-stable-windows-amd64', 'ngrok.exe'),
      path.join(home, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links', 'ngrok.exe'),
    ]),
    resolveExecutable([
      'cloudflared',
      path.join(home, 'Downloads', 'cloudflared.exe'),
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    ]),
    resolveExecutable([
      'ssh',
      ...(process.platform === 'win32'
        ? ['C:\\WINDOWS\\System32\\OpenSSH\\ssh.exe']
        : []),
    ]),
  ]);

  const out: Partial<Record<ActiveTunnelProvider, string>> = {};
  if (ngrok) out.ngrok = ngrok;
  if (cloudflared) out.cloudflared = cloudflared;
  if (ssh) out.ssh = ssh;
  return out;
}

export async function getExternalTunnelStatus(
  paths: AntigravityPaths,
): Promise<ExternalTunnelState> {
  const bins = await resolveTunnelExecutables();
  const availableProviders = (
    ['ngrok', 'cloudflared', 'ssh'] as ActiveTunnelProvider[]
  ).filter((p) => Boolean(bins[p]));

  const file = tunnelFile(paths);
  if (!(await pathExists(file))) {
    return { running: false, availableProviders };
  }

  const record = await readJsonFile<Partial<StoredTunnelRecord>>(file, {});
  if (
    !record.pid ||
    !record.publicUrl ||
    !record.provider ||
    !isProcessAlive(record.pid)
  ) {
    await fs.rm(file, { force: true }).catch(() => undefined);
    return { running: false, availableProviders };
  }

  return {
    running: true,
    provider: record.provider,
    publicUrl: record.publicUrl,
    localPort: record.localPort,
    pid: record.pid,
    startedAt: record.startedAt,
    availableProviders,
  };
}

async function queryNgrokPublicUrl(localPort: number): Promise<string | null> {
  try {
    const res = await fetch('http://127.0.0.1:4040/api/tunnels', {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      tunnels?: Array<{
        public_url?: string;
        proto?: string;
        config?: { addr?: string };
      }>;
    };
    const list = Array.isArray(data.tunnels) ? data.tunnels : [];
    const matching =
      list.find(
        (t) =>
          t.public_url?.startsWith('https://') &&
          t.config?.addr?.includes(`:${localPort}`),
      ) ?? list.find((t) => t.public_url?.startsWith('https://'));
    return matching?.public_url?.replace(/\/+$/, '') ?? null;
  } catch {
    return null;
  }
}

export async function startExternalTunnel(input: {
  paths: AntigravityPaths;
  localPort: number;
  provider?: ExternalTunnelProvider;
}): Promise<ExternalTunnelState> {
  const current = await getExternalTunnelStatus(input.paths);
  const requested = input.provider ?? 'auto';
  if (
    current.running &&
    current.publicUrl &&
    current.localPort === input.localPort &&
    (requested === 'auto' || requested === current.provider)
  ) {
    return current;
  }

  if (current.running && current.pid) {
    await terminateProcessTree(current.pid);
    await fs.rm(tunnelFile(input.paths), { force: true }).catch(() => undefined);
  }

  const bins = await resolveTunnelExecutables();
  const availableProviders = (
    ['ngrok', 'cloudflared', 'ssh'] as ActiveTunnelProvider[]
  ).filter((p) => Boolean(bins[p]));

  const chosen: ActiveTunnelProvider | undefined =
    requested === 'auto'
      ? (['ngrok', 'cloudflared', 'ssh'] as ActiveTunnelProvider[]).find((p) =>
          Boolean(bins[p]),
        )
      : bins[requested]
        ? requested
        : undefined;

  if (!chosen || !bins[chosen]) {
    throw new Error(
      `사용 가능한 외부 터널 도구(${requested})를 찾을 수 없습니다. ngrok 또는 cloudflared를 설치해 주세요.`,
    );
  }

  const exe = bins[chosen]!;
  let args: string[];
  if (chosen === 'ngrok') {
    args = ['http', String(input.localPort), '--log=stdout', '--log-format=logfmt'];
  } else if (chosen === 'cloudflared') {
    args = [
      'tunnel',
      '--no-autoupdate',
      '--url',
      `http://127.0.0.1:${input.localPort}`,
    ];
  } else {
    args = [
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'ServerAliveInterval=30',
      '-o',
      'ExitOnForwardFailure=yes',
      '-R',
      `80:127.0.0.1:${input.localPort}`,
      'nokey@localhost.run',
    ];
  }

  // If ngrok is already running externally on this port, wait briefly for API before spawning duplicate agent session
  if (chosen === 'ngrok') {
    const existingNgrokUrl = await queryNgrokPublicUrl(input.localPort);
    if (existingNgrokUrl) {
      return {
        running: true,
        provider: 'ngrok',
        publicUrl: existingNgrokUrl,
        localPort: input.localPort,
        startedAt: new Date().toISOString(),
        availableProviders,
      };
    }
  }

  const child = spawn(exe, args, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const pid = child.pid;
  if (!pid) {
    throw new Error(`외부 터널(${chosen}) 프로세스를 시작하지 못했습니다.`);
  }

  const publicUrl = await new Promise<string>((resolve, reject) => {
    let settled = false;
    let outputTail = '';
    const deadline = setTimeout(() => {
      if (settled) return;
      settled = true;
      void terminateProcessTree(pid);
      reject(
        new Error(
          `외부 터널(${chosen}) URL 발급 시간이 초과되었습니다. ${outputTail.slice(-260)}`,
        ),
      );
    }, 15_000);

    let ngrokPoller: NodeJS.Timeout | undefined;
    if (chosen === 'ngrok') {
      ngrokPoller = setInterval(() => {
        void queryNgrokPublicUrl(input.localPort).then((url) => {
          if (url && !settled) {
            settled = true;
            clearTimeout(deadline);
            if (ngrokPoller) clearInterval(ngrokPoller);
            resolve(url);
          }
        });
      }, 450);
    }

    const inspectChunk = (chunk: Buffer | string) => {
      if (settled) return;
      const text = String(chunk);
      outputTail = (outputTail + text).slice(-1200);
      const urlMatches = text.match(/https:\/\/[a-zA-Z0-9.-]+/g) ?? [];
      for (const raw of urlMatches) {
        const clean = raw.replace(/\/+$/, '');
        if (
          clean.includes('ngrok') ||
          clean.includes('trycloudflare.com') ||
          clean.includes('lhr.life') ||
          clean.includes('localhost.run')
        ) {
          if (clean === 'https://localhost.run' || clean === 'https://admin.localhost.run') {
            continue;
          }
          settled = true;
          clearTimeout(deadline);
          if (ngrokPoller) clearInterval(ngrokPoller);
          resolve(clean);
          return;
        }
      }
      if (/ERR_NGROK_|authentication failed|Usage:/i.test(text) && chosen === 'ngrok') {
        settled = true;
        clearTimeout(deadline);
        if (ngrokPoller) clearInterval(ngrokPoller);
        void terminateProcessTree(pid);
        reject(new Error(`ngrok 시작 오류: ${outputTail.trim().slice(-240)}`));
      }
    };

    child.stdout?.on('data', inspectChunk);
    child.stderr?.on('data', inspectChunk);
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (ngrokPoller) clearInterval(ngrokPoller);
      reject(err);
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (ngrokPoller) clearInterval(ngrokPoller);
      reject(
        new Error(
          `외부 터널(${chosen})이 예기치 않게 종료되었습니다 (code ${code ?? -1}). ${outputTail.trim().slice(-220)}`,
        ),
      );
    });
  });

  // Detach stdio pipes so parent Node process won't stay blocked or kill tunnel when tool call completes
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();

  const record: StoredTunnelRecord = {
    pid,
    provider: chosen,
    publicUrl,
    localPort: input.localPort,
    startedAt: new Date().toISOString(),
  };
  await writeJsonAtomic(tunnelFile(input.paths), record);

  return {
    running: true,
    provider: chosen,
    publicUrl,
    localPort: input.localPort,
    pid,
    startedAt: record.startedAt,
    availableProviders,
  };
}

export async function stopExternalTunnel(
  paths: AntigravityPaths,
): Promise<{ stoppedUrl?: string; state: ExternalTunnelState }> {
  const file = tunnelFile(paths);
  const record = (await pathExists(file))
    ? await readJsonFile<Partial<StoredTunnelRecord>>(file, {})
    : {};
  const stoppedUrl = record.publicUrl;
  if (record.pid) {
    await terminateProcessTree(record.pid);
  }
  await fs.rm(file, { force: true }).catch(() => undefined);
  const state = await getExternalTunnelStatus(paths);
  return { stoppedUrl, state };
}
