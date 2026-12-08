import React, { useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  Clock,
  Crown,
  Gauge,
  KeyRound,
  Loader2,
  RefreshCw,
  Search,
  Users,
  Zap,
} from 'lucide-react';
import {
  formatQuotaCountdown,
  formatQuotaResetLocal,
  formatQuotaWindowLabel,
} from '../../shared/quota-utils.js';
import type {
  AccountQuotaFreshness,
  AccountQuotaSummaryItem,
  AccountsSystemSnapshot,
  AllAccountsQuotaSummary,
  QuotaFailoverSnapshot,
} from '../../shared/types.js';
import { type AppOrBridge, formatRelativeTime } from '../api.js';
import { ChromeSwitchBanner, useChromeSwitch } from './ChromeSwitchBanner.js';
import { QuotaFailoverCard } from './QuotaFailoverCard.js';
import {
  AccountAvatar,
  IndexBadge,
  QuotaRing,
  SegmentedControl,
  quotaToneForPercent,
} from './UiPrimitives.js';

type QuotaFilterMode = 'all' | 'fetched' | 'live';
type QuotaSortMode =
  | 'five-desc'
  | 'weekly-desc'
  | 'reset-asc'
  | 'fetched-desc'
  | 'name-asc';

function freshnessTag(freshness: AccountQuotaFreshness) {
  switch (freshness) {
    case 'live':
      return (
        <span className="pill pill-success">
          <span className="dot green" /> 실시간
        </span>
      );
    case 'cached':
      return <span className="pill pill-info">스냅샷</span>;
    case 'reset_elapsed':
      return <span className="pill pill-warning">리셋 경과</span>;
    case 'unfetched':
      return <span className="pill">미조회</span>;
  }
}

function sourceKindLabel(kind: AccountQuotaSummaryItem['sourceKind']): string {
  switch (kind) {
    case 'active-local':
      return '현재 사용 중';
    case 'isolated-runtime':
    case 'registered-profile':
      return 'Chrome 등록 계정';
    case 'browser-profile':
      return 'Chrome 프로필';
  }
}

function soonestResetMsForItem(item: AccountQuotaSummaryItem, nowMs: number): number {
  let best = Number.POSITIVE_INFINITY;
  for (const raw of [item.fiveHourResetTime, item.weeklyResetTime]) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > nowMs && ms < best) {
      best = ms;
    }
  }
  return best;
}

export function AllAccountsQuotaPanel({
  app,
  summary,
  accountsSnapshot,
  quotaFailover,
  onQuotaFailoverChange,
  loading,
  refreshing,
  onRefresh,
  onRefreshAccounts,
  onAfterAccountMutation,
  onToast,
}: {
  app: AppOrBridge;
  summary: AllAccountsQuotaSummary | null;
  accountsSnapshot?: AccountsSystemSnapshot | null;
  quotaFailover?: QuotaFailoverSnapshot | null;
  onQuotaFailoverChange?: (next: QuotaFailoverSnapshot) => void;
  loading: boolean;
  refreshing: boolean;
  onRefresh: (force: boolean) => void;
  onRefreshAccounts?: (verifyLive?: boolean) => Promise<void> | void;
  onAfterAccountMutation?: () => Promise<void> | void;
  onToast?: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<QuotaFilterMode>('all');
  const [sortMode, setSortMode] = useState<QuotaSortMode>('five-desc');

  const fsm = accountsSnapshot?.fsm ?? null;
  const noopToast = onToast ?? (() => {});
  const noopRefresh = onRefreshAccounts ?? (() => {});
  const noopMutation = onAfterAccountMutation ?? (async () => {});

  const {
    busyAction,
    runAction,
    startChromeSwitch,
    verifySessionAndUsage,
    launchChromeProfile,
  } = useChromeSwitch({
    app,
    fsm,
    onRefreshSnapshot: noopRefresh,
    onAfterAccountMutation: noopMutation,
    onToast: noopToast,
  });

  // Show Chrome / OAuth accounts only (filter out isolated worker entries if any)
  const items = useMemo(
    () =>
      (summary?.accounts ?? []).filter(
        (item) => item.sourceKind !== 'isolated-runtime',
      ),
    [summary?.accounts],
  );
  const fetchedCount = useMemo(
    () => items.filter((a) => a.freshness !== 'unfetched').length,
    [items],
  );
  const liveCount = useMemo(
    () => items.filter((a) => a.freshness === 'live').length,
    [items],
  );
  const bestItem = useMemo(
    () =>
      items.find((a) => a.key === summary?.bestAccountKey) ??
      items.find((a) => a.freshness !== 'unfetched') ??
      null,
    [items, summary?.bestAccountKey],
  );
  const { soonestItem, soonestTime } = useMemo(() => {
    if (summary?.soonestResetTime) {
      return {
        soonestItem:
          items.find((a) => a.key === summary.soonestResetAccountKey) ?? null,
        soonestTime: summary.soonestResetTime,
      };
    }
    const now = Date.now();
    let bestItemFound: AccountQuotaSummaryItem | null = null;
    let bestTs = Infinity;
    let bestStr: string | null = null;
    for (const acc of items) {
      for (const candidate of [acc.fiveHourResetTime, acc.weeklyResetTime]) {
        if (!candidate) continue;
        const ts = Date.parse(candidate);
        if (Number.isFinite(ts) && ts > now && ts < bestTs) {
          bestTs = ts;
          bestStr = candidate;
          bestItemFound = acc;
        }
      }
    }
    return { soonestItem: bestItemFound, soonestTime: bestStr };
  }, [items, summary?.soonestResetTime, summary?.soonestResetAccountKey]);
  const activeItem = useMemo(
    () => items.find((a) => a.isActive) ?? null,
    [items],
  );

  const visibleItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    const nowMs = Date.now();
    const filtered = items.filter((item) => {
      if (filterMode === 'fetched' && item.freshness === 'unfetched') {
        return false;
      }
      if (filterMode === 'live' && item.freshness !== 'live') {
        return false;
      }
      if (!q) return true;
      return (
        item.alias.toLowerCase().includes(q) ||
        (item.email?.toLowerCase().includes(q) ?? false) ||
        (item.planTier?.toLowerCase().includes(q) ?? false)
      );
    });

    return filtered.slice().sort((a, b) => {
      if (sortMode === 'weekly-desc') {
        const aw = a.weeklyRemainingPercent ?? -1;
        const bw = b.weeklyRemainingPercent ?? -1;
        if (aw !== bw) return bw - aw;
      } else if (sortMode === 'reset-asc') {
        const ar = soonestResetMsForItem(a, nowMs);
        const br = soonestResetMsForItem(b, nowMs);
        if (ar !== br) return ar - br;
      } else if (sortMode === 'fetched-desc') {
        const at = a.fetchedAt ? Date.parse(a.fetchedAt) || 0 : 0;
        const bt = b.fetchedAt ? Date.parse(b.fetchedAt) || 0 : 0;
        if (at !== bt) return bt - at;
      } else if (sortMode === 'name-asc') {
        return (a.email || a.alias).localeCompare(b.email || b.alias);
      }
      const af = a.fiveHourRemainingPercent ?? -1;
      const bf = b.fiveHourRemainingPercent ?? -1;
      if (af !== bf) return bf - af;
      const aw = a.weeklyRemainingPercent ?? -1;
      const bw = b.weeklyRemainingPercent ?? -1;
      if (aw !== bw) return bw - aw;
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return (a.email || a.alias).localeCompare(b.email || b.alias);
    });
  }, [items, search, filterMode, sortMode]);

  if (!summary && loading) {
    return (
      <div className="empty-state">
        모든 계정의 남은 토큰 할당량을 불러오는 중...
      </div>
    );
  }

  return (
    <div className="list-stack" style={{ gap: 12 }}>
      {/* 4-Card Visual KPI Strip */}
      <div className="all-quota-kpi-grid">
        <div className="all-quota-kpi-box">
          <div className="kpi-label">
            <span>확인된 계정</span>
            <span className="kpi-icon-box">
              <Users size={13} />
            </span>
          </div>
          <strong className="mono" style={{ fontSize: 19, fontWeight: 700 }}>
            {fetchedCount} / {items.length}
          </strong>
          <span className="muted" style={{ fontSize: 11 }}>
            실시간 {liveCount}개 · 미조회{' '}
            {Math.max(0, items.length - fetchedCount)}개
          </span>
        </div>

        <div className="all-quota-kpi-box">
          <div className="kpi-label">
            <span>최고 여유 계정</span>
            <span className="kpi-icon-box">
              <Crown size={13} />
            </span>
          </div>
          <strong
            className="line-clamp-1"
            style={{ fontSize: 13.5, marginTop: 2 }}
            title={bestItem?.email ?? bestItem?.alias ?? undefined}
          >
            {bestItem ? bestItem.alias || bestItem.email : '미조회'}
          </strong>
          <span className="muted mono" style={{ fontSize: 11 }}>
            {bestItem
              ? `5h ${bestItem.fiveHourRemainingPercent ?? '-'}% · 주간 ${bestItem.weeklyRemainingPercent ?? '-'}%`
              : '갱신 필요'}
          </span>
        </div>

        <div className="all-quota-kpi-box">
          <div className="kpi-label">
            <span>최단 리셋</span>
            <span className="kpi-icon-box">
              <Clock size={13} />
            </span>
          </div>
          <strong style={{ fontSize: 13.5, marginTop: 2 }}>
            {soonestTime
              ? formatQuotaCountdown(soonestTime)
              : '예정 없음'}
          </strong>
          <span className="muted mono line-clamp-1" style={{ fontSize: 11 }}>
            {soonestItem
              ? soonestItem.email || soonestItem.alias
              : '-'}
          </span>
        </div>

        <div className="all-quota-kpi-box">
          <div className="kpi-label">
            <span>현재 활성</span>
            <span className="kpi-icon-box">
              <Zap size={13} />
            </span>
          </div>
          <strong
            className="line-clamp-1"
            style={{ fontSize: 13.5, marginTop: 2 }}
            title={activeItem?.email ?? activeItem?.alias ?? undefined}
          >
            {activeItem ? activeItem.alias || activeItem.email : '미연결'}
          </strong>
          <span className="muted mono" style={{ fontSize: 11 }}>
            {activeItem && activeItem.freshness !== 'unfetched'
              ? `5h ${activeItem.fiveHourRemainingPercent ?? '-'}% · 주간 ${activeItem.weeklyRemainingPercent ?? '-'}%`
              : '세션 확인 필요'}
          </span>
        </div>
      </div>

      {quotaFailover && onQuotaFailoverChange && onToast && (
        <QuotaFailoverCard
          app={app}
          snapshot={quotaFailover}
          onSnapshotChange={onQuotaFailoverChange}
          onAfterFailover={noopMutation}
          onToast={onToast}
        />
      )}

      {/* Unified Controls Toolbar */}
      <div className="card" style={{ padding: '11px 13px' }}>
        <div className="all-quota-toolbar">
          <div className="all-quota-search">
            <Search size={13} className="muted" />
            <input
              className="input"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="이메일 또는 계정 이름 검색..."
            />
          </div>

          <SegmentedControl
            size="sm"
            value={filterMode}
            onChange={setFilterMode}
            options={[
              { id: 'all', label: '전체', count: items.length },
              { id: 'fetched', label: '확인됨', count: fetchedCount },
              { id: 'live', label: '실시간', count: liveCount },
            ]}
          />

          <select
            className="input all-quota-sort"
            aria-label="정렬 기준"
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value as QuotaSortMode)}
          >
            <option value="five-desc">5시간 잔여량 높은 순</option>
            <option value="weekly-desc">주간 잔여량 높은 순</option>
            <option value="reset-asc">리셋 시간 임박 순</option>
            <option value="fetched-desc">최근 조회 순</option>
            <option value="name-asc">이름 순</option>
          </select>

          <button
            type="button"
            className="btn btn-sm"
            disabled={Boolean(busyAction)}
            onClick={() => void startChromeSwitch('add_oauth')}
          >
            <KeyRound size={12} />
            다른 계정 로그인
          </button>

          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() => onRefresh(true)}
            disabled={refreshing || loading}
          >
            <RefreshCw
              size={12}
              className={refreshing ? 'spin' : undefined}
            />
            {refreshing ? '조회 중...' : '전체 갱신'}
          </button>
        </div>
      </div>

      {/* Inline Chrome Semi-Auto Switch Panel (no screen jump needed!) */}
      <ChromeSwitchBanner
        app={app}
        fsm={fsm}
        busyAction={busyAction}
        runAction={runAction}
        onVerifySession={verifySessionAndUsage}
        onLaunchChrome={launchChromeProfile}
        onRefreshSnapshot={noopRefresh}
        onAfterAccountMutation={noopMutation}
        onToast={noopToast}
      />

      {/* Visual Accounts Grid with Direct Chrome Switching */}
      {visibleItems.length === 0 ? (
        <div className="empty-state">조건에 일치하는 계정이 없습니다.</div>
      ) : (
        <div className="all-quota-grid">
          {visibleItems.map((item, idx) => {
            const fiveTone = quotaToneForPercent(item.fiveHourRemainingPercent);
            const weekTone = quotaToneForPercent(item.weeklyRemainingPercent);
            const isBest =
              item.key === bestItem?.key && item.freshness !== 'unfetched';
            const extraBuckets = (item.buckets ?? []).filter(
              (b) =>
                b.window.toLowerCase() !== '5h' &&
                !b.id.toLowerCase().includes('5h') &&
                b.window.toLowerCase() !== 'weekly' &&
                !b.id.toLowerCase().includes('weekly'),
            );
            const matchedAcc = accountsSnapshot?.accounts.find(
              (a) =>
                a.id === item.accountId ||
                (item.email &&
                  a.email?.toLowerCase() === item.email.toLowerCase()),
            );
            const switchTarget = {
              accountId: item.accountId ?? matchedAcc?.id,
              email: item.email,
              browserProfileId:
                item.browserProfileId ?? matchedAcc?.linkedBrowserProfileId,
            };

            return (
              <div
                key={item.key}
                className={`card all-quota-card ${item.isActive ? 'is-active' : ''} ${
                  isBest ? 'is-best' : ''
                }`}
              >
                <div>
                  <div
                    className="item-title-row"
                    style={{ alignItems: 'center', flexWrap: 'nowrap' }}
                  >
                    <div
                      className="row"
                      style={{
                        gap: 10,
                        minWidth: 0,
                        flex: 1,
                        flexWrap: 'nowrap',
                      }}
                    >
                      <IndexBadge index={idx + 1} active={item.isActive} />
                      <AccountAvatar
                        name={item.email || item.alias}
                        size={36}
                        status={
                          item.freshness === 'live'
                            ? 'online'
                            : item.freshness === 'reset_elapsed'
                              ? 'warn'
                              : item.freshness === 'unfetched'
                                ? 'idle'
                                : 'active'
                        }
                      />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                          <strong className="line-clamp-1" style={{ fontSize: 14 }}>
                            {item.alias}
                          </strong>
                          {item.isActive && (
                            <span className="pill pill-success">사용 중</span>
                          )}
                          {isBest && !item.isActive && (
                            <span className="pill pill-info">
                              <Crown size={10} /> 여유 1위
                            </span>
                          )}
                          {quotaFailover?.recommendedTarget?.key === item.key &&
                            !item.isActive && (
                              <span className="pill pill-success">
                                다음 자동 전환
                              </span>
                            )}
                        </div>
                        <div
                          className="muted mono line-clamp-1"
                          style={{ fontSize: 11, marginTop: 1 }}
                          title={item.email ?? undefined}
                        >
                          {item.email ?? sourceKindLabel(item.sourceKind)}
                          {item.planTier ? ` · ${item.planTier}` : ''}
                        </div>
                      </div>
                    </div>

                    {freshnessTag(item.freshness)}
                  </div>

                  {/* Dual Radial Quota Gauges */}
                  {item.freshness === 'unfetched' ? (
                    <div className="notice" style={{ fontSize: 12, marginTop: 10 }}>
                      <div className="row" style={{ gap: 6 }}>
                        <Gauge size={14} className="muted" />
                        <span>Chrome 전환 후 5시간·주간 한도가 자동 기록됩니다.</span>
                      </div>
                    </div>
                  ) : (
                    <div className="all-quota-rings">
                      <div className="all-quota-ring-tile">
                        <QuotaRing
                          percent={item.fiveHourRemainingPercent}
                          size={46}
                          strokeWidth={4.5}
                          tone={fiveTone}
                        />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 12, fontWeight: 600 }}>
                            5시간 한도
                          </div>
                          <div className="muted line-clamp-1" style={{ fontSize: 11 }}>
                            {item.fiveHourResetElapsed
                              ? '리셋 경과'
                              : item.fiveHourResetTime
                                ? formatQuotaCountdown(item.fiveHourResetTime)
                                : '미정'}
                          </div>
                          {item.fiveHourResetTime && !item.fiveHourResetElapsed && (
                            <div
                              className="muted mono line-clamp-1"
                              style={{ fontSize: 10 }}
                            >
                              {formatQuotaResetLocal(item.fiveHourResetTime)}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="all-quota-ring-tile">
                        <QuotaRing
                          percent={item.weeklyRemainingPercent}
                          size={46}
                          strokeWidth={4.5}
                          tone={weekTone}
                        />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 12, fontWeight: 600 }}>
                            주간 한도
                          </div>
                          <div className="muted line-clamp-1" style={{ fontSize: 11 }}>
                            {item.weeklyResetElapsed
                              ? '리셋 경과'
                              : item.weeklyResetTime
                                ? formatQuotaCountdown(item.weeklyResetTime)
                                : '미정'}
                          </div>
                          {item.weeklyResetTime && !item.weeklyResetElapsed && (
                            <div
                              className="muted mono line-clamp-1"
                              style={{ fontSize: 10 }}
                            >
                              {formatQuotaResetLocal(item.weeklyResetTime)}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Extra Buckets & Model Breakdown */}
                  {(extraBuckets.length > 0 || (item.modelQuotas?.length ?? 0) > 0) && (
                    <div className="all-quota-model-chips">
                      {extraBuckets.map((b) => (
                        <span key={b.id} className="model-mini-chip">
                          <span
                            className={`dot ${
                              b.remainingPercent < 20
                                ? 'red'
                                : b.remainingPercent < 50
                                  ? 'amber'
                                  : 'green'
                            }`}
                          />
                          <span>
                            {formatQuotaWindowLabel(b)} {b.remainingPercent}%
                          </span>
                        </span>
                      ))}
                      {(item.modelQuotas ?? []).slice(0, 6).map((m) => (
                        <span key={m.modelId} className="model-mini-chip">
                          <span
                            className={`dot ${
                              m.remainingPercent === null
                                ? ''
                                : m.remainingPercent < 20
                                  ? 'red'
                                  : m.remainingPercent < 50
                                    ? 'amber'
                                    : 'green'
                            }`}
                          />
                          <span>
                            {m.label}{' '}
                            {m.remainingPercent !== null
                              ? `${m.remainingPercent}%`
                              : '--'}
                          </span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* Inline Switch / Refresh Footer */}
                <div
                  className="item-title-row"
                  style={{
                    marginTop: 12,
                    paddingTop: 9,
                    borderTop: '1px solid var(--border-secondary)',
                    alignItems: 'center',
                  }}
                >
                  <span className="muted" style={{ fontSize: 11 }}>
                    {item.fetchedAt
                      ? `${formatRelativeTime(item.fetchedAt)} · ${sourceKindLabel(item.sourceKind)}`
                      : sourceKindLabel(item.sourceKind)}
                  </span>
                  <div className="row" style={{ gap: 6 }}>
                    {item.isActive ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={refreshing}
                        onClick={() => onRefresh(true)}
                      >
                        <RefreshCw
                          size={11}
                          className={refreshing ? 'spin' : undefined}
                        />
                        갱신
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={Boolean(busyAction)}
                        onClick={() =>
                          void startChromeSwitch('switch', switchTarget)
                        }
                      >
                        {busyAction ===
                        `switch-switch-${switchTarget.accountId ?? switchTarget.email ?? 'chrome'}` ? (
                          <Loader2 size={11} className="spin" />
                        ) : (
                          <ArrowRightLeft size={11} />
                        )}
                        {busyAction ===
                        `switch-switch-${switchTarget.accountId ?? switchTarget.email ?? 'chrome'}`
                          ? '전환 중...'
                          : 'Chrome 전환'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
