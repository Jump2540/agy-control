import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import {
  AntigravityPaths,
  pathExists,
  readJsonFile,
  writeJsonAtomic,
} from '../server/paths.js';
import type {
  AgyEventType,
  WebhookPlatform,
  WebhookSummary,
} from '../shared/types.js';

export const ALL_EVENT_TYPES: AgyEventType[] = [
  'conversation.created',
  'conversation.updated',
  'conversation.completed',
  'conversation.deleted',
  'conversation.queue_updated',
  'batch.dispatched',
  'skill.saved',
  'skill.deleted',
  'rule.saved',
  'hook.updated',
  'mcp.updated',
  'plugin.scaffolded',
  'automation.saved',
  'automation.deleted',
  'template.saved',
  'command.executed',
  'usage.snapshot',
  'account.updated',
  'account.switched',
  'account.auth_state',
  'account.logout',
  'account.quota_updated',
  'account.quota_failover',
  'runtime.registered',
  'runtime.switched',
  'runtime.status',
  'runtime.restarted',
  'worker.provisioned',
  'worker.started',
  'worker.stopped',
  'worker.reauth_required',
  'worker.removed',
  'test.ping',
];

export interface StoredWebhook {
  id: string;
  name: string;
  platform: WebhookPlatform;
  url: string;
  events: AgyEventType[];
  enabled: boolean;
  secret?: string;
  createdAt: string;
  lastSentAt?: string;
  lastStatus?: number;
  lastError?: string;
}

interface IntegrationsStoreFile {
  webhooks: StoredWebhook[];
}

export interface GatewayConfigFile {
  host: string;
  port: number;
  externalPort?: number;
  externalHost?: string;
  token: string;
  previousToken?: string;
  previousTokenExpiresAt?: string;
  corsOrigin: string;
}

function integrationsFile(paths: AntigravityPaths): string {
  return path.join(paths.pluginDataDir, 'integrations.json');
}

function gatewayFile(paths: AntigravityPaths): string {
  return path.join(paths.pluginDataDir, 'gateway.json');
}

export function maskSecretUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const visible = parts.slice(0, -1).join('/');
      return `${parsed.origin}/${visible}/***`;
    }
    return `${parsed.origin}/***`;
  } catch {
    return '***';
  }
}

export function maskToken(token: string): string {
  if (!token) return '';
  if (token.length <= 10) return '***';
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

export function toWebhookSummary(w: StoredWebhook): WebhookSummary {
  return {
    id: w.id,
    name: w.name,
    platform: w.platform,
    urlMasked: maskSecretUrl(w.url),
    events: w.events,
    enabled: w.enabled,
    hasSecret: Boolean(w.secret),
    createdAt: w.createdAt,
    lastSentAt: w.lastSentAt,
    lastStatus: w.lastStatus,
    lastError: w.lastError,
  };
}

export async function listStoredWebhooks(
  paths: AntigravityPaths,
): Promise<StoredWebhook[]> {
  const data = await readJsonFile<IntegrationsStoreFile>(
    integrationsFile(paths),
    { webhooks: [] },
  );
  return Array.isArray(data.webhooks) ? data.webhooks : [];
}

export async function saveStoredWebhook(
  paths: AntigravityPaths,
  input: {
    id?: string;
    name: string;
    platform: WebhookPlatform;
    url?: string;
    events: AgyEventType[];
    enabled?: boolean;
    secret?: string;
  },
): Promise<StoredWebhook[]> {
  const current = await listStoredWebhooks(paths);
  const existing = input.id ? current.find((w) => w.id === input.id) : undefined;

  const url = (input.url?.trim() || existing?.url || '').trim();
  if (!url) {
    throw new Error('Webhook URL is required.');
  }
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must start with http:// or https://');
  }

  const id =
    input.id?.trim() ||
    `${input.platform}-${Date.now().toString(36)}-${crypto
      .randomBytes(2)
      .toString('hex')}`;

  const next: StoredWebhook = {
    id,
    name: input.name.trim() || `${input.platform} webhook`,
    platform: input.platform,
    url,
    events:
      input.events.length > 0
        ? input.events
        : ['conversation.created', 'automation.saved', 'test.ping'],
    enabled: input.enabled ?? existing?.enabled ?? true,
    secret:
      input.secret !== undefined ? input.secret.trim() || undefined : existing?.secret,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
    lastSentAt: existing?.lastSentAt,
    lastStatus: existing?.lastStatus,
    lastError: existing?.lastError,
  };

  const updated = existing
    ? current.map((w) => (w.id === id ? next : w))
    : [next, ...current];

  await writeJsonAtomic(integrationsFile(paths), { webhooks: updated });
  return updated;
}

export async function updateWebhookDeliveryStatus(
  paths: AntigravityPaths,
  id: string,
  status: { lastSentAt: string; lastStatus?: number; lastError?: string },
): Promise<void> {
  const current = await listStoredWebhooks(paths);
  if (!current.some((w) => w.id === id)) return;
  const updated = current.map((w) => (w.id === id ? { ...w, ...status } : w));
  await writeJsonAtomic(integrationsFile(paths), { webhooks: updated });
}

export async function toggleStoredWebhook(
  paths: AntigravityPaths,
  id: string,
  enabled: boolean,
): Promise<StoredWebhook[]> {
  const current = await listStoredWebhooks(paths);
  if (!current.some((w) => w.id === id)) {
    throw new Error(`Webhook '${id}' not found.`);
  }
  const updated = current.map((w) => (w.id === id ? { ...w, enabled } : w));
  await writeJsonAtomic(integrationsFile(paths), { webhooks: updated });
  return updated;
}

export async function deleteStoredWebhook(
  paths: AntigravityPaths,
  id: string,
): Promise<StoredWebhook[]> {
  const current = await listStoredWebhooks(paths);
  const updated = current.filter((w) => w.id !== id);
  await writeJsonAtomic(integrationsFile(paths), { webhooks: updated });
  return updated;
}

export const DEFAULT_EXTERNAL_PORT = 25569;

export function formatExternalUrl(
  externalHost: string | undefined,
  externalPort = DEFAULT_EXTERNAL_PORT,
): string | null {
  const raw = externalHost?.trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      return u.toString().replace(/\/+$/, '');
    } catch {
      return raw.replace(/\/+$/, '');
    }
  }
  const cleanHost = raw.replace(/\/+$/, '');
  return cleanHost.includes(':')
    ? `http://${cleanHost}`
    : `http://${cleanHost}:${externalPort}`;
}

export async function getOrCreateGatewayConfig(
  paths: AntigravityPaths,
): Promise<GatewayConfigFile> {
  const file = gatewayFile(paths);
  const envHost = process.env.AGY_GATEWAY_HOST?.trim();
  const envPort = process.env.AGY_GATEWAY_PORT
    ? Number(process.env.AGY_GATEWAY_PORT)
    : undefined;
  const envExtPort = process.env.AGY_EXTERNAL_PORT
    ? Number(process.env.AGY_EXTERNAL_PORT)
    : undefined;
  const envExtHost = process.env.AGY_EXTERNAL_HOST?.trim();
  const envToken = process.env.AGY_GATEWAY_TOKEN?.trim();
  const envCors = process.env.AGY_GATEWAY_CORS_ORIGIN?.trim();

  if (await pathExists(file)) {
    const stored = await readJsonFile<Partial<GatewayConfigFile>>(file, {});
    if (stored.token) {
      return {
        host: envHost || stored.host || '0.0.0.0',
        port:
          envPort && Number.isFinite(envPort) ? envPort : (stored.port ?? 3000),
        externalPort:
          envExtPort && Number.isFinite(envExtPort)
            ? envExtPort
            : (stored.externalPort ?? DEFAULT_EXTERNAL_PORT),
        externalHost: envExtHost || stored.externalHost || undefined,
        token: envToken || stored.token,
        previousToken: stored.previousToken,
        previousTokenExpiresAt: stored.previousTokenExpiresAt,
        corsOrigin: envCors || stored.corsOrigin || '*',
      };
    }
  }

  const created: GatewayConfigFile = {
    host: envHost || '0.0.0.0',
    port: envPort && Number.isFinite(envPort) ? envPort : 3000,
    externalPort:
      envExtPort && Number.isFinite(envExtPort)
        ? envExtPort
        : DEFAULT_EXTERNAL_PORT,
    externalHost: envExtHost || undefined,
    token: envToken || `agy_${crypto.randomBytes(24).toString('hex')}`,
    corsOrigin: envCors || '*',
  };
  await writeJsonAtomic(file, created);
  if (process.platform !== 'win32') {
    await fs.chmod(file, 0o600).catch(() => undefined);
  }
  return created;
}

export async function updateGatewayNetworkConfig(
  paths: AntigravityPaths,
  patch: {
    host?: string;
    port?: number;
    externalPort?: number;
    externalHost?: string;
  },
): Promise<GatewayConfigFile> {
  const current = await getOrCreateGatewayConfig(paths);
  const nextPort =
    patch.port !== undefined &&
    Number.isInteger(patch.port) &&
    patch.port >= 1 &&
    patch.port <= 65535
      ? patch.port
      : current.port;
  const nextExtPort =
    patch.externalPort !== undefined &&
    Number.isInteger(patch.externalPort) &&
    patch.externalPort >= 1 &&
    patch.externalPort <= 65535
      ? patch.externalPort
      : current.externalPort ?? DEFAULT_EXTERNAL_PORT;
  const nextHost = patch.host?.trim() || current.host;
  const nextExtHost =
    patch.externalHost !== undefined
      ? patch.externalHost.trim() || undefined
      : current.externalHost;

  const updated: GatewayConfigFile = {
    ...current,
    host: nextHost,
    port: nextPort,
    externalPort: nextExtPort,
    externalHost: nextExtHost,
  };
  const file = gatewayFile(paths);
  await writeJsonAtomic(file, updated);
  if (process.platform !== 'win32') {
    await fs.chmod(file, 0o600).catch(() => undefined);
  }
  return updated;
}

export async function rotateGatewayToken(
  paths: AntigravityPaths,
): Promise<GatewayConfigFile> {
  const current = await getOrCreateGatewayConfig(paths);
  const graceExpiresAt = new Date(Date.now() + 180_000).toISOString();
  const updated: GatewayConfigFile = {
    ...current,
    token: `agy_${crypto.randomBytes(24).toString('hex')}`,
    previousToken: current.token,
    previousTokenExpiresAt: graceExpiresAt,
  };
  const file = gatewayFile(paths);
  await writeJsonAtomic(file, updated);
  if (process.platform !== 'win32') {
    await fs.chmod(file, 0o600).catch(() => undefined);
  }
  return updated;
}
