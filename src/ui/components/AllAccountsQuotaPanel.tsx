import React, { useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  Clock,
  Crown,
  Gauge,
  RefreshCw,
  Search,
  Sparkles,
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
  AllAccountsQuotaSummary,
} from '../../shared/types.js';
import { formatRelativeTime } from '../api.js';

type QuotaFilterMode = 'all' | 'fetched' | 'live';
type QuotaSortMode =
  | 'five-desc'
  | 'weekly-desc'
  | 'reset-asc'
  | 'fetched-desc'
  | 'name-asc';

function severityClass(pct: number | null): 'ok' | 'warn' | 'danger' | 'muted' {
  if (pct === null) return 'muted';
  if (pct < 20) return 'danger';
  if (pct < 50) return 'warn';
  return 'ok';
}

function barClass(sev: 'ok' | 'warn' | 'danger' | 'muted'): string {
  if (sev === 'danger') return 'progress-fill danger';
  if (sev === 'warn') return 'progress-fill warn';
  if (sev === 'ok') return 'progress-fill success';
  return 'progress-fill';
}

function freshnessBadge(freshness: AccountQuotaFreshness) {
  switch (freshness) {
    case 'live':
      return <span className="pill pill-success">실시간</span>;
    case 'cached':
      return <span className="pill pill-info">저장된 스냅샷</span>;
    case 'reset_elapsed':
      return <span className="pill pill-warning">리셋 경과 · 재조회 권장</span>;
    case 'unfetched':
      return <span className="pill">미조회</span>;
  }
}

function sourceKindLabel(kind: AccountQuotaSummaryItem['sourceKind']): string {
  switch (kind) {
    case 'active-local':
      return '활성 세션';
    case 'isolated-runtime':
      return '독립 런타임';
    case 'registered-profile':
      return '등록 계정';
    case 'browser-profile':
      return '감지된 브라우저';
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
  summary,
  loading,
  refreshing,
  switchingRuntimeId,
  onRefresh,
  onSwitchRuntime,
  onOpenAccountsTab,
}: {
  summary: AllAccountsQuotaSummary | null;
  loading: boolean;
  refreshing: boolean;
  switchingRuntimeId?: string | null;
  onRefresh: (force: boolean) => void;
  onSwitchRuntime?: (runtimeId: string) => Promise<void> | void;
  onOpenAccountsTab?: () => void;
}) {
  const [search, setSearch] = useState('');
  const [filterMode, setFilterMode] = useState<QuotaFilterMode>('all');
  const [sortMode, setSortMode] = useState<QuotaSortMode>('five-desc');

  const items = summary?.accounts ?? [];
  const bestItem = useMemo(
    () => items.find((a) => a.key === summary?.bestAccountKey) ?? null,
    [items, summary?.bestAccountKey],
  );
  const soonestResetItem = useMemo(
    () => items.find((a) => a.key === summary?.soonestResetAccountKey) ?? null,
    [items, summary?.soonestResetAccountKey],
  );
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
        모든 계정의 남은 토큰 할당량을 집계하는 중...
      </div>
    );
  }

  return (
    <div className="list-stack" style={{ gap: 12 }}>
      {/* Unified Header Card */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row" style={{ gap: 8 }}>
            <Users size={16} />
            <strong>모든 계정 토큰 잔여량 한눈에 보기</strong>
            <span className="pill pill-info mono">
              확인 {summary?.fetchedAccountsCount ?? 0} / 전체{' '}
              {summary?.totalAccounts ?? 0}
            </span>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {summary?.generatedAt && (
              <span className="muted" style={{ fontSize: 11 }}>
                집계: {formatRelativeTime(summary.generatedAt)}
              </span>
            )}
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
              {refreshing ? '전체 조회 중...' : '전체 실시간 갱신'}
            </button>
          </div>
        </div>

        <p className="muted" style={{ fontSize: 12, margin: '0 0 12px' }}>
          현재 활성 계정과 연결된 독립 런타임은 실시간(agy usage)으로 동시 조회하고,
          이전에 로그인·전환했던 계정은 마지막 잔여량과 리셋 카운트다운을 한 화면에 보존합니다.
        </p>

        {/* 4-Card Summary Strip */}
        <div className="all-quota-kpi-grid">
          <div className="all-quota-kpi-box">
            <span className="muted" style={{ fontSize: 11 }}>
              확인된 계정 / 전체
            </span>
            <strong className="mono" style={{ fontSize: 18 }}>
              {summary?.fetchedAccountsCount ?? 0} / {summary?.totalAccounts ?? 0}
            </strong>
            <span className="muted" style={{ fontSize: 11 }}>
              실시간 {summary?.liveAccountsCount ?? 0}개 · 미조회{' '}
              {Math.max(
                0,
                (summary?.totalAccounts ?? 0) -
                  (summary?.fetchedAccountsCount ?? 0),
              )}
              개
            </span>
          </div>

          <div className="all-quota-kpi-box">
            <span className="row muted" style={{ fontSize: 11, gap: 4 }}>
              <Crown size={11} /> 가장 여유 있는 계정
            </span>
            <strong
              className="mono"
              style={{
                fontSize: 13,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={bestItem?.email ?? bestItem?.alias ?? undefined}
            >
              {bestItem ? bestItem.email || bestItem.alias : '미조회'}
            </strong>
            <span className="muted mono" style={{ fontSize: 11 }}>
              {bestItem
                ? `5h ${bestItem.fiveHourRemainingPercent ?? '-'}% · 주간 ${bestItem.weeklyRemainingPercent ?? '-'}%`
                : '갱신 필요'}
            </span>
          </div>

          <div className="all-quota-kpi-box">
            <span className="row muted" style={{ fontSize: 11, gap: 4 }}>
              <Clock size={11} /> 가장 빠른 리셋
            </span>
            <strong style={{ fontSize: 13 }}>
              {summary?.soonestResetTime
                ? formatQuotaCountdown(summary.soonestResetTime)
                : '예정 없음'}
            </strong>
            <span
              className="muted mono"
              style={{
                fontSize: 11,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {soonestResetItem
                ? soonestResetItem.email || soonestResetItem.alias
                : '-'}
            </span>
          </div>

          <div className="all-quota-kpi-box">
            <span className="row muted" style={{ fontSize: 11, gap: 4 }}>
              <Zap size={11} /> 현재 활성 계정
            </span>
            <strong
              className="mono"
              style={{
                fontSize: 13,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={activeItem?.email ?? activeItem?.alias ?? undefined}
            >
              {activeItem ? activeItem.email || activeItem.alias : '미연결'}
            </strong>
            <span className="muted mono" style={{ fontSize: 11 }}>
              {activeItem && activeItem.freshness !== 'unfetched'
                ? `5h ${activeItem.fiveHourRemainingPercent ?? '-'}% · 주간 ${activeItem.weeklyRemainingPercent ?? '-'}%`
                : '세션 확인 필요'}
            </span>
          </div>
        </div>
      </div>

      {/* Filter & Sort Toolbar */}
      <div className="all-quota-toolbar">
        <div className="all-quota-search">
          <Search size={13} className="muted" />
          <input
            className="input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="이메일 또는 계정 별칭 검색..."
          />
        </div>

        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`subtab ${filterMode === 'all' ? 'active' : ''}`}
            onClick={() => setFilterMode('all')}
          >
            전체 ({items.length})
          </button>
          <button
            type="button"
            className={`subtab ${filterMode === 'fetched' ? 'active' : ''}`}
            onClick={() => setFilterMode('fetched')}
          >
            확인됨 ({summary?.fetchedAccountsCount ?? 0})
          </button>
          <button
            type="button"
            className={`subtab ${filterMode === 'live' ? 'active' : ''}`}
            onClick={() => setFilterMode('live')}
          >
            실시간 ({summary?.liveAccountsCount ?? 0})
          </button>
        </div>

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
      </div>

      {/* Accounts Grid */}
      {visibleItems.length === 0 ? (
        <div className="empty-state">
          조건에 일치하는 계정이 없습니다. 필터를 변경하거나 `계정 · 전환` 탭에서
          계정을 연결해 주세요.
        </div>
      ) : (
        <div className="all-quota-grid">
          {visibleItems.map((item) => {
            const fiveSev = severityClass(item.fiveHourRemainingPercent);
            const weekSev = severityClass(item.weeklyRemainingPercent);
            const isBest =
              item.key === summary?.bestAccountKey &&
              item.freshness !== 'unfetched';
            const extraBuckets = item.buckets.filter(
              (b) =>
                b.window.toLowerCase() !== '5h' &&
                !b.id.toLowerCase().includes('5h') &&
                b.window.toLowerCase() !== 'weekly' &&
                !b.id.toLowerCase().includes('weekly'),
            );

            return (
              <div
                key={item.key}
                className={`card all-quota-card ${item.isActive ? 'is-active' : ''} ${
                  isBest ? 'is-best' : ''
                }`}
              >
                {/* Header */}
                <div className="item-title-row" style={{ alignItems: 'flex-start' }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      className="row"
                      style={{ gap: 6, flexWrap: 'wrap', marginBottom: 3 }}
                    >
                      <strong
                        style={{
                          fontSize: 14,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: '100%',
                        }}
                      >
                        {item.alias}
                      </strong>
                      {item.isActive && (
                        <span className="pill pill-success">현재 활성</span>
                      )}
                      {isBest && (
                        <span className="pill pill-info">
                          <Sparkles size={10} /> 여유 1위
                        </span>
                      )}
                      {freshnessBadge(item.freshness)}
                    </div>
                    <div
                      className="row muted mono"
                      style={{ gap: 6, fontSize: 11.5, flexWrap: 'wrap' }}
                    >
                      <span>{item.email ?? '이메일 미확인'}</span>
                      <span>·</span>
                      <span>{sourceKindLabel(item.sourceKind)}</span>
                      {item.planTier && (
                        <span className="pill" style={{ fontSize: 10 }}>
                          {item.planTier}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Primary 5h & Weekly Meters */}
                {item.freshness === 'unfetched' ? (
                  <div className="notice" style={{ fontSize: 12, marginTop: 8 }}>
                    <Gauge size={14} />
                    <span>
                      아직 이 계정의 잔여량 스냅샷이 없습니다. 계정에 1회
                      전환·로그인하거나 독립 Worker를 연결하면 5시간·주간 한도가
                      자동 기록됩니다.
                    </span>
                  </div>
                ) : (
                  <div className="all-quota-meters">
                    {/* 5h Limit */}
                    <div className="all-quota-meter-box">
                      <div className="item-title-row">
                        <span style={{ fontSize: 11.5, fontWeight: 600 }}>
                          5시간 한도
                        </span>
                        <span className={`quota-pct-value mono ${fiveSev}`} style={{ fontSize: 18 }}>
                          {item.fiveHourRemainingPercent !== null
                            ? `${item.fiveHourRemainingPercent}%`
                            : '미확인'}
                        </span>
                      </div>
                      <div className="progress-track" style={{ height: 7 }}>
                        <div
                          className={barClass(fiveSev)}
                          style={{
                            width: `${item.fiveHourRemainingPercent ?? 0}%`,
                          }}
                        />
                      </div>
                      <div className="muted" style={{ fontSize: 11 }}>
                        {item.fiveHourResetElapsed
                          ? '리셋 시각 경과 — 갱신 필요'
                          : item.fiveHourResetTime
                            ? `${formatQuotaCountdown(item.fiveHourResetTime)} (${formatQuotaResetLocal(item.fiveHourResetTime)})`
                            : '리셋 시각 미정'}
                      </div>
                    </div>

                    {/* Weekly Limit */}
                    <div className="all-quota-meter-box">
                      <div className="item-title-row">
                        <span style={{ fontSize: 11.5, fontWeight: 600 }}>
                          주간 한도
                        </span>
                        <span className={`quota-pct-value mono ${weekSev}`} style={{ fontSize: 18 }}>
                          {item.weeklyRemainingPercent !== null
                            ? `${item.weeklyRemainingPercent}%`
                            : '미확인'}
                        </span>
                      </div>
                      <div className="progress-track" style={{ height: 7 }}>
                        <div
                          className={barClass(weekSev)}
                          style={{
                            width: `${item.weeklyRemainingPercent ?? 0}%`,
                          }}
                        />
                      </div>
                      <div className="muted" style={{ fontSize: 11 }}>
                        {item.weeklyResetElapsed
                          ? '주간 리셋 경과 — 갱신 필요'
                          : item.weeklyResetTime
                            ? `${formatQuotaCountdown(item.weeklyResetTime)} (${formatQuotaResetLocal(item.weeklyResetTime)})`
                            : '리셋 시각 미정'}
                      </div>
                    </div>
                  </div>
                )}

                {/* Extra buckets or Model-level breakdown */}
                {(extraBuckets.length > 0 || item.modelQuotas.length > 0) && (
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                    {extraBuckets.map((b) => (
                      <span key={b.id} className="pill mono" style={{ fontSize: 11 }}>
                        {formatQuotaWindowLabel(b)}: {b.remainingPercent}%
                      </span>
                    ))}
                    {item.modelQuotas.slice(0, 6).map((m) => (
                      <span key={m.modelId} className="pill mono" style={{ fontSize: 11 }}>
                        {m.label}:{' '}
                        {m.remainingPercent !== null
                          ? `${m.remainingPercent}%`
                          : '미확인'}
                      </span>
                    ))}
                  </div>
                )}

                {item.error && item.freshness === 'unfetched' && (
                  <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
                    상태: {item.error}
                  </div>
                )}

                {/* Footer Actions */}
                <div
                  className="item-title-row"
                  style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid var(--border-secondary)' }}
                >
                  <span className="muted" style={{ fontSize: 11 }}>
                    {item.fetchedAt
                      ? `마지막 조회: ${formatRelativeTime(item.fetchedAt)}`
                      : '조회 기록 없음'}
                  </span>
                  <div className="row" style={{ gap: 6 }}>
                    {item.isActive ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={refreshing}
                        onClick={() => onRefresh(true)}
                      >
                        <RefreshCw size={11} /> 실시간 갱신
                      </button>
                    ) : item.runtimeId && item.supportsAutoSwitch && onSwitchRuntime ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={switchingRuntimeId === item.runtimeId}
                        onClick={() => void onSwitchRuntime(item.runtimeId!)}
                      >
                        <ArrowRightLeft size={11} />
                        {switchingRuntimeId === item.runtimeId ? '전환 중...' : '즉시 전환'}
                      </button>
                    ) : (
                      onOpenAccountsTab && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={onOpenAccountsTab}
                        >
                          <ArrowRightLeft size={11} /> 계정 전환 · 조회
                        </button>
                      )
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
