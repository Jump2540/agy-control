import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  BellOff,
  BellRing,
  CheckCheck,
  CheckCircle2,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import { formatRelativeTime } from '../api.js';
import type {
  AppNotificationEntry,
  AppNotificationPermission,
  LiveProgressNotificationPayload,
} from '../notifications.js';
import { triggerHaptic } from '../feedback.js';
import { Modal } from './UiPrimitives.js';

export interface InAppBannerItem extends AppNotificationEntry {
  durationMs: number;
}

function NotifKindIcon({
  kind,
  size = 15,
}: {
  kind: AppNotificationEntry['kind'];
  size?: number;
}) {
  if (kind === 'alert') return <AlertTriangle size={size} />;
  if (kind === 'task') return <CheckCircle2 size={size} />;
  return <Bell size={size} />;
}

function getKindLabel(kind: AppNotificationEntry['kind']): string {
  if (kind === 'alert') return '경고';
  if (kind === 'task') return '작업';
  return '시스템';
}

function InAppBannerCard({
  item,
  onOpen,
  onDismiss,
}: {
  item: InAppBannerItem;
  onOpen: (item: InAppBannerItem) => void;
  onDismiss: (id: string) => void;
}) {
  const [paused, setPaused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({
    x: 0,
    y: 0,
  });
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (paused) return;
    const timer = window.setTimeout(() => {
      onDismiss(item.id);
    }, item.durationMs);
    return () => window.clearTimeout(timer);
  }, [item.id, item.durationMs, paused, onDismiss]);

  const hasTarget = Boolean(item.conversationId || item.tab);

  return (
    <div
      className={`v6-inapp-banner is-${item.kind} ${paused ? 'is-paused' : ''}`}
      role="status"
      aria-live={item.kind === 'alert' ? 'assertive' : 'polite'}
      style={
        dragOffset.x !== 0 || dragOffset.y !== 0 || dragging
          ? {
              transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)`,
              opacity: Math.max(
                0.28,
                1 - (Math.abs(dragOffset.x) + Math.abs(dragOffset.y)) / 140,
              ),
              transition: dragging ? 'none' : undefined,
            }
          : undefined
      }
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onTouchStart={(e) => {
        if (e.touches.length !== 1) return;
        setPaused(true);
        setDragging(true);
        touchStartRef.current = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
        };
      }}
      onTouchMove={(e) => {
        if (!touchStartRef.current || e.touches.length !== 1) return;
        const dx = e.touches[0].clientX - touchStartRef.current.x;
        const dy = Math.min(0, e.touches[0].clientY - touchStartRef.current.y);
        setDragOffset({ x: dx, y: dy });
      }}
      onTouchEnd={() => {
        const shouldDismiss =
          Math.abs(dragOffset.x) > 58 || dragOffset.y < -36;
        touchStartRef.current = null;
        setDragging(false);
        if (shouldDismiss) {
          triggerHaptic('light');
          onDismiss(item.id);
          return;
        }
        setDragOffset({ x: 0, y: 0 });
        setPaused(false);
      }}
      onTouchCancel={() => {
        touchStartRef.current = null;
        setDragging(false);
        setDragOffset({ x: 0, y: 0 });
        setPaused(false);
      }}
    >
      <div
        className="v6-inapp-banner-main"
        onClick={() => {
          if (hasTarget) {
            triggerHaptic('light');
            onOpen(item);
          }
        }}
        style={{ cursor: hasTarget ? 'pointer' : 'default' }}
      >
        <span className={`v6-inapp-icon is-${item.kind}`} aria-hidden="true">
          <NotifKindIcon kind={item.kind} size={15} />
        </span>
        <div className="v6-inapp-copy">
          <div className="v6-inapp-toprow">
            <div className="v6-inapp-meta-left">
              <span className={`v6-inapp-kind is-${item.kind}`}>
                {getKindLabel(item.kind)}
              </span>
              <span className="v6-inapp-time mono">
                {formatRelativeTime(item.timestamp)}
              </span>
            </div>
            <div className="v6-inapp-actions">
              {hasTarget && (
                <button
                  type="button"
                  className="v6-inapp-go-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    triggerHaptic('light');
                    onOpen(item);
                  }}
                >
                  <span>열기</span>
                  <ArrowRight size={11} />
                </button>
              )}
              <button
                type="button"
                className="v6-inapp-close-btn"
                aria-label="배너 닫기"
                onClick={(e) => {
                  e.stopPropagation();
                  onDismiss(item.id);
                }}
              >
                <X size={13} />
              </button>
            </div>
          </div>
          <strong className="v6-inapp-title">{item.title}</strong>
          <div className="v6-inapp-body">{item.body}</div>
        </div>
      </div>
      <div className="v6-inapp-timer-track" aria-hidden="true">
        <div
          className="v6-inapp-timer-fill"
          style={{ animationDuration: `${item.durationMs}ms` }}
        />
      </div>
    </div>
  );
}

export function InAppBannerStack({
  banners,
  onOpenBanner,
  onDismissBanner,
}: {
  banners: InAppBannerItem[];
  onOpenBanner: (item: InAppBannerItem) => void;
  onDismissBanner: (id: string) => void;
}) {
  if (banners.length === 0) return null;
  return (
    <div className="v6-inapp-stack" aria-label="실시간 인앱 알림">
      {banners.slice(0, 2).map((item) => (
        <InAppBannerCard
          key={item.id}
          item={item}
          onOpen={onOpenBanner}
          onDismiss={onDismissBanner}
        />
      ))}
    </div>
  );
}

type FeedFilter = 'all' | 'unread' | 'task' | 'alert';

export function NotificationCenterModal({
  open,
  onClose,
  notifPerm,
  unreadCount,
  notifFeed,
  pinnedEntries,
  onRequestPermission,
  onSendTest,
  onOpenSettings,
  onMarkAllRead,
  onClearRead,
  onClearAll,
  onDeleteEntry,
  onOpenEntry,
  onOpenPinnedConversation,
  onUnpinProgress,
}: {
  open: boolean;
  onClose: () => void;
  notifPerm: AppNotificationPermission;
  unreadCount: number;
  notifFeed: AppNotificationEntry[];
  pinnedEntries: LiveProgressNotificationPayload[];
  onRequestPermission: () => void;
  onSendTest: () => void;
  onOpenSettings: () => void;
  onMarkAllRead: () => void;
  onClearRead: () => void;
  onClearAll: () => void;
  onDeleteEntry: (id: string) => void;
  onOpenEntry: (item: AppNotificationEntry) => void;
  onOpenPinnedConversation: (conversationId: string, title?: string) => void;
  onUnpinProgress: (conversationId: string) => void;
}) {
  const [filter, setFilter] = useState<FeedFilter>('all');

  const counts = useMemo(() => {
    let task = 0;
    let alert = 0;
    for (const it of notifFeed) {
      if (it.kind === 'task') task += 1;
      else if (it.kind === 'alert') alert += 1;
    }
    return {
      all: notifFeed.length,
      unread: unreadCount,
      task,
      alert,
    };
  }, [notifFeed, unreadCount]);

  const filteredFeed = useMemo(() => {
    if (filter === 'unread') return notifFeed.filter((it) => !it.read);
    if (filter === 'task') return notifFeed.filter((it) => it.kind === 'task');
    if (filter === 'alert') return notifFeed.filter((it) => it.kind === 'alert');
    return notifFeed;
  }, [notifFeed, filter]);

  const hasReadItems = useMemo(
    () => notifFeed.some((it) => it.read),
    [notifFeed],
  );

  return (
    <Modal
      open={open}
      title={`알림 센터${unreadCount > 0 ? ` (${unreadCount})` : ''}`}
      onClose={onClose}
    >
      <div className="list-stack" style={{ gap: 12 }}>
        {/* Renewed Status Hero Strip + Quick Controls */}
        <div className="v6-notif-hero">
          <div className="v6-notif-hero-meta">
            <span
              className={`v6-notif-perm-pill ${
                notifPerm === 'granted'
                  ? 'is-ok'
                  : notifPerm === 'denied'
                    ? 'is-err'
                    : 'is-warn'
              }`}
            >
              <span className="v6-notif-perm-dot" aria-hidden="true" />
              {notifPerm === 'granted'
                ? 'OS 푸시 활성'
                : notifPerm === 'denied'
                  ? 'OS 권한 차단'
                  : notifPerm === 'unsupported'
                    ? '인앱 전용'
                    : '권한 요청 전'}
            </span>
            <span className="v6-notif-hero-stat mono">
              안 읽음 {unreadCount} · 고정 {pinnedEntries.length}
            </span>
          </div>
          <div className="v6-notif-status-actions">
            {notifPerm !== 'granted' && notifPerm !== 'unsupported' && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={onRequestPermission}
              >
                허용
              </button>
            )}
            <button type="button" className="btn btn-sm" onClick={onSendTest}>
              테스트
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={onOpenSettings}
              title="알림 상세 설정"
            >
              <SlidersHorizontal size={12} />
              설정
            </button>
          </div>
        </div>

        {/* Active Pinned Live Progress Monitors */}
        {pinnedEntries.length > 0 && (
          <div className="list-stack" style={{ gap: 7 }}>
            <div className="v6-notif-section-head">
              <span className="row" style={{ gap: 6 }}>
                <BellRing size={12} />
                <span>고정된 실시간 진행 ({pinnedEntries.length})</span>
              </span>
            </div>
            {pinnedEntries.map((p) => (
              <div
                key={p.conversationId}
                className="v6-notif-pinned-card"
                style={{ '--live-prog': String(Math.max(0.08, Math.min(1, (p.percent || 0) / 100))) } as React.CSSProperties}
              >
                <div className="v6-notif-pinned-top">
                  <button
                    type="button"
                    className="v6-notif-pinned-link"
                    onClick={() =>
                      onOpenPinnedConversation(p.conversationId, p.title)
                    }
                  >
                    <div className="v6-notif-pinned-title-row">
                      <span
                        className={`v6-notif-live-dot ${p.hasError ? 'is-err' : p.isRunning ? 'is-run' : ''}`}
                        aria-hidden="true"
                      />
                      <strong>{p.title}</strong>
                    </div>
                    <span className="muted">
                      {p.activeStepTitle}
                    </span>
                  </button>
                  <div className="row" style={{ gap: 5, flexShrink: 0 }}>
                    {p.totalCount > 0 && (
                      <span className="v6-notif-pct-pill mono">
                        {p.doneCount}/{p.totalCount} · {p.percent}%
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      title="알림 고정 해제"
                      aria-label="알림 고정 해제"
                      onClick={() => onUnpinProgress(p.conversationId)}
                    >
                      <BellOff size={12} />
                    </button>
                  </div>
                </div>
                <div className="progress-track v6-notif-pinned-track">
                  <div
                    className={`progress-fill ${p.hasError ? 'danger' : p.percent >= 100 && !p.isRunning ? 'success' : ''}`}
                    style={{ width: `${Math.max(5, Math.min(100, p.percent))}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Segmented Filter Chips + Inbox Controls */}
        <div className="v6-notif-controls-wrap">
          <div className="v6-notif-filter-row" role="tablist" aria-label="알림 필터">
            {(
              [
                { id: 'all', label: `전체 ${counts.all}` },
                { id: 'unread', label: `안 읽음 ${counts.unread}` },
                { id: 'task', label: `작업 ${counts.task}` },
                { id: 'alert', label: `경고 ${counts.alert}` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={filter === tab.id}
                className={`v6-notif-filter-chip ${filter === tab.id ? 'active' : ''}`}
                onClick={() => {
                  triggerHaptic('light');
                  setFilter(tab.id);
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {notifFeed.length > 0 && (
            <div className="v6-notif-bulk-row">
              {unreadCount > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={onMarkAllRead}
                >
                  <CheckCheck size={12} />
                  모두 읽음
                </button>
              )}
              {hasReadItems && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={onClearRead}
                >
                  읽은 항목 정리
                </button>
              )}
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={onClearAll}
              >
                <Trash2 size={12} />
                비우기
              </button>
            </div>
          )}
        </div>

        {/* Notification Inbox List */}
        {filteredFeed.length === 0 ? (
          <div className="v6-notif-empty">
            <span className="v6-notif-empty-orb" aria-hidden="true">
              <Bell size={18} />
            </span>
            <strong>
              {notifFeed.length === 0
                ? '도착한 알림이 없습니다'
                : '선택한 필터에 해당하는 알림이 없습니다'}
            </strong>
            <span className="muted" style={{ fontSize: 11.5 }}>
              {notifFeed.length === 0
                ? '에이전트 작업 완료·대기열 전송·계정 경고가 실시간으로 표시됩니다.'
                : '다른 필터 탭을 눌러 전체 알림 내역을 확인하세요.'}
            </span>
          </div>
        ) : (
          <div className="list-stack" style={{ gap: 7, maxHeight: 360, overflowY: 'auto' }}>
            {filteredFeed.map((item, idx) => (
              <div
                key={item.id}
                className={`v6-notif-feed-row v6-notif-feed-card ${item.read ? '' : 'is-unread'} is-${item.kind}`}
                style={{ animationDelay: `${Math.min(idx, 6) * 28}ms` }}
                role="button"
                tabIndex={0}
                onClick={() => onOpenEntry(item)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpenEntry(item);
                  }
                }}
              >
                <span
                  className={`v6-inapp-icon is-${item.kind}`}
                  aria-hidden="true"
                >
                  <NotifKindIcon kind={item.kind} size={14} />
                </span>
                <div className="v6-notif-feed-body">
                  <div className="v6-notif-feed-top">
                    <span className={`v6-inapp-kind is-${item.kind}`}>
                      {getKindLabel(item.kind)}
                    </span>
                    {!item.read && (
                      <span className="v6-notif-unread-dot" aria-label="읽지 않음" />
                    )}
                    <span className="muted mono v6-notif-time">
                      {formatRelativeTime(item.timestamp)}
                    </span>
                  </div>
                  <strong className="v6-notif-feed-title">{item.title}</strong>
                  <div className="v6-notif-feed-msg">{item.body}</div>
                  {(item.conversationId || item.tab) && (
                    <div className="v6-notif-feed-link">
                      <span>
                        {item.conversationId ? '대화 바로 열기' : '해당 탭으로 이동'}
                      </span>
                      <ArrowRight size={11} />
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="v6-notif-del-btn"
                  aria-label="알림 삭제"
                  title="알림 삭제"
                  onClick={(e) => {
                    e.stopPropagation();
                    triggerHaptic('light');
                    onDeleteEntry(item.id);
                  }}
                >
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
