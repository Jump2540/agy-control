import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface AntigravityPaths {
  homeDir: string;
  geminiDir: string;
  configDir: string;
  appDataDir: string;
  pluginDataDir: string;
  workspaceDirs: string[];
}

export function resolvePaths(extraWorkspaceDirs: string[] = []): AntigravityPaths {
  const homeDir = process.env.ANTIGRAVITY_HOME?.trim()
    ? path.resolve(process.env.ANTIGRAVITY_HOME)
    : os.homedir();
  const geminiDir = path.join(homeDir, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const envAppData = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  const appDataDir = envAppData
    ? path.resolve(envAppData)
    : path.join(geminiDir, 'antigravity');
  const envPluginData = process.env.PLUGIN_DATA?.trim();
  const pluginDataDir = envPluginData
    ? path.resolve(envPluginData)
    : path.join(appDataDir, 'plugin_data', 'agy-control');

  const workspaceDirs = Array.from(
    new Set(
      extraWorkspaceDirs
        .map((dir) => dir.trim())
        .filter(Boolean)
        .map((dir) => path.resolve(dir)),
    ),
  );

  return {
    homeDir,
    geminiDir,
    configDir,
    appDataDir,
    pluginDataDir,
    workspaceDirs,
  };
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function readJsonFile<T = unknown>(
  filePath: string,
  fallback: T,
): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    // Strip UTF-8 BOM if present
    const cleaned = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    return JSON.parse(cleaned) as T;
  } catch {
    return fallback;
  }
}

const atomicWriteLocks = new Map<string, Promise<void>>();
let atomicWriteNonce = 0;

export async function writeJsonAtomic(
  filePath: string,
  data: unknown,
): Promise<void> {
  const lockKey = path.resolve(filePath).toLowerCase();
  const prev = atomicWriteLocks.get(lockKey) ?? Promise.resolve();
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      const dir = path.dirname(filePath);
      await fs.mkdir(dir, { recursive: true });
      atomicWriteNonce += 1;
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${atomicWriteNonce}.tmp`;
      const jsonText = JSON.stringify(data, null, 2) + '\n';
      await fs.writeFile(tmpPath, jsonText, 'utf8');

      // On Windows, transient antivirus/reader contention during rapid sequential writes can throw EPERM/EBUSY/EACCES.
      for (let attempt = 0; attempt < 6; attempt++) {
        try {
          await fs.rename(tmpPath, filePath);
          return;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (
            (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') &&
            attempt < 5
          ) {
            await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
            continue;
          }
          await fs.rm(tmpPath, { force: true }).catch(() => undefined);
          throw err;
        }
      }
    });

  atomicWriteLocks.set(lockKey, next);
  try {
    await next;
  } finally {
    if (atomicWriteLocks.get(lockKey) === next) {
      atomicWriteLocks.delete(lockKey);
    }
  }
}

export async function getDirectorySizeBytes(
  dirPath: string,
  maxDepth = 3,
): Promise<number> {
  if (!(await pathExists(dirPath))) return 0;

  async function walk(current: string, depth: number): Promise<number> {
    if (depth > maxDepth) return 0;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return 0;
    }

    let subtotal = 0;
    const chunkSize = 32;
    for (let i = 0; i < entries.length; i += chunkSize) {
      const batch = entries.slice(i, i + chunkSize);
      const sizes = await Promise.all(
        batch.map(async (entry): Promise<number> => {
          const fullPath = path.join(current, entry.name);
          if (entry.isDirectory()) {
            return walk(fullPath, depth + 1);
          }
          if (entry.isFile()) {
            try {
              const stat = await fs.stat(fullPath);
              return stat.size;
            } catch {
              return 0;
            }
          }
          return 0;
        }),
      );
      for (const s of sizes) subtotal += s;
    }
    return subtotal;
  }

  return walk(dirPath, 0);
}

export function uriToLocalPath(uriOrPath: string): string {
  if (!uriOrPath) return '';
  if (uriOrPath.startsWith('file://')) {
    try {
      return fileURLToPath(uriOrPath);
    } catch {
      const stripped = uriOrPath.replace(/^file:\/\/\/?/, '');
      return decodeURIComponent(stripped);
    }
  }
  return uriOrPath;
}

export function localPathToUri(localPath: string): string {
  return pathToFileURL(path.resolve(localPath)).toString();
}

export function sanitizeSlug(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

export function isValidKebabName(name: string): boolean {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name);
}

export function parseFrontmatter(markdown: string): {
  meta: Record<string, string>;
  body: string;
} {
  const normalized = markdown.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { meta: {}, body: normalized };
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  if (endIdx === -1) {
    return { meta: {}, body: normalized };
  }
  const yamlBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5);
  const meta: Record<string, string> = {};
  const lines = yamlBlock.split('\n');
  let currentKey = '';
  let multiline = false;
  let buffer: string[] = [];

  const flush = () => {
    if (currentKey && multiline) {
      meta[currentKey] = buffer.join(' ').trim();
      buffer = [];
      multiline = false;
    }
  };

  for (const line of lines) {
    if (multiline) {
      if (line.startsWith('  ') || line.startsWith('\t')) {
        buffer.push(line.trim());
        continue;
      }
      flush();
    }
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    const rawVal = line.slice(colonIdx + 1).trim();
    if (rawVal === '>-' || rawVal === '>' || rawVal === '|-' || rawVal === '|') {
      currentKey = key;
      multiline = true;
      buffer = [];
    } else {
      currentKey = key;
      meta[key] = rawVal.replace(/^['"]|['"]$/g, '');
    }
  }
  flush();

  return { meta, body };
}
