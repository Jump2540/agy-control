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
  const homeDir = os.homedir();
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

export async function writeJsonAtomic(
  filePath: string,
  data: unknown,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmpPath, filePath);
}

export async function getDirectorySizeBytes(
  dirPath: string,
  maxDepth = 3,
): Promise<number> {
  if (!(await pathExists(dirPath))) return 0;
  let total = 0;

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.stat(fullPath);
          total += stat.size;
        } catch {
          // Ignore transient files
        }
      }
    }
  }

  await walk(dirPath, 0);
  return total;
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
