import fs from 'node:fs/promises';
import path from 'node:path';
import {
  AntigravityPaths,
  pathExists,
  readJsonFile,
  uriToLocalPath,
} from '../paths.js';
import type {
  GlobalSettingsSummary,
  ProjectFolder,
  ProjectItem,
  ProjectsAndSettingsData,
} from '../../shared/types.js';

interface RawProjectFile {
  id?: string;
  name?: string;
  projectResources?: {
    resources?: Array<{
      folderUri?: string;
    }>;
  };
  permissionGrants?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  isWorkspaceOnly?: boolean;
}

interface RawConfigJson {
  userSettings?: {
    autoExecutionPolicy?: string;
    enableTerminalSandbox?: boolean;
    nonWorkspaceFileAccessPolicy?: string;
    artifactReviewMode?: string;
    remoteControlEnabled?: boolean;
    remoteControlHostname?: string;
    globalPermissionGrants?: unknown;
  };
  plugins?: Record<string, { enabled?: boolean }>;
  sidecars?: Record<string, { enabled?: boolean; projectId?: string }>;
}

export async function readGlobalConfigReadOnly(
  paths: AntigravityPaths,
): Promise<RawConfigJson> {
  const configPath = path.join(paths.configDir, 'config.json');
  return readJsonFile<RawConfigJson>(configPath, {});
}

function normalizePermissionGrants(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item));
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>).map(
      ([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`,
    );
  }
  return [];
}

export async function listProjects(
  paths: AntigravityPaths,
): Promise<ProjectItem[]> {
  const projectsDir = path.join(paths.configDir, 'projects');
  if (!(await pathExists(projectsDir))) return [];

  const entries = await fs.readdir(projectsDir, { withFileTypes: true });
  const projects: ProjectItem[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const filePath = path.join(projectsDir, entry.name);
    const raw = await readJsonFile<RawProjectFile | null>(filePath, null);
    if (!raw || typeof raw !== 'object') continue;

    const id = raw.id || entry.name.replace(/\.json$/, '');
    const resources = raw.projectResources?.resources ?? [];
    const folders: ProjectFolder[] = [];

    for (const r of resources) {
      const uri = r.folderUri ?? '';
      if (!uri) continue;
      const localPath = uriToLocalPath(uri);
      const exists = localPath ? await pathExists(localPath) : false;
      const isGit =
        exists && localPath ? await pathExists(path.join(localPath, '.git')) : false;
      folders.push({ uri, localPath, exists, isGit });
    }

    projects.push({
      id,
      name: raw.name || (id === 'outside-of-project' ? 'Outside of Project' : id),
      folders,
      isWorkspaceOnly: Boolean(raw.isWorkspaceOnly),
      settings: raw.settings ?? {},
      permissionGrants: raw.permissionGrants ?? {},
      filePath,
    });
  }

  projects.sort((a, b) => a.name.localeCompare(b.name));
  return projects;
}

export async function getGlobalSettingsSummary(
  paths: AntigravityPaths,
): Promise<GlobalSettingsSummary> {
  const configPath = path.join(paths.configDir, 'config.json');
  const raw = await readGlobalConfigReadOnly(paths);
  const us = raw.userSettings ?? {};

  const cliSettingsPath = path.join(
    paths.geminiDir,
    'antigravity-cli',
    'settings.json',
  );
  const cliSettings = (await pathExists(cliSettingsPath))
    ? await readJsonFile<Record<string, unknown> | null>(cliSettingsPath, null)
    : null;

  return {
    autoExecutionPolicy: us.autoExecutionPolicy ?? null,
    enableTerminalSandbox:
      typeof us.enableTerminalSandbox === 'boolean'
        ? us.enableTerminalSandbox
        : null,
    nonWorkspaceFileAccessPolicy: us.nonWorkspaceFileAccessPolicy ?? null,
    artifactReviewMode: us.artifactReviewMode ?? null,
    remoteControlEnabled:
      typeof us.remoteControlEnabled === 'boolean'
        ? us.remoteControlEnabled
        : null,
    remoteControlHostname: us.remoteControlHostname ?? null,
    globalPermissionGrants: normalizePermissionGrants(us.globalPermissionGrants),
    cliSettings,
    configPath,
  };
}

export async function getProjectsAndSettings(
  paths: AntigravityPaths,
): Promise<ProjectsAndSettingsData> {
  const [projects, globalSettings] = await Promise.all([
    listProjects(paths),
    getGlobalSettingsSummary(paths),
  ]);
  return { projects, globalSettings };
}
