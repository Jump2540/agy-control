import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AntigravityPaths } from '../src/server/paths.js';
import {
  computeEffectiveRemainingPercent,
  DEFAULT_QUOTA_FAILOVER_POLICY,
  evaluateFailoverCandidates,
  isQuotaExhaustionErrorMessage,
  sanitizeQuotaFailoverPolicy,
} from '../src/server/services/quota-failover.js';
import { AgyControlEngine } from '../src/core/engine.js';
import { startGatewayServer } from '../src/gateway/http-server.js';
import { AgyControlClient } from '../src/sdk/client.js';
import { executeCommand } from '../src/integrations/command-router.js';
import type {
  AccountQuotaSummaryItem,
  AccountsSystemSnapshot,
  AllAccountsQuotaSummary,
  AgyEvent,
  ConversationItem,
  RuntimeBrokerSnapshot,
} from '../src/shared/types.js';

interface MockFailoverPeerState {
  osUser: string;
  hostname: string;
  email: string;
  tier: string;
  hasValidAuth: boolean;
  authExpired: boolean;
  models: string[];
  quotaPct: number;
  weeklyPct: number;
  failQuotaOnCreate?: boolean;
  failQuotaOnSend?: boolean;
  conversations: ConversationItem[];
  messagesLog: Array<{ conversationId: string; message: string }>;
  createdPrompts: string[];
}

function startMockPeer(
  token: string,
  state: MockFailoverPeerState,
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'Unauthorized peer' }));
        return;
      }

      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const json = (status: number, data: unknown) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(data));
      };

      if (req.method === 'GET' && p === '/api/v1/runtime/identity') {
        json(200, {
          workerId: `worker-${state.hostname}-${state.osUser}`.toLowerCase(),
          service: 'agy-control-runtime-worker',
          version: '1.6.0',
          osUser: state.osUser,
          hostname: state.hostname,
          platform: 'win32',
          geminiDir: `C:/Users/${state.osUser}/.gemini`,
          appDataDir: `C:/Users/${state.osUser}/.gemini/antigravity`,
          lsConnected: true,
          hasValidAuth: state.hasValidAuth,
          authExpired: state.authExpired,
          verifiedEmail: state.email,
          userTierName: state.tier,
          planName: state.tier,
          authMethod: 'oauth-personal',
          availableModels: state.models,
          runningConversationsCount: 0,
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/overview') {
        json(200, {
          timestamp: new Date().toISOString(),
          environment: {
            lsConnected: true,
            lsAddressConfigured: true,
            lsCsrfConfigured: true,
            lsHealth: { ok: true },
            cliInstalled: true,
            cliPath: 'mock-agy',
          },
          counts: {
            projects: 1,
            workspaces: 1,
            conversationsActive: state.conversations.length,
            conversationsRunning: 0,
            conversationsArchived: 0,
            skills: 0,
            rules: 0,
            plugins: 0,
            pluginsEnabled: 0,
            hooks: 0,
            mcpServers: 0,
            automations: 0,
            automationsEnabled: 0,
            promptTemplates: 0,
            webhooks: 0,
            webhooksEnabled: 0,
          },
          storage: { brainSizeBytes: 0, sidecarDataSizeBytes: 0, scratchSizeBytes: 0 },
          paths: { geminiDir: '', appDataDir: '', workspaceRoots: [] },
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/quota') {
        json(200, {
          available: true,
          source: 'cli',
          cliInstalled: true,
          cliPath: 'mock-agy',
          fetchedAt: new Date().toISOString(),
          planTier: state.tier,
          groups: [
            {
              name: 'Gemini Models',
              description: 'Peer Quota',
              buckets: [
                {
                  id: 'gemini-5h',
                  name: '5h',
                  description: '',
                  window: '5h',
                  remainingFraction: state.quotaPct / 100,
                  remainingPercent: state.quotaPct,
                  resetTime: '2026-12-30T01:00:00Z',
                },
                {
                  id: 'gemini-weekly',
                  name: 'weekly',
                  description: '',
                  window: 'weekly',
                  remainingFraction: state.weeklyPct / 100,
                  remainingPercent: state.weeklyPct,
                  resetTime: '2026-12-31T12:00:00Z',
                },
              ],
            },
          ],
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/models') {
        json(200, { models: state.models });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/conversations') {
        json(200, { lsConnected: true, conversations: state.conversations });
        return;
      }

      if (req.method === 'POST' && p === '/api/v1/conversations') {
        if (state.failQuotaOnCreate) {
          json(429, { error: 'HTTP 429: RESOURCE_EXHAUSTED quota exceeded for account' });
          return;
        }
        const prompt = String(body.prompt ?? '');
        const id = `conv-${state.osUser}-${state.conversations.length + 1}`;
        state.createdPrompts.push(prompt);
        const item: ConversationItem = {
          id,
          title: String(body.title ?? prompt.slice(0, 32)),
          summary: prompt.slice(0, 60),
          runState: 'RUN_STATE_IDLE',
          createTime: new Date().toISOString(),
          updateTime: new Date().toISOString(),
          projectId: '',
          projectName: null,
          environmentId: state.osUser,
          parentConversationId: '',
          rootConversationId: id,
          tags: Array.isArray(body.tags) ? (body.tags as string[]) : [],
          archived: false,
          pinned: false,
          starred: false,
          conversationGroupId: '',
          artifactFiles: [],
        };
        state.conversations.unshift(item);
        json(201, item);
        return;
      }

      const sendMatch = p.match(/^\/api\/v1\/conversations\/([^/]+)\/messages$/);
      if (req.method === 'POST' && sendMatch) {
        if (state.failQuotaOnSend) {
          json(200, {
            ok: false,
            conversationId: decodeURIComponent(sendMatch[1]),
            error: 'RESOURCE_EXHAUSTED: 5-hour quota exceeded (429 Too Many Requests)',
          });
          return;
        }
        const cid = decodeURIComponent(sendMatch[1]);
        state.messagesLog.push({ conversationId: cid, message: String(body.message ?? '') });
        json(200, { ok: true, conversationId: cid, mode: 'agentapi' });
        return;
      }

      const trMatch = p.match(/^\/api\/v1\/conversations\/([^/]+)\/transcript$/);
      if (req.method === 'GET' && trMatch) {
        const cid = decodeURIComponent(trMatch[1]);
        json(200, {
          conversationId: cid,
          title: 'Prior Task Title',
          summary: 'Working on task',
          runState: 'RUN_STATE_IDLE',
          projectId: '',
          projectName: null,
          turns: [
            {
              stepIndex: 0,
              role: 'user',
              timestamp: new Date().toISOString(),
              text: 'Analyze module A first',
            },
            {
              stepIndex: 1,
              role: 'assistant',
              timestamp: new Date().toISOString(),
              text: 'Module A uses token bucket validation.',
            },
          ],
          totalSteps: 2,
          hasTranscriptFile: false,
        });
        return;
      }

      json(404, { error: `Unknown peer endpoint: ${req.method} ${p}` });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind peer server'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res) => {
            server.closeAllConnections?.();
            server.close(() => res());
          }),
      });
    });
  });
}

async function setupIsolatedFailoverEnv(
  t: test.TestContext,
  initialLocalQuotaPct = 8,
): Promise<{
  root: string;
  paths: AntigravityPaths;
  setLocalQuotaPct: (pct: number) => Promise<void>;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-failover-test-'));
  const geminiDir = path.join(root, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const appDataDir = path.join(geminiDir, 'antigravity');
  const pluginDataDir = path.join(appDataDir, 'plugin_data', 'agy-control');
  const wsDir = path.join(root, 'workspace');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.mkdir(pluginDataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });

  const quotaStateFile = path.join(root, 'local-quota.json');
  await fs.writeFile(quotaStateFile, JSON.stringify({ pct: initialLocalQuotaPct }));

  const mockCliJs = path.join(root, 'mock-cli.mjs');
  await fs.writeFile(
    mockCliJs,
    `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.6.0-test'); process.exit(0); }
if (args[0] === 'usage') {
  const st = JSON.parse(fs.readFileSync(${JSON.stringify(quotaStateFile)}, 'utf8'));
  const frac = Math.max(0, Math.min(1, Number(st.pct ?? 50) / 100));
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'Mock local quota',
        groups: [{
          name: 'Gemini Models',
          description: 'Mock Models',
          buckets: [
            { id: 'gemini-5h', name: '5h', window: '5h', remaining_fraction: frac, reset_time: '2026-12-30T01:00:00Z' },
            { id: 'gemini-weekly', name: 'weekly', window: 'weekly', remaining_fraction: Math.min(1, frac + 0.1), reset_time: '2026-12-31T12:00:00Z' },
          ],
        }],
      },
    },
  }));
  process.exit(0);
}
if (args[0] === 'models') {
  console.log('gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)');
  process.exit(0);
}
`,
    'utf8',
  );

  const keys = [
    'ANTIGRAVITY_HOME',
    'ANTIGRAVITY_APP_DATA_DIR',
    'PLUGIN_DATA',
    'HOME',
    'USERPROFILE',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'AGY_CLI_BIN',
    'AGY_ACP_BIN',
    'AGY_DISABLE_RUNTIME_MONITOR',
  ];
  const prev = new Map<string, string | undefined>();
  for (const k of keys) prev.set(k, process.env[k]);

  process.env.ANTIGRAVITY_HOME = root;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.PLUGIN_DATA = pluginDataDir;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.AGY_CLI_BIN = mockCliJs;
  process.env.AGY_ACP_BIN = mockCliJs;
  process.env.AGY_DISABLE_RUNTIME_MONITOR = '1';
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;

  t.after(async () => {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  return {
    root,
    paths: {
      homeDir: root,
      geminiDir,
      configDir,
      appDataDir,
      pluginDataDir,
      pluginsDir: path.join(configDir, 'plugins'),
      mcpConfigPath: path.join(configDir, 'mcp_config.json'),
      hooksPath: path.join(configDir, 'hooks.json'),
      skillsDir: path.join(configDir, 'skills'),
      rulesDir: path.join(configDir, 'rules'),
      agentsDir: path.join(configDir, 'agents'),
      automationsDir: path.join(configDir, 'automations'),
      workspaceRoots: [wsDir],
      sidecarDataDir: path.join(pluginDataDir, 'sidecar_data'),
      brainDir: path.join(appDataDir, 'brain'),
      conversationsDir: path.join(appDataDir, 'conversations'),
    },
    setLocalQuotaPct: async (pct: number) => {
      await fs.writeFile(quotaStateFile, JSON.stringify({ pct }));
    },
  };
}

test('Quota error classifier, policy sanitization, and hysteresis ranking enforce safe candidate selection', () => {
  // 1. Accurate error classification
  assert.equal(isQuotaExhaustionErrorMessage('HTTP 429 RESOURCE_EXHAUSTED'), true);
  assert.equal(isQuotaExhaustionErrorMessage('Rate limit exceeded on Gemini model'), true);
  assert.equal(isQuotaExhaustionErrorMessage('할당량 초과로 요청을 처리할 수 없습니다.'), true);
  assert.equal(isQuotaExhaustionErrorMessage('토큰 부족 상태입니다'), true);
  assert.equal(
    isQuotaExhaustionErrorMessage('does not match target project_id'),
    false,
  );
  assert.equal(isQuotaExhaustionErrorMessage('invalid_grant: token revoked'), false);
  assert.equal(isQuotaExhaustionErrorMessage('ENOENT: file missing'), false);

  // 2. Policy sanitization bounds
  const p = sanitizeQuotaFailoverPolicy({
    thresholdPercent: 99,
    hysteresisMarginPercent: -5,
    cooldownSeconds: 2,
    preferMetric: 'five_hour',
    chromeFallbackMode: 'launch_chrome',
  });
  assert.equal(p.thresholdPercent, 50);
  assert.equal(p.hysteresisMarginPercent, 0);
  assert.equal(p.cooldownSeconds, 10);
  assert.equal(p.preferMetric, 'five_hour');
  assert.equal(p.chromeFallbackMode, 'launch_chrome');

  // 3. Metric calculation
  const sampleItem: Pick<
    AccountQuotaSummaryItem,
    'fiveHourRemainingPercent' | 'weeklyRemainingPercent' | 'modelQuotas'
  > = {
    fiveHourRemainingPercent: 12,
    weeklyRemainingPercent: 75,
    modelQuotas: [],
  };
  assert.equal(computeEffectiveRemainingPercent(sampleItem, 'min_both'), 12);
  assert.equal(computeEffectiveRemainingPercent(sampleItem, 'five_hour'), 12);
  assert.equal(computeEffectiveRemainingPercent(sampleItem, 'weekly'), 75);

  // 4. Hysteresis prevents thrashing to barely higher candidate while picking healthy Worker over Chrome
  const nowIso = new Date().toISOString();
  const baseAccount = {
    authMethod: 'oauth-personal' as const,
    displayName: null,
    avatarUrl: null,
    planName: null,
    teamsTier: null,
    userTierId: null,
    userTierName: 'Pro',
    grantedScopes: [],
    availablePromptCredits: null,
    availableFlowCredits: null,
    independenceLevel: 'storage-only-shared-auth' as const,
    requiresReauthOnSwitch: false,
    isolatedPaths: null,
    envVarRef: null,
    gcpProject: null,
    gcpLocation: null,
    authStatus: 'active_verified' as const,
    availableModels: [],
    lastLoginAt: null,
    lastUsedAt: null,
    lastVerifiedAt: nowIso,
    lastAuthSuccessAt: nowIso,
    preferredSwitchMode: 'browser-semi-auto' as const,
    linkedBrowserProfileId: null,
    linkedWorkerId: null,
    browserSessionState: 'ready' as const,
    quotaSnapshot: null,
    modelQuotas: [],
    usageHistory: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const accountsSnap: AccountsSystemSnapshot = {
    activeAccountId: 'acc-alice',
    accounts: [
      { ...baseAccount, id: 'acc-alice', alias: 'Alice', email: 'alice@test.com' },
      { ...baseAccount, id: 'acc-near', alias: 'NearCap', email: 'near@test.com' },
      { ...baseAccount, id: 'acc-bob', alias: 'Bob', email: 'bob@test.com' },
      { ...baseAccount, id: 'acc-chrome', alias: 'ChromeDave', email: 'dave@test.com' },
    ],
    activeSession: {
      lsConnected: true,
      hasValidAuth: true,
      expiredDetected: false,
      email: 'alice@test.com',
      displayName: 'Alice',
      userTierName: 'Pro',
      planName: 'Pro',
      grantedScopes: [],
      availableModels: [],
      modelQuotas: [],
      availablePromptCredits: null,
      availableFlowCredits: null,
      checkedAt: nowIso,
    },
    capabilities: {
      acpSupported: true,
      acpBinaryPath: 'agy',
      agyVersion: '1.6.0',
      supportedAuthMethods: ['oauth-personal'],
      logoutSupported: true,
      supportsIsolatedEnvVars: true,
      note: 'mock',
    },
    browserProfiles: [],
    installedBrowsers: [],
    oauthCapabilities: null,
    fsm: {} as AccountsSystemSnapshot['fsm'],
    switchHistory: [],
  };

  const makeRt = (id: string, email: string, supportsAutoSwitch: boolean) => ({
    runtimeId: id,
    accountId: id,
    alias: email,
    driver: (id === 'local-primary' ? 'local-host-oauth' : 'vm-peer-worker') as
      | 'local-host-oauth'
      | 'vm-peer-worker',
    authCategory: 'google-oauth' as const,
    authMethod: 'oauth-personal' as const,
    status: 'online' as const,
    supportsAutoSwitch,
    autoSwitchReason: 'ok',
    independenceLevel: 'isolated-runtime-profile' as const,
    isPrimaryLocal: id === 'local-primary',
    isActive: id === 'local-primary',
    osUser: id,
    hostname: 'host',
    platform: 'win32',
    workerId: id,
    peerUrl: null,
    tokenPreview: null,
    envVarRef: null,
    adcCredentialsPath: null,
    gcpProject: null,
    gcpLocation: null,
    geminiDir: '',
    appDataDir: '',
    verifiedEmail: email,
    expectedEmail: email,
    userTierName: 'Pro',
    planName: 'Pro',
    hasValidAuth: true,
    authExpired: false,
    lsConnected: true,
    acpConnected: true,
    availableModels: [],
    quotaSnapshot: null,
    runningConversationsCount: 0,
    activeConversationsCount: 0,
    pid: null,
    restartCount: 0,
    autoRestartEnabled: false,
    lastHeartbeatAt: nowIso,
    lastVerifiedAt: nowIso,
    errorMessage: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const runtimesSnap: RuntimeBrokerSnapshot = {
    activeRuntimeId: 'local-primary',
    activeAccountId: 'acc-alice',
    runtimes: [
      makeRt('local-primary', 'alice@test.com', true),
      makeRt('rt-near', 'near@test.com', true),
      makeRt('rt-bob', 'bob@test.com', true),
    ],
    conversationBindings: {},
    lastSwitch: null,
    audit: {} as RuntimeBrokerSnapshot['audit'],
  };

  const makeItem = (
    email: string,
    pct: number,
    runtimeId: string | null,
    isActive = false,
  ): AccountQuotaSummaryItem => ({
    key: `email:${email}`,
    accountId: `acc-${email}`,
    runtimeId,
    browserProfileId: runtimeId ? null : 'bp-dave',
    alias: email,
    email,
    planTier: 'Pro',
    sourceKind: isActive ? 'active-local' : runtimeId ? 'isolated-runtime' : 'browser-profile',
    isActive,
    isLiveQueryable: Boolean(runtimeId),
    supportsAutoSwitch: Boolean(runtimeId),
    freshness: 'live',
    fetchedAt: nowIso,
    fiveHourRemainingPercent: pct,
    fiveHourResetTime: '2026-12-30T01:00:00Z',
    fiveHourResetElapsed: false,
    weeklyRemainingPercent: pct,
    weeklyResetTime: '2026-12-31T12:00:00Z',
    weeklyResetElapsed: false,
    availablePromptCredits: null,
    availableFlowCredits: null,
    buckets: [],
    modelQuotas: [],
    availableModels: [],
    error: null,
  });

  const allQuota: AllAccountsQuotaSummary = {
    generatedAt: nowIso,
    totalAccounts: 4,
    liveAccountsCount: 4,
    fetchedAccountsCount: 4,
    bestAccountKey: 'email:dave@test.com',
    soonestResetAccountKey: 'email:alice@test.com',
    soonestResetTime: '2026-12-30T01:00:00Z',
    accounts: [
      makeItem('alice@test.com', 12, 'local-primary', true),
      makeItem('near@test.com', 18, 'rt-near', false),
      makeItem('bob@test.com', 76, 'rt-bob', false),
      makeItem('dave@test.com', 95, null, false),
    ],
  };

  const plan = evaluateFailoverCandidates({
    allQuota,
    accountsSnap,
    runtimesSnap,
    policy: { ...DEFAULT_QUOTA_FAILOVER_POLICY, thresholdPercent: 15, hysteresisMarginPercent: 10 },
    trigger: 'threshold_low',
  });

  assert.equal(plan.isBelowThreshold, true);
  // Hysteresis requires 12 + 10 = 22%, so NearCap (18%) is filtered out;
  // Bob (76%, runtime_auto) beats Dave (95%, chrome_handoff) for zero-click auto target!
  assert.equal(plan.autoCandidates.length, 1);
  assert.equal(plan.autoCandidates[0]?.email, 'bob@test.com');
  assert.equal(plan.recommendedTarget?.email, 'bob@test.com');
  assert.equal(plan.chromeCandidates[0]?.email, 'dave@test.com');
});

test('Proactive threshold sweep, API 429 reactive failover + continuation retry, cooldown, and Chrome fallback E2E', async (t) => {
  const env = await setupIsolatedFailoverEnv(t, 8);

  const bobState: MockFailoverPeerState = {
    osUser: 'worker-bob',
    hostname: 'vm-bob',
    email: 'bob@example.com',
    tier: 'Google AI Pro',
    hasValidAuth: true,
    authExpired: false,
    models: ['gemini-4-hydrogen-high'],
    quotaPct: 86,
    weeklyPct: 90,
    failQuotaOnCreate: false,
    failQuotaOnSend: false,
    conversations: [],
    messagesLog: [],
    createdPrompts: [],
  };
  const carolState: MockFailoverPeerState = {
    osUser: 'worker-carol',
    hostname: 'vm-carol',
    email: 'carol@example.com',
    tier: 'Google AI Ultra',
    hasValidAuth: true,
    authExpired: false,
    models: ['gemini-4-hydrogen-high'],
    quotaPct: 79,
    weeklyPct: 85,
    failQuotaOnCreate: false,
    failQuotaOnSend: false,
    conversations: [],
    messagesLog: [],
    createdPrompts: [],
  };

  const bobPeer = await startMockPeer('tok-bob', bobState);
  const carolPeer = await startMockPeer('tok-carol', carolState);
  t.after(async () => {
    await Promise.all([bobPeer.close(), carolPeer.close()]);
  });

  const engine = new AgyControlEngine({ disableGatewayProxy: true });
  const events: AgyEvent[] = [];
  engine.onEvent((ev) => events.push(ev));

  const gw = await startGatewayServer({ engine, host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await gw.close();
  });

  const sdk = new AgyControlClient({ baseUrl: gw.baseUrl, token: gw.token });

  const rtBob = await sdk.registerRuntime({
    alias: 'Bob Worker',
    driver: 'vm-peer-worker',
    expectedEmail: 'bob@example.com',
    peerUrl: bobPeer.url,
    peerToken: 'tok-bob',
  });
  const rtCarol = await sdk.registerRuntime({
    alias: 'Carol Worker',
    driver: 'vm-peer-worker',
    expectedEmail: 'carol@example.com',
    peerUrl: carolPeer.url,
    peerToken: 'tok-carol',
  });
  await sdk.probeRuntime(rtBob.runtimeId);
  await sdk.probeRuntime(rtCarol.runtimeId);

  // 1. Inspect initial snapshot via SDK, MCP, and CLI command
  const initialSnap = await sdk.updateQuotaFailoverPolicy({
    enabled: true,
    thresholdPercent: 15,
    hysteresisMarginPercent: 10,
    cooldownSeconds: 60,
    switchOnQuotaError: true,
    retryFailedMessageAfterSwitch: true,
  });
  assert.equal(initialSnap.isBelowThreshold, true);
  assert.equal(initialSnap.activeRemainingPercent, 8);
  assert.equal(initialSnap.eligibleAutoTargetsCount, 2);
  assert.equal(initialSnap.recommendedTarget?.runtimeId, rtBob.runtimeId);

  const cmdBefore = await executeCommand(engine, 'failover');
  assert.equal(cmdBefore.ok, true);
  assert.equal(cmdBefore.command, 'failover');

  // 2. Host monitor sweep detects 8% <= 15% and automatically fails over to highest-quota Bob (86%)
  await engine.reconcileHostSessionAndNetwork();

  const afterAuto = await sdk.getQuotaFailoverSnapshot({ evaluate: false });
  assert.equal(afterAuto.activeRuntimeId, rtBob.runtimeId, 'Must automatically switch to Bob');
  assert.equal(afterAuto.activeEmail, 'bob@example.com');
  assert.equal(afterAuto.history[0]?.outcome, 'switched');
  assert.equal(afterAuto.history[0]?.toEmail, 'bob@example.com');
  assert.ok(afterAuto.cooldownRemainingSec > 0, 'Cooldown must now be active');
  assert.ok(
    events.some(
      (e) =>
        e.type === 'account.quota_failover' &&
        e.payload?.outcome === 'switched' &&
        e.payload?.toEmail === 'bob@example.com',
    ),
  );

  // Verify only the active isolated runtime is marked isActive (no dual active local + worker bug)
  const allQuotaAfterAuto = await sdk.getAllAccountsQuota({ refresh: false });
  const activeQuotaItems = allQuotaAfterAuto.accounts.filter((a) => a.isActive);
  assert.equal(activeQuotaItems.length, 1, 'Exactly one account should be marked active after failover');
  assert.equal(activeQuotaItems[0]?.email, 'bob@example.com');
  const postSwitchFailoverSnap = await sdk.getQuotaFailoverSnapshot({ evaluate: true });
  assert.equal(
    postSwitchFailoverSnap.statusNote.includes('미등록'),
    false,
    `Expected spare backup note instead of unregistered note: ${postSwitchFailoverSnap.statusNote}`,
  );
  assert.equal(postSwitchFailoverSnap.statusNote.includes('예비 계정'), true);

  // 3. Cooldown prevents redundant rapid proactive switch even if local drops or sweep re-runs
  const skipRes = await sdk.executeQuotaFailover({
    trigger: 'threshold_low',
    force: false,
  });
  assert.equal(skipRes.switched, false);

  // 4. Create a conversation on Bob first so it is affinity-bound to Bob
  const bobConv = await engine.createConversation({
    title: 'Initial Bob Conv',
    prompt: 'Hello Bob',
  });
  assert.ok(bobConv.id.startsWith('conv-worker-bob-'));

  // 5. Simulate hard 429 RESOURCE_EXHAUSTED on Bob during BOTH createConversation and sendConversationMessage
  bobState.failQuotaOnCreate = true;
  bobState.failQuotaOnSend = true;
  // Wait out cooldown = 15s? No — update cooldown to 10s? Even faster: bypass cooldown by passing back-dated timestamp or update cooldownSeconds not needed since elapsed test: let's lower cooldownSeconds isn't < 10s, so update store lastSwitchAt cleanly to 30s ago!
  const foFile = path.join(env.paths.pluginDataDir, 'accounts', 'quota-failover.json');
  const rawFo = JSON.parse(await fs.readFile(foFile, 'utf8')) as {
    lastSwitchAt?: string;
  };
  rawFo.lastSwitchAt = new Date(Date.now() - 30_000).toISOString();
  await fs.writeFile(foFile, JSON.stringify(rawFo, null, 2));

  // Send message to Bob's bound conversation -> hits RESOURCE_EXHAUSTED -> automatically switches to Carol -> continues conversation on Carol!
  const continuedRes = await engine.sendConversationMessage({
    conversationId: bobConv.id,
    message: 'Continue implementing feature Y',
  });
  assert.equal(continuedRes.ok, true);
  assert.equal(continuedRes.mode, 'continued_conversation');
  assert.equal(continuedRes.failoverSwitchedTo, 'carol@example.com');
  assert.ok(continuedRes.newConversationId?.startsWith('conv-worker-carol-'));
  assert.equal(
    carolState.createdPrompts.some((p) => p.includes('Continue implementing feature Y')),
    true,
    'Retry continuation prompt must reach Carol with context',
  );

  // Also test MCP tools on active Gateway
  const mcpTransport = new StreamableHTTPClientTransport(new URL(`${gw.baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${gw.token}` } },
  });
  const mcpClient = new Client({ name: 'failover-mcp-test', version: '1.0.0' }, { capabilities: {} });
  await mcpClient.connect(mcpTransport);
  t.after(async () => {
    await mcpClient.close();
  });

  const mcpSnap = await mcpClient.callTool({
    name: 'app_get_quota_failover',
    arguments: { refresh: false },
  });
  const snapData = mcpSnap.structuredContent as { activeRuntimeId?: string } | undefined;
  assert.equal(snapData?.activeRuntimeId, rtCarol.runtimeId);

  const boot = await sdk.getOverview();
  assert.equal(boot.environment.lsConnected, true);
});

test('Chrome-only profile setup emits deduplicated failover recommendation and respects policy disable/enable', async (t) => {
  const env = await setupIsolatedFailoverEnv(t, 9);

  // Register a Chrome-linked OAuth account with high cached quota (92%), no isolated peer worker
  const engine = new AgyControlEngine({ disableGatewayProxy: true });
  const events: AgyEvent[] = [];
  engine.onEvent((ev) => events.push(ev));

  const gw = await startGatewayServer({ engine, host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await gw.close();
  });
  const sdk = new AgyControlClient({ baseUrl: gw.baseUrl, token: gw.token });

  const dave = await sdk.addAccountProfile({
    alias: 'Dave Chrome',
    authMethod: 'oauth-personal',
    expectedEmail: 'dave@chrome.example.com',
    preferredSwitchMode: 'browser-semi-auto',
  });

  // Populate Dave's cached quota snapshot at 92% cleanly via registry
  const regPath = path.join(env.paths.pluginDataDir, 'accounts', 'accounts-registry.json');
  const regRaw = JSON.parse(await fs.readFile(regPath, 'utf8')) as {
    activeAccountId: string | null;
    accounts: Array<Record<string, unknown>>;
  };
  regRaw.accounts = regRaw.accounts.map((a) =>
    a.id === dave.id
      ? {
          ...a,
          quotaSnapshot: {
            available: true,
            source: 'cache',
            cliInstalled: true,
            cliPath: null,
            fetchedAt: new Date().toISOString(),
            planTier: 'Google AI Pro',
            description: null,
            groups: [
              {
                name: 'Gemini',
                description: 'Chrome',
                buckets: [
                  {
                    id: 'gemini-5h',
                    name: '5h',
                    window: '5h',
                    remainingFraction: 0.92,
                    remainingPercent: 92,
                    resetTime: '2026-12-30T01:00:00Z',
                  },
                ],
              },
            ],
          },
        }
      : a,
  );
  await fs.writeFile(regPath, JSON.stringify(regRaw, null, 2));

  // Trigger sweep -> emits deduplicated recommendation for Dave Chrome without crashing Chrome UI
  await engine.reconcileHostSessionAndNetwork();
  const snap1 = await sdk.getQuotaFailoverSnapshot({ evaluate: true });
  assert.equal(snap1.isBelowThreshold, true);
  assert.equal(snap1.eligibleAutoTargetsCount, 0);
  assert.equal(snap1.chromeCandidatesCount, 1);
  assert.equal(snap1.recommendedTarget?.email, 'dave@chrome.example.com');
  assert.equal(snap1.recommendedTarget?.switchMechanism, 'chrome_handoff');
  assert.equal(snap1.history[0]?.outcome, 'recommended');

  // Re-running execute within cooldown deduplicates notification cleanly
  const dedup = await sdk.executeQuotaFailover({ trigger: 'threshold_low', force: false });
  assert.equal(dedup.actionTaken, 'skipped');
  assert.equal(
    events.filter((e) => e.type === 'account.quota_failover').length,
    1,
    'Duplicate Chrome failover notification must be suppressed inside cooldown window',
  );

  // Toggling enabled=false pauses automatic failover recommendations
  const offSnap = await sdk.updateQuotaFailoverPolicy({ enabled: false });
  assert.equal(offSnap.policy.enabled, false);
  const disabledExec = await sdk.executeQuotaFailover({
    trigger: 'threshold_low',
    force: false,
  });
  assert.equal(disabledExec.actionTaken, 'skipped');
  assert.equal(disabledExec.ok, false);
});

