import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { AntigravityPaths } from '../src/server/paths.js';
import {
  deleteHook,
  deleteMcpServer,
  deleteSkill,
  getCustomizationsInventory,
  saveHook,
  saveMcpServer,
  saveRule,
  saveSkill,
  toggleHook,
  toggleMcpServer,
} from '../src/server/services/customizations.js';
import {
  deleteAutomation,
  listAutomations,
  saveAutomation,
} from '../src/server/services/automations.js';
import {
  deleteTemplate,
  listTemplates,
  saveTemplate,
} from '../src/server/services/templates.js';
import { AntigravityApiClient } from '../src/server/antigravity-api.js';
import { AgyControlEngine } from '../src/core/engine.js';
import { startGatewayServer } from '../src/gateway/http-server.js';
import { AgyControlClient } from '../src/sdk/client.js';
import {
  formatExternalUrl,
  getOrCreateGatewayConfig,
  maskSecretUrl,
  rotateGatewayToken,
  saveStoredWebhook,
  toWebhookSummary,
  updateGatewayNetworkConfig,
} from '../src/integrations/store.js';
import { getExternalTunnelStatus } from '../src/integrations/tunnel.js';
import { formatWebhookPayload } from '../src/integrations/webhook-dispatcher.js';
import { DiscordBotAdapter } from '../src/integrations/discord-bot.js';
import {
  getAccountQuota,
  parseAgyUsageOutput,
  saveStatusLineQuota,
} from '../src/server/services/quota.js';
import {
  compareSemver,
  parseGitHubReleasePayload,
} from '../src/shared/version.js';
import {
  getConversationTranscript,
  listLocalBrainSessions,
} from '../src/server/services/conversations.js';
import type { AgyEvent } from '../src/shared/types.js';

async function makeTempPaths(): Promise<{
  root: string;
  paths: AntigravityPaths;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-control-test-'));
  const geminiDir = path.join(root, '.gemini');
  const configDir = path.join(geminiDir, 'config');
  const appDataDir = path.join(geminiDir, 'antigravity');
  const pluginDataDir = path.join(appDataDir, 'plugin_data', 'agy-control');
  const wsDir = path.join(root, 'workspace');
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.mkdir(wsDir, { recursive: true });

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
  };
}

test('MCP Server exposes UI resource, entrypoints, and core tools via stdio', async () => {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: 'node',
    args: ['dist/server.mjs'],
    cwd: process.cwd(),
  });

  await client.connect(transport);
  try {
    const toolsRes = await client.listTools();
    const openManager = toolsRes.tools.find((t) => t.name === 'open_manager');
    assert.ok(openManager, 'open_manager tool should be registered');
    const meta = openManager._meta as Record<string, unknown>;
    assert.equal(
      (meta?.ui as { resourceUri?: string })?.resourceUri,
      'ui://agy-control/app.html',
    );
    const agyUi = meta?.['com.google.antigravity/ui'] as {
      entrypoints?: Array<{ type: string }>;
    };
    const types = (agyUi?.entrypoints ?? []).map((e) => e.type);
    assert.deepEqual(types.sort(), ['aux_pane', 'global']);

    const resourcesRes = await client.listResources();
    const uiRes = resourcesRes.resources.find(
      (r) => r.uri === 'ui://agy-control/app.html',
    );
    assert.ok(uiRes, 'UI resource should be listed');
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');

    const readRes = await client.readResource({
      uri: 'ui://agy-control/app.html',
    });
    assert.equal(readRes.contents.length, 1);
    const content = readRes.contents[0] as { text?: string; mimeType?: string };
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.ok(content.text && content.text.includes('<div id="root">'));
    assert.ok(Buffer.byteLength(content.text, 'utf8') < 10 * 1024 * 1024);

    for (const toolName of [
      'open_manager',
      'get_system_overview',
      'list_customizations',
      'get_orchestration_data',
      'get_projects_and_settings',
    ]) {
      const res = await client.callTool({ name: toolName, arguments: {} });
      assert.ok(!res.isError, `${toolName} should succeed`);
      assert.ok(res.structuredContent, `${toolName} returns structuredContent`);
    }
  } finally {
    await client.close();
  }
});

test('Customizations CRUD masks MCP secrets and preserves unrelated fields', async () => {
  const { root, paths } = await makeTempPaths();
  try {
    const api = new AntigravityApiClient();

    await fs.writeFile(
      path.join(paths.configDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          secretServer: {
            command: 'node',
            args: ['secret.mjs'],
            env: { API_SECRET_TOKEN: 'super-secret-value-never-leak' },
          },
          remoteSecret: {
            url: 'https://mcp.example.com/mcp',
            headers: { Authorization: 'Bearer secret-bearer-123' },
          },
        },
      }),
      'utf8',
    );

    const savedSkill = await saveSkill(paths, {
      scope: 'global',
      id: 'sample-skill',
      description: 'Test skill description',
      body: '# Sample\n\nSteps here.',
    });
    assert.ok(savedSkill.filePath.endsWith('SKILL.md'));

    const savedRule = await saveRule(paths, {
      scope: 'workspace',
      workspaceDir: paths.workspaceDirs[0],
      fileName: 'team-rule.md',
      content: '# Team Rule\n\nAlways test.\n',
    });
    assert.ok(savedRule.sizeBytes > 0);

    await saveHook(paths, {
      scope: 'global',
      hookName: 'audit-hook',
      event: 'PostToolUse',
      matcher: 'run_command',
      command: 'node ./audit.mjs',
      timeout: 10,
    });

    await saveMcpServer(paths, {
      name: 'addedServer',
      transport: 'stdio',
      command: 'python',
      args: ['-m', 'server'],
    });

    const inv = await getCustomizationsInventory(api, paths);
    assert.equal(inv.skills.filter((s) => s.id === 'sample-skill').length, 1);
    assert.equal(inv.rules.filter((r) => r.name === 'team-rule.md').length, 1);
    assert.equal(inv.hooks.filter((h) => h.name === 'audit-hook').length, 1);
    assert.equal(inv.mcpServers.length, 3);

    const serialized = JSON.stringify(inv);
    assert.ok(!serialized.includes('super-secret-value-never-leak'));
    assert.ok(!serialized.includes('secret-bearer-123'));
    const secretSrv = inv.mcpServers.find((m) => m.name === 'secretServer');
    assert.deepEqual(secretSrv?.envKeys, ['API_SECRET_TOKEN']);

    const hookFile = path.join(paths.configDir, 'hooks.json');
    await toggleHook(paths, {
      filePath: hookFile,
      hookName: 'audit-hook',
      enabled: false,
    });
    await deleteHook(paths, { filePath: hookFile, hookName: 'audit-hook' });
    await toggleMcpServer(paths, { name: 'addedServer', disabled: true });
    await deleteMcpServer(paths, 'addedServer');
    await deleteSkill(paths, savedSkill.filePath);

    const invAfter = await getCustomizationsInventory(api, paths);
    assert.equal(invAfter.skills.length, 0);
    assert.equal(invAfter.hooks.length, 0);
    assert.equal(invAfter.mcpServers.length, 2);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Automations & Prompt Templates CRUD work cleanly', async () => {
  const { root, paths } = await makeTempPaths();
  try {
    const saved = await saveAutomation(paths, {
      id: 'nightly-check',
      displayName: 'Nightly Check',
      description: 'Checks workspace every night',
      cron: '0 22 * * *',
      prompt: 'Run tests and summarize.',
      reuseConversation: true,
      accessGrants: ['command(npm test)'],
    });
    assert.ok(saved.filePath.endsWith('sidecar.json'));

    const list1 = await listAutomations(paths);
    assert.equal(list1.length, 1);
    assert.equal(list1[0].displayName, 'Nightly Check');
    assert.equal(list1[0].reuseConversation, true);
    assert.ok(list1[0].cron?.includes('0 22 * * *'));

    await deleteAutomation(paths, 'nightly-check');
    const list2 = await listAutomations(paths);
    assert.equal(list2.length, 0);

    const initialTpls = await listTemplates(paths);
    assert.ok(initialTpls.length >= 3);
    const afterAdd = await saveTemplate(paths, {
      id: 'custom-tpl',
      name: 'My Template',
      category: 'Ops',
      model: 'pro',
      tags: ['ops'],
      prompt: 'Check health.',
    });
    assert.ok(afterAdd.some((t) => t.id === 'custom-tpl'));
    const afterDel = await deleteTemplate(paths, 'custom-tpl');
    assert.ok(!afterDel.some((t) => t.id === 'custom-tpl'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('HTTP Gateway, Client SDK, SSE events, Streamable MCP, and Command Router work end-to-end', async () => {
  const { root, paths } = await makeTempPaths();
  class IsolatedEngine extends AgyControlEngine {
    override async getPaths() {
      return paths;
    }
  }
  const engine = new IsolatedEngine();
  const gw = await startGatewayServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    token: 'test-gateway-token-123456',
  });

  try {
    // 1. Unauthenticated request must return 401
    const unauth = await fetch(`${gw.baseUrl}/api/v1/overview`);
    assert.equal(unauth.status, 401);

    // 2. Public health returns ok without leaking internals
    const healthRes = await fetch(`${gw.baseUrl}/api/v1/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean };
    assert.equal(healthJson.ok, true);

    // 3. SDK REST queries + Command Router
    const sdk = new AgyControlClient({
      baseUrl: gw.baseUrl,
      token: gw.token,
    });
    const ov = await sdk.getOverview();
    assert.equal(ov.counts.projects, 0);

    const cmdRes = await sdk.executeCommand('!agy status', 'test-sdk');
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.command, 'status');
    assert.ok(cmdRes.discordEmbed.title.includes('Antigravity'));

    // 4. SSE real-time event stream receives events emitted by engine
    const receivedEvents: AgyEvent[] = [];
    const unsubscribe = sdk.subscribeEvents((ev) => {
      receivedEvents.push(ev);
    });
    await new Promise((r) => setTimeout(r, 150));

    await engine.saveSkill(
      {
        scope: 'global',
        id: 'sse-test-skill',
        description: 'Triggered via test',
        body: '# SSE Test',
      },
      'test',
    );
    await new Promise((r) => setTimeout(r, 200));
    unsubscribe();

    assert.ok(
      receivedEvents.some((e) => e.type === 'skill.saved'),
      'SSE stream should deliver skill.saved event',
    );

    // 5. Streamable HTTP MCP (/mcp) responds to tools/list
    const mcpRes = await fetch(`${gw.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gw.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpText = await mcpRes.text();
    assert.ok(mcpText.includes('open_manager'));
  } finally {
    await gw.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Discord webhook formatting, secret URL masking, and bot allowlist behave safely', async () => {
  const { root, paths } = await makeTempPaths();
  try {
    const secretWebhookUrl =
      'https://discord.com/api/webhooks/1234567890/super-secret-webhook-token-xyz';
    assert.ok(!maskSecretUrl(secretWebhookUrl).includes('super-secret-webhook-token'));

    const stored = await saveStoredWebhook(paths, {
      name: 'Discord Ops',
      platform: 'discord',
      url: secretWebhookUrl,
      events: ['test.ping'],
      secret: 'hmac-secret',
    });
    const summary = toWebhookSummary(stored[0]);
    assert.ok(!JSON.stringify(summary).includes('super-secret-webhook-token'));
    assert.equal(summary.hasSecret, true);

    const payload = formatWebhookPayload(stored[0], {
      id: 'ev-1',
      type: 'test.ping',
      timestamp: '2026-12-05T06:00:00.000Z',
      source: 'test',
      summary: 'Ping OK',
      payload: { env: 'local' },
    }) as { username: string; embeds: Array<{ title: string }> };

    assert.equal(payload.username, 'AGY Control');
    assert.equal(payload.embeds[0].title, '[test.ping]');

    const bot = new DiscordBotAdapter({
      botToken: 'dummy',
      executor: {
        executeCommand: async (c) => ({
          ok: true,
          command: c,
          title: 'OK',
          summary: 'OK',
          fields: [],
          discordEmbed: { title: 'OK', description: 'OK', color: 0 },
        }),
      },
      allowedUserIds: ['user-allowed'],
      allowedChannelIds: ['chan-allowed'],
    });

    assert.equal(bot.isAuthorized('user-allowed', 'chan-allowed'), true);
    assert.equal(bot.isAuthorized('user-stranger', 'chan-allowed'), false);
    assert.equal(bot.isAuthorized('user-allowed', 'chan-other'), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('MCP engine transparently proxies conversations via Gateway and falls back to local brain sessions', async () => {
  const { root, paths } = await makeTempPaths();
  const sampleBrainDir = path.join(
    paths.appDataDir,
    'brain',
    '11111111-2222-3333-4444-555555555555',
  );
  await fs.mkdir(sampleBrainDir, { recursive: true });
  await fs.writeFile(path.join(sampleBrainDir, 'task.md'), '# Sample Task\n', 'utf8');

  class UnconfiguredEngine extends AgyControlEngine {
    constructor() {
      super({ api: new AntigravityApiClient() });
      // Force api.isConfigured() to false regardless of test shell env
      this.api.getConnectionInfo = () => ({
        address: null,
        csrfToken: null,
        addressConfigured: false,
        csrfConfigured: false,
      });
    }
    override async getPaths() {
      return paths;
    }
  }

  // 1. Offline fallback: returns localSessions from brain/
  const offlineEngine = new UnconfiguredEngine();
  const offlineRes = await offlineEngine.listConversations();
  assert.equal(offlineRes.lsConnected, false);
  assert.equal(offlineRes.localSessions?.length, 1);
  assert.deepEqual(offlineRes.localSessions?.[0].artifactFiles, ['task.md']);

  // 2. Gateway-backed proxy fallback when Gateway is alive
  class MockGatewayEngine extends AgyControlEngine {
    override async getPaths() {
      return paths;
    }
    override async listConversations() {
      return {
        lsConnected: true,
        conversations: [
          {
            id: 'conv-proxied-1',
            title: 'Proxied Session',
            summary: 'Live via Gateway',
            runState: 'RUN_STATE_IDLE',
            createTime: '2026-12-05T00:00:00Z',
            updateTime: '2026-12-05T00:00:00Z',
            projectId: '',
            projectName: null,
            environmentId: '',
            parentConversationId: '',
            rootConversationId: '',
            tags: ['proxy'],
            archived: false,
            pinned: true,
            starred: false,
            conversationGroupId: '',
            artifactFiles: [],
          },
        ],
      };
    }
  }

  const gwEngine = new MockGatewayEngine();
  const gw = await startGatewayServer({
    engine: gwEngine,
    host: '127.0.0.1',
    port: 0,
    token: 'proxy-test-token-1234',
  });
  try {
    // Write gateway.json matching the running test gateway
    await fs.mkdir(paths.pluginDataDir, { recursive: true });
    await fs.writeFile(
      path.join(paths.pluginDataDir, 'gateway.json'),
      JSON.stringify({
        host: gw.host,
        port: gw.port,
        token: gw.token,
        corsOrigin: '*',
      }),
      'utf8',
    );

    const proxiedRes = await offlineEngine.listConversations();
    assert.equal(proxiedRes.lsConnected, true);
    assert.equal(proxiedRes.viaGateway, true);
    assert.equal(proxiedRes.conversations[0].id, 'conv-proxied-1');
  } finally {
    await gw.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Conversation transcript parser resolves full text, agentapi messages, and exposes Gateway endpoint', async () => {
  const { root, paths } = await makeTempPaths();
  const cid = '22222222-3333-4444-5555-666666666666';
  const logsDir = path.join(
    paths.appDataDir,
    'brain',
    cid,
    '.system_generated',
    'logs',
  );
  await fs.mkdir(logsDir, { recursive: true });

  const compactLines = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-05T08:00:00Z',
      content:
        '<USER_REQUEST>\n첫 번째 질문입니다.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-05T08:00:05Z',
      model: 'gemini-4-hydrogen-xhigh',
      thinking: 'Checking files.',
      tool_calls: [{ name: 'read_file', args: { Path: 'a.ts' } }],
      content: 'truncated...',
      truncated_fields: ['content'],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-05T08:01:00Z',
      content:
        '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-05T08:01:00Z sender=discord priority=MESSAGE_PRIORITY_HIGH content=후속 질문입니다.\n</SYSTEM_MESSAGE>',
    }),
  ];
  await fs.writeFile(
    path.join(logsDir, 'transcript.jsonl'),
    compactLines.join('\n') + '\n',
    'utf8',
  );

  await fs.writeFile(
    path.join(logsDir, 'transcript_full.jsonl'),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-05T08:00:05Z',
      model: 'gemini-4-hydrogen-xhigh',
      thinking: 'Checking files.',
      tool_calls: [{ name: 'read_file', args: { Path: 'a.ts' } }],
      content: '전체 응답 본문입니다.',
    }) + '\n',
    'utf8',
  );

  class TranscriptEngine extends AgyControlEngine {
    override async getPaths() {
      return paths;
    }
  }
  const engine = new TranscriptEngine({ api: new AntigravityApiClient() });
  engine.api.getConnectionInfo = () => ({
    address: null,
    csrfToken: null,
    addressConfigured: false,
    csrfConfigured: false,
  });

  const gw = await startGatewayServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    token: 'transcript-test-token-1234',
  });

  const prevBin = process.env.AGY_CLI_BIN;
  process.env.AGY_CLI_BIN = 'none';

  try {
    const sdk = new AgyControlClient({ baseUrl: gw.baseUrl, token: gw.token });
    const transcript = await sdk.getConversationTranscript(cid, 50);
    assert.equal(transcript.hasTranscriptFile, true);
    assert.equal(transcript.turns.length, 3);
    assert.equal(transcript.turns[0].role, 'user');
    assert.equal(transcript.turns[0].text, '첫 번째 질문입니다.');
    assert.equal(transcript.turns[1].role, 'assistant');
    assert.equal(transcript.turns[1].text, '전체 응답 본문입니다.');
    assert.equal(transcript.turns[1].toolCalls?.[0].name, 'read_file');
    assert.equal(transcript.turns[2].role, 'user');
    assert.equal(transcript.turns[2].externalSender, 'discord');
    assert.equal(transcript.turns[2].text, '후속 질문입니다.');

    const replyHelp = await sdk.executeCommand('reply', 'test');
    assert.equal(replyHelp.ok, false);
    assert.equal(replyHelp.command, 'reply');
  } finally {
    await gw.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Usage monitoring aggregates token metrics, model shares, storage, SSE snapshot, and Discord command', async () => {
  const { root, paths } = await makeTempPaths();
  const cid1 = 'aaaa1111-2222-3333-4444-555555555555';
  const cid2 = 'bbbb1111-2222-3333-4444-555555555555';

  const logs1 = path.join(paths.appDataDir, 'brain', cid1, '.system_generated', 'logs');
  const logs2 = path.join(paths.appDataDir, 'brain', cid2, '.system_generated', 'logs');
  const convDir = path.join(paths.appDataDir, 'conversations');
  await fs.mkdir(logs1, { recursive: true });
  await fs.mkdir(logs2, { recursive: true });
  await fs.mkdir(convDir, { recursive: true });

  await fs.writeFile(path.join(convDir, `${cid1}.db`), Buffer.alloc(4096));

  const todayIso = new Date().toISOString();
  const oldIso = '2020-01-01T00:00:00Z';

  await fs.writeFile(
    path.join(logs1, 'transcript.jsonl'),
    [
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: todayIso,
        model: 'gemini-4-hydrogen-xhigh',
        input_tokens: 1000,
        cache_read_tokens: 9000,
        output_tokens: 500,
        tool_calls: [{ name: 'run_command' }, { name: 'read_file' }],
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: oldIso,
        model: 'gemini-3.5-flash-lite',
        input_tokens: 200,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  await fs.writeFile(
    path.join(logs2, 'transcript.jsonl'),
    JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      created_at: todayIso,
      model: 'gemini-4-hydrogen-xhigh',
      input_tokens: 500,
      cache_read_tokens: 1500,
      output_tokens: 250,
      tool_calls: [{ name: 'run_command' }],
    }) + '\n',
    'utf8',
  );

  class UsageEngine extends AgyControlEngine {
    override async getPaths() {
      return paths;
    }
  }
  const engine = new UsageEngine({ api: new AntigravityApiClient() });
  engine.api.getConnectionInfo = () => ({
    address: null,
    csrfToken: null,
    addressConfigured: false,
    csrfConfigured: false,
  });

  const gw = await startGatewayServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    token: 'usage-test-token-1234',
  });

  const prevBin = process.env.AGY_CLI_BIN;
  process.env.AGY_CLI_BIN = 'none';

  try {
    const sdk = new AgyControlClient({ baseUrl: gw.baseUrl, token: gw.token });

    const allUsage = await sdk.getUsageMetrics('all');
    assert.equal(allUsage.sessionsScanned, 2);
    assert.equal(allUsage.totals.turns, 3);
    assert.equal(allUsage.totals.inputTokens, 1700);
    assert.equal(allUsage.totals.cacheReadTokens, 10500);
    assert.equal(allUsage.totals.outputTokens, 850);
    assert.equal(allUsage.totals.totalTokens, 13050);
    assert.equal(allUsage.totals.toolCalls, 3);
    assert.equal(allUsage.byModel.length, 2);
    assert.equal(allUsage.byModel[0].model, 'gemini-4-hydrogen-xhigh');
    assert.equal(allUsage.topTools[0].name, 'run_command');
    assert.equal(allUsage.topTools[0].count, 2);
    assert.equal(allUsage.storage.conversationsDbBytes, 4096);
    assert.equal(allUsage.topConversations[0].conversationId, cid1);

    const todayUsage = await sdk.getUsageMetrics('today');
    assert.equal(todayUsage.totals.turns, 2);
    assert.equal(todayUsage.totals.totalTokens, 12750);

    const cmdRes = await sdk.executeCommand('!agy usage today', 'test');
    assert.equal(cmdRes.ok, true);
    assert.equal(cmdRes.command, 'usage');
    assert.ok(cmdRes.discordEmbed.title.includes('today'));

    const events: AgyEvent[] = [];
    const unsub = sdk.subscribeEvents((ev) => events.push(ev));
    await new Promise((r) => setTimeout(r, 150));

    const snapRes = await fetch(`${gw.baseUrl}/api/v1/usage/snapshot`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${gw.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ range: 'today' }),
    });
    assert.equal(snapRes.status, 200);
    await new Promise((r) => setTimeout(r, 200));
    unsub();

    assert.ok(events.some((e) => e.type === 'usage.snapshot'));
  } finally {
    if (prevBin === undefined) {
      delete process.env.AGY_CLI_BIN;
    } else {
      process.env.AGY_CLI_BIN = prevBin;
    }
    await gw.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Account remaining quota parser, cache, statusLine ingestion, Gateway SDK, and !agy quota command', async () => {
  const { root, paths } = await makeTempPaths();
  const future5h = new Date(Date.now() + 2 * 3600_000).toISOString();
  const futureWeekly = new Date(Date.now() + 5 * 86_400_000).toISOString();
  const sampleCliJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'Within each group, models share a weekly limit and a 5-hour limit.',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Hydrogen',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                description: 'You have used some of your weekly limit.',
                window: 'weekly',
                remaining_fraction: 0.297997,
                reset_time: futureWeekly,
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                description: 'You have used some of your 5-hour limit.',
                window: '5h',
                remaining_fraction: 0.399058,
                reset_time: future5h,
              },
            ],
          },
        ],
      },
    },
  });

  const parsed = parseAgyUsageOutput(sampleCliJson);
  assert.equal(parsed.groups.length, 1);
  assert.equal(parsed.groups[0].buckets[0].remainingPercent, 29.8);
  assert.equal(parsed.groups[0].buckets[1].remainingPercent, 39.9);

  // Write dummy executable marker so resolveAgyCliBinary works hermetically
  const fakeBin = path.join(root, process.platform === 'win32' ? 'agy.exe' : 'agy');
  await fs.writeFile(fakeBin, 'stub', 'utf8');
  const prevBin = process.env.AGY_CLI_BIN;
  process.env.AGY_CLI_BIN = fakeBin;

  try {
    const first = await getAccountQuota(paths, {
      forceRefresh: true,
      runCliUsage: async () => sampleCliJson,
    });
    assert.equal(first.available, true);
    assert.equal(first.source, 'agy-cli');
    assert.equal(first.groups[0].buckets[0].remainingPercent, 29.8);

    // Second call hits warm 60s cache without invoking runner
    const cached = await getAccountQuota(paths, {
      forceRefresh: false,
      runCliUsage: async () => {
        throw new Error('Should not invoke CLI while cache is warm');
      },
    });
    assert.equal(cached.available, true);
    assert.equal(cached.source, 'cache');
    assert.equal(cached.stale, false);

    class QuotaEngine extends AgyControlEngine {
      override async getPaths() {
        return paths;
      }
      override async getAccountQuota(forceRefresh = false) {
        return getAccountQuota(paths, {
          forceRefresh,
          runCliUsage: async () => sampleCliJson,
        });
      }
    }

    const engine = new QuotaEngine({ api: new AntigravityApiClient() });
    engine.api.getConnectionInfo = () => ({
      address: null,
      csrfToken: null,
      addressConfigured: false,
      csrfConfigured: false,
    });

    const gw = await startGatewayServer({
      engine,
      host: '127.0.0.1',
      port: 0,
      token: 'quota-test-token-1234',
    });

    try {
      const sdk = new AgyControlClient({ baseUrl: gw.baseUrl, token: gw.token });

      // Ingest statusLine payload with plan_tier
      const slRes = await fetch(`${gw.baseUrl}/api/v1/quota/statusline`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${gw.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          plan_tier: 'Pro',
          quota: {
            'gemini-weekly': {
              remaining_fraction: 0.298,
              reset_time: futureWeekly,
            },
          },
        }),
      });
      assert.equal(slRes.status, 200);
      await saveStatusLineQuota(paths, {
        plan_tier: 'Pro',
        quota: {
          'gemini-weekly': { remaining_fraction: 0.298, reset_time: futureWeekly },
        },
      });

      const sdkQuota = await sdk.getAccountQuota(false);
      assert.equal(sdkQuota.available, true);
      assert.equal(sdkQuota.planTier, 'Pro');
      assert.equal(sdkQuota.groups[0].buckets[1].remainingPercent, 39.9);

      const cmdRes = await sdk.executeCommand('!agy quota', 'test');
      assert.equal(cmdRes.ok, true);
      assert.equal(cmdRes.command, 'quota');
      assert.ok(cmdRes.summary.includes('29.8%'));
      assert.ok(cmdRes.summary.includes('39.9%'));
      assert.equal(cmdRes.discordEmbed.title, 'Antigravity 실시간 남은 할당량');
    } finally {
      await gw.close();
    }
  } finally {
    if (prevBin === undefined) {
      delete process.env.AGY_CLI_BIN;
    } else {
      process.env.AGY_CLI_BIN = prevBin;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Dedicated standalone app hosting, manifest, tool dispatcher, and scoped file preview', async () => {
  const { root, paths } = await makeTempPaths();
  const prevHtml = process.env.AGY_CONTROL_APP_HTML;
  const fakeHtml = path.join(root, 'index.html');
  await fs.writeFile(
    fakeHtml,
    '<!doctype html><html><head><title>AGY Control</title></head><body><div id="root"></div></body></html>',
    'utf8',
  );
  process.env.AGY_CONTROL_APP_HTML = fakeHtml;

  const sampleRule = path.join(paths.configDir, 'rules', 'sample.md');
  await fs.mkdir(path.dirname(sampleRule), { recursive: true });
  await fs.writeFile(sampleRule, '# Sample Rule\nAlways verify.', 'utf8');

  class StandaloneTestEngine extends AgyControlEngine {
    override async getPaths() {
      return paths;
    }
  }

  const engine = new StandaloneTestEngine({ api: new AntigravityApiClient() });
  engine.api.getConnectionInfo = () => ({
    address: null,
    csrfToken: null,
    addressConfigured: false,
    csrfConfigured: false,
  });

  const secretToken = 'standalone-secret-token-xyz';
  const gw = await startGatewayServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    token: secretToken,
  });

  try {
    // 1. Public shell renders without embedding secret token
    const htmlRes = await fetch(`${gw.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes('/manifest.webmanifest'));
    assert.ok(htmlText.includes('/icon.svg'));
    assert.ok(!htmlText.includes(secretToken));

    const manifestRes = await fetch(`${gw.baseUrl}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    const manifestJson = (await manifestRes.json()) as { display: string };
    assert.equal(manifestJson.display, 'standalone');

    const iconRes = await fetch(`${gw.baseUrl}/icon.svg`);
    assert.equal(iconRes.status, 200);
    assert.ok((await iconRes.text()).includes('<svg'));

    // 2. Unified MCP tool dispatch requires Bearer auth
    const unauth = await fetch(`${gw.baseUrl}/api/v1/tools/get_system_overview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauth.status, 401);

    const overviewRes = await fetch(
      `${gw.baseUrl}/api/v1/tools/get_system_overview`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretToken}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
    );
    assert.equal(overviewRes.status, 200);
    const overviewPayload = (await overviewRes.json()) as {
      structuredContent?: { counts?: { rules?: number } };
    };
    assert.equal(overviewPayload.structuredContent?.counts?.rules, 1);

    // 3. Scoped file preview allows ~/.gemini rule and rejects protected gateway.json
    const allowedFileRes = await fetch(
      `${gw.baseUrl}/api/v1/tools/app_read_file_preview`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ filePath: sampleRule }),
      },
    );
    assert.equal(allowedFileRes.status, 200);
    const filePayload = (await allowedFileRes.json()) as {
      structuredContent?: { content?: string };
    };
    assert.ok(filePayload.structuredContent?.content?.includes('# Sample Rule'));

    const blockedFileRes = await fetch(
      `${gw.baseUrl}/api/v1/tools/app_read_file_preview`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          filePath: path.join(paths.pluginDataDir, 'gateway.json'),
        }),
      },
    );
    assert.equal(blockedFileRes.status, 400);

    // 3b. Image preview returns base64 dataUrl & /api/v1/files/raw streams exact binary PNG
    const samplePngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const samplePngPath = path.join(paths.appDataDir, 'brain', 'demo-conv', 'scratch', 'shot.png');
    await fs.mkdir(path.dirname(samplePngPath), { recursive: true });
    await fs.writeFile(samplePngPath, samplePngBytes);

    const imgPreviewRes = await fetch(
      `${gw.baseUrl}/api/v1/tools/app_read_file_preview`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secretToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          filePath: 'scratch/shot.png',
          conversationId: 'demo-conv',
        }),
      },
    );
    assert.equal(imgPreviewRes.status, 200);
    const imgPreviewPayload = (await imgPreviewRes.json()) as {
      structuredContent?: { kind?: string; mimeType?: string; dataUrl?: string };
    };
    assert.equal(imgPreviewPayload.structuredContent?.kind, 'image');
    assert.equal(imgPreviewPayload.structuredContent?.mimeType, 'image/png');
    assert.ok(
      imgPreviewPayload.structuredContent?.dataUrl?.startsWith('data:image/png;base64,'),
    );

    const rawPngRes = await fetch(
      `${gw.baseUrl}/api/v1/files/raw?path=${encodeURIComponent('scratch/shot.png')}&conversationId=demo-conv`,
      {
        headers: { Authorization: `Bearer ${secretToken}` },
      },
    );
    assert.equal(rawPngRes.status, 200);
    assert.equal(rawPngRes.headers.get('content-type'), 'image/png');
    const fetchedBuf = Buffer.from(await rawPngRes.arrayBuffer());
    assert.equal(Buffer.compare(fetchedBuf, samplePngBytes), 0);

    const blockedRawRes = await fetch(
      `${gw.baseUrl}/api/v1/files/raw?path=${encodeURIComponent(path.join(paths.pluginDataDir, 'gateway.json'))}`,
      {
        headers: { Authorization: `Bearer ${secretToken}` },
      },
    );
    assert.equal(blockedRawRes.status, 400);

    // 3c. Image-only USER_INPUT transcript turn & mediaFiles are preserved cleanly
    const txDir = path.join(paths.appDataDir, 'brain', 'demo-conv', '.system_generated', 'logs');
    await fs.mkdir(txDir, { recursive: true });
    await fs.writeFile(
      path.join(txDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: new Date().toISOString(),
        content: '<USER_REQUEST>\n\n</USER_REQUEST>',
        media: [{ mime_type: 'image/png', uri: samplePngPath }],
      })}\n`,
      'utf8',
    );
    const txRes = await fetch(
      `${gw.baseUrl}/api/v1/conversations/demo-conv/transcript`,
      { headers: { Authorization: `Bearer ${secretToken}` } },
    );
    assert.equal(txRes.status, 200);
    const txJson = (await txRes.json()) as {
      turns: Array<{ role: string; media?: Array<{ uri: string; mimeType: string }> }>;
      mediaFiles?: string[];
    };
    assert.equal(txJson.turns.length, 1);
    assert.equal(txJson.turns[0].media?.[0]?.mimeType, 'image/png');
    assert.ok(txJson.mediaFiles?.includes('scratch/shot.png'));

    // 4. External network metadata & security headers
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');

    const netPatch = await fetch(`${gw.baseUrl}/api/v1/integrations/gateway`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${secretToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        host: '0.0.0.0',
        port: 3000,
        externalPort: 967,
        externalHost: 'home.example.com',
      }),
    });
    assert.equal(netPatch.status, 200);
    const patchedJson = (await netPatch.json()) as {
      externalUrl: string;
      externalPort: number;
      port: number;
    };
    assert.equal(patchedJson.port, 3000);
    assert.equal(patchedJson.externalPort, 967);
    assert.equal(patchedJson.externalUrl, 'http://home.example.com:967');

    // 5. Auth rate-limiting triggers HTTP 429 after 20 invalid token attempts
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${gw.baseUrl}/api/v1/overview`, {
        headers: { Authorization: 'Bearer invalid-token' },
      });
      assert.equal(r.status, 401);
    }
    const throttled = await fetch(`${gw.baseUrl}/api/v1/overview`, {
      headers: { Authorization: 'Bearer invalid-token' },
    });
    assert.equal(throttled.status, 429);

    // 6. Semver comparison & GitHub Releases auto-update metadata parser
    assert.equal(compareSemver('1.0.1', '1.0.0'), 1);
    assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
    assert.equal(compareSemver('1.0.0', '1.2.0'), -1);

    const parsedUpdate = parseGitHubReleasePayload(
      {
        tag_name: 'v1.2.0',
        name: 'AGY Control v1.2.0',
        body: 'Automatic Worker Provisioner & Lifecycle Manager',
        html_url: 'https://github.com/Jump2540/agy-control/releases/tag/v1.2.0',
        assets: [
          {
            name: 'AGY-Control-v1.2.0.apk',
            size: 3500000,
            browser_download_url:
              'https://github.com/Jump2540/agy-control/releases/download/v1.2.0/AGY-Control-v1.2.0.apk',
          },
        ],
      },
      { repo: 'Jump2540/agy-control', currentVersion: '1.0.0' },
    );
    assert.equal(parsedUpdate.updateAvailable, true);
    assert.equal(parsedUpdate.latestVersion, '1.2.0');
    assert.equal(parsedUpdate.apkAsset?.name, 'AGY-Control-v1.2.0.apk');
  } finally {
    if (prevHtml === undefined) {
      delete process.env.AGY_CONTROL_APP_HTML;
    } else {
      process.env.AGY_CONTROL_APP_HTML = prevHtml;
    }
    await gw.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Live task steps and focus extraction parses update_steps, update_focus, transcript_full fallback, and task.md', async () => {
  const { root, paths } = await makeTempPaths();
  try {
    const cid1 = '11111111-1111-1111-1111-111111111111';
    const logs1 = path.join(paths.appDataDir, 'brain', cid1, '.system_generated', 'logs');
    await fs.mkdir(logs1, { recursive: true });

    const step1 = {
      step_index: 1,
      type: 'USER_INPUT',
      created_at: '2026-12-05T12:00:00Z',
      content: '<USER_REQUEST>\nBuild live steps view\n</USER_REQUEST>',
    };
    const step2Compact = {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-05T12:01:00Z',
      content: 'Working on steps...',
      truncated_fields: ['tool_calls'],
      tool_calls: [{ name: 'update_focus', args: { focus: '"Working..."' } }],
    };
    const step2Full = {
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-05T12:01:00Z',
      content: 'Working on steps...',
      tool_calls: [
        { name: 'update_focus', args: { focus: '"Inspecting transcript format"' } },
        {
          name: 'update_steps',
          args: {
            steps: JSON.stringify([
              { title: 'Exhaustive interface and runtime investigation', status: 'in_progress' },
              { title: 'Design multi-mode account manager and FSM', status: 'pending' },
              { title: 'Build frontend UI', status: 'done' },
            ]),
          },
        },
      ],
    };

    await fs.writeFile(
      path.join(logs1, 'transcript.jsonl'),
      [JSON.stringify(step1), JSON.stringify(step2Compact)].join('\n') + '\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(logs1, 'transcript_full.jsonl'),
      [JSON.stringify(step1), JSON.stringify(step2Full)].join('\n') + '\n',
      'utf8',
    );

    const api = new AntigravityApiClient('', '');
    const tr1 = await getConversationTranscript(api, paths, cid1);
    assert.ok(tr1.liveTask, 'Should extract liveTask from transcript');
    assert.equal(tr1.liveTask.source, 'update_steps');
    assert.equal(tr1.liveTask.focus, 'Inspecting transcript format');
    assert.equal(tr1.liveTask.steps.length, 3);
    assert.equal(tr1.liveTask.steps[0].status, 'in_progress');
    assert.equal(tr1.liveTask.steps[1].status, 'pending');
    assert.equal(tr1.liveTask.steps[2].status, 'done');

    // task.md fallback when no update_steps exists
    const cid2 = '22222222-2222-2222-2222-222222222222';
    const brain2 = path.join(paths.appDataDir, 'brain', cid2);
    await fs.mkdir(brain2, { recursive: true });
    await fs.writeFile(
      path.join(brain2, 'task.md'),
      ['- [x] Setup schema', '- [/] Build UI checklist', '- [ ] Verify live'].join('\n'),
      'utf8',
    );

    const sessions = await listLocalBrainSessions(paths);
    const s2 = sessions.find((s) => s.id === cid2);
    assert.ok(s2?.liveTask, 'Local session should parse task.md checklist');
    assert.equal(s2.liveTask.source, 'task_md');
    assert.equal(s2.liveTask.steps.length, 3);
    assert.equal(s2.liveTask.steps[1].status, 'in_progress');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Gateway exposes fast auth check, batched bootstrap, keep-alive tuning, and SSE Last-Event-ID replay', async () => {
  const { root, paths } = await makeTempPaths();
  const prevDisableMonitor = process.env.AGY_DISABLE_RUNTIME_MONITOR;
  const prevCliBin = process.env.AGY_CLI_BIN;
  process.env.AGY_DISABLE_RUNTIME_MONITOR = '1';
  process.env.AGY_CLI_BIN = 'none';

  class IsolatedEngine extends AgyControlEngine {
    override async getPaths() {
      return paths;
    }
  }

  const api = new AntigravityApiClient();
  const engine = new IsolatedEngine({
    api,
    disableGatewayProxy: true,
  });
  const gw = await startGatewayServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    token: 'fast-conn-token-99',
  });

  try {
    // 1. Keep-alive tuning prevents premature 5s mobile socket drops
    assert.ok(
      gw.server.keepAliveTimeout >= 60_000,
      `keepAliveTimeout expected >= 60000, got ${gw.server.keepAliveTimeout}`,
    );
    assert.ok(gw.server.headersTimeout > gw.server.keepAliveTimeout);

    // 2. Fast auth check rejects invalid auth and passes authenticated requests
    const unauth = await fetch(`${gw.baseUrl}/api/v1/auth/check`);
    assert.equal(unauth.status, 401);

    const authRes = await fetch(`${gw.baseUrl}/api/v1/auth/check`, {
      headers: { Authorization: `Bearer ${gw.token}` },
    });
    assert.equal(authRes.status, 200);
    const authJson = (await authRes.json()) as {
      ok: boolean;
      authenticated: boolean;
      service: string;
      lsConnected: boolean;
      sseClients: number;
      lanOrigins: string[];
    };
    assert.equal(authJson.ok, true);
    assert.equal(authJson.authenticated, true);
    assert.equal(authJson.service, 'agy-control-gateway');
    assert.equal(typeof authJson.lsConnected, 'boolean');
    assert.equal(authJson.sseClients, 0);
    assert.ok(Array.isArray(authJson.lanOrigins) && authJson.lanOrigins.length >= 1);

    // 3. Single-round-trip bootstrap endpoint (supports gzip & returns all 6 sections)
    const bootRes = await fetch(`${gw.baseUrl}/api/v1/bootstrap`, {
      headers: {
        Authorization: `Bearer ${gw.token}`,
        'Accept-Encoding': 'gzip',
      },
    });
    assert.equal(bootRes.status, 200);
    const bootJson = (await bootRes.json()) as {
      timestamp: string;
      overview: { environment: { geminiDir: string } };
      projects: { projects: unknown[] };
      quota: { groups: unknown[] };
      allAccountsQuota: { accounts: unknown[] };
      conversations: { conversations: unknown[] };
      accounts: { accounts: unknown[] };
    };
    assert.equal(bootJson.overview.environment.geminiDir, paths.geminiDir);
    assert.ok(Array.isArray(bootJson.projects.projects));
    assert.ok(Array.isArray(bootJson.quota.groups));
    assert.ok(Array.isArray(bootJson.allAccountsQuota.accounts));
    assert.ok(Array.isArray(bootJson.conversations.conversations));
    assert.ok(Array.isArray(bootJson.accounts.accounts));

    // 4. SSE retry directive & Last-Event-ID replay after reconnect
    const ev1 = await engine.emitEvent('command.executed', 'test', 'first event');
    const ev2 = await engine.emitEvent('command.executed', 'test', 'missed while reconnecting');

    const sseAc = new AbortController();
    const sseRes = await fetch(`${gw.baseUrl}/api/v1/events`, {
      headers: {
        Authorization: `Bearer ${gw.token}`,
        Accept: 'text/event-stream',
        'Last-Event-ID': ev1.id,
      },
      signal: sseAc.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && !collected.includes(ev2.id)) {
      const { done, value } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    sseAc.abort();
    assert.ok(collected.includes('retry: 1500'), 'SSE should emit retry directive');
    assert.ok(collected.includes('event: connected'), 'SSE should emit connected event');
    assert.ok(collected.includes(ev2.id), 'SSE should replay missed event since Last-Event-ID');
    assert.ok(!collected.includes(ev1.id), 'SSE should not duplicate event already received');
  } finally {
    await engine.shutdownRuntimes();
    await gw.close();
    if (prevDisableMonitor === undefined) delete process.env.AGY_DISABLE_RUNTIME_MONITOR;
    else process.env.AGY_DISABLE_RUNTIME_MONITOR = prevDisableMonitor;
    if (prevCliBin === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prevCliBin;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Gateway supports live token rotation with grace period, SSE proactive push, and pairing link parsing', async () => {
  const { root, paths } = await makeTempPaths();
  const prevDisableMonitor = process.env.AGY_DISABLE_RUNTIME_MONITOR;
  const prevCliBin = process.env.AGY_CLI_BIN;
  process.env.AGY_DISABLE_RUNTIME_MONITOR = '1';
  process.env.AGY_CLI_BIN = 'none';

  class IsolatedEngine extends AgyControlEngine {
    override async getPaths() {
      return paths;
    }
  }

  const engine = new IsolatedEngine({
    api: new AntigravityApiClient(),
    disableGatewayProxy: true,
  });
  const gw = await startGatewayServer({
    engine,
    host: '127.0.0.1',
    port: 0,
  });

  try {
    const initialToken = gw.token;
    const baselineEv = await engine.emitEvent('command.executed', 'test', 'baseline');

    // Subscribe live SSE stream with initial token
    const sseAc = new AbortController();
    const sseRes = await fetch(`${gw.baseUrl}/api/v1/events`, {
      headers: {
        Authorization: `Bearer ${initialToken}`,
        Accept: 'text/event-stream',
      },
      signal: sseAc.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.body);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    // Read initial connected frame
    let sseBuf = '';
    for (let i = 0; i < 6 && !sseBuf.includes('event: connected'); i += 1) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
    }

    // Rotate token live without restarting gateway
    const rotated = await engine.rotateGatewayToken();
    assert.ok(rotated.token && rotated.token !== initialToken);

    // Expect live SSE push of gateway.token_rotated
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && !sseBuf.includes('gateway.token_rotated')) {
      const { done, value } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });
    }
    sseAc.abort();
    assert.ok(sseBuf.includes('gateway.token_rotated'));
    assert.ok(sseBuf.includes(rotated.token));

    // BOTH old token (within grace period) AND new token succeed immediately without restart
    const graceCheck = await fetch(`${gw.baseUrl}/api/v1/auth/check`, {
      headers: { Authorization: `Bearer ${initialToken}` },
    });
    assert.equal(graceCheck.status, 200);

    const newCheck = await fetch(`${gw.baseUrl}/api/v1/auth/check`, {
      headers: { Authorization: `Bearer ${rotated.token}` },
    });
    assert.equal(newCheck.status, 200);

    // Replay check during grace window delivers token_rotated event cleanly
    const replay = engine.getEventsSince(baselineEv.id);
    assert.ok(
      replay.some((e) => e.type === 'gateway.token_rotated' && e.payload?.token === rotated.token),
    );

    // Pairing link codec round-trip (app deep-link + web fragment + gateway.json)
    const { buildGatewayPairingLinks, parseGatewaySyncInput } = await import(
      '../src/ui/api.js'
    );
    const links = buildGatewayPairingLinks({
      primaryUrl: gw.baseUrl,
      endpoints: [gw.baseUrl, 'http://192.168.45.10:3000'],
      token: rotated.token,
    });
    assert.ok(links.appLink.startsWith('agycontrol://connect?p='));
    assert.ok(links.webLink.includes('#agy_sync='));

    const parsedApp = parseGatewaySyncInput(links.appLink);
    assert.equal(parsedApp?.token, rotated.token);
    assert.equal(parsedApp?.url, gw.baseUrl);
    assert.ok(parsedApp?.urls.includes('http://192.168.45.10:3000'));

    const parsedWeb = parseGatewaySyncInput(links.webLink);
    assert.equal(parsedWeb?.token, rotated.token);
    assert.equal(parsedWeb?.url, gw.baseUrl);

    const parsedJson = parseGatewaySyncInput(
      JSON.stringify({ host: '127.0.0.1', port: gw.port, token: rotated.token }),
    );
    assert.equal(parsedJson?.token, rotated.token);
    assert.equal(parsedJson?.url, gw.baseUrl);
  } finally {
    await engine.shutdownRuntimes();
    await gw.close();
    if (prevDisableMonitor === undefined) delete process.env.AGY_DISABLE_RUNTIME_MONITOR;
    else process.env.AGY_DISABLE_RUNTIME_MONITOR = prevDisableMonitor;
    if (prevCliBin === undefined) delete process.env.AGY_CLI_BIN;
    else process.env.AGY_CLI_BIN = prevCliBin;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Durable conversation message queue supports enqueue, reorder, edit, pause/resume, transcript sync, and auto-drain when idle', async () => {
  const { root, paths } = await makeTempPaths();
  const prevDisableMonitor = process.env.AGY_DISABLE_RUNTIME_MONITOR;
  process.env.AGY_DISABLE_RUNTIME_MONITOR = '1';

  let mockLsConfigured = false;
  let mockRunState = 'RUN_STATE_RUNNING';
  const sentPayloads: Array<{ conversationId: string; message: string; model?: string }> = [];

  class QueueTestEngine extends AgyControlEngine {
    override async getPaths() {
      return paths;
    }

    override async sendConversationMessage(
      input: {
        conversationId: string;
        message: string;
        model?: string;
        allowContinueFallback?: boolean;
        runtimeId?: string;
      },
    ) {
      sentPayloads.push({
        conversationId: input.conversationId,
        message: input.message,
        model: input.model,
      });
      return {
        ok: true,
        conversationId: input.conversationId,
        mode: 'agentapi' as const,
      };
    }
  }

  const fakeApi = new AntigravityApiClient();
  fakeApi.isConfigured = () => mockLsConfigured;
  fakeApi.getConnectionInfo = () => ({
    address: mockLsConfigured ? 'http://127.0.0.1:49999' : null,
    csrfToken: mockLsConfigured ? 'csrf-test' : null,
    addressConfigured: mockLsConfigured,
    csrfConfigured: mockLsConfigured,
  });
  fakeApi.callConversationService = (async <T>(
    method: string,
    body: Record<string, unknown>,
  ) => {
    if (method === 'GetConversation') {
      return {
        id: String(body.conversationId || ''),
        metadata: { projectId: 'proj-1' },
        state: { summary: 'Queue Test', runState: mockRunState },
        annotations: { title: 'Queue Test' },
      } as T;
    }
    throw new Error(`Unexpected callConversationService: ${method}`);
  }) as AntigravityApiClient['callConversationService'];

  const engine = new QueueTestEngine({
    api: fakeApi,
    disableGatewayProxy: true,
  });
  // Override drain target so drainConversationQueue hits mocked dispatch cleanly without spawning agentapi binary
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (engine as any).localSendConversationMessage = async (input: {
    conversationId: string;
    message: string;
    model?: string;
  }) => {
    sentPayloads.push({
      conversationId: input.conversationId,
      message: input.message,
      model: input.model,
    });
    return {
      ok: true,
      conversationId: input.conversationId,
      mode: 'agentapi' as const,
    };
  };

  const cid = 'queue-conv-001';
  const txDir = path.join(paths.appDataDir, 'brain', cid, '.system_generated', 'logs');
  await fs.mkdir(txDir, { recursive: true });
  await fs.writeFile(
    path.join(txDir, 'transcript.jsonl'),
    `${JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      created_at: new Date().toISOString(),
      content: '<USER_REQUEST>\n첫 요청 진행 중\n</USER_REQUEST>',
    })}\n`,
    'utf8',
  );

  const token = 'queue-test-token-123';
  const gw = await startGatewayServer({
    engine,
    host: '127.0.0.1',
    port: 0,
    token,
  });

  try {
    // 1. Enqueue 2 messages via REST while LS is running/offline
    mockLsConfigured = true;
    mockRunState = 'RUN_STATE_RUNNING';

    const enq1 = await fetch(`${gw.baseUrl}/api/v1/conversations/${cid}/queue`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: '첫 번째 후속 작업',
        model: 'flash',
        mode: 'agent',
      }),
    });
    assert.equal(enq1.status, 201);
    const body1 = (await enq1.json()) as {
      item: { id: string };
      queue: { items: Array<{ id: string; message: string; status: string }> };
    };
    assert.equal(body1.queue.items.length, 1);

    const enq2 = await fetch(`${gw.baseUrl}/api/v1/conversations/${cid}/queue`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        message: '두 번째 우선 작업',
        model: 'pro',
        mode: 'plan',
      }),
    });
    assert.equal(enq2.status, 201);
    const body2 = (await enq2.json()) as {
      item: { id: string };
      queue: { items: Array<{ id: string; message: string }> };
    };
    assert.equal(body2.queue.items.length, 2);
    // Still RUN_STATE_RUNNING -> nothing auto-sent yet
    assert.equal(sentPayloads.length, 0);

    // 2. Reorder #2 to top + edit #2 text
    const moveRes = await fetch(`${gw.baseUrl}/api/v1/conversations/${cid}/queue`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        action: 'move',
        itemId: body2.item.id,
        direction: 'top',
      }),
    });
    assert.equal(moveRes.status, 200);
    const moved = (await moveRes.json()) as {
      queue: { items: Array<{ id: string; message: string }> };
    };
    assert.equal(moved.queue.items[0].id, body2.item.id);

    const editRes = await fetch(`${gw.baseUrl}/api/v1/conversations/${cid}/queue`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        action: 'edit',
        itemId: body2.item.id,
        message: '수정된 최우선 작업',
      }),
    });
    assert.equal(editRes.status, 200);

    // 3. Pause blocks auto-drain even when IDLE
    await fetch(`${gw.baseUrl}/api/v1/conversations/${cid}/queue`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'pause' }),
    });
    mockRunState = 'RUN_STATE_IDLE';
    const pausedDrain = await engine.drainConversationQueue(cid);
    assert.equal(pausedDrain.queue.paused, true);
    assert.equal(pausedDrain.queue.items.length, 2);
    assert.equal(sentPayloads.length, 0);

    // 4. Resume drains head item cleanly into conversation & syncs transcript
    const resumeRes = await fetch(`${gw.baseUrl}/api/v1/conversations/${cid}/queue`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'resume' }),
    });
    assert.equal(resumeRes.status, 200);
    for (let i = 0; i < 20 && sentPayloads.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 40));
    }

    assert.equal(sentPayloads.length, 1);
    assert.equal(sentPayloads[0].message, '수정된 최우선 작업');
    assert.equal(sentPayloads[0].model, 'pro');

    const txRes = await fetch(
      `${gw.baseUrl}/api/v1/conversations/${cid}/transcript`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(txRes.status, 200);
    assert.equal(txRes.headers.get('cache-control'), 'no-store');
    const txJson = (await txRes.json()) as {
      messageQueue?: { items: Array<{ id: string; message: string }> };
    };
    assert.equal(txJson.messageQueue?.items.length, 1);
    assert.equal(txJson.messageQueue?.items[0].message, '첫 번째 후속 작업');

    // Keep conversation busy so remaining queue item stays queued during watcher & listing checks
    mockRunState = 'RUN_STATE_RUNNING';

    // 4b. Brain activity watcher detects disk transcript update and pushes live SSE conversation.updated
    await engine.startBrainActivityWatcher();
    const seenUpdated = new Promise<boolean>((resolve) => {
      const unsub = engine.onEvent((ev) => {
        if (
          ev.type === 'conversation.updated' &&
          ev.payload?.conversationId === cid &&
          ev.source === 'brain-watcher'
        ) {
          unsub();
          resolve(true);
        }
      });
      setTimeout(() => {
        unsub();
        resolve(false);
      }, 2500);
    });
    await fs.appendFile(
      path.join(txDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date().toISOString(),
        content: 'IDE 변경 자동 감지 완료',
      })}\n`,
      'utf8',
    );
    assert.equal(await seenUpdated, true);

    // 4c. Bootstrap snapshot & conversation listing include persisted queuedCount badge count
    const bootRes = await fetch(`${gw.baseUrl}/api/v1/bootstrap?fast=1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(bootRes.status, 200);
    const bootJson = (await bootRes.json()) as {
      conversations?: {
        localSessions?: Array<{ id: string; queuedCount?: number }>;
      };
    };
    assert.equal(
      bootJson.conversations?.localSessions?.find((s) => s.id === cid)?.queuedCount,
      1,
    );

    const prevConfigured = engine.api.isConfigured;
    engine.api.isConfigured = () => false;
    try {
      const listRes = await fetch(`${gw.baseUrl}/api/v1/conversations`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as {
        localSessions?: Array<{ id: string; queuedCount?: number }>;
      };
      const matchedSession = listJson.localSessions?.find(
        (s) => s.id === cid,
      );
      assert.equal(matchedSession?.queuedCount, 1);
    } finally {
      engine.api.isConfigured = prevConfigured;
    }

    // 4d. Mobile image attachment upload endpoint saves image and rejects unsupported MIME
    const seenAttachUpdated = new Promise<boolean>((resolve) => {
      const unsub = engine.onEvent((ev) => {
        if (
          ev.type === 'conversation.updated' &&
          ev.payload?.conversationId === cid &&
          ev.source === 'rest-api'
        ) {
          unsub();
          resolve(true);
        }
      });
      setTimeout(() => {
        unsub();
        resolve(false);
      }, 2000);
    });
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR42mP8z4AD/P//nwEOAA0vAf7V2hJmAAAAAElFTkSuQmCC';
    const upRes = await fetch(
      `${gw.baseUrl}/api/v1/conversations/${cid}/attachments`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fileName: 'mobile_shot.png',
          mimeType: 'image/png',
          dataBase64: pngBase64,
        }),
      },
    );
    assert.equal(upRes.status, 201);
    const upJson = (await upRes.json()) as {
      conversationId: string;
      filePath: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
    };
    assert.equal(upJson.conversationId, cid);
    assert.equal(upJson.mimeType, 'image/png');
    assert.ok(upJson.filePath.includes('.user_uploaded'));
    const diskBuf = await fs.readFile(upJson.filePath);
    assert.equal(diskBuf.length, upJson.sizeBytes);
    assert.equal(await seenAttachUpdated, true);

    const badUpRes = await fetch(
      `${gw.baseUrl}/api/v1/conversations/${cid}/attachments`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          fileName: 'bad.exe',
          mimeType: 'application/x-msdownload',
          dataBase64: 'AAAA',
        }),
      },
    );
    assert.equal(badUpRes.ok, false);

    // 4e. Brain watcher emits conversation.completed when assistant step finishes on disk (offline LS mode)
    const prevCfgCompleted = engine.api.isConfigured;
    engine.api.isConfigured = () => false;
    try {
      const seenCompleted = new Promise<{ ok: boolean; preview?: string }>(
        (resolve) => {
          const unsub = engine.onEvent((ev) => {
            if (
              ev.type === 'conversation.completed' &&
              ev.payload?.conversationId === cid
            ) {
              unsub();
              resolve({
                ok: true,
                preview:
                  typeof ev.payload?.preview === 'string'
                    ? ev.payload.preview
                    : undefined,
              });
            }
          });
          setTimeout(() => {
            unsub();
            resolve({ ok: false });
          }, 2500);
        },
      );
      await fs.appendFile(
        path.join(txDir, 'transcript.jsonl'),
        `${JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: new Date().toISOString(),
          content: '백그라운드 완료 알림 검증 응답',
        })}\n`,
        'utf8',
      );
      const completedEv = await seenCompleted;
      assert.equal(completedEv.ok, true);
      assert.ok(completedEv.preview?.includes('백그라운드 완료 알림 검증'));
    } finally {
      engine.api.isConfigured = prevCfgCompleted;
    }

    // 5. Delete remaining item
    const delRes = await fetch(
      `${gw.baseUrl}/api/v1/conversations/${cid}/queue/${body1.item.id}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      },
    );
    assert.equal(delRes.status, 200);
    const delJson = (await delRes.json()) as { queue: { items: unknown[] } };
    assert.equal(delJson.queue.items.length, 0);
  } finally {
    await engine.shutdownRuntimes();
    await gw.close();
    if (prevDisableMonitor === undefined) delete process.env.AGY_DISABLE_RUNTIME_MONITOR;
    else process.env.AGY_DISABLE_RUNTIME_MONITOR = prevDisableMonitor;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('External HTTPS tunnel URL formatting, grace-token persistence, and CORS headers behave cleanly', async () => {
  assert.equal(
    formatExternalUrl('https://agy-demo.ngrok-free.app/', 967),
    'https://agy-demo.ngrok-free.app',
  );
  assert.equal(
    formatExternalUrl('https://demo.trycloudflare.com', 967),
    'https://demo.trycloudflare.com',
  );
  assert.equal(
    formatExternalUrl('home.example.com', 967),
    'http://home.example.com:967',
  );
  assert.equal(
    formatExternalUrl('home.example.com:8443', 967),
    'http://home.example.com:8443',
  );

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-ext-url-'));
  const paths: AntigravityPaths = {
    homeDir: root,
    configDir: path.join(root, '.gemini', 'config'),
    antigravityConfigDir: path.join(root, '.gemini', 'config'),
    appDataDir: path.join(root, '.gemini', 'antigravity'),
    pluginDataDir: path.join(root, '.gemini', 'config', 'plugins', 'agy-control'),
  };
  await fs.mkdir(paths.pluginDataDir, { recursive: true });
  await fs.mkdir(path.join(paths.appDataDir, 'brain'), { recursive: true });

  const prevDisableMonitor = process.env.AGY_DISABLE_RUNTIME_MONITOR;
  process.env.AGY_DISABLE_RUNTIME_MONITOR = '1';

  class TestEngine extends AgyControlEngine {
    override async getPaths() {
      return paths;
    }
  }
  const engine = new TestEngine({ disableGatewayProxy: true });
  engine.api.isConfigured = () => false;

  const initial = await getOrCreateGatewayConfig(paths);
  const rotated = await rotateGatewayToken(paths);
  const reloaded = await getOrCreateGatewayConfig(paths);
  assert.equal(reloaded.previousToken, initial.token);
  assert.equal(reloaded.token, rotated.token);
  assert.ok(reloaded.previousTokenExpiresAt);

  await updateGatewayNetworkConfig(paths, {
    externalHost: 'https://tunnel-test.ngrok-free.app',
    externalPort: 967,
  });

  const gw = await startGatewayServer({ engine, host: '127.0.0.1', port: 0 });
  try {
    const authRes = await fetch(`${gw.baseUrl}/api/v1/auth/check`, {
      headers: {
        Authorization: `Bearer ${rotated.token}`,
        'ngrok-skip-browser-warning': '1',
      },
    });
    assert.equal(authRes.status, 200);
    const authBody = (await authRes.json()) as { externalUrl?: string | null };
    assert.equal(authBody.externalUrl, 'https://tunnel-test.ngrok-free.app');

    const tunnelStatus = await getExternalTunnelStatus(paths);
    assert.equal(tunnelStatus.running, false);
    assert.ok(Array.isArray(tunnelStatus.availableProviders));
  } finally {
    await engine.shutdownRuntimes();
    await gw.close();
    if (prevDisableMonitor === undefined) delete process.env.AGY_DISABLE_RUNTIME_MONITOR;
    else process.env.AGY_DISABLE_RUNTIME_MONITOR = prevDisableMonitor;
    await fs.rm(root, { recursive: true, force: true });
  }
});
