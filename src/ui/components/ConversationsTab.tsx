import React, { useMemo, useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  BellRing,
  Edit3,
  MessageSquare,
  Paperclip,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Send,
  Star,
  Trash2,
} from 'lucide-react';
import type {
  AgyEvent,
  ConversationItem,
  ConversationListResult,
  ConversationLiveTask,
  ProjectItem,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  attachModelContext,
  callTool,
  formatRelativeTime,
  openFileInAuxPane,
  sendChatMessage,
} from '../api.js';
import { triggerHaptic } from '../feedback.js';
import { Modal, SegmentedControl } from './UiPrimitives.js';
import { ConversationChatView } from './ConversationChatView.js';
import {
  ProgressPinContextMenu,
  useLongPressHandlers,
} from './LiveTaskCard.js';

function LiveProgressMiniStrip({
  conversationId,
  title,
  liveTask,
  isRunning,
  isPinned,
  onOpen,
  onTogglePin,
}: {
  conversationId: string;
  title?: string;
  liveTask: ConversationLiveTask;
  isRunning?: boolean;
  isPinned: boolean;
  onOpen: () => void;
  onTogglePin?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const canPin = Boolean(onTogglePin);
  const longPress = useLongPressHandlers(() => {
    if (canPin) setMenuOpen(true);
  }, canPin);

  const steps = liveTask.steps ?? [];
  const doneCount = steps.filter(
    (st) => st.status === 'done' || st.status === 'skipped',
  ).length;
  const headline =
    steps.find((st) => st.status === 'in_progress')?.title ||
    liveTask.focus ||
    steps[0]?.title ||
    '작업 진행 중';

  return (
    <>
      <div
        className={`live-task-mini-strip ${isPinned ? 'is-pinned' : ''}`}
        onClick={(e) => {
          if (longPress.consumeTriggered() || menuOpen) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          onOpen();
        }}
        onTouchStart={longPress.onTouchStart}
        onTouchMove={longPress.onTouchMove}
        onTouchEnd={longPress.onTouchEnd}
        onTouchCancel={longPress.onTouchCancel}
        onContextMenu={longPress.onContextMenu}
        title={canPin ? '탭: 대화 열기 · 길게 누르기: 알림에 표시' : undefined}
      >
        <span className={`live-task-mini-dot ${isRunning ? 'running' : ''}`} />
        <span className="nav-title-ellipsis" style={{ flex: 1 }}>
          {headline}
        </span>
        {isPinned && (
          <span className="live-task-pinned-badge" title="상단 알림에 표시 중">
            <BellRing size={10} />
          </span>
        )}
        {steps.length > 0 && (
          <span className="mono muted">
            {doneCount}/{steps.length}
          </span>
        )}
      </div>
      {canPin && onTogglePin && (
        <ProgressPinContextMenu
          open={menuOpen}
          title={title || headline}
          subtitle={steps.length > 0 ? `${doneCount}/${steps.length}` : undefined}
          isPinned={isPinned}
          onTogglePin={onTogglePin}
          onClose={() => setMenuOpen(false)}
        />
      )}
    </>
  );
}

export function ConversationsTab({
  app,
  data,
  projects,
  loading,
  canMessage,
  canUpdateContext,
  selectedChat,
  sseConnected,
  lastSseEvent,
  pinnedProgressIds,
  onTogglePinProgress,
  onActiveLiveTaskChange,
  onSelectChat,
  onToggleSidebar,
  onNewChat,
  onReload,
  onToast,
}: {
  app: AppOrBridge;
  data: ConversationListResult | null;
  projects: ProjectItem[];
  loading: boolean;
  canMessage: boolean;
  canUpdateContext: boolean;
  selectedChat?: { id: string; title?: string } | null;
  sseConnected?: boolean;
  lastSseEvent?: AgyEvent | null;
  pinnedProgressIds?: string[];
  onTogglePinProgress?: (opts: {
    conversationId: string;
    title?: string;
    liveTask: ConversationLiveTask;
    isRunning?: boolean;
  }) => void;
  onActiveLiveTaskChange?: (
    next: {
      conversationId: string;
      title?: string;
      liveTask: ConversationLiveTask | null;
      isRunning?: boolean;
    } | null,
  ) => void;
  onSelectChat?: (chat: { id: string; title?: string } | null) => void;
  onToggleSidebar?: () => void;
  onNewChat?: () => void;
  onReload: (includeArchived: boolean) => void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'running' | 'pinned' | 'starred'>('all');
  const [projectFilter, setProjectFilter] = useState('');
  const [includeArchived, setIncludeArchived] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newProjectId, setNewProjectId] = useState('');
  const [newModel, setNewModel] = useState('flash');
  const [newTags, setNewTags] = useState('');
  const [newPrompt, setNewPrompt] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [editConv, setEditConv] = useState<ConversationItem | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editTags, setEditTags] = useState('');
  const [localActiveChat, setLocalActiveChat] = useState<{
    id: string;
    title?: string;
  } | null>(null);
  const activeChat = selectedChat !== undefined ? selectedChat : localActiveChat;
  const setActiveChat = onSelectChat ?? setLocalActiveChat;

  const conversations = data?.conversations ?? [];

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return conversations.filter((c) => {
      if (filterMode === 'running' && c.runState !== 'RUN_STATE_RUNNING') {
        return false;
      }
      if (filterMode === 'pinned' && !c.pinned) return false;
      if (filterMode === 'starred' && !c.starred) return false;
      if (projectFilter && c.projectId !== projectFilter) return false;
      if (!q) return true;
      return (
        c.title.toLowerCase().includes(q) ||
        c.summary.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q) ||
        c.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [conversations, search, filterMode, projectFilter]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    try {
      setBusyId('create');
      if (data?.lsConnected) {
        const created = await callTool<ConversationItem>(
          app,
          'app_create_conversation',
          {
            title: newTitle || undefined,
            projectId: newProjectId || undefined,
            model: newModel,
            tags: newTags
              .split(',')
              .map((t) => t.trim())
              .filter(Boolean),
            prompt: newPrompt || undefined,
          },
        );
        onToast('success', '새 대화를 생성했습니다.');
        onReload(includeArchived);
        if (created?.id) {
          setActiveChat({ id: created.id, title: created.title || newTitle });
        }
      } else if (canMessage && newPrompt.trim()) {
        await sendChatMessage(app, newPrompt.trim(), {
          newBackgroundConversation: true,
        });
        onToast('success', '백그라운드 대화를 시작했습니다.');
      } else {
        throw new Error('LS API 연결 또는 메시지 권한이 필요합니다.');
      }
      setCreateOpen(false);
      setNewTitle('');
      setNewPrompt('');
      setNewTags('');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function toggleAnnotation(
    conv: ConversationItem,
    patch: { pinned?: boolean; starred?: boolean; archived?: boolean },
  ) {
    try {
      setBusyId(conv.id);
      await callTool(app, 'app_update_conversation', {
        conversationId: conv.id,
        ...patch,
      });
      onReload(includeArchived);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleSaveEdit(e: React.FormEvent) {
    e.preventDefault();
    if (!editConv) return;
    try {
      setBusyId(editConv.id);
      await callTool(app, 'app_update_conversation', {
        conversationId: editConv.id,
        title: editTitle,
        tags: editTags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
      });
      setEditConv(null);
      onToast('success', '대화 메타데이터를 수정했습니다.');
      onReload(includeArchived);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(id: string) {
    try {
      setBusyId(id);
      await callTool(app, 'app_delete_conversation', { conversationId: id });
      setConfirmDeleteId(null);
      onToast('success', '대화를 영구 삭제했습니다.');
      onReload(includeArchived);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  if (activeChat) {
    return (
      <ConversationChatView
        app={app}
        conversationId={activeChat.id}
        initialTitle={activeChat.title}
        lsConnected={Boolean(data?.lsConnected)}
        sseConnected={sseConnected}
        lastSseEvent={lastSseEvent}
        isPinnedToNotif={pinnedProgressIds?.includes(activeChat.id)}
        onTogglePinToNotif={
          onTogglePinProgress
            ? (opts) => onTogglePinProgress({ ...opts, conversationId: activeChat.id })
            : undefined
        }
        onLiveTaskChange={
          onActiveLiveTaskChange
            ? (liveTask, isRunning, title) =>
                onActiveLiveTaskChange({
                  conversationId: activeChat.id,
                  title,
                  liveTask,
                  isRunning,
                })
            : undefined
        }
        onBack={() => {
          onActiveLiveTaskChange?.(null);
          setActiveChat(null);
          onReload(includeArchived);
        }}
        onToggleSidebar={onToggleSidebar}
        onNewChat={onNewChat}
        onOpenConversation={(id, title) => setActiveChat({ id, title })}
        onToast={onToast}
      />
    );
  }

  return (
    <div className="list-stack" style={{ gap: 12 }}>
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="page-title">대화 목록</h1>
          <p className="page-subtitle">
            실행 중인 에이전트 상태 확인 및 대화 전환
          </p>
        </div>
        <div className="row">
          {data?.viaGateway && (
            <span className="pill pill-info">Gateway</span>
          )}
          <button
            className="btn btn-sm"
            onClick={() => onReload(includeArchived)}
            disabled={loading}
          >
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            새로고침
          </button>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => setCreateOpen(true)}
            disabled={!data?.lsConnected && !canMessage}
          >
            <Plus size={13} />새 대화
          </button>
        </div>
      </div>

      {data && !data.lsConnected && (
        <div className="list-stack" style={{ gap: 10 }}>
          <div className="notice warning">
            <div>
              <strong>ConversationService 미연결:</strong> {data.error}
            </div>
            <div className="muted" style={{ marginTop: 6, fontSize: 11.5 }}>
              Antigravity 세션 터미널에서 <span className="mono">npm run start:gateway</span>를 실행해 두면
              MCP 앱과 모바일 원격 화면에서도 게이트웨이를 통해 실시간 대화 목록·생성·제어가 활성화됩니다.
            </div>
            {canMessage && (
              <div className="row" style={{ marginTop: 8 }}>
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    sendChatMessage(
                      app,
                      'conversations 스킬을 사용해서 현재 활성 대화 목록과 실행 상태를 요약해줘.',
                    )
                  }
                >
                  <Send size={12} />
                  채팅 에이전트로 대화 목록 조회하기
                </button>
              </div>
            )}
          </div>

          {data.localSessions && data.localSessions.length > 0 && (
            <div className="list-stack">
              <strong style={{ fontSize: 12 }}>
                로컬 세션 기록 (brain/ 아티팩트 기준 · {data.localSessions.length}개)
              </strong>
              {data.localSessions.map((s) => (
                <div key={s.id} className="item-card">
                  <div className="item-title-row">
                    <span className="mono item-title">{s.id}</span>
                    <div className="row">
                      <span className="muted" style={{ fontSize: 11 }}>
                        {formatRelativeTime(s.updatedAt)}
                      </span>
                      <button
                        className="btn btn-sm"
                        onClick={() => setActiveChat({ id: s.id })}
                      >
                        <MessageSquare size={12} />
                        열기
                      </button>
                    </div>
                  </div>
                  <div className="row" style={{ fontSize: 11, gap: 6, flexWrap: 'wrap' }}>
                    {s.queuedCount && s.queuedCount > 0 ? (
                      <span className="pill pill-info">대기열 {s.queuedCount}</span>
                    ) : null}
                    {s.artifactFiles.length === 0 ? (
                      <span className="muted">저장된 아티팩트 없음</span>
                    ) : (
                      s.artifactFiles.map((f) => (
                        <button
                          key={f}
                          type="button"
                          className="pill mono v6-artifact-pill-btn"
                          title={`미리보기 열기: ${f}`}
                          onClick={() => {
                            triggerHaptic('light');
                            void openFileInAuxPane(app, f, {
                              conversationId: s.id,
                            });
                          }}
                        >
                          {f}
                        </button>
                      ))
                    )}
                  </div>
                  {s.liveTask && (
                    <LiveProgressMiniStrip
                      conversationId={s.id}
                      title={s.liveTask.focus || `로컬 세션 ${s.id.slice(0, 8)}`}
                      liveTask={s.liveTask}
                      isRunning={s.liveTask.steps.some(
                        (st) => st.status === 'in_progress',
                      )}
                      isPinned={Boolean(pinnedProgressIds?.includes(s.id))}
                      onOpen={() => setActiveChat({ id: s.id })}
                      onTogglePin={
                        onTogglePinProgress
                          ? () =>
                              onTogglePinProgress({
                                conversationId: s.id,
                                title:
                                  s.liveTask?.focus ||
                                  `로컬 세션 ${s.id.slice(0, 8)}`,
                                liveTask: s.liveTask!,
                                isRunning: s.liveTask!.steps.some(
                                  (st) => st.status === 'in_progress',
                                ),
                              })
                          : undefined
                      }
                    />
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {data?.lsConnected && (
        <>
          <div className="card" style={{ padding: '11px 13px' }}>
            <div className="row" style={{ gap: 8 }}>
              <div className="all-quota-search">
                <Search size={13} className="muted" />
                <input
                  className="input"
                  placeholder="제목, 요약, 태그 검색..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <select
                className="select"
                style={{ width: 'auto', minWidth: 132 }}
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
              >
                <option value="">모든 프로젝트</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <label className="row" style={{ fontSize: 12, cursor: 'pointer', gap: 5 }}>
                <input
                  type="checkbox"
                  checked={includeArchived}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setIncludeArchived(next);
                    onReload(next);
                  }}
                />
                보관 포함
              </label>
            </div>
            <div className="row" style={{ marginTop: 9, justifyContent: 'space-between' }}>
              <SegmentedControl
                size="sm"
                value={filterMode}
                onChange={setFilterMode}
                options={[
                  { id: 'all', label: '전체' },
                  { id: 'running', label: '실행 중' },
                  { id: 'pinned', label: '고정됨' },
                  { id: 'starred', label: '별표' },
                ]}
              />
              <span className="muted mono" style={{ fontSize: 11 }}>
                {filtered.length}개
              </span>
            </div>
          </div>

          {filtered.length === 0 ? (
            <div className="empty-state">조건에 맞는 대화가 없습니다.</div>
          ) : (
            <div className="list-stack" style={{ gap: 9 }}>
              {filtered.map((conv) => {
                const isRunning = conv.runState === 'RUN_STATE_RUNNING';
                const displayTitle = conv.title || conv.summary || conv.id;
                return (
                  <div key={conv.id} className="conv-card">
                    {/* Clickable Main Body */}
                    <div
                      className="conv-card-main"
                      role="button"
                      tabIndex={0}
                      onClick={() =>
                        setActiveChat({ id: conv.id, title: displayTitle })
                      }
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setActiveChat({ id: conv.id, title: displayTitle });
                        }
                      }}
                    >
                      <span
                        className={`conv-status-dot ${isRunning ? 'running' : ''}`}
                        title={isRunning ? '실행 중' : '대기'}
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                          <span className="item-title line-clamp-1" style={{ fontSize: 14 }}>
                            {displayTitle}
                          </span>
                          {isRunning && (
                            <span className="pill pill-success">실행 중</span>
                          )}
                          {conv.archived && (
                            <span className="pill pill-warning">보관됨</span>
                          )}
                        </div>
                        {conv.title && conv.summary && (
                          <div className="muted line-clamp-1" style={{ fontSize: 12, marginTop: 3 }}>
                            {conv.summary}
                          </div>
                        )}
                      </div>
                    </div>

                    {conv.liveTask &&
                      (conv.liveTask.steps.length > 0 || conv.liveTask.focus) && (
                        <LiveProgressMiniStrip
                          conversationId={conv.id}
                          title={displayTitle}
                          liveTask={conv.liveTask}
                          isRunning={isRunning}
                          isPinned={Boolean(pinnedProgressIds?.includes(conv.id))}
                          onOpen={() =>
                            setActiveChat({ id: conv.id, title: displayTitle })
                          }
                          onTogglePin={
                            onTogglePinProgress
                              ? () =>
                                  onTogglePinProgress({
                                    conversationId: conv.id,
                                    title: displayTitle,
                                    liveTask: conv.liveTask!,
                                    isRunning,
                                  })
                              : undefined
                          }
                        />
                      )}

                    {/* Clean Compact Footer + Icon Actions */}
                    <div className="conv-card-footer">
                      <div className="row muted" style={{ fontSize: 11, gap: 6 }}>
                        {conv.projectName && (
                          <span className="pill">{conv.projectName}</span>
                        )}
                        <span>{formatRelativeTime(conv.updateTime)}</span>
                        {conv.tags.map((t) => (
                          <span key={t} className="pill pill-info">
                            #{t}
                          </span>
                        ))}
                        {conv.artifactFiles.length > 0 && (
                          <span className="pill">
                            아티팩트 {conv.artifactFiles.length}
                          </span>
                        )}
                        {conv.queuedCount && conv.queuedCount > 0 ? (
                          <span className="pill pill-info">
                            대기열 {conv.queuedCount}
                          </span>
                        ) : null}
                      </div>

                      <div className="conv-icon-actions">
                        <button
                          type="button"
                          className={`icon-btn icon-btn-xs ${conv.pinned ? 'pill-info' : ''}`}
                          title="고정 토글"
                          aria-label="고정 토글"
                          disabled={busyId === conv.id}
                          onClick={() =>
                            toggleAnnotation(conv, { pinned: !conv.pinned })
                          }
                        >
                          <Pin size={13} />
                        </button>
                        <button
                          type="button"
                          className={`icon-btn icon-btn-xs ${conv.starred ? 'pill-warning' : ''}`}
                          title="별표 토글"
                          aria-label="별표 토글"
                          disabled={busyId === conv.id}
                          onClick={() =>
                            toggleAnnotation(conv, { starred: !conv.starred })
                          }
                        >
                          <Star size={13} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-xs"
                          title={conv.archived ? '보관 해제' : '보관'}
                          aria-label={conv.archived ? '보관 해제' : '보관'}
                          disabled={busyId === conv.id}
                          onClick={() =>
                            toggleAnnotation(conv, { archived: !conv.archived })
                          }
                        >
                          {conv.archived ? (
                            <ArchiveRestore size={13} />
                          ) : (
                            <Archive size={13} />
                          )}
                        </button>
                        <button
                          type="button"
                          className="icon-btn icon-btn-xs"
                          title="제목·태그 수정"
                          aria-label="편집"
                          onClick={() => {
                            setEditConv(conv);
                            setEditTitle(conv.title);
                            setEditTags(conv.tags.join(', '));
                          }}
                        >
                          <Edit3 size={13} />
                        </button>
                        {canUpdateContext && (
                          <button
                            type="button"
                            className="icon-btn icon-btn-xs"
                            title="다음 프롬프트 컨텍스트로 첨부"
                            aria-label="컨텍스트 첨부"
                            onClick={async () => {
                              await attachModelContext(
                                app,
                                `참조 대화: ${displayTitle} (ID: ${conv.id}, 상태: ${conv.runState})`,
                              );
                              onToast('success', '대화를 프롬프트 컨텍스트에 첨부했습니다.');
                            }}
                          >
                            <Paperclip size={13} />
                          </button>
                        )}
                        {confirmDeleteId === conv.id ? (
                          <div className="row" style={{ gap: 4 }}>
                            <button
                              className="btn btn-danger btn-sm"
                              disabled={busyId === conv.id}
                              onClick={() => handleDelete(conv.id)}
                            >
                              삭제
                            </button>
                            <button
                              className="btn btn-sm"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              취소
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="icon-btn icon-btn-xs"
                            title="영구 삭제"
                            aria-label="삭제"
                            onClick={() => setConfirmDeleteId(conv.id)}
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Create Conversation Modal */}
      <Modal
        open={createOpen}
        title="새 대화 / 에이전트 작업 시작"
        onClose={() => setCreateOpen(false)}
      >
        <form onSubmit={handleCreate} className="form-grid">
          <div>
            <label className="field-label">제목 (선택)</label>
            <input
              className="input"
              placeholder="예: 야간 테스트 점검"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
          </div>
          <div className="grid-two">
            <div>
              <label className="field-label">프로젝트</label>
              <select
                className="select"
                value={newProjectId}
                onChange={(e) => setNewProjectId(e.target.value)}
              >
                <option value="">기본 / 미지정</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label">모델 티어</label>
              <select
                className="select"
                value={newModel}
                onChange={(e) => setNewModel(e.target.value)}
              >
                <option value="flash_lite">flash_lite (빠름/경량)</option>
                <option value="flash">flash (기본)</option>
                <option value="pro">pro (고성능 추론)</option>
              </select>
            </div>
          </div>
          <div>
            <label className="field-label">태그 (쉼표로 구분)</label>
            <input
              className="input"
              placeholder="automation, review"
              value={newTags}
              onChange={(e) => setNewTags(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">초기 프롬프트</label>
            <textarea
              className="textarea"
              placeholder="에이전트가 실행할 지시사항을 입력하세요..."
              value={newPrompt}
              onChange={(e) => setNewPrompt(e.target.value)}
            />
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setCreateOpen(false)}
            >
              취소
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busyId === 'create'}
            >
              생성 및 실행
            </button>
          </div>
        </form>
      </Modal>

      {/* Edit Metadata Modal */}
      <Modal
        open={Boolean(editConv)}
        title="대화 이름 및 태그 수정"
        onClose={() => setEditConv(null)}
      >
        <form onSubmit={handleSaveEdit} className="form-grid">
          <div>
            <label className="field-label">대화 제목</label>
            <input
              className="input"
              value={editTitle}
              onChange={(e) => setEditTitle(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">태그 (쉼표로 구분)</label>
            <input
              className="input"
              value={editTags}
              onChange={(e) => setEditTags(e.target.value)}
            />
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setEditConv(null)}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              저장
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
