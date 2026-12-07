import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  BellOff,
  BellRing,
  CheckCircle2,
  ChevronDown,
  ChevronsUpDown,
  Circle,
  MinusCircle,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ConversationLiveTask,
  ConversationTaskStep,
} from '../../shared/types.js';
import { triggerHaptic } from '../feedback.js';

export function useLongPressHandlers(
  onLongPress: () => void,
  enabled = true,
) {
  const timerRef = useRef<number | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const triggeredRef = useRef(false);
  const triggeredAtRef = useRef(0);

  const clearTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  useEffect(() => () => clearTimer(), []);

  return {
    onTouchStart: (e: React.TouchEvent) => {
      if (!enabled || e.touches.length !== 1) return;
      const touch = e.touches[0];
      triggeredRef.current = false;
      triggeredAtRef.current = 0;
      startPosRef.current = { x: touch.clientX, y: touch.clientY };
      clearTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        triggeredRef.current = true;
        triggeredAtRef.current = Date.now();
        triggerHaptic('medium');
        onLongPress();
      }, 450);
    },
    onTouchMove: (e: React.TouchEvent) => {
      if (timerRef.current === null || !startPosRef.current || e.touches.length !== 1) {
        return;
      }
      const touch = e.touches[0];
      const dx = touch.clientX - startPosRef.current.x;
      const dy = touch.clientY - startPosRef.current.y;
      // Allow slight finger wobble (~18px radius) on high-DPI mobile screens
      if (dx * dx + dy * dy > 324) {
        clearTimer();
      }
    },
    onTouchEnd: (e: React.TouchEvent) => {
      clearTimer();
      if (triggeredRef.current) {
        // Prevent browser from dispatching a trailing synthetic click on the newly mounted backdrop
        if (e.cancelable) e.preventDefault();
      }
    },
    onTouchCancel: () => {
      clearTimer();
      // Only reset triggered flag if menu didn't already open
      if (!triggeredAtRef.current || Date.now() - triggeredAtRef.current > 800) {
        triggeredRef.current = false;
      }
    },
    onContextMenu: (e: React.MouseEvent) => {
      if (!enabled) return;
      e.preventDefault();
      e.stopPropagation();
      clearTimer();
      if (triggeredAtRef.current && Date.now() - triggeredAtRef.current < 900) {
        return;
      }
      triggeredRef.current = true;
      triggeredAtRef.current = Date.now();
      triggerHaptic('light');
      onLongPress();
    },
    consumeTriggered: () => {
      if (!triggeredRef.current) return false;
      triggeredRef.current = false;
      return true;
    },
  };
}

export function ProgressPinContextMenu({
  open,
  title,
  subtitle,
  isPinned,
  hasExpandToggle,
  expanded,
  onToggleExpand,
  onTogglePin,
  onClose,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  isPinned: boolean;
  hasExpandToggle?: boolean;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onTogglePin: () => void;
  onClose: () => void;
}) {
  const openedAtRef = useRef(0);
  const backdropDownRef = useRef(false);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    openedAtRef.current = Date.now();
    backdropDownRef.current = false;
    const win = window as unknown as {
      __agyCloseActiveOverlay?: (() => boolean) | null;
    };
    const prev = win.__agyCloseActiveOverlay;
    const closeSelf = () => {
      onClose();
      return true;
    };
    win.__agyCloseActiveOverlay = closeSelf;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (win.__agyCloseActiveOverlay === closeSelf) {
        win.__agyCloseActiveOverlay = prev ?? null;
      }
    };
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="live-task-menu-backdrop"
      role="presentation"
      onPointerDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) {
          backdropDownRef.current = true;
        }
      }}
      onTouchStart={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) {
          backdropDownRef.current = true;
        }
      }}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) {
          backdropDownRef.current = true;
        }
      }}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target !== e.currentTarget) return;
        // Close immediately on any deliberate outside tap/click (only ignore trailing finger-lift ghost click)
        if (!backdropDownRef.current && Date.now() - openedAtRef.current < 650) {
          return;
        }
        backdropDownRef.current = false;
        onClose();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div
        className="live-task-context-menu"
        role="menu"
        aria-label="진행상황 작업 메뉴"
        onPointerDown={(e) => e.stopPropagation()}
        onTouchStart={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="live-task-context-head">
          <div className="live-task-context-head-row">
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="live-task-context-title">{title}</div>
              {subtitle && (
                <div className="live-task-context-sub mono">{subtitle}</div>
              )}
            </div>
            <button
              type="button"
              className="live-task-context-close"
              onClick={(e) => {
                e.stopPropagation();
                onClose();
              }}
              aria-label="메뉴 닫기"
              title="닫기"
            >
              <X size={14} />
            </button>
          </div>
        </div>
        <button
          type="button"
          className={`live-task-context-item ${isPinned ? 'is-pinned' : ''}`}
          role="menuitem"
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin();
            onClose();
          }}
        >
          {isPinned ? <BellOff size={15} /> : <BellRing size={15} />}
          <span className="live-task-context-item-text">
            <strong>{isPinned ? '알림에서 해제' : '알림에 표시'}</strong>
            <small>
              {isPinned
                ? '상단바에 고정된 진행상황 알림을 끕니다'
                : '진행 단계를 상단 알림에 실시간 고정합니다'}
            </small>
          </span>
        </button>
        {hasExpandToggle && onToggleExpand && (
          <button
            type="button"
            className="live-task-context-item"
            role="menuitem"
            onClick={(e) => {
              e.stopPropagation();
              onToggleExpand();
              onClose();
            }}
          >
            <ChevronsUpDown size={15} />
            <span className="live-task-context-item-text">
              <strong>{expanded ? '단계 목록 접기' : '단계 목록 펼치기'}</strong>
              <small>체크리스트 상세 보기 전환</small>
            </span>
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}

function SixDotGripIcon({ active }: { active?: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
      className={active ? 'live-task-grip active' : 'live-task-grip'}
    >
      <circle cx="4.5" cy="3" r="1.15" fill="currentColor" />
      <circle cx="9.5" cy="3" r="1.15" fill="currentColor" />
      <circle cx="4.5" cy="7" r="1.15" fill="currentColor" />
      <circle cx="9.5" cy="7" r="1.15" fill="currentColor" />
      <circle cx="4.5" cy="11" r="1.15" fill="currentColor" />
      <circle cx="9.5" cy="11" r="1.15" fill="currentColor" />
    </svg>
  );
}

function StepIcon({ status }: { status: ConversationTaskStep['status'] }) {
  if (status === 'in_progress') {
    return <SixDotGripIcon active />;
  }
  if (status === 'done') {
    return <CheckCircle2 size={14} className="live-task-icon done" />;
  }
  if (status === 'failed') {
    return <XCircle size={14} className="live-task-icon failed" />;
  }
  if (status === 'skipped') {
    return <MinusCircle size={14} className="live-task-icon skipped" />;
  }
  return <Circle size={14} className="live-task-icon pending" />;
}

export function LiveTaskCard({
  liveTask,
  isRunning,
  isPinnedToNotif,
  onTogglePinToNotif,
}: {
  liveTask: ConversationLiveTask;
  isRunning?: boolean;
  isPinnedToNotif?: boolean;
  onTogglePinToNotif?: () => void;
}) {
  const steps = liveTask.steps ?? [];
  const hasSteps = steps.length > 0;
  const doneCount = steps.filter(
    (s) => s.status === 'done' || s.status === 'skipped',
  ).length;
  const failedCount = steps.filter((s) => s.status === 'failed').length;
  const isAllDone = hasSteps && doneCount === steps.length && !isRunning && failedCount === 0;
  const pct = hasSteps
    ? Math.round((doneCount / steps.length) * 100)
    : isRunning
      ? 36
      : 100;

  const [expanded, setExpanded] = useState(() => {
    if (typeof window !== 'undefined' && window.innerWidth <= 640) return false;
    return !isAllDone;
  });
  const [menuOpen, setMenuOpen] = useState(false);

  const canPin = Boolean(onTogglePinToNotif);
  const longPress = useLongPressHandlers(() => {
    if (canPin) setMenuOpen(true);
  }, canPin);

  const activeStep =
    steps.find((s) => s.status === 'in_progress') ??
    steps.find((s) => s.status === 'pending') ??
    null;

  if (!hasSteps && !liveTask.focus) {
    return null;
  }

  const headline =
    liveTask.focus ||
    activeStep?.title ||
    (hasSteps ? '작업 진행 단계' : '작업 중');

  return (
    <div className="live-task-dock">
      <div
        className={`live-task-card ${isAllDone ? 'is-done' : ''} ${
          failedCount > 0 ? 'is-err' : ''
        } ${isRunning ? 'is-running' : ''} ${
          isPinnedToNotif ? 'is-pinned' : ''
        }`}
        style={{ '--live-prog': String(Math.max(0.08, Math.min(1, pct / 100))) } as React.CSSProperties}
        onTouchStart={longPress.onTouchStart}
        onTouchMove={longPress.onTouchMove}
        onTouchEnd={longPress.onTouchEnd}
        onTouchCancel={longPress.onTouchCancel}
        onContextMenu={longPress.onContextMenu}
      >
        <div className="live-task-meter" aria-hidden="true">
          <div
            className="live-task-meter-fill"
            style={{ width: `${Math.max(4, Math.min(100, pct))}%` }}
          />
        </div>

        {/* Compact Header / Toggle */}
        <button
          type="button"
          className="live-task-header"
          onClick={(e) => {
            if (longPress.consumeTriggered() || menuOpen) {
              e.preventDefault();
              e.stopPropagation();
              return;
            }
            setExpanded((v) => !v);
          }}
          aria-expanded={expanded}
          title={canPin ? '탭: 단계 펼치기 · 길게 누르기: 알림에 표시' : undefined}
        >
          <span className="live-task-header-left">
            {isRunning ? (
              <SixDotGripIcon active />
            ) : failedCount > 0 ? (
              <XCircle size={14} className="live-task-icon failed" />
            ) : isAllDone ? (
              <CheckCircle2 size={14} className="live-task-icon done" />
            ) : (
              <SixDotGripIcon />
            )}
            <span className="live-task-header-text">{headline}</span>
          </span>

          <span className="live-task-header-right">
            {isPinnedToNotif && (
              <span
                className="live-task-pinned-badge"
                title="알림창에 진행상황 표시 중 (길게 눌러 해제)"
              >
                <BellRing size={10} />
                <span>알림</span>
              </span>
            )}
            {hasSteps && (
              <span className="live-task-pct mono">
                {doneCount}/{steps.length} · {pct}%
              </span>
            )}
            {hasSteps && (
              <ChevronDown
                size={14}
                className={`muted live-task-chevron ${expanded ? 'rotated' : ''}`}
              />
            )}
          </span>
        </button>

        {/* Smooth CSS-Grid Collapsible Step Checklist Body */}
        {hasSteps && (
          <div
            className={`live-task-collapse ${expanded ? 'open' : ''}`}
            aria-hidden={!expanded}
          >
            <div className="live-task-collapse-inner">
              <div className="live-task-list">
                {steps.map((step, idx) => (
                  <div
                    key={`${idx}-${step.title}`}
                    className={`live-task-row live-task-row-${step.status}`}
                  >
                    <span className="live-task-step-glyph">
                      <StepIcon status={step.status} />
                    </span>
                    <span className="live-task-step-title">{step.title}</span>
                    {step.status === 'in_progress' && (
                      <span className="live-task-step-badge">진행 중</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {canPin && onTogglePinToNotif && (
        <ProgressPinContextMenu
          open={menuOpen}
          title={headline}
          subtitle={hasSteps ? `${doneCount}/${steps.length} · ${pct}%` : undefined}
          isPinned={Boolean(isPinnedToNotif)}
          hasExpandToggle={hasSteps}
          expanded={expanded}
          onToggleExpand={() => setExpanded((v) => !v)}
          onTogglePin={onTogglePinToNotif}
          onClose={() => setMenuOpen(false)}
        />
      )}
    </div>
  );
}
