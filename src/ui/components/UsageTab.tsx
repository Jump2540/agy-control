import React from 'react';
import {
  Activity,
  Clock,
  Cpu,
  Database,
  Gauge,
  HardDrive,
  RefreshCw,
  Send,
  Wrench,
  Zap,
} from 'lucide-react';
import {
  formatCompactTokens,
  formatQuotaCountdown,
  formatQuotaResetLocal,
  formatQuotaWindowLabel,
} from '../../shared/quota-utils.js';
import type {
  AccountsSystemSnapshot,
  AllAccountsQuotaSummary,
  QuotaFailoverSnapshot,
  UsageMetricsData,
  UsageRange,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  callTool,
  formatBytes,
  formatRelativeTime,
} from '../api.js';
import { AllAccountsQuotaPanel } from './AllAccountsQuotaPanel.js';
import { InfoDisclosure, QuotaRing, SegmentedControl, TecoPageHeader, quotaToneForPercent } from './UiPrimitives.js';

const RANGE_LABELS: Array<{ id: UsageRange; label: string }> = [
  { id: 'all', label: '전체' },
  { id: 'today', label: '오늘' },
  { id: '7d', label: '최근 7일' },
  { id: '30d', label: '최근 30일' },
];

export function UsageTab({
  app,
  data,
  accounts,
  allAccountsQuota,
  quotaFailover,
  onQuotaFailoverChange,
  loadingAllAccountsQuota,
  refreshingAllAccounts,
  range,
  loading,
  refreshingQuota,
  onChangeRange,
  onReload,
  onRefreshQuota,
  onRefreshAllAccounts,
  onRefreshAccounts,
  onAfterAccountMutation,
  onToast,
}: {
  app: AppOrBridge;
  data: UsageMetricsData | null;
  accounts?: AccountsSystemSnapshot | null;
  allAccountsQuota?: AllAccountsQuotaSummary | null;
  quotaFailover?: QuotaFailoverSnapshot | null;
  onQuotaFailoverChange?: (next: QuotaFailoverSnapshot) => void;
  loadingAllAccountsQuota?: boolean;
  refreshingAllAccounts?: boolean;
  range: UsageRange;
  loading: boolean;
  refreshingQuota: boolean;
  onChangeRange: (r: UsageRange) => void;
  onReload: () => void;
  onRefreshQuota: () => void;
  onRefreshAllAccounts?: (force: boolean) => void;
  onRefreshAccounts?: (verifyLive?: boolean) => Promise<void> | void;
  onAfterAccountMutation?: () => Promise<void> | void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [viewMode, setViewMode] = React.useState<'all-accounts' | 'telemetry'>(
    'all-accounts',
  );

  async function handleSendSnapshot() {
    try {
      await callTool(app, 'app_notify_usage_snapshot', {
        range,
        refreshQuota: true,
      });
      onToast('success', '남은 할당량 및 사용량 스냅샷을 웹훅/SSE로 전송했습니다.');
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  if (viewMode === 'all-accounts') {
    return (
      <div className="list-stack" style={{ gap: 14 }}>
        <TecoPageHeader
          kicker="QUOTA HUB · TELEMETRY"
          title="계정별 남은 할당량"
          subtitle="모든 계정의 5시간·주간 한도 및 리셋 시각 비교"
          actions={
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleSendSnapshot}
              title="현재 남은 할당량과 사용량을 Discord/Slack/Webhook으로 발송"
            >
              <Send size={12} />
              웹훅 발송
            </button>
          }
        />

        <div style={{ width: '100%' }}>
          <SegmentedControl
            fullWidth
            value={viewMode}
            onChange={setViewMode}
            options={[
              {
                id: 'all-accounts',
                label: '전체 계정 잔여량',
                count:
                  allAccountsQuota?.totalAccounts ??
                  allAccountsQuota?.accounts?.length ??
                  0,
                icon: <Gauge size={13} />,
              },
              {
                id: 'telemetry',
                label: '현재 계정 · 14일 통계',
                icon: <Activity size={13} />,
              },
            ]}
          />
        </div>

        <div key="sub-all" className="view-enter">
          <AllAccountsQuotaPanel
            app={app}
            summary={allAccountsQuota ?? null}
            accountsSnapshot={accounts}
            quotaFailover={quotaFailover}
            onQuotaFailoverChange={onQuotaFailoverChange}
            loading={Boolean(loadingAllAccountsQuota)}
            refreshing={Boolean(refreshingAllAccounts)}
            onRefresh={(force) => onRefreshAllAccounts?.(force)}
            onRefreshAccounts={onRefreshAccounts}
            onAfterAccountMutation={onAfterAccountMutation}
            onToast={onToast}
          />
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="list-stack" style={{ gap: 14 }}>
        <TecoPageHeader
          kicker="QUOTA HUB · TELEMETRY"
          title="계정별 남은 할당량"
          subtitle="현재 활성 세션 쿼터 · 14일 누적 토큰 & 리소스 통계"
        />
        <div style={{ width: '100%' }}>
          <SegmentedControl
            fullWidth
            value={viewMode}
            onChange={setViewMode}
            options={[
              {
                id: 'all-accounts',
                label: '전체 계정 잔여량',
                count:
                  allAccountsQuota?.totalAccounts ??
                  allAccountsQuota?.accounts?.length ??
                  0,
                icon: <Gauge size={13} />,
              },
              {
                id: 'telemetry',
                label: '현재 계정 · 14일 통계',
                icon: <Activity size={13} />,
              },
            ]}
          />
        </div>
        <div key="sub-tel-empty" className="empty-state view-enter">
          {loading ? '남은 할당량과 사용량 데이터를 불러오는 중...' : '사용량 데이터를 불러오지 못했습니다.'}
        </div>
      </div>
    );
  }

  const quota = data.quota;
  const maxDailyTokens = Math.max(
    1,
    ...data.daily.map((d) => d.totalTokens),
  );
  const maxModelTokens = Math.max(
    1,
    ...data.byModel.map((m) => m.totalTokens),
  );
  const ramPct =
    data.system.totalMemBytes > 0
      ? Math.round((data.system.usedMemBytes / data.system.totalMemBytes) * 100)
      : 0;

  return (
    <div className="list-stack" style={{ gap: 14 }}>
      <TecoPageHeader
        kicker="QUOTA HUB · TELEMETRY"
        title="계정별 남은 할당량"
        subtitle="현재 활성 세션 쿼터 · 14일 누적 토큰 & 리소스 통계"
        actions={
          <div className="row">
            <button
              className="btn btn-sm"
              onClick={handleSendSnapshot}
              title="현재 남은 할당량과 사용량을 Discord/Slack/Webhook으로 발송"
            >
              <Send size={12} />
              웹훅 발송
            </button>
            <button
              className="btn btn-sm"
              onClick={onReload}
              disabled={loading}
            >
              <RefreshCw size={13} className={loading ? 'spin' : undefined} />
              새로고침
            </button>
          </div>
        }
      />

      <div style={{ width: '100%' }}>
        <SegmentedControl
          fullWidth
          value={viewMode}
          onChange={setViewMode}
          options={[
            {
              id: 'all-accounts',
              label: '전체 계정 잔여량',
              count: allAccountsQuota?.totalAccounts ?? 0,
              icon: <Gauge size={13} />,
            },
            {
              id: 'telemetry',
              label: '현재 계정 · 14일 통계',
              icon: <Activity size={13} />,
            },
          ]}
        />
      </div>

      {/* Live Antigravity Remaining Quota Section */}
      <div key="sub-tel" className="card view-enter">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row">
            <Gauge size={16} />
            <strong>현재 세션 실시간 쿼터</strong>
            {quota?.available ? (
              <span
                className={`pill ${
                  quota.stale
                    ? 'pill-warning'
                    : quota.source === 'agy-cli'
                      ? 'pill-success'
                      : 'pill-info'
                }`}
              >
                {quota.source === 'agy-cli'
                  ? '실시간'
                  : quota.source === 'statusline'
                    ? 'statusLine'
                    : quota.stale
                      ? '캐시'
                      : '최신'}
              </span>
            ) : (
              <span className="pill pill-warning">미연결</span>
            )}
            {quota?.planTier && (
              <span className="pill pill-info">{quota.planTier}</span>
            )}
            {accounts?.activeSession?.email && (
              <span className="pill mono">{accounts.activeSession.email}</span>
            )}
          </div>
          <div className="row">
            {quota?.fetchedAt && (
              <span className="muted" style={{ fontSize: 11 }}>
                {formatRelativeTime(quota.fetchedAt)}
              </span>
            )}
            <button
              className="btn btn-sm btn-primary"
              onClick={onRefreshQuota}
              disabled={refreshingQuota}
            >
              <RefreshCw
                size={12}
                className={refreshingQuota ? 'spin' : undefined}
              />
              {refreshingQuota ? '조회 중...' : '쿼터 갱신'}
            </button>
          </div>
        </div>

        {!quota || !quota.available || quota.groups.length === 0 ? (
          <div className="notice warning">
            <strong>남은 할당량을 불러오지 못했습니다.</strong>{' '}
            {quota?.error ||
              'Antigravity CLI (`agy`) 로그인 상태를 확인한 뒤 "쿼터 갱신"을 눌러주세요.'}
          </div>
        ) : (
          <div className="list-stack" style={{ gap: 12 }}>
            {quota.groups.map((group) => (
              <div key={group.name}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 8,
                    marginBottom: 8,
                  }}
                >
                  <strong style={{ fontSize: 13 }}>{group.name}</strong>
                </div>

                <div className="quota-grid">
                  {group.buckets.map((bucket) => {
                    const tone = quotaToneForPercent(bucket.remainingPercent);

                    return (
                      <div key={bucket.id} className="quota-bucket-card">
                        <div className="row" style={{ gap: 12, alignItems: 'center' }}>
                          <QuotaRing
                            percent={bucket.remainingPercent}
                            size={56}
                            strokeWidth={5.5}
                            tone={tone}
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div className="row" style={{ justifyContent: 'space-between', gap: 6 }}>
                              <span style={{ fontWeight: 600, fontSize: 13 }}>
                                {formatQuotaWindowLabel(bucket)}
                              </span>
                              <span className="pill mono">{bucket.window || bucket.id}</span>
                            </div>
                            <div
                              className="row muted"
                              style={{
                                justifyContent: 'space-between',
                                fontSize: 11,
                                marginTop: 6,
                              }}
                            >
                              <span className="row" style={{ gap: 4 }}>
                                <Clock size={11} />
                                {formatQuotaCountdown(bucket.resetTime)}
                              </span>
                              <span className="mono">
                                {formatQuotaResetLocal(bucket.resetTime)}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}

            {quota.description && (
              <InfoDisclosure label="모델 그룹 쿼터 산정 기준">
                {quota.description}
              </InfoDisclosure>
            )}
          </div>
        )}
      </div>

      {/* Time range filter for local session telemetry */}
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <SegmentedControl
          size="sm"
          value={range}
          onChange={onChangeRange}
          options={RANGE_LABELS}
        />
        <span className="muted" style={{ fontSize: 11 }}>
          세션 {data.sessionsScanned}개 · {formatRelativeTime(data.generatedAt)}
        </span>
      </div>

      {/* KPI Cards */}
      <div className="grid-cards">
        <div className="card">
          <div className="kpi-label">
            <span>총 처리 토큰</span>
            <span className="kpi-icon-box">
              <Zap size={13} />
            </span>
          </div>
          <div className="kpi-value">
            {formatCompactTokens(data.totals.totalTokens)}
          </div>
          <div className="kpi-meta">
            입력 {formatCompactTokens(data.totals.inputTokens)} · 출력{' '}
            {formatCompactTokens(data.totals.outputTokens)}
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>캐시 적중률</span>
            <span className="kpi-icon-box">
              <Activity size={13} />
            </span>
          </div>
          <div className="kpi-value">{data.totals.cacheHitRatio}%</div>
          <div className="kpi-meta">
            캐시 {formatCompactTokens(data.totals.cacheReadTokens)}
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>응답 턴 · 도구</span>
            <span className="kpi-icon-box">
              <Wrench size={13} />
            </span>
          </div>
          <div className="kpi-value">
            {data.totals.turns.toLocaleString()}
          </div>
          <div className="kpi-meta">
            도구 {data.totals.toolCalls.toLocaleString()}회
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>데이터 · RAM</span>
            <span className="kpi-icon-box">
              <HardDrive size={13} />
            </span>
          </div>
          <div className="kpi-value">
            {formatBytes(data.storage.totalAppDataBytes)}
          </div>
          <div className="kpi-meta">
            RAM {ramPct}% ({formatBytes(data.system.usedMemBytes)} /{' '}
            {formatBytes(data.system.totalMemBytes)})
          </div>
        </div>
      </div>

      {/* 14-Day Daily Bar Chart */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <strong>최근 14일 일별 토큰 활동</strong>
          <span className="muted" style={{ fontSize: 11 }}>
            파란색: 신규 입력+출력 · 반투명: 캐시 포함 총량
          </span>
        </div>
        <div className="usage-chart">
          {data.daily.map((d) => {
            const totalPct = Math.max(
              d.totalTokens > 0 ? 4 : 0,
              Math.round((d.totalTokens / maxDailyTokens) * 100),
            );
            const fresh = d.inputTokens + d.outputTokens;
            const freshPct =
              d.totalTokens > 0
                ? Math.max(2, Math.round((fresh / d.totalTokens) * 100))
                : 0;
            const shortDate = d.date.slice(5);
            return (
              <div
                key={d.date}
                className="usage-bar-col"
                title={`${d.date}\n총 토큰: ${d.totalTokens.toLocaleString()}\n신규+출력: ${fresh.toLocaleString()}\n턴: ${d.turns} | 도구: ${d.toolCalls} | 세션: ${d.activeSessions}`}
              >
                <div className="usage-bar-track">
                  <div
                    className="usage-bar-total"
                    style={{ height: `${totalPct}%` }}
                  >
                    {d.totalTokens > 0 && (
                      <div
                        className="usage-bar-fresh"
                        style={{ height: `${freshPct}%` }}
                      />
                    )}
                  </div>
                </div>
                <div className="usage-bar-label">{shortDate}</div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Model Breakdown + Storage/System */}
      <div className="grid-two">
        <div className="card">
          <strong style={{ display: 'block', marginBottom: 10 }}>
            모델별 누적 사용량 ({data.byModel.length})
          </strong>
          {data.byModel.length === 0 ? (
            <div className="muted">선택한 기간에 모델 사용 기록이 없습니다.</div>
          ) : (
            <div className="list-stack" style={{ gap: 10 }}>
              {data.byModel.map((m) => {
                const pct = Math.max(
                  2,
                  Math.round((m.totalTokens / maxModelTokens) * 100),
                );
                return (
                  <div key={m.model}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 8,
                        marginBottom: 4,
                      }}
                    >
                      <span
                        className="mono"
                        style={{
                          fontWeight: 600,
                          minWidth: 0,
                          overflowWrap: 'anywhere',
                        }}
                      >
                        {m.model}
                      </span>
                      <span className="mono muted" style={{ flexShrink: 0 }}>
                        {formatCompactTokens(m.totalTokens)} ({m.turns}턴)
                      </span>
                    </div>
                    <div className="progress-track">
                      <div
                        className="progress-fill"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <div className="muted" style={{ fontSize: 11, marginTop: 3 }}>
                      입력 {formatCompactTokens(m.inputTokens)} · 캐시{' '}
                      {formatCompactTokens(m.cacheReadTokens)} · 출력{' '}
                      {formatCompactTokens(m.outputTokens)} · 도구 {m.toolCalls}회
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 10 }}>
            <strong>로컬 스토리지 &amp; 시스템 리소스</strong>
            <Cpu size={14} className="muted" />
          </div>
          <div className="list-stack" style={{ gap: 6, marginBottom: 12 }}>
            <StorageRow
              label={`conversations/*.db (${data.storage.conversationsDbCount}개)`}
              bytes={data.storage.conversationsDbBytes}
              total={data.storage.totalAppDataBytes}
            />
            <StorageRow
              label="brain/ (아티팩트·트랜스크립트)"
              bytes={data.storage.brainBytes}
              total={data.storage.totalAppDataBytes}
            />
            <StorageRow
              label="browser_recordings/"
              bytes={data.storage.browserRecordingsBytes}
              total={data.storage.totalAppDataBytes}
            />
            <StorageRow
              label="sidecar_data/ (자동화·로그)"
              bytes={data.storage.sidecarDataBytes}
              total={data.storage.totalAppDataBytes}
            />
            <StorageRow
              label="scratch/ (임시 파일)"
              bytes={data.storage.scratchBytes}
              total={data.storage.totalAppDataBytes}
            />
          </div>
          <div className="mono muted" style={{ fontSize: 11 }}>
            <div>
              Host: {data.system.hostname} ({data.system.platform},{' '}
              {data.system.cpuCount} cores)
            </div>
            <div>
              Process RSS: {formatBytes(data.system.processRssBytes)} · Heap:{' '}
              {formatBytes(data.system.processHeapUsedBytes)}
            </div>
          </div>
        </div>
      </div>

      {/* Top Conversations + Top Tools */}
      <div className="grid-two">
        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 10 }}>
            <strong>대화별 토큰 사용량 TOP {data.topConversations.length}</strong>
            <Database size={14} className="muted" />
          </div>
          {data.topConversations.length === 0 ? (
            <div className="muted">기록된 대화가 없습니다.</div>
          ) : (
            <div className="list-stack" style={{ gap: 6 }}>
              {data.topConversations.map((c) => (
                <div
                  key={c.conversationId}
                  style={{
                    padding: '7px 9px',
                    borderRadius: 8,
                    background: 'var(--bg-primary)',
                    border: '1px solid var(--border-secondary)',
                  }}
                >
                  <div className="item-title-row">
                    <span className="item-title" style={{ fontSize: 12 }}>
                      {c.title || `${c.conversationId.slice(0, 12)}…`}
                    </span>
                    <span className="mono pill pill-info">
                      {formatCompactTokens(c.totalTokens)}
                    </span>
                  </div>
                  <div className="row muted" style={{ fontSize: 11, marginTop: 4 }}>
                    <span className="mono">{c.primaryModel}</span>
                    <span>{c.turns}턴</span>
                    <span>도구 {c.toolCalls}회</span>
                    {c.dbSizeBytes > 0 && (
                      <span>DB {formatBytes(c.dbSizeBytes)}</span>
                    )}
                    {c.projectName && <span className="pill">{c.projectName}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card">
          <div className="item-title-row" style={{ marginBottom: 10 }}>
            <strong>자주 호출된 도구 TOP {data.topTools.length}</strong>
            <Wrench size={14} className="muted" />
          </div>
          {data.topTools.length === 0 ? (
            <div className="muted">도구 호출 기록이 없습니다.</div>
          ) : (
            <div className="list-stack" style={{ gap: 6 }}>
              {data.topTools.map((t) => {
                const maxTool = Math.max(1, data.topTools[0]?.count ?? 1);
                const pct = Math.max(4, Math.round((t.count / maxTool) * 100));
                return (
                  <div key={t.name}>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 8,
                        fontSize: 12,
                        marginBottom: 2,
                      }}
                    >
                      <span className="mono" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                        {t.name}
                      </span>
                      <span className="mono muted" style={{ flexShrink: 0 }}>
                        {t.count.toLocaleString()}회
                      </span>
                    </div>
                    <div className="progress-track">
                      <div
                        className="progress-fill"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function StorageRow({
  label,
  bytes,
  total,
}: {
  label: string;
  bytes: number;
  total: number;
}) {
  const pct = total > 0 ? Math.round((bytes / total) * 100) : 0;
  return (
    <div>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          fontSize: 11,
          marginBottom: 2,
        }}
      >
        <span className="muted" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
          {label}
        </span>
        <span className="mono" style={{ flexShrink: 0 }}>
          {formatBytes(bytes)} ({pct}%)
        </span>
      </div>
      <div className="progress-track">
        <div className="progress-fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
