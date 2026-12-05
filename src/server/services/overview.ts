import fs from 'node:fs/promises';
import path from 'node:path';
import { AntigravityApiClient } from '../antigravity-api.js';
import { AntigravityPaths, getDirectorySizeBytes, pathExists } from '../paths.js';
import { listProjects } from './projects.js';
import { getCustomizationsInventory } from './customizations.js';
import { listAutomations } from './automations.js';
import { listTemplates } from './templates.js';
import { listConversations } from './conversations.js';
import type { SystemOverview } from '../../shared/types.js';

export async function getSystemOverview(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
): Promise<SystemOverview> {
  const conn = api.getConnectionInfo();
  const health = await api.checkHealth();

  const [
    projects,
    customizations,
    automations,
    templates,
    activeConvs,
    archivedConvs,
    brainSizeBytes,
    sidecarDataSizeBytes,
    scratchSizeBytes,
  ] = await Promise.all([
    listProjects(paths),
    getCustomizationsInventory(api, paths),
    listAutomations(paths),
    listTemplates(paths),
    listConversations(api, paths, { pageSize: 100, includeArchived: false }),
    listConversations(api, paths, { pageSize: 100, includeArchived: true }),
    getDirectorySizeBytes(path.join(paths.appDataDir, 'brain'), 2),
    getDirectorySizeBytes(path.join(paths.appDataDir, 'sidecar_data'), 3),
    getDirectorySizeBytes(path.join(paths.appDataDir, 'scratch'), 2),
  ]);

  let brainConversationsCount = 0;
  const brainDir = path.join(paths.appDataDir, 'brain');
  if (await pathExists(brainDir)) {
    const entries = await fs.readdir(brainDir, { withFileTypes: true });
    brainConversationsCount = entries.filter((e) => e.isDirectory()).length;
  }

  const runningCount = activeConvs.lsConnected
    ? activeConvs.conversations.filter((c) => c.runState === 'RUN_STATE_RUNNING')
        .length
    : null;
  const archivedOnlyCount =
    archivedConvs.lsConnected && activeConvs.lsConnected
      ? Math.max(
          0,
          archivedConvs.conversations.filter((c) => c.archived).length,
        )
      : null;

  return {
    timestamp: new Date().toISOString(),
    environment: {
      platform: process.platform,
      nodeVersion: process.version,
      geminiDir: paths.geminiDir,
      configDir: paths.configDir,
      appDataDir: paths.appDataDir,
      pluginDataDir: paths.pluginDataDir,
      activeProjectId: process.env.ANTIGRAVITY_PROJECT_ID?.trim() || null,
      activeConversationId:
        process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || null,
      lsConnected: health.ok && conn.csrfConfigured,
      lsAddressConfigured: conn.addressConfigured,
      lsCsrfConfigured: conn.csrfConfigured,
      lsHealth: {
        status: health.status,
        instanceId: health.instanceId,
        error: health.error,
      },
      lsVersion: process.env.ANTIGRAVITY_LS_VERSION?.trim() || null,
    },
    counts: {
      conversationsActive: activeConvs.lsConnected
        ? activeConvs.conversations.length
        : null,
      conversationsRunning: runningCount,
      conversationsArchived: archivedOnlyCount,
      projects: projects.length,
      skills: customizations.skills.length,
      rules: customizations.rules.length,
      plugins: customizations.plugins.length,
      pluginsEnabled: customizations.plugins.filter((p) => !p.disabled).length,
      hooks: customizations.hooks.length,
      mcpServers: customizations.mcpServers.length,
      automations: automations.length,
      automationsEnabled: automations.filter((a) => a.enabled).length,
      templates: templates.length,
    },
    storage: {
      brainConversationsCount,
      brainSizeBytes,
      sidecarDataSizeBytes,
      scratchSizeBytes,
    },
  };
}
