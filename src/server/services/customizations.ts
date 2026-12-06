import fs from 'node:fs/promises';
import path from 'node:path';
import { AntigravityApiClient, RawPlugin } from '../antigravity-api.js';
import {
  AntigravityPaths,
  isValidKebabName,
  parseFrontmatter,
  pathExists,
  readJsonFile,
  uriToLocalPath,
  writeJsonAtomic,
} from '../paths.js';
import { readGlobalConfigReadOnly } from './projects.js';
import type {
  CustomizationsInventory,
  HookEventGroup,
  HookItem,
  McpServerItem,
  PluginItem,
  RuleItem,
  SkillItem,
} from '../../shared/types.js';

const RULE_MAX_BYTES = 24_000;

interface RawPluginManifest {
  name?: string;
  displayName?: string;
  description?: string;
  version?: string;
  disabled?: boolean;
  suggestedPrompts?: string[];
}

interface RawMcpConfig {
  mcpServers?: Record<
    string,
    {
      command?: string;
      args?: string[];
      env?: Record<string, string>;
      url?: string;
      serverUrl?: string;
      headers?: Record<string, string>;
      disabled?: boolean;
    }
  >;
}

interface RawHookHandler {
  type?: string;
  command?: string;
  timeout?: number;
}

interface RawHookGroup {
  matcher?: string;
  hooks?: RawHookHandler[];
}

type RawHookSpec = {
  enabled?: boolean;
  SessionStart?: RawHookHandler[];
  PreInvocation?: RawHookHandler[];
  PostInvocation?: RawHookHandler[];
  Stop?: RawHookHandler[];
  PreToolUse?: RawHookGroup[];
  PostToolUse?: RawHookGroup[];
};

function isInsideDir(target: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(target));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function scanSkillsDir(
  skillsRoot: string,
  scope: SkillItem['scope'],
  sourceName: string,
): Promise<SkillItem[]> {
  if (!(await pathExists(skillsRoot))) return [];
  const entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  const results: SkillItem[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(skillsRoot, entry.name);
    const skillMd = path.join(skillDir, 'SKILL.md');
    if (!(await pathExists(skillMd))) continue;

    try {
      const raw = await fs.readFile(skillMd, 'utf8');
      const { meta, body } = parseFrontmatter(raw);
      const [hasScripts, hasReferences] = await Promise.all([
        pathExists(path.join(skillDir, 'scripts')),
        pathExists(path.join(skillDir, 'references')),
      ]);
      results.push({
        id: entry.name,
        name: meta.name || entry.name,
        description: meta.description || '',
        disableModelInvocation: meta['disable-model-invocation'] === 'true',
        scope,
        sourceName,
        filePath: skillMd,
        content: body.trim(),
        hasScripts,
        hasReferences,
      });
    } catch {
      // Ignore unreadable files
    }
  }
  return results;
}

async function readRuleFile(
  filePath: string,
  id: string,
  name: string,
  scope: RuleItem['scope'],
  sourceName: string,
): Promise<RuleItem | null> {
  if (!(await pathExists(filePath))) return null;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const { meta } = parseFrontmatter(raw);
    return {
      id,
      name,
      scope,
      sourceName,
      filePath,
      sizeBytes: Buffer.byteLength(raw, 'utf8'),
      maxBytes: RULE_MAX_BYTES,
      description: meta.description || meta.summary || '',
      content: raw,
    };
  } catch {
    return null;
  }
}

async function scanRulesDir(
  dirPath: string,
  scope: RuleItem['scope'],
  sourceName: string,
): Promise<RuleItem[]> {
  if (!(await pathExists(dirPath))) return [];
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const items: RuleItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const item = await readRuleFile(
      path.join(dirPath, entry.name),
      `${scope}:${sourceName}:${entry.name}`,
      entry.name,
      scope,
      sourceName,
    );
    if (item) items.push(item);
  }
  return items;
}

async function parseHooksFile(
  filePath: string,
  scope: HookItem['scope'],
  sourceName: string,
): Promise<HookItem[]> {
  if (!(await pathExists(filePath))) return [];
  const raw = await readJsonFile<Record<string, RawHookSpec>>(filePath, {});
  if (!raw || typeof raw !== 'object') return [];

  const items: HookItem[] = [];
  for (const [hookName, spec] of Object.entries(raw)) {
    if (!spec || typeof spec !== 'object') continue;
    const events: HookEventGroup[] = [];

    for (const flatEvent of [
      'SessionStart',
      'PreInvocation',
      'PostInvocation',
      'Stop',
    ] as const) {
      const list = spec[flatEvent];
      if (Array.isArray(list) && list.length > 0) {
        events.push({
          event: flatEvent,
          commands: list.map((h) => ({
            type: h.type || 'command',
            command: h.command || '',
            timeout: h.timeout,
          })),
        });
      }
    }

    for (const groupedEvent of ['PreToolUse', 'PostToolUse'] as const) {
      const groups = spec[groupedEvent];
      if (Array.isArray(groups)) {
        for (const grp of groups) {
          events.push({
            event: groupedEvent,
            matcher: grp.matcher ?? '*',
            commands: (grp.hooks ?? []).map((h) => ({
              type: h.type || 'command',
              command: h.command || '',
              timeout: h.timeout,
            })),
          });
        }
      }
    }

    items.push({
      name: hookName,
      enabled: spec.enabled !== false,
      scope,
      sourceName,
      filePath,
      events,
    });
  }
  return items;
}

async function parseMcpConfigFile(
  filePath: string,
  scope: McpServerItem['scope'],
  pluginName?: string,
): Promise<McpServerItem[]> {
  if (!(await pathExists(filePath))) return [];
  const raw = await readJsonFile<RawMcpConfig>(filePath, {});
  const servers = raw.mcpServers ?? {};
  const list: McpServerItem[] = [];

  for (const [name, cfg] of Object.entries(servers)) {
    if (!cfg || typeof cfg !== 'object') continue;
    const url = cfg.url || cfg.serverUrl;
    const transport: 'stdio' | 'http' = url ? 'http' : 'stdio';
    list.push({
      name,
      runtimeName: pluginName ? `${pluginName}_${name}` : name,
      scope,
      pluginName,
      transport,
      command: cfg.command,
      args: cfg.args,
      url,
      envKeys: Object.keys(cfg.env ?? {}),
      headerKeys: Object.keys(cfg.headers ?? {}),
      disabled: Boolean(cfg.disabled),
      filePath,
    });
  }
  return list;
}

async function discoverPluginDirs(
  rootDir: string,
  isGlobal: boolean,
  isBuiltin: boolean,
): Promise<
  Array<{
    dirPath: string;
    dir: string;
    isGlobal: boolean;
    isBuiltin: boolean;
  }>
> {
  if (!(await pathExists(rootDir))) return [];
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  const results: Array<{
    dirPath: string;
    dir: string;
    isGlobal: boolean;
    isBuiltin: boolean;
  }> = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(rootDir, entry.name);
    const hasManifest =
      (await pathExists(path.join(dirPath, 'plugin.json'))) ||
      (await pathExists(path.join(dirPath, '.antigravity-plugin', 'plugin.json')));
    if (hasManifest) {
      results.push({ dirPath, dir: entry.name, isGlobal, isBuiltin });
    }
  }
  return results;
}

export async function getCustomizationsInventory(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  options: { skipLs?: boolean } = {},
): Promise<CustomizationsInventory> {
  const globalConfig = await readGlobalConfigReadOnly(paths);
  const pluginStateMap = globalConfig.plugins ?? {};

  // 1. Discover plugins on disk (concurrently)
  const [globalPlugins, builtinPlugins, workspacePlugins] = await Promise.all([
    discoverPluginDirs(path.join(paths.configDir, 'plugins'), true, false),
    discoverPluginDirs(
      path.join(paths.appDataDir, 'builtin', 'plugins'),
      false,
      true,
    ),
    Promise.all(
      paths.workspaceDirs.map((ws) =>
        discoverPluginDirs(path.join(ws, '.agents', 'plugins'), false, false),
      ),
    ).then((nested) => nested.flat()),
  ]);
  const pluginCandidates = [
    ...globalPlugins,
    ...builtinPlugins,
    ...workspacePlugins,
  ];

  // Also query GetAllPlugins if LS is available
  let lsPluginsAvailable = false;
  let lsError: string | undefined;
  const lsPluginByDir = new Map<string, RawPlugin>();

  if (!options.skipLs && api.isConfigured()) {
    try {
      const workspaceUris = paths.workspaceDirs.map((d) =>
        `file:///${d.replace(/\\/g, '/')}`,
      );
      const res = await api.callLanguageServerService<{
        plugins?: RawPlugin[];
      }>('GetAllPlugins', workspaceUris.length > 0 ? { workspaceUris } : {});
      lsPluginsAvailable = true;
      for (const p of res.plugins ?? []) {
        const local = uriToLocalPath(p.path || '');
        const dir = path.basename(local || p.path || p.name || '');
        if (dir) lsPluginByDir.set(dir, p);
      }
    } catch (err) {
      lsError = err instanceof Error ? err.message : String(err);
    }
  }

  const plugins: PluginItem[] = [];
  const seenPluginDirs = new Set<string>();

  for (const cand of pluginCandidates) {
    seenPluginDirs.add(cand.dir);
    const manifestPath = (await pathExists(
      path.join(cand.dirPath, '.antigravity-plugin', 'plugin.json'),
    ))
      ? path.join(cand.dirPath, '.antigravity-plugin', 'plugin.json')
      : path.join(cand.dirPath, 'plugin.json');
    const manifestRawText = await fs
      .readFile(manifestPath, 'utf8')
      .catch(() => '{}');
    const manifest = await readJsonFile<RawPluginManifest>(manifestPath, {});
    const lsMatch = lsPluginByDir.get(cand.dir);

    const pluginName = manifest.name || lsMatch?.name || cand.dir;
    const configEntry = pluginStateMap[cand.dir];
    const disabled =
      lsMatch?.disabled !== undefined
        ? Boolean(lsMatch.disabled)
        : configEntry?.enabled !== undefined
          ? !configEntry.enabled
          : Boolean(manifest.disabled);

    const [pluginSkills, pluginRules, pluginHooks, pluginMcp] =
      await Promise.all([
        scanSkillsDir(path.join(cand.dirPath, 'skills'), 'plugin', pluginName),
        scanRulesDir(path.join(cand.dirPath, 'rules'), 'plugin', pluginName),
        parseHooksFile(path.join(cand.dirPath, 'hooks.json'), 'plugin', pluginName),
        parseMcpConfigFile(
          path.join(cand.dirPath, 'mcp_config.json'),
          'plugin',
          pluginName,
        ),
      ]);

    const agentsDir = path.join(cand.dirPath, 'agents');
    let agentNames: string[] = [];
    if (await pathExists(agentsDir)) {
      const entries = await fs.readdir(agentsDir, { withFileTypes: true });
      agentNames = entries
        .filter((e) => e.isFile() && e.name.endsWith('.md'))
        .map((e) => e.name.replace(/\.md$/, ''));
    }

    plugins.push({
      name: pluginName,
      displayName: manifest.displayName || pluginName,
      dir: cand.dir,
      path: cand.dirPath,
      description: manifest.description || '',
      version: manifest.version || '',
      disabled,
      isGlobal: cand.isGlobal,
      isBuiltin: cand.isBuiltin,
      skills: pluginSkills.map((s) => s.name),
      agents: agentNames,
      rules: pluginRules.map((r) => r.name),
      hasHooks: pluginHooks.length > 0,
      mcpServers: pluginMcp.map((m) => m.name),
      suggestedPrompts: Array.isArray(manifest.suggestedPrompts)
        ? manifest.suggestedPrompts
        : [],
      manifestJson: manifestRawText,
    });
  }

  // Include any LS-only plugins not already found
  for (const [dir, lsP] of lsPluginByDir.entries()) {
    if (seenPluginDirs.has(dir)) continue;
    const localPath = uriToLocalPath(lsP.path || '');
    plugins.push({
      name: lsP.name || dir,
      displayName: lsP.name || dir,
      dir,
      path: localPath || lsP.path || '',
      description: '',
      version: '',
      disabled: Boolean(lsP.disabled),
      isGlobal: Boolean(lsP.isGlobal),
      isBuiltin: (lsP.path || '').includes('/builtin/plugins/'),
      skills: (lsP.skills ?? []).map((s) => s.name || '').filter(Boolean),
      agents: (lsP.agents ?? [])
        .map((a) => a.agent?.name || a.name || '')
        .filter(Boolean),
      rules: (lsP.rules ?? [])
        .map((r) => path.basename(r.absolutePath || r.name || ''))
        .filter(Boolean),
      hasHooks: Boolean(lsP.hooksJson && lsP.hooksJson.length > 0),
      mcpServers: (lsP.mcpServers ?? [])
        .map((m) => m.originalServerName || m.serverName || m.name || '')
        .filter(Boolean),
      suggestedPrompts: [],
      manifestJson: '{}',
    });
  }

  // 2. Skills (global, antigravity/skills, builtin, workspace, plugins)
  const skills: SkillItem[] = [
    ...(await scanSkillsDir(
      path.join(paths.configDir, 'skills'),
      'global',
      'Global (~/.gemini/config)',
    )),
    ...(await scanSkillsDir(
      path.join(paths.appDataDir, 'skills'),
      'global',
      'App Data (~/.gemini/antigravity)',
    )),
    ...(await scanSkillsDir(
      path.join(paths.appDataDir, 'builtin', 'skills'),
      'builtin',
      'Built-in',
    )),
  ];

  for (const ws of paths.workspaceDirs) {
    skills.push(
      ...(await scanSkillsDir(
        path.join(ws, '.agents', 'skills'),
        'workspace',
        `Workspace (${path.basename(ws)})`,
      )),
    );
  }

  for (const cand of pluginCandidates) {
    const pObj = plugins.find((p) => p.dir === cand.dir);
    skills.push(
      ...(await scanSkillsDir(
        path.join(cand.dirPath, 'skills'),
        'plugin',
        pObj?.name || cand.dir,
      )),
    );
  }

  // 3. Rules
  const rules: RuleItem[] = [];
  const rootGemini = await readRuleFile(
    path.join(paths.geminiDir, 'GEMINI.md'),
    'root:gemini-md',
    'GEMINI.md (Global)',
    'root',
    '~/.gemini',
  );
  if (rootGemini) rules.push(rootGemini);
  rules.push(
    ...(await scanRulesDir(
      path.join(paths.configDir, 'rules'),
      'global',
      'Global (~/.gemini/config)',
    )),
  );
  for (const ws of paths.workspaceDirs) {
    const wsLabel = path.basename(ws);
    for (const fileName of ['GEMINI.md', 'AGENTS.md']) {
      const r = await readRuleFile(
        path.join(ws, fileName),
        `workspace:${ws}:${fileName}`,
        `${fileName} (${wsLabel})`,
        'workspace',
        wsLabel,
      );
      if (r) rules.push(r);
    }
    rules.push(
      ...(await scanRulesDir(
        path.join(ws, '.agents', 'rules'),
        'workspace',
        wsLabel,
      )),
    );
  }
  for (const cand of pluginCandidates) {
    const pObj = plugins.find((p) => p.dir === cand.dir);
    rules.push(
      ...(await scanRulesDir(
        path.join(cand.dirPath, 'rules'),
        'plugin',
        pObj?.name || cand.dir,
      )),
    );
  }

  // 4. Hooks
  const hooks: HookItem[] = [
    ...(await parseHooksFile(
      path.join(paths.configDir, 'hooks.json'),
      'global',
      'Global (~/.gemini/config)',
    )),
  ];
  for (const ws of paths.workspaceDirs) {
    hooks.push(
      ...(await parseHooksFile(
        path.join(ws, '.agents', 'hooks.json'),
        'workspace',
        path.basename(ws),
      )),
    );
  }
  for (const cand of pluginCandidates) {
    const pObj = plugins.find((p) => p.dir === cand.dir);
    hooks.push(
      ...(await parseHooksFile(
        path.join(cand.dirPath, 'hooks.json'),
        'plugin',
        pObj?.name || cand.dir,
      )),
    );
  }

  // 5. MCP Servers
  const mcpServers: McpServerItem[] = [
    ...(await parseMcpConfigFile(
      path.join(paths.configDir, 'mcp_config.json'),
      'global',
    )),
  ];
  for (const cand of pluginCandidates) {
    const pObj = plugins.find((p) => p.dir === cand.dir);
    mcpServers.push(
      ...(await parseMcpConfigFile(
        path.join(cand.dirPath, 'mcp_config.json'),
        'plugin',
        pObj?.name || cand.dir,
      )),
    );
  }

  return {
    skills,
    rules,
    plugins,
    hooks,
    mcpServers,
    lsPluginsAvailable,
    lsError,
  };
}

export async function saveSkill(
  paths: AntigravityPaths,
  input: {
    scope: 'global' | 'workspace';
    workspaceDir?: string;
    id: string;
    name?: string;
    description: string;
    disableModelInvocation?: boolean;
    body: string;
  },
): Promise<{ filePath: string }> {
  const id = input.id.trim();
  if (!isValidKebabName(id)) {
    throw new Error(
      'Skill ID must be lowercase kebab-case (e.g., my-custom-skill).',
    );
  }
  const baseDir =
    input.scope === 'workspace' && input.workspaceDir
      ? path.join(path.resolve(input.workspaceDir), '.agents', 'skills')
      : path.join(paths.configDir, 'skills');

  const skillDir = path.join(baseDir, id);
  await fs.mkdir(skillDir, { recursive: true });
  const filePath = path.join(skillDir, 'SKILL.md');

  const skillName = (input.name?.trim() || id).replace(/[\r\n]/g, ' ');
  const desc = input.description.trim().replace(/\r?\n/g, ' ');
  const frontmatterLines = [
    '---',
    `name: ${skillName}`,
    `description: ${JSON.stringify(desc)}`,
  ];
  if (input.disableModelInvocation) {
    frontmatterLines.push('disable-model-invocation: true');
  }
  frontmatterLines.push('---', '');

  await fs.writeFile(
    filePath,
    frontmatterLines.join('\n') + input.body.trim() + '\n',
    'utf8',
  );
  return { filePath };
}

export async function deleteSkill(
  paths: AntigravityPaths,
  filePath: string,
): Promise<{ deleted: true }> {
  const resolved = path.resolve(filePath);
  const allowedRoots = [
    path.join(paths.configDir, 'skills'),
    path.join(paths.appDataDir, 'skills'),
    ...paths.workspaceDirs.map((w) => path.join(w, '.agents', 'skills')),
  ];
  if (!allowedRoots.some((root) => isInsideDir(resolved, root))) {
    throw new Error('Can only delete user or workspace skills (not built-in skills).');
  }
  const skillDir = path.dirname(resolved);
  await fs.rm(skillDir, { recursive: true, force: true });
  return { deleted: true };
}

export async function saveRule(
  paths: AntigravityPaths,
  input: {
    filePath?: string;
    scope: 'global' | 'workspace';
    workspaceDir?: string;
    fileName: string;
    content: string;
  },
): Promise<{ filePath: string; sizeBytes: number }> {
  let targetPath: string;
  if (input.filePath) {
    targetPath = path.resolve(input.filePath);
    const allowed = [
      path.join(paths.geminiDir, 'GEMINI.md'),
      ...paths.workspaceDirs.map((w) => path.join(w, 'GEMINI.md')),
      ...paths.workspaceDirs.map((w) => path.join(w, 'AGENTS.md')),
    ].map((p) => path.resolve(p));
    const allowedDirs = [
      path.join(paths.configDir, 'rules'),
      ...paths.workspaceDirs.map((w) => path.join(w, '.agents', 'rules')),
    ];
    if (
      !allowed.includes(targetPath) &&
      !allowedDirs.some((d) => isInsideDir(targetPath, d))
    ) {
      throw new Error('Target rule path is outside editable rule directories.');
    }
  } else {
    const cleanName = path.basename(input.fileName.trim());
    if (!cleanName || !cleanName.endsWith('.md')) {
      throw new Error('Rule filename must end with .md');
    }
    const baseDir =
      input.scope === 'workspace' && input.workspaceDir
        ? path.join(path.resolve(input.workspaceDir), '.agents', 'rules')
        : path.join(paths.configDir, 'rules');
    await fs.mkdir(baseDir, { recursive: true });
    targetPath = path.join(baseDir, cleanName);
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, input.content, 'utf8');
  return {
    filePath: targetPath,
    sizeBytes: Buffer.byteLength(input.content, 'utf8'),
  };
}

export async function toggleHook(
  paths: AntigravityPaths,
  input: { filePath: string; hookName: string; enabled: boolean },
): Promise<{ filePath: string; enabled: boolean }> {
  const resolved = path.resolve(input.filePath);
  const allowed = [
    path.join(paths.configDir, 'hooks.json'),
    ...paths.workspaceDirs.map((w) => path.join(w, '.agents', 'hooks.json')),
  ].map((p) => path.resolve(p));

  if (!allowed.includes(resolved)) {
    throw new Error('Can only toggle global or workspace hooks.json entries.');
  }
  const current = await readJsonFile<Record<string, RawHookSpec>>(resolved, {});
  if (!current[input.hookName]) {
    throw new Error(`Hook '${input.hookName}' not found.`);
  }
  current[input.hookName] = {
    ...current[input.hookName],
    enabled: input.enabled,
  };
  await writeJsonAtomic(resolved, current);
  return { filePath: resolved, enabled: input.enabled };
}

export async function saveHook(
  paths: AntigravityPaths,
  input: {
    scope: 'global' | 'workspace';
    workspaceDir?: string;
    hookName: string;
    event:
      | 'SessionStart'
      | 'PreToolUse'
      | 'PostToolUse'
      | 'PreInvocation'
      | 'PostInvocation'
      | 'Stop';
    matcher?: string;
    command: string;
    timeout?: number;
    enabled?: boolean;
  },
): Promise<{ filePath: string }> {
  const hookName = input.hookName.trim();
  if (!hookName) throw new Error('Hook name is required.');
  if (!input.command.trim()) throw new Error('Hook command is required.');

  const filePath =
    input.scope === 'workspace' && input.workspaceDir
      ? path.join(path.resolve(input.workspaceDir), '.agents', 'hooks.json')
      : path.join(paths.configDir, 'hooks.json');

  const current = await readJsonFile<Record<string, RawHookSpec>>(filePath, {});
  const handler: RawHookHandler = {
    type: 'command',
    command: input.command.trim(),
    timeout: input.timeout ?? 15,
  };

  const spec: RawHookSpec = {
    ...(current[hookName] ?? {}),
    enabled: input.enabled ?? true,
  };

  if (input.event === 'PreToolUse' || input.event === 'PostToolUse') {
    const existing = Array.isArray(spec[input.event]) ? [...spec[input.event]!] : [];
    existing.push({
      matcher: input.matcher?.trim() || '*',
      hooks: [handler],
    });
    spec[input.event] = existing;
  } else {
    const existing = Array.isArray(spec[input.event]) ? [...spec[input.event]!] : [];
    existing.push(handler);
    spec[input.event] = existing;
  }

  current[hookName] = spec;
  await writeJsonAtomic(filePath, current);
  return { filePath };
}

export async function deleteHook(
  paths: AntigravityPaths,
  input: { filePath: string; hookName: string },
): Promise<{ deleted: true }> {
  const resolved = path.resolve(input.filePath);
  const allowed = [
    path.join(paths.configDir, 'hooks.json'),
    ...paths.workspaceDirs.map((w) => path.join(w, '.agents', 'hooks.json')),
  ].map((p) => path.resolve(p));

  if (!allowed.includes(resolved)) {
    throw new Error('Can only delete hooks in global or workspace hooks.json.');
  }
  const current = await readJsonFile<Record<string, RawHookSpec>>(resolved, {});
  delete current[input.hookName];
  await writeJsonAtomic(resolved, current);
  return { deleted: true };
}

export async function saveMcpServer(
  paths: AntigravityPaths,
  input: {
    name: string;
    transport: 'stdio' | 'http';
    command?: string;
    args?: string[];
    url?: string;
    disabled?: boolean;
  },
): Promise<{ filePath: string }> {
  const name = input.name.trim();
  if (!name) throw new Error('Server name is required.');
  const filePath = path.join(paths.configDir, 'mcp_config.json');
  const current = await readJsonFile<RawMcpConfig>(filePath, {});
  const servers = { ...(current.mcpServers ?? {}) };
  const prev = servers[name] ?? {};

  if (input.transport === 'http') {
    if (!input.url?.trim()) throw new Error('HTTP URL is required.');
    servers[name] = {
      ...(prev.headers ? { headers: prev.headers } : {}),
      url: input.url.trim(),
      ...(input.disabled ? { disabled: true } : {}),
    };
  } else {
    if (!input.command?.trim()) throw new Error('Command is required.');
    servers[name] = {
      ...(prev.env ? { env: prev.env } : {}),
      command: input.command.trim(),
      args: input.args ?? [],
      ...(input.disabled ? { disabled: true } : {}),
    };
  }

  await writeJsonAtomic(filePath, { ...current, mcpServers: servers });
  return { filePath };
}

export async function toggleMcpServer(
  paths: AntigravityPaths,
  input: { name: string; disabled: boolean },
): Promise<{ filePath: string; disabled: boolean }> {
  const filePath = path.join(paths.configDir, 'mcp_config.json');
  const current = await readJsonFile<RawMcpConfig>(filePath, {});
  const servers = { ...(current.mcpServers ?? {}) };
  if (!servers[input.name]) {
    throw new Error(`MCP server '${input.name}' not found in global mcp_config.json.`);
  }
  if (input.disabled) {
    servers[input.name] = { ...servers[input.name], disabled: true };
  } else {
    const next = { ...servers[input.name] };
    delete next.disabled;
    servers[input.name] = next;
  }
  await writeJsonAtomic(filePath, { ...current, mcpServers: servers });
  return { filePath, disabled: input.disabled };
}

export async function deleteMcpServer(
  paths: AntigravityPaths,
  name: string,
): Promise<{ deleted: true }> {
  const filePath = path.join(paths.configDir, 'mcp_config.json');
  const current = await readJsonFile<RawMcpConfig>(filePath, {});
  const servers = { ...(current.mcpServers ?? {}) };
  delete servers[name];
  await writeJsonAtomic(filePath, { ...current, mcpServers: servers });
  return { deleted: true };
}

export async function refreshMcpServer(
  api: AntigravityApiClient,
  serverName: string,
): Promise<{ refreshed: true; serverName: string }> {
  await api.callLanguageServerService('RefreshMcpServers', { serverName });
  return { refreshed: true, serverName };
}

export async function scaffoldPlugin(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  input: {
    name: string;
    displayName: string;
    description: string;
    withSkill?: boolean;
    withRule?: boolean;
    withHooks?: boolean;
  },
): Promise<{ pluginDir: string; dir: string }> {
  const name = input.name.trim();
  if (!isValidKebabName(name)) {
    throw new Error('Plugin name must be lowercase kebab-case.');
  }
  const inventory = await getCustomizationsInventory(api, paths);
  if (inventory.plugins.some((p) => p.name === name || p.dir === name)) {
    throw new Error(`Plugin '${name}' already exists.`);
  }

  const pluginDir = path.join(paths.configDir, 'plugins', name);
  await fs.mkdir(pluginDir, { recursive: true });

  const manifest = {
    $schema: 'https://antigravity.google/schemas/v1/plugin.json',
    name,
    displayName: input.displayName.trim() || name,
    version: '1.0.0',
    description: input.description.trim(),
    suggestedPrompts: [
      `${input.displayName || name} 기능 요약해줘`,
    ],
  };
  await writeJsonAtomic(path.join(pluginDir, 'plugin.json'), manifest);
  await fs.writeFile(
    path.join(pluginDir, 'README.md'),
    `# ${manifest.displayName}\n\n${manifest.description}\n`,
    'utf8',
  );

  if (input.withSkill) {
    const skillDir = path.join(pluginDir, 'skills', name);
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${JSON.stringify(manifest.description)}\n---\n\n# ${manifest.displayName}\n\n여기에 스킬 지침을 작성하세요.\n`,
      'utf8',
    );
  }

  if (input.withRule) {
    const rulesDir = path.join(pluginDir, 'rules');
    await fs.mkdir(rulesDir, { recursive: true });
    await fs.writeFile(
      path.join(rulesDir, 'AGENTS.md'),
      `# ${manifest.displayName} Rules\n\n- 여기에 항상 적용할 규칙을 작성하세요.\n`,
      'utf8',
    );
  }

  if (input.withHooks) {
    await writeJsonAtomic(path.join(pluginDir, 'hooks.json'), {});
  }

  return { pluginDir, dir: name };
}
