import React, { useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowRightLeft,
  ArrowUp,
  Bell,
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderGit2,
  Gauge,
  HardDrive,
  Loader2,
  MessageSquare,
  RefreshCw,
  Server,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AccountQuotaData,
  AccountsSystemSnapshot,
  ConversationItem,
  ConversationLiveTask,
  LocalSessionSummary,
  QuotaFailoverSnapshot,
  SystemOverview,
  TabId,
} from '../../shared/types.js';
import {
  formatQuotaCountdown,
  formatQuotaWindowLabel,
} from '../../shared/quota-utils.js';
import type { AppNotificationPermission } from '../notifications.js';
import { formatBytes } from '../api.js';
import { triggerHaptic } from '../feedback.js';
import { LiveTaskCard } from './LiveTaskCard.js';
import {
  AccountAvatar,
  BrandGlyph,
  CopyField,
  IndexBadge,
} from './UiPrimitives.js';

export function OverviewTab({
  overview,
  quota,
  accounts,
  quotaFailover,
  failoverBusy,
  onExecuteFailover,
  conversations,
  localSessions,
  loading,
  canMessage,
  standalone,
  onRefresh,
  onNavigate,
  onOpenConversation,
  onQuickPrompt,
  notifPermission,
  notifPromptDismissed,
  onEnableNotifications,
  onDismissNotifPrompt,
  pinnedProgressIds,
  onTogglePinProgress,
}: {
  overview: SystemOverview | null;
  quota?: AccountQuotaData | null;
  accounts?: AccountsSystemSnapshot | null;
  quotaFailover?: QuotaFailoverSnapshot | null;
  failoverBusy?: boolean;
  onExecuteFailover?: (targetKey?: string) => void;
  conversations?: ConversationItem[];
  localSessions?: LocalSessionSummary[];
  loading: boolean;
  canMessage: boolean;
  standalone?: boolean;
  onRefresh: () => void;
  onNavigate: (tab: TabId) => void;
  onOpenConversation?: (conv: ConversationItem) => void;
  onQuickPrompt: (prompt: string, model: string) => Promise<void> | void;
  notifPermission?: AppNotificationPermission;
  notifPromptDismissed?: boolean;
  onEnableNotifications?: () => void;
  onDismissNotifPrompt?: () => void;
  pinnedProgressIds?: string[];
  onTogglePinProgress?: (opts: {
    conversationId: string;
    title?: string;
    liveTask: ConversationLiveTask;
    isRunning?: boolean;
  }) => void;
}) {
  const [prompt, setPrompt] = useState('');
  const [modelTier, setModelTier] = useState('flash');
  const [submitting, setSubmitting] = useState(false);
  const [showSystemDetails, setShowSystemDetails] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const env = overview?.environment;
  const counts = overview?.counts;
  const storage = overview?.storage;
  const totalStorage = storage
    ? storage.brainSizeBytes +
      storage.sidecarDataSizeBytes +
      storage.scratchSizeBytes
    : 0;
  const mergedConversations = useMemo<ConversationItem[]>(() => {
    const out: ConversationItem[] = [...(conversations ?? [])];
    const seen = new Set(out.map((c) => c.id));
    for (const s of localSessions ?? []) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      out.push({
        id: s.id,
        title: s.liveTask?.focus || `로컬 세션 ${s.id.slice(0, 8)}`,
        summary:
          s.artifactFiles.length > 0
            ? `아티팩트 ${s.artifactFiles.length}개`
            : '로컬 대화 기록',
        runState: s.liveTask?.steps.some((st) => st.status === 'in_progress')
          ? 'RUN_STATE_RUNNING'
          : 'RUN_STATE_IDLE',
        createTime: s.updatedAt,
        updateTime: s.updatedAt,
        projectId: '',
        projectName: null,
        environmentId: '',
        parentConversationId: '',
        rootConversationId: '',
        tags: [],
        archived: false,
        pinned: false,
        starred: false,
        conversationGroupId: '',
        artifactFiles: s.artifactFiles,
        queuedCount: s.queuedCount,
        liveTask: s.liveTask ?? undefined,
        runtimeId: s.runtimeId,
        accountId: s.accountId,
      });
    }
    return out;
  }, [conversations, localSessions]);

  const activeTaskConv =
    mergedConversations.find(
      (c) =>
        c.runState === 'RUN_STATE_RUNNING' &&
        c.liveTask &&
        (c.liveTask.steps.length > 0 || Boolean(c.liveTask.focus)),
    ) ??
    mergedConversations.find(
      (c) =>
        c.liveTask &&
        c.liveTask.steps.some(
          (st) => st.status === 'in_progress' || st.status === 'pending',
        ),
    ) ??
    null;

  const activeEmail = accounts?.activeSession?.email ?? null;
  const hasAuth = Boolean(accounts?.activeSession?.hasValidAuth);
  const authExpired = Boolean(accounts?.activeSession?.expiredDetected);
  const primaryBuckets = quota?.available
    ? quota.groups.flatMap((g) => g.buckets).slice(0, 2)
    : [];

  const runningCount =
    counts?.conversationsRunning ??
    mergedConversations.filter((c) => c.runState === 'RUN_STATE_RUNNING')
      .length;
  const activeConvsCount =
    counts?.conversationsActive ?? mergedConversations.length;
  const queuedTotal = mergedConversations.reduce(
    (sum, c) => sum + (c.queuedCount ?? 0),
    0,
  );
  const skillsRulesTotal = (counts?.skills ?? 0) + (counts?.rules ?? 0);
  const automationsTotal = counts?.automations ?? 0;

  const activeLiveSteps = activeTaskConv?.liveTask?.steps ?? [];
  const activeLiveDone = activeLiveSteps.filter(
    (s) => s.status === 'done',
  ).length;
  const activeLivePct =
    activeLiveSteps.length > 0
      ? Math.round((activeLiveDone / activeLiveSteps.length) * 100)
      : null;

  const heroPrimaryBucket = primaryBuckets[0];
  const heroHeadline = activeTaskConv
    ? '에이전트 실행 중'
    : '제어 · 대기 중';
  const heroDesc = activeTaskConv
    ? activeTaskConv.liveTask?.focus ||
      activeTaskConv.title ||
      activeTaskConv.summary ||
      '실시간 작업을 수행하고 있습니다.'
    : 'Antigravity 게이트웨이 동기화 및 병렬 에이전트 대기 중입니다.';
  const heroMetricLabel = activeTaskConv
    ? activeLiveSteps.length > 0
      ? `실시간 진행률 · ${activeLiveDone}/${activeLiveSteps.length} 단계`
      : '실행 상태 · LIVE'
    : heroPrimaryBucket
      ? `${formatQuotaWindowLabel(heroPrimaryBucket)} · ${formatQuotaCountdown(heroPrimaryBucket.resetTime)}`
      : '활성 대화 · 워크스페이스';
  const heroMetricValue = activeTaskConv
    ? activeLivePct !== null
      ? `${activeLivePct}%`
      : 'RUN'
    : heroPrimaryBucket
      ? `${Math.round(heroPrimaryBucket.remainingPercent)}%`
      : `${activeConvsCount}건`;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const text = prompt.trim();
    if (!text || submitting) return;
    triggerHaptic('medium');
    try {
      setSubmitting(true);
      await onQuickPrompt(text, modelTier);
      setPrompt('');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="chatgpt-home-shell">
      <div className="chatgpt-home-center">
        {/* Compact TECO Brand Strip */}
        <div className="teco-home-top">
          <div className="row" style={{ gap: 10, flexWrap: 'nowrap', minWidth: 0 }}>
            <div className="chatgpt-emblem" aria-hidden="true">
              <BrandGlyph size={18} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div className="teco-kicker">
                ANTIGRAVITY ENGINE · {env?.lsConnected ? 'LIVE' : 'STANDBY'}
              </div>
              <h1 className="chatgpt-greeting-title">무엇을 도와드릴까요?</h1>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm teco-home-refresh-btn"
            onClick={onRefresh}
            disabled={loading}
            aria-label="상태 새로고침"
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            <span>새로고침</span>
          </button>
        </div>

        {/* TECO Signature High-Contrast Inverted Focal Execution Card */}
        <section className="teco-hero-card" aria-label="핵심 제어 상태">
          <div className="teco-hero-head">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="teco-hero-title">{heroHeadline}</div>
              <div className="teco-hero-desc line-clamp-1">{heroDesc}</div>
            </div>
            <div className="teco-hero-tag-col">
              <span className="teco-hero-code mono">
                {activeTaskConv ? '01 / ACTIVE' : '02 / READY'}
              </span>
            </div>
          </div>

          <div className="teco-hero-metric-row">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="teco-hero-metric-lbl line-clamp-1">
                {heroMetricLabel}
              </div>
              <div className="teco-hero-metric-val mono">{heroMetricValue}</div>
            </div>
            <button
              type="button"
              className="teco-hero-util-btn"
              onClick={() => onNavigate('accounts')}
              title="Chrome 계정 전환"
            >
              <ArrowRightLeft size={14} />
              <span>계정 전환</span>
            </button>
          </div>

          <div className="teco-hero-bar" aria-hidden="true">
            <div
              className="teco-hero-bar-fill"
              style={{
                width: `${Math.max(
                  6,
                  Math.min(
                    100,
                    activeTaskConv
                      ? (activeLivePct ?? 36)
                      : heroPrimaryBucket
                        ? Math.round(heroPrimaryBucket.remainingPercent)
                        : 100,
                  ),
                )}%`,
              }}
            />
          </div>

          <button
            type="button"
            className="teco-hero-cta"
            onClick={() => {
              if (activeTaskConv) {
                onOpenConversation?.(activeTaskConv);
              } else {
                textareaRef.current?.focus();
              }
            }}
          >
            <span>
              {activeTaskConv
                ? '진행 중인 대화 열기'
                : '새 에이전트 작업 입력 · 시작'}
            </span>
            <ChevronRight size={14} />
          </button>
        </section>

        {/* Opt-in App Notifications Banner when OS permission hasn't been granted yet */}
        {notifPermission === 'default' &&
          !notifPromptDismissed &&
          onEnableNotifications && (
            <div className="v6-notif-banner">
              <div className="v6-notif-banner-lead">
                <Bell size={14} style={{ flexShrink: 0 }} />
                <span className="nav-title-ellipsis" style={{ fontSize: 12.5 }}>
                  작업 완료 푸시 알림 받기
                </span>
              </div>
              <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onEnableNotifications}
                >
                  알림 켜기
                </button>
                {onDismissNotifPrompt && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={onDismissNotifPrompt}
                    aria-label="나중에"
                    title="나중에"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>
          )}

        {/* Quota Failover Action Alert Strip (when active quota is below threshold and spare target exists) */}
        {quotaFailover?.policy.enabled &&
          quotaFailover.isBelowThreshold &&
          quotaFailover.recommendedTarget && (
            <div className="teco-failover-banner" role="status">
              <div className="teco-failover-banner-lead">
                <ArrowRightLeft size={14} style={{ flexShrink: 0 }} />
                <span className="nav-title-ellipsis" style={{ fontSize: 12.5 }}>
                  잔여 토큰 {quotaFailover.activeRemainingPercent ?? '--'}% ·{' '}
                  <strong>{quotaFailover.recommendedTarget.alias}</strong>
                  {quotaFailover.recommendedTarget.effectiveRemainingPercent !== null
                    ? ` (${quotaFailover.recommendedTarget.effectiveRemainingPercent}%)`
                    : ''}
                  로 전환 가능
                </span>
              </div>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={Boolean(failoverBusy)}
                onClick={() =>
                  onExecuteFailover
                    ? onExecuteFailover(quotaFailover.recommendedTarget?.key)
                    : onNavigate('accounts')
                }
              >
                {failoverBusy ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <ArrowRightLeft size={12} />
                )}
                {quotaFailover.recommendedTarget.supportsAutoSwitch
                  ? '자동 전환'
                  : '계정 전환'}
              </button>
            </div>
          )}

        {/* Active Live Task Progress Card on Home (long-press pins to Android status bar) */}
        {activeTaskConv?.liveTask && (
          <div
            className="home-live-task-wrap clickable"
            onClick={() => onOpenConversation?.(activeTaskConv)}
            title="클릭하여 진행 중인 대화로 이동"
          >
            <div className="teco-sub-caption">
              진행 중 ·{' '}
              {activeTaskConv.title ||
                activeTaskConv.summary ||
                activeTaskConv.id.slice(0, 8)}
            </div>
            <LiveTaskCard
              liveTask={activeTaskConv.liveTask}
              isRunning={activeTaskConv.runState === 'RUN_STATE_RUNNING'}
              isPinnedToNotif={pinnedProgressIds?.includes(activeTaskConv.id)}
              onTogglePinToNotif={
                onTogglePinProgress
                  ? () =>
                      onTogglePinProgress({
                        conversationId: activeTaskConv.id,
                        title: activeTaskConv.title || activeTaskConv.summary,
                        liveTask: activeTaskConv.liveTask!,
                        isRunning:
                          activeTaskConv.runState === 'RUN_STATE_RUNNING',
                      })
                  : undefined
              }
            />
          </div>
        )}

        {/* Editorial 2x2 Quick Command Bento Matrix */}
        <section className="teco-bento-grid" aria-label="핵심 워크스페이스 지표">
          <button
            type="button"
            className="teco-bento-cell"
            onClick={() => onNavigate('conversations')}
          >
            <div className="teco-bento-top">
              <span className="teco-bento-lbl">대화 · 큐</span>
              <MessageSquare size={13} className="teco-bento-ico" />
            </div>
            <div className="teco-bento-val tabular">{activeConvsCount}건</div>
            <div className="teco-bento-sub tabular">
              실행 {runningCount} · 대기 {queuedTotal}
            </div>
          </button>

          <button
            type="button"
            className="teco-bento-cell"
            onClick={() => onNavigate('usage')}
          >
            <div className="teco-bento-top">
              <span className="teco-bento-lbl">남은 할당량</span>
              <Gauge size={13} className="teco-bento-ico" />
            </div>
            <div className="teco-bento-val tabular">
              {heroPrimaryBucket
                ? `${Math.round(heroPrimaryBucket.remainingPercent)}%`
                : '--'}
            </div>
            <div className="teco-bento-sub tabular">
              {heroPrimaryBucket
                ? formatQuotaCountdown(heroPrimaryBucket.resetTime)
                : '계정 전환 · 조회'}
            </div>
          </button>

          <button
            type="button"
            className="teco-bento-cell"
            onClick={() => onNavigate('orchestration')}
          >
            <div className="teco-bento-top">
              <span className="teco-bento-lbl">스킬 · 자동화</span>
              <Bot size={13} className="teco-bento-ico" />
            </div>
            <div className="teco-bento-val tabular">
              {skillsRulesTotal + automationsTotal}
            </div>
            <div className="teco-bento-sub tabular">
              스킬 {skillsRulesTotal} · 자동화 {automationsTotal}
            </div>
          </button>

          <button
            type="button"
            className="teco-bento-cell"
            onClick={() => setShowSystemDetails((s) => !s)}
          >
            <div className="teco-bento-top">
              <span className="teco-bento-lbl">프로젝트 · 상태</span>
              <FolderGit2 size={13} className="teco-bento-ico" />
            </div>
            <div className="teco-bento-val tabular">
              {counts?.projects ?? 0}개
            </div>
            <div className="teco-bento-sub tabular">
              {env?.lsConnected ? 'LS 연결됨' : '로컬 관리 모드'}
            </div>
          </button>
        </section>

        {/* TECO Unified Hairline Operational Matrix Card */}
        <section className="teco-spec-card" aria-label="운영 구성 요약">
          <div className="teco-spec-head">
            <strong>운영 구성</strong>
            <span className="muted">현재 게이트웨이 기준</span>
          </div>

          <div className="teco-spec-row">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="teco-spec-title">실행 대상</div>
              <div className="teco-spec-sub">
                전체 대화 {activeConvsCount}건 · 대기열 {queuedTotal}건
              </div>
            </div>
            <div className="teco-spec-right">
              <button
                type="button"
                className="teco-spec-link tabular"
                onClick={() => onNavigate('conversations')}
              >
                {activeConvsCount}건 <ChevronRight size={13} />
              </button>
              <div className="seg-control seg-sm">
                <button
                  type="button"
                  className="seg-btn active"
                  onClick={() => onNavigate('conversations')}
                >
                  대화
                </button>
                <button
                  type="button"
                  className="seg-btn"
                  onClick={() => onNavigate('orchestration')}
                >
                  자동화
                </button>
              </div>
            </div>
          </div>

          <div className="teco-spec-row is-col">
            <div className="teco-spec-row-top">
              <span className="teco-spec-title">워크스페이스 · 리소스 상태</span>
              <button
                type="button"
                className="teco-spec-link tabular"
                onClick={() => setShowSystemDetails((s) => !s)}
              >
                {counts?.projects ?? 0} 프로젝트 <ChevronRight size={13} />
              </button>
            </div>
            <div className="teco-seg-bar" aria-hidden="true">
              <span
                className="seg-a"
                style={{ flexGrow: Math.max(0.4, runningCount) }}
              />
              <span
                className="seg-b"
                style={{ flexGrow: Math.max(0.4, activeConvsCount) }}
              />
              <span
                className="seg-c"
                style={{ flexGrow: Math.max(0.4, skillsRulesTotal) }}
              />
              <span
                className="seg-d"
                style={{ flexGrow: Math.max(0.4, automationsTotal) }}
              />
            </div>
            <div className="teco-legend-grid">
              <div className="teco-legend-cell">
                <span className="teco-dot is-1" /> 실행 {runningCount}
              </div>
              <div className="teco-legend-cell">
                <span className="teco-dot is-2" /> 대화 {activeConvsCount}
              </div>
              <div className="teco-legend-cell">
                <span className="teco-dot is-3" /> 스킬 {skillsRulesTotal}
              </div>
              <div className="teco-legend-cell">
                <span className="teco-dot is-4" /> 자동화 {automationsTotal}
              </div>
            </div>
          </div>

          <div className="teco-spec-row">
            <div className="chatgpt-status-strip">
              <button
                type="button"
                className={`pill tabular ${
                  authExpired
                    ? 'pill-danger'
                    : hasAuth
                      ? 'pill-success'
                      : 'pill-warning'
                }`}
                style={{
                  cursor: 'pointer',
                  maxWidth: '100%',
                  padding: '2px 8px 2px 4px',
                }}
                onClick={() => onNavigate('accounts')}
                title="Chrome 반자동 계정 전환 열기"
              >
                <AccountAvatar name={activeEmail || 'AG'} size={16} />
                <span className="nav-title-ellipsis">
                  {activeEmail ?? '미연결'}
                </span>
              </button>

              {primaryBuckets.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  className="pill pill-info tabular"
                  style={{ cursor: 'pointer' }}
                  onClick={() => onNavigate('usage')}
                  title={`${formatQuotaWindowLabel(b)} ${b.remainingPercent}% (${formatQuotaCountdown(b.resetTime)})`}
                >
                  {formatQuotaWindowLabel(b).replace('5시간 한도', '5h').replace('주간 한도', '주간')}{' '}
                  {Math.round(b.remainingPercent)}% ·{' '}
                  {formatQuotaCountdown(b.resetTime).replace(/\s*후\s*리셋$/, '')}
                </button>
              ))}

              <button
                type="button"
                className="pill tabular"
                style={{ cursor: 'pointer' }}
                onClick={() => onNavigate('conversations')}
              >
                대화 {activeConvsCount}·실행 {runningCount}
              </button>

              <button
                type="button"
                className="pill"
                style={{ cursor: 'pointer' }}
                onClick={() => setShowSystemDetails((s) => !s)}
              >
                <Activity size={11} />
                시스템 요약
                {showSystemDetails ? (
                  <ChevronUp size={11} />
                ) : (
                  <ChevronDown size={11} />
                )}
              </button>
            </div>
          </div>
        </section>

        {/* Quick-Resume Hairline Table for Active / Recent Conversations */}
        {mergedConversations.length > 0 && (
          <div className="v6-home-recent">
            <div className="v6-home-recent-head">
              <span>최근 · 진행 중 대화</span>
              <button
                type="button"
                className="v6-home-recent-all"
                onClick={() => onNavigate('conversations')}
              >
                전체 보기 <ChevronRight size={12} />
              </button>
            </div>
            <div className="v6-home-recent-list">
              {[...mergedConversations]
                .filter((c) => !c.archived)
                .sort((a, b) => {
                  const aHot =
                    a.runState === 'RUN_STATE_RUNNING' || (a.queuedCount ?? 0) > 0
                      ? 1
                      : 0;
                  const bHot =
                    b.runState === 'RUN_STATE_RUNNING' || (b.queuedCount ?? 0) > 0
                      ? 1
                      : 0;
                  if (aHot !== bHot) return bHot - aHot;
                  return (b.updateTime || '').localeCompare(a.updateTime || '');
                })
                .slice(0, 3)
                .map((conv, idx) => (
                  <button
                    key={conv.id}
                    type="button"
                    className="v6-home-recent-row"
                    onClick={() => onOpenConversation?.(conv)}
                  >
                    <IndexBadge
                      index={idx + 1}
                      active={conv.runState === 'RUN_STATE_RUNNING'}
                    />
                    <span className="v6-home-recent-title">
                      {conv.title || conv.summary || `${conv.id.slice(0, 10)}…`}
                    </span>
                    <span className="v6-home-recent-badges">
                      {conv.runState === 'RUN_STATE_RUNNING' && (
                        <span className="pill pill-success">실행 중</span>
                      )}
                      {conv.queuedCount && conv.queuedCount > 0 ? (
                        <span className="pill pill-info">대기 {conv.queuedCount}</span>
                      ) : null}
                      {conv.projectName && (
                        <span className="muted mono" style={{ fontSize: 10.5 }}>
                          {conv.projectName}
                        </span>
                      )}
                    </span>
                    <ChevronRight size={13} className="muted" style={{ flexShrink: 0 }} />
                  </button>
                ))}
            </div>
          </div>
        )}

        {/* Quick Navigation Chips Strip (TECO Outlined Launch Bar) */}
        <div className="teco-quick-strip">
          <div className="chatgpt-chips">
            <button
              type="button"
              className="chatgpt-chip"
              onClick={() => onNavigate('usage')}
            >
              <Gauge size={13} />
              계정별 잔여량 · 전환
            </button>
            <button
              type="button"
              className="chatgpt-chip"
              onClick={() => onNavigate('conversations')}
            >
              <MessageSquare size={13} />
              최근 대화
            </button>
            <button
              type="button"
              className="chatgpt-chip"
              onClick={() => onNavigate('accounts')}
            >
              <ArrowRightLeft size={13} />
              Chrome 계정 전환
            </button>
            <button
              type="button"
              className="chatgpt-chip"
              onClick={() => onNavigate('orchestration')}
            >
              <Bot size={13} />
              자동화 · 에이전트
            </button>
            <button
              type="button"
              className="chatgpt-chip"
              onClick={() => onNavigate('integrations')}
            >
              <Wrench size={13} />
              연동 · 업데이트
            </button>
          </div>
        </div>

        {/* Collapsible System Telemetry */}
        {showSystemDetails && overview && (
          <div
            className="list-stack"
            style={{ width: '100%', maxWidth: 680, gap: 10 }}
          >
            {!env?.lsConnected && (
              <div className="notice warning">
                <strong>로컬 관리 모드:</strong>{' '}
                {standalone
                  ? 'Antigravity LS 없이 게이트웨이 관리 모드로 실행 중입니다.'
                  : 'MCP 로컬 관리 모드로 동작 중입니다.'}
                {canMessage && ' (채팅으로 대화를 제어할 수 있습니다.)'}
              </div>
            )}

            <div className="grid-cards">
              <div
                className="card clickable"
                onClick={() => onNavigate('conversations')}
              >
                <div className="kpi-label">
                  <span>대화</span>
                  <span className="kpi-icon-box">
                    <MessageSquare size={13} />
                  </span>
                </div>
                <div className="kpi-value">
                  {counts?.conversationsActive ?? mergedConversations.length}
                </div>
                <div className="kpi-meta">
                  실행 중{' '}
                  {counts?.conversationsRunning ??
                    mergedConversations.filter(
                      (c) => c.runState === 'RUN_STATE_RUNNING',
                    ).length}{' '}
                  · 보관 {counts?.conversationsArchived ?? 0}
                </div>
              </div>

              <div
                className="card clickable"
                onClick={() => onNavigate('customizations')}
              >
                <div className="kpi-label">
                  <span>스킬·규칙·MCP</span>
                  <span className="kpi-icon-box">
                    <Wrench size={13} />
                  </span>
                </div>
                <div className="kpi-value">
                  {(counts?.skills ?? 0) + (counts?.rules ?? 0)}
                </div>
                <div className="kpi-meta">
                  플러그인 {counts?.pluginsEnabled ?? 0}/{counts?.plugins ?? 0} · MCP{' '}
                  {counts?.mcpServers ?? 0}
                </div>
              </div>

              <div
                className="card clickable"
                onClick={() => onNavigate('orchestration')}
              >
                <div className="kpi-label">
                  <span>자동화</span>
                  <span className="kpi-icon-box">
                    <Bot size={13} />
                  </span>
                </div>
                <div className="kpi-value">{counts?.automations ?? 0}</div>
                <div className="kpi-meta">
                  활성 {counts?.automationsEnabled ?? 0} · 템플릿{' '}
                  {counts?.templates ?? 0}
                </div>
              </div>

              <div
                className="card clickable"
                onClick={() => onNavigate('projects')}
              >
                <div className="kpi-label">
                  <span>스토리지</span>
                  <span className="kpi-icon-box">
                    <HardDrive size={13} />
                  </span>
                </div>
                <div className="kpi-value">{formatBytes(totalStorage)}</div>
                <div className="kpi-meta">
                  프로젝트 {counts?.projects ?? 0}개 · 세션{' '}
                  {storage?.brainConversationsCount ?? 0}개
                </div>
              </div>
            </div>

            <div className="card">
              <div className="item-title-row" style={{ marginBottom: 8 }}>
                <div className="row" style={{ gap: 6 }}>
                  <Server size={14} />
                  <strong>환경 정보</strong>
                </div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={onRefresh}
                  disabled={loading}
                >
                  <RefreshCw size={12} className={loading ? 'spin' : undefined} />
                  새로고침
                </button>
              </div>
              <div className="endpoint-stack">
                <CopyField
                  label="Platform"
                  value={`${env?.platform ?? '-'} (${env?.nodeVersion ?? '-'})`}
                />
                <CopyField
                  label="LS"
                  value={env?.lsConnected ? env.lsVersion || '연결됨' : '미연결'}
                />
                {env?.configDir && <CopyField label="Config" value={env.configDir} />}
                {env?.appDataDir && <CopyField label="AppData" value={env.appDataDir} />}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Classic ChatGPT Bottom Floating Pill Composer */}
      <div className="chatgpt-composer-dock">
        <form onSubmit={handleSubmit} className="chatgpt-pill-box">
          <textarea
            ref={textareaRef}
            rows={1}
            className="chatgpt-pill-textarea"
            placeholder="새 에이전트 작업이나 질문 입력..."
            disabled={submitting}
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value);
              const el = textareaRef.current;
              if (el) {
                el.style.height = 'auto';
                el.style.height = `${Math.min(el.scrollHeight, 130)}px`;
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit(e);
              }
            }}
          />
          <div className="chatgpt-pill-actions">
            <div className="row" style={{ gap: 6 }}>
              <select
                className="pill mono"
                style={{
                  border: '1px solid var(--border-primary)',
                  background: 'var(--bg-secondary)',
                  cursor: 'pointer',
                  padding: '3px 8px',
                }}
                value={modelTier}
                onChange={(e) => setModelTier(e.target.value)}
                title="새 대화 시작 모델"
              >
                <option value="flash_lite">Flash Lite</option>
                <option value="flash">Flash</option>
                <option value="pro">Pro</option>
              </select>
              <button
                type="button"
                className="pill"
                style={{ cursor: 'pointer' }}
                onClick={() => onNavigate('projects')}
              >
                <FolderGit2 size={11} />
                {counts?.projects ?? 0} 프로젝트
              </button>
            </div>
            <button
              type="submit"
              className="chatgpt-send-circle"
              disabled={submitting || !prompt.trim()}
              aria-label="새 대화 시작"
            >
              {submitting ? (
                <Loader2 size={16} className="spin" />
              ) : (
                <ArrowUp size={18} strokeWidth={2.5} />
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
