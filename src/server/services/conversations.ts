import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { AntigravityApiClient, RawConversation } from '../antigravity-api.js';
import { AntigravityPaths, pathExists, uriToLocalPath } from '../paths.js';
import { listProjects } from './projects.js';
import {
  listAgyCliConversations,
  runAgyHeadlessPrompt,
} from './quota.js';
import type {
  ChatMediaItem,
  ChatTurn,
  ConversationItem,
  ConversationLiveTask,
  ConversationListResult,
  ConversationTaskStep,
  ConversationTranscriptResult,
  LocalSessionSummary,
  SendConversationMessageResult,
  TaskStepStatus,
} from '../../shared/types.js';

const execFileAsync = promisify(execFile);

function normalizeTaskStepStatus(raw: unknown): TaskStepStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (
    s === 'in_progress' ||
    s === 'done' ||
    s === 'skipped' ||
    s === 'failed' ||
    s === 'pending'
  ) {
    return s;
  }
  return 'pending';
}

function decodeToolArgValue(raw: unknown): unknown {
  let cur: unknown = raw;
  for (let i = 0; i < 2; i++) {
    if (typeof cur !== 'string') break;
    const trimmed = cur.trim();
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
      (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ) {
      try {
        cur = JSON.parse(trimmed);
        continue;
      } catch {
        break;
      }
    }
    break;
  }
  return cur;
}

function parseTaskMdChecklist(markdown: string): ConversationTaskStep[] {
  const steps: ConversationTaskStep[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[-*]|\d+\.)\s*\[([ xX/\-])\]\s+(.+)$/);
    if (!m) continue;
    const mark = m[1].toLowerCase();
    const title = m[2].trim();
    if (!title) continue;
    const status: TaskStepStatus =
      mark === 'x'
        ? 'done'
        : mark === '/'
          ? 'in_progress'
          : mark === '-'
            ? 'skipped'
            : 'pending';
    steps.push({ title, status });
  }
  return steps;
}

function extractLiveTaskFromEntries(
  entries: RawTranscriptEntry[],
  taskMdFallback?: string | null,
): ConversationLiveTask | null {
  let latestSteps: ConversationTaskStep[] = [];
  let latestStepsAt: string | null = null;
  let latestFocus: string | null = null;
  let latestFocusAt: string | null = null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!Array.isArray(entry.tool_calls)) continue;

    for (let j = entry.tool_calls.length - 1; j >= 0; j--) {
      const tc = entry.tool_calls[j];
      if (!tc?.name) continue;
      const argsObj = decodeToolArgValue(tc.args);

      if (
        latestSteps.length === 0 &&
        tc.name === 'update_steps' &&
        argsObj &&
        typeof argsObj === 'object'
      ) {
        const rawSteps = decodeToolArgValue(
          (argsObj as { steps?: unknown }).steps,
        );
        if (Array.isArray(rawSteps)) {
          const parsedSteps = rawSteps
            .filter(
              (item): item is { title?: unknown; status?: unknown } =>
                Boolean(item) && typeof item === 'object',
            )
            .map((item) => ({
              title: String(decodeToolArgValue(item.title) ?? '').trim(),
              status: normalizeTaskStepStatus(
                decodeToolArgValue(item.status),
              ),
            }))
            .filter((s) => Boolean(s.title));
          if (parsedSteps.length > 0) {
            latestSteps = parsedSteps;
            latestStepsAt = entry.created_at ?? null;
          }
        }
      }

      if (
        latestFocus === null &&
        tc.name === 'update_focus' &&
        argsObj &&
        typeof argsObj === 'object'
      ) {
        const val = decodeToolArgValue((argsObj as { focus?: unknown }).focus);
        if (typeof val === 'string' && val.trim()) {
          latestFocus = val.trim();
          latestFocusAt = entry.created_at ?? null;
        }
      }
    }

    if (latestSteps.length > 0 && latestFocus !== null) {
      break;
    }
  }

  if (latestSteps.length > 0) {
    return {
      focus: latestFocus,
      steps: latestSteps,
      source: 'update_steps',
      updatedAt: latestStepsAt ?? latestFocusAt,
    };
  }

  if (taskMdFallback) {
    const mdSteps = parseTaskMdChecklist(taskMdFallback);
    if (mdSteps.length > 0) {
      return {
        focus: latestFocus,
        steps: mdSteps,
        source: 'task_md',
        updatedAt: latestFocusAt,
      };
    }
  }

  if (latestFocus) {
    return {
      focus: latestFocus,
      steps: [],
      source: 'update_focus',
      updatedAt: latestFocusAt,
    };
  }

  return null;
}

async function readTaskMdIfExists(
  paths: AntigravityPaths,
  cid: string,
): Promise<string | null> {
  const taskMdPath = path.join(paths.appDataDir, 'brain', cid, 'task.md');
  if (!(await pathExists(taskMdPath))) return null;
  try {
    return await fs.readFile(taskMdPath, 'utf8');
  } catch {
    return null;
  }
}

async function readLiveTaskFast(
  paths: AntigravityPaths,
  conversationId: string,
): Promise<ConversationLiveTask | null> {
  let cid: string;
  try {
    cid = sanitizeConversationId(conversationId);
  } catch {
    return null;
  }

  const compactPath = path.join(
    paths.appDataDir,
    'brain',
    cid,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  const entries: RawTranscriptEntry[] = [];
  if (await pathExists(compactPath)) {
    try {
      const fh = await fs.open(compactPath, 'r');
      try {
        const stat = await fh.stat();
        const maxTail = 96 * 1024;
        const offset = Math.max(0, stat.size - maxTail);
        const len = stat.size - offset;
        if (len > 0) {
          const buf = Buffer.alloc(len);
          await fh.read(buf, 0, len, offset);
          let text = buf.toString('utf8');
          if (offset > 0) {
            const nl = text.indexOf('\n');
            text = nl !== -1 ? text.slice(nl + 1) : '';
          }
          for (const line of text.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
              entries.push(JSON.parse(line) as RawTranscriptEntry);
            } catch {
              // ignore trailing partial line
            }
          }
        }
      } finally {
        await fh.close();
      }
    } catch {
      // ignore read failure
    }
  }

  const fromEntries = extractLiveTaskFromEntries(entries, null);
  if (fromEntries && fromEntries.steps.length > 0) {
    return fromEntries;
  }
  const md = await readTaskMdIfExists(paths, cid);
  if (md) {
    return extractLiveTaskFromEntries(entries, md);
  }
  return fromEntries;
}

export async function listLocalBrainSessions(
  paths: AntigravityPaths,
  limit = 40,
): Promise<LocalSessionSummary[]> {
  const brainDir = path.join(paths.appDataDir, 'brain');
  if (!(await pathExists(brainDir))) return [];
  const entries = await fs.readdir(brainDir, { withFileTypes: true });
  const sessions: LocalSessionSummary[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(brainDir, entry.name);
    try {
      const [stat, files, liveTask] = await Promise.all([
        fs.stat(dirPath),
        getConversationArtifactFiles(paths, entry.name),
        readLiveTaskFast(paths, entry.name),
      ]);
      sessions.push({
        id: entry.name,
        updatedAt: stat.mtime.toISOString(),
        artifactFiles: files,
        liveTask,
      });
    } catch {
      // Ignore transient directories
    }
  }

  sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return sessions.slice(0, limit);
}

async function getConversationArtifactFiles(
  paths: AntigravityPaths,
  conversationId: string,
): Promise<string[]> {
  const brainDir = path.join(paths.appDataDir, 'brain', conversationId);
  if (!(await pathExists(brainDir))) return [];
  try {
    const entries = await fs.readdir(brainDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

async function mapRawConversation(
  raw: RawConversation,
  projectMap: Map<string, string>,
  paths: AntigravityPaths,
): Promise<ConversationItem> {
  const projectId = raw.metadata?.projectId ?? '';
  const mergedTags = Array.from(
    new Set([
      ...(raw.metadata?.tags ?? []),
      ...(raw.annotations?.tags ?? []),
    ]),
  );
  const [artifactFiles, liveTask] = await Promise.all([
    getConversationArtifactFiles(paths, raw.id),
    readLiveTaskFast(paths, raw.id),
  ]);

  return {
    id: raw.id,
    title: raw.annotations?.title ?? '',
    summary: raw.state?.summary ?? '',
    runState: raw.state?.runState ?? 'RUN_STATE_IDLE',
    createTime: raw.metadata?.createTime ?? '',
    updateTime: raw.state?.updateTime ?? raw.metadata?.createTime ?? '',
    projectId,
    projectName: projectId ? (projectMap.get(projectId) ?? null) : null,
    environmentId: raw.metadata?.environmentId ?? '',
    parentConversationId: raw.metadata?.parentConversationId ?? '',
    rootConversationId: raw.metadata?.rootConversationId ?? '',
    tags: mergedTags,
    archived: Boolean(raw.annotations?.archived),
    pinned: Boolean(raw.annotations?.pinned),
    starred: Boolean(raw.annotations?.starred),
    conversationGroupId: raw.annotations?.conversationGroupId ?? '',
    artifactFiles,
    liveTask,
  };
}

const inflightListConversations = new WeakMap<
  AntigravityApiClient,
  Map<string, Promise<ConversationListResult>>
>();

export async function listConversations(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  options: {
    pageSize?: number;
    pageToken?: string;
    projectId?: string;
    tags?: string[];
    includeArchived?: boolean;
  } = {},
): Promise<ConversationListResult> {
  const canCoalesce =
    api.isConfigured() &&
    !options.pageToken &&
    !options.projectId &&
    (!options.tags || options.tags.length === 0);

  if (canCoalesce) {
    let map = inflightListConversations.get(api);
    if (!map) {
      map = new Map<string, Promise<ConversationListResult>>();
      inflightListConversations.set(api, map);
    }
    const key = `${paths.appDataDir}::${Math.min(Math.max(options.pageSize ?? 50, 1), 100)}::${Boolean(options.includeArchived)}`;
    const existing = map.get(key);
    if (existing) {
      return existing;
    }
    const pending = listConversationsUncached(api, paths, options).finally(() => {
      map?.delete(key);
    });
    map.set(key, pending);
    return pending;
  }

  return listConversationsUncached(api, paths, options);
}

async function listConversationsUncached(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  options: {
    pageSize?: number;
    pageToken?: string;
    projectId?: string;
    tags?: string[];
    includeArchived?: boolean;
  } = {},
): Promise<ConversationListResult> {
  if (!api.isConfigured()) {
    if (process.env.AGY_WORKER_MODE === '1') {
      const cliList = await listAgyCliConversations(paths);
      return {
        lsConnected: true,
        conversations: cliList.slice(0, options.pageSize ?? 50).map((c) => ({
          id: c.id,
          title: c.title === '(untitled)' ? '' : c.title,
          summary: '',
          runState:
            c.status === 'running' ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
          createTime: c.modifiedAt,
          updateTime: c.modifiedAt,
          projectId: '',
          projectName: null,
          environmentId: 'worker-cli-headless',
          parentConversationId: '',
          rootConversationId: c.id,
          tags: ['cli-headless'],
          archived: false,
          pinned: false,
          starred: false,
          conversationGroupId: '',
          artifactFiles: [],
        })),
      };
    }
    return {
      lsConnected: false,
      error:
        'Language Server 환경 변수(ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN)가 MCP 서버 프로세스에 전달되지 않아 실시간 대화 API에 연결되지 않았습니다.',
      conversations: [],
    };
  }

  try {
    const body: Record<string, unknown> = {
      pageSize: Math.min(Math.max(options.pageSize ?? 50, 1), 100),
      includeArchived: Boolean(options.includeArchived),
    };
    if (options.pageToken) body.pageToken = options.pageToken;
    if (options.projectId) body.projectId = options.projectId;
    if (options.tags && options.tags.length > 0) body.tags = options.tags;

    const [res, projects] = await Promise.all([
      api.callConversationService<{
        conversations?: RawConversation[];
        nextPageToken?: string;
      }>('ListConversations', body),
      listProjects(paths),
    ]);

    const projectMap = new Map(projects.map((p) => [p.id, p.name]));
    const items = await Promise.all(
      (res.conversations ?? []).map((c) =>
        mapRawConversation(c, projectMap, paths),
      ),
    );

    return {
      lsConnected: true,
      conversations: items,
      nextPageToken: res.nextPageToken || undefined,
    };
  } catch (err) {
    return {
      lsConnected: false,
      error: err instanceof Error ? err.message : String(err),
      conversations: [],
    };
  }
}

export async function getConversation(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  conversationId: string,
): Promise<ConversationItem> {
  const [raw, projects] = await Promise.all([
    api.callConversationService<RawConversation>('GetConversation', {
      conversationId,
    }),
    listProjects(paths),
  ]);
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));
  return mapRawConversation(raw, projectMap, paths);
}

export async function createConversation(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  input: {
    title?: string;
    model?: string;
    tags?: string[];
    projectId?: string;
    prompt?: string;
  },
): Promise<ConversationItem> {
  if (!api.isConfigured() && process.env.AGY_WORKER_MODE === '1') {
    const promptText = input.prompt?.trim() || input.title?.trim() || 'Hello';
    const cliRes = await runAgyHeadlessPrompt(paths, {
      prompt: promptText,
      model: input.model,
    });
    if (!cliRes.ok || !cliRes.conversationId) {
      throw new Error(cliRes.error || 'Headless agy prompt execution failed');
    }
    const now = new Date().toISOString();
    return {
      id: cliRes.conversationId,
      title: input.title?.trim() || promptText.slice(0, 48),
      summary: cliRes.responsePreview,
      runState: 'RUN_STATE_IDLE',
      createTime: now,
      updateTime: now,
      projectId: input.projectId ?? '',
      projectName: null,
      environmentId: 'worker-cli-headless',
      parentConversationId: '',
      rootConversationId: cliRes.conversationId,
      tags: input.tags ?? ['cli-headless'],
      archived: false,
      pinned: false,
      starred: false,
      conversationGroupId: '',
      artifactFiles: [],
    };
  }

  const body: Record<string, unknown> = {};
  if (input.title?.trim()) body.title = input.title.trim();
  if (input.model?.trim()) body.model = input.model.trim();
  if (input.tags && input.tags.length > 0) body.tags = input.tags;
  if (input.projectId?.trim()) body.projectId = input.projectId.trim();
  if (input.prompt?.trim()) body.prompt = [{ text: input.prompt.trim() }];

  const [res, projects] = await Promise.all([
    api.callConversationService<{ conversation: RawConversation }>(
      'CreateConversation',
      body,
    ),
    listProjects(paths),
  ]);
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));
  return mapRawConversation(res.conversation, projectMap, paths);
}

export async function updateConversation(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  input: {
    conversationId: string;
    title?: string;
    archived?: boolean;
    pinned?: boolean;
    starred?: boolean;
    tags?: string[];
    conversationGroupId?: string;
  },
): Promise<ConversationItem> {
  const annotations: Record<string, unknown> = {};
  if (input.title !== undefined) annotations.title = input.title;
  if (input.archived !== undefined) annotations.archived = input.archived;
  if (input.pinned !== undefined) annotations.pinned = input.pinned;
  if (input.starred !== undefined) annotations.starred = input.starred;
  if (input.tags !== undefined) annotations.tags = input.tags;
  if (input.conversationGroupId !== undefined) {
    annotations.conversationGroupId = input.conversationGroupId;
  }

  const [res, projects] = await Promise.all([
    api.callConversationService<
      RawConversation | { conversation: RawConversation }
    >('UpdateConversation', {
      conversationId: input.conversationId,
      annotations,
    }),
    listProjects(paths),
  ]);
  const raw = 'conversation' in res ? res.conversation : res;
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));
  return mapRawConversation(raw, projectMap, paths);
}

export async function deleteConversation(
  api: AntigravityApiClient,
  conversationId: string,
): Promise<{ deleted: true; conversationId: string }> {
  await api.callConversationService('DeleteConversation', { conversationId });
  return { deleted: true, conversationId };
}

export async function dispatchBatchConversations(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  tasks: Array<{
    title?: string;
    model?: string;
    tags?: string[];
    projectId?: string;
    prompt: string;
  }>,
): Promise<{
  results: Array<{
    ok: boolean;
    title?: string;
    conversation?: ConversationItem;
    error?: string;
  }>;
}> {
  const results = await Promise.all(
    tasks.map(async (task) => {
      try {
        const conv = await createConversation(api, paths, task);
        return { ok: true, title: task.title, conversation: conv };
      } catch (err) {
        return {
          ok: false,
          title: task.title,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
  return { results };
}

interface RawTranscriptEntry {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  model?: string;
  tool_calls?: Array<{ name?: string; args?: unknown }>;
  media?: Array<{ mime_type?: string; mimeType?: string; uri?: string; name?: string }>;
  truncated_fields?: string[];
}

const IMAGE_MEDIA_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

function inferMimeTypeFromUri(uri: string): string {
  const clean = uri.split('#')[0].split('?')[0].toLowerCase();
  const ext = path.extname(clean);
  if (IMAGE_MEDIA_EXT_MIME[ext]) return IMAGE_MEDIA_EXT_MIME[ext];
  if (ext === '.pdf') return 'application/pdf';
  return 'image/png';
}

function normalizeMediaUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    return uriToLocalPath(trimmed);
  }
  return trimmed;
}

function extractEntryMedia(entry: RawTranscriptEntry): ChatMediaItem[] {
  const items: ChatMediaItem[] = [];
  const seen = new Set<string>();

  const pushItem = (rawUri?: string, rawMime?: string, rawName?: string) => {
    const uri = normalizeMediaUri(rawUri ?? '');
    if (!uri) return;
    const key = uri.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const mimeType =
      (rawMime && rawMime.trim()) || inferMimeTypeFromUri(uri);
    const name =
      (rawName && rawName.trim()) ||
      path.basename(uri.split('#')[0].split('?')[0]) ||
      'image';
    items.push({ mimeType, uri, name });
  };

  if (Array.isArray(entry.media)) {
    for (const m of entry.media) {
      if (!m || typeof m.uri !== 'string') continue;
      pushItem(m.uri, m.mime_type ?? m.mimeType, m.name);
    }
  }

  if (entry.type === 'USER_INPUT' && entry.content) {
    const metaMatch = entry.content.match(
      /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/i,
    );
    if (metaMatch) {
      const uploadedRe =
        /^-\s+([^\r\n]+?\.(?:png|jpe?g|webp|gif|bmp|svg|avif|ico))\s*$/gim;
      let m: RegExpExecArray | null;
      while ((m = uploadedRe.exec(metaMatch[0])) !== null) {
        pushItem(m[1]);
      }
    }
  }

  return items;
}

async function getConversationMediaFiles(
  paths: AntigravityPaths,
  conversationId: string,
): Promise<string[]> {
  const brainDir = path.join(paths.appDataDir, 'brain', conversationId);
  if (!(await pathExists(brainDir))) return [];
  const subdirs = ['', '.user_uploaded', 'scratch', 'artifacts'];
  const collected: string[] = [];
  const seen = new Set<string>();

  for (const sub of subdirs) {
    const dir = sub ? path.join(brainDir, sub) : brainDir;
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (!IMAGE_MEDIA_EXT_MIME[ext] && ext !== '.pdf') continue;
        const rel = sub ? `${sub}/${e.name}` : e.name;
        const key = rel.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          collected.push(rel);
        }
      }
    } catch {
      // Ignore missing or unreadable subdirs
    }
  }
  return collected.sort().slice(0, 60);
}

function sanitizeConversationId(conversationId: string): string {
  const clean = path.basename(conversationId.trim());
  if (!clean || !/^[a-zA-Z0-9._-]+$/.test(clean)) {
    throw new Error('Invalid conversation ID.');
  }
  return clean;
}

function extractUserRequestText(rawContent: string): string {
  const match = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  if (match) {
    return match[1].trim();
  }
  return rawContent
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

function extractAgentApiMessage(
  rawContent: string,
): { sender?: string; text: string } | null {
  if (!rawContent.includes('<SYSTEM_MESSAGE>')) return null;
  const senderMatch = rawContent.match(/sender=([^\s]+)/);
  const contentMatch = rawContent.match(
    /priority=[^\s]+\s+content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/,
  );
  if (!contentMatch) return null;
  const sender = senderMatch?.[1] ?? '';
  // Skip internal background-task/subagent status notifications unless user-style message
  if (sender.includes('/task-')) return null;
  return { sender, text: contentMatch[1].trim() };
}

interface CachedParsedTranscript {
  sig: string;
  turns: ChatTurn[];
  totalSteps: number;
  liveTask: ConversationLiveTask | null;
}

const TRANSCRIPT_PARSE_CACHE = new Map<string, CachedParsedTranscript>();
const TRANSCRIPT_CACHE_MAX = 16;

function getTaskMdPath(paths: AntigravityPaths, cid: string): string {
  return path.join(paths.appDataDir, 'brain', cid, 'task.md');
}

async function loadFullEntriesByStep(
  fullPath: string,
  neededSteps: Set<number>,
): Promise<Map<number, RawTranscriptEntry>> {
  const map = new Map<number, RawTranscriptEntry>();
  if (neededSteps.size === 0 || !(await pathExists(fullPath))) {
    return map;
  }

  const rl = readline.createInterface({
    input: createReadStream(fullPath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      // Fast-path filter: skip expensive JSON.parse for earlier steps outside the slice window
      const stepHint = line.match(/"step_index"\s*:\s*(\d+)/);
      if (stepHint && !neededSteps.has(Number(stepHint[1]))) {
        continue;
      }
      try {
        const entry = JSON.parse(line) as RawTranscriptEntry;
        if (
          typeof entry.step_index === 'number' &&
          neededSteps.has(entry.step_index)
        ) {
          map.set(entry.step_index, entry);
          if (map.size >= neededSteps.size) {
            break;
          }
        }
      } catch {
        // Ignore malformed lines
      }
    }
  } finally {
    rl.close();
  }
  return map;
}

function collectTruncatedNeededSteps(
  list: RawTranscriptEntry[],
  neededSteps: Set<number>,
): void {
  for (const parsed of list) {
    if (
      (parsed.type === 'USER_INPUT' || parsed.type === 'PLANNER_RESPONSE') &&
      Array.isArray(parsed.truncated_fields) &&
      (parsed.truncated_fields.includes('content') ||
        parsed.truncated_fields.includes('tool_calls')) &&
      typeof parsed.step_index === 'number'
    ) {
      neededSteps.add(parsed.step_index);
    }
  }
}

export async function getConversationTranscript(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  conversationId: string,
  options: { limit?: number } = {},
): Promise<ConversationTranscriptResult> {
  const cid = sanitizeConversationId(conversationId);
  const logsDir = path.join(paths.appDataDir, 'brain', cid, '.system_generated', 'logs');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  const taskMdPath = getTaskMdPath(paths, cid);
  const limit = Math.min(Math.max(options.limit ?? 120, 10), 400);

  const metaPromise: Promise<ConversationItem | null> = api.isConfigured()
    ? Promise.race([
        getConversation(api, paths, cid).catch(() => null),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
      ])
    : Promise.resolve(null);

  const [meta, compactStat, fullStat, taskStat, artifactFiles, mediaFiles] =
    await Promise.all([
      metaPromise,
      fs.stat(compactPath).catch(() => null),
      fs.stat(fullPath).catch(() => null),
      fs.stat(taskMdPath).catch(() => null),
      getConversationArtifactFiles(paths, cid),
      getConversationMediaFiles(paths, cid),
    ]);

  if (!compactStat) {
    const mdOnly = taskStat ? await readTaskMdIfExists(paths, cid) : null;
    const liveTask = mdOnly ? extractLiveTaskFromEntries([], mdOnly) : null;
    return {
      conversationId: cid,
      title: meta?.title || '',
      summary: meta?.summary || '',
      runState: meta?.runState || 'RUN_STATE_IDLE',
      projectId: meta?.projectId || '',
      projectName: meta?.projectName || null,
      turns: [],
      totalSteps: 0,
      hasTranscriptFile: false,
      artifactFiles,
      mediaFiles,
      liveTask,
    };
  }

  const cacheSig = `${compactStat.mtimeMs}:${compactStat.size}:${fullStat?.mtimeMs ?? 0}:${fullStat?.size ?? 0}:${taskStat?.mtimeMs ?? 0}:${limit}`;
  const cached = TRANSCRIPT_PARSE_CACHE.get(compactPath);
  if (cached && cached.sig === cacheSig) {
    return {
      conversationId: cid,
      title: meta?.title || '',
      summary: meta?.summary || '',
      runState: meta?.runState || 'RUN_STATE_IDLE',
      projectId: meta?.projectId || '',
      projectName: meta?.projectName || null,
      turns: cached.turns,
      totalSteps: cached.totalSteps,
      hasTranscriptFile: true,
      artifactFiles,
      mediaFiles,
      liveTask: cached.liveTask,
    };
  }

  const [rawText, taskMdFallback] = await Promise.all([
    fs.readFile(compactPath, 'utf8'),
    taskStat ? readTaskMdIfExists(paths, cid) : Promise.resolve(null),
  ]);

  const entries: RawTranscriptEntry[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line) as RawTranscriptEntry);
    } catch {
      // Skip malformed lines
    }
  }

  // Hydrate full content only for the recent entry window needed to fulfill `limit` turns,
  // plus at most the latest pre-window step carrying truncated live task calls.
  const sliceStart = Math.max(0, entries.length - (limit + 24));
  const windowEntries = entries.slice(sliceStart);
  const neededFullSteps = new Set<number>();
  collectTruncatedNeededSteps(windowEntries, neededFullSteps);

  let extraLiveStepEntry: RawTranscriptEntry | null = null;
  if (sliceStart > 0) {
    for (let i = sliceStart - 1; i >= 0; i--) {
      const e = entries[i];
      if (!Array.isArray(e.tool_calls)) continue;
      if (e.tool_calls.some((tc) => tc?.name === 'update_steps' || tc?.name === 'update_focus')) {
        if (
          Array.isArray(e.truncated_fields) &&
          e.truncated_fields.includes('tool_calls') &&
          typeof e.step_index === 'number'
        ) {
          neededFullSteps.add(e.step_index);
        }
        extraLiveStepEntry = e;
        break;
      }
    }
  }

  const fullMap = fullStat
    ? await loadFullEntriesByStep(fullPath, neededFullSteps)
    : new Map<number, RawTranscriptEntry>();

  const mergedWindow: RawTranscriptEntry[] = windowEntries.map((rawEntry) =>
    typeof rawEntry.step_index === 'number' && fullMap.has(rawEntry.step_index)
      ? fullMap.get(rawEntry.step_index)!
      : rawEntry,
  );

  const liveTaskEntries = extraLiveStepEntry
    ? [
        typeof extraLiveStepEntry.step_index === 'number' &&
        fullMap.has(extraLiveStepEntry.step_index)
          ? fullMap.get(extraLiveStepEntry.step_index)!
          : extraLiveStepEntry,
        ...mergedWindow,
      ]
    : mergedWindow;

  const turns: ChatTurn[] = [];
  for (const entry of mergedWindow) {
    const stepIndex = entry.step_index ?? turns.length;
    const timestamp = entry.created_at ?? '';

    if (entry.type === 'USER_INPUT') {
      const text = extractUserRequestText(entry.content ?? '');
      const media = extractEntryMedia(entry);
      if (!text && media.length === 0) continue;
      turns.push({
        stepIndex,
        role: 'user',
        timestamp,
        text,
        media: media.length > 0 ? media : undefined,
      });
      continue;
    }

    if (entry.type === 'SYSTEM_MESSAGE') {
      const ext = extractAgentApiMessage(entry.content ?? '');
      if (ext && ext.text) {
        turns.push({
          stepIndex,
          role: 'user',
          timestamp,
          text: ext.text,
          externalSender: ext.sender || 'agentapi',
        });
      }
      continue;
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      const text = (entry.content ?? '').trim();
      const media = extractEntryMedia(entry);
      const toolCalls = Array.isArray(entry.tool_calls)
        ? entry.tool_calls
            .filter((tc) => Boolean(tc?.name))
            .map((tc) => ({ name: tc.name!, args: tc.args }))
        : undefined;

      if (!text && media.length === 0 && (!toolCalls || toolCalls.length === 0)) {
        continue;
      }

      turns.push({
        stepIndex,
        role: 'assistant',
        timestamp,
        text,
        thinking: entry.thinking?.trim() || undefined,
        model: entry.model,
        toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
        media: media.length > 0 ? media : undefined,
      });
      continue;
    }

    if (entry.type === 'GENERIC' && Array.isArray(entry.media) && entry.media.length > 0) {
      const genMedia = extractEntryMedia(entry);
      if (genMedia.length > 0) {
        const lastTurn = turns[turns.length - 1];
        if (lastTurn && lastTurn.role === 'assistant') {
          const existing = lastTurn.media ? [...lastTurn.media] : [];
          const existingKeys = new Set(existing.map((m) => m.uri.toLowerCase()));
          for (const gm of genMedia) {
            if (!existingKeys.has(gm.uri.toLowerCase()) && existing.length < 8) {
              existing.push(gm);
              existingKeys.add(gm.uri.toLowerCase());
            }
          }
          lastTurn.media = existing;
        }
      }
    }
  }

  const sliced = turns.length > limit ? turns.slice(-limit) : turns;
  const liveTask = extractLiveTaskFromEntries(liveTaskEntries, taskMdFallback);

  if (TRANSCRIPT_PARSE_CACHE.size >= TRANSCRIPT_CACHE_MAX) {
    const oldestKey = TRANSCRIPT_PARSE_CACHE.keys().next().value;
    if (oldestKey) TRANSCRIPT_PARSE_CACHE.delete(oldestKey);
  }
  TRANSCRIPT_PARSE_CACHE.set(compactPath, {
    sig: cacheSig,
    turns: sliced,
    totalSteps: entries.length,
    liveTask,
  });

  return {
    conversationId: cid,
    title: meta?.title || '',
    summary: meta?.summary || '',
    runState: meta?.runState || 'RUN_STATE_IDLE',
    projectId: meta?.projectId || '',
    projectName: meta?.projectName || null,
    turns: sliced,
    totalSteps: entries.length,
    hasTranscriptFile: true,
    artifactFiles,
    mediaFiles,
    liveTask,
  };
}

async function resolveAgentApiBinary(paths: AntigravityPaths): Promise<string> {
  const fromEnv = process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  if (fromEnv && (await pathExists(fromEnv))) {
    return fromEnv;
  }

  // Parse binary path inside ~/.gemini/antigravity/bin/agentapi.bat if present
  const batPath = path.join(paths.appDataDir, 'bin', 'agentapi.bat');
  if (await pathExists(batPath)) {
    try {
      const raw = await fs.readFile(batPath, 'utf8');
      const m = raw.match(/"([^"]+language_server\.exe)"/i);
      if (m && (await pathExists(m[1]))) {
        return m[1];
      }
    } catch {
      // ignore
    }
  }

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const winDefault = path.join(
      process.env.LOCALAPPDATA,
      'Programs',
      'Antigravity',
      'resources',
      'bin',
      'language_server.exe',
    );
    if (await pathExists(winDefault)) return winDefault;
  }

  throw new Error(
    'Antigravity agentapi binary (ANTIGRAVITY_AGENTAPI_EXE) could not be located.',
  );
}

async function runAgentApiSend(
  exePath: string,
  args: string[],
): Promise<{ ok: boolean; error?: string }> {
  let combined = '';
  let exitFailed = false;
  try {
    const { stdout, stderr } = await execFileAsync(exePath, args, {
      windowsHide: true,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    });
    combined = (stdout || stderr || '').trim();
  } catch (err) {
    exitFailed = true;
    const e = err as { stdout?: string; stderr?: string; message?: string };
    combined = (e.stdout || e.stderr || e.message || '').trim();
  }

  if (!combined) {
    return exitFailed ? { ok: false, error: 'agentapi exited with error' } : { ok: true };
  }
  try {
    const parsed = JSON.parse(combined) as { error?: string };
    if (parsed.error) {
      return { ok: false, error: parsed.error };
    }
    return exitFailed ? { ok: false, error: combined } : { ok: true };
  } catch {
    return exitFailed ? { ok: false, error: combined } : { ok: true };
  }
}

export async function sendMessageToConversation(
  api: AntigravityApiClient,
  paths: AntigravityPaths,
  input: {
    conversationId: string;
    message: string;
    model?: string;
    allowContinueFallback?: boolean;
  },
): Promise<SendConversationMessageResult> {
  const cid = sanitizeConversationId(input.conversationId);
  const message = input.message.trim();
  if (!message) {
    throw new Error('메시지 내용을 입력하세요.');
  }

  if (!api.isConfigured()) {
    if (process.env.AGY_WORKER_MODE === '1') {
      const cliRes = await runAgyHeadlessPrompt(paths, {
        prompt: message,
        model: input.model,
        conversationId: cid,
      });
      if (cliRes.ok) {
        return {
          ok: true,
          conversationId: cliRes.conversationId || cid,
          mode: 'agentapi',
        };
      }
      return {
        ok: false,
        conversationId: cid,
        error: cliRes.error || 'Headless CLI send failed',
      };
    }
    return {
      ok: false,
      conversationId: cid,
      error:
        'Language Server 환경 변수(ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN)가 필요합니다.',
    };
  }

  const exePath = await resolveAgentApiBinary(paths);

  // 1. Try `--as-user` first (works when Gateway runs as an Antigravity Sidecar across conversations)
  const asUserArgs = ['agentapi', 'send-message', '--as-user'];
  if (input.model?.trim()) {
    asUserArgs.push(`--model=${input.model.trim()}`);
  }
  asUserArgs.push(cid, message);

  const asUserRes = await runAgentApiSend(exePath, asUserArgs);
  if (asUserRes.ok) {
    return { ok: true, conversationId: cid, mode: 'agentapi_as_user' };
  }

  // 2. If `--as-user` is unavailable (non-sidecar process), retry standard `agentapi send-message`
  let sendErr = asUserRes.error || '';
  if (sendErr.includes('--as-user can only be used by a sidecar')) {
    const stdRes = await runAgentApiSend(exePath, [
      'agentapi',
      'send-message',
      cid,
      message,
    ]);
    if (stdRes.ok) {
      return { ok: true, conversationId: cid, mode: 'agentapi' };
    }
    sendErr = stdRes.error || 'Failed to send message via agentapi.';
  }

  const crossProjectBlocked = sendErr.includes('does not match target project_id');

  // 3. Optional continuation fallback: create a new conversation carrying prior transcript context
  if (crossProjectBlocked && input.allowContinueFallback) {
    const prev = await getConversationTranscript(api, paths, cid, { limit: 12 });
    const recentContext = prev.turns
      .slice(-6)
      .map((t) => `[${t.role === 'user' ? 'User' : 'Assistant'}]: ${t.text.slice(0, 500)}`)
      .join('\n\n');

    const prompt = recentContext
      ? `이전 대화(${prev.title || cid})의 맥락을 이어서 답변해 주세요.\n\n--- 최근 맥락 ---\n${recentContext}\n\n--- 새 요청 ---\n${message}`
      : message;

    const continued = await createConversation(api, paths, {
      title: prev.title ? `[이어쓰기] ${prev.title}` : `[이어쓰기] ${message.slice(0, 32)}`,
      model: input.model || 'flash',
      projectId: prev.projectId || undefined,
      tags: ['continued'],
      prompt,
    });

    return {
      ok: true,
      conversationId: cid,
      mode: 'continued_conversation',
      newConversationId: continued.id,
    };
  }

  return {
    ok: false,
    conversationId: cid,
    crossProjectBlocked,
    error: sendErr,
  };
}
