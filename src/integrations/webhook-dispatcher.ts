import crypto from 'node:crypto';
import type { AntigravityPaths } from '../server/paths.js';
import type { AgyEvent, AgyEventType } from '../shared/types.js';
import {
  listStoredWebhooks,
  StoredWebhook,
  updateWebhookDeliveryStatus,
} from './store.js';

const EVENT_COLORS: Record<AgyEventType, number> = {
  'conversation.created': 0x3b82f6,
  'conversation.updated': 0x6366f1,
  'conversation.completed': 0x10b981,
  'conversation.deleted': 0xef4444,
  'conversation.queue_updated': 0x0ea5e9,
  'batch.dispatched': 0x8b5cf6,
  'skill.saved': 0x10b981,
  'skill.deleted': 0xf59e0b,
  'rule.saved': 0x10b981,
  'hook.updated': 0x0ea5e9,
  'mcp.updated': 0x0ea5e9,
  'plugin.scaffolded': 0x10b981,
  'automation.saved': 0x14b8a6,
  'automation.deleted': 0xf59e0b,
  'template.saved': 0x6366f1,
  'command.executed': 0x3b82f6,
  'usage.snapshot': 0x0ea5e9,
  'account.updated': 0x3b82f6,
  'account.switched': 0x22c55e,
  'account.auth_state': 0x8b5cf6,
  'account.logout': 0xf59e0b,
  'account.quota_updated': 0x0ea5e9,
  'account.quota_failover': 0xf59e0b,
  'account.browser_profile_updated': 0x3b82f6,
  'account.user_action_required': 0xf59e0b,
  'runtime.registered': 0x10b981,
  'runtime.switched': 0x22c55e,
  'runtime.status': 0xf59e0b,
  'runtime.restarted': 0x6366f1,
  'worker.provisioned': 0x10b981,
  'worker.started': 0x22c55e,
  'worker.stopped': 0x64748b,
  'worker.reauth_required': 0xef4444,
  'worker.removed': 0xf59e0b,
  'gateway.token_rotated': 0x10b981,
  'gateway.network_updated': 0x0ea5e9,
  'test.ping': 0x22c55e,
};

export function formatWebhookPayload(
  webhook: StoredWebhook,
  event: AgyEvent,
): unknown {
  if (webhook.platform === 'discord') {
    const fields = Object.entries(event.payload)
      .slice(0, 6)
      .map(([name, value]) => ({
        name,
        value:
          typeof value === 'string'
            ? value.slice(0, 200)
            : JSON.stringify(value).slice(0, 200),
        inline: true,
      }));

    return {
      username: 'AGY Control',
      embeds: [
        {
          title: `[${event.type}]`,
          description: event.summary,
          color: EVENT_COLORS[event.type] ?? 0x3b82f6,
          fields,
          timestamp: event.timestamp,
          footer: { text: `source: ${event.source}` },
        },
      ],
    };
  }

  if (webhook.platform === 'slack') {
    return {
      text: `*[AGY Control | ${event.type}]* ${event.summary}`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `*${event.type}*\n${event.summary}`,
          },
        },
        {
          type: 'context',
          elements: [
            {
              type: 'mrkdwn',
              text: `Source: \`${event.source}\` · ${event.timestamp}`,
            },
          ],
        },
      ],
    };
  }

  return event;
}

export async function deliverWebhook(
  paths: AntigravityPaths,
  webhook: StoredWebhook,
  event: AgyEvent,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const payload = formatWebhookPayload(webhook, event);
  const bodyText = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'AGY-Control/1.0',
  };
  if (webhook.secret) {
    const sig = crypto
      .createHmac('sha256', webhook.secret)
      .update(bodyText)
      .digest('hex');
    headers['X-AGY-Signature-256'] = `sha256=${sig}`;
  }

  const now = new Date().toISOString();
  try {
    const res = await fetch(webhook.url, {
      method: 'POST',
      headers,
      body: bodyText,
      signal: AbortSignal.timeout(8000),
    });
    const ok = res.ok;
    const error = ok ? undefined : `HTTP ${res.status}`;
    await updateWebhookDeliveryStatus(paths, webhook.id, {
      lastSentAt: now,
      lastStatus: res.status,
      lastError: error,
    });
    return { ok, status: res.status, error };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await updateWebhookDeliveryStatus(paths, webhook.id, {
      lastSentAt: now,
      lastError: error,
    });
    return { ok: false, error };
  }
}

export async function dispatchEventToWebhooks(
  paths: AntigravityPaths,
  event: AgyEvent,
): Promise<void> {
  const webhooks = await listStoredWebhooks(paths);
  const matching = webhooks.filter(
    (w) => w.enabled && w.events.includes(event.type),
  );
  if (matching.length === 0) return;

  await Promise.allSettled(
    matching.map((w) => deliverWebhook(paths, w, event)),
  );
}
