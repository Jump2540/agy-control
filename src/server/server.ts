import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AntigravityApiClient } from './antigravity-api.js';
import { pathExists } from './paths.js';
import { AgyControlEngine } from '../core/engine.js';
import { ALL_EVENT_TYPES } from '../integrations/store.js';
import { formatQuotaCompactSummary } from '../shared/quota-utils.js';

export const APP_URI = 'ui://agy-control/app.html';
export const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

function jsonResult<T extends object>(textSummary: string, data: T) {
  return {
    content: [{ type: 'text' as const, text: textSummary }],
    structuredContent: data as Record<string, unknown>,
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: `Error: ${message}` }],
    structuredContent: { error: message },
  };
}

export async function resolveUiHtmlPath(): Promise<string> {
  const override = process.env.AGY_CONTROL_APP_HTML?.trim();
  if (override && (await pathExists(override))) {
    return override;
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'ui/index.html'),
    path.resolve(here, '../ui/index.html'),
    path.resolve(here, '../../dist/ui/index.html'),
    path.resolve(process.cwd(), 'dist/ui/index.html'),
  ];
  for (const candidate of candidates) {
    if (await pathExists(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `AGY Control UI HTML bundle not found. Checked: ${candidates.join(', ')}`,
  );
}

export function createAgyControlServer(options?: {
  engine?: AgyControlEngine;
  api?: AntigravityApiClient;
  extraWorkspaceDirs?: string[];
}) {
  const engine =
    options?.engine ??
    new AgyControlEngine({
      api: options?.api,
      extraWorkspaceDirs: options?.extraWorkspaceDirs,
    });

  const server = new McpServer(
    {
      name: 'agy-control',
      version: '1.6.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  // 1. Register the MCP App UI Resource
  server.registerResource(
    'AGY Control Dashboard',
    APP_URI,
    {
      description: 'Interactive Antigravity management dashboard UI',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = await resolveUiHtmlPath();
      const html = await fs.readFile(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    },
  );

  // 2. Primary Entrypoint Tool (Side Panel + Full-Page Sidebar)
  server.registerTool(
    'open_manager',
    {
      title: 'AGY Control',
      description:
        'Open the Antigravity Control Center UI to manage conversations, skills, rules, plugins, hooks, MCP servers, scheduled automations, prompt templates, projects, and external integrations.',
      inputSchema: z.object({
        tab: z
          .enum([
            'overview',
            'accounts',
            'conversations',
            'usage',
            'customizations',
            'orchestration',
            'projects',
            'integrations',
          ])
          .optional()
          .describe('Initial dashboard tab to focus'),
        workspaceDir: z
          .string()
          .optional()
          .describe('Optional active workspace directory path'),
      }),
      _meta: {
        ui: { resourceUri: APP_URI },
        'ui/resourceUri': APP_URI,
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'AGY Control' },
            { type: 'global', title: 'AGY Control' },
          ],
        },
      },
    },
    async (args) => {
      try {
        const overview = await engine.getOverview(args?.workspaceDir);
        const initialTab = args?.tab ?? 'overview';
        const text = [
          `AGY Control Center ready (tab: ${initialTab})`,
          `- Language Server: ${overview.environment.lsConnected ? 'connected' : 'offline (filesystem management active)'}`,
          `- Projects: ${overview.counts.projects} | Skills: ${overview.counts.skills} | Rules: ${overview.counts.rules} | Plugins: ${overview.counts.pluginsEnabled}/${overview.counts.plugins}`,
          `- Hooks: ${overview.counts.hooks} | MCP Servers: ${overview.counts.mcpServers} | Automations: ${overview.counts.automationsEnabled}/${overview.counts.automations}`,
        ].join('\n');
        return jsonResult(text, { initialTab, overview });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 3. Model + App Read Tools
  server.registerTool(
    'get_system_overview',
    {
      title: 'Get System Overview',
      description:
        'Return Antigravity environment health, Language Server status, asset counts, and local storage usage.',
      inputSchema: z.object({
        workspaceDir: z.string().optional(),
        runtimeId: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const overview = await engine.getOverview(
          args?.workspaceDir,
          args?.runtimeId,
        );
        const text = `Overview: LS=${overview.environment.lsConnected ? 'connected' : 'disconnected'}, projects=${overview.counts.projects}, skills=${overview.counts.skills}, plugins=${overview.counts.plugins}, automations=${overview.counts.automations}`;
        return jsonResult(text, overview);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'list_conversations',
    {
      title: 'List Conversations',
      description:
        'List Antigravity conversations with run state, project mapping, annotations, and artifact files.',
      inputSchema: z.object({
        pageSize: z.number().int().min(1).max(100).optional(),
        pageToken: z.string().optional(),
        projectId: z.string().optional(),
        tags: z.array(z.string()).optional(),
        includeArchived: z.boolean().optional(),
        runtimeId: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const result = await engine.listConversations(args ?? {});
        const text = result.lsConnected
          ? `Found ${result.conversations.length} conversation(s).`
          : `Conversations API unavailable: ${result.error}`;
        return jsonResult(text, result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'list_customizations',
    {
      title: 'List Customizations',
      description:
        'Inventory all Antigravity skills, rules, plugins, lifecycle hooks, and MCP servers across global, plugin, and workspace scopes.',
      inputSchema: z.object({
        workspaceDir: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const inv = await engine.listCustomizations(args?.workspaceDir);
        const text = `Customizations: ${inv.skills.length} skills, ${inv.rules.length} rules, ${inv.plugins.length} plugins, ${inv.hooks.length} hooks, ${inv.mcpServers.length} MCP servers.`;
        return jsonResult(text, inv);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'get_orchestration_data',
    {
      title: 'Get Orchestration Data',
      description:
        'List scheduled automations/sidecars, custom subagents, and saved orchestration prompt templates.',
      inputSchema: z.object({
        workspaceDir: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const data = await engine.getOrchestrationData(args?.workspaceDir);
        const text = `Orchestration: ${data.automations.length} automations, ${data.agents.length} custom agents, ${data.templates.length} prompt templates (tz: ${data.localTimezone}).`;
        return jsonResult(text, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'get_projects_and_settings',
    {
      title: 'Get Projects & Settings',
      description:
        'List configured Antigravity projects, local folder health, global userSettings (read-only), and CLI settings.',
      inputSchema: z.object({}),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async () => {
      try {
        const data = await engine.getProjectsAndSettings();
        const text = `Projects: ${data.projects.length}. AutoExecution=${data.globalSettings.autoExecutionPolicy ?? 'default'}, Sandbox=${String(data.globalSettings.enableTerminalSandbox ?? 'default')}.`;
        return jsonResult(text, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'get_account_quota',
    {
      title: 'Get Account Remaining Quota',
      description:
        'Fetch real-time remaining Antigravity account quota percentages (5-hour and weekly windows) and reset timestamps via official Antigravity CLI (`agy usage --json`).',
      inputSchema: z.object({
        forceRefresh: z.boolean().optional(),
        runtimeId: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const data = await engine.getAccountQuota(
          Boolean(args?.forceRefresh),
          args?.runtimeId,
        );
        const text = formatQuotaCompactSummary(data);
        return jsonResult(text, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_get_all_accounts_quota',
    {
      title: 'Get All Accounts Remaining Quota',
      description:
        'Aggregate remaining 5-hour/weekly and model-level quotas across all registered accounts, active runtimes/workers, and browser profiles onto one summary screen.',
      inputSchema: z.object({
        refresh: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const data = await engine.getAllAccountsQuota({
          refresh: Boolean(args?.refresh),
        });
        const text = `All accounts quota: ${data.fetchedAccountsCount}/${data.totalAccounts} fetched (${data.liveAccountsCount} live). Best=${data.bestAccountKey ?? 'none'}`;
        return jsonResult(text, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_get_quota_failover',
    {
      title: 'Get Auto Quota Failover State',
      description:
        'Return automatic account quota failover policy, best recommended spare account/runtime, threshold state, and switch history.',
      inputSchema: z.object({
        refresh: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const snap = await engine.getQuotaFailoverSnapshot({
          evaluate: true,
          refresh: Boolean(args?.refresh),
        });
        return jsonResult(
          `Quota failover (${snap.policy.enabled ? 'ON' : 'OFF'}, threshold=${snap.policy.thresholdPercent}%): ${snap.statusNote}`,
          snap,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_update_quota_failover_policy',
    {
      title: 'Update Auto Quota Failover Policy',
      description:
        'Configure automatic account switching thresholds, metric preference, cooldown, quota-error retry, and Chrome fallback mode.',
      inputSchema: z.object({
        enabled: z.boolean().optional(),
        thresholdPercent: z.number().int().min(1).max(50).optional(),
        hysteresisMarginPercent: z.number().int().min(0).max(50).optional(),
        preferMetric: z.enum(['min_both', 'five_hour', 'weekly']).optional(),
        cooldownSeconds: z.number().int().min(10).max(3600).optional(),
        switchOnQuotaError: z.boolean().optional(),
        retryFailedMessageAfterSwitch: z.boolean().optional(),
        chromeFallbackMode: z.enum(['notify', 'launch_chrome', 'off']).optional(),
        autoWakeStoppedWorkers: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const snap = await engine.updateQuotaFailoverPolicy(args ?? {});
        return jsonResult(
          `Updated failover policy: enabled=${snap.policy.enabled}, threshold=${snap.policy.thresholdPercent}%, metric=${snap.policy.preferMetric}`,
          snap,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_execute_quota_failover',
    {
      title: 'Execute Quota Failover Switch',
      description:
        'Switch to the highest-quota spare account or isolated runtime immediately or upon quota shortage.',
      inputSchema: z.object({
        targetKey: z.string().optional(),
        force: z.boolean().optional(),
        reason: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const res = await engine.executeQuotaFailover({
          trigger: 'manual_failover',
          targetKey: args?.targetKey,
          force: args?.force ?? true,
          reason: args?.reason,
        });
        return jsonResult(res.message, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'get_usage_metrics',
    {
      title: 'Get Usage Metrics',
      description:
        'Analyze remaining Antigravity quota plus token usage by model and conversation, tool call frequencies, disk storage footprint, and host/process memory metrics.',
      inputSchema: z.object({
        range: z.enum(['all', 'today', '7d', '30d']).optional(),
        refreshQuota: z.boolean().optional(),
        runtimeId: z.string().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const data = await engine.getUsageMetrics(args?.range ?? 'all', {
          refreshQuota: Boolean(args?.refreshQuota),
          runtimeId: args?.runtimeId,
        });
        const quotaText = formatQuotaCompactSummary(data.quota);
        const text = `Quota: ${quotaText} | Usage (${data.range}): ${data.totals.turns} turns, ${data.totals.totalTokens} total tokens (cache hit ${data.totals.cacheHitRatio}%), ${data.totals.toolCalls} tool calls across ${data.sessionsScanned} sessions.`;
        return jsonResult(text, data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'get_accounts_status',
    {
      title: 'Get Accounts & Auth Status',
      description:
        'Inspect currently verified active Google Antigravity account, auth/keyring status, official CLI/ACP/LanguageServer auth capabilities, saved profiles, FSM switch state, and isolated runtimes.',
      inputSchema: z.object({
        verifyLive: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const snap = await engine.getAccountsSnapshot(args?.verifyLive !== false);
        const s = snap.activeSession;
        const text = `Active account: ${s.email ?? 'unauthenticated/unverified'} | Tier: ${s.userTierName ?? 'N/A'} | Auth: ${s.hasValidAuth ? 'valid' : s.expiredDetected ? 'expired' : 'none'} | FSM: ${snap.fsm.state} (step ${snap.fsm.currentStep}/15) | Profiles: ${snap.accounts.length} | Isolated runtimes: ${snap.isolatedRuntimes.length}`;
        return jsonResult(text, snap);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'list_runtimes',
    {
      title: 'List Verified Antigravity Runtimes',
      description:
        'List all registered Google OAuth peer runtimes and isolated API-Key/ADC runtimes managed by Runtime Broker, including activeRuntimeId, auto-switch eligibility, auth status, models, and architecture audit.',
      inputSchema: z.object({
        probeAll: z.boolean().optional(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const snap = await engine.getRuntimesSnapshot(Boolean(args?.probeAll));
        const active = snap.runtimes.find(
          (r) => r.runtimeId === snap.activeRuntimeId,
        );
        const text = `Active runtime: ${active?.alias ?? snap.activeRuntimeId} (${active?.verifiedEmail ?? 'unverified'}, autoSwitch=${active?.supportsAutoSwitch ?? false}) | Registered runtimes: ${snap.runtimes.length}`;
        return jsonResult(text, snap);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'switch_active_runtime',
    {
      title: 'Switch Active Verified Runtime',
      description:
        'Execute the 12-step automatic runtime switch to route new Antigravity requests to another already-authenticated runtime without logging out existing runtimes or interrupting bound running conversations.',
      inputSchema: z.object({
        targetRuntimeId: z.string(),
      }),
      _meta: { ui: { visibility: ['model', 'app'] } },
    },
    async (args) => {
      try {
        const report = await engine.switchActiveRuntime(args.targetRuntimeId);
        const text = report.ok
          ? `Switched active runtime -> ${report.targetRuntimeId} (${report.targetEmail ?? 'unverified'}) in ${report.durationMs}ms`
          : `Runtime switch failed (${report.errorCode}): ${report.errorMessage}`;
        return jsonResult(text, report);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // 4. App-Only Mutation & Integration Tools
  const APP_ONLY = { ui: { visibility: ['app'] as Array<'app' | 'model'> } };

  server.registerTool(
    'app_get_conversation',
    {
      description: 'Fetch a single conversation by ID',
      inputSchema: z.object({ conversationId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const conv = await engine.getConversation(args.conversationId);
        return jsonResult(`Loaded ${conv.id}`, conv);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_get_conversation_transcript',
    {
      description: 'Read structured chat turns and run state for a conversation',
      inputSchema: z.object({
        conversationId: z.string(),
        limit: z.number().int().min(10).max(400).optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.getConversationTranscript(
          args.conversationId,
          args.limit ?? 120,
        );
        return jsonResult(
          `Loaded ${res.turns.length} turns for ${res.conversationId}`,
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_send_conversation_message',
    {
      description: 'Send a user message or follow-up prompt into an existing conversation',
      inputSchema: z.object({
        conversationId: z.string(),
        message: z.string(),
        model: z.string().optional(),
        allowContinueFallback: z.boolean().optional(),
        runtimeId: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.sendConversationMessage(args, 'mcp-app');
        return jsonResult(
          res.ok
            ? `Sent message to ${res.newConversationId || res.conversationId}`
            : `Send failed: ${res.error}`,
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_get_message_queue',
    {
      description: 'Get the durable pending message queue for an Antigravity conversation',
      inputSchema: z.object({ conversationId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const queue = await engine.getMessageQueue(args.conversationId);
        return jsonResult(
          `Queue has ${queue.items.length} item(s) (paused=${queue.paused}).`,
          queue,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_enqueue_conversation_message',
    {
      description:
        'Add a message to a conversation durable FIFO queue so it sends automatically when the agent finishes its current turn',
      inputSchema: z.object({
        conversationId: z.string(),
        message: z.string(),
        displayText: z.string().optional(),
        model: z.string().optional(),
        mode: z.enum(['agent', 'plan', 'ask']).optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.enqueueConversationMessage(args, 'mcp-app');
        return jsonResult(
          `Enqueued message (${res.queue.items.length} item(s) in queue).`,
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_manage_message_queue',
    {
      description:
        'Reorder, edit, pause, resume, retry, remove, clear, or immediately dispatch items in a conversation message queue',
      inputSchema: z.object({
        conversationId: z.string(),
        action: z.enum([
          'remove',
          'clear',
          'pause',
          'resume',
          'move',
          'edit',
          'retry',
          'send_now',
        ]),
        itemId: z.string().optional(),
        direction: z.enum(['up', 'down', 'top', 'bottom']).optional(),
        message: z.string().optional(),
        displayText: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.manageMessageQueue(args, 'mcp-app');
        return jsonResult(
          `Queue updated (${args.action}, ${res.queue.items.length} remaining).`,
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_upload_conversation_image',
    {
      description: 'Upload a base64 image attachment into the conversation .user_uploaded folder',
      inputSchema: z.object({
        conversationId: z.string(),
        fileName: z.string().optional(),
        mimeType: z.string(),
        dataBase64: z.string(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const saved = await engine.saveConversationImageAttachment(args, 'mcp-app');
        return jsonResult(`Uploaded image ${saved.fileName} (${saved.sizeBytes} bytes)`, saved);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_create_conversation',
    {
      description: 'Create a new Antigravity conversation',
      inputSchema: z.object({
        title: z.string().optional(),
        model: z.string().optional(),
        tags: z.array(z.string()).optional(),
        projectId: z.string().optional(),
        prompt: z.string().optional(),
        runtimeId: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const conv = await engine.createConversation(args, 'mcp-app');
        return jsonResult(`Created conversation ${conv.id}`, conv);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_update_conversation',
    {
      description:
        'Update conversation annotations (title, pinned, starred, archived, tags)',
      inputSchema: z.object({
        conversationId: z.string(),
        title: z.string().optional(),
        archived: z.boolean().optional(),
        pinned: z.boolean().optional(),
        starred: z.boolean().optional(),
        tags: z.array(z.string()).optional(),
        conversationGroupId: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const conv = await engine.updateConversation(args, 'mcp-app');
        return jsonResult(`Updated conversation ${conv.id}`, conv);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_conversation',
    {
      description: 'Permanently delete a conversation',
      inputSchema: z.object({ conversationId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.deleteConversation(
          args.conversationId,
          'mcp-app',
        );
        return jsonResult(`Deleted conversation ${args.conversationId}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_dispatch_batch',
    {
      description: 'Launch multiple parallel agent conversations from a task list',
      inputSchema: z.object({
        tasks: z
          .array(
            z.object({
              title: z.string().optional(),
              model: z.string().optional(),
              tags: z.array(z.string()).optional(),
              projectId: z.string().optional(),
              prompt: z.string(),
            }),
          )
          .min(1)
          .max(10),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.dispatchBatch(args.tasks, 'mcp-app');
        const okCount = res.results.filter((r) => r.ok).length;
        return jsonResult(
          `Dispatched ${okCount}/${res.results.length} conversations.`,
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_save_skill',
    {
      description: 'Create or update a SKILL.md file',
      inputSchema: z.object({
        scope: z.enum(['global', 'workspace']),
        workspaceDir: z.string().optional(),
        id: z.string(),
        name: z.string().optional(),
        description: z.string(),
        disableModelInvocation: z.boolean().optional(),
        body: z.string(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.saveSkill(args, 'mcp-app');
        return jsonResult(`Saved skill at ${res.filePath}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_skill',
    {
      description: 'Delete a user or workspace skill directory',
      inputSchema: z.object({ filePath: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.deleteSkill(args.filePath, 'mcp-app');
        return jsonResult('Deleted skill', res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_save_rule',
    {
      description: 'Create or update a Markdown rule file',
      inputSchema: z.object({
        filePath: z.string().optional(),
        scope: z.enum(['global', 'workspace']),
        workspaceDir: z.string().optional(),
        fileName: z.string(),
        content: z.string(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.saveRule(args, 'mcp-app');
        return jsonResult(`Saved rule at ${res.filePath}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_save_hook',
    {
      description: 'Add or append a lifecycle hook entry in hooks.json',
      inputSchema: z.object({
        scope: z.enum(['global', 'workspace']),
        workspaceDir: z.string().optional(),
        hookName: z.string(),
        event: z.enum([
          'SessionStart',
          'PreToolUse',
          'PostToolUse',
          'PreInvocation',
          'PostInvocation',
          'Stop',
        ]),
        matcher: z.string().optional(),
        command: z.string(),
        timeout: z.number().int().min(1).max(300).optional(),
        enabled: z.boolean().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.saveHook(args, 'mcp-app');
        return jsonResult(`Saved hook in ${res.filePath}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_toggle_hook',
    {
      description: 'Enable or disable a hook in hooks.json',
      inputSchema: z.object({
        filePath: z.string(),
        hookName: z.string(),
        enabled: z.boolean(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.toggleHook(args, 'mcp-app');
        return jsonResult(`Hook ${args.hookName} enabled=${args.enabled}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_hook',
    {
      description: 'Delete a hook entry from hooks.json',
      inputSchema: z.object({
        filePath: z.string(),
        hookName: z.string(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.deleteHook(args, 'mcp-app');
        return jsonResult(`Deleted hook ${args.hookName}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_save_mcp_server',
    {
      description: 'Add or update a global MCP server in mcp_config.json',
      inputSchema: z.object({
        name: z.string(),
        transport: z.enum(['stdio', 'http']),
        command: z.string().optional(),
        args: z.array(z.string()).optional(),
        url: z.string().optional(),
        disabled: z.boolean().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.saveMcpServer(args, 'mcp-app');
        return jsonResult(`Saved MCP server ${args.name}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_toggle_mcp_server',
    {
      description: 'Enable or disable a server in global mcp_config.json',
      inputSchema: z.object({
        name: z.string(),
        disabled: z.boolean(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.toggleMcpServer(args, 'mcp-app');
        return jsonResult(
          `MCP server ${args.name} disabled=${args.disabled}`,
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_mcp_server',
    {
      description: 'Remove an MCP server from global mcp_config.json',
      inputSchema: z.object({ name: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.deleteMcpServer(args.name, 'mcp-app');
        return jsonResult(`Deleted MCP server ${args.name}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_refresh_mcp_server',
    {
      description: 'Restart/refresh an MCP server via LanguageServerService',
      inputSchema: z.object({ serverName: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.refreshMcpServer(args.serverName, 'mcp-app');
        return jsonResult(`Refreshed MCP server ${args.serverName}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_scaffold_plugin',
    {
      description:
        'Create a new Antigravity plugin skeleton in ~/.gemini/config/plugins/',
      inputSchema: z.object({
        name: z.string(),
        displayName: z.string(),
        description: z.string(),
        withSkill: z.boolean().optional(),
        withRule: z.boolean().optional(),
        withHooks: z.boolean().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.scaffoldPlugin(args, 'mcp-app');
        return jsonResult(`Scaffolded plugin at ${res.pluginDir}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_save_automation',
    {
      description: 'Create or update a scheduled sidecar automation (sidecar.json)',
      inputSchema: z.object({
        id: z.string(),
        displayName: z.string(),
        description: z.string(),
        cron: z.string(),
        prompt: z.string(),
        reuseConversation: z.boolean().optional(),
        workspaceUris: z.array(z.string()).optional(),
        accessGrants: z.array(z.string()).optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.saveAutomation(args, 'mcp-app');
        return jsonResult(`Saved automation ${res.displayName} (${res.id})`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_automation',
    {
      description: 'Delete a global user automation directory',
      inputSchema: z.object({ id: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.deleteAutomation(args.id, 'mcp-app');
        return jsonResult(`Deleted automation ${args.id}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_read_sidecar_log',
    {
      description: 'Read tail of a sidecar runtime log file',
      inputSchema: z.object({
        sidecarId: z.string(),
        fileName: z.string(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.readSidecarLog(args.sidecarId, args.fileName);
        return jsonResult(`Read log ${args.fileName}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_save_custom_agent',
    {
      description: 'Create or update a custom agent definition markdown file',
      inputSchema: z.object({
        scope: z.enum(['global', 'workspace']),
        workspaceDir: z.string().optional(),
        id: z.string(),
        content: z.string(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.saveCustomAgent(args, 'mcp-app');
        return jsonResult(`Saved custom agent at ${res.filePath}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_save_template',
    {
      description: 'Save or update a reusable orchestration prompt template',
      inputSchema: z.object({
        id: z.string().optional(),
        name: z.string(),
        category: z.string(),
        model: z.enum(['flash_lite', 'flash', 'pro']),
        tags: z.array(z.string()),
        prompt: z.string(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.saveTemplate(args, 'mcp-app');
        return jsonResult(`Saved template ${args.name}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_template',
    {
      description: 'Delete a saved orchestration prompt template',
      inputSchema: z.object({ id: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.deleteTemplate(args.id);
        return jsonResult(`Deleted template ${args.id}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // --- Multi-Platform Integrations & External Gateway Tools (App-only) ---

  server.registerTool(
    'app_get_integrations',
    {
      description:
        'Get HTTP gateway status, registered webhooks (masked), and command router docs',
      inputSchema: z.object({}),
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const data = await engine.getIntegrationsData();
        return jsonResult(
          `Gateway=${data.gateway.running ? 'running' : 'stopped'}, webhooks=${data.webhooks.length}`,
          data,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_reveal_gateway_token',
    {
      description: 'Reveal gateway Bearer token for user configuration in UI',
      inputSchema: z.object({}),
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const res = await engine.revealGatewayToken();
        return jsonResult('Revealed gateway token', res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_rotate_gateway_token',
    {
      description: 'Rotate external HTTP gateway Bearer token',
      inputSchema: z.object({}),
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const res = await engine.rotateGatewayToken();
        return jsonResult('Rotated gateway token', res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_update_gateway_network',
    {
      description: 'Update gateway bind host, internal port, and external port-forwarding host/port',
      inputSchema: z.object({
        host: z.string().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        externalPort: z.number().int().min(1).max(65535).optional(),
        externalHost: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.updateGatewayNetwork(args);
        return jsonResult(
          `Updated gateway network (${res.host}:${res.port}, external :${res.externalPort})`,
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_register_gateway_sidecar',
    {
      description:
        'Register AGY Control HTTP Gateway as a persistent Antigravity sidecar',
      inputSchema: z.object({}),
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const res = await engine.registerGatewaySidecar();
        return jsonResult(`Registered gateway sidecar at ${res.filePath}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_start_gateway_tunnel',
    {
      description:
        'Start an HTTPS external access tunnel (ngrok/cloudflared/ssh) pointing to the local gateway and sync its public URL',
      inputSchema: z.object({
        provider: z.enum(['auto', 'ngrok', 'cloudflared', 'ssh']).optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const state = await engine.startGatewayTunnel(args.provider ?? 'auto');
        return jsonResult(
          `Started ${state.provider ?? 'external'} tunnel: ${state.publicUrl ?? ''}`,
          state,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_stop_gateway_tunnel',
    {
      description: 'Stop the active HTTPS external access tunnel',
      inputSchema: z.object({}),
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const state = await engine.stopGatewayTunnel();
        return jsonResult('Stopped external access tunnel', state);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_save_webhook',
    {
      description: 'Create or update a Discord/Slack/Generic webhook integration',
      inputSchema: z.object({
        id: z.string().optional(),
        name: z.string(),
        platform: z.enum(['discord', 'slack', 'generic']),
        url: z.string().optional(),
        events: z.array(z.enum(ALL_EVENT_TYPES as [string, ...string[]])).optional(),
        enabled: z.boolean().optional(),
        secret: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const webhooks = await engine.saveWebhook({
          id: args.id,
          name: args.name,
          platform: args.platform,
          url: args.url,
          events: (args.events ?? ['test.ping', 'conversation.created', 'automation.saved']) as typeof ALL_EVENT_TYPES,
          enabled: args.enabled,
          secret: args.secret,
        });
        return jsonResult(`Saved webhook ${args.name}`, { webhooks });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_toggle_webhook',
    {
      description: 'Enable or disable a webhook',
      inputSchema: z.object({ id: z.string(), enabled: z.boolean() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const webhooks = await engine.toggleWebhook(args.id, args.enabled);
        return jsonResult(`Webhook ${args.id} enabled=${args.enabled}`, {
          webhooks,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_webhook',
    {
      description: 'Delete a webhook integration',
      inputSchema: z.object({ id: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const webhooks = await engine.deleteWebhook(args.id);
        return jsonResult(`Deleted webhook ${args.id}`, { webhooks });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_test_webhook',
    {
      description: 'Send a test ping event to a configured webhook',
      inputSchema: z.object({ id: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.testWebhook(args.id);
        return jsonResult(
          res.ok ? `Webhook test succeeded (${res.status})` : `Webhook test failed: ${res.error}`,
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_execute_command',
    {
      description: 'Execute a platform-agnostic AGY Control command',
      inputSchema: z.object({
        command: z.string(),
        source: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.executeCommand(
          args.command,
          args.source ?? 'ui-simulator',
        );
        return jsonResult(res.summary, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_notify_usage_snapshot',
    {
      description: 'Emit a usage & quota snapshot event to SSE and configured webhooks',
      inputSchema: z.object({
        range: z.enum(['all', 'today', '7d', '30d']).optional(),
        refreshQuota: z.boolean().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.notifyUsageSnapshot(
          args.range ?? 'today',
          'mcp-app',
          args.refreshQuota ?? true,
        );
        return jsonResult(res.event.summary, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_read_file_preview',
    {
      description: 'Read a customization, workflow, image, or workspace file safely for in-app preview',
      inputSchema: z.object({
        filePath: z.string(),
        conversationId: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.readFilePreview(
          args.filePath,
          args.conversationId,
        );
        return jsonResult(`Loaded ${res.fileName} (${res.sizeBytes} bytes)`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  const authMethodSchema = z.enum([
    'oauth-personal',
    'oauth-business',
    'gemini-api-key',
    'agent-platform',
    'terminal-login',
  ]);

  const switchModeSchema = z.enum([
    'browser-auto',
    'browser-semi-auto',
    'windows-worker',
    'remote-worker',
    'api-key',
    'adc',
  ]);

  server.registerTool(
    'app_add_account',
    {
      description: 'Register an Antigravity account profile (Browser-linked OAuth, Worker, or env-isolated API/ADC profile)',
      inputSchema: z.object({
        alias: z.string(),
        authMethod: authMethodSchema,
        expectedEmail: z.string().optional(),
        envVarRef: z.string().optional(),
        gcpProject: z.string().optional(),
        gcpLocation: z.string().optional(),
        workspaceDir: z.string().optional(),
        isolateStorage: z.boolean().optional(),
        preferredSwitchMode: switchModeSchema.optional(),
        linkedBrowserProfileId: z.string().nullable().optional(),
        linkedWorkerId: z.string().nullable().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const created = await engine.addAccountProfile(args);
        return jsonResult(`Added account profile '${created.alias}' (${created.independenceLevel})`, created);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_update_account',
    {
      description: 'Update account profile alias, preferred switch mode, browser link, or non-secret env metadata',
      inputSchema: z.object({
        accountId: z.string(),
        alias: z.string().optional(),
        envVarRef: z.string().optional(),
        gcpProject: z.string().optional(),
        gcpLocation: z.string().optional(),
        preferredSwitchMode: switchModeSchema.optional(),
        linkedBrowserProfileId: z.string().nullable().optional(),
        linkedWorkerId: z.string().nullable().optional(),
        expectedEmail: z.string().nullable().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const { accountId, ...patch } = args;
        const updated = await engine.updateAccountAlias(accountId, patch);
        return jsonResult(`Updated account '${updated.alias}'`, updated);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_scan_browser_profiles',
    {
      description: 'Detect installed Chrome/Edge binaries, OS default browser, and Google-signed-in browser profiles (non-secret metadata only)',
      inputSchema: z.object({}),
      _meta: APP_ONLY,
    },
    async () => {
      try {
        const res = await engine.scanBrowserProfiles();
        return jsonResult(`Detected ${res.profiles.length} browser profiles across ${res.browsers.length} browsers`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_link_account_browser_profile',
    {
      description: 'Link or unlink an account profile to a specific Chrome/Edge profile and optionally set its preferred switch mode',
      inputSchema: z.object({
        accountId: z.string(),
        browserProfileId: z.string().nullable(),
        preferredSwitchMode: switchModeSchema.optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.linkAccountBrowserProfile(
          args.accountId,
          args.browserProfileId,
          args.preferredSwitchMode,
        );
        return jsonResult(`Linked account ${res.accountId} -> browser ${res.browserProfileId ?? 'none'}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_register_browser_profile',
    {
      description: 'Manually register a Chrome/Edge profile for Browser-Linked account switching (non-secret path/metadata only)',
      inputSchema: z.object({
        engine: z.enum(['chrome', 'edge', 'other']),
        displayName: z.string(),
        profileDirectory: z.string(),
        userDataDir: z.string().optional(),
        executablePath: z.string().optional(),
        detectedEmail: z.string().optional(),
        linkedAccountId: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.registerBrowserProfile(args);
        return jsonResult(`Registered browser profile ${res.displayName} (${res.profileDirectory})`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_browser_profile',
    {
      description: 'Delete a saved browser profile registration and unlink associated accounts',
      inputSchema: z.object({
        profileId: z.string(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.deleteBrowserProfile(args.profileId);
        return jsonResult(`Deleted browser profile ${res.deletedProfileId}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_launch_account_browser_profile',
    {
      description: 'Launch Chrome/Edge using a specific account or browser profile (--profile-directory)',
      inputSchema: z.object({
        accountId: z.string().optional(),
        browserProfileId: z.string().optional(),
        url: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.launchAccountBrowserProfile(args);
        return jsonResult(res.message, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_account',
    {
      description: 'Delete a saved account profile and its isolated local cache/storage directory',
      inputSchema: z.object({ accountId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.deleteAccountProfile(args.accountId);
        return jsonResult(`Deleted account profile ${res.deletedId}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_verify_account_session',
    {
      description: 'Re-verify active Language Server session and refresh active account quota & model usage',
      inputSchema: z.object({ refreshUsage: z.boolean().optional() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const snap = await engine.verifyAccountSessionAndUsage(args?.refreshUsage !== false);
        return jsonResult(`Verified active session: ${snap.activeSession.email ?? 'none'}`, snap);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_switch_account',
    {
      description: 'Start the 17-step / 21-state official Antigravity account switch workflow (Browser-linked OAuth, Worker, or isolated env)',
      inputSchema: z.object({
        operation: z.enum(['switch', 'reauth', 'logout', 'add_oauth']).optional(),
        targetAccountId: z.string().optional(),
        authMethod: authMethodSchema.optional(),
        expectedEmail: z.string().optional(),
        confirmed: z.boolean().optional(),
        ignoreConflicts: z.boolean().optional(),
        forceManualLoginWait: z.boolean().optional(),
        switchMode: switchModeSchema.optional(),
        browserProfileId: z.string().nullable().optional(),
        useOobTargetBrowser: z.boolean().optional(),
        requireLinkedBrowserProfile: z.boolean().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const session = await engine.startAccountSwitch(args);
        return jsonResult(`Switch FSM -> ${session.state} (step ${session.currentStep}/${session.totalSteps})`, session);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_submit_account_switch_code',
    {
      description: 'Submit OAuth authorization code or callback URL when OOB browser login is waiting in USER_ACTION_REQUIRED state',
      inputSchema: z.object({ input: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.submitAccountSwitchCode(args.input);
        return jsonResult('Submitted OOB OAuth code cleanly', res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_confirm_account_switch',
    {
      description: 'Confirm a pending AWAITING_CONFIRMATION account switch or logout operation',
      inputSchema: z.object({
        sessionId: z.string().optional(),
        ignoreConflicts: z.boolean().optional(),
        forceManualLoginWait: z.boolean().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const session = await engine.confirmAccountSwitch(args);
        return jsonResult(`Confirmed switch FSM -> ${session.state}`, session);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_cancel_account_switch',
    {
      description: 'Cancel an active or waiting account switch operation',
      inputSchema: z.object({ sessionId: z.string().optional() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const session = await engine.cancelAccountSwitch(args?.sessionId);
        return jsonResult(`Cancelled switch FSM -> ${session.state}`, session);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_recover_account_switch',
    {
      description: 'Execute recovery action (recheck, accept_actual, retry_auth, reset) on an interrupted/failed switch FSM',
      inputSchema: z.object({
        action: z.enum(['recheck', 'accept_actual', 'retry_auth', 'reset']),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const session = await engine.recoverAccountSwitch(args.action);
        return jsonResult(`Recovery '${args.action}' -> ${session.state}`, session);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_manage_isolated_runtime',
    {
      description: 'Start, stop, or inspect status of an isolated env-based ACP runtime (gemini-api-key or vertex-adc)',
      inputSchema: z.object({
        accountId: z.string(),
        action: z.enum(['start', 'stop', 'status']),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.manageIsolatedRuntime(args.accountId, args.action);
        return jsonResult(`Isolated runtime ${args.action}: ${res.runtime?.status ?? (res.stopped ? 'stopped' : 'not running')}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  const runtimeDriverSchema = z.enum([
    'os-user-worker',
    'vm-peer-worker',
    'isolated-api-key',
    'isolated-adc',
  ]);

  server.registerTool(
    'app_register_runtime',
    {
      description:
        'Register an independent OS-User/VM Peer Worker Gateway or isolated API-Key/ADC runtime with Runtime Broker',
      inputSchema: z.object({
        alias: z.string(),
        driver: runtimeDriverSchema,
        expectedEmail: z.string().optional(),
        peerUrl: z.string().optional(),
        peerToken: z.string().optional(),
        envVarRef: z.string().optional(),
        osUser: z.string().optional(),
        hostname: z.string().optional(),
        gcpProject: z.string().optional(),
        gcpLocation: z.string().optional(),
        workspaceDir: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const rt = await engine.registerRuntime(args);
        return jsonResult(
          `Registered runtime ${rt.alias} (${rt.driver}, autoSwitch=${rt.supportsAutoSwitch})`,
          rt,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_probe_runtime',
    {
      description: 'Probe a registered runtime for connection, auth status, verified email, models, and isolation',
      inputSchema: z.object({ runtimeId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const rt = await engine.probeRuntime(args.runtimeId);
        return jsonResult(`Probed ${rt.alias}: ${rt.status} (${rt.verifiedEmail ?? 'unverified'})`, rt);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_start_runtime',
    {
      description: 'Start or connect a registered runtime worker',
      inputSchema: z.object({ runtimeId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const rt = await engine.startRuntime(args.runtimeId);
        return jsonResult(`Started ${rt.alias}: ${rt.status}`, rt);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_stop_runtime',
    {
      description: 'Stop/disconnect a registered runtime worker',
      inputSchema: z.object({ runtimeId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const rt = await engine.stopRuntime(args.runtimeId);
        return jsonResult(`Stopped ${rt.alias}: ${rt.status}`, rt);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_delete_runtime',
    {
      description: 'Remove a non-primary runtime from Runtime Broker',
      inputSchema: z.object({ runtimeId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.deleteRuntime(args.runtimeId);
        return jsonResult(`Deleted runtime ${res.deletedRuntimeId}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_get_host_provisioning_diagnostics',
    {
      description: 'Diagnose Windows/WSL2/Hyper-V/Docker/Remote host isolation readiness and resource tradeoffs',
      inputSchema: z.object({ refresh: z.boolean().optional() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const diag = await engine.getHostProvisioningDiagnostics(Boolean(args.refresh));
        return jsonResult(
          `Host diagnostics (${diag.platform}, admin=${diag.isAdmin}, vmp=${diag.virtualMachinePlatformState})`,
          diag,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_list_managed_workers',
    {
      description: 'List managed Workers, lifecycle telemetry (CPU/RAM/Disk), and host provisioning diagnostics',
      inputSchema: z.object({ refresh: z.boolean().optional() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const snap = await engine.getWorkersSnapshot(Boolean(args.refresh));
        return jsonResult(`Managed workers: ${snap.workers.length}`, snap);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_provision_worker',
    {
      description: 'Create an isolated Worker provisioning plan, NTFS/LSA setup script, or register a remote peer',
      inputSchema: z.object({
        alias: z.string(),
        envType: z.enum([
          'windows-local-user',
          'wsl2-distro',
          'remote-peer',
          'isolated-api-key',
          'isolated-adc',
        ]),
        targetOsUser: z.string().optional(),
        targetDistroOrHost: z.string().optional(),
        peerToken: z.string().optional(),
        expectedEmail: z.string().optional(),
        envVarRef: z.string().optional(),
        gcpProject: z.string().optional(),
        gcpLocation: z.string().optional(),
        autoStartAtBoot: z.boolean().optional(),
        lazyStart: z.boolean().optional(),
        idleTimeoutMinutes: z.number().optional(),
        launchUac: z.boolean().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const worker = await engine.provisionWorker(args);
        return jsonResult(`Provisioned worker ${worker.alias} (${worker.lifecycleState})`, worker);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_launch_worker_elevation',
    {
      description: 'Launch interactive Windows UAC elevation prompt for a Worker setup script',
      inputSchema: z.object({ workerId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.launchWorkerElevation(args.workerId);
        return jsonResult(res.message, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_check_worker_activation',
    {
      description: 'Check OS user/scheduled task creation and loopback Worker Gateway readiness',
      inputSchema: z.object({ workerId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const worker = await engine.checkWorkerActivation(args.workerId);
        return jsonResult(`Worker ${worker.alias}: ${worker.lifecycleState}`, worker);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_start_worker_auth',
    {
      description: 'Start official agy acp --login inside an isolated Worker to obtain Google OAuth URL',
      inputSchema: z.object({ workerId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const session = await engine.startWorkerAuth(args.workerId);
        return jsonResult(`Auth status=${session.status}`, session);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_get_worker_auth_status',
    {
      description: 'Poll official Google OAuth URL / completion status inside an isolated Worker',
      inputSchema: z.object({ workerId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const session = await engine.getWorkerAuthStatus(args.workerId);
        return jsonResult(`Auth status=${session.status}`, session);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_submit_worker_auth_code',
    {
      description: 'Submit pasted Google OAuth callback URL or authorization code to a waiting Worker login flow',
      inputSchema: z.object({ workerId: z.string(), input: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const session = await engine.submitWorkerAuthCode(args.workerId, args.input);
        return jsonResult(`Auth status=${session.status}`, session);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_verify_worker_register',
    {
      description: 'Run 3-gate verification (live auth + OS independence + real model call) and register Worker with Runtime Broker',
      inputSchema: z.object({
        workerId: z.string(),
        model: z.string().optional(),
        prompt: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.verifyWorkerAndRegister(args.workerId, {
          model: args.model,
          prompt: args.prompt,
        });
        return jsonResult(
          `Verified ${res.worker.alias}: autoSwitch=${res.worker.supportsAutoSwitch}`,
          res,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_start_worker',
    {
      description: 'Start a stopped managed Worker',
      inputSchema: z.object({ workerId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const w = await engine.startManagedWorker(args.workerId);
        return jsonResult(`Started worker ${w.alias}: ${w.lifecycleState}`, w);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_stop_worker',
    {
      description: 'Safely stop an idle managed Worker (protects running tasks unless force=true)',
      inputSchema: z.object({ workerId: z.string(), force: z.boolean().optional() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const w = await engine.stopManagedWorker(args.workerId, { force: args.force });
        return jsonResult(`Stopped worker ${w.alias}: ${w.lifecycleState}`, w);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_restart_worker',
    {
      description: 'Restart a managed Worker process cleanly',
      inputSchema: z.object({ workerId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const w = await engine.restartManagedWorker(args.workerId);
        return jsonResult(`Restarted worker ${w.alias}: ${w.lifecycleState}`, w);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_sync_worker_version',
    {
      description: 'Restart/sync a managed Worker so it matches the Coordinator version',
      inputSchema: z.object({ workerId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const w = await engine.syncManagedWorkerVersion(args.workerId);
        return jsonResult(`Synced worker ${w.alias}: ${w.lifecycleState}`, w);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_update_worker_config',
    {
      description: 'Update Worker lifecycle policies (autoStartAtBoot, lazyStart, idleTimeoutMinutes, expectedEmail)',
      inputSchema: z.object({
        workerId: z.string(),
        autoStartAtBoot: z.boolean().optional(),
        lazyStart: z.boolean().optional(),
        idleTimeoutMinutes: z.number().optional(),
        expectedEmail: z.string().optional(),
      }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const { workerId, ...patch } = args;
        const w = await engine.updateManagedWorkerConfig(workerId, patch);
        return jsonResult(`Updated worker config for ${w.alias}`, w);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'app_remove_worker',
    {
      description: 'Remove a managed Worker, unregister its task, remove from Broker, and delete its Worker data directory',
      inputSchema: z.object({ workerId: z.string() }),
      _meta: APP_ONLY,
    },
    async (args) => {
      try {
        const res = await engine.removeManagedWorker(args.workerId);
        return jsonResult(`Removed worker ${res.removedWorkerId}`, res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
