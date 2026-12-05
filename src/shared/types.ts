export type TabId =
  | 'overview'
  | 'conversations'
  | 'usage'
  | 'customizations'
  | 'orchestration'
  | 'projects'
  | 'integrations';

export type UsageRange = 'all' | 'today' | '7d' | '30d';

export interface ModelUsageBreakdown {
  model: string;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCalls: number;
}

export interface DailyUsagePoint {
  date: string;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCalls: number;
  activeSessions: number;
}

export interface ConversationUsageSummary {
  conversationId: string;
  title: string;
  projectName: string | null;
  primaryModel: string;
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  toolCalls: number;
  dbSizeBytes: number;
  lastActivityAt: string;
}

export interface ToolUsageItem {
  name: string;
  count: number;
}

export interface QuotaBucket {
  id: string;
  name: string;
  description: string;
  window: string;
  remainingFraction: number;
  remainingPercent: number;
  resetTime: string | null;
}

export interface QuotaGroup {
  name: string;
  description: string;
  buckets: QuotaBucket[];
}

export interface AccountQuotaData {
  available: boolean;
  source: 'agy-cli' | 'statusline' | 'cache' | 'none';
  cliInstalled: boolean;
  cliPath: string | null;
  fetchedAt: string | null;
  stale?: boolean;
  planTier?: string | null;
  description?: string | null;
  groups: QuotaGroup[];
  error?: string;
}

export interface UsageMetricsData {
  range: UsageRange;
  generatedAt: string;
  sessionsScanned: number;
  quota?: AccountQuotaData;
  totals: {
    turns: number;
    inputTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    totalTokens: number;
    freshAndOutputTokens: number;
    cacheHitRatio: number;
    toolCalls: number;
  };
  byModel: ModelUsageBreakdown[];
  daily: DailyUsagePoint[];
  topConversations: ConversationUsageSummary[];
  topTools: ToolUsageItem[];
  storage: {
    conversationsDbBytes: number;
    conversationsDbCount: number;
    brainBytes: number;
    sidecarDataBytes: number;
    scratchBytes: number;
    browserRecordingsBytes: number;
    totalAppDataBytes: number;
  };
  system: {
    hostname: string;
    platform: string;
    cpuModel: string;
    cpuCount: number;
    totalMemBytes: number;
    freeMemBytes: number;
    usedMemBytes: number;
    processRssBytes: number;
    processHeapUsedBytes: number;
    uptimeSeconds: number;
  };
}

export interface SystemOverview {
  timestamp: string;
  environment: {
    platform: string;
    nodeVersion: string;
    geminiDir: string;
    configDir: string;
    appDataDir: string;
    pluginDataDir: string;
    activeProjectId: string | null;
    activeConversationId: string | null;
    lsConnected: boolean;
    lsAddressConfigured: boolean;
    lsCsrfConfigured: boolean;
    lsHealth: {
      status?: string;
      instanceId?: string;
      error?: string;
    } | null;
    lsVersion: string | null;
  };
  counts: {
    conversationsActive: number | null;
    conversationsRunning: number | null;
    conversationsArchived: number | null;
    projects: number;
    skills: number;
    rules: number;
    plugins: number;
    pluginsEnabled: number;
    hooks: number;
    mcpServers: number;
    automations: number;
    automationsEnabled: number;
    templates: number;
  };
  storage: {
    brainConversationsCount: number;
    brainSizeBytes: number;
    sidecarDataSizeBytes: number;
    scratchSizeBytes: number;
  };
}

export interface ConversationItem {
  id: string;
  title: string;
  summary: string;
  runState: string;
  createTime: string;
  updateTime: string;
  projectId: string;
  projectName: string | null;
  environmentId: string;
  parentConversationId: string;
  rootConversationId: string;
  tags: string[];
  archived: boolean;
  pinned: boolean;
  starred: boolean;
  conversationGroupId: string;
  artifactFiles: string[];
}

export interface LocalSessionSummary {
  id: string;
  updatedAt: string;
  artifactFiles: string[];
}

export interface ConversationListResult {
  lsConnected: boolean;
  viaGateway?: boolean;
  error?: string;
  conversations: ConversationItem[];
  localSessions?: LocalSessionSummary[];
  nextPageToken?: string;
}

export interface ChatTurn {
  stepIndex: number;
  role: 'user' | 'assistant' | 'system';
  timestamp: string;
  text: string;
  thinking?: string;
  model?: string;
  toolCalls?: Array<{ name: string; args?: unknown }>;
  externalSender?: string;
}

export interface ConversationTranscriptResult {
  conversationId: string;
  title: string;
  summary: string;
  runState: string;
  projectId: string;
  projectName: string | null;
  turns: ChatTurn[];
  totalSteps: number;
  hasTranscriptFile: boolean;
}

export interface SendConversationMessageResult {
  ok: boolean;
  conversationId: string;
  mode?: 'agentapi' | 'agentapi_as_user' | 'continued_conversation';
  newConversationId?: string;
  crossProjectBlocked?: boolean;
  error?: string;
}

export interface SkillItem {
  id: string;
  name: string;
  description: string;
  disableModelInvocation: boolean;
  scope: 'global' | 'workspace' | 'plugin' | 'builtin';
  sourceName: string;
  filePath: string;
  content: string;
  hasScripts: boolean;
  hasReferences: boolean;
}

export interface RuleItem {
  id: string;
  name: string;
  scope: 'global' | 'workspace' | 'plugin' | 'root';
  sourceName: string;
  filePath: string;
  sizeBytes: number;
  maxBytes: number;
  description: string;
  content: string;
}

export interface PluginItem {
  name: string;
  displayName: string;
  dir: string;
  path: string;
  description: string;
  version: string;
  disabled: boolean;
  isGlobal: boolean;
  isBuiltin: boolean;
  skills: string[];
  agents: string[];
  rules: string[];
  hasHooks: boolean;
  mcpServers: string[];
  suggestedPrompts: string[];
  manifestJson: string;
}

export interface HookEventGroup {
  event: string;
  matcher?: string;
  commands: Array<{
    type: string;
    command: string;
    timeout?: number;
  }>;
}

export interface HookItem {
  name: string;
  enabled: boolean;
  scope: 'global' | 'workspace' | 'plugin';
  sourceName: string;
  filePath: string;
  events: HookEventGroup[];
}

export interface McpServerItem {
  name: string;
  runtimeName: string;
  scope: 'global' | 'plugin';
  pluginName?: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  envKeys: string[];
  headerKeys: string[];
  disabled: boolean;
  filePath: string;
}

export interface CustomizationsInventory {
  skills: SkillItem[];
  rules: RuleItem[];
  plugins: PluginItem[];
  hooks: HookItem[];
  mcpServers: McpServerItem[];
  lsPluginsAvailable: boolean;
  lsError?: string;
}

export interface SidecarLogFile {
  name: string;
  path: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface AutomationItem {
  id: string;
  scope: 'global' | 'plugin';
  pluginName?: string;
  displayName: string;
  description: string;
  enabled: boolean;
  projectId: string | null;
  kind: 'schedule' | 'command';
  cron: string | null;
  reuseConversation: boolean;
  prompt: string | null;
  command: string | null;
  args: string[];
  restartPolicy: string;
  accessGrants: string[];
  workspaceUris: string[];
  filePath: string;
  latestLogs: SidecarLogFile[];
  recentEventsCount: number;
}

export interface CustomAgentItem {
  id: string;
  name: string;
  scope: 'global' | 'workspace' | 'plugin';
  sourceName: string;
  filePath: string;
  content: string;
}

export interface PromptTemplate {
  id: string;
  name: string;
  category: string;
  model: 'flash_lite' | 'flash' | 'pro';
  tags: string[];
  prompt: string;
  createdAt: string;
  updatedAt: string;
}

export interface OrchestrationData {
  automations: AutomationItem[];
  agents: CustomAgentItem[];
  templates: PromptTemplate[];
  localTimezone: string;
}

export interface ProjectFolder {
  uri: string;
  localPath: string;
  exists: boolean;
  isGit: boolean;
}

export interface ProjectItem {
  id: string;
  name: string;
  folders: ProjectFolder[];
  isWorkspaceOnly: boolean;
  settings: Record<string, unknown>;
  permissionGrants: Record<string, unknown>;
  filePath: string;
}

export interface GlobalSettingsSummary {
  autoExecutionPolicy: string | null;
  enableTerminalSandbox: boolean | null;
  nonWorkspaceFileAccessPolicy: string | null;
  artifactReviewMode: string | null;
  remoteControlEnabled: boolean | null;
  remoteControlHostname: string | null;
  globalPermissionGrants: string[];
  cliSettings: Record<string, unknown> | null;
  configPath: string;
}

export interface ProjectsAndSettingsData {
  projects: ProjectItem[];
  globalSettings: GlobalSettingsSummary;
}

// --- Multi-Platform Integration & Event Types ---

export type AgyEventType =
  | 'conversation.created'
  | 'conversation.updated'
  | 'conversation.deleted'
  | 'batch.dispatched'
  | 'skill.saved'
  | 'skill.deleted'
  | 'rule.saved'
  | 'hook.updated'
  | 'mcp.updated'
  | 'plugin.scaffolded'
  | 'automation.saved'
  | 'automation.deleted'
  | 'template.saved'
  | 'command.executed'
  | 'usage.snapshot'
  | 'test.ping';

export interface AgyEvent {
  id: string;
  type: AgyEventType;
  timestamp: string;
  source: string;
  summary: string;
  payload: Record<string, unknown>;
}

export type WebhookPlatform = 'discord' | 'slack' | 'generic';

export interface WebhookSummary {
  id: string;
  name: string;
  platform: WebhookPlatform;
  urlMasked: string;
  events: AgyEventType[];
  enabled: boolean;
  hasSecret: boolean;
  createdAt: string;
  lastSentAt?: string;
  lastStatus?: number;
  lastError?: string;
}

export interface GatewaySummary {
  host: string;
  port: number;
  baseUrl: string;
  externalPort?: number;
  externalHost?: string | null;
  externalUrl?: string | null;
  lanAddresses?: string[];
  mcpUrl: string;
  sseUrl: string;
  commandsUrl: string;
  tokenPreview: string;
  running: boolean;
  sidecarRegistered: boolean;
  sidecarEnabled: boolean;
  gatewayScriptPath: string;
}

export interface CommandField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbedPayload {
  title: string;
  description: string;
  color: number;
  fields?: CommandField[];
  timestamp?: string;
  footer?: { text: string };
}

export interface CommandExecutionResult {
  ok: boolean;
  command: string;
  title: string;
  summary: string;
  fields: CommandField[];
  discordEmbed: DiscordEmbedPayload;
  data?: unknown;
}

export interface IntegrationsData {
  gateway: GatewaySummary;
  webhooks: WebhookSummary[];
  supportedEvents: AgyEventType[];
  availableCommands: Array<{ command: string; description: string }>;
}
