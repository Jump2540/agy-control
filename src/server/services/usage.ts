import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AntigravityPaths,
  getDirectorySizeBytes,
  pathExists,
} from '../paths.js';
import type {
  ConversationItem,
  ConversationUsageSummary,
  DailyUsagePoint,
  ModelUsageBreakdown,
  ToolUsageItem,
  UsageMetricsData,
  UsageRange,
} from '../../shared/types.js';

interface TranscriptUsageLine {
  type?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  tool_calls?: Array<{ name?: string }>;
}

function getRangeCutoffMs(range: UsageRange, now = new Date()): number {
  if (range === 'all') return 0;
  if (range === 'today') {
    const startOfDay = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
    );
    return startOfDay.getTime();
  }
  const days = range === '7d' ? 7 : 30;
  return now.getTime() - days * 86_400_000;
}

function toLocalDateKey(isoOrMs: string | number): string {
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function collectDbSizes(
  conversationsDir: string,
): Promise<{ map: Map<string, number>; totalBytes: number; count: number }> {
  const map = new Map<string, number>();
  let totalBytes = 0;
  let count = 0;
  if (!(await pathExists(conversationsDir))) {
    return { map, totalBytes, count };
  }
  const entries = await fs.readdir(conversationsDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    try {
      const stat = await fs.stat(path.join(conversationsDir, entry.name));
      const id = entry.name.replace(/\.db$/, '');
      map.set(id, stat.size);
      totalBytes += stat.size;
      count++;
    } catch {
      // ignore transient files
    }
  }
  return { map, totalBytes, count };
}

export async function getUsageMetrics(
  paths: AntigravityPaths,
  options: {
    range?: UsageRange;
    conversationsMeta?: ConversationItem[];
  } = {},
): Promise<UsageMetricsData> {
  const range: UsageRange = options.range ?? 'all';
  const now = new Date();
  const cutoffMs = getRangeCutoffMs(range, now);

  const metaMap = new Map(
    (options.conversationsMeta ?? []).map((c) => [c.id, c]),
  );

  const brainDir = path.join(paths.appDataDir, 'brain');
  const conversationsDir = path.join(paths.appDataDir, 'conversations');

  const [
    dbInfo,
    brainBytes,
    sidecarDataBytes,
    scratchBytes,
    browserRecordingsBytes,
  ] = await Promise.all([
    collectDbSizes(conversationsDir),
    getDirectorySizeBytes(brainDir, 2),
    getDirectorySizeBytes(path.join(paths.appDataDir, 'sidecar_data'), 3),
    getDirectorySizeBytes(path.join(paths.appDataDir, 'scratch'), 2),
    getDirectorySizeBytes(path.join(paths.appDataDir, 'browser_recordings'), 2),
  ]);

  let totalTurns = 0;
  let totalInput = 0;
  let totalCache = 0;
  let totalOutput = 0;
  let totalToolCalls = 0;
  let sessionsScanned = 0;

  const modelMap = new Map<string, ModelUsageBreakdown>();
  const toolMap = new Map<string, number>();
  const convMap = new Map<
    string,
    ConversationUsageSummary & { modelCounts: Map<string, number> }
  >();
  const dailyMap = new Map<
    string,
    DailyUsagePoint & { sessionSet: Set<string> }
  >();

  // Seed last 14 days for daily chart continuity
  for (let i = 13; i >= 0; i--) {
    const key = toLocalDateKey(now.getTime() - i * 86_400_000);
    dailyMap.set(key, {
      date: key,
      turns: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      toolCalls: 0,
      activeSessions: 0,
      sessionSet: new Set(),
    });
  }

  if (await pathExists(brainDir)) {
    const sessionDirs = await fs.readdir(brainDir, { withFileTypes: true });
    for (const dirEntry of sessionDirs) {
      if (!dirEntry.isDirectory()) continue;
      const cid = dirEntry.name;
      const transcriptPath = path.join(
        brainDir,
        cid,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      );
      if (!(await pathExists(transcriptPath))) continue;
      sessionsScanned++;

      let raw = '';
      try {
        raw = await fs.readFile(transcriptPath, 'utf8');
      } catch {
        continue;
      }

      for (const line of raw.split(/\r?\n/)) {
        if (!line || !line.includes('"PLANNER_RESPONSE"')) continue;
        let parsed: TranscriptUsageLine;
        try {
          parsed = JSON.parse(line) as TranscriptUsageLine;
        } catch {
          continue;
        }
        if (parsed.type !== 'PLANNER_RESPONSE') continue;

        const createdAt = parsed.created_at ?? '';
        const tsMs = createdAt ? Date.parse(createdAt) : NaN;
        if (cutoffMs > 0) {
          if (Number.isNaN(tsMs) || tsMs < cutoffMs) continue;
        }

        const inp = Number(parsed.input_tokens) || 0;
        const cache = Number(parsed.cache_read_tokens) || 0;
        const out = Number(parsed.output_tokens) || 0;
        const sum = inp + cache + out;
        const model = (parsed.model || 'unknown').trim() || 'unknown';
        const calls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];

        totalTurns++;
        totalInput += inp;
        totalCache += cache;
        totalOutput += out;
        totalToolCalls += calls.length;

        // Model breakdown
        let mEntry = modelMap.get(model);
        if (!mEntry) {
          mEntry = {
            model,
            turns: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            toolCalls: 0,
          };
          modelMap.set(model, mEntry);
        }
        mEntry.turns++;
        mEntry.inputTokens += inp;
        mEntry.cacheReadTokens += cache;
        mEntry.outputTokens += out;
        mEntry.totalTokens += sum;
        mEntry.toolCalls += calls.length;

        // Tool breakdown
        for (const tc of calls) {
          const name = tc?.name?.trim();
          if (!name) continue;
          toolMap.set(name, (toolMap.get(name) ?? 0) + 1);
        }

        // Conversation breakdown
        let cEntry = convMap.get(cid);
        if (!cEntry) {
          const meta = metaMap.get(cid);
          cEntry = {
            conversationId: cid,
            title: meta?.title || meta?.summary || '',
            projectName: meta?.projectName ?? null,
            primaryModel: model,
            turns: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            toolCalls: 0,
            dbSizeBytes: dbInfo.map.get(cid) ?? 0,
            lastActivityAt: createdAt,
            modelCounts: new Map(),
          };
          convMap.set(cid, cEntry);
        }
        cEntry.turns++;
        cEntry.inputTokens += inp;
        cEntry.cacheReadTokens += cache;
        cEntry.outputTokens += out;
        cEntry.totalTokens += sum;
        cEntry.toolCalls += calls.length;
        cEntry.modelCounts.set(model, (cEntry.modelCounts.get(model) ?? 0) + 1);
        if (createdAt > cEntry.lastActivityAt) {
          cEntry.lastActivityAt = createdAt;
        }

        // Daily chart (if within seeded 14-day window)
        if (!Number.isNaN(tsMs)) {
          const dayKey = toLocalDateKey(tsMs);
          const dEntry = dailyMap.get(dayKey);
          if (dEntry) {
            dEntry.turns++;
            dEntry.inputTokens += inp;
            dEntry.cacheReadTokens += cache;
            dEntry.outputTokens += out;
            dEntry.totalTokens += sum;
            dEntry.toolCalls += calls.length;
            dEntry.sessionSet.add(cid);
          }
        }
      }
    }
  }

  const byModel = Array.from(modelMap.values()).sort(
    (a, b) => b.totalTokens - a.totalTokens,
  );

  const topConversations: ConversationUsageSummary[] = Array.from(
    convMap.values(),
  )
    .map(({ modelCounts, ...rest }) => {
      let bestModel = rest.primaryModel;
      let bestCount = -1;
      for (const [m, count] of modelCounts.entries()) {
        if (count > bestCount) {
          bestCount = count;
          bestModel = m;
        }
      }
      return { ...rest, primaryModel: bestModel };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 15);

  const topTools: ToolUsageItem[] = Array.from(toolMap.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);

  const daily: DailyUsagePoint[] = Array.from(dailyMap.values()).map(
    ({ sessionSet, ...point }) => ({
      ...point,
      activeSessions: sessionSet.size,
    }),
  );

  const totalTokens = totalInput + totalCache + totalOutput;
  const promptTotal = totalInput + totalCache;
  const cacheHitRatio =
    promptTotal > 0 ? Math.round((totalCache / promptTotal) * 1000) / 10 : 0;

  const cpus = os.cpus();
  const mem = process.memoryUsage();
  const totalMemBytes = os.totalmem();
  const freeMemBytes = os.freemem();

  return {
    range,
    generatedAt: now.toISOString(),
    sessionsScanned,
    totals: {
      turns: totalTurns,
      inputTokens: totalInput,
      cacheReadTokens: totalCache,
      outputTokens: totalOutput,
      totalTokens,
      freshAndOutputTokens: totalInput + totalOutput,
      cacheHitRatio,
      toolCalls: totalToolCalls,
    },
    byModel,
    daily,
    topConversations,
    topTools,
    storage: {
      conversationsDbBytes: dbInfo.totalBytes,
      conversationsDbCount: dbInfo.count,
      brainBytes,
      sidecarDataBytes,
      scratchBytes,
      browserRecordingsBytes,
      totalAppDataBytes:
        dbInfo.totalBytes +
        brainBytes +
        sidecarDataBytes +
        scratchBytes +
        browserRecordingsBytes,
    },
    system: {
      hostname: os.hostname(),
      platform: process.platform,
      cpuModel: cpus[0]?.model?.trim() || 'CPU',
      cpuCount: cpus.length,
      totalMemBytes,
      freeMemBytes,
      usedMemBytes: Math.max(0, totalMemBytes - freeMemBytes),
      processRssBytes: mem.rss,
      processHeapUsedBytes: mem.heapUsed,
      uptimeSeconds: Math.round(process.uptime()),
    },
  };
}
