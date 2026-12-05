import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AntigravityPaths,
  isValidKebabName,
  pathExists,
  readJsonFile,
  writeJsonAtomic,
} from '../paths.js';
import { readGlobalConfigReadOnly } from './projects.js';
import { listTemplates } from './templates.js';
import type {
  AutomationItem,
  CustomAgentItem,
  OrchestrationData,
  SidecarLogFile,
} from '../../shared/types.js';

interface RawSidecarJson {
  display_name?: string;
  description?: string;
  builtin?: string;
  command?: string;
  args?: string[];
  restart_policy?: string;
  agent_permissions?: {
    workspace_uris?: string[];
    access_grants?: string[];
  };
}

function parseAutomationArgs(raw: RawSidecarJson): {
  kind: 'schedule' | 'command';
  cron: string | null;
  reuseConversation: boolean;
  prompt: string | null;
} {
  const args = Array.isArray(raw.args) ? raw.args : [];
  if (raw.builtin === 'schedule') {
    const cron = args[0] ?? null;
    const reuseConversation = args.includes('--reuse-conversation');
    const sepIdx = args.indexOf('--');
    const prompt =
      sepIdx >= 0 && sepIdx + 1 < args.length
        ? args.slice(sepIdx + 1).join(' ')
        : args.includes('new-conversation')
          ? args[args.length - 1] ?? null
          : null;
    return { kind: 'schedule', cron, reuseConversation, prompt };
  }
  return {
    kind: 'command',
    cron: null,
    reuseConversation: false,
    prompt: null,
  };
}

async function readSidecarRuntimeStats(
  paths: AntigravityPaths,
  sidecarId: string,
): Promise<{ latestLogs: SidecarLogFile[]; recentEventsCount: number }> {
  const safeFolder = sidecarId.replace(/\//g, path.sep);
  const dataRoot = path.join(paths.appDataDir, 'sidecar_data', safeFolder);
  const logsDir = path.join(dataRoot, 'logs');
  const eventsDir = path.join(dataRoot, 'events');

  const latestLogs: SidecarLogFile[] = [];
  if (await pathExists(logsDir)) {
    const entries = await fs.readdir(logsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const p = path.join(logsDir, entry.name);
      try {
        const st = await fs.stat(p);
        latestLogs.push({
          name: entry.name,
          path: p,
          sizeBytes: st.size,
          modifiedAt: st.mtime.toISOString(),
        });
      } catch {
        // Ignore transient logs
      }
    }
    latestLogs.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  }

  let recentEventsCount = 0;
  if (await pathExists(eventsDir)) {
    try {
      const entries = await fs.readdir(eventsDir);
      recentEventsCount = entries.length;
    } catch {
      recentEventsCount = 0;
    }
  }

  return { latestLogs: latestLogs.slice(0, 8), recentEventsCount };
}

export async function listAutomations(
  paths: AntigravityPaths,
): Promise<AutomationItem[]> {
  const globalConfig = await readGlobalConfigReadOnly(paths);
  const sidecarConfig = globalConfig.sidecars ?? {};
  const results: AutomationItem[] = [];

  // Global sidecars
  const globalDir = path.join(paths.configDir, 'sidecars');
  if (await pathExists(globalDir)) {
    const entries = await fs.readdir(globalDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const filePath = path.join(globalDir, entry.name, 'sidecar.json');
      if (!(await pathExists(filePath))) continue;
      const raw = await readJsonFile<RawSidecarJson | null>(filePath, null);
      if (!raw) continue;
      const parsed = parseAutomationArgs(raw);
      const runtime = await readSidecarRuntimeStats(paths, entry.name);
      const cfg = sidecarConfig[entry.name];

      results.push({
        id: entry.name,
        scope: 'global',
        displayName: raw.display_name || entry.name,
        description: raw.description || '',
        enabled: Boolean(cfg?.enabled),
        projectId: cfg?.projectId ?? null,
        kind: parsed.kind,
        cron: parsed.cron,
        reuseConversation: parsed.reuseConversation,
        prompt: parsed.prompt,
        command: raw.command ?? null,
        args: raw.args ?? [],
        restartPolicy: raw.restart_policy || 'always',
        accessGrants: raw.agent_permissions?.access_grants ?? [],
        workspaceUris: raw.agent_permissions?.workspace_uris ?? [],
        filePath,
        latestLogs: runtime.latestLogs,
        recentEventsCount: runtime.recentEventsCount,
      });
    }
  }

  // Plugin sidecars (user + builtin)
  const pluginRoots = [
    path.join(paths.configDir, 'plugins'),
    path.join(paths.appDataDir, 'builtin', 'plugins'),
  ];
  for (const root of pluginRoots) {
    if (!(await pathExists(root))) continue;
    const plugins = await fs.readdir(root, { withFileTypes: true });
    for (const pluginEntry of plugins) {
      if (!pluginEntry.isDirectory()) continue;
      const sidecarsDir = path.join(root, pluginEntry.name, 'sidecars');
      if (!(await pathExists(sidecarsDir))) continue;
      const entries = await fs.readdir(sidecarsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const filePath = path.join(sidecarsDir, entry.name, 'sidecar.json');
        if (!(await pathExists(filePath))) continue;
        const raw = await readJsonFile<RawSidecarJson | null>(filePath, null);
        if (!raw) continue;
        const fullId = `${pluginEntry.name}/${entry.name}`;
        const parsed = parseAutomationArgs(raw);
        const runtime = await readSidecarRuntimeStats(paths, fullId);
        const cfg = sidecarConfig[fullId];

        results.push({
          id: fullId,
          scope: 'plugin',
          pluginName: pluginEntry.name,
          displayName: raw.display_name || fullId,
          description: raw.description || '',
          enabled: Boolean(cfg?.enabled),
          projectId: cfg?.projectId ?? null,
          kind: parsed.kind,
          cron: parsed.cron,
          reuseConversation: parsed.reuseConversation,
          prompt: parsed.prompt,
          command: raw.command ?? null,
          args: raw.args ?? [],
          restartPolicy: raw.restart_policy || 'always',
          accessGrants: raw.agent_permissions?.access_grants ?? [],
          workspaceUris: raw.agent_permissions?.workspace_uris ?? [],
          filePath,
          latestLogs: runtime.latestLogs,
          recentEventsCount: runtime.recentEventsCount,
        });
      }
    }
  }

  return results;
}

async function scanAgentsDir(
  dirPath: string,
  scope: CustomAgentItem['scope'],
  sourceName: string,
): Promise<CustomAgentItem[]> {
  if (!(await pathExists(dirPath))) return [];
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const list: CustomAgentItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const filePath = path.join(dirPath, entry.name);
    try {
      const content = await fs.readFile(filePath, 'utf8');
      list.push({
        id: entry.name.replace(/\.md$/, ''),
        name: entry.name.replace(/\.md$/, ''),
        scope,
        sourceName,
        filePath,
        content,
      });
    } catch {
      // Ignore unreadable agent files
    }
  }
  return list;
}

export async function listCustomAgents(
  paths: AntigravityPaths,
): Promise<CustomAgentItem[]> {
  const list: CustomAgentItem[] = [
    ...(await scanAgentsDir(
      path.join(paths.configDir, 'agents'),
      'global',
      'Global (~/.gemini/config)',
    )),
  ];
  for (const ws of paths.workspaceDirs) {
    list.push(
      ...(await scanAgentsDir(
        path.join(ws, '.agents', 'agents'),
        'workspace',
        path.basename(ws),
      )),
    );
  }
  const pluginsDir = path.join(paths.configDir, 'plugins');
  if (await pathExists(pluginsDir)) {
    const entries = await fs.readdir(pluginsDir, { withFileTypes: true });
    for (const p of entries) {
      if (!p.isDirectory()) continue;
      list.push(
        ...(await scanAgentsDir(
          path.join(pluginsDir, p.name, 'agents'),
          'plugin',
          p.name,
        )),
      );
    }
  }
  return list;
}

export async function getOrchestrationData(
  paths: AntigravityPaths,
): Promise<OrchestrationData> {
  const [automations, agents, templates] = await Promise.all([
    listAutomations(paths),
    listCustomAgents(paths),
    listTemplates(paths),
  ]);
  const localTimezone =
    Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Seoul';
  return { automations, agents, templates, localTimezone };
}

export async function saveAutomation(
  paths: AntigravityPaths,
  input: {
    id: string;
    displayName: string;
    description: string;
    cron: string;
    prompt: string;
    reuseConversation?: boolean;
    workspaceUris?: string[];
    accessGrants?: string[];
  },
): Promise<{ filePath: string; id: string; displayName: string }> {
  const id = input.id.trim();
  if (!isValidKebabName(id)) {
    throw new Error('Automation ID must be lowercase kebab-case (e.g., daily-digest).');
  }
  if (!input.cron.trim()) {
    throw new Error('Cron schedule is required.');
  }
  if (!input.prompt.trim()) {
    throw new Error('Automation prompt is required.');
  }

  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Seoul';
  const rawCron = input.cron.trim();
  const cronWithTz =
    rawCron.startsWith('CRON_TZ=') || rawCron.startsWith('TZ=')
      ? rawCron
      : `CRON_TZ=${tz} ${rawCron}`;

  const args: string[] = [cronWithTz];
  if (input.reuseConversation) {
    args.push('--reuse-conversation');
  }
  args.push('agentapi', 'new-conversation', '--', input.prompt.trim());

  const sidecarDoc: RawSidecarJson = {
    builtin: 'schedule',
    args,
    restart_policy: 'always',
    display_name: input.displayName.trim() || id,
    description: input.description.trim(),
  };

  const cleanWorkspaces = (input.workspaceUris ?? []).filter(Boolean);
  const cleanGrants = (input.accessGrants ?? []).filter(Boolean);
  if (cleanWorkspaces.length > 0 || cleanGrants.length > 0) {
    sidecarDoc.agent_permissions = {
      ...(cleanWorkspaces.length > 0 ? { workspace_uris: cleanWorkspaces } : {}),
      ...(cleanGrants.length > 0 ? { access_grants: cleanGrants } : {}),
    };
  }

  const filePath = path.join(paths.configDir, 'sidecars', id, 'sidecar.json');
  await writeJsonAtomic(filePath, sidecarDoc);
  return {
    filePath,
    id,
    displayName: sidecarDoc.display_name || id,
  };
}

export async function deleteAutomation(
  paths: AntigravityPaths,
  id: string,
): Promise<{ deleted: true }> {
  const cleanId = id.trim();
  if (!isValidKebabName(cleanId)) {
    throw new Error('Only global user automations with valid IDs can be deleted.');
  }
  const targetDir = path.join(paths.configDir, 'sidecars', cleanId);
  if (!(await pathExists(targetDir))) {
    throw new Error(`Automation '${cleanId}' not found.`);
  }
  await fs.rm(targetDir, { recursive: true, force: true });
  return { deleted: true };
}

export async function readSidecarLog(
  paths: AntigravityPaths,
  sidecarId: string,
  fileName: string,
): Promise<{ content: string }> {
  const safeFile = path.basename(fileName);
  const safeSidecar = sidecarId
    .split('/')
    .map((seg) => path.basename(seg))
    .join(path.sep);
  const logPath = path.join(
    paths.appDataDir,
    'sidecar_data',
    safeSidecar,
    'logs',
    safeFile,
  );
  if (!(await pathExists(logPath))) {
    throw new Error('Log file not found.');
  }
  const content = await fs.readFile(logPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const tail = lines.slice(-200).join('\n');
  return { content: tail };
}

export async function saveCustomAgent(
  paths: AntigravityPaths,
  input: {
    scope: 'global' | 'workspace';
    workspaceDir?: string;
    id: string;
    content: string;
  },
): Promise<{ filePath: string }> {
  const id = input.id.trim();
  if (!isValidKebabName(id)) {
    throw new Error('Agent ID must be lowercase kebab-case.');
  }
  const baseDir =
    input.scope === 'workspace' && input.workspaceDir
      ? path.join(path.resolve(input.workspaceDir), '.agents', 'agents')
      : path.join(paths.configDir, 'agents');
  await fs.mkdir(baseDir, { recursive: true });
  const filePath = path.join(baseDir, `${id}.md`);
  await fs.writeFile(filePath, input.content, 'utf8');
  return { filePath };
}
