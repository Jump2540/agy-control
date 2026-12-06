import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AccountProfile,
  AcpAuthMethodDescriptor,
  AuthMethodId,
  IsolatedRuntimeStatus,
} from '../../shared/types.js';
import type { AntigravityPaths } from '../paths.js';
import { pathExists, readJsonFile, writeJsonAtomic } from '../paths.js';
import { resolveAgyCliBinary } from './quota.js';

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: {
    auth?: {
      logout?: Record<string, unknown>;
    };
    sessionCapabilities?: Record<string, unknown>;
    [key: string]: unknown;
  };
  agentInfo?: {
    name?: string;
    version?: string;
  };
  authMethods?: AcpAuthMethodDescriptor[];
}

export interface AcpSessionNewResult {
  sessionId?: string;
  models?: {
    availableModels?: Array<{ modelId?: string; name?: string }>;
    currentModelId?: string;
  };
  _meta?: {
    antigravity?: {
      tier?: {
        id?: string;
        name?: string;
        upgradeUri?: string;
      };
    };
  };
}

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
    data?: unknown;
  };
  method?: string;
  params?: unknown;
}

export interface OobLoginHandle {
  submitCode: (input: string) => boolean;
  kill: () => void;
  done: Promise<{ ok: boolean; error?: string }>;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'AcpRpcError';
    this.code = code;
    this.data = data;
  }
}

export function resolveAcpCommandSpec(cliBin: string | null): {
  command: string | null;
  prefixArgs: string[];
} {
  const override = process.env.AGY_ACP_BIN?.trim();
  if (override) {
    if (override.toLowerCase() === 'none') {
      return { command: null, prefixArgs: [] };
    }
    // Support node script overrides during tests cleanly without a shell
    if (override.endsWith('.mjs') || override.endsWith('.js')) {
      return { command: process.execPath, prefixArgs: [override] };
    }
    return { command: override, prefixArgs: [] };
  }
  if (!cliBin) return { command: null, prefixArgs: [] };
  return { command: cliBin, prefixArgs: [] };
}

export function buildIsolatedEnv(profile: AccountProfile): {
  env: NodeJS.ProcessEnv;
  missingCredentialReason?: string;
} {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const iso = profile.isolatedPaths;
  if (iso?.geminiDir && iso?.appDataDir) {
    env.ANTIGRAVITY_APP_DATA_DIR = path.join(iso.geminiDir, iso.appDataDir);
  }
  if (profile.authMethod === 'gemini-api-key') {
    const varName = (profile.envVarRef || 'GEMINI_API_KEY').trim();
    const val = process.env[varName]?.trim();
    if (!val) {
      return {
        env,
        missingCredentialReason: `환경 변수 '${varName}'가 설정되어 있지 않습니다.`,
      };
    }
    // Pass into isolated child env strictly in memory; never persist or log.
    env.GEMINI_API_KEY = val;
  } else if (profile.authMethod === 'agent-platform') {
    env.AGY_ADC_AUTH = 'true';
    if (profile.gcpProject) env.GOOGLE_CLOUD_PROJECT = profile.gcpProject;
    if (profile.gcpLocation) env.GOOGLE_CLOUD_LOCATION = profile.gcpLocation;
    if (iso?.cloudsdkConfigDir) {
      env.CLOUDSDK_CONFIG = iso.cloudsdkConfigDir;
    }
    const adcEnvRef = profile.envVarRef?.trim();
    if (adcEnvRef) {
      const credPath = process.env[adcEnvRef]?.trim();
      if (!credPath) {
        return {
          env,
          missingCredentialReason: `ADC 경로 환경 변수 '${adcEnvRef}'가 설정되어 있지 않습니다.`,
        };
      }
      env.GOOGLE_APPLICATION_CREDENTIALS = credPath;
    }
  }
  return { env };
}

class AcpStdioConnection {
  private readonly proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buf = '';
  private closed = false;
  private exitError: Error | null = null;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
    this.proc = spawn(command, args, {
      cwd: cwd || os.tmpdir(),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString('utf8');
      const lines = this.buf.split('\n');
      this.buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed) as JsonRpcResponse;
          if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
              entry.reject(
                new AcpRpcError(
                  typeof msg.error.code === 'number' ? msg.error.code : -32000,
                  msg.error.message || 'ACP JSON-RPC error',
                  msg.error.data,
                ),
              );
            } else {
              entry.resolve(msg.result);
            }
          }
        } catch {
          // Ignore non-JSON stderr/banner lines
        }
      }
    });

    this.proc.on('error', (err) => {
      this.failAll(err);
    });

    this.proc.on('exit', (code, signal) => {
      const reason = `ACP subprocess exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
      this.failAll(new Error(reason));
    });
  }

  get pid(): number | null {
    return this.proc.pid ?? null;
  }

  get isAlive(): boolean {
    return !this.closed && this.exitError === null && !this.proc.killed;
  }

  private failAll(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.exitError = err;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  request<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (this.closed || this.exitError) {
      return Promise.reject(this.exitError || new Error('ACP connection closed'));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error('Operation aborted'));
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          clearTimeout(p.timer);
          reject(new Error('ACP request aborted'));
        }
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (v) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(v as T);
        },
        reject: (e) => {
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(e);
        },
        timer,
      });

      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      this.proc.stdin.write(payload + '\n', (writeErr) => {
        if (writeErr && this.pending.has(id)) {
          const entry = this.pending.get(id)!;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          if (signal) signal.removeEventListener('abort', onAbort);
          entry.reject(writeErr);
        }
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.failAll(new Error('ACP connection closed by host'));
    try {
      this.proc.stdin.destroy();
    } catch {}
    try {
      this.proc.stdout.destroy();
    } catch {}
    try {
      this.proc.stderr.destroy();
    } catch {}
    try {
      this.proc.kill();
    } catch {}
  }
}

interface ManagedRuntimeRecord {
  conn: AcpStdioConnection;
  status: IsolatedRuntimeStatus;
  sessionId: string | null;
}

/**
 * Official Antigravity ACP (`agy acp --stdio`) driver and isolated runtime manager.
 */
export class AcpClientService {
  private readonly isolatedRuntimes = new Map<string, ManagedRuntimeRecord>();

  private async openConnection(
    paths: AntigravityPaths,
    options?: {
      geminiDir?: string;
      appDataDir?: string;
      extraEnv?: NodeJS.ProcessEnv;
      cwd?: string;
      timeoutMs?: number;
    },
  ): Promise<{ conn: AcpStdioConnection; init: AcpInitializeResult }> {
    const cliBin = await resolveAgyCliBinary(paths);
    const spec = resolveAcpCommandSpec(cliBin);
    if (!spec.command) {
      throw new Error('Antigravity CLI (`agy`)가 설치되어 있지 않거나 찾을 수 없습니다.');
    }

    const args = [...spec.prefixArgs, 'acp', '--stdio'];
    if (options?.geminiDir) args.push('--gemini-dir', options.geminiDir);
    if (options?.appDataDir) args.push('--app-data-dir', options.appDataDir);

    const conn = new AcpStdioConnection(
      spec.command,
      args,
      { ...process.env, ...options?.extraEnv },
      options?.cwd,
    );

    try {
      const init = await conn.request<AcpInitializeResult>(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: { auth: { terminal: true }, terminal: true },
          clientInfo: { name: 'agy-control-account-manager', version: '1.5.11' },
        },
        options?.timeoutMs ?? 15_000,
      );
      return { conn, init };
    } catch (err) {
      conn.close();
      throw err;
    }
  }

  async probeCapabilities(paths: AntigravityPaths): Promise<{
    acpSupported: boolean;
    acpVersion: string | null;
    acpAuthLogout: boolean;
    authMethods: AcpAuthMethodDescriptor[];
    error?: string;
  }> {
    try {
      const { conn, init } = await this.openConnection(paths, { timeoutMs: 60_000 });
      try {
        return {
          acpSupported: true,
          acpVersion: init.agentInfo?.version ?? null,
          acpAuthLogout: Boolean(init.agentCapabilities?.auth?.logout),
          authMethods: Array.isArray(init.authMethods) ? init.authMethods : [],
        };
      } finally {
        conn.close();
      }
    } catch (err) {
      return {
        acpSupported: false,
        acpVersion: null,
        acpAuthLogout: false,
        authMethods: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async invokeLogout(
    paths: AntigravityPaths,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ ok: boolean; acpVersion: string | null }> {
    const { conn, init } = await this.openConnection(paths, {
      timeoutMs: options?.timeoutMs ?? 10_000,
    });
    try {
      if (!init.agentCapabilities?.auth?.logout) {
        throw new Error('현재 ACP 서버가 auth.logout 기능을 광고하지 않습니다.');
      }
      await conn.request('logout', {}, options?.timeoutMs ?? 15_000, options?.signal);
      return { ok: true, acpVersion: init.agentInfo?.version ?? null };
    } finally {
      conn.close();
    }
  }

  async invokeAuthenticate(
    paths: AntigravityPaths,
    methodId: AuthMethodId,
    options?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      geminiDir?: string;
      appDataDir?: string;
      extraEnv?: NodeJS.ProcessEnv;
    },
  ): Promise<{ ok: boolean; methodId: AuthMethodId }> {
    const { conn, init } = await this.openConnection(paths, {
      geminiDir: options?.geminiDir,
      appDataDir: options?.appDataDir,
      extraEnv: options?.extraEnv,
      timeoutMs: options?.timeoutMs ? Math.min(options.timeoutMs, 30_000) : 30_000,
    });

    const onAbort = () => conn.close();
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const methods = init.authMethods ?? [];
      if (methods.length > 0 && !methods.some((m) => m.id === methodId)) {
        throw new Error(`ACP 서버가 인증 방식 '${methodId}'를 지원하지 않습니다.`);
      }
      await conn.request(
        'authenticate',
        { methodId },
        options?.timeoutMs ?? 300_000,
        options?.signal,
      );
      return { ok: true, methodId };
    } finally {
      options?.signal?.removeEventListener('abort', onAbort);
      conn.close();
    }
  }

  async probeModelsAndTier(
    paths: AntigravityPaths,
    options?: {
      geminiDir?: string;
      appDataDir?: string;
      extraEnv?: NodeJS.ProcessEnv;
      cwd?: string;
    },
  ): Promise<{
    models: string[];
    tierId: string | null;
    tierName: string | null;
    error?: string;
  }> {
    try {
      const { conn } = await this.openConnection(paths, {
        ...options,
        timeoutMs: 60_000,
      });
      try {
        const res = await conn.request<AcpSessionNewResult>(
          'session/new',
          { cwd: options?.cwd || os.tmpdir(), mcpServers: [] },
          45_000,
        );
        const models = (res.models?.availableModels ?? [])
          .map((m) => m.modelId || m.name || '')
          .filter(Boolean);
        return {
          models,
          tierId: res._meta?.antigravity?.tier?.id ?? null,
          tierName: res._meta?.antigravity?.tier?.name ?? null,
        };
      } finally {
        conn.close();
      }
    } catch (err) {
      return {
        models: [],
        tierId: null,
        tierName: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Ensures an isolated non-keyring profile directory exists and configures `modelProvider` when applicable.
   * Secrets are NEVER persisted onto disk.
   */
  async ensureIsolatedStorageDirs(profile: AccountProfile): Promise<void> {
    if (!profile.isolatedPaths) return;
    const { geminiDir, appDataDir, cloudsdkConfigDir } = profile.isolatedPaths;
    await fs.mkdir(geminiDir, { recursive: true });
    const appDirFull = path.join(geminiDir, appDataDir);
    await fs.mkdir(appDirFull, { recursive: true });
    if (cloudsdkConfigDir) {
      await fs.mkdir(cloudsdkConfigDir, { recursive: true });
    }

    if (profile.authMethod === 'gemini-api-key') {
      const settingsPath = path.join(appDirFull, 'settings.json');
      const existing = await readJsonFile<Record<string, unknown>>(settingsPath, {});
      if (existing.modelProvider !== 'gemini') {
        await writeJsonAtomic(settingsPath, { ...existing, modelProvider: 'gemini' });
      }
    } else if (profile.authMethod === 'agent-platform') {
      const settingsPath = path.join(appDirFull, 'settings.json');
      if (await pathExists(settingsPath)) {
        const existing = await readJsonFile<Record<string, unknown>>(settingsPath, {});
        if (existing.modelProvider === 'gemini') {
          const { modelProvider: _removed, ...rest } = existing;
          await writeJsonAtomic(settingsPath, rest);
        }
      }
    }
  }

  async startIsolatedRuntime(
    paths: AntigravityPaths,
    profile: AccountProfile,
  ): Promise<IsolatedRuntimeStatus> {
    if (profile.independenceLevel !== 'isolated-runtime-profile' || !profile.isolatedPaths) {
      throw new Error(
        `계정 '${profile.alias}'은(는) 공유 OS 키링 방식(${profile.authMethod})이므로 독립 인증 런타임으로 실행할 수 없습니다.`,
      );
    }

    const existing = this.isolatedRuntimes.get(profile.id);
    if (existing && existing.conn.isAlive) {
      existing.status.lastCheckedAt = new Date().toISOString();
      return { ...existing.status };
    }
    if (existing) {
      existing.conn.close();
      this.isolatedRuntimes.delete(profile.id);
    }

    await this.ensureIsolatedStorageDirs(profile);
    const { env, missingCredentialReason } = buildIsolatedEnv(profile);
    if (missingCredentialReason) {
      const errStatus: IsolatedRuntimeStatus = {
        accountId: profile.id,
        alias: profile.alias,
        authMethod: profile.authMethod,
        pid: null,
        status: 'error',
        geminiDir: profile.isolatedPaths.geminiDir,
        appDataDir: profile.isolatedPaths.appDataDir,
        acpVersion: null,
        activeModels: [],
        userTierName: null,
        error: missingCredentialReason,
        startedAt: null,
        lastCheckedAt: new Date().toISOString(),
      };
      return errStatus;
    }

    const { conn, init } = await this.openConnection(paths, {
      geminiDir: profile.isolatedPaths.geminiDir,
      appDataDir: profile.isolatedPaths.appDataDir,
      extraEnv: env,
      cwd: profile.isolatedPaths.workspaceDir || os.tmpdir(),
      timeoutMs: 12_000,
    });

    try {
      const methods = init.authMethods ?? [];
      if (methods.some((m) => m.id === profile.authMethod)) {
        await conn.request(
          'authenticate',
          { methodId: profile.authMethod },
          10_000,
        );
      }

      const sess = await conn.request<AcpSessionNewResult>(
        'session/new',
        {
          cwd: profile.isolatedPaths.workspaceDir || os.tmpdir(),
          mcpServers: [],
        },
        15_000,
      );

      const now = new Date().toISOString();
      const status: IsolatedRuntimeStatus = {
        accountId: profile.id,
        alias: profile.alias,
        authMethod: profile.authMethod,
        pid: conn.pid,
        status: 'running',
        geminiDir: profile.isolatedPaths.geminiDir,
        appDataDir: profile.isolatedPaths.appDataDir,
        acpVersion: init.agentInfo?.version ?? null,
        activeModels: (sess.models?.availableModels ?? [])
          .map((m) => m.modelId || m.name || '')
          .filter(Boolean),
        userTierName: sess._meta?.antigravity?.tier?.name ?? null,
        error: null,
        startedAt: now,
        lastCheckedAt: now,
      };
      this.isolatedRuntimes.set(profile.id, {
        conn,
        status,
        sessionId: sess.sessionId ?? null,
      });
      return { ...status };
    } catch (err) {
      conn.close();
      return {
        accountId: profile.id,
        alias: profile.alias,
        authMethod: profile.authMethod,
        pid: null,
        status: 'error',
        geminiDir: profile.isolatedPaths.geminiDir,
        appDataDir: profile.isolatedPaths.appDataDir,
        acpVersion: init.agentInfo?.version ?? null,
        activeModels: [],
        userTierName: null,
        error: err instanceof Error ? err.message : String(err),
        startedAt: null,
        lastCheckedAt: new Date().toISOString(),
      };
    }
  }

  stopIsolatedRuntime(accountId: string): boolean {
    const rec = this.isolatedRuntimes.get(accountId);
    if (!rec) return false;
    rec.conn.close();
    this.isolatedRuntimes.delete(accountId);
    return true;
  }

  stopAllIsolatedRuntimes(): string[] {
    const stopped: string[] = [];
    for (const [id, rec] of this.isolatedRuntimes) {
      rec.conn.close();
      this.isolatedRuntimes.delete(id);
      stopped.push(id);
    }
    return stopped;
  }

  isRuntimeAlive(accountId: string): boolean {
    const rec = this.isolatedRuntimes.get(accountId);
    if (!rec) return false;
    if (!rec.conn.isAlive) {
      this.isolatedRuntimes.delete(accountId);
      return false;
    }
    return true;
  }

  getRuntimeSessionId(accountId: string): string | null {
    return this.isolatedRuntimes.get(accountId)?.sessionId ?? null;
  }

  async sendIsolatedPrompt(
    accountId: string,
    prompt: string,
    sessionId?: string | null,
  ): Promise<{ sessionId: string | null; result: unknown }> {
    const rec = this.isolatedRuntimes.get(accountId);
    if (!rec || !rec.conn.isAlive) {
      throw new Error(`격리 런타임 '${accountId}'이(가) 실행 중이 아닙니다.`);
    }
    const targetSession = sessionId || rec.sessionId;
    if (!targetSession) {
      const created = await rec.conn.request<AcpSessionNewResult>(
        'session/new',
        { cwd: os.tmpdir(), mcpServers: [] },
        15_000,
      );
      rec.sessionId = created.sessionId ?? null;
    }
    const finalSessionId = sessionId || rec.sessionId;
    const result = await rec.conn.request(
      'session/prompt',
      {
        sessionId: finalSessionId,
        prompt: [{ type: 'text', text: prompt }],
      },
      60_000,
    );
    rec.status.lastCheckedAt = new Date().toISOString();
    return { sessionId: finalSessionId, result };
  }

  listIsolatedRuntimes(): IsolatedRuntimeStatus[] {
    const now = new Date().toISOString();
    const out: IsolatedRuntimeStatus[] = [];
    for (const [id, rec] of this.isolatedRuntimes) {
      if (!rec.conn.isAlive) {
        this.isolatedRuntimes.delete(id);
        continue;
      }
      rec.status.lastCheckedAt = now;
      out.push({ ...rec.status });
    }
    return out;
  }

  /**
   * Spawns official `agy acp --login` in OOB mode (using SSH_CONNECTION/ANTIGRAVITY_REMOTE_OOB_AUTH),
   * extracts the unmodified Google OAuth authorization URL printed by `agy`, and accepts the auth code/callback URL on stdin.
   */
  async startOobLogin(
    paths: AntigravityPaths,
    options?: {
      signal?: AbortSignal;
      onAuthUrl?: (url: string) => void;
      onOutputLine?: (line: string) => void;
    },
  ): Promise<OobLoginHandle> {
    const cliBin = await resolveAgyCliBinary(paths);
    const { command, prefixArgs } = resolveAcpCommandSpec(cliBin);
    if (!command) {
      throw new Error('Antigravity CLI (agy) 바이너리를 찾을 수 없어 OOB OAuth를 시작할 수 없습니다.');
    }

    const args = [...prefixArgs, 'acp', '--login'];
    const child = spawn(command, args, {
      cwd: os.tmpdir(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22',
        ANTIGRAVITY_REMOTE_OOB_AUTH: '1',
      },
    });

    let capturedUrl: string | null = null;
    let lastErrorLine: string | null = null;

    const handleData = (raw: Buffer) => {
      const text = raw.toString('utf8');
      for (const line of text.split(/\r?\n/)) {
        const clean = line.trim();
        if (!clean) continue;
        options?.onOutputLine?.(clean);
        const match = clean.match(/https:\/\/accounts\.google\.com\/[^\s"'<>]+/i);
        if (match && !capturedUrl) {
          capturedUrl = match[0];
          options?.onAuthUrl?.(capturedUrl);
        }
        if (/failed|error|denied|invalid/i.test(clean)) {
          lastErrorLine = clean;
        }
      }
    };

    child.stdout.on('data', handleData);
    child.stderr.on('data', handleData);

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    };
    options?.signal?.addEventListener('abort', onAbort, { once: true });

    const done = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      child.once('error', (err) => {
        options?.signal?.removeEventListener('abort', onAbort);
        resolve({ ok: false, error: err.message });
      });
      child.once('exit', (code, signal) => {
        options?.signal?.removeEventListener('abort', onAbort);
        if (options?.signal?.aborted) {
          resolve({ ok: false, error: '인증이 취소되었습니다 (aborted).' });
        } else if (code === 0) {
          resolve({ ok: true });
        } else {
          resolve({
            ok: false,
            error: lastErrorLine || `agy acp --login 종료 코드 ${String(code ?? signal)}`,
          });
        }
      });
    });

    return {
      submitCode: (input: string) => {
        if (!child.stdin || child.killed || child.exitCode !== null) return false;
        child.stdin.write(`${input.trim()}\n`);
        return true;
      },
      kill: () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      },
      done,
    };
  }
}
