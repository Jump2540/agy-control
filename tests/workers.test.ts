import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AntigravityPaths } from '../src/server/paths.js';
import { AgyControlEngine } from '../src/core/engine.js';
import { startGatewayServer } from '../src/gateway/http-server.js';
import { executeCommand } from '../src/integrations/command-router.js';
import { resolveAgyCliBinary } from '../src/server/services/quota.js';
import { APP_VERSION } from '../src/shared/version.js';

interface MockFullWorkerState {
  osUser: string;
  hostname: string;
  email: string | null;
  tier: string;
  hasValidAuth: boolean;
  authExpired: boolean;
  tokenRefreshState: 'valid' | 'auto_refreshed' | 'reauth_required' | 'unknown';
  modelOk: boolean;
  modelResponse: string;
  runningCount: number;
  offline: boolean;
  authStatus: 'idle' | 'starting' | 'awaiting_user_login' | 'completed' | 'failed';
  authUrl: string | null;
}

function startMockWorkerPeer(
  token: string,
  state: MockFullWorkerState,
): Promise<{
  url: string;
  port: number;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      if (state.offline) {
        req.socket.destroy();
        return;
      }
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

      if (req.method === 'GET' && p === '/api/v1/health') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, service: 'agy-control-gateway', version: APP_VERSION }));
        return;
      }

      if (req.headers.authorization !== `Bearer ${token}`) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

      const json = (status: number, payload: unknown) => {
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'GET' && p === '/api/v1/runtime/identity') {
        json(200, {
          workerId: `worker-${state.hostname}-${state.osUser}`.toLowerCase(),
          service: 'agy-control-runtime-worker',
          version: APP_VERSION,
          osUser: state.osUser,
          hostname: state.hostname,
          platform: 'win32',
          geminiDir: `C:\\Users\\${state.osUser}\\.gemini`,
          appDataDir: `C:\\Users\\${state.osUser}\\.gemini\\antigravity`,
          lsConnected: true,
          hasValidAuth: state.hasValidAuth,
          authExpired: state.authExpired,
          verifiedEmail: state.email,
          userTierName: state.tier,
          planName: state.tier,
          authMethod: 'oauth-personal',
          availableModels: ['gemini-4-hydrogen-low', 'gemini-3-flash'],
          runningConversationsCount: state.runningCount,
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/worker/telemetry') {
        json(200, {
          checkedAt: new Date().toISOString(),
          workerVersion: APP_VERSION,
          coordinatorVersion: APP_VERSION,
          versionCompatible: true,
          pid: 4242,
          uptimeSeconds: 120,
          cpuPercent: 1.8,
          memoryRssBytes: 64 * 1024 * 1024,
          memoryHeapUsedBytes: 24 * 1024 * 1024,
          diskBytes: 12 * 1024 * 1024,
          cliVersion: 'installed',
          tokenRefreshState: state.tokenRefreshState,
        });
        return;
      }

      if (req.method === 'POST' && p === '/api/v1/worker/verify-model') {
        json(200, {
          ok: state.modelOk,
          model: String(body.model ?? 'gemini-4-hydrogen-low'),
          conversationId: 'conv-model-check-1',
          responsePreview: state.modelOk ? state.modelResponse : '',
          latencyMs: 310,
          source: 'agy-cli',
          error: state.modelOk ? undefined : 'Quota exhausted or unauthenticated',
        });
        return;
      }

      if (req.method === 'POST' && p === '/api/v1/worker/auth/login') {
        state.authStatus = 'awaiting_user_login';
        state.authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?mock_worker=1';
        json(201, {
          workerId: String(body.workerId ?? 'wrk'),
          status: state.authStatus,
          authUrl: state.authUrl,
          outputTail: ['Open this URL in browser'],
          startedAt: new Date().toISOString(),
          completedAt: null,
          error: null,
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/worker/auth/status') {
        json(200, {
          workerId: 'wrk',
          status: state.authStatus,
          authUrl: state.authUrl,
          outputTail: [],
          startedAt: new Date().toISOString(),
          completedAt: state.authStatus === 'completed' ? new Date().toISOString() : null,
          error: null,
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/quota') {
        json(200, {
          raw: 'Peer Worker Quota',
          fetchedAt: new Date().toISOString(),
          source: 'cli-json',
          groups: [
            {
              key: 'gemini-4',
              label: 'Gemini 4',
              buckets: [
                {
                  model: 'gemini-4-hydrogen-low',
                  remainingFraction: 0.92,
                  remainingPct: 92,
                  resetTime: null,
                  resetAfter: '4h',
                  resetTimestampMs: null,
                  groupKey: 'gemini-4',
                  groupLabel: 'Gemini 4',
                },
              ],
            },
          ],
          overallRemainingPct: 92,
          activeSummary: '92% 남아 있음',
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/models') {
        json(200, { models: ['gemini-4-hydrogen-low', 'gemini-3-flash'] });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/overview') {
        json(200, {
          lsConnected: true,
          userEmail: state.email,
          userTierName: state.tier,
          conversationsCount: 1,
          runningConversationsCount: state.runningCount,
          projectsCount: 0,
          skillsCount: 0,
          rulesCount: 0,
          mcpServersCount: 0,
          pluginsCount: 0,
          automationsCount: 0,
        });
        return;
      }

      if (req.method === 'GET' && p === '/api/v1/conversations') {
        json(200, {
          lsConnected: true,
          conversations: [
            {
              id: `conv-${state.osUser}-1`,
              title: `${state.osUser} Task`,
              summary: 'Isolated work',
              runState: state.runningCount > 0 ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
              createTime: new Date().toISOString(),
              updateTime: new Date().toISOString(),
              projectId: '',
              projectName: null,
              environmentId: state.osUser,
              parentConversationId: '',
              rootConversationId: `conv-${state.osUser}-1`,
              tags: [],
              archived: false,
              pinned: false,
              starred: false,
              conversationGroupId: '',
              artifactFiles: [],
            },
          ],
        });
        return;
      }

      json(404, { error: `Unhandled ${req.method} ${p}` });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind mock peer server'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        port: addr.port,
        close: () =>
          new Promise<void>((res) => {
            server.closeAllConnections?.();
            server.close(() => res());
          }),
      });
    });
  });
}

async function createIsolatedWorkerEnv(): Promise<{
  root: string;
  paths: AntigravityPaths;
  cliScriptPath: string;
  acpScriptPath: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-workers-e2e-'));
  const geminiDir = path.join(root, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const appDataDir = path.join(geminiDir, 'antigravity');
  const pluginDataDir = path.join(appDataDir, 'plugin_data', 'agy-control');
  const wsDir = path.join(root, 'workspace');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.mkdir(pluginDataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });

  const mockJs = path.join(root, 'mock-agy-cli.mjs');
  await fs.writeFile(
    mockJs,
    `
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.5.25-worker-test'); process.exit(0); }
if (args[0] === 'models') {
  console.log('gemini-4-hydrogen-low\\ngemini-3-flash');
  process.exit(0);
}
if (args[0] === 'usage' && args.includes('--json')) {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.88 }]
        }]
      }
    }
  }));
  process.exit(0);
}
if (args[0] === 'conversations' && args[1] === 'list') {
  console.log('Saved conversations:');
  console.log('ID                                    SIZE    MODIFIED          STATUS  TITLE');
  console.log('11111111-2222-3333-4444-555555555555  24 KB   2026-12-05 22:10  IDLE    Headless Worker Test');
  process.exit(0);
}
if (args[0] === '-p') {
  console.log(JSON.stringify({
    conversation_id: 'cli-conv-ok-1',
    status: 'SUCCESS',
    response: 'OK\\n',
    duration_seconds: 0.42,
    num_turns: 1,
    usage: { input_tokens: 120, output_tokens: 4, thinking_tokens: 2, cache_read_tokens: 0, total_tokens: 124 }
  }));
  process.exit(0);
}
if (args[0] === 'acp' && args.includes('--login')) {
  console.log('Open browser: https://accounts.google.com/o/oauth2/v2/auth?client_id=mock-acp');
  setTimeout(() => { process.exit(0); }, 15000);
} else if (args[0] === 'acp') {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: req.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'antigravity-mock', version: '1.5.25' },
          authMethods: [{ id: 'oauth-personal', name: 'Log in with Google', _meta: { 'terminal-auth': { args: ['--login'], label: 'Antigravity OAuth' } } }]
        }
      }) + '\\n');
    } else if (req.method === 'session/new') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: req.id,
        result: {
          sessionId: 'sess-mock-1',
          tier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
          _meta: { antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } },
          models: {
            currentModelId: 'gemini-4-hydrogen-low',
            availableModels: [{ modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen Low' }]
          }
        }
      }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }) + '\\n');
    }
  });
} else {
  process.exit(0);
}
`,
    'utf8',
  );

  const cliScriptPath = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  if (process.platform === 'win32') {
    await fs.writeFile(
      cliScriptPath,
      `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`,
      'utf8',
    );
  } else {
    await fs.writeFile(
      cliScriptPath,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`,
      { mode: 0o755 },
    );
  }

  return {
    root,
    cliScriptPath,
    acpScriptPath: mockJs,
    paths: {
      homeDir: root,
      geminiDir,
      configDir,
      appDataDir,
      pluginDataDir,
      workspaceDirs: [wsDir],
    },
  };
}

function bindEnv(
  t: test.TestContext,
  env: { root: string; paths: AntigravityPaths; cliScriptPath: string; acpScriptPath: string },
  extra: Record<string, string> = {},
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
    'AGY_FAST_DIAGNOSTICS',
    'AGY_WORKER_MODE',
    'AGY_WORKER_ROLE',
    ...Object.keys(extra),
  ];
  const prev = new Map<string, string | undefined>();
  for (const k of keys) prev.set(k, process.env[k]);

  process.env.ANTIGRAVITY_HOME = env.root;
  process.env.ANTIGRAVITY_APP_DATA_DIR = env.paths.appDataDir;
  process.env.PLUGIN_DATA = env.paths.pluginDataDir;
  process.env.HOME = env.root;
  process.env.USERPROFILE = env.root;
  process.env.AGY_CLI_BIN = env.acpScriptPath;
  process.env.AGY_ACP_BIN = env.acpScriptPath;
  process.env.AGY_DISABLE_RUNTIME_MONITOR = '1';
  process.env.AGY_FAST_DIAGNOSTICS = '1';
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  for (const [k, v] of Object.entries(extra)) {
    process.env[k] = v;
  }

  t.after(async () => {
    for (const [k, v] of prev.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.rm(env.root, { recursive: true, force: true }).catch(() => undefined);
  });
}

test('Host Provisioning Diagnostics compares Windows/WSL2/Remote/Hyper-V/Docker cleanly', async (t) => {
  const env = await createIsolatedWorkerEnv();
  bindEnv(t, env);

  const engine = new AgyControlEngine({ extraWorkspaceDirs: env.paths.workspaceDirs, disableGatewayProxy: true });
  const diag = await engine.getHostProvisioningDiagnostics(true);

  assert.equal(diag.environments.length, 5);
  assert.deepEqual(
    diag.environments.map((e) => e.id),
    ['windows-local-user', 'wsl2-linux', 'remote-peer', 'hyperv-vm', 'docker-or-vm'],
  );
  assert.equal(diag.environments[0].recommended, true);
  assert.ok(diag.environments[0].estimatedIdleRamMb < diag.environments[1].estimatedIdleRamMb);
  assert.ok(diag.linuxCliManifestUrl.includes('linux_amd64.json'));
  assert.ok(diag.environments[1].officialSupportNote.includes('antigravity.google'));

  const cmdRes = await executeCommand(engine, 'worker-diagnostics');
  assert.equal(cmdRes.ok, true);
  assert.equal(cmdRes.fields.length, 5);
});

test('Worker Gateway Process enforces loopback bind, 403 coordinator guard, headless CLI execution, and secret blocklist', async (t) => {
  const env = await createIsolatedWorkerEnv();
  bindEnv(t, env, {
    AGY_WORKER_MODE: '1',
    AGY_WORKER_ROLE: 'worker',
  });

  const workerToken = 'worker-secret-role-token-123456';
  // Deliberately pass non-loopback host='0.0.0.0' while AGY_WORKER_ROLE=worker -> must force 127.0.0.1!
  const gw = await startGatewayServer({
    host: '0.0.0.0',
    port: 0,
    token: workerToken,
  });
  t.after(async () => {
    await gw.close();
  });

  const addr = gw.server.address();
  assert.ok(addr && typeof addr !== 'string');
  assert.equal(addr.address, '127.0.0.1', 'Worker-role Gateway MUST bind strictly to loopback 127.0.0.1');

  const base = `http://127.0.0.1:${addr.port}`;
  const authHdr = { Authorization: `Bearer ${workerToken}`, 'Content-Type': 'application/json' };

  // Coordinator/admin endpoints MUST return 403 on Worker-role Gateways
  for (const [method, urlPath] of [
    ['GET', '/api/v1/workers'],
    ['POST', '/api/v1/workers/provision'],
    ['PATCH', '/api/v1/integrations/gateway'],
    ['DELETE', '/api/v1/runtimes/some-id'],
    ['POST', '/api/v1/tools/app_provision_worker'],
  ] as const) {
    const r = await fetch(`${base}${urlPath}`, { method, headers: authHdr, body: method === 'GET' || method === 'DELETE' ? undefined : '{}' });
    assert.equal(r.status, 403, `${method} ${urlPath} must return 403 Forbidden on Worker Gateway`);
  }

  // Self-worker headless identity, telemetry, model prompt, and headless conversation list must work WITHOUT GUI LS
  const idRes = await fetch(`${base}/api/v1/runtime/identity`, { headers: authHdr });
  assert.equal(idRes.status, 200);
  const identity = (await idRes.json()) as { hasValidAuth: boolean; userTierName: string };
  assert.equal(identity.hasValidAuth, true);
  assert.equal(identity.userTierName, 'Google AI Pro');

  const telRes = await fetch(`${base}/api/v1/worker/telemetry`, { headers: authHdr });
  assert.equal(telRes.status, 200);
  const tel = (await telRes.json()) as { workerVersion: string; versionCompatible: boolean; memoryRssBytes: number };
  assert.equal(tel.workerVersion, APP_VERSION);
  assert.equal(tel.versionCompatible, true);
  assert.ok(tel.memoryRssBytes > 0);

  const verRes = await fetch(`${base}/api/v1/worker/verify-model`, {
    method: 'POST',
    headers: authHdr,
    body: JSON.stringify({ prompt: 'Reply OK' }),
  });
  assert.equal(verRes.status, 200);
  const modelRes = (await verRes.json()) as { ok: boolean; responsePreview: string; source: string };
  assert.equal(modelRes.ok, true);
  assert.equal(modelRes.source, 'agy-cli');
  assert.equal(modelRes.responsePreview, 'OK');

  const convRes = await fetch(`${base}/api/v1/conversations`, { headers: authHdr });
  assert.equal(convRes.status, 200);
  const convData = (await convRes.json()) as { conversations: Array<{ id: string; title: string }> };
  assert.equal(convData.conversations.length, 1);
  assert.equal(convData.conversations[0].id, '11111111-2222-3333-4444-555555555555');

  // Verify readFilePreview blocks worker-secrets.json and workers-registry.json
  const secPath = path.join(env.paths.pluginDataDir, 'accounts', 'worker-secrets.json');
  const regPath = path.join(env.paths.pluginDataDir, 'accounts', 'workers-registry.json');
  await fs.mkdir(path.dirname(secPath), { recursive: true });
  await fs.writeFile(secPath, '{"tokens":{"wrk":"secret"}}', 'utf8');
  await fs.writeFile(regPath, '{"workers":[]}', 'utf8');
  await assert.rejects(() => gw.engine.readFilePreview(secPath), /protected settings\/secrets/);
  await assert.rejects(() => gw.engine.readFilePreview(regPath), /protected settings\/secrets/);
});

test('Automatic Provisioner generates non-plaintext setup scripts, enforces 3-gate verification, task protection, lazy-start, expiry isolation & cleanup', async (t) => {
  const env = await createIsolatedWorkerEnv();
  bindEnv(t, env);

  const coord = await startGatewayServer({ host: '127.0.0.1', port: 0, token: 'coord-secret-token' });
  t.after(async () => {
    await coord.close();
  });

  // 1. Provision windows-local-user plan -> must bind 127.0.0.1, mask token, never store OS password
  const winPlan = await coord.engine.provisionWorker({
    alias: 'WinLocal Worker B',
    envType: 'windows-local-user',
    targetOsUser: 'agy_worker_b',
    autoStartAtBoot: true,
  });
  assert.equal(winPlan.bindHost, '127.0.0.1');
  assert.ok(winPlan.port >= 3101 && winPlan.port <= 3199);
  assert.equal(winPlan.supportsAutoSwitch, false);
  assert.equal(winPlan.lifecycleState, 'awaiting_admin_approval');
  assert.ok(winPlan.plan?.scriptPath);
  const setupScript = await fs.readFile(winPlan.plan!.scriptPath!, 'utf8');
  assert.ok(setupScript.startsWith('\uFEFF'), 'setup-worker.ps1 must include UTF-8 BOM for PowerShell 5.1');
  assert.match(setupScript, /Read-Host .* -AsSecureString/);
  assert.match(setupScript, /New-RandomWorkerPassword/);
  assert.match(setupScript, /0x8007052e/);
  assert.match(setupScript, /icacls/);
  assert.match(setupScript, /Register-ScheduledTask/);
  assert.match(setupScript, /launch-worker\.cmd/);
  assert.match(setupScript, /worker\.log/);
  assert.match(setupScript, /AGY_WORKER_ROLE=worker/);
  assert.match(setupScript, /AGY_CONTROL_APP_HTML/);
  assert.match(setupScript, /shared-dist/);
  assert.match(setupScript, /gateway\.json/);
  assert.ok(
    !/New-Item[^\r\n]*AppData\\Local\\agy\\bin/i.test(setupScript),
    'Must not pre-create C:\\Users\\<worker>\\AppData\\Local\\agy\\bin before first profile logon',
  );
  if (process.platform === 'win32') {
    const parseErrors = await new Promise<string>((resolve, reject) => {
      const ps = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$errors = $null; $null = [System.Management.Automation.Language.Parser]::ParseFile('${winPlan.plan!.scriptPath!.replace(/'/g, "''")}', [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { ($errors | ForEach-Object { $_.Message }) -join '; ' } else { 'OK' }`,
        ],
        { windowsHide: true },
      );
      let out = '';
      ps.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
      ps.on('error', reject);
      ps.on('close', () => resolve(out.trim()));
    });
    assert.equal(parseErrors, 'OK', `setup-worker.ps1 PowerShell parse errors: ${parseErrors}`);
  }
  await fs.rm(winPlan.plan!.scriptPath!, { force: true }).catch(() => undefined);
  await coord.engine.removeManagedWorker(winPlan.workerId);

  // 1b. Provision wsl2-distro plan -> turnkey setup-wsl.sh & clean cleanup
  const wslPlan = await coord.engine.provisionWorker({
    alias: 'WSL2 Ubuntu B',
    envType: 'wsl2-distro',
    targetDistroOrHost: 'Ubuntu-24.04',
  });
  const wslShPath = path.join(wslPlan.dataDir, 'setup-wsl.sh');
  const wslSh = await fs.readFile(wslShPath, 'utf8');
  assert.match(wslSh, /antigravity\.google\/cli\/install\.sh/);
  assert.match(wslSh, /AGY_WORKER_ROLE=worker/);
  assert.match(wslSh, /AGY_CONTROL_APP_HTML/);
  assert.match(wslSh, /chmod 600/);
  await coord.engine.removeManagedWorker(wslPlan.workerId);

  // 2. Peer Worker with SAME OS user + host -> MUST FAIL 3-gate isolation verification!
  const sharedPeerState: MockFullWorkerState = {
    osUser: os.userInfo().username,
    hostname: os.hostname(),
    email: 'shared@gmail.com',
    tier: 'Google AI Pro',
    hasValidAuth: true,
    authExpired: false,
    tokenRefreshState: 'valid',
    modelOk: true,
    modelResponse: 'OK',
    runningCount: 0,
    offline: false,
    authStatus: 'completed',
    authUrl: null,
  };
  const sharedPeer = await startMockWorkerPeer('tok-shared', sharedPeerState);
  t.after(async () => {
    await sharedPeer.close();
  });
  const sharedWrk = await coord.engine.provisionWorker({
    alias: 'Same-User Collision',
    envType: 'remote-peer',
    targetDistroOrHost: sharedPeer.url,
    peerToken: 'tok-shared',
  });
  const sharedRes = await coord.engine.verifyWorkerAndRegister(sharedWrk.workerId);
  assert.equal(sharedRes.worker.isolationVerified, false);
  assert.equal(sharedRes.worker.supportsAutoSwitch, false, 'Shared OS user@host must NEVER get supportsAutoSwitch=true');
  assert.ok(sharedRes.runtime);
  const blockedSwitch = await coord.engine.switchActiveRuntime(sharedRes.runtime!.runtimeId);
  assert.equal(blockedSwitch.ok, false);
  await coord.engine.removeManagedWorker(sharedWrk.workerId);

  // 3. Truly Isolated Worker -> fail model call first, then pass all 3 gates + lazy start + task protection + expiry isolation
  const peerBState: MockFullWorkerState = {
    osUser: 'agy_worker_b',
    hostname: 'isolated-wsl2-node',
    email: 'account.b@gmail.com',
    tier: 'Google AI Ultra',
    hasValidAuth: true,
    authExpired: false,
    tokenRefreshState: 'valid',
    modelOk: false,
    modelResponse: 'OK',
    runningCount: 0,
    offline: false,
    authStatus: 'idle',
    authUrl: null,
  };
  const peerB = await startMockWorkerPeer('tok-peer-b', peerBState);
  t.after(async () => {
    await peerB.close();
  });

  const wrkB = await coord.engine.provisionWorker({
    alias: 'Account B WSL2',
    envType: 'remote-peer',
    targetDistroOrHost: peerB.url,
    peerToken: 'tok-peer-b',
    expectedEmail: 'account.b@gmail.com',
    autoStartAtBoot: false,
    lazyStart: true,
  });

  // Official OAuth start check
  const authStart = await coord.engine.startWorkerAuth(wrkB.workerId);
  assert.equal(authStart.status, 'awaiting_user_login');
  assert.ok(authStart.authUrl?.includes('accounts.google.com'));

  // Fail Gate 3 (modelOk=false) -> auto-switch must stay disabled
  const failVerify = await coord.engine.verifyWorkerAndRegister(wrkB.workerId);
  assert.equal(failVerify.worker.authVerified, true);
  assert.equal(failVerify.worker.isolationVerified, true);
  assert.equal(failVerify.worker.modelCallVerified, false);
  assert.equal(failVerify.worker.supportsAutoSwitch, false);

  // Pass Gate 3 (modelOk=true) -> all 3 gates pass, certified!
  peerBState.modelOk = true;
  const okVerify = await coord.engine.verifyWorkerAndRegister(wrkB.workerId);
  assert.equal(okVerify.worker.authVerified, true);
  assert.equal(okVerify.worker.isolationVerified, true);
  assert.equal(okVerify.worker.modelCallVerified, true);
  assert.equal(okVerify.worker.supportsAutoSwitch, true);
  assert.ok(okVerify.runtime?.runtimeId);

  // Stop protection while conversation is running
  peerBState.runningCount = 2;
  await coord.engine.runtimeBroker.probeRuntime(okVerify.runtime!.runtimeId, { silent: true });
  await assert.rejects(
    () => coord.engine.stopManagedWorker(wrkB.workerId, { force: false }),
    /진행 중인 작업 보호/,
  );

  // Force stop -> verify stopped, then Lazy-Start wake automatically on switchActiveRuntime!
  const stopped = await coord.engine.stopManagedWorker(wrkB.workerId, { force: true });
  assert.equal(stopped.lifecycleState, 'stopped');

  const switchReport = await coord.engine.switchActiveRuntime(okVerify.runtime!.runtimeId);
  assert.equal(switchReport.ok, true, `Expected lazy-start switch ok, got ${switchReport.errorCode}: ${switchReport.errorMessage}`);
  assert.equal(switchReport.targetEmail, 'account.b@gmail.com');

  // Verify `workers` chat command reports accurate telemetry
  const cmdWorkers = await executeCommand(coord.engine, 'workers');
  assert.equal(cmdWorkers.ok, true);
  assert.match(cmdWorkers.summary, /관리형 Worker 1개/);

  // Simulate expiry on Worker B -> reconcileWorkers marks ONLY Worker B reauth_required without affecting local primary!
  peerBState.tokenRefreshState = 'reauth_required';
  const events: string[] = [];
  coord.engine.onEvent((ev) => events.push(ev.type));
  await coord.engine.workerLifecycle.reconcileWorkers();
  const afterSnap = await coord.engine.getWorkersSnapshot(false);
  const expiredB = afterSnap.workers.find((w) => w.workerId === wrkB.workerId);
  assert.equal(expiredB?.lifecycleState, 'reauth_required');
  assert.equal(expiredB?.supportsAutoSwitch, false);
  assert.ok(events.includes('worker.reauth_required'));

  // Remove cleanly
  const rm = await coord.engine.removeManagedWorker(wrkB.workerId);
  assert.equal(rm.removedWorkerId, wrkB.workerId);
  const finalSnap = await coord.engine.getWorkersSnapshot(false);
  assert.equal(finalSnap.workers.length, 0);
});

test('Live Host Non-Destructive Headless CLI Check (agy --version / acp --stdio / usage)', async () => {
  const paths = await new AgyControlEngine({ disableGatewayProxy: true }).getPaths();
  const cli = await resolveAgyCliBinary(paths);
  if (!cli) {
    // Host does not have global agy CLI installed in CI environment — skip gracefully
    return;
  }

  const ver = await new Promise<string>((resolve) => {
    const child = spawn(cli, ['--version'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString('utf8');
    });
    child.on('close', () => resolve(out.trim()));
    const timer = setTimeout(() => {
      child.kill();
      resolve(out.trim());
    }, 45_000);
    timer.unref();
  });
  assert.ok(ver.length > 0, 'Installed agy CLI must return version non-destructively');
});
