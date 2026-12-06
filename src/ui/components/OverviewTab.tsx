import React, { useRef, useState } from 'react';
import {
  Activity,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronUp,
  FolderGit2,
  Gauge,
  HardDrive,
  MessageSquare,
  RefreshCw,
  Sparkles,
  UserCheck,
  Wrench,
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
        <div className="chatgpt-emblem" aria-hidden="true">
          <Sparkles size={22} />
        </div>

        <h1 className="chatgpt-greeting-title">무엇을 도와드릴까요?</h1>

        {/* ChatGPT Mobile-Style Quick Suggestion Chips */}
        <div className="chatgpt-chips">
          <button
            type="button"
            className="chatgpt-chip"
            onClick={() => onNavigate('usage')}
          >
            <Gauge size={14} style={{ color: 'var(--fg-success)' }} />
            모든 계정 잔여량 확인
          </button>
          <button
            type="button"
            className="chatgpt-chip"
            onClick={() => onNavigate('conversations')}
          >
            <MessageSquare size={14} style={{ color: 'var(--fg-info)' }} />
            최근 대화 들어가기
          </button>
          <button
            type="button"
            className="chatgpt-chip"
            onClick={() => onNavigate('orchestration')}
          >
            <Bot size={14} style={{ color: 'var(--fg-warning)' }} />
            자동화 · 에이전트
          </button>
          <button
            type="button"
            className="chatgpt-chip"
            onClick={() => onNavigate('accounts')}
          >
            <UserCheck size={14} style={{ color: 'var(--fg-info)' }} />
            계정 · 인증 전환
          </button>
          <button
            type="button"
            className="chatgpt-chip"
            onClick={() => onNavigate('integrations')}
          >
            <Wrench size={14} />
            업데이트 · 외부 연동
          </button>
        </div>

        {/* Live Quota & System Status Pills */}
        <div className="chatgpt-status-strip">
          {autoSwitchTargets.length >= 2 && onSwitchRuntime ? (
            <select
              className="select runtime-quick-select mono"
              aria-label="활성 런타임 즉시 자동 전환"
              value={runtimes?.activeRuntimeId ?? ''}
              onChange={(e) => void onSwitchRuntime(e.target.value)}
            >
              {autoSwitchTargets.map((rt) => (
                <option key={rt.runtimeId} value={rt.runtimeId}>
                  ● {rt.alias} ({rt.verifiedEmail ?? rt.authCategory})
                </option>
              ))}
            </select>
          ) : activeRuntime ? (
            <button
              type="button"
              className={`pill mono ${activeRuntime.hasValidAuth ? 'pill-success' : 'pill-warning'}`}
              style={{ cursor: 'pointer', maxWidth: '100%' }}
              onClick={() => onNavigate('accounts')}
            >
              <UserCheck size={11} />
              <span className="nav-title-ellipsis">
                {activeRuntime.alias} · {activeRuntime.verifiedEmail ?? '미인증'}
              </span>
            </button>
          ) : accounts?.activeSession ? (
            <button
              type="button"
              className={`pill mono ${accounts.activeSession.hasValidAuth ? 'pill-success' : 'pill-warning'}`}
              style={{ cursor: 'pointer', maxWidth: '100%' }}
              onClick={() => onNavigate('accounts')}
            >
              <UserCheck size={11} />
              <span className="nav-title-ellipsis">
                {accounts.activeSession.email ?? '계정 미인증'}
              </span>
            </button>
          ) : null}
          {quota?.available &&
            quota.groups.flatMap((g) =>
              g.buckets.map((b) => (
                <button
                  key={`${g.name}-${b.id}`}
                  type="button"
                  className="pill pill-info mono"
                  style={{ cursor: 'pointer' }}
                  onClick={() => onNavigate('usage')}
                >
                  {formatQuotaWindowLabel(b)} {b.remainingPercent}% (
                  {formatQuotaCountdown(b.resetTime)})
                </button>
              )),
            )}

          {counts && (
            <button
              type="button"
              className="pill"
              style={{ cursor: 'pointer' }}
              onClick={() => onNavigate('conversations')}
            >
              활성 대화 {counts.conversationsActive ?? '-'} (실행 중{' '}
              {counts.conversationsRunning ?? 0})
            </button>
          )}

          <button
            type="button"
            className="pill"
            style={{ cursor: 'pointer' }}
            onClick={() => setShowSystemDetails((s) => !s)}
          >
            <Activity size={11} />
            시스템 상세
            {showSystemDetails ? (
              <ChevronUp size={11} />
            ) : (
              <ChevronDown size={11} />
            )}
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

        {/* Collapsible System Telemetry (keeps home clean like ChatGPT mobile!) */}
        {showSystemDetails && overview && (
          <div
            className="list-stack"
            style={{ width: '100%', maxWidth: 740, gap: 10 }}
          >
            {!env?.lsConnected && (
              <div className="notice warning">
                <strong>안내:</strong>{' '}
                {standalone
                  ? '게이트웨이가 Antigravity LS 환경변수 없이 실행 중일 때는 로컬 관리/할당량 기능 위주로 동작합니다.'
                  : 'MCP 서버 프로세스에 LS 환경변수가 없어 로컬 파일 관리 모드로 동작합니다.'}
                {canMessage && ' (채팅으로 대화를 제어할 수도 있습니다.)'}
              </div>
            )}

            <div className="grid-cards">
              <div
                className="card clickable"
                onClick={() => onNavigate('conversations')}
              >
                <div className="kpi-label">
                  <span>대화</span>
                  <MessageSquare size={14} />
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
                  <Sparkles size={14} />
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
                  <Bot size={14} />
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
                  <HardDrive size={14} />
                </div>
                <div className="kpi-value">{formatBytes(totalStorage)}</div>
                <div className="kpi-meta">
                  프로젝트 {counts?.projects ?? 0}개 · 세션{' '}
                  {storage?.brainConversationsCount ?? 0}개
                </div>
              </div>
            </div>

            <div className="card">
              <div className="item-title-row" style={{ marginBottom: 6 }}>
                <strong>환경 경로</strong>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={onRefresh}
                  disabled={loading}
                >
                  <RefreshCw size={12} />
                  새로고침
                </button>
              </div>
              <div className="grid-two mono muted" style={{ fontSize: 11 }}>
                <div>Platform: {env?.platform} ({env?.nodeVersion})</div>
                <div>LS: {env?.lsConnected ? env.lsVersion || '연결됨' : '미연결'}</div>
                <div>Config: {env?.configDir}</div>
                <div>App Data: {env?.appDataDir}</div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ChatGPT Bottom Floating Pill Composer — starts a real Antigravity conversation! */}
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
              <ArrowUp size={18} strokeWidth={2.5} />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
