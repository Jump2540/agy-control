export interface LsConnectionInfo {
  address: string | null;
  csrfToken: string | null;
  addressConfigured: boolean;
  csrfConfigured: boolean;
}

export interface RawConversation {
  id: string;
  metadata?: {
    createTime?: string;
    projectId?: string;
    environmentId?: string;
    parentConversationId?: string;
    rootConversationId?: string;
    tags?: string[];
  };
  annotations?: {
    title?: string;
    tags?: string[];
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
    conversationGroupId?: string;
  };
  state?: {
    summary?: string;
    runState?: string;
    updateTime?: string;
  };
}

export interface RawPlugin {
  name?: string;
  path?: string;
  disabled?: boolean;
  isGlobal?: boolean;
  hooksJson?: string;
  skills?: Array<{ name?: string; description?: string; path?: string }>;
  agents?: Array<{ agent?: { name?: string }; name?: string }>;
  rules?: Array<{ absolutePath?: string; name?: string }>;
  mcpServers?: Array<{
    name?: string;
    serverName?: string;
    originalServerName?: string;
    command?: string;
    url?: string;
  }>;
}

export class AntigravityApiClient {
  private runtimeAddress: string | null = null;
  private runtimeCsrf: string | null = null;

  setSessionCredentials(address: string, csrfToken: string): void {
    this.runtimeAddress = address.trim() || null;
    this.runtimeCsrf = csrfToken.trim() || null;
  }

  getConnectionInfo(): LsConnectionInfo {
    const address =
      this.runtimeAddress || process.env.ANTIGRAVITY_LS_ADDRESS?.trim() || null;
    const csrfToken =
      this.runtimeCsrf || process.env.ANTIGRAVITY_CSRF_TOKEN?.trim() || null;

    return {
      address,
      csrfToken,
      addressConfigured: Boolean(address),
      csrfConfigured: Boolean(csrfToken),
    };
  }

  /**
   * Normalizes leading `localhost:` to `127.0.0.1:` when dialing HTTP so Windows
   * Node.js/Chromium avoid IPv6 ::1 fallback delays before connecting to local IPv4 LS.
   */
  private resolveDialAddress(rawAddress: string | null): string | null {
    if (!rawAddress) return null;
    return rawAddress.replace(/^localhost(?=[:/]|$)/i, '127.0.0.1');
  }

  isConfigured(): boolean {
    const info = this.getConnectionInfo();
    return info.addressConfigured && info.csrfConfigured;
  }

  async checkHealth(): Promise<{
    ok: boolean;
    status?: string;
    instanceId?: string;
    error?: string;
  }> {
    const { address } = this.getConnectionInfo();
    const dialAddr = this.resolveDialAddress(address);
    if (!dialAddr) {
      return { ok: false, error: 'ANTIGRAVITY_LS_ADDRESS is not available in MCP server env.' };
    }
    try {
      const res = await fetch(`http://${dialAddr}/healthz`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status}` };
      }
      const data = (await res.json()) as { status?: string; instanceId?: string };
      return { ok: true, status: data.status, instanceId: data.instanceId };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async callConversationService<T>(
    method:
      | 'ListConversations'
      | 'GetConversation'
      | 'CreateConversation'
      | 'UpdateConversation'
      | 'DeleteConversation',
    body: Record<string, unknown>,
  ): Promise<T> {
    const { address, csrfToken } = this.getConnectionInfo();
    const dialAddr = this.resolveDialAddress(address);
    if (!dialAddr || !csrfToken) {
      throw new Error(
        'Language Server connection (ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN) is not available in this MCP server process.',
      );
    }

    const res = await fetch(
      `http://${dialAddr}/product.v1.ConversationService/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      },
    );

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new Error(`Invalid JSON from ${method}: ${text.slice(0, 200)}`);
    }

    if (!res.ok) {
      const msg =
        typeof parsed.message === 'string' ? parsed.message : `HTTP ${res.status}`;
      throw new Error(`${method} failed: ${msg}`);
    }

    return parsed as T;
  }

  async callLanguageServerService<T>(
    method:
      | 'GetAllPlugins'
      | 'RefreshMcpServers'
      | 'GetUserStatus'
      | 'GetAuthStatus'
      | 'GetAllCascadeTrajectories',
    body: Record<string, unknown>,
    timeoutMs = 10000,
  ): Promise<T> {
    const { address, csrfToken } = this.getConnectionInfo();
    const dialAddr = this.resolveDialAddress(address);
    if (!dialAddr || !csrfToken) {
      throw new Error(
        'Language Server connection (ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN) is not available in this MCP server process.',
      );
    }

    const res = await fetch(
      `http://${dialAddr}/exa.language_server_pb.LanguageServerService/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrfToken,
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );

    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new Error(`Invalid JSON from ${method}: ${text.slice(0, 200)}`);
    }

    if (!res.ok) {
      const msg =
        typeof parsed.message === 'string' ? parsed.message : `HTTP ${res.status}`;
      throw new Error(`${method} failed: ${msg}`);
    }

    return parsed as T;
  }

  async getUserStatus(timeoutMs = 5000): Promise<LsUserStatusResponse> {
    return this.callLanguageServerService<LsUserStatusResponse>(
      'GetUserStatus',
      {},
      timeoutMs,
    );
  }

  async getAuthStatus(timeoutMs = 5000): Promise<LsAuthStatusResponse> {
    return this.callLanguageServerService<LsAuthStatusResponse>(
      'GetAuthStatus',
      {},
      timeoutMs,
    );
  }

  async getAllCascadeTrajectories(
    timeoutMs = 5000,
  ): Promise<LsTrajectoriesResponse> {
    return this.callLanguageServerService<LsTrajectoriesResponse>(
      'GetAllCascadeTrajectories',
      {},
      timeoutMs,
    );
  }
}

export interface LsAuthStatusResponse {
  authResult?: {
    hasValidAuth?: boolean;
    grantedScopes?: string[];
  };
}

export interface LsModelConfigEntry {
  label?: string;
  modelId?: string;
  modelOrAlias?: {
    model?: string;
  };
  quotaInfo?: {
    remainingFraction?: number;
    resetTime?: string;
  };
}

export interface LsUserStatusResponse {
  userStatus?: {
    name?: string;
    email?: string;
    profilePictureUrl?: string;
    acceptedLatestTermsOfService?: boolean;
    userTier?: {
      id?: string;
      name?: string;
      description?: string;
    };
    planStatus?: {
      planInfo?: {
        teamsTier?: string;
        planName?: string;
      };
      availablePromptCredits?: number;
      availableFlowCredits?: number;
    };
    cascadeModelConfigData?: {
      clientModelConfigs?: LsModelConfigEntry[];
    };
  };
}

export interface LsTrajectoriesResponse {
  trajectorySummaries?: Record<
    string,
    {
      summary?: string;
      stepCount?: number;
      lastModifiedTime?: string;
      status?: string;
    }
  >;
}
