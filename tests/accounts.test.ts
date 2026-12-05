import test from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AntigravityPaths } from '../src/server/paths.js';
import { AntigravityApiClient } from '../src/server/antigravity-api.js';
import { AcpClientService } from '../src/server/services/acp-client.js';
import { listAgyModels } from '../src/server/services/quota.js';
import {
  readAccountsRegistry,
  readSwitchSession,
  writeSwitchSession,
  createIdleSwitchSession,
} from '../src/server/services/account-store.js';
import { AgyControlEngine } from '../src/core/engine.js';
import { startGatewayServer } from '../src/gateway/http-server.js';
import { AgyControlClient } from '../src/sdk/client.js';
import { executeCommand } from '../src/integrations/command-router.js';
import type { AgyEvent, AuthSwitchSession } from '../src/shared/types.js';

interface MockLsState {
  email: string | null;
  displayName: string | null;
  hasValidAuth: boolean;
  forcedExpired?: boolean;
  runningConv: boolean;
  disconnected: boolean;
  userTierName: string;
}

const FAST_TIMINGS = {
  checkingMs: 4000,
  confirmationMs: 5000,
  savingMs: 4000,
  stoppingMs: 4000,
  logoutMs: 5000,
  startingAuthMs: 4000,
  awaitingLoginMs: 5000,
  loginPollMs: 35,
  verifyingMs: 4000,
  reconnectingMs: 4000,
  refreshingUsageMs: 5000,
};

async function waitForFsm(
  fetchFsm: () => Promise<AuthSwitchSession>,
  predicate: (s: AuthSwitchSession) => boolean,
  timeoutMs = 12_000,
): Promise<AuthSwitchSession> {
  const deadline = Date.now() + timeoutMs;
  let last = await fetchFsm();
  while (!predicate(last)) {
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for FSM predicate (last state=${last.state}, step=${last.currentStep}, err=${last.errorCode})`,
      );
    }
    await new Promise((r) => setTimeout(r, 30));
    last = await fetchFsm();
  }
  return last;
}

async function makeTempEnv(): Promise<{
  root: string;
  paths: AntigravityPaths;
  acpScriptPath: string;
  cliScriptPath: string;
  stateFile: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-accounts-test-'));
  const geminiDir = path.join(root, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const appDataDir = path.join(geminiDir, 'antigravity');
  const pluginDataDir = path.join(appDataDir, 'plugin_data', 'agy-control');
  const wsDir = path.join(root, 'workspace');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.mkdir(pluginDataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });

  const stateFile = path.join(root, 'mock-runtime-state.json');
  await fs.writeFile(
    stateFile,
    JSON.stringify({
      loggedInEmail: 'alice@example.com',
      displayName: 'Alice',
      quotaRemaining: 0.92,
      acpAuthDelayMs: 40,
      acpAuthError: null,
      acpLogoutFail: false,
      switchToEmailOnAuth: 'bob@example.com',
    }),
    'utf8',
  );

  // Real Node subprocess implementing official ACP stdio JSON-RPC & CLI commands
  const acpScriptPath = path.join(root, 'mock-agy-cli.mjs');
  const scriptSrc = `
import fs from 'node:fs';
import readline from 'node:readline';

const statePath = process.env.AGY_MOCK_STATE_FILE;
function readState() {
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return { loggedInEmail: 'alice@example.com', quotaRemaining: 0.92 };
  }
}
function writeState(next) {
  fs.writeFileSync(statePath, JSON.stringify(next, null, 2), 'utf8');
}

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('1.5.25-test');
  process.exit(0);
}
if (args[0] === 'models') {
  console.log('Fetching available models...');
  console.log('gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)');
  console.log('gemini-4-hydrogen-medium\\tGemini 4 Hydrogen (Medium)');
  process.exit(0);
}
if (args[0] === 'usage' && args.includes('--json')) {
  const st = readState();
  const payload = {
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'Mock Antigravity quota for ' + (st.loggedInEmail || 'none'),
        groups: [
          {
            name: 'Gemini Models',
            description: 'Primary Quota',
            buckets: [
              {
                id: '5h',
                name: '5h',
                description: '5-hour rolling quota',
                window: '5h',
                remaining_fraction: typeof st.quotaRemaining === 'number' ? st.quotaRemaining : 0.8,
                reset_time: '2026-12-31T00:00:00Z',
              },
            ],
          },
        ],
      },
    },
  };
  console.log(JSON.stringify(payload));
  process.exit(0);
}

if (args[0] === 'acp') {
  const geminiIdx = args.indexOf('--gemini-dir');
  const appIdx = args.indexOf('--app-data-dir');
  if (geminiIdx !== -1 && appIdx !== -1 && args[geminiIdx + 1] && args[appIdx + 1]) {
    fs.mkdirSync(args[geminiIdx + 1] + '/' + args[appIdx + 1] + '/conversations', { recursive: true });
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('close', () => process.exit(0));
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try { req = JSON.parse(trimmed); } catch { return; }
    const reply = (result) => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
    };
    const fail = (code, message) => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code, message } }) + '\\n');
    };

    if (req.method === 'initialize') {
      reply({
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity Mock ACP Server', version: '1.5.25-test' },
        agentCapabilities: { auth: { logout: {} } },
        authMethods: [
          { id: 'oauth-personal', name: 'Login with Google', description: 'Google OAuth' },
          { id: 'oauth-business', name: 'Workspace OAuth', description: 'Google Workspace' },
          { id: 'gemini-api-key', name: 'Gemini API Key', description: 'Env var API key' },
          { id: 'terminal-login', name: 'Terminal Login', description: 'Interactive CLI login', type: 'terminal', args: ['--login'] },
        ],
      });
    } else if (req.method === 'logout') {
      const st = readState();
      if (st.acpLogoutFail) {
        fail(-32001, 'mock logout failure');
        return;
      }
      st.loggedInEmail = null;
      writeState(st);
      reply({});
    } else if (req.method === 'authenticate') {
      const st = readState();
      if (st.acpAuthDelayMs === 'hang') {
        return;
      }
      const delay = typeof st.acpAuthDelayMs === 'number' ? st.acpAuthDelayMs : 40;
      setTimeout(() => {
        const cur = readState();
        if (cur.acpAuthError) {
          fail(-32002, cur.acpAuthError);
          return;
        }
        if (req.params?.methodId === 'gemini-api-key') {
          if (!process.env.GEMINI_API_KEY) {
            fail(-32003, 'Missing GEMINI_API_KEY');
            return;
          }
          reply({});
          return;
        }
        if (cur.switchToEmailOnAuth) {
          cur.loggedInEmail = cur.switchToEmailOnAuth;
          cur.displayName = cur.switchToEmailOnAuth.split('@')[0];
          writeState(cur);
        }
        reply({});
      }, delay);
    } else if (req.method === 'session/new') {
      reply({
        sessionId: 'mock-session-1',
        models: {
          availableModels: [{ modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' }],
          currentModelId: 'gemini-4-hydrogen-high',
        },
        _meta: { antigravity: { tier: { id: 'pro', name: 'Antigravity Pro Test' } } },
      });
    } else {
      reply({});
    }
  });
}
`;
  await fs.writeFile(acpScriptPath, scriptSrc, 'utf8');

  const cliScriptPath = path.join(
    root,
    process.platform === 'win32' ? 'mock-agy.cmd' : 'mock-agy.sh',
  );
  if (process.platform === 'win32') {
    await fs.writeFile(
      cliScriptPath,
      `@echo off\r\n"${process.execPath}" "${acpScriptPath}" %*\r\n`,
      'utf8',
    );
  } else {
    await fs.writeFile(
      cliScriptPath,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${acpScriptPath}" "$@"\n`,
      { mode: 0o755 },
    );
  }

  return {
    root,
    paths: {
      homeDir: root,
      geminiDir,
      configDir,
      appDataDir,
      pluginDataDir,
      workspaceDirs: [wsDir],
    },
    acpScriptPath,
    cliScriptPath,
    stateFile,
  };
}

async function startMockLanguageServer(
  initial: MockLsState,
  stateFile?: string,
): Promise<{
  state: MockLsState;
  address: string;
  csrfToken: string;
  close: () => Promise<void>;
}> {
  const state: MockLsState = { ...initial };
  const csrfToken = 'test-csrf-token';
  const syncFromStateFile = () => {
    if (!stateFile) return;
    try {
      const parsed = JSON.parse(fsSync.readFileSync(stateFile, 'utf8')) as {
        loggedInEmail?: string | null;
        displayName?: string | null;
      };
      if ('loggedInEmail' in parsed) {
        if (parsed.loggedInEmail === null) {
          state.email = null;
          state.hasValidAuth = false;
        } else if (typeof parsed.loggedInEmail === 'string') {
          state.email = parsed.loggedInEmail;
          state.displayName = parsed.displayName ?? parsed.loggedInEmail.split('@')[0];
          if (!state.forcedExpired) {
            state.hasValidAuth = true;
          }
        }
      }
    } catch {
      // Ignore concurrent write
    }
  };

  const server = http.createServer(async (req, res) => {
    if (state.disconnected) {
      res.destroy();
      return;
    }
    for await (const _chunk of req) {
      // consume body
    }
    syncFromStateFile();
    const url = req.url || '';

    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (url.endsWith('/Health')) {
      return json(200, { ok: true });
    }
    if (url.endsWith('/GetAuthStatus')) {
      return json(200, {
        authResult: {
          hasValidAuth: state.hasValidAuth && Boolean(state.email),
          grantedScopes:
            state.hasValidAuth && state.email
              ? ['https://www.googleapis.com/auth/cloud-platform']
              : [],
        },
      });
    }
    if (url.endsWith('/GetUserStatus')) {
      if (!state.hasValidAuth || !state.email) {
        return json(401, { message: 'Authentication token expired' });
      }
      return json(200, {
        userStatus: {
          name: state.displayName ?? undefined,
          email: state.email ?? undefined,
          userTier: {
            id: 'pro',
            name: state.userTierName,
            availableCredits: 500,
          },
          planStatus: {
            planInfo: { planName: state.userTierName, teamsTier: 'TEAMS_TIER_FREE' },
            availablePromptCredits: 120,
            availableFlowCredits: 80,
          },
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini 4 Hydrogen (High)',
                modelOrAlias: { model: 'gemini-4-hydrogen-high' },
                quotaInfo: {
                  remainingFraction: state.email?.startsWith('bob') ? 0.55 : 0.92,
                  resetTime: '2026-12-31T00:00:00Z',
                },
              },
            ],
          },
        },
      });
    }
    if (url.endsWith('/ListConversations')) {
      return json(200, {
        conversations: state.runningConv
          ? [
              {
                id: 'conv-busy-1',
                annotations: { title: 'Long running task' },
                state: { summary: 'Working...', runState: 'RUN_STATE_RUNNING' },
              },
            ]
          : [
              {
                id: 'conv-idle-1',
                annotations: { title: 'Finished chat' },
                state: { summary: 'Done', runState: 'RUN_STATE_IDLE' },
              },
            ],
      });
    }
    if (url.endsWith('/GetAllCascadeTrajectories')) {
      return json(200, {
        trajectorySummaries: state.runningConv
          ? { t1: { status: 'RUNNING' } }
          : { t1: { status: 'IDLE' } },
      });
    }
    return json(404, { message: `Unhandled mock RPC ${url}` });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.keepAliveTimeout = 50;
  server.headersTimeout = 250;
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    state,
    address: `127.0.0.1:${port}`,
    csrfToken,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function withEnvOverrides<T>(
  envPatch: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(envPatch)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('Live Installed Runtime Check (non-destructive probe)', async () => {
  const env = await makeTempEnv();
  try {
    const defaultAgy =
      process.platform === 'win32'
        ? path.join(
            process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
            'agy',
            'bin',
            'agy.exe',
          )
        : 'agy';
    const hasRealAgy = await fs
      .access(defaultAgy)
      .then(() => true)
      .catch(() => false);

    if (!hasRealAgy) {
      return;
    }

    await withEnvOverrides({ AGY_ACP_BIN: undefined, AGY_CLI_BIN: undefined }, async () => {
      const acp = new AcpClientService();
      const caps = await acp.probeCapabilities(env.paths);
      assert.equal(caps.acpSupported, true, 'Real agy acp --stdio should respond');
      assert.equal(caps.acpAuthLogout, true, 'Real ACP server should advertise auth.logout');
      assert.ok(
        caps.authMethods.some((m) => m.id === 'oauth-personal'),
        'Real ACP should advertise oauth-personal authMethod',
      );

      const models = await listAgyModels(env.paths);
      assert.ok(Array.isArray(models) && models.length > 0, 'Real `agy models` should return models');

      // Non-destructive isolated storage check (--gemini-dir + --app-data-dir) on real agy binary
      const isoGeminiDir = path.join(env.root, 'iso-gemini');
      await fs.mkdir(isoGeminiDir, { recursive: true });
      const isoProbe = await acp.probeModelsAndTier(env.paths, {
        geminiDir: isoGeminiDir,
        appDataDir: 'iso-app-data',
      });
      assert.equal(isoProbe.error, undefined, `Isolated session/new should succeed without error: ${isoProbe.error}`);
      assert.ok(isoProbe.models.length > 0, 'Isolated real ACP session should return available models');
    });
  } finally {
    await fs.rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('Account CRUD, 15-Step Switch Flow, Conflict Guard, Isolation, & E2E Gateway/SDK/MCP', async () => {
  const env = await makeTempEnv();
  const ls = await startMockLanguageServer(
    {
      email: 'alice@example.com',
      displayName: 'Alice',
      hasValidAuth: true,
      runningConv: false,
      disconnected: false,
      userTierName: 'Antigravity AI Pro',
    },
    env.stateFile,
  );

  try {
  await withEnvOverrides(
    {
      ANTIGRAVITY_HOME: env.root,
      ANTIGRAVITY_APP_DATA_DIR: env.paths.appDataDir,
      PLUGIN_DATA: env.paths.pluginDataDir,
      AGY_ACP_BIN: env.acpScriptPath,
      AGY_CLI_BIN: env.acpScriptPath,
      AGY_MOCK_STATE_FILE: env.stateFile,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken,
      AGY_TEST_ISOLATED_KEY: 'secret-test-key-never-persisted',
    },
    async () => {
      const engine = new AgyControlEngine({
        api: new AntigravityApiClient(ls.address, ls.csrfToken),
        extraWorkspaceDirs: env.paths.workspaceDirs,
        disableGatewayProxy: true,
        accountTimings: { ...FAST_TIMINGS, awaitingLoginMs: 4000 },
      });
      const gw = await startGatewayServer({
        host: '127.0.0.1',
        port: 0,
        engine,
      });

      const events: AgyEvent[] = [];
      const sdk = new AgyControlClient({ baseUrl: gw.baseUrl, token: gw.token });
      const unsub = sdk.subscribeEvents((ev) => events.push(ev));

      try {
        try {
        // 1. Live Snapshot auto-registers currently authenticated user (`alice@example.com`)
        const snap1 = await sdk.getAccountsSnapshot(true);
        assert.equal(snap1.activeSession.email, 'alice@example.com');
        assert.equal(snap1.activeSession.hasValidAuth, true);
        assert.equal(snap1.capabilities.acpAuthLogout, true);
        assert.equal(snap1.capabilities.keyringSharedAcrossProfiles, true);
        const alice = snap1.accounts.find((a) => a.email === 'alice@example.com');
        assert.ok(alice, 'Alice should be registered automatically from LS session');
        assert.equal(alice.independenceLevel, 'storage-only-shared-auth');

        // 2. Add target OAuth profile (`bob@example.com`) + Isolated API Key profile
        const bob = await sdk.addAccountProfile({
          alias: 'Bob Account',
          authMethod: 'oauth-personal',
          expectedEmail: 'bob@example.com',
          isolateStorage: true,
        });
        assert.equal(bob.independenceLevel, 'storage-only-shared-auth');
        assert.ok(bob.isolatedPaths?.geminiDir, 'Storage isolation directory should be prepared');

        const apiAcc = await sdk.addAccountProfile({
          alias: 'Isolated Gemini Key',
          authMethod: 'gemini-api-key',
          envVarRef: 'AGY_TEST_ISOLATED_KEY',
          isolateStorage: true,
        });
        assert.equal(apiAcc.independenceLevel, 'isolated-runtime-profile');

        // 3. Alias update & verify NO secret leaked to disk
        const renamedBob = await sdk.updateAccountAlias(bob.id, { alias: 'Bob Work' });
        assert.equal(renamedBob.alias, 'Bob Work');

        const regRaw = await fs.readFile(
          path.join(env.paths.pluginDataDir, 'accounts', 'accounts-registry.json'),
          'utf8',
        );
        assert.equal(
          regRaw.includes('secret-test-key-never-persisted'),
          false,
          'Secret env var value MUST NEVER be persisted to disk',
        );

        // 4. Refresh active account quota & verify CommandRouter + MCP
        const verified = await sdk.verifyAccountSession(true);
        assert.ok(
          verified.accounts.find((a) => a.id === alice.id)?.quotaSnapshot?.available,
          'Alice quota should be recorded',
        );
        const cmdRes = await executeCommand(gw.engine, 'accounts', 'test');
        assert.equal(cmdRes.ok, true);
        assert.ok(cmdRes.summary.includes('alice@example.com'));

        const mcpClient = new Client({ name: 'test-mcp', version: '1.0.0' });
        const mcpTransport = new StreamableHTTPClientTransport(
          new URL(`${gw.baseUrl}/mcp`),
          { requestInit: { headers: { Authorization: `Bearer ${gw.token}` } } },
        );
        await mcpClient.connect(mcpTransport);
        try {
          const mcpAcc = await mcpClient.callTool({
            name: 'get_accounts_status',
            arguments: { verifyLive: false },
          });
          const structured = mcpAcc.structuredContent as { activeSession: { email: string } };
          assert.equal(structured.activeSession.email, 'alice@example.com');
        } finally {
          await mcpClient.close();
        }

        // 5. Running Conversation Conflict Guard -> AWAITING_CONFIRMATION -> Confirm -> Complete Full 15 Steps -> Bob!
        ls.state.runningConv = true;
        const s1 = await sdk.startAccountSwitch({
          operation: 'switch',
          targetAccountId: bob.id,
        });
        assert.equal(s1.state, 'AWAITING_CONFIRMATION');
        assert.ok(s1.conflicts?.hasConflicts);
        assert.equal(s1.conflicts?.runningConversations[0]?.id, 'conv-busy-1');

        // Duplicate switch lock must reject!
        await assert.rejects(
          () => sdk.startAccountSwitch({ operation: 'switch', targetAccountId: alice.id }),
          /이미|DUPLICATE_SWITCH/,
        );

        // Update mock CLI quota & LS auth state for Bob login completion
        ls.state.runningConv = false;
        ls.state.hasValidAuth = true;
        const stBeforeConfirm = JSON.parse(await fs.readFile(env.stateFile, 'utf8'));
        stBeforeConfirm.quotaRemaining = 0.55;
        await fs.writeFile(env.stateFile, JSON.stringify(stBeforeConfirm), 'utf8');

        const afterConfirm = await sdk.confirmAccountSwitch({ ignoreConflicts: true });
        assert.ok(
          afterConfirm.state === 'AWAITING_USER_LOGIN' || afterConfirm.state === 'COMPLETED',
        );

        const completedFsm = await waitForFsm(
          () => sdk.getAccountsSnapshot(false).then((s) => s.fsm),
          (s) => s.state === 'COMPLETED' || s.state === 'RECOVERY_REQUIRED' || s.state === 'FAILED',
        );
        assert.equal(completedFsm.state, 'COMPLETED', `Unexpected FSM failure: ${completedFsm.errorMessage}`);
        assert.equal(completedFsm.actualVerifiedEmail, 'bob@example.com');
        // Verify all key 15-step transitions recorded in history
        const statesVisited = new Set(completedFsm.history.map((h) => h.toState));
        for (const reqState of [
          'CHECKING_SESSION',
          'AWAITING_CONFIRMATION',
          'SAVING_STATE',
          'STOPPING_AGENTS',
          'LOGGING_OUT',
          'STARTING_AUTH',
          'AWAITING_USER_LOGIN',
          'VERIFYING_ACCOUNT',
          'RECONNECTING',
          'REFRESHING_USAGE',
          'COMPLETED',
        ] as const) {
          assert.ok(statesVisited.has(reqState), `Expected transition to '${reqState}' in FSM history`);
        }

        // Verify Alice preserved her 92% cached quota while Bob got 55% live quota (NO cross-account mixing!)
        const snapAfterBob = await sdk.getAccountsSnapshot(true);
        assert.equal(snapAfterBob.activeSession.email, 'bob@example.com');
        const aliceSnap = snapAfterBob.accounts.find((a) => a.id === alice.id)!;
        const bobSnap = snapAfterBob.accounts.find((a) => a.id === bob.id)!;
        assert.equal(aliceSnap.quotaSnapshot?.groups[0]?.buckets[0]?.remainingPercent, 92);
        assert.equal(bobSnap.quotaSnapshot?.groups[0]?.buckets[0]?.remainingPercent, 55);
        assert.ok(bobSnap.lastLoginAt, 'Bob lastLoginAt must be recorded after login');

        // 6. Test Auth Expired Detection (`hasValidAuth: false`)
        ls.state.forcedExpired = true;
        ls.state.hasValidAuth = false;
        const expiredSnap = await sdk.verifyAccountSession(false);
        assert.equal(expiredSnap.activeSession.expiredDetected, true);
        ls.state.forcedExpired = false;
        ls.state.hasValidAuth = true;

        // 7. Test Isolated Runtime start / status / stop (`gemini-api-key`)
        await withEnvOverrides({ GEMINI_API_KEY: undefined }, async () => {
          const started = await sdk.manageIsolatedRuntime(apiAcc.id, 'start');
          assert.equal(started.runtime?.status, 'running');
          assert.ok(started.runtime?.pid && started.runtime.pid > 0);
          const stopped = await sdk.manageIsolatedRuntime(apiAcc.id, 'stop');
          assert.equal(stopped.stopped, true);
        });

        // 8. Delete profile cleans up isolated files
        const deleted = await sdk.deleteAccountProfile(apiAcc.id);
        assert.equal(deleted.deletedId, apiAcc.id);

        assert.ok(
          events.some((e) => e.type === 'account.switched'),
          'SSE must broadcast account.switched event',
        );
      } finally {
        unsub();
        await gw.close();
      }
      } finally {
        // inner cleanup finished
      }
    },
  );
  } finally {
    await ls.close();
    await fs.rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('Auth FSM Failure Modes: Mismatch Recovery, Timeout, Cancel, Network Disconnect & Crash Boot Recovery', async () => {
  const env = await makeTempEnv();
  const ls = await startMockLanguageServer(
    {
      email: 'alice@example.com',
      displayName: 'Alice',
      hasValidAuth: true,
      runningConv: false,
      disconnected: false,
      userTierName: 'Antigravity AI Pro',
    },
    env.stateFile,
  );

  try {
  await withEnvOverrides(
    {
      ANTIGRAVITY_HOME: env.root,
      ANTIGRAVITY_APP_DATA_DIR: env.paths.appDataDir,
      PLUGIN_DATA: env.paths.pluginDataDir,
      AGY_ACP_BIN: env.acpScriptPath,
      AGY_CLI_BIN: env.acpScriptPath,
      AGY_MOCK_STATE_FILE: env.stateFile,
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken,
    },
    async () => {
      const engine = new AgyControlEngine({
        api: new AntigravityApiClient(ls.address, ls.csrfToken),
        extraWorkspaceDirs: env.paths.workspaceDirs,
        disableGatewayProxy: true,
        accountTimings: FAST_TIMINGS,
      });

      const timeoutEngine = new AgyControlEngine({
        api: new AntigravityApiClient(ls.address, ls.csrfToken),
        extraWorkspaceDirs: env.paths.workspaceDirs,
        disableGatewayProxy: true,
        accountTimings: { ...FAST_TIMINGS, awaitingLoginMs: 250 },
      });

      try {
        // Mismatch Test: Expect carol@example.com but ACP logs in bob@example.com
        const sMismatchStart = await engine.startAccountSwitch({
          operation: 'add_oauth',
          expectedEmail: 'carol@example.com',
          confirmed: true,
        });
        assert.equal(sMismatchStart.state, 'AWAITING_USER_LOGIN');

        const sMismatchDone = await waitForFsm(
          () => engine.getAccountsSnapshot(false).then((s) => s.fsm),
          (s) => s.state !== 'AWAITING_USER_LOGIN' && s.state !== 'VERIFYING_ACCOUNT',
        );
        assert.equal(sMismatchDone.state, 'RECOVERY_REQUIRED');
        assert.equal(sMismatchDone.errorCode, 'ACCOUNT_MISMATCH');

        // Recover by accepting the actual verified account (`bob@example.com`)
        const accepted = await engine.recoverAccountSwitch('accept_actual');
        assert.equal(accepted.state, 'COMPLETED');
        assert.equal(accepted.actualVerifiedEmail, 'bob@example.com');

        // Timeout Test: Hang authenticate RPC on dedicated fast-timeout engine -> hits AWAITING_USER_LOGIN then TIMEOUT
        const stHang = JSON.parse(await fs.readFile(env.stateFile, 'utf8'));
        stHang.acpAuthDelayMs = 'hang';
        await fs.writeFile(env.stateFile, JSON.stringify(stHang), 'utf8');

        const sWait = await timeoutEngine.startAccountSwitch({
          operation: 'add_oauth',
          confirmed: true,
          forceManualLoginWait: true,
        });
        assert.equal(sWait.state, 'AWAITING_USER_LOGIN');

        const timedOutFsm = await waitForFsm(
          () => timeoutEngine.getAccountsSnapshot(false).then((s) => s.fsm),
          (s) => s.state === 'TIMEOUT',
        );
        assert.equal(timedOutFsm.state, 'TIMEOUT');
        assert.equal(timedOutFsm.errorCode, 'AUTH_TIMEOUT');

        await timeoutEngine.recoverAccountSwitch('reset');
        await timeoutEngine.shutdownAccounts();

        // Cancel during AWAITING_USER_LOGIN Test
        const sWaitCancel = await engine.startAccountSwitch({
          operation: 'add_oauth',
          confirmed: true,
          forceManualLoginWait: true,
        });
        assert.equal(sWaitCancel.state, 'AWAITING_USER_LOGIN');
        const cancelled = await engine.cancelAccountSwitch(sWaitCancel.id!);
        assert.equal(cancelled.state, 'CANCELLED');

        // Restore fast mock auth delay before Network Disconnect test
        const stResume = JSON.parse(await fs.readFile(env.stateFile, 'utf8'));
        stResume.acpAuthDelayMs = 40;
        await fs.writeFile(env.stateFile, JSON.stringify(stResume), 'utf8');

        // Network / LS Disconnect Failure Test
        ls.state.disconnected = true;
        const netFail = await engine.startAccountSwitch({
          operation: 'reauth',
          confirmed: true,
        });
        const netDone = await waitForFsm(
          () => engine.getAccountsSnapshot(false).then((s) => s.fsm),
          (s) => s.state !== 'AWAITING_USER_LOGIN' && s.state !== 'VERIFYING_ACCOUNT',
        );
        assert.ok(netFail.state === 'RECOVERY_REQUIRED' || netDone.state === 'RECOVERY_REQUIRED');
        assert.equal(netDone.errorCode, 'LS_DISCONNECTED');
        ls.state.disconnected = false;
        await engine.recoverAccountSwitch('reset');

        // Explicit ACP Network Error Test (`ECONNREFUSED`)
        const stNetErr = JSON.parse(await fs.readFile(env.stateFile, 'utf8'));
        stNetErr.acpAuthError = 'ECONNREFUSED network offline during Google OAuth';
        await fs.writeFile(env.stateFile, JSON.stringify(stNetErr), 'utf8');

        await engine.startAccountSwitch({
          operation: 'reauth',
          confirmed: true,
        });
        const acpNetDone = await waitForFsm(
          () => engine.getAccountsSnapshot(false).then((s) => s.fsm),
          (s) => s.state !== 'AWAITING_USER_LOGIN',
        );
        assert.equal(acpNetDone.state, 'RECOVERY_REQUIRED');
        assert.equal(acpNetDone.errorCode, 'NETWORK_ERROR');

        stNetErr.acpAuthError = null;
        await fs.writeFile(env.stateFile, JSON.stringify(stNetErr), 'utf8');
        await engine.recoverAccountSwitch('reset');

        // Process Crash / Restart Recovery Test
        const crashedSession = {
          ...createIdleSwitchSession(),
          id: 'crashed-sess-1',
          operation: 'switch' as const,
          state: 'LOGGING_OUT' as const,
          currentStep: 6,
          stepLabel: '공식 로그아웃 실행',
        };
        await writeSwitchSession(env.paths, crashedSession);

        // Restore valid auth on state file for recheck recovery
        const stValid = JSON.parse(await fs.readFile(env.stateFile, 'utf8'));
        stValid.loggedInEmail = 'alice@example.com';
        stValid.acpAuthDelayMs = 40;
        await fs.writeFile(env.stateFile, JSON.stringify(stValid), 'utf8');
        ls.state.hasValidAuth = true;

        const rebootedEngine = new AgyControlEngine({
          api: new AntigravityApiClient(ls.address, ls.csrfToken),
          extraWorkspaceDirs: env.paths.workspaceDirs,
          disableGatewayProxy: true,
          accountTimings: FAST_TIMINGS,
        });
        const rebootSnap = await rebootedEngine.getAccountsSnapshot(true);
        assert.equal(rebootSnap.fsm.state, 'RECOVERY_REQUIRED');
        assert.equal(rebootSnap.fsm.errorCode, 'PROCESS_CRASH');

        const recovered = await rebootedEngine.recoverAccountSwitch('recheck');
        assert.equal(recovered.state, 'COMPLETED');
        assert.equal((await readSwitchSession(env.paths)).state, 'COMPLETED');
        const reg = await readAccountsRegistry(env.paths);
        assert.ok(reg.activeAccountId, 'Recovered engine must have activeAccountId');
        await rebootedEngine.shutdownAccounts();
      } finally {
        await timeoutEngine.shutdownAccounts().catch(() => undefined);
        await engine.shutdownAccounts();
      }
    },
  );
  } finally {
    await ls.close();
    await fs.rm(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
