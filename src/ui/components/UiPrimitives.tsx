import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Check, CheckCircle2, ChevronDown, Copy, Info, X } from 'lucide-react';
import { AGY_CONTROL_ARCH_PATH_32 } from '../../shared/brand.js';
import { triggerHaptic } from '../feedback.js';

export function BrandGlyph({
  size = 16,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 32 32"
      width={size}
      height={size}
      fill="currentColor"
      className={className}
      aria-hidden="true"
    >
      <path d={AGY_CONTROL_ARCH_PATH_32} />
    </svg>
  );
}

/**
 * Editorial monochrome header shared across all screens, matching TECO APK hierarchy.
 */
export function TecoPageHeader({
  kicker,
  title,
  subtitle,
  actions,
}: {
  kicker: string;
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="page-header" style={{ marginBottom: 0 }}>
      <div className="teco-header-copy">
        <div className="teco-kicker">{kicker}</div>
        <h1 className="page-title">{title}</h1>
        {subtitle && <p className="page-subtitle">{subtitle}</p>}
      </div>
      {actions && <div className="row teco-header-actions">{actions}</div>}
    </div>
  );
}

/**
 * Zero-padded monospace index square (01, 02, ...) mirroring TECO session/task rows.
 */
export function IndexBadge({
  index,
  active,
}: {
  index: number;
  active?: boolean;
}) {
  const label = String(index).padStart(2, '0');
  return (
    <span className={`teco-idx-badge mono ${active ? 'is-active' : ''}`} aria-hidden="true">
      {label}
    </span>
  );
}

export interface ToastState {
  id: number;
  kind: 'info' | 'success' | 'error';
  message: string;
}

export function Toast({
  toast,
  onClose,
}: {
  toast: ToastState | null;
  onClose: () => void;
}) {
  const [dragX, setDragX] = React.useState(0);
  const [dragging, setDragging] = React.useState(false);
  const startXRef = React.useRef<number | null>(null);

  useEffect(() => {
    setDragX(0);
    setDragging(false);
    startXRef.current = null;
  }, [toast?.id]);

  if (!toast) return null;
  const Icon =
    toast.kind === 'success'
      ? CheckCircle2
      : toast.kind === 'error'
        ? AlertCircle
        : Info;
  return (
    <div
      key={toast.id}
      className={`toast-banner ${toast.kind}`}
      role={toast.kind === 'error' ? 'alert' : 'status'}
      style={
        dragX !== 0 || dragging
          ? {
              transform: `translate3d(${dragX}px, 0, 0)`,
              opacity: Math.max(0.25, 1 - Math.abs(dragX) / 140),
              transition: dragging ? 'none' : undefined,
            }
          : undefined
      }
      onTouchStart={(e) => {
        if (e.touches.length === 1) {
          startXRef.current = e.touches[0].clientX;
          setDragging(true);
        }
      }}
      onTouchMove={(e) => {
        if (startXRef.current !== null && e.touches.length === 1) {
          setDragX(e.touches[0].clientX - startXRef.current);
        }
      }}
      onTouchEnd={() => {
        setDragging(false);
        if (Math.abs(dragX) > 54) {
          triggerHaptic('light');
          onClose();
        } else {
          setDragX(0);
        }
        startXRef.current = null;
      }}
      onTouchCancel={() => {
        setDragging(false);
        setDragX(0);
        startXRef.current = null;
      }}
    >
      <span className="toast-icon" aria-hidden="true">
        <Icon size={16} />
      </span>
      <span className="toast-msg">{toast.message}</span>
      <button
        type="button"
        className="toast-close-btn"
        onClick={onClose}
        aria-label="닫기"
      >
        <X size={13} />
      </button>
      <div className="toast-timer-bar" aria-hidden="true" />
    </div>
  );
}

export function Modal({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const [sheetDragY, setSheetDragY] = useState(0);
  const sheetStartYRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open || typeof window === 'undefined') {
      setSheetDragY(0);
      sheetStartYRef.current = null;
      return;
    }
    const win = window as unknown as {
      __agyCloseActiveOverlay?: (() => boolean) | null;
    };
    const prevOverlay = win.__agyCloseActiveOverlay;
    const closeSelf = () => {
      onClose();
      return true;
    };
    win.__agyCloseActiveOverlay = closeSelf;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (win.__agyCloseActiveOverlay === closeSelf) {
        win.__agyCloseActiveOverlay = prevOverlay ?? null;
      }
    };
  }, [open, onClose]);

  if (!open || typeof document === 'undefined') return null;
  const dragDismissProgress = Math.min(1, sheetDragY / 260);
  return createPortal(
    <div
      className="modal-backdrop"
      style={
        sheetDragY > 0
          ? { opacity: Math.max(0.2, 1 - dragDismissProgress * 0.75) }
          : undefined
      }
      onClick={onClose}
      role="dialog"
      aria-modal="true"
    >
      <div
        className="modal-panel"
        style={
          sheetDragY !== 0
            ? {
                transform: `translate3d(0, ${sheetDragY}px, 0)`,
                transition: 'none',
              }
            : {
                transition: 'transform 260ms var(--ease-spring)',
              }
        }
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="modal-sheet-drag-zone"
          onTouchStart={(e) => {
            if (window.innerWidth > 600 || e.touches.length !== 1) return;
            sheetStartYRef.current = e.touches[0].clientY;
          }}
          onTouchMove={(e) => {
            if (sheetStartYRef.current === null || e.touches.length !== 1) return;
            const dy = e.touches[0].clientY - sheetStartYRef.current;
            if (dy > 0) {
              setSheetDragY(dy);
            } else {
              // Subtle rubber-band resistance upward
              setSheetDragY(Math.round(dy * 0.14));
            }
          }}
          onTouchEnd={() => {
            const dy = sheetDragY;
            sheetStartYRef.current = null;
            if (dy >= 76) {
              triggerHaptic('light');
              setSheetDragY(0);
              onClose();
            } else {
              setSheetDragY(0);
            }
          }}
          onTouchCancel={() => {
            sheetStartYRef.current = null;
            setSheetDragY(0);
          }}
        >
          <div className="modal-sheet-handle" aria-hidden="true" />
          <div className="modal-header">
            <strong>{title}</strong>
            <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="창 닫기">
              <X size={15} />
            </button>
          </div>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function ToggleSwitch({
  checked,
  disabled,
  label,
  hint,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  hint?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className={`v6-switch-row ${disabled ? 'is-disabled' : ''}`}>
      <span className="v6-switch-copy">
        <span className="v6-switch-label">{label}</span>
        {hint && <span className="v6-switch-hint">{hint}</span>}
      </span>
      <span className="v6-switch-control">
        <input
          type="checkbox"
          className="v6-switch-input"
          checked={checked}
          disabled={disabled}
          onChange={(e) => {
            triggerHaptic('light');
            onChange(e.target.checked);
          }}
        />
        <span className="v6-switch-track" aria-hidden="true">
          <span className="v6-switch-thumb" />
        </span>
      </span>
    </label>
  );
}

interface ErrorBoundaryProps {
  resetKey?: string;
  onGoHome?: () => void;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class TabErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="card v6-error-fallback" role="alert">
          <strong>화면 표시 중 오류가 발생했습니다</strong>
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            {this.state.error.message || '일시적인 데이터 형식 불일치로 화면을 복구했습니다.'}
          </p>
          <div className="row" style={{ gap: 8, marginTop: 4 }}>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => this.setState({ error: null })}
            >
              다시 시도
            </button>
            {this.props.onGoHome && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  this.setState({ error: null });
                  this.props.onGoHome?.();
                }}
              >
                홈으로 이동
              </button>
            )}
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export type QuotaTone = 'ok' | 'warn' | 'danger' | 'muted';

export function quotaToneForPercent(pct: number | null | undefined): QuotaTone {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return 'muted';
  if (pct < 20) return 'danger';
  if (pct < 50) return 'warn';
  return 'ok';
}

/**
 * Circular SVG gauge displaying remaining percentage without bulky text walls.
 */
export function QuotaRing({
  percent,
  size = 54,
  strokeWidth = 5,
  tone,
  centerText,
}: {
  percent: number | null;
  size?: number;
  strokeWidth?: number;
  tone?: QuotaTone;
  centerText?: string;
}) {
  const safePct =
    percent !== null && Number.isFinite(percent)
      ? Math.max(0, Math.min(100, percent))
      : 0;
  const resolvedTone = tone ?? quotaToneForPercent(percent);
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset =
    percent === null
      ? circumference
      : circumference - (safePct / 100) * circumference;

  const strokeColor =
    resolvedTone === 'danger'
      ? 'var(--fg-danger)'
      : resolvedTone === 'warn'
        ? 'var(--fg-warning)'
        : resolvedTone === 'ok'
          ? 'var(--fg-success)'
          : 'var(--fg-tertiary)';

  const text =
    centerText ??
    (percent === null ? '--' : `${Math.round(safePct)}%`);

  return (
    <div
      className={`quota-ring-wrap tone-${resolvedTone}`}
      style={{ width: size, height: size }}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="quota-ring-svg"
        aria-hidden="true"
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--ring-track)"
          strokeWidth={strokeWidth}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={strokeColor}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
          className="quota-ring-arc"
        />
      </svg>
      <span
        className={`quota-ring-center mono tone-${resolvedTone}`}
        style={{ fontSize: size <= 42 ? 10.5 : size <= 58 ? 12.5 : 15 }}
      >
        {text}
      </span>
    </div>
  );
}

const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #272727, #0f0f0f)',
  'linear-gradient(135deg, #3f3f3f, #1c1c1c)',
  'linear-gradient(135deg, #525252, #262626)',
  'linear-gradient(135deg, #303030, #141414)',
  'linear-gradient(135deg, #474747, #1f1f1f)',
  'linear-gradient(135deg, #5a5a5a, #2c2c2c)',
];

function computeInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return 'AG';
  const beforeAt = clean.split('@')[0] || clean;
  const parts = beforeAt.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
  }
  return beforeAt.slice(0, 2).toUpperCase();
}

function pickAvatarGradient(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return AVATAR_GRADIENTS[hash % AVATAR_GRADIENTS.length];
}

export function AccountAvatar({
  name,
  size = 34,
  status,
}: {
  name: string;
  size?: number;
  status?: 'active' | 'online' | 'warn' | 'danger' | 'idle';
}) {
  return (
    <span
      className="account-avatar"
      style={{
        width: size,
        height: size,
        fontSize: Math.max(10, Math.round(size * 0.36)),
        background: pickAvatarGradient(name || 'AGY'),
      }}
      aria-hidden="true"
    >
      <span>{computeInitials(name)}</span>
      {status && <span className={`account-avatar-dot status-${status}`} />}
    </span>
  );
}

/**
 * Compact disclosure pill for technical rules, architectural notes, or setup help.
 */
export function InfoDisclosure({
  label,
  badge,
  defaultOpen = false,
  children,
}: {
  label: string;
  badge?: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="info-disclosure">
      <button
        type="button"
        className={`info-disclosure-btn ${open ? 'open' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        <Info size={12} />
        <span>{label}</span>
        {badge && <span className="pill mono">{badge}</span>}
        <ChevronDown
          size={13}
          className={`live-task-chevron ${open ? 'rotated' : ''}`}
        />
      </button>
      <div className={`live-task-collapse ${open ? 'open' : ''}`} aria-hidden={!open}>
        <div className="live-task-collapse-inner">
          <div className="info-disclosure-body">{children}</div>
        </div>
      </div>
    </div>
  );
}

/**
 * Clean single-line copyable field with truncation instead of wrapping multi-line path/URL dumps.
 */
export function CopyField({
  label,
  value,
  copyValue,
  mono = true,
  icon,
  actionSlot,
}: {
  label?: string;
  value: string;
  copyValue?: string;
  mono?: boolean;
  icon?: React.ReactNode;
  actionSlot?: React.ReactNode;
}) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(copyValue ?? value);
      triggerHaptic('success');
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      triggerHaptic('error');
    }
  }

  return (
    <div className={`copy-field ${copied ? 'copied' : ''}`} title={value}>
      {icon && <span className="copy-field-icon">{icon}</span>}
      {label && <span className="copy-field-label">{label}</span>}
      <span className={`copy-field-value ${mono ? 'mono' : ''}`}>{value}</span>
      {actionSlot}
      {copied && <span className="copy-copied-badge">복사됨</span>}
      <button
        type="button"
        className="icon-btn icon-btn-xs"
        onClick={() => void handleCopy()}
        title="복사"
        aria-label={`${label ?? value} 복사`}
      >
        {copied ? (
          <Check size={12} style={{ color: 'var(--fg-success)' }} />
        ) : (
          <Copy size={12} />
        )}
      </button>
    </div>
  );
}

export function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  size = 'md',
  fullWidth = false,
}: {
  value: T;
  onChange: (next: T) => void;
  options: Array<{
    id: T;
    label: string;
    count?: number | string;
    icon?: React.ReactNode;
  }>;
  size?: 'sm' | 'md';
  fullWidth?: boolean;
}) {
  return (
    <div
      className={`seg-control ${size === 'sm' ? 'seg-sm' : ''} ${fullWidth ? 'seg-full' : ''}`}
      role="tablist"
    >
      {options.map((opt) => {
        const active = opt.id === value;
        return (
          <button
            key={opt.id}
            type="button"
            role="tab"
            aria-selected={active}
            className={`seg-btn ${active ? 'active' : ''}`}
            onClick={() => onChange(opt.id)}
          >
            {opt.icon}
            <span>{opt.label}</span>
            {opt.count !== undefined && (
              <span className="seg-count">{opt.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
