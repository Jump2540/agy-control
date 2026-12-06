import React, { useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  Circle,
  MinusCircle,
  XCircle,
} from 'lucide-react';
import type {
  ConversationLiveTask,
  ConversationTaskStep,
} from '../../shared/types.js';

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
}: {
  liveTask: ConversationLiveTask;
  isRunning?: boolean;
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

  const activeStep =
    steps.find((s) => s.status === 'in_progress') ??
    steps.find((s) => s.status === 'pending') ??
    null;

  if (!hasSteps && !liveTask.focus) {
    return null;
  }

  return (
    <div className="live-task-dock">
      <div
        className={`live-task-card ${isAllDone ? 'is-done' : ''} ${
          failedCount > 0 ? 'is-err' : ''
        } ${isRunning ? 'is-running' : ''}`}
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
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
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
            <span className="live-task-header-text">
              {liveTask.focus ||
                activeStep?.title ||
                (hasSteps ? '작업 진행 단계' : '작업 중')}
            </span>
          </span>

          <span className="live-task-header-right">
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
    </div>
  );
}
