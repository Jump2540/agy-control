import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AntigravityApiClient } from '../src/server/antigravity-api.js';
import type { AntigravityPaths } from '../src/server/paths.js';
import { resolvePaths } from '../src/server/paths.js';
import { resolveAgyCliBinary } from '../src/server/services/quota.js';
import { AgyControlEngine } from '../src/core/engine.js';
import { startGatewayServer } from '../src/gateway/http-server.js';
import { AgyControlClient } from '../src/sdk/client.js';
import { executeCommand } from '../src/integrations/command-router.js';
import type { AgyEvent, ConversationItem } from '../src/shared/types.js';

interface MockPeerState {
  osUser: string;
  hostname: string;
  email: string | null;
  tier: string;
  hasValidAuth: boolean;
  authExpired: boolean;
  models: string[];
  quotaPct: number;
  conversations: ConversationItem[];
  messagesLog: Array<{ conversationId: string; message: string }>;
  createdCount: number;
  offline: boolean;
}

function startPeerWorkerServer(token: string, state: MockPeerState): Promise<{
  url: string;
  server: http.Server;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      if (state.offline) {
        req.socket.destroy();
        return;
      }

      const auth = req.headers.authorization;
      if (auth !== `Bearer ${token}`) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Unauthorized peer request' }));
        return;
      }

      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
      const p = urlObj.pathname;

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

      const json = (status: number, payload: unknown) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'GET' && p === '/api/v1/runtime/identity') {
        json(200, {
          workerId: `worker-${state.hostname}-${state.osUser}`.toLowerCase(),
          service: 'agy-control-runtime-worker',
          version: '1.1.0',
          osUser: state.osUser,
          hostname: state.hostname,
          platform: 'linux',
          geminiDir: `/home/${state.osUser}/.gemini`,
          appDataDir: `/home/${state.osUser}/.gemini/antigravity`,
          lsConnected: true,
          hasValidAuth: state.hasValidAuth,
          authExpired: state.authExpired,
          verifiedEmail: state.email,
          userTierName: state.tier,
          planName: state.tier,
          authMethod: 'oauth-personal',
          availableModels: state.models,
          runningConversationsCount: state.conversations.filter(
            (c) => c.runState === 'RUN_STATE_RUNNING',
          ).length,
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
            lsHealth: { ok: true, status: 200 },
            platform: 'linux',
            nodeVersion: process.version,
            geminiDir: `/home/${state.osUser}/.gemini`,
            configDir: `/home/${state.osUser}/.gemini/config`,
            appDataDir: `/home/${state.osUser}/.gemini/antigravity`,
          },
          counts: {
            conversationsActive: state.conversations.length,
            conversationsRunning: state.conversations.filter(
              (c) => c.runState === 'RUN_STATE_RUNNING',
            ).length,
            conversationsArchived: 0,
            projects: 1,
            skills: 2,
            rules: 1,
            plugins: 1,
            pluginsEnabled: 1,
            hooks: 0,
            mcpServers: 1,
            automations: 0,
            automationsEnabled: 0,
            customAgents: 0,
            templates: 0,
          },
          storage: {
            brainSizeBytes: 1024,
            sidecarDataSizeBytes: 0,
            scratchSizeBytes: 0,
            brainConversationsCount: state.conversations.length,
          },
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/quota') {
        json(200, {
          available: state.hasValidAuth,
          source: 'cli-json',
          cliInstalled: true,
          cliPath: '/usr/bin/agy',
          fetchedAt: new Date().toISOString(),
          planTier: state.tier,
          groups: [
            {
              name: 'Gemini Models',
              description: `${state.email} Quota`,
              buckets: [
                {
                  id: '5h',
                  name: '5h',
                  window: '5h',
                  description: '5h Quota',
                  remainingFraction: state.quotaPct / 100,
                  remainingPercent: state.quotaPct,
                  resetTime: '2026-12-31T00:00:00Z',
                },
              ],
            },
          ],
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/usage') {
        json(200, {
          generatedAt: new Date().toISOString(),
          range: 'all',
          sessionsScanned: state.conversations.length,
          turnsScanned: state.messagesLog.length,
          totals: {
            turns: state.messagesLog.length,
            promptTokens: state.messagesLog.length * 100,
            completionTokens: state.messagesLog.length * 50,
            cachedTokens: 0,
            totalTokens: state.messagesLog.length * 150,
            cacheHitRatio: 0,
            toolCalls: 0,
            sessionsWithUsage: state.conversations.length,
          },
          byModel: [],
          byTool: [],
          dailySeries: [],
          topConversations: [],
          storage: {
            brainSizeBytes: 1024,
            brainConversationsCount: state.conversations.length,
            sidecarDataSizeBytes: 0,
            scratchSizeBytes: 0,
            totalAntigravityBytes: 1024,
          },
          system: {
            hostTotalBytes: 16e9,
            hostFreeBytes: 8e9,
            hostUsedPercent: 50,
            processRssBytes: 64e6,
            processHeapUsedBytes: 32e6,
            loadAvg: [0.1, 0.1, 0.1],
            uptimeSeconds: 1000,
            cpuCount: 8,
            platform: 'linux',
          },
          quota: {
            available: state.hasValidAuth,
            source: 'cli-json',
            cliInstalled: true,
            cliPath: '/usr/bin/agy',
            fetchedAt: new Date().toISOString(),
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: '5h',
                    name: '5h',
                    window: '5h',
                    remainingFraction: state.quotaPct / 100,
                    remainingPercent: state.quotaPct,
                    resetTime: '2026-12-31T00:00:00Z',
                  },
                ],
              },
            ],
          },
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/models') {
        json(200, { models: state.models });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/conversations') {
        json(200, {
          lsConnected: true,
          conversations: state.conversations,
        });
        return;
      }

      if (req.method === 'POST' && p === '/api/v1/conversations') {
        state.createdCount += 1;
        const id = `conv-${state.osUser}-${state.createdCount}`;
        const item: ConversationItem = {
          id,
          title: String(body.title ?? `Task ${state.createdCount}`),
          summary: String(body.prompt ?? ''),
          runState: 'RUN_STATE_RUNNING',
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

      const convMsgMatch = p.match(/^\/api\/v1\/conversations\/([^/]+)\/messages$/);
      if (req.method === 'POST' && convMsgMatch) {
        const cid = decodeURIComponent(convMsgMatch[1]);
        const msg = String(body.message ?? '');
        state.messagesLog.push({ conversationId: cid, message: msg });
        json(200, {
          ok: true,
          conversationId: cid,
          mode: 'agentapi',
        });
        return;
      }

      const convTranscriptMatch = p.match(/^\/api\/v1\/conversations\/([^/]+)\/transcript$/);
      if (req.method === 'GET' && convTranscriptMatch) {
        const cid = decodeURIComponent(convTranscriptMatch[1]);
        json(200, {
          conversationId: cid,
          lsConnected: true,
          source: 'brain',
          turns: [],
          totalTurns: 0,
        });
        return;
      }

      json(404, { error: `Unknown peer endpoint ${req.method} ${p}` });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind peer server'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        server,
        close: () =>
          new Promise<void>((res) => {
            server.closeAllConnections?.();
            server.close(() => res());
          }),
      });
    });
  });
}

async function createIsolatedCoordinatorEnv(): Promise<{
  root: string;
  paths: AntigravityPaths;
  acpScriptPath: string;
  cliScriptPath: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-runtimes-e2e-'));
  const geminiDir = path.join(root, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const appDataDir = path.join(geminiDir, 'antigravity');
  const pluginDataDir = path.join(appDataDir, 'plugin_data', 'agy-control');
  const wsDir = path.join(root, 'workspace');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.mkdir(pluginDataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });

  // Mock agy CLI supporting --version, models, and isolated ACP server
  const acpJs = path.join(root, 'mock-acp-worker.mjs');
  await fs.writeFile(
    acpJs,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.5.25-rt-test'); process.exit(0); }
if (args[0] === 'models') {
  console.log('gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)');
  process.exit(0);
}
if (args[0] === 'acp') {
  const gIdx = args.indexOf('--gemini-dir');
  const aIdx = args.indexOf('--app-data-dir');
  if (gIdx !== -1 && aIdx !== -1 && args[gIdx + 1] && args[aIdx + 1]) {
    fs.mkdirSync(args[gIdx + 1] + '/' + args[aIdx + 1] + '/conversations', { recursive: true });
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('close', () => process.exit(0));
  rl.on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    let req;
    try { req = JSON.parse(t); } catch { return; }
    const reply = (r) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: r }) + '\\n');
    const fail = (c, m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: c, message: m } }) + '\\n');
    if (req.method === 'initialize') {
      reply({
        protocolVersion: 1,
        agentInfo: { name: 'Mock ACP Worker', version: '1.5.25' },
        agentCapabilities: { auth: { logout: {} } },
        authMethods: [
          { id: 'gemini-api-key', name: 'Gemini API Key', description: 'API key env' },
          { id: 'oauth-personal', name: 'Google OAuth', description: 'OAuth' },
        ],
      });
    } else if (req.method === 'authenticate') {
      if (req.params?.methodId === 'gemini-api-key' && !process.env.AGY_RT_TEST_KEY) {
        fail(-32001, 'Missing AGY_RT_TEST_KEY');
        return;
      }
      reply({});
    } else if (req.method === 'session/new') {
      reply({
        sessionId: 'iso-sess-' + process.pid,
        models: { availableModels: [{ modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }] },
        _meta: { antigravity: { tier: { id: 'api-key', name: 'API Key Tier' } } },
      });
    } else if (req.method === 'session/prompt') {
      reply({ stopReason: 'end_turn', outputText: 'ok from isolated pid ' + process.pid });
    } else {
      reply({});
    }
  });
}
`,
    'utf8',
  );

  const cliScriptPath = path.join(
    root,
    process.platform === 'win32' ? 'mock-agy.cmd' : 'mock-agy.sh',
  );
  if (process.platform === 'win32') {
    await fs.writeFile(
      cliScriptPath,
      `@echo off\r\n"${process.execPath}" "${acpJs}" %*\r\n`,
      'utf8',
    );
  } else {
    await fs.writeFile(
      cliScriptPath,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${acpJs}" "$@"\n`,
      { mode: 0o755 },
    );
  }

  return {
    root,
    acpScriptPath: acpJs,
    cliScriptPath,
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
  };
}

function bindIsolatedTestEnv(
  t: test.TestContext,
  env: { root: string; paths: AntigravityPaths; acpScriptPath: string; cliScriptPath: string },
  extraEnv: Record<string, string> = {},
) {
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
    ...Object.keys(extraEnv),
  ];
  const prev = new Map<string, string | undefined>();
  for (const k of keys) {
    prev.set(k, process.env[k]);
  }

  process.env.ANTIGRAVITY_HOME = env.root;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.paths.appDataDir;
  process.env.PLUGIN_DATA = env.paths.pluginDataDir;
  process.env.HOME = env.root;
  process.env.USERPROFILE = env.root;
  process.env.AGY_CLI_BIN = env.acpScriptPath;
  process.env.AGY_ACP_BIN = env.acpScriptPath;
  process.env.AGY_DISABLE_RUNTIME_MONITOR = '1';
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  for (const [k, v] of Object.entries(extraEnv)) {
    process.env[k] = v;
  }

  t.after(async () => {
    for (const [k, val] of prev.entries()) {
      if (val === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = val;
      }
    }
    await fs.rm(env.root, { recursive: true, force: true }).catch(() => undefined);
  });
}

test('Runtime Broker detects shared OS keyring collision and blocks unverified OAuth auto-switch', async (t) => {
  const env = await createIsolatedCoordinatorEnv();
  bindIsolatedTestEnv(t, env);

  // Peer reporting the EXACT SAME osUser@hostname as this machine
  const collisionPeer = await startPeerWorkerServer('coll-tok', {
    osUser: os.userInfo().username,
    hostname: os.hostname(),
    email: 'same-user@example.com',
    tier: 'Google AI Pro',
    hasValidAuth: true,
    authExpired: false,
    models: ['gemini-4-hydrogen-high'],
    quotaPct: 75,
    conversations: [],
    messagesLog: [],
    createdCount: 0,
    offline: false,
  });

  const engine = new AgyControlEngine({
    api: new AntigravityApiClient(),
    disableGatewayProxy: true,
  });
  const gw = await startGatewayServer({ engine, host: '127.0.0.1', port: 0 });
  const sdk = new AgyControlClient({ baseUrl: gw.baseUrl, token: gw.token });

  t.after(async () => {
    await gw.close();
    await collisionPeer.close();
  });

  const registered = await sdk.registerRuntime({
    alias: 'Collision Same-User Peer',
    driver: 'os-user-worker',
    peerUrl: collisionPeer.url,
    peerToken: 'coll-tok',
  });

  assert.equal(registered.supportsAutoSwitch, false);
  assert.match(registered.autoSwitchReason, /공유 키링 감지/);

  const snap = await sdk.getRuntimesSnapshot(false);
  assert.equal(snap.audit.supportsInProcessMultiOAuth, false);
  assert.equal(snap.audit.supportsStandaloneHeadlessLsOAuth, false);
  const local = snap.runtimes.find((r) => r.isPrimaryLocal);
  assert.equal(local?.supportsAutoSwitch, false);

  // Attempting automatic switch into a colliding shared-keyring OAuth peer must fail honestly
  const report = await sdk.switchActiveRuntime(registered.runtimeId);
  assert.equal(report.ok, false);
  assert.equal(report.errorCode, 'AUTO_SWITCH_NOT_SUPPORTED');
});

test('Multi-Worker Zero-Interaction Auto-Switch (A -> B -> A), Affinity Preservation & Full Gateway/MCP/SDK/SSE E2E', async (t) => {
  const env = await createIsolatedCoordinatorEnv();
  bindIsolatedTestEnv(t, env);

  const stateA: MockPeerState = {
    osUser: 'agy-worker-a',
    hostname: 'wsl-ubuntu-24',
    email: 'account-a@example.com',
    tier: 'Google AI Pro',
    hasValidAuth: true,
    authExpired: false,
    models: ['gemini-4-hydrogen-high', 'claude-sonnet-4'],
    quotaPct: 88,
    conversations: [],
    messagesLog: [],
    createdCount: 0,
    offline: false,
  };
  const stateB: MockPeerState = {
    osUser: 'agy-worker-b',
    hostname: 'vm-debian-12',
    email: 'account-b@example.com',
    tier: 'Google AI Ultra',
    hasValidAuth: true,
    authExpired: false,
    models: ['gemini-4-ultra-preview', 'gemini-4-hydrogen-high'],
    quotaPct: 99,
    conversations: [],
    messagesLog: [],
    createdCount: 0,
    offline: false,
  };

  const peerA = await startPeerWorkerServer('tok-a', stateA);
  const peerB = await startPeerWorkerServer('tok-b', stateB);

  const engine = new AgyControlEngine({
    api: new AntigravityApiClient(),
    disableGatewayProxy: true,
  });
  const gw = await startGatewayServer({ engine, host: '127.0.0.1', port: 0 });
  const sdk = new AgyControlClient({ baseUrl: gw.baseUrl, token: gw.token });

  const events: AgyEvent[] = [];
  const stopSse = sdk.subscribeEvents((ev) => events.push(ev));

  t.after(async () => {
    stopSse();
    await gw.close();
    await Promise.all([peerA.close(), peerB.close()]);
  });

  // Register Peer A and Peer B
  const rtA = await sdk.registerRuntime({
    alias: 'Pro 계정 A (WSL2)',
    driver: 'vm-peer-worker',
    peerUrl: peerA.url,
    peerToken: 'tok-a',
  });
  const rtB = await sdk.registerRuntime({
    alias: 'Ultra 계정 B (VM)',
    driver: 'vm-peer-worker',
    peerUrl: peerB.url,
    peerToken: 'tok-b',
  });

  assert.equal(rtA.supportsAutoSwitch, true, rtA.autoSwitchReason);
  assert.equal(rtA.verifiedEmail, 'account-a@example.com');
  assert.equal(rtB.supportsAutoSwitch, true, rtB.autoSwitchReason);
  assert.equal(rtB.verifiedEmail, 'account-b@example.com');
  // Token never leaked unmasked
  assert.ok(!rtA.tokenPreview?.includes('tok-a'));

  // 12-Step Zero-Interaction Switch -> A
  const swA = await sdk.switchActiveRuntime(rtA.runtimeId);
  assert.equal(swA.ok, true);
  assert.equal(swA.steps.length, 12);
  assert.equal(swA.targetEmail, 'account-a@example.com');

  const qA = await sdk.getAccountQuota(false);
  assert.equal(qA.groups[0]?.buckets[0]?.remainingPercent, 88);
  const mA = await sdk.listModels();
  assert.ok(mA.models.includes('claude-sonnet-4'));

  // Start running conversation on A
  const convA = await sdk.createConversation({
    title: 'Long task on A',
    prompt: 'Analyze repo on A',
  });
  assert.equal(convA.runtimeId, rtA.runtimeId);
  assert.equal(stateA.conversations.length, 1);

  // Instant Zero-Interaction Switch A -> B
  const swB = await sdk.switchActiveRuntime(rtB.runtimeId);
  assert.equal(swB.ok, true);
  assert.equal(swB.previousRuntimeId, rtA.runtimeId);
  assert.equal(swB.targetRuntimeId, rtB.runtimeId);
  assert.equal(swB.targetEmail, 'account-b@example.com');
  assert.equal(swB.preservedRunningConversations, 1);

  // Active routing now hits B (quota 99%, ultra model, new conversation lands on B)
  const qB = await sdk.getAccountQuota(false);
  assert.equal(qB.groups[0]?.buckets[0]?.remainingPercent, 99);
  const mB = await sdk.listModels();
  assert.ok(mB.models.includes('gemini-4-ultra-preview'));

  const convB = await sdk.createConversation({
    title: 'New task on B',
    prompt: 'Run Ultra task on B',
  });
  assert.equal(convB.runtimeId, rtB.runtimeId);
  assert.equal(stateB.conversations.length, 1);

  // CRITICAL: Existing conversation convA MUST still route to Peer A after switching to Peer B!
  const followA = await sdk.sendConversationMessage(convA.id, 'continue task on A');
  assert.equal(followA.ok, true);
  assert.equal(stateA.messagesLog.length, 1);
  assert.equal(stateA.messagesLog[0]?.conversationId, convA.id);
  assert.equal(stateB.messagesLog.length, 0);

  // Explicit mismatch attempt on convA targeting Peer B MUST fail cleanly (409 AFFINITY_MISMATCH)
  await assert.rejects(
    () =>
      sdk.sendConversationMessage(convA.id, 'wrong runtime', {
        runtimeId: rtB.runtimeId,
      }),
    /AFFINITY_MISMATCH/,
  );

  // Command Router & Streamable HTTP MCP verify runtime routing
  const cmdSnap = await executeCommand(engine, 'runtimes', 'test');
  assert.equal(cmdSnap.ok, true);
  assert.match(cmdSnap.summary, /Ultra 계정 B/);

  const cmdSwitchBack = await executeCommand(
    engine,
    `switch-runtime ${rtA.runtimeId}`,
    'test',
  );
  assert.equal(cmdSwitchBack.ok, true);

  const mcpClient = new Client(
    { name: 'rt-mcp-test', version: '1.0.0' },
    { capabilities: {} },
  );
  const mcpTransport = new StreamableHTTPClientTransport(
    new URL(`${gw.baseUrl}/mcp`),
    { requestInit: { headers: { Authorization: `Bearer ${gw.token}` } } },
  );
  await mcpClient.connect(mcpTransport);
  t.after(async () => {
    await mcpTransport.close();
    await mcpClient.close();
  });

  const mcpRuntimes = await mcpClient.callTool({
    name: 'list_runtimes',
    arguments: {},
  });
  const mcpPayload = mcpRuntimes.structuredContent as {
    activeRuntimeId: string;
    runtimes: Array<{ runtimeId: string }>;
  };
  assert.equal(mcpPayload.activeRuntimeId, rtA.runtimeId);
  assert.ok(mcpPayload.runtimes.length >= 3);

  // SSE stream received runtime.registered & runtime.switched events
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(events.some((e) => e.type === 'runtime.switched'));
  assert.ok(events.some((e) => e.type === 'runtime.registered'));
});

test('Isolated API-Key Crash Auto-Restart, Expiry Isolation, Network Disconnect & Reboot Persistence', async (t) => {
  const env = await createIsolatedCoordinatorEnv();
  bindIsolatedTestEnv(t, env, {
    AGY_RT_TEST_KEY: 'secret-value-never-logged-or-returned',
  });

  const peerState: MockPeerState = {
    osUser: 'agy-worker-r',
    hostname: 'vm-rocky-9',
    email: 'resilient@example.com',
    tier: 'Google AI Pro',
    hasValidAuth: true,
    authExpired: false,
    models: ['gemini-4-hydrogen-high'],
    quotaPct: 70,
    conversations: [],
    messagesLog: [],
    createdCount: 0,
    offline: false,
  };
  const peer = await startPeerWorkerServer('secret-peer-tok-xyz', peerState);

  const engine = new AgyControlEngine({
    api: new AntigravityApiClient(),
    disableGatewayProxy: true,
  });
  const gw = await startGatewayServer({ engine, host: '127.0.0.1', port: 0 });
  const sdk = new AgyControlClient({ baseUrl: gw.baseUrl, token: gw.token });

  let gw1Closed = false;
  t.after(async () => {
    if (!gw1Closed) {
      await gw.close().catch(() => undefined);
    }
    await peer.close();
  });

  // 1. Register & start isolated API-Key runtime, verify auto-restart after unexpected crash
  const isoRt = await sdk.registerRuntime({
    alias: 'Isolated Gemini Key',
    driver: 'isolated-api-key',
    envVarRef: 'AGY_RT_TEST_KEY',
  });
  assert.equal(isoRt.supportsAutoSwitch, true);

  const startedIso = await sdk.startRuntime(isoRt.runtimeId);
  assert.equal(startedIso.status, 'online');
  const firstPid = startedIso.pid;
  assert.ok(firstPid && firstPid > 0);

  // Crash the child process externally and wait deterministically for OS exit event
  process.kill(firstPid, 'SIGKILL');
  for (let i = 0; i < 40; i++) {
    if (!engine.acp.isRuntimeAlive(isoRt.accountId)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(engine.acp.isRuntimeAlive(isoRt.accountId), false);

  await engine.runtimeBroker.reconcileHealth();
  const afterRestart = await sdk.probeRuntime(isoRt.runtimeId);
  assert.equal(afterRestart.status, 'online');
  assert.ok(afterRestart.restartCount >= 1);
  assert.notEqual(afterRestart.pid, firstPid);

  // Stop isolated ACP process cleanly
  const stoppedIso = await sdk.stopRuntime(isoRt.runtimeId);
  assert.equal(stoppedIso.status, 'stopped');

  // Verify isolated Vertex ADC separation & registration
  const adcRt = await sdk.registerRuntime({
    alias: 'Vertex ADC Profile',
    driver: 'isolated-adc',
    gcpProject: 'demo-gcp-proj',
    gcpLocation: 'us-central1',
    envVarRef: 'AGY_RT_TEST_ADC',
  });
  assert.equal(adcRt.authCategory, 'vertex-adc');
  assert.equal(adcRt.supportsAutoSwitch, true);
  await sdk.deleteRuntime(adcRt.runtimeId);

  // 2. Register Peer Worker and verify network disconnect/recovery + single-runtime expiry isolation
  const rtPeer = await sdk.registerRuntime({
    alias: 'Resilient Peer',
    driver: 'vm-peer-worker',
    peerUrl: peer.url,
    peerToken: 'secret-peer-tok-xyz',
  });
  assert.equal(rtPeer.status, 'online');

  // Protected secrets file MUST be blocked from readFilePreview
  await assert.rejects(
    () =>
      engine.readFilePreview(
        path.join(env.paths.pluginDataDir, 'accounts', 'runtime-secrets.json'),
      ),
    /Access denied/,
  );

  // Simulate network drop -> unreachable -> network recover -> online
  peerState.offline = true;
  const offlineProbe = await sdk.probeRuntime(rtPeer.runtimeId);
  assert.equal(offlineProbe.status, 'unreachable');

  peerState.offline = false;
  await engine.runtimeBroker.reconcileHealth();
  const backOnline = (await sdk.getRuntimesSnapshot(false)).runtimes.find(
    (r) => r.runtimeId === rtPeer.runtimeId,
  );
  assert.equal(backOnline?.status, 'online');

  // Simulate Peer auth expiration -> REAUTH_REQUIRED without affecting host runtime
  peerState.hasValidAuth = false;
  peerState.authExpired = true;
  const expiredSw = await sdk.switchActiveRuntime(rtPeer.runtimeId);
  assert.equal(expiredSw.ok, false);
  assert.equal(expiredSw.errorCode, 'REAUTH_REQUIRED');
  assert.equal(expiredSw.reauthRequired, true);

  // Re-restore peer auth -> switch succeeds -> test reboot persistence
  peerState.hasValidAuth = true;
  peerState.authExpired = false;
  const okSw = await sdk.switchActiveRuntime(rtPeer.runtimeId);
  assert.equal(okSw.ok, true, `${okSw.errorCode}: ${okSw.errorMessage}`);
  const convP = await sdk.createConversation({ title: 'Persist Across Reboot', prompt: 'hi' });

  // Shut down coordinator gateway completely & reboot fresh engine/gateway on same data dir
  await gw.close();
  gw1Closed = true;

  const engine2 = new AgyControlEngine({
    api: new AntigravityApiClient(),
    disableGatewayProxy: true,
  });
  const gw2 = await startGatewayServer({ engine: engine2, host: '127.0.0.1', port: 0 });
  const sdk2 = new AgyControlClient({ baseUrl: gw2.baseUrl, token: gw2.token });

  t.after(async () => {
    await gw2.close();
  });

  const snap2 = await sdk2.getRuntimesSnapshot(true);
  assert.equal(snap2.activeRuntimeId, rtPeer.runtimeId);
  assert.equal(snap2.conversationBindings[convP.id], rtPeer.runtimeId);
  const persistedPeer = snap2.runtimes.find((r) => r.runtimeId === rtPeer.runtimeId);
  assert.equal(persistedPeer?.status, 'online');
  assert.equal(persistedPeer?.supportsAutoSwitch, true);
});

test('Real installed Antigravity CLI architecture audit matches verified binary state', async (t) => {
  const realPaths = resolvePaths();
  const realCli = await resolveAgyCliBinary(realPaths);
  const env = await createIsolatedCoordinatorEnv();
  bindIsolatedTestEnv(t, env);
  if (realCli) {
    process.env.AGY_CLI_BIN = realCli;
    process.env.AGY_ACP_BIN = realCli;
  } else {
    process.env.AGY_CLI_BIN = 'none';
    process.env.AGY_ACP_BIN = 'none';
  }
  const engine = new AgyControlEngine({ disableGatewayProxy: true });
  const audit = await engine.runtimeBroker.getArchitectureAudit(true);

  assert.equal(audit.supportsInProcessMultiOAuth, false);
  assert.equal(audit.supportsStandaloneHeadlessLsOAuth, false);
  assert.equal(audit.supportsOsUserIsolation, true);
  assert.equal(audit.supportsVmPeerIsolation, true);

  if (realCli) {
    assert.ok(audit.cliVersion && audit.cliVersion.length > 0);
  }
});
