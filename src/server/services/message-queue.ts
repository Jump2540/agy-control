import crypto from 'node:crypto';
import path from 'node:path';
import {
  AntigravityPaths,
  readJsonFile,
  writeJsonAtomic,
} from '../paths.js';
import type {
  ConversationMessageQueueState,
  MessageQueueManageAction,
  QueuedConversationMessage,
} from '../../shared/types.js';

interface PersistedMessageQueueBucket {
  paused?: boolean;
  items?: QueuedConversationMessage[];
}

interface PersistedMessageQueuesFile {
  version: 1;
  queues: Record<string, PersistedMessageQueueBucket>;
}

const STORE_FILENAME = 'message-queues.json';
const MAX_ITEMS_PER_CONVERSATION = 30;
const STALE_SENDING_MS = 45_000;

const storeLocks = new Map<string, Promise<unknown>>();

function queueFilePath(paths: AntigravityPaths): string {
  return path.join(paths.pluginDataDir, STORE_FILENAME);
}

function sanitizeConversationId(conversationId: string): string {
  const clean = path.basename(conversationId.trim());
  if (!clean || !/^[a-zA-Z0-9._-]+$/.test(clean)) {
    throw new Error('Invalid conversation ID.');
  }
  return clean;
}

function withStoreLock<T>(
  paths: AntigravityPaths,
  fn: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(paths.pluginDataDir);
  const prev = storeLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => undefined,
    () => undefined,
  );
  storeLocks.set(key, cleanup);
  return next;
}

async function readStore(
  paths: AntigravityPaths,
): Promise<PersistedMessageQueuesFile> {
  const raw = await readJsonFile<Partial<PersistedMessageQueuesFile> | null>(
    queueFilePath(paths),
    null,
  );
  if (raw && typeof raw.queues === 'object' && raw.queues !== null) {
    return {
      version: 1,
      queues: { ...raw.queues },
    };
  }
  return { version: 1, queues: {} };
}

async function writeStore(
  paths: AntigravityPaths,
  store: PersistedMessageQueuesFile,
): Promise<void> {
  await writeJsonAtomic(queueFilePath(paths), store);
}

function normalizeQueueBucket(
  cid: string,
  bucket: PersistedMessageQueueBucket | undefined,
): ConversationMessageQueueState {
  const now = Date.now();
  const rawItems = Array.isArray(bucket?.items) ? bucket.items : [];
  const items: QueuedConversationMessage[] = rawItems
    .filter(
      (it): it is QueuedConversationMessage =>
        Boolean(it && typeof it.id === 'string' && typeof it.message === 'string'),
    )
    .map((it) => {
      let status = it.status ?? 'queued';
      if (status === 'sending') {
        const updatedMs = Date.parse(it.updatedAt || it.createdAt || '');
        if (Number.isFinite(updatedMs) && now - updatedMs > STALE_SENDING_MS) {
          status = 'queued';
        }
      }
      return {
        ...it,
        conversationId: cid,
        status,
      };
    });

  return {
    conversationId: cid,
    paused: Boolean(bucket?.paused),
    items,
  };
}

export async function getConversationMessageQueue(
  paths: AntigravityPaths,
  conversationId: string,
): Promise<ConversationMessageQueueState> {
  const cid = sanitizeConversationId(conversationId);
  const store = await readStore(paths);
  return normalizeQueueBucket(cid, store.queues[cid]);
}

export async function listActiveQueueConversationIds(
  paths: AntigravityPaths,
): Promise<string[]> {
  const store = await readStore(paths);
  const active: string[] = [];
  for (const [cid, bucket] of Object.entries(store.queues)) {
    const norm = normalizeQueueBucket(cid, bucket);
    if (!norm.paused && norm.items.some((it) => it.status === 'queued')) {
      active.push(cid);
    }
  }
  return active;
}

export async function getMessageQueueCounts(
  paths: AntigravityPaths,
): Promise<Map<string, number>> {
  const store = await readStore(paths);
  const map = new Map<string, number>();
  for (const [cid, bucket] of Object.entries(store.queues)) {
    const norm = normalizeQueueBucket(cid, bucket);
    if (norm.items.length > 0) {
      map.set(cid, norm.items.length);
    }
  }
  return map;
}

export async function enqueueConversationMessage(
  paths: AntigravityPaths,
  input: {
    conversationId: string;
    message: string;
    displayText?: string;
    model?: string;
    mode?: 'agent' | 'plan' | 'ask';
  },
): Promise<{
  item: QueuedConversationMessage;
  queue: ConversationMessageQueueState;
}> {
  const cid = sanitizeConversationId(input.conversationId);
  const message = input.message.trim();
  if (!message) {
    throw new Error('대기열에 추가할 메시지 내용을 입력하세요.');
  }

  return withStoreLock(paths, async () => {
    const store = await readStore(paths);
    const current = normalizeQueueBucket(cid, store.queues[cid]);
    if (current.items.length >= MAX_ITEMS_PER_CONVERSATION) {
      throw new Error(
        `대화당 메시지 대기열은 최대 ${MAX_ITEMS_PER_CONVERSATION}개까지 저장할 수 있습니다.`,
      );
    }

    const nowIso = new Date().toISOString();
    const item: QueuedConversationMessage = {
      id: `q-${crypto.randomBytes(6).toString('hex')}`,
      conversationId: cid,
      message,
      displayText: input.displayText?.trim() || undefined,
      model: input.model?.trim() || undefined,
      mode: input.mode,
      status: 'queued',
      createdAt: nowIso,
      updatedAt: nowIso,
      error: null,
    };

    const nextState: ConversationMessageQueueState = {
      conversationId: cid,
      paused: current.paused,
      items: [...current.items, item],
    };
    store.queues[cid] = {
      paused: nextState.paused,
      items: nextState.items,
    };
    await writeStore(paths, store);
    return { item, queue: nextState };
  });
}

export async function manageConversationMessageQueue(
  paths: AntigravityPaths,
  input: {
    conversationId: string;
    action: Exclude<MessageQueueManageAction, 'send_now'>;
    itemId?: string;
    direction?: 'up' | 'down' | 'top' | 'bottom';
    message?: string;
    displayText?: string;
  },
): Promise<ConversationMessageQueueState> {
  const cid = sanitizeConversationId(input.conversationId);

  return withStoreLock(paths, async () => {
    const store = await readStore(paths);
    const current = normalizeQueueBucket(cid, store.queues[cid]);
    let items = [...current.items];
    let paused = current.paused;
    const nowIso = new Date().toISOString();

    switch (input.action) {
      case 'clear': {
        items = [];
        paused = false;
        break;
      }
      case 'pause': {
        paused = true;
        break;
      }
      case 'resume': {
        paused = false;
        break;
      }
      case 'remove': {
        if (!input.itemId) throw new Error('삭제할 대기열 항목 ID가 필요합니다.');
        items = items.filter((it) => it.id !== input.itemId);
        break;
      }
      case 'edit': {
        if (!input.itemId) throw new Error('수정할 대기열 항목 ID가 필요합니다.');
        const nextMsg = (input.message ?? '').trim();
        if (!nextMsg) throw new Error('메시지 내용을 입력하세요.');
        items = items.map((it) =>
          it.id === input.itemId
            ? {
                ...it,
                message: nextMsg,
                displayText:
                  input.displayText !== undefined
                    ? input.displayText.trim() || undefined
                    : undefined,
                status: it.status === 'sending' ? 'sending' : 'queued',
                error: null,
                updatedAt: nowIso,
              }
            : it,
        );
        break;
      }
      case 'retry': {
        items = items.map((it) => {
          const match = input.itemId ? it.id === input.itemId : it.status === 'failed';
          return match
            ? {
                ...it,
                status: 'queued',
                error: null,
                updatedAt: nowIso,
              }
            : it;
        });
        paused = false;
        break;
      }
      case 'move': {
        if (!input.itemId) throw new Error('이동할 대기열 항목 ID가 필요합니다.');
        const idx = items.findIndex((it) => it.id === input.itemId);
        if (idx >= 0) {
          const dir = input.direction ?? 'up';
          let targetIdx = idx;
          if (dir === 'up') targetIdx = Math.max(0, idx - 1);
          else if (dir === 'down') targetIdx = Math.min(items.length - 1, idx + 1);
          else if (dir === 'top') targetIdx = 0;
          else if (dir === 'bottom') targetIdx = items.length - 1;
          if (targetIdx !== idx) {
            const [moved] = items.splice(idx, 1);
            moved.updatedAt = nowIso;
            items.splice(targetIdx, 0, moved);
          }
        }
        break;
      }
    }

    if (items.length === 0 && !paused) {
      delete store.queues[cid];
    } else {
      store.queues[cid] = { paused, items };
    }
    await writeStore(paths, store);
    return { conversationId: cid, paused, items };
  });
}

export async function claimNextQueuedMessage(
  paths: AntigravityPaths,
  conversationId: string,
  options: { specificItemId?: string; force?: boolean } = {},
): Promise<{
  item: QueuedConversationMessage | null;
  queue: ConversationMessageQueueState;
}> {
  const cid = sanitizeConversationId(conversationId);

  return withStoreLock(paths, async () => {
    const store = await readStore(paths);
    const current = normalizeQueueBucket(cid, store.queues[cid]);

    if (current.items.length === 0) {
      return { item: null, queue: current };
    }
    if (!options.force && current.paused) {
      return { item: null, queue: current };
    }
    if (current.items.some((it) => it.status === 'sending')) {
      return { item: null, queue: current };
    }

    let targetIdx = -1;
    if (options.specificItemId) {
      targetIdx = current.items.findIndex(
        (it) => it.id === options.specificItemId && it.status !== 'sending',
      );
    } else {
      // Head-of-line order: if head item failed, do not skip ahead automatically
      const first = current.items[0];
      if (first && first.status === 'queued') {
        targetIdx = 0;
      }
    }

    if (targetIdx === -1) {
      return { item: null, queue: current };
    }

    const nowIso = new Date().toISOString();
    const claimed: QueuedConversationMessage = {
      ...current.items[targetIdx],
      status: 'sending',
      error: null,
      updatedAt: nowIso,
    };
    const nextItems = current.items.map((it, idx) =>
      idx === targetIdx ? claimed : it,
    );
    const nextState: ConversationMessageQueueState = {
      conversationId: cid,
      paused: current.paused,
      items: nextItems,
    };
    store.queues[cid] = { paused: nextState.paused, items: nextItems };
    await writeStore(paths, store);
    return { item: claimed, queue: nextState };
  });
}

export async function finishClaimedQueueMessage(
  paths: AntigravityPaths,
  conversationId: string,
  itemId: string,
  outcome: { ok: true } | { ok: false; error: string },
): Promise<ConversationMessageQueueState> {
  const cid = sanitizeConversationId(conversationId);

  return withStoreLock(paths, async () => {
    const store = await readStore(paths);
    const current = normalizeQueueBucket(cid, store.queues[cid]);
    const nowIso = new Date().toISOString();

    let nextItems: QueuedConversationMessage[];
    if (outcome.ok) {
      nextItems = current.items.filter((it) => it.id !== itemId);
    } else {
      nextItems = current.items.map((it) =>
        it.id === itemId
          ? {
              ...it,
              status: 'failed',
              error: outcome.error,
              updatedAt: nowIso,
            }
          : it,
      );
    }

    const paused = nextItems.length === 0 ? false : current.paused;
    if (nextItems.length === 0 && !paused) {
      delete store.queues[cid];
    } else {
      store.queues[cid] = { paused, items: nextItems };
    }
    await writeStore(paths, store);
    return { conversationId: cid, paused, items: nextItems };
  });
}
