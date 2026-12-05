import type {
  AccountQuotaData,
  AgyEvent,
  CommandExecutionResult,
  ConversationItem,
  ConversationListResult,
  ConversationTranscriptResult,
  CustomizationsInventory,
  IntegrationsData,
  OrchestrationData,
  ProjectsAndSettingsData,
  SendConversationMessageResult,
  SystemOverview,
  UsageMetricsData,
  UsageRange,
} from '../shared/types.js';

export interface AgyControlClientOptions {
  baseUrl?: string;
  token: string;
}

/**
 * Lightweight, zero-dependency client SDK for integrating standalone apps,
 * Discord bots, or scripts with AGY Control Gateway.
 */
export class AgyControlClient {
  readonly baseUrl: string;
  private readonly token: string;

  constructor(options: AgyControlClientOptions) {
    this.baseUrl = (options.baseUrl ?? 'http://127.0.0.1:3000').replace(
      /\/+$/,
      '',
    );
    this.token = options.token;
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    if (!res.ok) {
      throw new Error(
        typeof parsed.error === 'string'
          ? parsed.error
          : `Request ${method} ${path} failed (${res.status})`,
      );
    }
    return parsed as T;
  }

  async health(): Promise<{ ok: boolean; service: string; version: string }> {
    const res = await fetch(`${this.baseUrl}/api/v1/health`);
    return (await res.json()) as {
      ok: boolean;
      service: string;
      version: string;
    };
  }

  getOverview(workspaceDir?: string): Promise<SystemOverview> {
    const q = workspaceDir
      ? `?workspaceDir=${encodeURIComponent(workspaceDir)}`
      : '';
    return this.request('GET', `/api/v1/overview${q}`);
  }

  listConversations(params?: {
    pageSize?: number;
    includeArchived?: boolean;
    projectId?: string;
  }): Promise<ConversationListResult> {
    const sp = new URLSearchParams();
    if (params?.pageSize) sp.set('pageSize', String(params.pageSize));
    if (params?.includeArchived) sp.set('includeArchived', 'true');
    if (params?.projectId) sp.set('projectId', params.projectId);
    const qs = sp.toString();
    return this.request('GET', `/api/v1/conversations${qs ? `?${qs}` : ''}`);
  }

  createConversation(input: {
    title?: string;
    model?: string;
    tags?: string[];
    projectId?: string;
    prompt?: string;
  }): Promise<ConversationItem> {
    return this.request('POST', '/api/v1/conversations', input);
  }

  updateConversation(
    conversationId: string,
    patch: {
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      starred?: boolean;
      tags?: string[];
    },
  ): Promise<ConversationItem> {
    return this.request(
      'PATCH',
      `/api/v1/conversations/${encodeURIComponent(conversationId)}`,
      patch,
    );
  }

  getConversationTranscript(
    conversationId: string,
    limit = 120,
  ): Promise<ConversationTranscriptResult> {
    return this.request(
      'GET',
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/transcript?limit=${limit}`,
    );
  }

  sendConversationMessage(
    conversationId: string,
    message: string,
    options?: { model?: string; allowContinueFallback?: boolean },
  ): Promise<SendConversationMessageResult> {
    return this.request(
      'POST',
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
      { message, ...options },
    );
  }

  listCustomizations(workspaceDir?: string): Promise<CustomizationsInventory> {
    const q = workspaceDir
      ? `?workspaceDir=${encodeURIComponent(workspaceDir)}`
      : '';
    return this.request('GET', `/api/v1/customizations${q}`);
  }

  getOrchestrationData(workspaceDir?: string): Promise<OrchestrationData> {
    const q = workspaceDir
      ? `?workspaceDir=${encodeURIComponent(workspaceDir)}`
      : '';
    return this.request('GET', `/api/v1/orchestration${q}`);
  }

  getProjectsAndSettings(): Promise<ProjectsAndSettingsData> {
    return this.request('GET', '/api/v1/projects');
  }

  getUsageMetrics(
    range: UsageRange = 'all',
    options?: { refreshQuota?: boolean },
  ): Promise<UsageMetricsData> {
    const sp = new URLSearchParams({ range });
    if (options?.refreshQuota) sp.set('refreshQuota', 'true');
    return this.request('GET', `/api/v1/usage?${sp.toString()}`);
  }

  getAccountQuota(forceRefresh = false): Promise<AccountQuotaData> {
    const q = forceRefresh ? '?refresh=true' : '';
    return this.request('GET', `/api/v1/quota${q}`);
  }

  getIntegrations(): Promise<IntegrationsData> {
    return this.request('GET', '/api/v1/integrations');
  }

  executeCommand(
    command: string,
    source = 'sdk',
  ): Promise<CommandExecutionResult> {
    return this.request('POST', '/api/v1/commands', { command, source });
  }

  /**
   * Subscribe to real-time SSE events from AGY Control Gateway.
   * Works in both Node 22+ and browsers via fetch streaming.
   */
  subscribeEvents(
    onEvent: (event: AgyEvent) => void,
    onError?: (err: Error) => void,
  ): () => void {
    const ac = new AbortController();

    void (async () => {
      try {
        const res = await fetch(`${this.baseUrl}/api/v1/events`, {
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: 'text/event-stream',
          },
          signal: ac.signal,
        });
        if (!res.ok || !res.body) {
          throw new Error(`SSE connection failed (${res.status})`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLines = frame
              .split('\n')
              .filter((l) => l.startsWith('data:'))
              .map((l) => l.slice(5).trim());
            if (dataLines.length === 0) continue;
            const raw = dataLines.join('\n');
            try {
              const parsed = JSON.parse(raw) as AgyEvent;
              if (parsed.type && parsed.id) {
                onEvent(parsed);
              }
            } catch {
              // Ignore non-event keepalive/connected frames
            }
          }
        }
      } catch (err) {
        if (!ac.signal.aborted && onError) {
          onError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    })();

    return () => ac.abort();
  }
}
