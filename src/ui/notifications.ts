import type {
  AccountQuotaData,
  AgyEvent,
  ConversationLiveTask,
  TabId,
} from '../shared/types.js';
import { triggerHaptic } from './feedback.js';

export interface AppNotificationPrefs {
  enabled: boolean;
  backgroundServiceEnabled: boolean;
  inAppBanners: boolean;
  taskCompleted: boolean;
  queueUpdates: boolean;
  accountAlerts: boolean;
  systemAlerts: boolean;
  onlyWhenInactive: boolean;
  sound: boolean;
  vibrate: boolean;
}

export type AppNotificationPermission =
  | 'granted'
  | 'denied'
  | 'default'
  | 'unsupported';

export interface AppNotificationEntry {
  id: string;
  kind: 'task' | 'alert' | 'system';
  title: string;
  body: string;
  timestamp: string;
  conversationId?: string;
  tab?: TabId;
  read: boolean;
}

interface AndroidNotificationStatusJson {
  supported?: boolean;
  granted?: boolean;
  sdkInt?: number;
  enabled?: boolean;
  backgroundServiceEnabled?: boolean;
  taskCompleted?: boolean;
  queueUpdates?: boolean;
  accountAlerts?: boolean;
  systemAlerts?: boolean;
  sound?: boolean;
  vibrate?: boolean;
}

interface AgyAndroidNotifBridge {
  getNotificationStatus?: () => string;
  requestNotificationPermission?: () => void;
  openNotificationSettings?: () => void;
  configureNotifications?: (configJson: string) => void;
  notify?: (
    title: string,
    body: string,
    kind: string,
    conversationId: string,
    tab: string,
    dedupeKey: string,
  ) => void;
  consumePendingNavTarget?: () => string;
  pinProgressNotification?: (jsonStr: string) => void;
  updateProgressNotification?: (jsonStr: string) => void;
  unpinProgressNotification?: (conversationId: string) => void;
  getPinnedProgressIds?: () => string;
}

const PREFS_KEY = 'agy_control_notif_prefs_v1';
const FEED_KEY = 'agy_control_notif_feed_v1';
const DISMISS_BANNER_KEY = 'agy_control_notif_banner_dismissed_v1';
const PINNED_PROGRESS_KEY = 'agy_control_pinned_progress_v1';
const MAX_FEED_ITEMS = 30;

export const DEFAULT_NOTIFICATION_PREFS: AppNotificationPrefs = {
  enabled: true,
  backgroundServiceEnabled: false,
  inAppBanners: true,
  taskCompleted: true,
  queueUpdates: true,
  accountAlerts: true,
  systemAlerts: true,
  onlyWhenInactive: true,
  sound: true,
  vibrate: true,
};

function getAndroidBridge(): AgyAndroidNotifBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { AgyAndroid?: AgyAndroidNotifBridge })
    .AgyAndroid;
}

export function isNativeAndroidNotifications(): boolean {
  return Boolean(getAndroidBridge()?.getNotificationStatus);
}

export function loadNotificationPrefs(): AppNotificationPrefs {
  if (typeof window === 'undefined') return { ...DEFAULT_NOTIFICATION_PREFS };
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_NOTIFICATION_PREFS };
    const parsed = JSON.parse(raw) as Partial<AppNotificationPrefs>;
    return {
      enabled: parsed.enabled ?? DEFAULT_NOTIFICATION_PREFS.enabled,
      backgroundServiceEnabled:
        parsed.backgroundServiceEnabled ??
        DEFAULT_NOTIFICATION_PREFS.backgroundServiceEnabled,
      inAppBanners:
        parsed.inAppBanners ?? DEFAULT_NOTIFICATION_PREFS.inAppBanners,
      taskCompleted:
        parsed.taskCompleted ?? DEFAULT_NOTIFICATION_PREFS.taskCompleted,
      queueUpdates:
        parsed.queueUpdates ?? DEFAULT_NOTIFICATION_PREFS.queueUpdates,
      accountAlerts:
        parsed.accountAlerts ?? DEFAULT_NOTIFICATION_PREFS.accountAlerts,
      systemAlerts:
        parsed.systemAlerts ?? DEFAULT_NOTIFICATION_PREFS.systemAlerts,
      onlyWhenInactive:
        parsed.onlyWhenInactive ?? DEFAULT_NOTIFICATION_PREFS.onlyWhenInactive,
      sound: parsed.sound ?? DEFAULT_NOTIFICATION_PREFS.sound,
      vibrate: parsed.vibrate ?? DEFAULT_NOTIFICATION_PREFS.vibrate,
    };
  } catch {
    return { ...DEFAULT_NOTIFICATION_PREFS };
  }
}

export function syncAndroidNotificationConfig(
  prefs: AppNotificationPrefs,
  gateway?: { baseUrl: string; token: string },
): void {
  const bridge = getAndroidBridge();
  if (!bridge?.configureNotifications) return;
  try {
    const payload: Record<string, unknown> = {
      enabled: prefs.enabled,
      backgroundServiceEnabled: prefs.backgroundServiceEnabled,
      taskCompleted: prefs.taskCompleted,
      queueUpdates: prefs.queueUpdates,
      accountAlerts: prefs.accountAlerts,
      systemAlerts: prefs.systemAlerts,
      sound: prefs.sound,
      vibrate: prefs.vibrate,
    };
    if (gateway) {
      payload.baseUrl = gateway.baseUrl;
      payload.token = gateway.token;
    }
    bridge.configureNotifications(JSON.stringify(payload));
  } catch {
    // Ignore transient bridge errors
  }
}

export function saveNotificationPrefs(
  prefs: AppNotificationPrefs,
  gateway?: { baseUrl: string; token: string },
): AppNotificationPrefs {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {
      // ignore quota limits
    }
  }
  syncAndroidNotificationConfig(prefs, gateway);
  return prefs;
}

export function loadNotificationFeed(): AppNotificationEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(FEED_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? (parsed.slice(0, MAX_FEED_ITEMS) as AppNotificationEntry[])
      : [];
  } catch {
    return [];
  }
}

export function saveNotificationFeed(entries: AppNotificationEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      FEED_KEY,
      JSON.stringify(entries.slice(0, MAX_FEED_ITEMS)),
    );
  } catch {
    // ignore storage limits
  }
}

export function getNotifPromptDismissed(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(DISMISS_BANNER_KEY) === '1';
  } catch {
    return false;
  }
}

export function setNotifPromptDismissed(val: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (val) window.localStorage.setItem(DISMISS_BANNER_KEY, '1');
    else window.localStorage.removeItem(DISMISS_BANNER_KEY);
  } catch {
    // ignore
  }
}

export function getNotificationPermissionState(): AppNotificationPermission {
  if (typeof window === 'undefined') return 'unsupported';
  const android = getAndroidBridge();
  if (android?.getNotificationStatus) {
    try {
      const parsed = JSON.parse(
        android.getNotificationStatus(),
      ) as AndroidNotificationStatusJson;
      if (parsed.granted) return 'granted';
      return 'default';
    } catch {
      return 'default';
    }
  }
  if ('Notification' in window && typeof window.Notification === 'function') {
    const p = window.Notification.permission;
    if (p === 'granted' || p === 'denied' || p === 'default') return p;
  }
  return 'unsupported';
}

export async function requestAppNotificationPermission(): Promise<AppNotificationPermission> {
  if (typeof window === 'undefined') return 'unsupported';
  const android = getAndroidBridge();
  if (android?.requestNotificationPermission) {
    return await new Promise<AppNotificationPermission>((resolve) => {
      let done = false;
      const finish = (granted: boolean) => {
        if (done) return;
        done = true;
        window.removeEventListener('agy:android-notif-permission', onPerm);
        window.clearTimeout(timer);
        resolve(granted ? 'granted' : 'denied');
      };
      const onPerm = (ev: Event) => {
        const d = (ev as CustomEvent<{ granted?: boolean }>).detail;
        finish(Boolean(d?.granted));
      };
      const timer = window.setTimeout(() => {
        finish(getNotificationPermissionState() === 'granted');
      }, 6000);
      window.addEventListener('agy:android-notif-permission', onPerm);
      try {
        android.requestNotificationPermission?.();
      } catch {
        finish(false);
      }
    });
  }
  if ('Notification' in window && typeof window.Notification?.requestPermission === 'function') {
    try {
      const res = await window.Notification.requestPermission();
      if (res === 'granted' || res === 'denied' || res === 'default') {
        return res;
      }
    } catch {
      return 'denied';
    }
  }
  return 'unsupported';
}

export function openOsNotificationSettings(): boolean {
  const android = getAndroidBridge();
  if (android?.openNotificationSettings) {
    android.openNotificationSettings();
    return true;
  }
  return false;
}

export function consumePendingAndroidNavTarget(): {
  conversationId?: string;
  tab?: TabId;
} | null {
  const android = getAndroidBridge();
  if (!android?.consumePendingNavTarget) return null;
  try {
    const raw = android.consumePendingNavTarget();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { conversationId?: string; tab?: TabId };
    if (!parsed.conversationId && !parsed.tab) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function fireOsNotification(opts: {
  kind: 'task' | 'alert' | 'system';
  title: string;
  body: string;
  conversationId?: string;
  tab?: TabId;
  dedupeKey?: string;
  prefs: AppNotificationPrefs;
}): boolean {
  if (!opts.prefs.enabled) return false;
  const android = getAndroidBridge();
  if (android?.notify) {
    try {
      android.notify(
        opts.title,
        opts.body,
        opts.kind === 'alert' ? 'alert' : 'task',
        opts.conversationId || '',
        opts.tab || '',
        opts.dedupeKey || `${opts.kind}:${Date.now()}`,
      );
      return true;
    } catch {
      return false;
    }
  }

  if (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    window.Notification.permission === 'granted'
  ) {
    try {
      const n = new window.Notification(opts.title, {
        body: opts.body,
        icon: '/icon.svg',
        tag: opts.dedupeKey,
        silent: !opts.prefs.sound,
      });
      n.onclick = () => {
        try {
          window.focus();
        } catch {
          // ignore
        }
        window.dispatchEvent(
          new CustomEvent('agy:navigate', {
            detail: {
              conversationId: opts.conversationId,
              tab: opts.tab,
            },
          }),
        );
        n.close();
      };
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function mapSseEventToNotification(
  ev: AgyEvent,
  prefs: AppNotificationPrefs,
): Omit<AppNotificationEntry, 'read'> | null {
  if (!prefs.enabled) return null;
  const payload = (ev.payload ?? {}) as Record<string, unknown>;
  const cid =
    typeof payload.conversationId === 'string'
      ? payload.conversationId
      : undefined;

  if (ev.type === 'conversation.completed') {
    if (!prefs.taskCompleted) return null;
    const titleStr =
      typeof payload.title === 'string' && payload.title
        ? payload.title
        : undefined;
    const preview =
      typeof payload.preview === 'string' && payload.preview
        ? payload.preview
        : undefined;
    return {
      id: ev.id || `done-${Date.now()}`,
      kind: 'task',
      title: '작업 완료',
      body: preview || ev.summary || titleStr || '에이전트가 응답을 완료했습니다.',
      timestamp: ev.timestamp || new Date().toISOString(),
      conversationId: cid,
      tab: 'conversations',
    };
  }

  if (
    ev.type === 'conversation.queue_updated' &&
    typeof payload.dispatchedOk === 'boolean'
  ) {
    if (!prefs.queueUpdates) return null;
    const ok = payload.dispatchedOk;
    const preview =
      typeof payload.dispatchedPreview === 'string'
        ? payload.dispatchedPreview
        : '';
    const remaining =
      typeof payload.remainingCount === 'number' ? payload.remainingCount : 0;
    if (!ok) {
      const errMsg =
        typeof payload.dispatchedError === 'string'
          ? payload.dispatchedError
          : ev.summary;
      return {
        id: ev.id || `qerr-${Date.now()}`,
        kind: 'alert',
        title: '대기열 메시지 전송 실패',
        body: errMsg || '대기열 전송 중 오류가 발생했습니다.',
        timestamp: ev.timestamp || new Date().toISOString(),
        conversationId: cid,
        tab: 'conversations',
      };
    }
    return {
      id: ev.id || `qok-${Date.now()}`,
      kind: 'task',
      title: '대기열 메시지 자동 전송',
      body: preview
        ? `${preview}${remaining > 0 ? ` (남은 대기 ${remaining}건)` : ''}`
        : ev.summary,
      timestamp: ev.timestamp || new Date().toISOString(),
      conversationId: cid,
      tab: 'conversations',
    };
  }

  if (ev.type === 'batch.dispatched') {
    if (!prefs.queueUpdates) return null;
    return {
      id: ev.id || `batch-${Date.now()}`,
      kind: 'task',
      title: '일괄 프롬프트 전송 완료',
      body: ev.summary || '일괄 작업 전달이 완료되었습니다.',
      timestamp: ev.timestamp || new Date().toISOString(),
      tab: 'conversations',
    };
  }

  if (
    ev.type === 'account.user_action_required' ||
    (ev.type === 'account.auth_state' && Boolean(payload.expiredDetected))
  ) {
    if (!prefs.accountAlerts) return null;
    return {
      id: ev.id || `auth-${Date.now()}`,
      kind: 'alert',
      title: '계정 인증 확인 필요',
      body: ev.summary || '활성 계정의 세션 인증이 만료되었거나 확인이 필요합니다.',
      timestamp: ev.timestamp || new Date().toISOString(),
      tab: 'accounts',
    };
  }

  if (ev.type === 'worker.reauth_required') {
    if (!prefs.systemAlerts) return null;
    return {
      id: ev.id || `worker-${Date.now()}`,
      kind: 'alert',
      title: '워커 재인증 필요',
      body: ev.summary || '독립 워커 런타임의 로그인이 필요합니다.',
      timestamp: ev.timestamp || new Date().toISOString(),
      tab: 'accounts',
    };
  }

  if (ev.type === 'automation.saved' || ev.type === 'automation.deleted') {
    return null;
  }

  if (ev.type === 'account.quota_updated' && Boolean(payload.lowQuotaWarning)) {
    if (!prefs.accountAlerts) return null;
    return {
      id: ev.id || `quota-${Date.now()}`,
      kind: 'alert',
      title: '잔여 할당량 부족 경고',
      body: ev.summary || '활성 계정의 할당량이 부족합니다. 다른 계정으로 전환하세요.',
      timestamp: ev.timestamp || new Date().toISOString(),
      tab: 'usage',
    };
  }

  if (ev.type === 'account.quota_failover') {
    if (!prefs.accountAlerts) return null;
    const outcome = typeof payload.outcome === 'string' ? payload.outcome : '';
    const title =
      outcome === 'switched'
        ? '토큰 부족 · 계정 자동 전환 완료'
        : outcome === 'pending_user_action'
          ? '토큰 부족 · Chrome 확인 필요'
          : outcome === 'failed'
            ? '자동 계정 전환 실패'
            : '할당량 부족 · 여유 계정 전환 가능';
    return {
      id: ev.id || `qfo-${Date.now()}`,
      kind: 'alert',
      title,
      body: ev.summary || '계정 할당량 부족으로 다른 계정 전환 이벤트가 발생했습니다.',
      timestamp: ev.timestamp || new Date().toISOString(),
      tab: outcome === 'switched' ? 'usage' : 'accounts',
    };
  }

  return null;
}

export function shouldSendOsPopupForEntry(
  entry: Omit<AppNotificationEntry, 'read'>,
  ctx: {
    activeTab: TabId;
    selectedChatId?: string | null;
    isVisible: boolean;
  },
  prefs: AppNotificationPrefs,
): boolean {
  if (!prefs.enabled) return false;
  if (!prefs.onlyWhenInactive || !ctx.isVisible) return true;
  if (entry.kind === 'alert') return true;
  if (
    entry.conversationId &&
    ctx.activeTab === 'conversations' &&
    ctx.selectedChatId === entry.conversationId
  ) {
    return false;
  }
  return true;
}

export function checkLowQuotaNotification(
  quota: AccountQuotaData | null | undefined,
  lastWarnKey: string | null,
  accountEmail?: string | null,
): { key: string; title: string; body: string } | null {
  if (!quota?.available || !quota.groups?.length) return null;
  const buckets = quota.groups.flatMap((g) => g.buckets);
  const low = buckets.find((b) => b.remainingPercent <= 20);
  if (!low) return null;
  const bucketKey = `${accountEmail ?? 'active'}::${low.id}::${low.remainingPercent <= 5 ? 'crit' : 'low'}`;
  if (bucketKey === lastWarnKey) return null;
  return {
    key: bucketKey,
    title:
      low.remainingPercent <= 5
        ? '할당량 소진 임박'
        : '할당량 20% 이하 경고',
    body: `${low.name || low.id} 잔여량이 ${low.remainingPercent}%입니다. 사용량 탭에서 다른 계정을 확인하세요.`,
  };
}

export function shouldShowInAppBannerForEntry(
  entry: Omit<AppNotificationEntry, 'read'>,
  ctx: {
    activeTab: TabId;
    selectedChatId?: string | null;
    isVisible: boolean;
  },
  prefs: AppNotificationPrefs,
): boolean {
  if (!prefs.enabled || !prefs.inAppBanners || !ctx.isVisible) return false;
  if (entry.kind === 'alert') return true;
  if (
    prefs.onlyWhenInactive &&
    entry.conversationId &&
    ctx.activeTab === 'conversations' &&
    ctx.selectedChatId === entry.conversationId
  ) {
    return false;
  }
  return true;
}

let sharedAudioCtx: AudioContext | null = null;

export function playInAppNotificationSound(kind: 'task' | 'alert' | 'system'): void {
  if (typeof window === 'undefined') return;
  try {
    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtor) return;
    const ctx = sharedAudioCtx ?? new AudioCtor();
    sharedAudioCtx = ctx;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    const tones =
      kind === 'alert'
        ? [523.25, 392.0]
        : kind === 'task'
          ? [523.25, 659.25]
          : [440.0, 554.37];
    tones.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.085);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.085);
      gain.gain.exponentialRampToValueAtTime(0.032, now + idx * 0.085 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.085 + 0.14);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.085);
      osc.stop(now + idx * 0.085 + 0.15);
    });
  } catch {
    // Web Audio may be blocked before user interaction; fail silently
  }
}

export function triggerNotificationFeedback(
  kind: 'task' | 'alert' | 'system',
  opts?: { vibrate?: boolean; sound?: boolean },
): void {
  if (opts?.vibrate !== false) {
    triggerHaptic(kind === 'alert' ? 'error' : 'success');
  }
  if (opts?.sound) {
    playInAppNotificationSound(kind);
  }
}

export interface LiveProgressNotificationPayload {
  conversationId: string;
  title: string;
  focus: string;
  activeStepTitle: string;
  doneCount: number;
  totalCount: number;
  percent: number;
  isRunning: boolean;
  hasError: boolean;
  stepsSummary: string;
  signature: string;
}

const webLiveProgressNotifs = new Map<string, Notification>();

export function loadPinnedProgressIds(): string[] {
  const android = getAndroidBridge();
  if (android?.getPinnedProgressIds) {
    try {
      const parsed = JSON.parse(android.getPinnedProgressIds());
      if (Array.isArray(parsed)) {
        const clean = parsed
          .map((x) => String(x || '').trim())
          .filter(Boolean);
        savePinnedProgressIds(clean);
        return clean;
      }
    } catch {
      // fall through to localStorage
    }
  }
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(PINNED_PROGRESS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

export function savePinnedProgressIds(ids: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(PINNED_PROGRESS_KEY, JSON.stringify(ids));
  } catch {
    // ignore storage errors
  }
}

export function buildLiveProgressPayload(opts: {
  conversationId: string;
  title?: string;
  liveTask: ConversationLiveTask;
  isRunning?: boolean;
}): LiveProgressNotificationPayload {
  const steps = opts.liveTask.steps ?? [];
  const totalCount = steps.length;
  const doneCount = steps.filter(
    (s) => s.status === 'done' || s.status === 'skipped',
  ).length;
  const hasError = steps.some((s) => s.status === 'failed');
  const isRunning = Boolean(opts.isRunning);
  const percent =
    totalCount > 0
      ? Math.round((doneCount / totalCount) * 100)
      : isRunning
        ? 36
        : 100;
  const activeStep =
    steps.find((s) => s.status === 'in_progress') ??
    steps.find((s) => s.status === 'pending') ??
    null;
  const focus = (opts.liveTask.focus ?? '').trim();
  const activeStepTitle =
    activeStep?.title?.trim() ||
    focus ||
    (totalCount > 0 && doneCount >= totalCount
      ? '모든 단계 완료'
      : isRunning
        ? '작업을 진행하고 있습니다…'
        : '작업 진행단계');
  const stepsSummary = steps
    .map((s) => {
      const mark =
        s.status === 'done'
          ? '✓'
          : s.status === 'skipped'
            ? '–'
            : s.status === 'failed'
              ? '✕'
              : s.status === 'in_progress'
                ? '▶'
                : '○';
      return `${mark} ${s.title}`;
    })
    .join('\n');
  const title = (opts.title ?? '').trim() || focus || '작업 진행상황';
  const signature = `${opts.conversationId}:${isRunning ? 1 : 0}:${title}:${focus}:${doneCount}/${totalCount}:${hasError ? 1 : 0}:${steps.map((s) => `${s.status}:${s.title}`).join('|')}`;
  return {
    conversationId: opts.conversationId,
    title,
    focus,
    activeStepTitle,
    doneCount,
    totalCount,
    percent,
    isRunning,
    hasError,
    stepsSummary,
    signature,
  };
}

function showWebLiveProgressNotification(
  payload: LiveProgressNotificationPayload,
): boolean {
  if (
    typeof window === 'undefined' ||
    !('Notification' in window) ||
    window.Notification.permission !== 'granted'
  ) {
    return false;
  }
  const statusTag = payload.hasError
    ? '오류'
    : payload.isRunning
      ? '진행 중'
      : payload.totalCount > 0 && payload.doneCount >= payload.totalCount
        ? '완료'
        : '대기';
  const title =
    payload.totalCount > 0
      ? `${statusTag} · ${payload.title} (${payload.doneCount}/${payload.totalCount} · ${payload.percent}%)`
      : `${statusTag} · ${payload.title}`;
  const body = payload.stepsSummary
    ? `${payload.activeStepTitle}\n${payload.stepsSummary}`
    : payload.activeStepTitle;
  try {
    const n = new window.Notification(title, {
      body,
      icon: '/icon.svg',
      tag: `live-progress:${payload.conversationId}`,
      silent: true,
    });
    n.onclick = () => {
      try {
        window.focus();
      } catch {
        // ignore
      }
      window.dispatchEvent(
        new CustomEvent('agy:navigate', {
          detail: { conversationId: payload.conversationId, tab: 'conversations' },
        }),
      );
    };
    webLiveProgressNotifs.set(payload.conversationId, n);
    return true;
  } catch {
    return false;
  }
}

export function pinOsLiveProgress(
  payload: LiveProgressNotificationPayload,
): boolean {
  const android = getAndroidBridge();
  if (android?.pinProgressNotification) {
    try {
      android.pinProgressNotification(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }
  return showWebLiveProgressNotification(payload);
}

export function updateOsLiveProgress(
  payload: LiveProgressNotificationPayload,
): boolean {
  const android = getAndroidBridge();
  if (android?.updateProgressNotification) {
    try {
      android.updateProgressNotification(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }
  return showWebLiveProgressNotification(payload);
}

export function unpinOsLiveProgress(conversationId: string): void {
  const android = getAndroidBridge();
  if (android?.unpinProgressNotification) {
    try {
      android.unpinProgressNotification(conversationId);
    } catch {
      // ignore
    }
  }
  const existing = webLiveProgressNotifs.get(conversationId);
  if (existing) {
    try {
      existing.close();
    } catch {
      // ignore
    }
    webLiveProgressNotifs.delete(conversationId);
  }
}
