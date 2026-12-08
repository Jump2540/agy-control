import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  AntigravityPaths,
  pathExists,
  readJsonFile,
  writeJsonAtomic,
} from '../paths.js';
import type {
  AccountQuotaData,
  QuotaBucket,
  QuotaGroup,
  WorkerVerifyModelResult,
} from '../../shared/types.js';

const execFileAsync = promisify(execFile);

const QUOTA_CACHE_FILE = 'quota-cache.json';
const STATUSLINE_QUOTA_FILE = 'quota-statusline.json';
const DEFAULT_TTL_MS = 60_000;

interface RawCliUsagePayload {
  status?: string;
  error?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: Array<{
        name?: string;
        description?: string;
        buckets?: Array<{
          id?: string;
          name?: string;
          description?: string;
          window?: string;
          remaining_fraction?: number;
          reset_time?: string;
        }>;
      }>;
    };
  };
}

interface StatusLineQuotaCache {
  updatedAt: string;
  planTier: string | null;
  buckets: QuotaBucket[];
}

const inflightByPath = new Map<string, Promise<AccountQuotaData>>();

function toRemainingPercent(fraction: unknown): {
  remainingFraction: number;
  remainingPercent: number;
} {
  const numeric =
    typeof fraction === 'number' && Number.isFinite(fraction) ? fraction : 0;
  const clamped = Math.max(0, Math.min(1, numeric));
  return {
    remainingFraction: clamped,
    remainingPercent: Math.round(clamped * 1000) / 10,
  };
}

/**
 * Resolves the official Antigravity CLI binary (`agy` / `agy.exe`) without invoking a shell.
 */
export async function resolveAgyCliBinary(
  paths: AntigravityPaths,
): Promise<string | null> {
  if (process.env.AGY_CLI_BIN !== undefined) {
    const envBin = process.env.AGY_CLI_BIN.trim();
    if (!envBin || envBin.toLowerCase() === 'none') return null;
    return (await pathExists(envBin)) ? envBin : null;
  }

  const candidates =
    process.platform === 'win32'
      ? [
          path.join(
            process.env.LOCALAPPDATA ||
              path.join(paths.homeDir, 'AppData', 'Local'),
            'agy',
            'bin',
            'agy.exe',
          ),
          path.join(paths.homeDir, '.local', 'bin', 'agy.exe'),
        ]
      : [
          path.join(paths.homeDir, '.local', 'bin', 'agy'),
          '/usr/local/bin/agy',
          '/opt/homebrew/bin/agy',
        ];

  for (const candidate of candidates) {
    if (await pathExists(candidate)) return candidate;
  }

  const exeName = process.platform === 'win32' ? 'agy.exe' : 'agy';
  const pathDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, exeName);
    if (await pathExists(full)) return full;
  }

  return null;
}

/**
 * Parses JSON output from `agy usage --json`.
 */
export function parseAgyUsageOutput(rawJson: string): {
  description: string | null;
  groups: QuotaGroup[];
} {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    throw new Error('agy usage returned empty output.');
  }

  const parsed = JSON.parse(trimmed) as RawCliUsagePayload;
  if (parsed.status && parsed.status !== 'SUCCESS') {
    throw new Error(parsed.error || `agy usage returned status=${parsed.status}`);
  }

  const data = parsed.command?.data;
  if (!data || !Array.isArray(data.groups)) {
    throw new Error('agy usage output missing command.data.groups');
  }

  const groups: QuotaGroup[] = data.groups.map((g) => ({
    name: String(g.name ?? 'Models'),
    description: String(g.description ?? ''),
    buckets: Array.isArray(g.buckets)
      ? g.buckets.map((b) => {
          const pct = toRemainingPercent(b.remaining_fraction);
          return {
            id: String(b.id ?? ''),
            name: String(b.name ?? b.id ?? ''),
            description: String(b.description ?? ''),
            window: String(b.window ?? ''),
            remainingFraction: pct.remainingFraction,
            remainingPercent: pct.remainingPercent,
            resetTime: typeof b.reset_time === 'string' ? b.reset_time : null,
          };
        })
      : [],
  }));

  return {
    description: typeof data.description === 'string' ? data.description : null,
    groups,
  };
}

/**
 * Persists an official Antigravity CLI `statusLine` stdin payload snapshot.
 */
export async function saveStatusLineQuota(
  paths: AntigravityPaths,
  payload: Record<string, unknown>,
): Promise<AccountQuotaData> {
  const planTier =
    typeof payload.plan_tier === 'string' && payload.plan_tier.trim()
      ? payload.plan_tier.trim()
      : null;

  const rawQuota =
    payload.quota && typeof payload.quota === 'object'
      ? (payload.quota as Record<
          string,
          {
            remaining_fraction?: number;
            remaining_amount?: number;
            reset_time?: string;
            disabled?: boolean;
          }
        >)
      : {};

  const buckets: QuotaBucket[] = Object.entries(rawQuota).map(([id, entry]) => {
    const pct = toRemainingPercent(entry?.remaining_fraction);
    const window = id.includes('5h')
      ? '5h'
      : id.includes('weekly')
        ? 'weekly'
        : id;
    return {
      id,
      name: id,
      description: entry?.disabled ? 'Disabled' : 'StatusLine live snapshot',
      window,
      remainingFraction: pct.remainingFraction,
      remainingPercent: pct.remainingPercent,
      resetTime:
        typeof entry?.reset_time === 'string' ? entry.reset_time : null,
    };
  });

  const nowIso = new Date().toISOString();
  const statusRecord: StatusLineQuotaCache = {
    updatedAt: nowIso,
    planTier,
    buckets,
  };
  await writeJsonAtomic(
    path.join(paths.pluginDataDir, STATUSLINE_QUOTA_FILE),
    statusRecord,
  );

  const cliPath = await resolveAgyCliBinary(paths);
  const existingCache = await readJsonFile<AccountQuotaData | null>(
    path.join(paths.pluginDataDir, QUOTA_CACHE_FILE),
    null,
  );
  if (existingCache?.available && planTier) {
    await writeJsonAtomic(path.join(paths.pluginDataDir, QUOTA_CACHE_FILE), {
      ...existingCache,
      planTier,
    });
  }

  return {
    available: buckets.length > 0,
    source: 'statusline',
    cliInstalled: Boolean(cliPath),
    cliPath,
    fetchedAt: nowIso,
    stale: false,
    planTier,
    description: null,
    groups:
      buckets.length > 0
        ? [
            {
              name: 'CLI StatusLine Quota',
              description: 'Antigravity CLI statusLine hook snapshot',
              buckets,
            },
          ]
        : [],
  };
}

async function execAgyCli(
  binPath: string,
  cliArgs: string[],
  timeoutMs: number,
  maxBuffer: number,
): Promise<string> {
  const isNodeScript = binPath.endsWith('.mjs') || binPath.endsWith('.js');
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath);
  const command = isNodeScript
    ? process.execPath
    : isWinBatch
      ? 'cmd.exe'
      : binPath;
  const args = isNodeScript
    ? [binPath, ...cliArgs]
    : isWinBatch
      ? ['/d', '/c', binPath, ...cliArgs]
      : cliArgs;
  const { stdout } = await execFileAsync(command, args, {
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer,
  });
  return stdout;
}

async function runDefaultCliUsage(binPath: string): Promise<string> {
  return execAgyCli(binPath, ['usage', '--json'], 45_000, 1024 * 1024);
}

/**
 * Fetches live remaining Antigravity account quota via official `agy usage --json`,
 * with local cache (default 60s TTL) and graceful fallback.
 */
export async function getAccountQuota(
  paths: AntigravityPaths,
  options: {
    forceRefresh?: boolean;
    cacheTtlMs?: number;
    cacheOnly?: boolean;
    runCliUsage?: (binPath: string) => Promise<string>;
  } = {},
): Promise<AccountQuotaData> {
  const forceRefresh = Boolean(options.forceRefresh);
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_TTL_MS;
  const cacheFile = path.join(paths.pluginDataDir, QUOTA_CACHE_FILE);
  const statusFile = path.join(paths.pluginDataDir, STATUSLINE_QUOTA_FILE);

  const [cached, statusLine, cliPath] = await Promise.all([
    readJsonFile<AccountQuotaData | null>(cacheFile, null),
    readJsonFile<StatusLineQuotaCache | null>(statusFile, null),
    resolveAgyCliBinary(paths),
  ]);

  if (!forceRefresh && cached?.available && cached.fetchedAt) {
    const ageMs = Date.now() - Date.parse(cached.fetchedAt);
    if (!Number.isNaN(ageMs) && ageMs >= 0 && ageMs < cacheTtlMs) {
      return {
        ...cached,
        source: 'cache',
        stale: false,
        cliInstalled: Boolean(cliPath),
        cliPath,
        planTier: statusLine?.planTier ?? cached.planTier ?? null,
      };
    }
  }

  if (options.cacheOnly && !forceRefresh) {
    if (cached?.available) {
      return {
        ...cached,
        source: 'cache',
        stale: true,
        cliInstalled: Boolean(cliPath),
        cliPath,
        planTier: statusLine?.planTier ?? cached.planTier ?? null,
      };
    }
    if (statusLine && statusLine.buckets.length > 0) {
      return {
        available: true,
        source: 'statusline',
        cliInstalled: Boolean(cliPath),
        cliPath,
        fetchedAt: statusLine.updatedAt,
        stale: true,
        planTier: statusLine.planTier,
        description: null,
        groups: [
          {
            name: 'CLI StatusLine Quota',
            description: 'Antigravity CLI statusLine snapshot',
            buckets: statusLine.buckets,
          },
        ],
      };
    }
    return {
      available: false,
      source: cliPath ? 'cache' : 'none',
      cliInstalled: Boolean(cliPath),
      cliPath,
      fetchedAt: null,
      stale: true,
      groups: [],
      error: cliPath
        ? undefined
        : 'Antigravity CLI (agy)가 설치되어 있지 않아 남은 할당량을 조회할 수 없습니다.',
    };
  }

  if (!cliPath) {
    if (statusLine && statusLine.buckets.length > 0) {
      return {
        available: true,
        source: 'statusline',
        cliInstalled: false,
        cliPath: null,
        fetchedAt: statusLine.updatedAt,
        stale: true,
        planTier: statusLine.planTier,
        description: null,
        groups: [
          {
            name: 'CLI StatusLine Quota',
            description: 'Antigravity CLI statusLine snapshot',
            buckets: statusLine.buckets,
          },
        ],
      };
    }
    return {
      available: false,
      source: 'none',
      cliInstalled: false,
      cliPath: null,
      fetchedAt: null,
      groups: [],
      error:
        'Antigravity CLI (agy)가 설치되어 있지 않아 남은 할당량을 조회할 수 없습니다.',
    };
  }

  const key = `${paths.pluginDataDir}::${cliPath}`;
  const existingInflight = !options.runCliUsage
    ? inflightByPath.get(key)
    : undefined;
  if (existingInflight) {
    return existingInflight;
  }

  const runner = options.runCliUsage ?? runDefaultCliUsage;

  const task = (async (): Promise<AccountQuotaData> => {
    try {
      const stdout = await runner(cliPath);
      const parsed = parseAgyUsageOutput(stdout);
      const result: AccountQuotaData = {
        available: true,
        source: 'agy-cli',
        cliInstalled: true,
        cliPath,
        fetchedAt: new Date().toISOString(),
        stale: false,
        planTier: statusLine?.planTier ?? cached?.planTier ?? null,
        description: parsed.description,
        groups: parsed.groups,
      };
      await writeJsonAtomic(cacheFile, result);
      return result;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      if (cached?.available) {
        return {
          ...cached,
          source: 'cache',
          stale: true,
          cliInstalled: true,
          cliPath,
          planTier: statusLine?.planTier ?? cached.planTier ?? null,
          error: errorMsg,
        };
      }
      if (statusLine && statusLine.buckets.length > 0) {
        return {
          available: true,
          source: 'statusline',
          cliInstalled: true,
          cliPath,
          fetchedAt: statusLine.updatedAt,
          stale: true,
          planTier: statusLine.planTier,
          description: null,
          groups: [
            {
              name: 'CLI StatusLine Quota',
              description: 'Antigravity CLI statusLine snapshot',
              buckets: statusLine.buckets,
            },
          ],
          error: errorMsg,
        };
      }
      return {
        available: false,
        source: 'none',
        cliInstalled: true,
        cliPath,
        fetchedAt: null,
        groups: [],
        error: errorMsg,
      };
    } finally {
      if (!options.runCliUsage) {
        inflightByPath.delete(key);
      }
    }
  })();

  if (!options.runCliUsage) {
    inflightByPath.set(key, task);
  }
  return task;
}

/**
 * Parses model identifiers from `agy models` stdout.
 */
export function parseAgyModelsOutput(rawOutput: string): string[] {
  const models: string[] = [];
  for (const rawLine of rawOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line) || /^error\b/i.test(line)) continue;
    const [firstCol] = line.split(/\t|\s{2,}/);
    const id = firstCol?.trim();
    if (id && /^[a-z0-9._-]+$/i.test(id) && !models.includes(id)) {
      models.push(id);
    }
  }
  return models;
}

/**
 * Lists available Antigravity model IDs via the official `agy models` CLI command.
 */
export async function listAgyModels(paths: AntigravityPaths): Promise<string[]> {
  const cliPath = await resolveAgyCliBinary(paths);
  if (!cliPath) return [];
  try {
    const stdout = await execAgyCli(cliPath, ['models'], 45_000, 512 * 1024);
    return parseAgyModelsOutput(stdout);
  } catch {
    return [];
  }
}

export interface CliSavedConversationEntry {
  id: string;
  sizeLabel: string;
  modifiedAt: string;
  status: string;
  title: string;
}

/**
 * Parses `agy conversations list` tabular output cleanly.
 */
export async function listAgyCliConversations(
  paths: AntigravityPaths,
): Promise<CliSavedConversationEntry[]> {
  const cliPath = await resolveAgyCliBinary(paths);
  if (!cliPath) return [];
  try {
    const stdout = await execAgyCli(
      cliPath,
      ['conversations', 'list'],
      30_000,
      512 * 1024,
    );
    const results: CliSavedConversationEntry[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (
        !line ||
        line.startsWith('Saved conversations:') ||
        line.startsWith('ID ')
      ) {
        continue;
      }
      const m = line.match(
        /^([a-zA-Z0-9._-]+)\s{2,}(\S+(?:\s+[KMG]?B)?)\s{2,}(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s{2,}(\S+)\s{2,}(.+)$/,
      );
      if (m) {
        results.push({
          id: m[1],
          sizeLabel: m[2].trim(),
          modifiedAt: m[3].trim(),
          status: m[4].trim().toLowerCase(),
          title: m[5].trim(),
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Executes a non-interactive model prompt using official `agy -p <prompt> --output-format json`
 * so headless Workers (Windows local user, WSL2, VM, remote host) verify real inference & execute turns.
 */
export async function runAgyHeadlessPrompt(
  paths: AntigravityPaths,
  options: {
    prompt: string;
    model?: string;
    conversationId?: string;
    timeoutMs?: number;
  },
): Promise<WorkerVerifyModelResult> {
  const started = Date.now();
  const cliPath = await resolveAgyCliBinary(paths);
  if (!cliPath) {
    return {
      ok: false,
      model: options.model || 'default',
      conversationId: null,
      responsePreview: '',
      latencyMs: Date.now() - started,
      source: 'agy-cli',
      error: 'Antigravity CLI (agy) 바이너리를 찾을 수 없습니다.',
    };
  }

  const args = ['-p', options.prompt, '--output-format', 'json'];
  if (options.model?.trim()) {
    args.push('--model', options.model.trim());
  }
  if (options.conversationId?.trim()) {
    args.push('--conversation', options.conversationId.trim());
  }

  try {
    const stdout = await execAgyCli(
      cliPath,
      args,
      options.timeoutMs ?? 45_000,
      2 * 1024 * 1024,
    );
    const line =
      stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('{') && l.endsWith('}'))
        .pop() || stdout.trim();
    const parsed = JSON.parse(line) as {
      conversation_id?: string;
      status?: string;
      response?: string;
      error?: string;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        total_tokens?: number;
      };
    };
    const ok = String(parsed.status ?? '').toUpperCase() === 'SUCCESS';
    return {
      ok,
      model: options.model || 'default',
      conversationId: parsed.conversation_id || options.conversationId || null,
      responsePreview: (parsed.response ?? '').trim().slice(0, 240),
      latencyMs: Date.now() - started,
      source: 'agy-cli',
      usage: parsed.usage
        ? {
            inputTokens: Number(parsed.usage.input_tokens ?? 0),
            outputTokens: Number(parsed.usage.output_tokens ?? 0),
            totalTokens: Number(parsed.usage.total_tokens ?? 0),
          }
        : undefined,
      error: ok ? undefined : parsed.error || `Unexpected status: ${parsed.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      model: options.model || 'default',
      conversationId: null,
      responsePreview: '',
      latencyMs: Date.now() - started,
      source: 'agy-cli',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
