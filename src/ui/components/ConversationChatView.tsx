import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Menu,
  RefreshCw,
  Sparkles,
  SquarePen,
  Wrench,
} from 'lucide-react';
import type {
  ChatTurn,
  ConversationTranscriptResult,
  SendConversationMessageResult,
} from '../../shared/types.js';
import { type AppOrBridge, callTool, formatRelativeTime } from '../api.js';
import { LiveTaskCard } from './LiveTaskCard.js';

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

  const [draft, setDraft] = useState('');
  const [modelTier, setModelTier] = useState('flash');
  const [sending, setSending] = useState(false);
  const [crossProjectPrompt, setCrossProjectPrompt] = useState<string | null>(
    null,
  );
  const [pollUntil, setPollUntil] = useState<number>(0);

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

  async function submitMessage(allowContinueFallback = false) {
    const text = (
      allowContinueFallback && crossProjectPrompt ? crossProjectPrompt : draft
    ).trim();
    if (!text || sending) return;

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
            <div className="row muted" style={{ fontSize: 11, marginTop: 1, flexWrap: 'nowrap', overflow: 'hidden' }}>
              {isRunning ? (
                <span style={{ color: 'var(--fg-success)', fontWeight: 600, whiteSpace: 'nowrap' }}>
                  ● 응답 생성 중
                </span>
              ) : (
                <span className="mono" style={{ whiteSpace: 'nowrap' }}>{conversationId.slice(0, 8)}</span>
              )}
              {transcript?.projectName && (
                <span className="nav-title-ellipsis">· {transcript.projectName}</span>
              )}
            </div>
          </div>
        </div>

        <div className="topbar-right">
          <button
            type="button"
            className={`btn btn-sm ${showTools ? 'btn-primary' : 'btn-ghost'}`}
            onClick={() => setShowTools((v) => !v)}
            title="도구 호출 배지 표시/숨김"
            aria-label="도구 호출 배지 표시/숨김"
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

      <div className="chat-messages">
        {loading && !transcript ? (
          <div className="empty-state">대화 내역을 불러오는 중...</div>
        ) : visibleTurns.length === 0 ? (
          <div className="empty-state">
            {transcript?.hasTranscriptFile
              ? '표시할 메시지가 없습니다.'
              : '아직 대화가 비어 있습니다. 아래 입력창으로 첫 메시지를 보내보세요.'}
          </div>
        ) : (
          visibleTurns.map((turn: ChatTurn) => {
            const isUser = turn.role === 'user';
            const thinkingOpen = Boolean(expandedThinking[turn.stepIndex]);

            if (isUser) {
              return (
                <div
                  key={`${turn.stepIndex}-${turn.role}`}
                  className="chat-bubble-row user"
                >
                  <div className="chat-bubble user">{turn.text}</div>
                  <div className="chat-meta">
                    {turn.externalSender && <span>{turn.externalSender}</span>}
                    {turn.timestamp && (
                      <span>{formatRelativeTime(turn.timestamp)}</span>
                    )}
                  </div>
                </div>
              );
            }

            return (
              <div
                key={`${turn.stepIndex}-${turn.role}`}
                className="chat-bubble-row assistant"
              >
                <div className="chat-assistant-wrap">
                  <div className="chat-avatar" title={turn.model || 'Antigravity'}>
                    <Sparkles size={14} />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {turn.thinking && (
                      <div style={{ marginBottom: 6 }}>
                        <button
                          type="button"
                          className="pill"
                          style={{ cursor: 'pointer' }}
                          onClick={() =>
                            setExpandedThinking((p) => ({
                              ...p,
                              [turn.stepIndex]: !thinkingOpen,
                            }))
                          }
                        >
                          {thinkingOpen ? (
                            <ChevronDown size={12} />
                          ) : (
                            <ChevronRight size={12} />
                          )}
                          생각 과정
                        </button>
                        {thinkingOpen && (
                          <pre
                            className="code-block"
                            style={{
                              marginTop: 6,
                              maxHeight: 170,
                              fontSize: 11.5,
                            }}
                          >
                            {turn.thinking}
                          </pre>
                        )}
                      </div>
                    )}

                    {turn.text && (
                      <div className="chat-bubble assistant">{turn.text}</div>
                    )}

                    {showTools &&
                      turn.toolCalls &&
                      turn.toolCalls.length > 0 && (
                        <div className="chat-tools">
                          {turn.toolCalls.map((tc, idx) => (
                            <span key={idx} className="pill mono">
                              <Wrench size={10} />
                              {tc.name}
                            </span>
                          ))}
                        </div>
                      )}

                    <div className="chat-meta" style={{ marginTop: 6 }}>
                      <span>{turn.model || 'Antigravity'}</span>
                      {turn.timestamp && (
                        <span>· {formatRelativeTime(turn.timestamp)}</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })
        )}
        {isRunning && (
          <div className="chat-bubble-row assistant">
            <div className="typing-dots" aria-label="응답 생성 중">
              <span />
              <span />
              <span />
            </div>
          </div>
        )}
        <div ref={bottomRef} />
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
