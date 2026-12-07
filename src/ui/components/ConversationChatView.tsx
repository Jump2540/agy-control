import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BrainCircuit,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Code2,
  Copy,
  CornerDownLeft,
  Download,
  FileDiff,
  FileText,
  Image as ImageIcon,
  ImagePlus,
  ListPlus,
  ListTree,
  Loader2,
  Menu,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  SquarePen,
  Terminal,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgyEvent,
  ChatMediaItem,
  ChatTurn,
  ConversationLiveTask,
  ConversationMessageQueueState,
  ConversationTranscriptResult,
  MessageQueueManageAction,
  QueuedConversationMessage,
  SendConversationMessageResult,
  UploadedConversationImage,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  blobToDataUrl,
  callTool,
  formatRelativeTime,
  openFileInAuxPane,
} from '../api.js';
import { triggerHaptic } from '../feedback.js';
import {
  deriveFollowUpQuestions,
  extractResponseOutline,
  isImageFilePath,
  summarizeToolRunGroup,
  type ResponseOutlineEntry,
  type ToolRunGroupSummary,
} from '../lib/chat-markdown.js';
import {
  ImageLightbox,
  type LightboxItem,
  MediaThumbnail,
} from './ImageLightbox.js';
import { LiveTaskCard } from './LiveTaskCard.js';
import { FollowUpChipBar, MarkdownResponse } from './MarkdownResponse.js';
import { BrandGlyph } from './UiPrimitives.js';

type TurnVote = 'like' | 'dislike';
type ComposerMode = 'agent' | 'plan' | 'ask';

interface ChatViewPrefs {
  adaptiveGrouping: boolean;
  showTools: boolean;
  showFollowUps: boolean;
  instantFollowUpSend: boolean;
  summaryFirst: boolean;
}

function getDefaultSummaryFirst(): boolean {
  return typeof window !== 'undefined' ? window.innerWidth <= 600 : false;
}

const DEFAULT_CHAT_VIEW_PREFS: ChatViewPrefs = {
  adaptiveGrouping: true,
  showTools: true,
  showFollowUps: true,
  instantFollowUpSend: true,
  summaryFirst: true,
};

const VIEW_PREFS_STORAGE_KEY = 'agy_chat_view_prefs_v6';
const TRANSCRIPT_CACHE_PREFIX = 'agy_tx_cache_v1:';
const MEMORY_TRANSCRIPT_CACHE = new Map<string, ConversationTranscriptResult>();

function computeTranscriptSignature(res: ConversationTranscriptResult): string {
  const lastTurn = res.turns[res.turns.length - 1];
  const lastMediaCount = lastTurn?.media?.length ?? 0;
  const lastToolCount = lastTurn?.toolCalls?.length ?? 0;
  const qItems = res.messageQueue?.items ?? [];
  const qSig = qItems.map((i) => `${i.id}:${i.status}:${i.updatedAt}`).join(',');
  return [
    res.conversationId,
    res.runState,
    res.title,
    res.summary,
    res.totalSteps,
    res.turns.length,
    lastTurn?.stepIndex ?? -1,
    lastTurn?.text?.length ?? 0,
    lastTurn?.thinking?.length ?? 0,
    lastToolCount,
    lastMediaCount,
    res.artifactFiles?.length ?? 0,
    res.mediaFiles?.length ?? 0,
    res.liveTask ? `${res.liveTask.focus ?? ''}:${res.liveTask.steps.map((s) => s.status).join(',')}` : '',
    `${Boolean(res.messageQueue?.paused)}:${qSig}`,
  ].join('|');
}

function readCachedTranscript(
  conversationId: string,
): ConversationTranscriptResult | null {
  const mem = MEMORY_TRANSCRIPT_CACHE.get(conversationId);
  if (mem) return mem;
  try {
    const raw = localStorage.getItem(
      `${TRANSCRIPT_CACHE_PREFIX}${conversationId}`,
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ConversationTranscriptResult;
    if (parsed && parsed.conversationId === conversationId && Array.isArray(parsed.turns)) {
      MEMORY_TRANSCRIPT_CACHE.set(conversationId, parsed);
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeCachedTranscript(data: ConversationTranscriptResult): void {
  if (!data?.conversationId || !Array.isArray(data.turns)) return;
  const compactTurns = data.turns.slice(-80);
  const snapshot: ConversationTranscriptResult = {
    ...data,
    turns: compactTurns,
  };
  MEMORY_TRANSCRIPT_CACHE.set(data.conversationId, data);
  try {
    const serialized = JSON.stringify(snapshot);
    if (serialized.length <= 180_000) {
      localStorage.setItem(
        `${TRANSCRIPT_CACHE_PREFIX}${data.conversationId}`,
        serialized,
      );
    }
  } catch {
    // Ignore storage quota errors cleanly
  }
}

function getInitialTurnLimit(): number {
  return typeof window !== 'undefined' && window.innerWidth <= 600 ? 160 : 220;
}

function loadChatViewPrefs(): ChatViewPrefs {
  const defaultSummary = getDefaultSummaryFirst();
  try {
    const raw = localStorage.getItem(VIEW_PREFS_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_CHAT_VIEW_PREFS, summaryFirst: defaultSummary };
    }
    const parsed = JSON.parse(raw) as Partial<ChatViewPrefs>;
    return {
      adaptiveGrouping:
        typeof parsed.adaptiveGrouping === 'boolean'
          ? parsed.adaptiveGrouping
          : true,
      showTools:
        typeof parsed.showTools === 'boolean' ? parsed.showTools : true,
      showFollowUps:
        typeof parsed.showFollowUps === 'boolean' ? parsed.showFollowUps : true,
      instantFollowUpSend:
        typeof parsed.instantFollowUpSend === 'boolean'
          ? parsed.instantFollowUpSend
          : true,
      summaryFirst:
        typeof parsed.summaryFirst === 'boolean'
          ? parsed.summaryFirst
          : defaultSummary,
    };
  } catch {
    return { ...DEFAULT_CHAT_VIEW_PREFS, summaryFirst: defaultSummary };
  }
}

interface MergedStepNote {
  stepIndex: number;
  text: string;
}

interface DisplayChatTurn {
  turn: ChatTurn;
  mergedThinking: string[];
  mergedToolCalls: Array<{ name: string; args?: unknown }>;
  mergedMedia: ChatMediaItem[];
  mergedNotes: MergedStepNote[];
  mergedStepIndices: number[];
  hasError: boolean;
}

function detectTurnError(
  text: string,
  toolCalls: Array<{ name: string; args?: unknown }>,
): boolean {
  for (const tc of toolCalls) {
    try {
      const s =
        typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || '');
      if (
        /"(?:isError|failed|error)"\s*:\s*true\b/i.test(s) ||
        /"exitCode"\s*:\s*[1-9]\d*/.test(s)
      ) {
        return true;
      }
    } catch {
      // Ignore serialization issues
    }
  }
  const clean = (text || '').trim();
  if (!clean) return false;
  return /(?:^|\n)(?:Error:|FAIL\b|Exit\s+[1-9]\d*|❌\s|⚠️\s*오류)/m.test(
    clean,
  );
}

function isStandaloneFullReportTurn(turn: ChatTurn): boolean {
  const txt = (turn.text || '').trim();
  const hasNoTools = !turn.toolCalls || turn.toolCalls.length === 0;
  return hasNoTools && txt.length > 520;
}

function buildDisplayTurns(
  turns: ChatTurn[],
  options: { showTools: boolean; adaptiveGrouping: boolean },
): DisplayChatTurn[] {
  if (!options.adaptiveGrouping) {
    return turns
      .filter((t) => options.showTools || Boolean(t.text?.trim()))
      .map((t) => {
        const toolCalls = t.toolCalls ?? [];
        return {
          turn: t,
          mergedThinking: t.thinking ? [t.thinking] : [],
          mergedToolCalls: toolCalls,
          mergedMedia: t.media ? [...t.media] : [],
          mergedNotes: [],
          mergedStepIndices: [t.stepIndex],
          hasError: detectTurnError(t.text, toolCalls),
        };
      });
  }

  const result: DisplayChatTurn[] = [];
  let assistantStreak: ChatTurn[] = [];

  const flushAssistantStreak = () => {
    if (assistantStreak.length === 0) return;

    // Partition streak into groups, splitting only on explicit standalone long text-only replies
    let group: ChatTurn[] = [];
    const emitGroup = (items: ChatTurn[]) => {
      if (items.length === 0) return;
      let primaryIdx = items.length - 1;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i].text?.trim()) {
          primaryIdx = i;
          break;
        }
      }
      const primaryTurn = items[primaryIdx];
      const mergedThinking: string[] = [];
      const mergedToolCalls: Array<{ name: string; args?: unknown }> = [];
      const mergedMedia: ChatMediaItem[] = [];
      const seenMediaKeys = new Set<string>();
      const mergedNotes: MergedStepNote[] = [];
      const mergedStepIndices: number[] = [];
      let anyError = false;

      for (let i = 0; i < items.length; i += 1) {
        const st = items[i];
        mergedStepIndices.push(st.stepIndex);
        if (st.thinking?.trim()) mergedThinking.push(st.thinking.trim());
        const tcs = st.toolCalls ?? [];
        if (tcs.length > 0) mergedToolCalls.push(...tcs);
        if (Array.isArray(st.media)) {
          for (const m of st.media) {
            const key = m.uri.toLowerCase();
            if (!seenMediaKeys.has(key)) {
              seenMediaKeys.add(key);
              mergedMedia.push(m);
            }
          }
        }
        if (detectTurnError(st.text, tcs)) anyError = true;
        if (i !== primaryIdx && st.text?.trim()) {
          mergedNotes.push({ stepIndex: st.stepIndex, text: st.text.trim() });
        }
      }

      if (
        !options.showTools &&
        !primaryTurn.text?.trim() &&
        mergedMedia.length === 0 &&
        mergedNotes.length === 0
      ) {
        return;
      }

      result.push({
        turn: primaryTurn,
        mergedThinking,
        mergedToolCalls,
        mergedMedia,
        mergedNotes,
        mergedStepIndices,
        hasError: anyError,
      });
    };

    for (let i = 0; i < assistantStreak.length; i += 1) {
      const cur = assistantStreak[i];
      group.push(cur);
      if (i < assistantStreak.length - 1 && isStandaloneFullReportTurn(cur)) {
        emitGroup(group);
        group = [];
      }
    }
    emitGroup(group);
    assistantStreak = [];
  };

  for (const t of turns) {
    if (t.role === 'user') {
      flushAssistantStreak();
      if (
        t.text?.trim() ||
        (t.media && t.media.length > 0) ||
        (t.toolCalls && t.toolCalls.length > 0)
      ) {
        const toolCalls = t.toolCalls ?? [];
        result.push({
          turn: t,
          mergedThinking: [],
          mergedToolCalls: toolCalls,
          mergedMedia: t.media ? [...t.media] : [],
          mergedNotes: [],
          mergedStepIndices: [t.stepIndex],
          hasError: false,
        });
      }
      continue;
    }
    assistantStreak.push(t);
  }

  flushAssistantStreak();
  return result;
}

function renderRunGroupIcon(kind: ToolRunGroupSummary['iconKind']) {
  switch (kind) {
    case 'diff':
      return <FileDiff size={14} aria-hidden="true" />;
    case 'terminal':
      return <Terminal size={14} aria-hidden="true" />;
    case 'search':
      return <Search size={14} aria-hidden="true" />;
    default:
      return <Wrench size={14} aria-hidden="true" />;
  }
}

function buildPrefixedMessage(text: string, mode: ComposerMode): string {
  if (mode === 'plan' && !text.startsWith('[계획 먼저]')) {
    return `[계획 먼저] 수정이나 실행 전 단계별 계획과 변경 대상을 먼저 정리해줘.\n\n${text}`;
  }
  if (mode === 'ask' && !text.startsWith('[설명 · 분석]')) {
    return `[설명 · 분석] 파일을 변경하지 말고 원인·구조 중심으로 설명해줘.\n\n${text}`;
  }
  return text;
}

function voteStorageKey(conversationId: string): string {
  return `agy_turn_votes:${conversationId}`;
}

function loadTurnVotes(conversationId: string): Record<number, TurnVote> {
  try {
    const raw = localStorage.getItem(voteStorageKey(conversationId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const clean: Record<number, TurnVote> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const idx = Number(k);
      if (Number.isFinite(idx) && (v === 'like' || v === 'dislike')) {
        clean[idx] = v;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function formatModelLabel(model?: string): string {
  const clean = (model || '').trim();
  if (!clean) return 'Antigravity';
  const low = clean.toLowerCase();
  if (low.includes('claude')) return clean.replace(/^models\//i, '');
  if (low.includes('gemini')) {
    return clean
      .replace(/^models\//i, '')
      .replace(/-/g, ' ')
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return clean.replace(/^models\//i, '');
}

function formatToolArgsPreview(args: unknown): string {
  if (args === undefined || args === null) return '';
  try {
    const str =
      typeof args === 'string' ? args : JSON.stringify(args, null, 2);
    if (!str || str === '{}') return '';
    return str.length > 600 ? `${str.slice(0, 600)}\n… (생략)` : str;
  } catch {
    return '';
  }
}

export function ConversationChatView({
  app,
  conversationId,
  initialTitle,
  lsConnected,
  sseConnected = true,
  lastSseEvent,
  isPinnedToNotif,
  onTogglePinToNotif,
  onLiveTaskChange,
  onBack,
  onToggleSidebar,
  onNewChat,
  onOpenConversation,
  onToast,
}: {
  app: AppOrBridge;
  conversationId: string;
  initialTitle?: string;
  lsConnected: boolean;
  sseConnected?: boolean;
  lastSseEvent?: AgyEvent | null;
  isPinnedToNotif?: boolean;
  onTogglePinToNotif?: (opts: {
    title?: string;
    liveTask: ConversationLiveTask;
    isRunning?: boolean;
  }) => void;
  onLiveTaskChange?: (
    liveTask: ConversationLiveTask | null,
    isRunning: boolean,
    title?: string,
  ) => void;
  onBack: () => void;
  onToggleSidebar?: () => void;
  onNewChat?: () => void;
  onOpenConversation: (id: string, title?: string) => void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [transcript, setTranscript] =
    useState<ConversationTranscriptResult | null>(() =>
      readCachedTranscript(conversationId),
    );
  const [loading, setLoading] = useState(() => !readCachedTranscript(conversationId));
  const [turnLimit, setTurnLimit] = useState<number>(() => getInitialTurnLimit());
  const [prefs, setPrefs] = useState<ChatViewPrefs>(() => loadChatViewPrefs());
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [expandedThinking, setExpandedThinking] = useState<
    Record<number, boolean>
  >({});
  const [expandedTools, setExpandedTools] = useState<Record<number, boolean>>(
    {},
  );
  const [expandedToolItems, setExpandedToolItems] = useState<
    Record<string, boolean>
  >({});
  const [expandedDetails, setExpandedDetails] = useState<
    Record<number, boolean>
  >({});
  const [rawTurns, setRawTurns] = useState<Record<number, boolean>>({});
  const [copiedTurn, setCopiedTurn] = useState<number | null>(null);
  const [votes, setVotes] = useState<Record<number, TurnVote>>(() =>
    loadTurnVotes(conversationId),
  );
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [chatQuery, setChatQuery] = useState('');

  const [draft, setDraft] = useState('');
  const [pendingUploads, setPendingUploads] = useState<
    Array<UploadedConversationImage & { previewUrl: string }>
  >([]);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [modelTier, setModelTier] = useState('flash');
  const [composerMode, setComposerMode] = useState<ComposerMode>('agent');
  const [sending, setSending] = useState(false);
  const [crossProjectPrompt, setCrossProjectPrompt] = useState<string | null>(
    null,
  );
  const [pollUntil, setPollUntil] = useState<number>(0);
  const [queueState, setQueueState] =
    useState<ConversationMessageQueueState | null>(null);
  const [queueExpanded, setQueueExpanded] = useState(true);
  const [queueBusy, setQueueBusy] = useState(false);
  const [lightboxState, setLightboxState] = useState<{
    items: LightboxItem[];
    index: number;
  } | null>(null);

  const openLightbox = useCallback((items: LightboxItem[], index = 0) => {
    setLightboxState({ items, index });
  }, []);

  const conversationMediaItems = useMemo<LightboxItem[]>(() => {
    const list = transcript?.mediaFiles ?? [];
    return list
      .filter((f) => isImageFilePath(f))
      .map((f) => ({
        src: f,
        alt: f.split('/').pop() || f,
        isLocalFile: true,
        conversationId,
      }));
  }, [transcript?.mediaFiles, conversationId]);

  const conversationArtifactFiles = useMemo(() => {
    const merged = new Set<string>([
      ...(transcript?.mediaFiles ?? []),
      ...(transcript?.artifactFiles ?? []),
    ]);
    return Array.from(merged).sort();
  }, [transcript?.mediaFiles, transcript?.artifactFiles]);

  const messagesRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const viewMenuRef = useRef<HTMLDivElement | null>(null);
  const fetchSeqRef = useRef(0);
  const lastTranscriptSigRef = useRef('');
  const isNearBottomRef = useRef(true);
  const loadingOlderRef = useRef(false);
  const prevLastTurnStepRef = useRef<number | null>(null);
  const pendingPrependScrollRef = useRef<{
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);

  const updatePref = useCallback(
    <K extends keyof ChatViewPrefs>(key: K, value: ChatViewPrefs[K]) => {
      triggerHaptic('light');
      setPrefs((prev) => {
        const next = { ...prev, [key]: value };
        try {
          localStorage.setItem(VIEW_PREFS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // Ignore storage quota issues
        }
        return next;
      });
    },
    [],
  );

  const loadTranscript = useCallback(
    async (silent = false, limitOverride?: number) => {
      const mySeq = ++fetchSeqRef.current;
      const targetLimit = limitOverride ?? turnLimit;
      if (!silent) setLoading(true);
      try {
        const res = await callTool<ConversationTranscriptResult>(
          app,
          'app_get_conversation_transcript',
          { conversationId, limit: targetLimit },
        );
        if (mySeq !== fetchSeqRef.current) return;
        const nextSig = computeTranscriptSignature(res);
        if (nextSig !== lastTranscriptSigRef.current) {
          lastTranscriptSigRef.current = nextSig;
          setTranscript(res);
          if (res.messageQueue) {
            setQueueState(res.messageQueue);
          }
          writeCachedTranscript(res);
        } else if (res.messageQueue) {
          setQueueState(res.messageQueue);
        }
      } catch (err) {
        if (!silent && mySeq === fetchSeqRef.current) {
          onToast('error', err instanceof Error ? err.message : String(err));
        }
      } finally {
        loadingOlderRef.current = false;
        if (!silent && mySeq === fetchSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [app, conversationId, turnLimit, onToast],
  );

  useEffect(() => {
    const cached = readCachedTranscript(conversationId);
    const initialLim = getInitialTurnLimit();
    setTurnLimit(initialLim);
    lastTranscriptSigRef.current = cached
      ? computeTranscriptSignature(cached)
      : '';
    setTranscript(cached);
    setLoading(!cached);
    setCrossProjectPrompt(null);
    setExpandedThinking({});
    setExpandedTools({});
    setExpandedToolItems({});
    setExpandedDetails({});
    setRawTurns({});
    setViewMenuOpen(false);
    setVotes(loadTurnVotes(conversationId));
    setQueueState(cached?.messageQueue ?? null);
    setShowScrollBottom(false);
    setUnreadCount(0);
    setSearchOpen(false);
    setChatQuery('');
    setPendingUploads((prev) => {
      prev.forEach((u) => {
        if (u.previewUrl.startsWith('blob:')) URL.revokeObjectURL(u.previewUrl);
      });
      return [];
    });
    isNearBottomRef.current = true;
    prevLastTurnStepRef.current = null;
    pendingPrependScrollRef.current = null;
    // If cached snapshot exists, hydrate silently in background without flash of skeleton!
    void loadTranscript(Boolean(cached), initialLim);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  useEffect(() => {
    if (!lastSseEvent) return;
    if (lastSseEvent.type === 'conversation.queue_updated') {
      const evCid =
        typeof lastSseEvent.payload?.conversationId === 'string'
          ? lastSseEvent.payload.conversationId
          : undefined;
      if (!evCid || evCid === conversationId) {
        const nextQueue = lastSseEvent.payload?.queue as
          | ConversationMessageQueueState
          | undefined;
        if (nextQueue && Array.isArray(nextQueue.items)) {
          setQueueState(nextQueue);
        } else {
          void callTool<ConversationMessageQueueState>(
            app,
            'app_get_message_queue',
            { conversationId },
          )
            .then((q) => setQueueState(q))
            .catch(() => undefined);
        }
      }
      return;
    }
    if (
      lastSseEvent.type !== 'conversation.updated' &&
      lastSseEvent.type !== 'conversation.created'
    ) {
      return;
    }
    const evCid =
      typeof lastSseEvent.payload?.conversationId === 'string'
        ? lastSseEvent.payload.conversationId
        : undefined;
    if (!evCid || evCid === conversationId) {
      void loadTranscript(true);
    }
  }, [lastSseEvent, conversationId, loadTranscript, app]);

  useEffect(() => {
    if (!viewMenuOpen && !searchOpen) return;
    const win =
      typeof window !== 'undefined'
        ? (window as unknown as {
            __agyCloseActiveOverlay?: (() => boolean) | null;
          })
        : null;
    const prevOverlay = win?.__agyCloseActiveOverlay;
    if (win) {
      win.__agyCloseActiveOverlay = () => {
        if (viewMenuOpen) {
          setViewMenuOpen(false);
          return true;
        }
        if (searchOpen) {
          setChatQuery('');
          setSearchOpen(false);
          return true;
        }
        return false;
      };
    }

    function onMouseDown(e: MouseEvent) {
      if (
        viewMenuOpen &&
        viewMenuRef.current &&
        !viewMenuRef.current.contains(e.target as Node)
      ) {
        setViewMenuOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (viewMenuOpen) setViewMenuOpen(false);
        else if (searchOpen) {
          setChatQuery('');
          setSearchOpen(false);
        }
      }
    }
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
      if (win && win.__agyCloseActiveOverlay) {
        win.__agyCloseActiveOverlay = prevOverlay ?? null;
      }
    };
  }, [viewMenuOpen, searchOpen]);

  const turnsList = transcript?.turns ?? [];
  const turnCount = turnsList.length;
  const latestTurn = turnsList[turnCount - 1];
  const lastTurnStep = latestTurn?.stepIndex ?? null;
  const lastTurnTextLen = latestTurn?.text?.length ?? 0;

  useEffect(() => {
    const el = messagesRef.current;
    if (pendingPrependScrollRef.current && el) {
      const { prevScrollHeight, prevScrollTop } = pendingPrependScrollRef.current;
      pendingPrependScrollRef.current = null;
      const delta = el.scrollHeight - prevScrollHeight;
      el.scrollTop = Math.max(0, prevScrollTop + delta);
      return;
    }

    const prevStep = prevLastTurnStepRef.current;
    prevLastTurnStepRef.current = lastTurnStep;

    if (prevStep === null || isNearBottomRef.current) {
      bottomRef.current?.scrollIntoView({
        behavior: prevStep === null ? 'auto' : 'smooth',
      });
      setUnreadCount(0);
      return;
    }

    if (lastTurnStep !== null && lastTurnStep > prevStep) {
      setUnreadCount((c) => c + 1);
    }
  }, [turnCount, lastTurnStep, lastTurnTextLen]);

  useEffect(() => {
    const syncNow = () => {
      if (document.visibilityState === 'hidden') return;
      void loadTranscript(true);
    };
    window.addEventListener('agy:sync', syncNow);
    document.addEventListener('visibilitychange', syncNow);
    window.addEventListener('focus', syncNow);
    return () => {
      window.removeEventListener('agy:sync', syncNow);
      document.removeEventListener('visibilitychange', syncNow);
      window.removeEventListener('focus', syncNow);
    };
  }, [loadTranscript]);

  useEffect(() => {
    const isRunning = transcript?.runState === 'RUN_STATE_RUNNING';
    const hasPendingQueue = Boolean(
      queueState &&
        !queueState.paused &&
        queueState.items.some((it) => it.status === 'queued' || it.status === 'sending'),
    );
    const inFastWindow = Date.now() < pollUntil;
    const intervalMs = inFastWindow
      ? 950
      : isRunning || hasPendingQueue
        ? 1_350
        : !sseConnected
          ? 2_600
          : 4_000;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void loadTranscript(true);
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [transcript?.runState, queueState, sseConnected, pollUntil, loadTranscript]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [draft]);

  function handleMessagesScroll() {
    const el = messagesRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distFromBottom <= 140;
    isNearBottomRef.current = nearBottom;
    setShowScrollBottom(distFromBottom > 180);
    if (nearBottom) {
      setUnreadCount(0);
    }
    if (
      el.scrollTop <= 140 &&
      !nearBottom &&
      transcript &&
      transcript.totalSteps > transcript.turns.length &&
      turnLimit < 400 &&
      !loadingOlderRef.current
    ) {
      loadingOlderRef.current = true;
      pendingPrependScrollRef.current = {
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
      };
      const nextLimit = Math.min(400, turnLimit + 120);
      setTurnLimit(nextLimit);
      void loadTranscript(true, nextLimit);
    }
  }

  function handleVote(stepIndex: number, nextVote: TurnVote) {
    triggerHaptic('light');
    setVotes((prev) => {
      const updated = { ...prev };
      if (updated[stepIndex] === nextVote) {
        delete updated[stepIndex];
        onToast('info', '평가를 취소했습니다.');
      } else {
        updated[stepIndex] = nextVote;
        onToast('success', '피드백을 저장했습니다.');
      }
      try {
        localStorage.setItem(
          voteStorageKey(conversationId),
          JSON.stringify(updated),
        );
      } catch {
        // Ignore storage quota issues
      }
      return updated;
    });
  }

  async function handleCopyAnswer(stepIndex: number, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      triggerHaptic('success');
      setCopiedTurn(stepIndex);
      onToast('success', '답변을 복사했습니다.');
      window.setTimeout(() => {
        setCopiedTurn((cur) => (cur === stepIndex ? null : cur));
      }, 1700);
    } catch {
      triggerHaptic('error');
      onToast('error', '답변을 복사하지 못했습니다.');
    }
  }

  function handleQuoteTurn(text: string) {
    triggerHaptic('light');
    const firstLines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 2)
      .join(' ');
    const snippet =
      firstLines.length > 110 ? `${firstLines.slice(0, 110)}…` : firstLines;
    const quoted = `> ${snippet}\n\n`;
    setDraft((prev) => (prev.trim() ? `${quoted}${prev}` : quoted));
    window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 30);
  }

  const queueItems = queueState?.items ?? [];
  const queuePaused = Boolean(queueState?.paused);

  async function handleAttachImageFiles(fileList: FileList | File[] | null) {
    if (!fileList || fileList.length === 0 || uploadingImage) return;
    const files = Array.from(fileList).filter((f) =>
      f.type.startsWith('image/'),
    );
    if (files.length === 0) {
      onToast('error', '이미지 파일(PNG/JPG/WebP/GIF)만 첨부할 수 있습니다.');
      return;
    }

    setUploadingImage(true);
    let added = 0;
    try {
      for (const file of files.slice(0, 4)) {
        if (file.size > 10 * 1024 * 1024) {
          onToast('error', `${file.name}: 10 MB 이하 이미지만 첨부 가능합니다.`);
          continue;
        }
        const dataUrl = await blobToDataUrl(file);
        const saved = await callTool<UploadedConversationImage>(
          app,
          'app_upload_conversation_image',
          {
            conversationId,
            fileName: file.name || `paste_${Date.now()}.png`,
            mimeType: file.type || 'image/png',
            dataBase64: dataUrl,
          },
        );
        const previewUrl = URL.createObjectURL(file);
        setPendingUploads((prev) => [...prev, { ...saved, previewUrl }]);
        added += 1;
      }
      if (added > 0) {
        triggerHaptic('success');
        onToast('success', `이미지 ${added}장을 첨부했습니다.`);
      }
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setUploadingImage(false);
    }
  }

  function removePendingUpload(filePath: string) {
    setPendingUploads((prev) => {
      const target = prev.find((u) => u.filePath === filePath);
      if (target?.previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(target.previewUrl);
      }
      return prev.filter((u) => u.filePath !== filePath);
    });
  }

  function composePayloadWithUploads(
    rawText: string,
    includeAttachments: boolean,
  ): { payload: string; displayText: string } {
    const cleanText = rawText.trim();
    if (!includeAttachments || pendingUploads.length === 0) {
      return {
        payload: buildPrefixedMessage(cleanText, composerMode),
        displayText: cleanText,
      };
    }
    const attachLines = pendingUploads
      .map((u) => `- ${u.filePath}`)
      .join('\n');
    const attachNote = `[모바일 첨부 이미지 ${pendingUploads.length}건 — read_file로 확인해 주세요]\n${attachLines}`;
    const body = cleanText ? `${cleanText}\n\n${attachNote}` : attachNote;
    const displayText = cleanText
      ? `${cleanText} (이미지 ${pendingUploads.length}장 첨부)`
      : `이미지 ${pendingUploads.length}장 첨부`;
    return {
      payload: buildPrefixedMessage(body, composerMode),
      displayText,
    };
  }

  async function enqueueMessage(overridePrompt?: string) {
    const rawInput = overridePrompt !== undefined ? overridePrompt : draft;
    const trimmed = rawInput.trim();
    const attachNow = overridePrompt === undefined && pendingUploads.length > 0;
    if ((!trimmed && !attachNow) || queueBusy) return;

    const { payload: messagePayload, displayText } =
      overridePrompt !== undefined
        ? { payload: trimmed, displayText: trimmed }
        : composePayloadWithUploads(trimmed, true);

    triggerHaptic('light');
    try {
      setQueueBusy(true);
      const res = await callTool<{
        item: QueuedConversationMessage;
        queue: ConversationMessageQueueState;
      }>(app, 'app_enqueue_conversation_message', {
        conversationId,
        message: messagePayload,
        displayText: trimmed,
        model: modelTier,
        mode: composerMode,
      });
      setQueueState(res.queue);
      setQueueExpanded(true);
      if (overridePrompt === undefined) {
        setDraft('');
        setPendingUploads((prev) => {
          prev.forEach((u) => {
            if (u.previewUrl.startsWith('blob:')) URL.revokeObjectURL(u.previewUrl);
          });
          return [];
        });
      }
      onToast(
        'success',
        lsConnected
          ? `대기열 #${res.queue.items.length}에 추가했습니다 (응답 완료 시 자동 전송).`
          : `대기열 #${res.queue.items.length}에 저장했습니다 (LS 연결 시 자동 전송).`,
      );
      setPollUntil(Date.now() + 20_000);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setQueueBusy(false);
    }
  }

  async function handleQueueAction(
    action: MessageQueueManageAction,
    extra: {
      itemId?: string;
      direction?: 'up' | 'down' | 'top' | 'bottom';
      message?: string;
    } = {},
  ) {
    if (queueBusy) return;
    triggerHaptic('light');
    try {
      setQueueBusy(true);
      const res = await callTool<{
        queue: ConversationMessageQueueState;
        dispatched?: SendConversationMessageResult;
      }>(app, 'app_manage_message_queue', {
        conversationId,
        action,
        ...extra,
      });
      setQueueState(res.queue);
      if (action === 'send_now') {
        if (res.dispatched?.ok) {
          onToast('success', '대기 메시지를 즉시 전송했습니다.');
          setPollUntil(Date.now() + 20_000);
          await loadTranscript(true);
        } else if (res.dispatched?.error) {
          onToast('error', res.dispatched.error);
        }
      } else if (action === 'clear') {
        onToast('info', '메시지 대기열을 비웠습니다.');
      }
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setQueueBusy(false);
    }
  }

  function handleEditQueuedItem(item: QueuedConversationMessage) {
    const nextDraft = (item.displayText || item.message).trim();
    if (nextDraft) {
      setDraft((prev) => (prev.trim() ? `${prev}\n${nextDraft}` : nextDraft));
    }
    void handleQueueAction('remove', { itemId: item.id });
    window.setTimeout(() => textareaRef.current?.focus(), 30);
  }

  async function submitMessage(
    allowContinueFallback = false,
    overridePrompt?: string,
    forceImmediate = false,
  ) {
    const rawInput =
      overridePrompt !== undefined
        ? overridePrompt
        : allowContinueFallback && crossProjectPrompt
          ? crossProjectPrompt
          : draft;
    const trimmed = rawInput.trim();
    const attachNow =
      overridePrompt === undefined &&
      !allowContinueFallback &&
      pendingUploads.length > 0;
    if (!trimmed && !attachNow) return;

    const shouldAutoQueue =
      !forceImmediate &&
      !allowContinueFallback &&
      (!lsConnected || isRunning || sending || queueItems.length > 0);
    if (shouldAutoQueue) {
      await enqueueMessage(overridePrompt);
      return;
    }
    if (sending) return;

    const { payload: messagePayload } =
      overridePrompt !== undefined
        ? { payload: trimmed }
        : allowContinueFallback && crossProjectPrompt
          ? { payload: trimmed }
          : composePayloadWithUploads(trimmed, true);

    triggerHaptic('medium');
    try {
      setSending(true);
      const res = await callTool<SendConversationMessageResult>(
        app,
        'app_send_conversation_message',
        {
          conversationId,
          message: messagePayload,
          model: modelTier,
          allowContinueFallback,
        },
      );

      if (!res.ok) {
        if (res.crossProjectBlocked) {
          setCrossProjectPrompt(messagePayload);
          onToast(
            'info',
            '다른 프로젝트 대화입니다. 아래 버튼으로 맥락을 이어 새 대화로 계속할 수 있습니다.',
          );
        } else {
          onToast('error', res.error || '메시지 전송에 실패했습니다.');
        }
        return;
      }

      setCrossProjectPrompt(null);
      if (overridePrompt === undefined) {
        setDraft('');
        setPendingUploads((prev) => {
          prev.forEach((u) => {
            if (u.previewUrl.startsWith('blob:')) URL.revokeObjectURL(u.previewUrl);
          });
          return [];
        });
      }

      if (res.mode === 'continued_conversation' && res.newConversationId) {
        onToast('success', '이전 맥락을 이어 새 대화를 시작했습니다.');
        onOpenConversation(res.newConversationId, `[이어쓰기] ${title}`);
        return;
      }

      setPollUntil(Date.now() + 20_000);
      await loadTranscript(true);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  }

  const title =
    transcript?.title ||
    transcript?.summary ||
    initialTitle ||
    `${conversationId.slice(0, 8)}…`;
  const isRunning = transcript?.runState === 'RUN_STATE_RUNNING';

  useEffect(() => {
    onLiveTaskChange?.(transcript?.liveTask ?? null, isRunning, title);
  }, [onLiveTaskChange, transcript?.liveTask, isRunning, title]);

  const displayTurns = useMemo(
    () =>
      buildDisplayTurns(transcript?.turns ?? [], {
        showTools: prefs.showTools,
        adaptiveGrouping: prefs.adaptiveGrouping,
      }),
    [transcript?.turns, prefs.showTools, prefs.adaptiveGrouping],
  );

  const visibleDisplayTurns = useMemo(() => {
    const q = chatQuery.trim().toLowerCase();
    if (!q) return displayTurns;
    return displayTurns.filter((dt) => {
      if ((dt.turn.text || '').toLowerCase().includes(q)) return true;
      if (dt.mergedThinking.some((t) => t.toLowerCase().includes(q))) return true;
      if (dt.mergedNotes.some((n) => n.text.toLowerCase().includes(q))) return true;
      return dt.mergedToolCalls.some((tc) => {
        if (tc.name.toLowerCase().includes(q)) return true;
        try {
          return JSON.stringify(tc.args || '').toLowerCase().includes(q);
        } catch {
          return false;
        }
      });
    });
  }, [displayTurns, chatQuery]);

  const lastAssistantDisplayIdx = useMemo(() => {
    for (let i = displayTurns.length - 1; i >= 0; i -= 1) {
      if (displayTurns[i].turn.role === 'assistant') return i;
    }
    return -1;
  }, [displayTurns]);

  const latestFollowUps = useMemo(() => {
    if (!prefs.showFollowUps || lastAssistantDisplayIdx < 0) return [];
    const target = displayTurns[lastAssistantDisplayIdx];
    if (!target.turn.text?.trim()) return [];
    let userPrompt: string | undefined;
    for (let i = lastAssistantDisplayIdx - 1; i >= 0; i -= 1) {
      if (displayTurns[i].turn.role === 'user' && displayTurns[i].turn.text?.trim()) {
        userPrompt = displayTurns[i].turn.text;
        break;
      }
    }
    const recentTurns = displayTurns
      .slice(Math.max(0, lastAssistantDisplayIdx - 3), lastAssistantDisplayIdx)
      .filter((dt) => Boolean(dt.turn.text?.trim()))
      .map((dt) => ({ role: dt.turn.role, text: dt.turn.text }));
    return deriveFollowUpQuestions({
      text: target.turn.text,
      userPrompt,
      recentTurns,
      projectName: transcript?.projectName,
      toolCalls: target.mergedToolCalls,
    });
  }, [prefs.showFollowUps, displayTurns, lastAssistantDisplayIdx, transcript?.projectName]);

  const totalToolCount = useMemo(
    () => displayTurns.reduce((sum, dt) => sum + dt.mergedToolCalls.length, 0),
    [displayTurns],
  );
  const assistantTurnCount = useMemo(
    () => displayTurns.filter((dt) => dt.turn.role === 'assistant').length,
    [displayTurns],
  );

  const outlineEntries = useMemo(() => {
    const items: Array<{
      domId: string;
      turnStep: number;
      entry: ResponseOutlineEntry;
    }> = [];
    const assistantTurns = displayTurns.filter(
      (dt) => dt.turn.role === 'assistant' && Boolean(dt.turn.text?.trim()),
    );
    for (const dt of assistantTurns.slice(-3)) {
      const headings = extractResponseOutline(dt.turn.text);
      headings.forEach((entry, hIdx) => {
        items.push({
          domId: `outline-${dt.turn.stepIndex}-${hIdx}`,
          turnStep: dt.turn.stepIndex,
          entry,
        });
      });
    }
    return items.slice(-10);
  }, [displayTurns]);

  function handleFollowUpAction(prompt: string) {
    const clean = prompt.trim();
    if (!clean) return;
    if (lsConnected && prefs.instantFollowUpSend) {
      void submitMessage(false, clean);
      return;
    }
    setDraft(clean);
    onToast(
      'info',
      lsConnected
        ? '입력창에 연관 질문을 채웠습니다.'
        : '게이트웨이 연결 대기 중: 입력창에 연관 질문을 채웠습니다.',
    );
    window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 30);
  }

  function handleExpandCollapseAll(expand: boolean) {
    triggerHaptic('light');
    if (!expand) {
      setExpandedTools({});
      setExpandedThinking({});
      setExpandedToolItems({});
      setExpandedDetails({});
      setViewMenuOpen(false);
      return;
    }
    const nextTools: Record<number, boolean> = {};
    const nextThinking: Record<number, boolean> = {};
    const nextDetails: Record<number, boolean> = {};
    for (const dt of displayTurns) {
      if (dt.mergedToolCalls.length > 0) nextTools[dt.turn.stepIndex] = true;
      if (dt.mergedThinking.length > 0) nextThinking[dt.turn.stepIndex] = true;
      if (dt.turn.role === 'assistant' && dt.turn.text?.trim()) {
        nextDetails[dt.turn.stepIndex] = true;
      }
    }
    setExpandedTools(nextTools);
    setExpandedThinking(nextThinking);
    setExpandedDetails(nextDetails);
    setViewMenuOpen(false);
  }

  function handleExportJson() {
    if (!transcript) {
      onToast('error', '내보낼 대화 내역이 아직 없습니다.');
      return;
    }
    try {
      triggerHaptic('success');
      const payload = {
        conversationId,
        title,
        projectName: transcript.projectName || null,
        runState: transcript.runState,
        exportedAt: new Date().toISOString(),
        turns: transcript.turns,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `agy-chat-${conversationId.slice(0, 8)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setViewMenuOpen(false);
      onToast('success', '대화 내역을 JSON으로 저장했습니다.');
    } catch {
      onToast('error', 'JSON 내보내기에 실패했습니다.');
    }
  }

  function handleJumpToOutline(domId: string) {
    setViewMenuOpen(false);
    const scrollToHeading = (targetEl: HTMLElement) => {
      triggerHaptic('light');
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      targetEl.classList.remove('v6-jump-highlight');
      void targetEl.offsetWidth;
      targetEl.classList.add('v6-jump-highlight');
      window.setTimeout(() => {
        targetEl.classList.remove('v6-jump-highlight');
      }, 1500);
    };

    const existing = document.getElementById(domId);
    if (existing) {
      scrollToHeading(existing);
      return;
    }

    // Heading may live inside collapsed "자세히 보기" — expand that turn first!
    const m = domId.match(/^outline-(\d+)-\d+$/);
    if (m) {
      const turnStep = Number(m[1]);
      setExpandedDetails((prev) => ({ ...prev, [turnStep]: true }));
      window.setTimeout(() => {
        const delayed = document.getElementById(domId);
        if (delayed) {
          scrollToHeading(delayed);
        } else {
          onToast('info', '해당 섹션을 현재 뷰에서 찾을 수 없습니다.');
        }
      }, 90);
      return;
    }
    onToast('info', '해당 섹션을 현재 뷰에서 찾을 수 없습니다.');
  }

  return (
    <div className="chat-shell">
      <header className={`chatgpt-topbar ${viewMenuOpen ? 'menu-open' : ''}`}>
        <div className="topbar-left">
          {onToggleSidebar && (
            <button
              type="button"
              className="icon-btn"
              onClick={onToggleSidebar}
              aria-label="사이드바 열기"
              title="메뉴"
            >
              <Menu size={20} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            onClick={onBack}
            title="대화 목록으로"
            aria-label="뒤로"
          >
            <ArrowLeft size={18} />
          </button>
          <div className="v6-chat-title-wrap">
            <div className="v6-chat-title">{title}</div>
            <div className="v6-chat-subtitle muted">
              {isRunning ? (
                <span className="v6-chat-sub-running">
                  ● 응답 생성 중
                </span>
              ) : (
                <span className="mono" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
                  {conversationId.slice(0, 8)}
                </span>
              )}
              {transcript?.projectName && (
                <span className="nav-title-ellipsis">
                  · {transcript.projectName}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="topbar-right">
          <div ref={viewMenuRef} className="v6-session-menu">
            <button
              type="button"
              className={`btn btn-sm ${viewMenuOpen ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => {
                triggerHaptic('light');
                setViewMenuOpen((v) => !v);
              }}
              aria-expanded={viewMenuOpen}
              aria-haspopup="menu"
              title="대화 보기·아웃라인·저장 메뉴"
            >
              <SlidersHorizontal size={13} />
              <span className="v6-view-label">보기</span>
            </button>
            {viewMenuOpen && (
              <>
                <div
                  className="v6-pop-backdrop"
                  aria-hidden="true"
                  onClick={() => setViewMenuOpen(false)}
                />
                <div className="v6-pop" role="menu" aria-label="세션 보기 설정">
                  <div className="v6-sheet-head">
                    <div className="v6-sheet-handle" aria-hidden="true" />
                    <div className="v6-sheet-title-row">
                      <span>보기 · 아웃라인 · 내보내기</span>
                      <button
                        type="button"
                        className="v6-sheet-close"
                        onClick={() => setViewMenuOpen(false)}
                        aria-label="메뉴 닫기"
                      >
                        <X size={16} />
                      </button>
                    </div>
                  </div>
                  <div className="v6-pop-label">표시 및 흐름 옵션</div>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={prefs.summaryFirst}
                  className="v6-pop-item"
                  onClick={() =>
                    updatePref('summaryFirst', !prefs.summaryFirst)
                  }
                >
                  <span>결과 요약 우선 (자세히 보기)</span>
                  <span className="v6-pop-check">
                    {prefs.summaryFirst ? '✓' : ''}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={prefs.adaptiveGrouping}
                  className="v6-pop-item"
                  onClick={() =>
                    updatePref('adaptiveGrouping', !prefs.adaptiveGrouping)
                  }
                >
                  <span>연속 도구 로그 자동 묶기</span>
                  <span className="v6-pop-check">
                    {prefs.adaptiveGrouping ? '✓' : ''}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={prefs.showTools}
                  className="v6-pop-item"
                  onClick={() => updatePref('showTools', !prefs.showTools)}
                >
                  <span>도구 실행 내역 표시</span>
                  <span className="v6-pop-check">
                    {prefs.showTools ? '✓' : ''}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={prefs.showFollowUps}
                  className="v6-pop-item"
                  onClick={() =>
                    updatePref('showFollowUps', !prefs.showFollowUps)
                  }
                >
                  <span>연관 질문 제안 표시</span>
                  <span className="v6-pop-check">
                    {prefs.showFollowUps ? '✓' : ''}
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={prefs.instantFollowUpSend}
                  className="v6-pop-item"
                  onClick={() =>
                    updatePref(
                      'instantFollowUpSend',
                      !prefs.instantFollowUpSend,
                    )
                  }
                >
                  <span>연관 질문 클릭 시 바로 전송</span>
                  <span className="v6-pop-check">
                    {prefs.instantFollowUpSend ? '✓' : ''}
                  </span>
                </button>

                <div className="v6-pop-sep" />
                <div className="v6-pop-label">로그 일괄 제어</div>
                <div className="v6-pop-row-actions">
                  <button
                    type="button"
                    className="v6-pop-mini-btn"
                    onClick={() => handleExpandCollapseAll(true)}
                  >
                    모두 펼치기
                  </button>
                  <button
                    type="button"
                    className="v6-pop-mini-btn"
                    onClick={() => handleExpandCollapseAll(false)}
                  >
                    모두 접기
                  </button>
                </div>

                {conversationArtifactFiles.length > 0 && (
                  <>
                    <div className="v6-pop-sep" />
                    <div className="v6-pop-label">
                      <ImageIcon size={11} style={{ marginRight: 4 }} />
                      <span>이미지 · 아티팩트 ({conversationArtifactFiles.length})</span>
                    </div>
                    <div className="v6-pop-outline">
                      {conversationArtifactFiles.slice(0, 14).map((f) => {
                        const isImg = isImageFilePath(f);
                        const label = f.split('/').pop() || f;
                        return (
                          <button
                            key={f}
                            type="button"
                            className="v6-pop-outline-item lv-2"
                            onClick={() => {
                              setViewMenuOpen(false);
                              if (isImg) {
                                const imgIdx = conversationMediaItems.findIndex(
                                  (it) => it.src === f,
                                );
                                openLightbox(
                                  conversationMediaItems.length > 0
                                    ? conversationMediaItems
                                    : [
                                        {
                                          src: f,
                                          alt: label,
                                          isLocalFile: true,
                                          conversationId,
                                        },
                                      ],
                                  imgIdx >= 0 ? imgIdx : 0,
                                );
                              } else {
                                void openFileInAuxPane(app, f, {
                                  conversationId,
                                }).then((res) => {
                                  if (!res.opened && res.reason) {
                                    onToast('error', res.reason);
                                  }
                                });
                              }
                            }}
                          >
                            {isImg ? (
                              <ImageIcon size={12} aria-hidden="true" />
                            ) : (
                              <FileText size={12} aria-hidden="true" />
                            )}
                            <span className="v6-pop-outline-text mono">
                              {label}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}

                {outlineEntries.length > 0 && (
                  <>
                    <div className="v6-pop-sep" />
                    <div className="v6-pop-label">
                      <ListTree size={11} style={{ marginRight: 4 }} />
                      <span>응답 아웃라인</span>
                    </div>
                    <div className="v6-pop-outline">
                      {outlineEntries.map((item) => (
                        <button
                          key={item.domId}
                          type="button"
                          className={`v6-pop-outline-item lv-${item.entry.level}`}
                          onClick={() => handleJumpToOutline(item.domId)}
                        >
                          <span className="v6-pop-outline-dot" />
                          <span className="v6-pop-outline-text">
                            {item.entry.text}
                          </span>
                        </button>
                      ))}
                    </div>
                  </>
                )}

                <div className="v6-pop-sep" />
                <button
                  type="button"
                  className="v6-pop-item"
                  onClick={() => {
                    setViewMenuOpen(false);
                    void loadTranscript(false);
                  }}
                >
                  <span>대화 새로고침</span>
                  <RefreshCw size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="v6-pop-item"
                  onClick={handleExportJson}
                >
                  <span>대화 JSON 저장</span>
                  <Download size={13} aria-hidden="true" />
                </button>
              </div>
              </>
            )}
          </div>
          <button
            type="button"
            className={`icon-btn ${searchOpen ? 'pill-info' : ''}`}
            onClick={() => {
              triggerHaptic('light');
              setSearchOpen((prev) => {
                const next = !prev;
                if (next) {
                  window.setTimeout(() => searchInputRef.current?.focus(), 40);
                } else {
                  setChatQuery('');
                }
                return next;
              });
            }}
            title="대화 내 검색"
            aria-label="대화 내 검색"
            aria-pressed={searchOpen}
          >
            <Search size={16} />
          </button>
          <button
            type="button"
            className="icon-btn v6-chat-refresh-btn"
            onClick={() => void loadTranscript(false)}
            disabled={loading}
            title="새로고침"
            aria-label="새로고침"
          >
            <RefreshCw size={16} />
          </button>
          {onNewChat && (
            <button
              type="button"
              className="icon-btn"
              onClick={onNewChat}
              title="새 채팅"
              aria-label="새 채팅"
            >
              <SquarePen size={18} />
            </button>
          )}
        </div>
      </header>

      {searchOpen && (
        <div className="v6-chat-search-bar" role="search" aria-label="대화 내 검색">
          <Search size={14} className="muted" aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="search"
            className="v6-chat-search-input"
            placeholder="메시지 · 코드 · 도구 호출 검색..."
            value={chatQuery}
            onChange={(e) => setChatQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setChatQuery('');
                setSearchOpen(false);
              }
            }}
          />
          {chatQuery.trim() && (
            <span className="pill mono" style={{ fontSize: 11 }}>
              {visibleDisplayTurns.length}/{displayTurns.length}턴
            </span>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-xs"
            title="검색 닫기"
            aria-label="검색 닫기"
            onClick={() => {
              setChatQuery('');
              setSearchOpen(false);
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      <div className="chat-messages-stage">
        <div
          ref={messagesRef}
          className="chat-messages"
          onScroll={handleMessagesScroll}
        >
        {loading && !transcript ? (
          <div className="chat-answer">
            <div className="chat-assistant-head">
              <span className="chat-assistant-mini" aria-hidden="true">
                <BrandGlyph size={14} />
              </span>
              <span className="chat-assistant-name">Antigravity</span>
            </div>
            <div className="chat-card">
              <div className="chat-pulse-row">
                <span className="chat-pulse" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <span className="chat-muted-small">대화 내역을 불러오는 중…</span>
              </div>
              <div className="chat-skeleton" style={{ width: '92%' }} />
              <div className="chat-skeleton" style={{ width: '76%' }} />
              <div className="chat-skeleton" style={{ width: '48%' }} />
            </div>
          </div>
        ) : displayTurns.length === 0 ? (
          <div className="chat-card chat-empty-card">
            <div className="chat-assistant-head" style={{ marginBottom: 8 }}>
              <span className="chat-assistant-mini" aria-hidden="true">
                <BrandGlyph size={14} />
              </span>
              <span className="chat-assistant-name">새 대화</span>
            </div>
            <p className="chat-p muted" style={{ margin: 0 }}>
              {transcript?.hasTranscriptFile
                ? '표시할 메시지가 없습니다.'
                : '아직 대화가 비어 있습니다. 아래 입력창으로 첫 메시지를 보내보세요.'}
            </p>
          </div>
        ) : (
          <>
            {transcript &&
              transcript.totalSteps > transcript.turns.length &&
              turnLimit < 400 && (
                <div className="v6-load-more-wrap">
                  <button
                    type="button"
                    className="v6-load-more-btn"
                    onClick={() => {
                      const el = messagesRef.current;
                      if (el) {
                        pendingPrependScrollRef.current = {
                          prevScrollHeight: el.scrollHeight,
                          prevScrollTop: el.scrollTop,
                        };
                      }
                      loadingOlderRef.current = true;
                      const nextLimit = Math.min(400, turnLimit + 120);
                      setTurnLimit(nextLimit);
                      void loadTranscript(true, nextLimit);
                    }}
                  >
                    <span>
                      이전 대화 더 보기 ({transcript.turns.length} / {transcript.totalSteps})
                    </span>
                  </button>
                </div>
              )}
            {visibleDisplayTurns.length === 0 && chatQuery.trim() ? (
              <div className="chat-card" style={{ maxWidth: 480, margin: '12px auto' }}>
                <div className="muted" style={{ fontSize: 13 }}>
                  "{chatQuery.trim()}"에 해당하는 대화 내용이 없습니다.
                </div>
              </div>
            ) : (
              visibleDisplayTurns.map((dt) => {
            const {
              turn,
              mergedThinking,
              mergedToolCalls,
              mergedMedia,
              mergedNotes,
              hasError,
            } = dt;
            const isUser = turn.role === 'user';
            const thinkingOpen = Boolean(expandedThinking[turn.stepIndex]);
            const toolsOpen = Boolean(expandedTools[turn.stepIndex]);
            const isRaw = Boolean(rawTurns[turn.stepIndex]);
            const vote = votes[turn.stepIndex];
            const isLatestAssistant =
              lastAssistantDisplayIdx >= 0 &&
              dt === displayTurns[lastAssistantDisplayIdx] &&
              !chatQuery.trim();

            if (isUser) {
              const userLightboxItems: LightboxItem[] = mergedMedia.map((m) => ({
                src: m.uri,
                alt: m.name || '업로드 이미지',
                isLocalFile:
                  !/^https?:/i.test(m.uri) && !m.uri.startsWith('data:'),
                mimeType: m.mimeType,
                conversationId,
              }));
              return (
                <div
                  key={`${turn.stepIndex}-${turn.role}`}
                  className="chat-bubble-row user"
                >
                  {userLightboxItems.length > 0 && (
                    <div
                      className={`v6-user-media-grid ${
                        userLightboxItems.length === 1 ? 'is-single' : 'is-multi'
                      }`}
                    >
                      {userLightboxItems.map((item, mIdx) => (
                        <MediaThumbnail
                          key={`${mIdx}-${item.src}`}
                          item={item}
                          app={app}
                          variant="user"
                          onToast={onToast}
                          onOpen={() => openLightbox(userLightboxItems, mIdx)}
                        />
                      ))}
                    </div>
                  )}
                  {turn.text?.trim() && (
                    <div className="chat-bubble user">{turn.text}</div>
                  )}
                  {(turn.externalSender || turn.timestamp) && (
                    <div className="chat-meta">
                      {turn.externalSender && (
                        <span className="chat-badge">{turn.externalSender}</span>
                      )}
                      {turn.timestamp && (
                        <span>{formatRelativeTime(turn.timestamp)}</span>
                      )}
                    </div>
                  )}
                </div>
              );
            }

            const hasTools = prefs.showTools && mergedToolCalls.length > 0;
            const hasFlowActivity = hasTools || mergedNotes.length > 0;
            const combinedThinking = mergedThinking.join('\n\n---\n\n');
            const runSummary = hasFlowActivity
              ? summarizeToolRunGroup(mergedToolCalls)
              : null;

            return (
              <article
                key={`${turn.stepIndex}-${turn.role}`}
                className={`chat-bubble-row assistant chat-answer ${hasError ? 'v5-critical' : ''}`}
              >
                <div className="chat-assistant-head">
                  <span
                    className="chat-assistant-mini"
                    title={turn.model || 'Antigravity'}
                    aria-hidden="true"
                  >
                    <BrandGlyph size={14} />
                  </span>
                  <span className="chat-assistant-name">
                    {formatModelLabel(turn.model)}
                  </span>
                  {turn.timestamp && (
                    <span className="chat-assistant-time">
                      · {formatRelativeTime(turn.timestamp)}
                    </span>
                  )}
                  <span
                    className={`v6-turn-status ${
                      isLatestAssistant && isRunning
                        ? 'is-running'
                        : hasError
                          ? 'is-err'
                          : 'is-ok'
                    }`}
                  >
                    {isLatestAssistant && isRunning ? (
                      <>
                        <Loader2 size={12} className="spin" aria-hidden="true" />
                        <span>진행 중</span>
                      </>
                    ) : hasError ? (
                      <>
                        <AlertTriangle size={12} aria-hidden="true" />
                        <span>오류 확인</span>
                      </>
                    ) : (
                      <>
                        <Check size={12} aria-hidden="true" />
                        <span>완료</span>
                      </>
                    )}
                  </span>
                </div>

                {(combinedThinking || runSummary) && (
                  <div className="v6-flow-logs">
                    {combinedThinking && (
                      <div className="v6-run-group">
                        <button
                          type="button"
                          className="v6-run-btn"
                          aria-expanded={thinkingOpen}
                          onClick={() => {
                            triggerHaptic('light');
                            setExpandedThinking((p) => ({
                              ...p,
                              [turn.stepIndex]: !thinkingOpen,
                            }));
                          }}
                        >
                          <span className="v6-run-chev" aria-hidden="true">
                            {thinkingOpen ? (
                              <ChevronDown size={13} />
                            ) : (
                              <ChevronRight size={13} />
                            )}
                          </span>
                          <span className="v6-run-icon" aria-hidden="true">
                            <BrainCircuit size={14} />
                          </span>
                          <span className="v6-run-label">추론 과정</span>
                          <span className="v6-run-meta mono">
                            {combinedThinking.length.toLocaleString()}자
                          </span>
                        </button>
                        {thinkingOpen && (
                          <div className="v6-run-body">
                            <pre className="chat-thinking-pre">
                              {combinedThinking}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}

                    {runSummary && (
                      <div className="v6-run-group">
                        <button
                          type="button"
                          className="v6-run-btn"
                          aria-expanded={toolsOpen}
                          onClick={() => {
                            triggerHaptic('light');
                            setExpandedTools((p) => ({
                              ...p,
                              [turn.stepIndex]: !toolsOpen,
                            }));
                          }}
                        >
                          <span className="v6-run-chev" aria-hidden="true">
                            {toolsOpen ? (
                              <ChevronDown size={13} />
                            ) : (
                              <ChevronRight size={13} />
                            )}
                          </span>
                          <span className="v6-run-icon" aria-hidden="true">
                            {renderRunGroupIcon(runSummary.iconKind)}
                          </span>
                          <span className="v6-run-label">
                            {hasTools ? runSummary.label : '중간 진행 메모'}
                          </span>
                          <span className="v6-run-meta">
                            {mergedNotes.length > 0
                              ? `${mergedNotes.length}단계${hasTools ? ' · ' : ''}`
                              : ''}
                            {hasTools ? `도구 ${runSummary.toolCount}회` : ''}
                            {runSummary.fileCount > 0
                              ? ` · 파일 ${runSummary.fileCount}개`
                              : ''}
                          </span>
                          <span
                            className={`v6-run-state ${hasError ? 'is-err' : 'is-ok'}`}
                            aria-hidden="true"
                          >
                            {hasError ? '!' : '✓'}
                          </span>
                        </button>
                        {toolsOpen && (
                          <div className="v6-run-body">
                            {mergedNotes.map((note) => (
                              <div
                                key={`note-${note.stepIndex}`}
                                className="v6-step-note"
                              >
                                <span className="v6-step-note-badge">
                                  경과
                                </span>
                                <span className="v6-step-note-text">
                                  {note.text}
                                </span>
                              </div>
                            ))}
                            {mergedToolCalls.map((tc, idx) => {
                              const itemSummary = runSummary.items[idx];
                              const itemKey = `${turn.stepIndex}:${idx}`;
                              const itemOpen = Boolean(
                                expandedToolItems[itemKey],
                              );
                              const argsPreview = formatToolArgsPreview(
                                tc.args,
                              );
                              return (
                                <div key={idx} className="v6-tool-fold">
                                  <button
                                    type="button"
                                    className="v6-tool-fold-btn"
                                    aria-expanded={itemOpen}
                                    disabled={!argsPreview}
                                    onClick={() => {
                                      if (!argsPreview) return;
                                      triggerHaptic('light');
                                      setExpandedToolItems((prev) => ({
                                        ...prev,
                                        [itemKey]: !itemOpen,
                                      }));
                                    }}
                                  >
                                    <span className="v6-tool-idx mono">
                                      {String(idx + 1).padStart(2, '0')}
                                    </span>
                                    <span className="v6-tool-name mono">
                                      {tc.name}
                                    </span>
                                    {itemSummary?.target && (
                                      <span className="v6-tool-target mono">
                                        {itemSummary.target}
                                      </span>
                                    )}
                                    {argsPreview && (
                                      <span
                                        className="v6-tool-toggle"
                                        aria-hidden="true"
                                      >
                                        {itemOpen ? '−' : '+'}
                                      </span>
                                    )}
                                  </button>
                                  {itemOpen && argsPreview && (
                                    <pre className="chat-tool-args-pre v6-tool-args">
                                      {argsPreview}
                                    </pre>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {mergedMedia.length > 0 && (() => {
                  const lowText = (turn.text || '').toLowerCase();
                  const extraMedia = mergedMedia.filter((m) => {
                    const base = (
                      m.uri.split(/[\\/]/).pop() ||
                      m.name ||
                      ''
                    ).toLowerCase();
                    if (!base) return true;
                    return !lowText.includes(base);
                  });
                  if (extraMedia.length === 0) return null;
                  const stripItems: LightboxItem[] = extraMedia.map((m) => ({
                    src: m.uri,
                    alt: m.name || '이미지',
                    isLocalFile:
                      !/^https?:/i.test(m.uri) && !m.uri.startsWith('data:'),
                    mimeType: m.mimeType,
                    conversationId,
                  }));
                  return (
                    <div className="v6-media-strip">
                      {stripItems.map((item, sIdx) => (
                        <MediaThumbnail
                          key={`${sIdx}-${item.src}`}
                          item={item}
                          app={app}
                          variant="strip"
                          onToast={onToast}
                          onOpen={() => openLightbox(stripItems, sIdx)}
                        />
                      ))}
                    </div>
                  );
                })()}

                {turn.text &&
                  (isRaw ? (
                    <div className="chat-codebox" style={{ width: '100%' }}>
                      <div className="chat-codehead">
                        <span className="chat-code-lang">Markdown 원문</span>
                      </div>
                      <pre className="chat-code-pre chat-raw-pre">
                        <code>{turn.text}</code>
                      </pre>
                    </div>
                  ) : (
                    <MarkdownResponse
                      text={turn.text}
                      turnId={String(turn.stepIndex)}
                      app={app}
                      conversationId={conversationId}
                      onToast={onToast}
                      onFollowUp={handleFollowUpAction}
                      onOpenLightbox={openLightbox}
                      compactSummary={prefs.summaryFirst}
                      detailsExpanded={Boolean(expandedDetails[turn.stepIndex])}
                      onToggleDetails={() =>
                        setExpandedDetails((prev) => ({
                          ...prev,
                          [turn.stepIndex]: !prev[turn.stepIndex],
                        }))
                      }
                    />
                  ))}

                {isLatestAssistant &&
                  !isRunning &&
                  latestFollowUps.length > 0 && (
                    <FollowUpChipBar
                      items={latestFollowUps}
                      onFollowUp={handleFollowUpAction}
                      disabled={sending}
                      title="연관 질문"
                    />
                  )}

                {turn.text && (
                  <div className="chat-actions">
                    <button
                      type="button"
                      className={copiedTurn === turn.stepIndex ? 'on' : undefined}
                      title="답변 복사"
                      aria-label="답변 복사"
                      onClick={() =>
                        void handleCopyAnswer(turn.stepIndex, turn.text)
                      }
                    >
                      {copiedTurn === turn.stepIndex ? (
                        <Check size={15} />
                      ) : (
                        <Copy size={15} />
                      )}
                    </button>
                    <button
                      type="button"
                      className={vote === 'like' ? 'on' : undefined}
                      title="좋아요"
                      aria-label="좋아요"
                      aria-pressed={vote === 'like'}
                      onClick={() => handleVote(turn.stepIndex, 'like')}
                    >
                      <ThumbsUp size={15} />
                    </button>
                    <button
                      type="button"
                      className={vote === 'dislike' ? 'on' : undefined}
                      title="싫어요"
                      aria-label="싫어요"
                      aria-pressed={vote === 'dislike'}
                      onClick={() => handleVote(turn.stepIndex, 'dislike')}
                    >
                      <ThumbsDown size={15} />
                    </button>
                    <button
                      type="button"
                      className={isRaw ? 'on' : undefined}
                      title={isRaw ? '서식 보기로 전환' : '마크다운 원문 보기'}
                      aria-label="마크다운 원문 전환"
                      aria-pressed={isRaw}
                      onClick={() => {
                        triggerHaptic('light');
                        setRawTurns((prev) => ({
                          ...prev,
                          [turn.stepIndex]: !isRaw,
                        }));
                      }}
                    >
                      <Code2 size={15} />
                    </button>
                    {lsConnected && (
                      <button
                        type="button"
                        title="이 답변을 인용해 이어 묻기"
                        aria-label="이 답변을 인용해 이어 묻기"
                        onClick={() => handleQuoteTurn(turn.text)}
                      >
                        <CornerDownLeft size={15} />
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })
            )}
          </>
        )}

        {isRunning && (
          <div className="chat-answer chat-generating">
            <div className="chat-assistant-head">
              <span className="chat-assistant-mini" aria-hidden="true">
                <BrandGlyph size={14} />
              </span>
              <span className="chat-assistant-name">Antigravity</span>
            </div>
            <div className="chat-card">
              <div className="chat-pulse-row">
                <span className="chat-pulse" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
                <span className="chat-muted-small">답변을 작성하고 있습니다…</span>
              </div>
              <div className="chat-skeleton" style={{ width: '90%' }} />
              <div className="chat-skeleton" style={{ width: '72%' }} />
              <div className="chat-skeleton" style={{ width: '44%' }} />
            </div>
          </div>
        )}
          <div ref={bottomRef} />
        </div>

        {showScrollBottom && (
          <div className="chat-scroll-bottom-wrap">
            <button
              type="button"
              className="chat-scroll-bottom-btn"
              aria-label="맨 아래로 이동"
              title="맨 아래로 이동"
              onClick={() => {
                triggerHaptic('light');
                setUnreadCount(0);
                bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
              }}
            >
              <ArrowDown size={15} />
              <span>
                {unreadCount > 0 ? `새 메시지 ${unreadCount}개 · 최신으로` : '최신 답변'}
              </span>
            </button>
          </div>
        )}
      </div>

      {transcript?.liveTask && (
        <LiveTaskCard
          liveTask={transcript.liveTask}
          isRunning={isRunning}
          isPinnedToNotif={isPinnedToNotif}
          onTogglePinToNotif={
            onTogglePinToNotif
              ? () =>
                  onTogglePinToNotif({
                    title,
                    liveTask: transcript.liveTask!,
                    isRunning,
                  })
              : undefined
          }
        />
      )}

      {/* ChatGPT Floating Pill Composer + Message Queue Tray */}
      <div className="chatgpt-composer-dock">
        {(queueItems.length > 0 || queuePaused) && (
          <div className="v6-queue-tray" aria-label="메시지 대기열">
            <div className="v6-queue-head">
              <button
                type="button"
                className="v6-queue-toggle"
                onClick={() => setQueueExpanded((v) => !v)}
                aria-expanded={queueExpanded}
              >
                <span
                  className={`v6-queue-dot ${
                    queueItems.some((it) => it.status === 'failed')
                      ? 'is-err'
                      : queueItems.some((it) => it.status === 'sending')
                        ? 'is-sending'
                        : queuePaused
                          ? 'is-paused'
                          : 'is-ready'
                  }`}
                />
                <span className="v6-queue-title">
                  메시지 대기열 ({queueItems.length})
                </span>
                <span className="v6-queue-sub">
                  {queuePaused
                    ? '일시정지됨'
                    : queueItems.some((it) => it.status === 'failed')
                      ? '오류 확인'
                      : !lsConnected
                        ? 'LS 연결 시 자동 전송'
                        : isRunning
                          ? '현재 응답 후 자동 전송'
                          : '순차 전송 준비'}
                </span>
                {queueExpanded ? (
                  <ChevronDown size={14} aria-hidden="true" />
                ) : (
                  <ChevronUp size={14} aria-hidden="true" />
                )}
              </button>
              <div className="v6-queue-head-actions">
                <button
                  type="button"
                  className="v6-queue-head-btn"
                  disabled={queueBusy}
                  onClick={() =>
                    void handleQueueAction(queuePaused ? 'resume' : 'pause')
                  }
                  title={queuePaused ? '대기열 재개' : '대기열 일시정지'}
                >
                  {queuePaused ? <Play size={12} /> : <Pause size={12} />}
                  <span>{queuePaused ? '재개' : '일시정지'}</span>
                </button>
                {queueItems.length > 0 && (
                  <button
                    type="button"
                    className="v6-queue-head-btn is-danger"
                    disabled={queueBusy}
                    onClick={() => void handleQueueAction('clear')}
                    title="대기열 전체 삭제"
                    aria-label="대기열 비우기"
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>

            {queueExpanded && queueItems.length > 0 && (
              <div className="v6-queue-list">
                {queueItems.map((item, idx) => (
                  <div
                    key={item.id}
                    className={`v6-queue-item is-${item.status}`}
                  >
                    <span className="v6-queue-idx mono">#{idx + 1}</span>
                    <div className="v6-queue-body">
                      <div className="v6-queue-text">
                        {item.displayText || item.message}
                      </div>
                      <div className="v6-queue-meta">
                        {item.status === 'sending' && (
                          <span className="chat-badge ok">전송 중</span>
                        )}
                        {item.status === 'failed' && (
                          <span className="chat-badge err">
                            실패{item.error ? `: ${item.error}` : ''}
                          </span>
                        )}
                        {item.mode && item.mode !== 'agent' && (
                          <span className="v6-queue-chip">
                            {item.mode === 'plan' ? '계획 먼저' : '설명·분석'}
                          </span>
                        )}
                        {item.model && (
                          <span className="v6-queue-chip mono">
                            {item.model}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="v6-queue-actions">
                      {item.status === 'failed' && (
                        <button
                          type="button"
                          className="v6-queue-icon-btn"
                          title="다시 시도"
                          aria-label="대기 메시지 다시 시도"
                          disabled={queueBusy}
                          onClick={() =>
                            void handleQueueAction('retry', { itemId: item.id })
                          }
                        >
                          <RotateCcw size={13} />
                        </button>
                      )}
                      {item.status !== 'sending' && lsConnected && (
                        <button
                          type="button"
                          className="v6-queue-icon-btn"
                          title="지금 바로 전송"
                          aria-label="지금 바로 전송"
                          disabled={queueBusy}
                          onClick={() =>
                            void handleQueueAction('send_now', {
                              itemId: item.id,
                            })
                          }
                        >
                          <Play size={12} />
                        </button>
                      )}
                      {idx > 0 && item.status !== 'sending' && (
                        <button
                          type="button"
                          className="v6-queue-icon-btn"
                          title="위로 이동"
                          aria-label="대기 순서 위로 이동"
                          disabled={queueBusy}
                          onClick={() =>
                            void handleQueueAction('move', {
                              itemId: item.id,
                              direction: 'up',
                            })
                          }
                        >
                          <ArrowUp size={13} />
                        </button>
                      )}
                      {item.status !== 'sending' && (
                        <button
                          type="button"
                          className="v6-queue-icon-btn"
                          title="수정"
                          aria-label="대기 메시지 수정"
                          disabled={queueBusy}
                          onClick={() => handleEditQueuedItem(item)}
                        >
                          <Pencil size={12} />
                        </button>
                      )}
                      {item.status !== 'sending' && (
                        <button
                          type="button"
                          className="v6-queue-icon-btn"
                          title="대기열에서 삭제"
                          aria-label="대기열에서 삭제"
                          disabled={queueBusy}
                          onClick={() =>
                            void handleQueueAction('remove', {
                              itemId: item.id,
                            })
                          }
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {crossProjectPrompt && (
          <div
            className="notice warning"
            style={{ maxWidth: 760, margin: '0 auto 8px' }}
          >
            <div style={{ marginBottom: 6 }}>
              다른 프로젝트 컨텍스트 대화입니다. 맥락을 이어 새 대화를 시작할까요?
            </div>
            <button
              className="btn btn-primary btn-sm"
              disabled={sending}
              onClick={() => void submitMessage(true, undefined, true)}
            >
              이 맥락으로 새 대화 이어쓰기
            </button>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitMessage(false);
          }}
          className="chatgpt-pill-box"
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              void handleAttachImageFiles(e.target.files);
              e.target.value = '';
            }}
          />
          {pendingUploads.length > 0 && (
            <div className="v6-staged-uploads" aria-label="첨부된 이미지">
              {pendingUploads.map((up) => (
                <div key={up.filePath} className="v6-staged-chip">
                  <img
                    src={up.previewUrl}
                    alt={up.fileName}
                    className="v6-staged-thumb"
                  />
                  <span className="v6-staged-name mono">{up.fileName}</span>
                  <button
                    type="button"
                    className="v6-staged-rm"
                    aria-label={`${up.fileName} 첨부 취소`}
                    onClick={() => removePendingUpload(up.filePath)}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            rows={1}
            className="chatgpt-pill-textarea"
            placeholder={
              !lsConnected
                ? 'LS 오프라인 — 입력 시 대기열 저장'
                : isRunning || queueItems.length > 0
                  ? '응답 중에도 대기열에 추가할 수 있습니다'
                  : '무엇이든 물어보세요 (이미지 첨부 가능)'
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onPaste={(e) => {
              const items = e.clipboardData?.items;
              if (!items) return;
              const pastedImages: File[] = [];
              for (let idx = 0; idx < items.length; idx += 1) {
                const it = items[idx];
                if (it.kind === 'file' && it.type.startsWith('image/')) {
                  const file = it.getAsFile();
                  if (file) pastedImages.push(file);
                }
              }
              if (pastedImages.length > 0) {
                e.preventDefault();
                void handleAttachImageFiles(pastedImages);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void submitMessage(false);
              }
            }}
          />
          <div className="chatgpt-pill-actions">
            <div className="v6-composer-left">
              <button
                type="button"
                className="v6-attach-img-btn"
                disabled={uploadingImage}
                title="사진·스크린샷 첨부"
                aria-label="이미지 첨부"
                onClick={() => fileInputRef.current?.click()}
              >
                {uploadingImage ? (
                  <Loader2 size={14} className="spin" />
                ) : (
                  <ImagePlus size={15} />
                )}
              </button>
              <select
                className="pill mono v6-composer-select"
                value={modelTier}
                onChange={(e) => setModelTier(e.target.value)}
                title="모델 티어 선택"
                aria-label="모델 티어 선택"
              >
                <option value="flash_lite">Flash Lite</option>
                <option value="flash">Flash</option>
                <option value="pro">Pro</option>
              </select>
              <select
                className="pill v6-composer-select"
                value={composerMode}
                onChange={(e) =>
                  setComposerMode(e.target.value as ComposerMode)
                }
                title="응답 모드 선택"
                aria-label="응답 모드 선택"
              >
                <option value="agent">Agent</option>
                <option value="plan">계획 먼저</option>
                <option value="ask">설명 · 분석</option>
              </select>
              {assistantTurnCount > 0 && (
                <span className="v6-toolbar-meta mono">
                  응답 {assistantTurnCount}턴
                  {totalToolCount > 0 ? ` · 도구 ${totalToolCount}회` : ''}
                </span>
              )}
            </div>
            <div className="v6-composer-right">
              {lsConnected && !isRunning && queueItems.length === 0 && (
                <button
                  type="button"
                  className="v6-queue-add-pill"
                  disabled={(!draft.trim() && pendingUploads.length === 0) || queueBusy || uploadingImage}
                  title="지금 바로 보내지 않고 대기열에 예약"
                  aria-label="대기열에 예약"
                  onClick={() => void enqueueMessage()}
                >
                  <ListPlus size={14} />
                  <span className="v6-queue-add-label">대기</span>
                </button>
              )}
              <button
                type="submit"
                className={`chatgpt-send-circle ${
                  !lsConnected || isRunning || queueItems.length > 0
                    ? 'is-queue-mode'
                    : ''
                }`}
                disabled={(!draft.trim() && pendingUploads.length === 0) || queueBusy || uploadingImage}
                title={
                  !lsConnected || isRunning || queueItems.length > 0
                    ? '대기열에 추가'
                    : '전송'
                }
                aria-label={
                  !lsConnected || isRunning || queueItems.length > 0
                    ? '대기열에 추가'
                    : '전송'
                }
              >
                {!lsConnected || isRunning || queueItems.length > 0 ? (
                  <ListPlus size={17} strokeWidth={2.3} />
                ) : (
                  <ArrowUp size={18} strokeWidth={2.5} />
                )}
              </button>
            </div>
          </div>
        </form>
      </div>

      {lightboxState && (
        <ImageLightbox
          items={lightboxState.items}
          initialIndex={lightboxState.index}
          app={app}
          onToast={onToast}
          onClose={() => setLightboxState(null)}
        />
      )}
    </div>
  );
}
