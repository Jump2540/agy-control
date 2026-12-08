export type TabId =
  | 'overview'
  | 'accounts'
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

export type TaskStepStatus =
  | 'pending'
  | 'in_progress'
  | 'done'
  | 'skipped'
  | 'failed';

export interface ConversationTaskStep {
  title: string;
  status: TaskStepStatus;
}

export interface ConversationLiveTask {
  focus: string | null;
  steps: ConversationTaskStep[];
  source: 'update_steps' | 'update_focus' | 'task_md';
  updatedAt: string | null;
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
  queuedCount?: number;
  liveTask?: ConversationLiveTask | null;
  runtimeId?: string;
  accountId?: string;
}

export interface LocalSessionSummary {
  id: string;
  updatedAt: string;
  artifactFiles: string[];
  queuedCount?: number;
  liveTask?: ConversationLiveTask | null;
  runtimeId?: string;
  accountId?: string;
}

export interface UploadedConversationImage {
  conversationId: string;
  filePath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

export interface ConversationListResult {
  lsConnected: boolean;
  viaGateway?: boolean;
  error?: string;
  conversations: ConversationItem[];
  localSessions?: LocalSessionSummary[];
  nextPageToken?: string;
}

export interface ChatMediaItem {
  mimeType: string;
  uri: string;
  name?: string;
}

export interface ChatTurn {
  stepIndex: number;
  role: 'user' | 'assistant' | 'system';
  timestamp: string;
  text: string;
  thinking?: string;
  model?: string;
  toolCalls?: Array<{ name: string; args?: unknown }>;
  media?: ChatMediaItem[];
  externalSender?: string;
}

export type QueuedMessageStatus = 'queued' | 'sending' | 'failed';

export interface QueuedConversationMessage {
  id: string;
  conversationId: string;
  message: string;
  displayText?: string;
  model?: string;
  mode?: 'agent' | 'plan' | 'ask';
  status: QueuedMessageStatus;
  createdAt: string;
  updatedAt: string;
  error?: string | null;
}

export interface ConversationMessageQueueState {
  conversationId: string;
  paused: boolean;
  items: QueuedConversationMessage[];
}

export type MessageQueueManageAction =
  | 'remove'
  | 'clear'
  | 'pause'
  | 'resume'
  | 'move'
  | 'edit'
  | 'retry'
  | 'send_now';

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
  artifactFiles?: string[];
  mediaFiles?: string[];
  messageQueue?: ConversationMessageQueueState;
  liveTask?: ConversationLiveTask | null;
}

export interface SendConversationMessageResult {
  ok: boolean;
  conversationId: string;
  mode?: 'agentapi' | 'agentapi_as_user' | 'continued_conversation';
  newConversationId?: string;
  crossProjectBlocked?: boolean;
  failoverSwitchedTo?: string | null;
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
  | 'conversation.completed'
  | 'conversation.deleted'
  | 'conversation.queue_updated'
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
  | 'account.updated'
  | 'account.switched'
  | 'account.auth_state'
  | 'account.logout'
  | 'account.quota_updated'
  | 'account.quota_failover'
  | 'account.browser_profile_updated'
  | 'account.user_action_required'
  | 'runtime.registered'
  | 'runtime.switched'
  | 'runtime.status'
  | 'runtime.restarted'
  | 'worker.provisioned'
  | 'worker.started'
  | 'worker.stopped'
  | 'worker.reauth_required'
  | 'worker.removed'
  | 'gateway.token_rotated'
  | 'gateway.network_updated'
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

export interface GatewayTunnelStatus {
  running: boolean;
  provider?: 'ngrok' | 'cloudflared' | 'ssh';
  publicUrl?: string | null;
  localPort?: number;
  pid?: number;
  startedAt?: string;
  availableProviders: Array<'ngrok' | 'cloudflared' | 'ssh'>;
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
  tunnel?: GatewayTunnelStatus;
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

// --- Multi-Account, Auth State Machine & Isolated Runtime Types ---

export type AuthMethodId =
  | 'oauth-personal'
  | 'oauth-business'
  | 'gemini-api-key'
  | 'agent-platform'
  | 'terminal-login';

export type AuthFsmState =
  | 'IDLE'
  | 'CHECKING_SESSION'
  | 'CHECKING_BROWSER_PROFILE'
  | 'PREPARING_SWITCH'
  | 'AWAITING_CONFIRMATION'
  | 'SAVING_STATE'
  | 'STOPPING_AGENTS'
  | 'LOGGING_OUT'
  | 'STARTING_OAUTH'
  | 'STARTING_AUTH'
  | 'OPENING_BROWSER'
  | 'REUSING_BROWSER_SESSION'
  | 'AWAITING_AUTH_RESULT'
  | 'AWAITING_USER_LOGIN'
  | 'USER_ACTION_REQUIRED'
  | 'REAUTH_REQUIRED'
  | 'CONSENT_REQUIRED'
  | 'VERIFYING_ACCOUNT'
  | 'ACCOUNT_MISMATCH'
  | 'RECONNECTING'
  | 'REFRESHING_DATA'
  | 'REFRESHING_USAGE'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'FAILED'
  | 'RECOVERY_REQUIRED';

export type AccountPreferredSwitchMode =
  | 'browser-auto'
  | 'browser-semi-auto'
  | 'windows-worker'
  | 'remote-worker'
  | 'api-key'
  | 'adc';

export type AccountIndependenceLevel =
  | 'storage-only-shared-auth'
  | 'isolated-runtime-profile'
  | 'unverified';

export type AccountAuthStatus =
  | 'active_verified'
  | 'inactive_cached'
  | 'expired'
  | 'unauthenticated'
  | 'mismatch'
  | 'unverified';

export type AuthSwitchErrorCode =
  | 'NONE'
  | 'AUTH_EXPIRED'
  | 'AUTH_CANCELLED'
  | 'AUTH_TIMEOUT'
  | 'ACCOUNT_MISMATCH'
  | 'BUSY_AGENT_CONFLICT'
  | 'DUPLICATE_SWITCH'
  | 'NETWORK_ERROR'
  | 'PROCESS_CRASH'
  | 'LS_DISCONNECTED'
  | 'UNSUPPORTED_OPERATION'
  | 'BROWSER_NOT_FOUND'
  | 'PROFILE_MISSING'
  | 'BROWSER_LAUNCH_FAILED'
  | 'BROWSER_CLOSED'
  | 'CONSENT_REQUIRED'
  | 'REAUTH_REQUIRED'
  | 'USER_ACTION_REQUIRED'
  | 'OAUTH_ACCESS_DENIED';

export interface ModelQuotaSnapshot {
  modelId: string;
  label: string;
  remainingFraction: number | null;
  remainingPercent: number | null;
  resetTime: string | null;
}

export interface AccountUsageHistoryEntry {
  recordedAt: string;
  source: 'agy-cli' | 'ls-user-status' | 'cache' | 'none';
  planTier: string | null;
  buckets: QuotaBucket[];
  modelQuotas: ModelQuotaSnapshot[];
  error?: string;
}

export interface IsolatedProfilePaths {
  geminiDir: string;
  appDataDir: string;
  workspaceDir?: string;
  cloudsdkConfigDir?: string;
}

export interface AccountProfile {
  id: string;
  alias: string;
  authMethod: AuthMethodId;
  email: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  planName: string | null;
  teamsTier: string | null;
  userTierId: string | null;
  userTierName: string | null;
  grantedScopes: string[];
  availablePromptCredits: number | null;
  availableFlowCredits: number | null;
  independenceLevel: AccountIndependenceLevel;
  requiresReauthOnSwitch: boolean;
  isolatedPaths: IsolatedProfilePaths | null;
  envVarRef: string | null;
  gcpProject: string | null;
  gcpLocation: string | null;
  authStatus: AccountAuthStatus;
  availableModels: string[];
  lastLoginAt: string | null;
  lastUsedAt: string | null;
  lastVerifiedAt: string | null;
  lastAuthSuccessAt?: string | null;
  preferredSwitchMode?: AccountPreferredSwitchMode;
  linkedBrowserProfileId?: string | null;
  linkedWorkerId?: string | null;
  browserSessionState?: 'active_session' | 'reauth_needed' | 'unmapped' | 'unknown';
  browserAutoSwitchSupported?: boolean;
  browserAutoSwitchNote?: string | null;
  quotaSnapshot: AccountQuotaData | null;
  modelQuotas: ModelQuotaSnapshot[];
  usageHistory: AccountUsageHistoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface AcpAuthMethodDescriptor {
  id: string;
  name: string;
  description: string;
  type?: string;
  args?: string[];
}

export interface InterfaceCapabilitiesSnapshot {
  checkedAt: string;
  agyCliInstalled: boolean;
  agyCliPath: string | null;
  agyVersion: string | null;
  acpSupported: boolean;
  acpAuthLogout: boolean;
  acpAuthMethods: AcpAuthMethodDescriptor[];
  lsConnected: boolean;
  lsAuthStatusAvailable: boolean;
  lsUserStatusAvailable: boolean;
  keyringSharedAcrossProfiles: boolean;
  storageIsolationSupported: boolean;
  isolatedApiKeyProfileSupported: boolean;
  isolatedAdcProfileSupported: boolean;
  unsupportedCapabilities: string[];
  manualUserSteps: string[];
}

export interface SwitchConflictReport {
  runningConversations: Array<{ id: string; title: string; runState: string }>;
  activeTrajectoriesCount: number;
  runningIsolatedRuntimes: string[];
  hasConflicts: boolean;
  requiresConfirmation: boolean;
  confirmationReason: string | null;
}

export interface AuthSwitchTransition {
  timestamp: string;
  fromState: AuthFsmState;
  toState: AuthFsmState;
  stepNumber: number;
  message: string;
}

export interface AuthSwitchSession {
  id: string | null;
  operation: 'switch' | 'reauth' | 'logout' | 'add_oauth' | 'none';
  mode: 'automatic' | 'semi-automatic' | 'manual';
  switchModeUsed?: AccountPreferredSwitchMode | null;
  oauthFlow?: 'loopback' | 'oob-login' | 'isolated-env' | 'worker' | 'manual' | null;
  state: AuthFsmState;
  currentStep: number;
  totalSteps: number;
  stepLabel: string;
  targetAccountId: string | null;
  expectedEmail: string | null;
  previousAccountId: string | null;
  previousEmail: string | null;
  authMethod: AuthMethodId | null;
  browserProfileId?: string | null;
  browserProfileName?: string | null;
  browserEngine?: BrowserEngineType | null;
  oauthUrlPreview?: string | null;
  conflicts: SwitchConflictReport | null;
  savedStateSnapshotId: string | null;
  authActionRequired: boolean;
  userActionKind?: 'consent' | 'reauth' | '2fa_or_captcha' | 'oob_code' | 'mismatch' | null;
  authInstructions: string | null;
  terminalLoginCommand: string | null;
  autoFallbackToSemiAuto?: boolean;
  autoFallbackReason?: string | null;
  actualVerifiedEmail: string | null;
  errorCode: AuthSwitchErrorCode;
  errorMessage: string | null;
  recoveryHint: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  stateEnteredAt: string | null;
  timeoutMs: number;
  retryCount: number;
  history: AuthSwitchTransition[];
}

export type BrowserEngineType = 'chrome' | 'edge' | 'other';

export interface InstalledBrowserBinary {
  engine: BrowserEngineType;
  displayName: string;
  executablePath: string;
  userDataDir: string;
  isOsDefaultHttpsHandler: boolean;
  exists: boolean;
}

export interface BrowserProfileRecord {
  id: string;
  engine: BrowserEngineType;
  displayName: string;
  profileDirectory: string;
  userDataDir: string;
  executablePath: string | null;
  detectedEmail: string | null;
  gaiaName: string | null;
  hostedDomain: string | null;
  isDefaultOsBrowserProfile: boolean;
  profileExists: boolean;
  lastActiveAt: string | null;
  lastAuthSuccessAt: string | null;
  lastAuthError: string | null;
  linkedAccountId: string | null;
  source: 'auto-detected' | 'manual';
  createdAt: string;
  updatedAt: string;
}

export interface BrowserOAuthCapabilityReport {
  checkedAt: string;
  agyVersion: string | null;
  oauthEndpoint: string;
  clientIdPersonal: string | null;
  clientIdBusiness: string | null;
  hardcodedPromptConsent: boolean;
  supportsLoginHintInAgyCli: boolean;
  supportsPromptNoneInAgyCli: boolean;
  loopbackLaunchMechanism: string;
  oobUrlExtractionSupported: boolean;
  osDefaultHttpsProgId: string | null;
  canZeroClickCompletePersonalOAuth: boolean;
  technicalFinding: string;
  autoSwitchConditions: string[];
  manualInteractionConditions: string[];
}

export interface BrowserSwitchHistoryEntry {
  id: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  targetAccountId: string | null;
  targetEmail: string | null;
  actualEmail: string | null;
  browserProfileId: string | null;
  modeUsed: AccountPreferredSwitchMode;
  oauthFlow: 'loopback' | 'oob-login' | 'worker' | 'isolated-env' | 'manual';
  userActionRequired: boolean;
  userActionReason: string | null;
  finalState: AuthFsmState;
  ok: boolean;
  errorCode: AuthSwitchErrorCode | string;
  errorMessage: string | null;
}

export interface IsolatedRuntimeStatus {
  accountId: string;
  alias: string;
  authMethod: AuthMethodId;
  pid: number | null;
  status: 'running' | 'stopped' | 'error';
  geminiDir: string;
  appDataDir: string;
  acpVersion: string | null;
  activeModels: string[];
  userTierName: string | null;
  error: string | null;
  startedAt: string | null;
  lastCheckedAt: string;
}

export interface ActiveSessionState {
  hasValidAuth: boolean | null;
  email: string | null;
  displayName: string | null;
  planName: string | null;
  teamsTier: string | null;
  userTierId: string | null;
  userTierName: string | null;
  grantedScopes: string[];
  availablePromptCredits: number | null;
  availableFlowCredits: number | null;
  lsConnected: boolean;
  source: 'ls' | 'acp' | 'none';
  checkedAt: string;
  expiredDetected: boolean;
  error?: string;
}

export interface AccountsSystemSnapshot {
  activeAccountId: string | null;
  activeSession: ActiveSessionState;
  accounts: AccountProfile[];
  fsm: AuthSwitchSession;
  capabilities: InterfaceCapabilitiesSnapshot;
  isolatedRuntimes: IsolatedRuntimeStatus[];
  installedBrowsers?: InstalledBrowserBinary[];
  browserProfiles?: BrowserProfileRecord[];
  oauthCapabilities?: BrowserOAuthCapabilityReport;
  switchHistory?: BrowserSwitchHistoryEntry[];
}

// --- Multi-Runtime Broker, Peer Workers & Automatic Runtime Router Types ---

export type RuntimeIsolationDriver =
  | 'local-host-oauth'
  | 'os-user-worker'
  | 'vm-peer-worker'
  | 'isolated-api-key'
  | 'isolated-adc';

export type RuntimeAuthCategory =
  | 'google-oauth'
  | 'gemini-api-key'
  | 'vertex-adc';

export type RuntimeWorkerStatus =
  | 'online'
  | 'starting'
  | 'stopped'
  | 'unauthenticated'
  | 'auth_expired'
  | 'unreachable'
  | 'error';

export interface RuntimeWorkerIdentity {
  workerId: string;
  service: string;
  version: string;
  osUser: string;
  hostname: string;
  platform: string;
  geminiDir: string;
  appDataDir: string;
  lsConnected: boolean;
  hasValidAuth: boolean | null;
  authExpired: boolean;
  verifiedEmail: string | null;
  userTierName: string | null;
  planName: string | null;
  authMethod: AuthMethodId;
  availableModels: string[];
  runningConversationsCount: number;
  checkedAt: string;
}

export interface AutoSwitchStepResult {
  step: number;
  key:
    | 'check_runtime'
    | 'check_connection'
    | 'start_runtime'
    | 'verify_auth'
    | 'verify_account'
    | 'switch_active_runtime'
    | 'update_gateway_routes'
    | 'update_mcp_routes'
    | 'refresh_models'
    | 'refresh_usage'
    | 'refresh_conversations'
    | 'sync_frontend';
  label: string;
  status: 'done' | 'skipped' | 'failed';
  detail?: string;
}

export interface AutoSwitchExecutionReport {
  id: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  ok: boolean;
  previousRuntimeId: string | null;
  targetRuntimeId: string;
  previousEmail: string | null;
  targetEmail: string | null;
  reauthRequired: boolean;
  preservedRunningConversations: number;
  errorCode: string;
  errorMessage: string | null;
  steps: AutoSwitchStepResult[];
}

export interface RuntimeDescriptor {
  runtimeId: string;
  accountId: string;
  alias: string;
  driver: RuntimeIsolationDriver;
  authCategory: RuntimeAuthCategory;
  authMethod: AuthMethodId;
  status: RuntimeWorkerStatus;
  supportsAutoSwitch: boolean;
  autoSwitchReason: string;
  independenceLevel: AccountIndependenceLevel;
  isPrimaryLocal: boolean;
  isActive: boolean;
  osUser: string | null;
  hostname: string | null;
  platform: string | null;
  workerId: string | null;
  peerUrl: string | null;
  tokenPreview: string | null;
  envVarRef: string | null;
  adcCredentialsPath: string | null;
  gcpProject: string | null;
  gcpLocation: string | null;
  geminiDir: string | null;
  appDataDir: string | null;
  verifiedEmail: string | null;
  expectedEmail: string | null;
  userTierName: string | null;
  planName: string | null;
  hasValidAuth: boolean | null;
  authExpired: boolean;
  lsConnected: boolean;
  acpConnected: boolean;
  availableModels: string[];
  quotaSnapshot: AccountQuotaData | null;
  runningConversationsCount: number;
  activeConversationsCount: number;
  pid: number | null;
  restartCount: number;
  autoRestartEnabled: boolean;
  lastHeartbeatAt: string | null;
  lastVerifiedAt: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeArchitectureAudit {
  checkedAt: string;
  osEditionHost: string;
  hostOsUser: string;
  credentialManagerTarget: string;
  cliVersion: string | null;
  supportsInProcessMultiOAuth: boolean;
  supportsStandaloneHeadlessLsOAuth: boolean;
  standaloneHeadlessLsFinding: string;
  supportsOsUserIsolation: boolean;
  supportsVmPeerIsolation: boolean;
  supportsApiKeyAndAdcIsolation: boolean;
  policyNotes: string[];
}

export interface RuntimeBrokerSnapshot {
  activeRuntimeId: string;
  activeAccountId: string | null;
  runtimes: RuntimeDescriptor[];
  conversationBindings: Record<string, string>;
  lastSwitch: AutoSwitchExecutionReport | null;
  audit: RuntimeArchitectureAudit;
}

// --- Automatic Worker Provisioning & Worker Lifecycle Management ---

export type HostIsolationEnvironmentId =
  | 'windows-local-user'
  | 'wsl2-linux'
  | 'hyperv-vm'
  | 'docker-or-vm'
  | 'remote-peer';

export type WorkerEnvironmentType =
  | 'windows-local-user'
  | 'wsl2-distro'
  | 'hyperv-vm'
  | 'remote-peer'
  | 'isolated-api-key'
  | 'isolated-adc';

export type WorkerLifecycleState =
  | 'provisioning'
  | 'awaiting_admin_approval'
  | 'awaiting_oauth'
  | 'online'
  | 'stopped'
  | 'starting'
  | 'auth_expired'
  | 'reauth_required'
  | 'unreachable'
  | 'error';

export interface HostIsolationComparisonItem {
  id: HostIsolationEnvironmentId;
  label: string;
  rank: number;
  recommended: boolean;
  availableNow: boolean;
  requiresAdmin: boolean;
  requiresReboot: boolean;
  authIndependenceVerified: boolean;
  estimatedIdleRamMb: number;
  estimatedActiveRamMb: number;
  estimatedDiskMb: number;
  officialSupportNote: string;
  blockers: string[];
  setupSteps: string[];
}

export interface HostProvisioningDiagnostics {
  checkedAt: string;
  platform: string;
  osCaption: string;
  osBuild: string;
  isAdmin: boolean;
  totalRamMb: number;
  freeRamMb: number;
  freeDiskGb: number;
  hypervisorPresent: boolean;
  virtualMachinePlatformState: 'enabled' | 'disabled' | 'unknown';
  wslSubsystemState: 'enabled' | 'disabled' | 'unknown';
  hyperVState: 'enabled' | 'disabled' | 'unknown';
  seclogonRunning: boolean;
  taskSchedulerRunning: boolean;
  dockerAvailable: boolean;
  dockerRunning: boolean;
  existingLocalUsers: string[];
  existingWslDistros: Array<{ name: string; state: string; version: number }>;
  cliInstalled: boolean;
  cliPath: string | null;
  cliVersion: string | null;
  linuxCliManifestUrl: string;
  environments: HostIsolationComparisonItem[];
}

export interface WorkerTelemetrySnapshot {
  checkedAt: string;
  workerVersion: string;
  coordinatorVersion: string;
  versionCompatible: boolean;
  pid: number | null;
  uptimeSeconds: number;
  cpuPercent: number | null;
  memoryRssBytes: number;
  memoryHeapUsedBytes: number;
  diskBytes: number;
  cliVersion: string | null;
  tokenRefreshState: 'valid' | 'auto_refreshed' | 'reauth_required' | 'unknown';
}

export interface WorkerAuthLoginSession {
  workerId: string;
  status: 'idle' | 'starting' | 'awaiting_user_login' | 'completed' | 'failed';
  authUrl: string | null;
  outputTail: string[];
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
}

export interface WorkerVerifyModelResult {
  ok: boolean;
  model: string;
  conversationId: string | null;
  responsePreview: string;
  latencyMs: number;
  source: 'ls' | 'agy-cli' | 'acp';
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  error?: string;
}

export interface WorkerProvisioningPlan {
  planId: string;
  workerId: string;
  alias: string;
  envType: WorkerEnvironmentType;
  targetOsUser: string | null;
  targetDistroOrHost: string | null;
  bindHost: '127.0.0.1' | string;
  port: number;
  workerUrl: string;
  taskName: string | null;
  dataDir: string;
  requiresAdminApproval: boolean;
  requiresReboot: boolean;
  adminApprovalReason: string | null;
  elevationCommand: string | null;
  scriptPath: string | null;
  uninstallScriptPath: string | null;
  scriptPreview: string;
  securityNotes: string[];
  createdAt: string;
}

export interface ManagedWorkerRecord {
  workerId: string;
  runtimeId: string | null;
  alias: string;
  envType: WorkerEnvironmentType;
  osUser: string | null;
  distroOrHost: string | null;
  bindHost: string;
  port: number;
  workerUrl: string;
  dataDir: string;
  taskName: string | null;
  autoStartAtBoot: boolean;
  lazyStart: boolean;
  idleTimeoutMinutes: number;
  lifecycleState: WorkerLifecycleState;
  authVerified: boolean;
  isolationVerified: boolean;
  modelCallVerified: boolean;
  supportsAutoSwitch: boolean;
  verifiedEmail: string | null;
  expectedEmail: string | null;
  userTierName: string | null;
  lastModelCheckAt: string | null;
  lastModelResponsePreview: string | null;
  tokenPreview: string | null;
  telemetry: WorkerTelemetrySnapshot | null;
  plan: WorkerProvisioningPlan | null;
  lastIdleActiveAt: string | null;
  lastRestartAt: string | null;
  restartCount: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerLifecycleSnapshot {
  diagnostics: HostProvisioningDiagnostics;
  workers: ManagedWorkerRecord[];
  updatedAt: string;
}

export type AccountQuotaFreshness =
  | 'live'
  | 'cached'
  | 'reset_elapsed'
  | 'unfetched';

export interface AccountQuotaSummaryItem {
  key: string;
  accountId: string | null;
  runtimeId: string | null;
  browserProfileId: string | null;
  alias: string;
  email: string | null;
  planTier: string | null;
  sourceKind: 'active-local' | 'isolated-runtime' | 'registered-profile' | 'browser-profile';
  isActive: boolean;
  isLiveQueryable: boolean;
  supportsAutoSwitch: boolean;
  freshness: AccountQuotaFreshness;
  fetchedAt: string | null;
  fiveHourRemainingPercent: number | null;
  fiveHourResetTime: string | null;
  fiveHourResetElapsed: boolean;
  weeklyRemainingPercent: number | null;
  weeklyResetTime: string | null;
  weeklyResetElapsed: boolean;
  availablePromptCredits: number | null;
  availableFlowCredits: number | null;
  buckets: QuotaBucket[];
  modelQuotas: ModelQuotaSnapshot[];
  availableModels: string[];
  error: string | null;
}

export interface AllAccountsQuotaSummary {
  generatedAt: string;
  totalAccounts: number;
  liveAccountsCount: number;
  fetchedAccountsCount: number;
  bestAccountKey: string | null;
  soonestResetAccountKey: string | null;
  soonestResetTime: string | null;
  accounts: AccountQuotaSummaryItem[];
}

export type QuotaFailoverMetric = 'min_both' | 'five_hour' | 'weekly';

export type QuotaFailoverChromeFallbackMode = 'notify' | 'launch_chrome' | 'off';

export type QuotaFailoverTrigger =
  | 'threshold_low'
  | 'api_quota_error'
  | 'manual_failover';

export type QuotaFailoverMode =
  | 'runtime_auto'
  | 'isolated_env'
  | 'chrome_handoff'
  | 'notify_recommendation';

export type QuotaFailoverOutcome =
  | 'switched'
  | 'pending_user_action'
  | 'recommended'
  | 'skipped'
  | 'failed';

export interface QuotaFailoverPolicy {
  enabled: boolean;
  thresholdPercent: number;
  hysteresisMarginPercent: number;
  preferMetric: QuotaFailoverMetric;
  cooldownSeconds: number;
  switchOnQuotaError: boolean;
  retryFailedMessageAfterSwitch: boolean;
  chromeFallbackMode: QuotaFailoverChromeFallbackMode;
  autoWakeStoppedWorkers: boolean;
}

export interface QuotaFailoverCandidate {
  key: string;
  accountId: string | null;
  runtimeId: string | null;
  browserProfileId: string | null;
  alias: string;
  email: string | null;
  fiveHourRemainingPercent: number | null;
  weeklyRemainingPercent: number | null;
  effectiveRemainingPercent: number | null;
  supportsAutoSwitch: boolean;
  switchMechanism: 'runtime_auto' | 'isolated_env' | 'chrome_handoff';
  reason: string;
}

export interface QuotaFailoverHistoryEntry {
  id: string;
  timestamp: string;
  trigger: QuotaFailoverTrigger;
  reason: string;
  fromAccountId: string | null;
  fromRuntimeId: string | null;
  fromEmail: string | null;
  fromRemainingPercent: number | null;
  toAccountId: string | null;
  toRuntimeId: string | null;
  toEmail: string | null;
  toRemainingPercent: number | null;
  mode: QuotaFailoverMode;
  outcome: QuotaFailoverOutcome;
  retriedPrompt?: boolean;
  error?: string | null;
}

export interface QuotaFailoverSnapshot {
  policy: QuotaFailoverPolicy;
  lastEvaluatedAt: string | null;
  lastSwitchAt: string | null;
  cooldownRemainingSec: number;
  activeAccountId: string | null;
  activeRuntimeId: string | null;
  activeEmail: string | null;
  activeRemainingPercent: number | null;
  isBelowThreshold: boolean;
  recommendedTarget: QuotaFailoverCandidate | null;
  eligibleAutoTargetsCount: number;
  chromeCandidatesCount: number;
  statusNote: string;
  history: QuotaFailoverHistoryEntry[];
}

export interface QuotaFailoverExecuteResult {
  ok: boolean;
  switched: boolean;
  actionTaken: QuotaFailoverOutcome;
  mode: QuotaFailoverMode;
  message: string;
  event: QuotaFailoverHistoryEntry | null;
  snapshot: QuotaFailoverSnapshot;
}

export interface GatewayBootstrapData {
  timestamp: string;
  overview: SystemOverview;
  projects: ProjectsAndSettingsData;
  quota: AccountQuotaData;
  allAccountsQuota: AllAccountsQuotaSummary;
  conversations: ConversationListResult;
  accounts: AccountsSystemSnapshot;
  quotaFailover?: QuotaFailoverSnapshot;
}
