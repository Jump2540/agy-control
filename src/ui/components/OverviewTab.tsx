import React, { useRef, useState } from 'react';
import {
  Activity,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  FolderGit2,
  Gauge,
  HardDrive,
  MessageSquare,
  RefreshCw,
  Server,
  Sparkles,
  Users,
} from 'lucide-react';
import type {
  AccountQuotaData,
  AccountsSystemSnapshot,
  ConversationItem,
  RuntimeBrokerSnapshot,
  SystemOverview,
  TabId,
} from '../../shared/types.js';
import {
  formatQuotaCountdown,
  formatQuotaWindowLabel,
} from '../../shared/quota-utils.js';
import { formatBytes } from '../api.js';
import { LiveTaskCard } from './LiveTaskCard.js';
import { AccountAvatar, CopyField, QuotaRing } from './UiPrimitives.js';

export function OverviewTab({
  overview,
  quota,
  accounts,
  runtimes,
  conversations,
  loading,
  canMessage,
  standalone,
  onRefresh,
  onNavigate,
  onOpenConversation,
  onQuickPrompt,
  onSwitchRuntime,
}: {
  overview: SystemOverview | null;
  quota?: AccountQuotaData | null;
  accounts?: AccountsSystemSnapshot | null;
  runtimes?: RuntimeBrokerSnapshot | null;
  conversations?: ConversationItem[];
  loading: boolean;
  canMessage: boolean;
  standalone?: boolean;
  onRefresh: () => void;
  onNavigate: (tab: TabId) => void;
  onOpenConversation?: (conv: ConversationItem) => void;
  onQuickPrompt: (prompt: string, model: string) => Promise<void> | void;
  onSwitchRuntime?: (runtimeId: string) => Promise<void> | void;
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
  const activeTaskConv =
    conversations?.find(
      (c) =>
        c.runState === 'RUN_STATE_RUNNING' &&
        c.liveTask &&
        (c.liveTask.steps.length > 0 || Boolean(c.liveTask.focus)),
    ) ??
    conversations?.find(
      (c) =>
        c.liveTask &&
        c.liveTask.steps.some(
          (st) => st.status === 'in_progress' || st.status === 'pending',
        ),
    ) ??
    null;

  const activeRuntime =
    runtimes?.runtimes.find((r) => r.runtimeId === runtimes.activeRuntimeId) ??
    null;
  const autoSwitchTargets =
    runtimes?.runtimes.filter((r) => r.supportsAutoSwitch) ?? [];
  const primaryBuckets = quota?.available
    ? quota.groups.flatMap((g) => g.buckets).slice(0, 2)
    : [];

  const displayName =
    activeRuntime?.alias ||
    accounts?.activeSession.email ||
    'AGY Runtime';
  const displaySub =
    activeRuntime?.verifiedEmail ||
    accounts?.activeSession.userTierName ||
    accounts?.activeSession.email ||
    (env?.lsConnected ? '세션 연결됨' : '로컬 관리 모드');
  const hasAuth = Boolean(
    activeRuntime?.hasValidAuth ?? accounts?.activeSession.hasValidAuth,
  );
  const authExpired = Boolean(
    activeRuntime?.authExpired || accounts?.activeSession.expiredDetected,
  );

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const text = prompt.trim();
    if (!text || submitting) return;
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
        {/* Clean Hero Header */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <div className="home-hero-badge">
            <span className={`dot ${env?.lsConnected ? 'green' : 'amber'}`} />
            <span>
              {env?.lsConnected ? 'Antigravity Live' : 'Local Gateway Mode'}
            </span>
          </div>
          <h1 className="chatgpt-greeting-title">무엇을 도와드릴까요?</h1>
        </div>

        {/* Live Cockpit Card: Account + Radial Quota Rings */}
        <div className="home-cockpit-card">
          <div className="row" style={{ gap: 11, minWidth: 0, flex: '1 1 210px', flexWrap: 'nowrap' }}>
            <AccountAvatar
              name={displayName}
              size={38}
              status={authExpired ? 'danger' : hasAuth ? 'online' : 'warn'}
            />
            <div style={{ minWidth: 0, flex: 1 }}>
              {autoSwitchTargets.length >= 2 && onSwitchRuntime ? (
                <select
                  className="select select-sm mono"
                  aria-label="활성 런타임 즉시 자동 전환"
                  value={runtimes?.activeRuntimeId ?? ''}
                  onChange={(e) => void onSwitchRuntime(e.target.value)}
                >
                  {autoSwitchTargets.map((rt) => (
                    <option key={rt.runtimeId} value={rt.runtimeId}>
                      ● {rt.alias}
                    </option>
                  ))}
                </select>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{
                    padding: 0,
                    minHeight: 'auto',
                    width: '100%',
                    justifyContent: 'flex-start',
                    textAlign: 'left',
                  }}
                  onClick={() => onNavigate('accounts')}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      className="line-clamp-1"
                      style={{ fontSize: 13.5, fontWeight: 600 }}
                    >
                      {displayName}
                    </div>
                    <div
                      className="line-clamp-1 muted mono"
                      style={{ fontSize: 11 }}
                    >
                      {displaySub}
                    </div>
                  </div>
                </button>
              )}
            </div>
          </div>

          <div className="home-cockpit-rings">
            {primaryBuckets.length > 0 ? (
              primaryBuckets.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  className="home-cockpit-gauge"
                  onClick={() => onNavigate('usage')}
                  title="전체 계정 잔여량 보기"
                >
                  <QuotaRing percent={b.remainingPercent} size={46} strokeWidth={4.5} />
                  <div>
                    <div style={{ fontSize: 11.5, fontWeight: 600 }}>
                      {formatQuotaWindowLabel(b)}
                    </div>
                    <div className="muted" style={{ fontSize: 10.5 }}>
                      {formatQuotaCountdown(b.resetTime)}
                    </div>
                  </div>
                </button>
              ))
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => onNavigate('usage')}
              >
                <Gauge size={13} />
                잔여량 보기
              </button>
            )}
          </div>
        </div>

        {/* Visual 4-Tile Bento Action Grid */}
        <div className="home-action-grid">
          <button
            type="button"
            className="home-action-tile"
            onClick={() => onNavigate('usage')}
          >
            <span className="home-action-icon emerald">
              <Gauge size={16} />
            </span>
            <div>
              <div style={{ fontSize: 13, fontWeight: 600 }}>계정별 잔여량</div>
              <div className="muted" style={{ fontSize: 11 }}>
                {primaryBuckets[0]
                  ? `5h ${primaryBuckets[0].remainingPercent}% 남음`
                  : '5h · 주간 비교'}
              </div>
            </div>
          </button>

          <button
            type="button"
            className="home-action-tile"
            onClick={() => onNavigate('conversations')}
          >
            <span className="home-action-icon sky">
              <MessageSquare size={16} />
            </span>
            <div>
              <div style={{ fontSize: 13, fontWeight: 600 }}>대화 · 작업</div>
              <div className="muted" style={{ fontSize: 11 }}>
                활성 {counts?.conversationsActive ?? '-'} · 실행{' '}
                {counts?.conversationsRunning ?? 0}
              </div>
            </div>
          </button>

          <button
            type="button"
            className="home-action-tile"
            onClick={() => onNavigate('orchestration')}
          >
            <span className="home-action-icon amber">
              <Bot size={16} />
            </span>
            <div>
              <div style={{ fontSize: 13, fontWeight: 600 }}>자동화 · 배치</div>
              <div className="muted" style={{ fontSize: 11 }}>
                사이드카 {counts?.automations ?? 0}개
              </div>
            </div>
          </button>

          <button
            type="button"
            className="home-action-tile"
            onClick={() => onNavigate('accounts')}
          >
            <span className="home-action-icon violet">
              <Users size={16} />
            </span>
            <div>
              <div style={{ fontSize: 13, fontWeight: 600 }}>계정 · 전환</div>
              <div className="muted" style={{ fontSize: 11 }}>
                런타임 {runtimes?.runtimes.length ?? accounts?.accounts.length ?? 0}개
              </div>
            </div>
          </button>
        </div>

        {/* Compact Status & System Toggle Strip */}
        <div className="chatgpt-status-strip">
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
          <button
            type="button"
            className="pill"
            style={{ cursor: 'pointer' }}
            onClick={() => onNavigate('integrations')}
          >
            업데이트 · 연동
            <ChevronRight size={11} />
          </button>
        </div>

        {/* Active Live Task Progress Card on Home (click to jump into chat) */}
        {activeTaskConv?.liveTask && (
          <div
            className="home-live-task-wrap clickable"
            onClick={() => onOpenConversation?.(activeTaskConv)}
            title="클릭하여 진행 중인 대화로 이동"
          >
            <div className="muted" style={{ fontSize: 11, marginBottom: 4, paddingLeft: 4 }}>
              진행 중 작업 · {activeTaskConv.title || activeTaskConv.summary || activeTaskConv.id.slice(0, 8)}
            </div>
            <LiveTaskCard
              liveTask={activeTaskConv.liveTask}
              isRunning={activeTaskConv.runState === 'RUN_STATE_RUNNING'}
            />
          </div>
        )}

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
                  ? 'Antigravity LS 연결 없이 게이트웨이 관리 모드로 동작 중입니다.'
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
                  {counts?.conversationsActive ?? '-'}
                </div>
                <div className="kpi-meta">
                  실행 중 {counts?.conversationsRunning ?? 0} · 보관{' '}
                  {counts?.conversationsArchived ?? 0}
                </div>
              </div>

              <div
                className="card clickable"
                onClick={() => onNavigate('customizations')}
              >
                <div className="kpi-label">
                  <span>스킬·규칙·MCP</span>
                  <span className="kpi-icon-box">
                    <Sparkles size={13} />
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

      {/* Bottom Floating Pill Composer */}
      <div className="chatgpt-composer-dock">
        <form onSubmit={handleSubmit} className="chatgpt-pill-box">
          <textarea
            ref={textareaRef}
            rows={1}
            className="chatgpt-pill-textarea"
            placeholder="Antigravity에게 새 작업이나 질문을 보내세요..."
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
                  background: 'var(--bg-surface)',
                  cursor: 'pointer',
                  padding: '4px 9px',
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
              <ArrowUp size={18} strokeWidth={2.5} />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
