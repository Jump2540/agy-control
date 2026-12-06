import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BrainCircuit,
  Check,
  Code2,
  Copy,
  CornerDownLeft,
  Menu,
  RefreshCw,
  Sparkles,
  SquarePen,
  ThumbsDown,
  ThumbsUp,
  Wrench,
} from 'lucide-react';
import type {
  ChatTurn,
  ConversationTranscriptResult,
  SendConversationMessageResult,
} from '../../shared/types.js';
import { type AppOrBridge, callTool, formatRelativeTime } from '../api.js';
import { triggerHaptic } from '../feedback.js';
import { LiveTaskCard } from './LiveTaskCard.js';
import { MarkdownResponse } from './MarkdownResponse.js';

type TurnVote = 'like' | 'dislike';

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
  onBack: () => void;
  onToggleSidebar?: () => void;
  onNewChat?: () => void;
  onOpenConversation: (id: string, title?: string) => void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [transcript, setTranscript] =
    useState<ConversationTranscriptResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [showTools, setShowTools] = useState(true);
  const [expandedThinking, setExpandedThinking] = useState<
    Record<number, boolean>
  >({});
  const [expandedTools, setExpandedTools] = useState<Record<number, boolean>>(
    {},
  );
  const [rawTurns, setRawTurns] = useState<Record<number, boolean>>({});
  const [copiedTurn, setCopiedTurn] = useState<number | null>(null);
  const [votes, setVotes] = useState<Record<number, TurnVote>>(() =>
    loadTurnVotes(conversationId),
  );
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const [draft, setDraft] = useState('');
  const [modelTier, setModelTier] = useState('flash');
  const [sending, setSending] = useState(false);
  const [crossProjectPrompt, setCrossProjectPrompt] = useState<string | null>(
    null,
  );
  const [pollUntil, setPollUntil] = useState<number>(0);

  const messagesRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const loadTranscript = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await callTool<ConversationTranscriptResult>(
          app,
          'app_get_conversation_transcript',
          { conversationId, limit: 150 },
        );
        setTranscript(res);
      } catch (err) {
        if (!silent) {
          onToast('error', err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [app, conversationId, onToast],
  );

  useEffect(() => {
    setTranscript(null);
    setCrossProjectPrompt(null);
    setExpandedThinking({});
    setExpandedTools({});
    setRawTurns({});
    setVotes(loadTurnVotes(conversationId));
    setShowScrollBottom(false);
    void loadTranscript(false);
  }, [conversationId, loadTranscript]);

  const turnCount = transcript?.turns.length ?? 0;
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [turnCount]);

  useEffect(() => {
    const isRunning = transcript?.runState === 'RUN_STATE_RUNNING';
    const shouldPoll = isRunning || Date.now() < pollUntil;
    if (!shouldPoll) return;

    const timer = window.setInterval(() => {
      void loadTranscript(true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [transcript?.runState, pollUntil, loadTranscript]);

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
    setShowScrollBottom(distFromBottom > 180);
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

  async function submitMessage(allowContinueFallback = false) {
    const text = (
      allowContinueFallback && crossProjectPrompt ? crossProjectPrompt : draft
    ).trim();
    if (!text || sending) return;

    triggerHaptic('medium');
    try {
      setSending(true);
      const res = await callTool<SendConversationMessageResult>(
        app,
        'app_send_conversation_message',
        {
          conversationId,
          message: text,
          model: modelTier,
          allowContinueFallback,
        },
      );

      if (!res.ok) {
        if (res.crossProjectBlocked) {
          setCrossProjectPrompt(text);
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
      setDraft('');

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

  const visibleTurns = (transcript?.turns ?? []).filter((t) => {
    if (showTools) return true;
    return Boolean(t.text);
  });

  return (
    <div className="chat-shell">
      <header className="chatgpt-topbar">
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
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              className="item-title"
              style={{
                lineHeight: 1.25,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {title}
            </div>
            <div
              className="row muted"
              style={{
                fontSize: 11,
                marginTop: 1,
                flexWrap: 'nowrap',
                overflow: 'hidden',
              }}
            >
              {isRunning ? (
                <span
                  style={{
                    color: 'var(--fg-success)',
                    fontWeight: 600,
                    whiteSpace: 'nowrap',
                  }}
                >
                  ● 응답 생성 중
                </span>
              ) : (
                <span className="mono" style={{ whiteSpace: 'nowrap' }}>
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
          <button
            type="button"
            className={`btn btn-sm ${showTools ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => setShowTools((v) => !v)}
            title="도구 실행 내역 표시/숨김"
            aria-label="도구 실행 내역 표시/숨김"
          >
            <Wrench size={13} />
            <span className="chat-tool-label">도구</span>
          </button>
          <button
            type="button"
            className="icon-btn"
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
                <Sparkles size={13} />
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
        ) : visibleTurns.length === 0 ? (
          <div className="chat-card chat-empty-card">
            <div className="chat-assistant-head" style={{ marginBottom: 8 }}>
              <span className="chat-assistant-mini" aria-hidden="true">
                <Sparkles size={13} />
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
          visibleTurns.map((turn: ChatTurn) => {
            const isUser = turn.role === 'user';
            const thinkingOpen = Boolean(expandedThinking[turn.stepIndex]);
            const toolsOpen = Boolean(expandedTools[turn.stepIndex]);
            const isRaw = Boolean(rawTurns[turn.stepIndex]);
            const vote = votes[turn.stepIndex];

            if (isUser) {
              return (
                <div
                  key={`${turn.stepIndex}-${turn.role}`}
                  className="chat-bubble-row user"
                >
                  <div className="chat-bubble user">{turn.text}</div>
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

            const hasTools =
              showTools && turn.toolCalls && turn.toolCalls.length > 0;

            return (
              <article
                key={`${turn.stepIndex}-${turn.role}`}
                className="chat-bubble-row assistant chat-answer"
              >
                <div className="chat-assistant-head">
                  <span
                    className="chat-assistant-mini"
                    title={turn.model || 'Antigravity'}
                    aria-hidden="true"
                  >
                    <Sparkles size={13} />
                  </span>
                  <span className="chat-assistant-name">
                    {formatModelLabel(turn.model)}
                  </span>
                  {turn.timestamp && (
                    <span className="chat-assistant-time">
                      · {formatRelativeTime(turn.timestamp)}
                    </span>
                  )}
                </div>

                {turn.thinking && (
                  <div className="chat-details chat-meta-accordion">
                    <button
                      type="button"
                      className="chat-details-summary"
                      aria-expanded={thinkingOpen}
                      onClick={() => {
                        triggerHaptic('light');
                        setExpandedThinking((p) => ({
                          ...p,
                          [turn.stepIndex]: !thinkingOpen,
                        }));
                      }}
                    >
                      <span className="chat-details-title">
                        <BrainCircuit size={13} />
                        <span>생각 과정</span>
                        <span className="chat-badge mono">
                          {turn.thinking.length.toLocaleString()}자
                        </span>
                      </span>
                      <span className="chat-details-plus" aria-hidden="true">
                        {thinkingOpen ? '−' : '+'}
                      </span>
                    </button>
                    {thinkingOpen && (
                      <div className="chat-details-body chat-thinking-body">
                        <pre className="chat-thinking-pre">{turn.thinking}</pre>
                      </div>
                    )}
                  </div>
                )}

                {hasTools && (
                  <div className="chat-details chat-meta-accordion">
                    <button
                      type="button"
                      className="chat-details-summary"
                      aria-expanded={toolsOpen}
                      onClick={() => {
                        triggerHaptic('light');
                        setExpandedTools((p) => ({
                          ...p,
                          [turn.stepIndex]: !toolsOpen,
                        }));
                      }}
                    >
                      <span className="chat-details-title">
                        <Wrench size={13} />
                        <span>도구 {turn.toolCalls!.length}개 실행</span>
                        <span className="chat-tool-preview-pills">
                          {turn.toolCalls!.slice(0, 3).map((tc, idx) => (
                            <span key={idx} className="chat-badge mono">
                              {tc.name}
                            </span>
                          ))}
                          {turn.toolCalls!.length > 3 && (
                            <span className="chat-badge mono">
                              +{turn.toolCalls!.length - 3}
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="chat-details-plus" aria-hidden="true">
                        {toolsOpen ? '−' : '+'}
                      </span>
                    </button>
                    {toolsOpen && (
                      <div className="chat-details-body">
                        <div className="chat-timeline">
                          {turn.toolCalls!.map((tc, idx) => {
                            const argsPreview = formatToolArgsPreview(tc.args);
                            return (
                              <div key={idx} className="chat-step">
                                <div className="chat-step-num mono">
                                  {String(idx + 1).padStart(2, '0')}
                                </div>
                                <div className="chat-step-text">
                                  <strong className="mono">{tc.name}</strong>
                                  {argsPreview && (
                                    <pre className="chat-tool-args-pre">
                                      {argsPreview}
                                    </pre>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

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
                      app={app}
                      onToast={onToast}
                      onFollowUp={(prompt) => {
                        setDraft(prompt);
                        onToast('info', '입력창에 후속 질문을 채웠습니다.');
                        window.setTimeout(() => {
                          textareaRef.current?.focus();
                        }, 30);
                      }}
                    />
                  ))}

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

        {isRunning && (
          <div className="chat-answer chat-generating">
            <div className="chat-assistant-head">
              <span className="chat-assistant-mini" aria-hidden="true">
                <Sparkles size={13} />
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
                bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
              }}
            >
              <ArrowDown size={15} />
              <span>최신 답변</span>
            </button>
          </div>
        )}
      </div>

      {transcript?.liveTask && (
        <LiveTaskCard liveTask={transcript.liveTask} isRunning={isRunning} />
      )}

      {/* ChatGPT Floating Pill Composer */}
      <div className="chatgpt-composer-dock">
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
              onClick={() => void submitMessage(true)}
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
          <textarea
            ref={textareaRef}
            rows={1}
            className="chatgpt-pill-textarea"
            placeholder={
              lsConnected
                ? '무엇이든 물어보세요'
                : '게이트웨이 LS 연결이 필요합니다'
            }
            disabled={!lsConnected || sending}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void submitMessage(false);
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
                title="모델 티어 선택"
              >
                <option value="flash_lite">Flash Lite</option>
                <option value="flash">Flash</option>
                <option value="pro">Pro</option>
              </select>
            </div>
            <button
              type="submit"
              className="chatgpt-send-circle"
              disabled={!lsConnected || sending || !draft.trim()}
              aria-label="전송"
            >
              <ArrowUp size={18} strokeWidth={2.5} />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
