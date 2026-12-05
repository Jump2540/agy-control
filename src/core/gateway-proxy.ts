import path from 'node:path';
import { AntigravityPaths, pathExists, readJsonFile } from '../server/paths.js';
import type { GatewayConfigFile } from '../integrations/store.js';

export async function tryProxyGateway<T>(
  paths: AntigravityPaths,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  apiPath: string,
  body?: unknown,
  timeoutMs = 3500,
): Promise<T | null> {
  if (process.env.AGY_IS_GATEWAY === '1') {
    return null;
  }

  const gwFile = path.join(paths.pluginDataDir, 'gateway.json');
  if (!(await pathExists(gwFile))) {
    return null;
  }

  const cfg = await readJsonFile<Partial<GatewayConfigFile>>(gwFile, {});
  if (!cfg.host || !cfg.port || !cfg.token) {
    return null;
  }

  const connectHost =
    cfg.host === '0.0.0.0' || cfg.host === '::' ? '127.0.0.1' : cfg.host;
  const url = `http://${connectHost}:${cfg.port}${apiPath}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    // Gateway is not running or unreachable
    return null;
  }

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return null;
  }

  if (!res.ok) {
    const errMsg =
      typeof parsed.error === 'string'
        ? parsed.error
        : `Gateway ${method} ${apiPath} failed (${res.status})`;
    throw new Error(errMsg);
  }

  return parsed as T;
}
