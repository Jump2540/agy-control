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

const RANGE_LABELS: Array<{ id: UsageRange; label: string }> = [
  { id: 'all', label: '전체' },
  { id: 'today', label: '오늘' },
  { id: '7d', label: '최근 7일' },
  { id: '30d', label: '최근 30일' },
];

function quotaSeverity(pct: number): 'ok' | 'warn' | 'danger' {
  if (pct < 20) return 'danger';
  if (pct < 50) return 'warn';
  return 'ok';
}

export function UsageTab({
  app,
  data,
  accounts,
  allAccountsQuota,
  loadingAllAccountsQuota,
  refreshingAllAccounts,
  switchingRuntimeId,
  range,
  loading,
  refreshingQuota,
  onChangeRange,
  onReload,
  onRefreshQuota,
  onRefreshAllAccounts,
  onSwitchRuntime,
  onOpenAccountsTab,
  onToast,
}: {
  app: AppOrBridge;
  data: UsageMetricsData | null;
  accounts?: AccountsSystemSnapshot | null;
  allAccountsQuota?: AllAccountsQuotaSummary | null;
  loadingAllAccountsQuota?: boolean;
  refreshingAllAccounts?: boolean;
  switchingRuntimeId?: string | null;
  range: UsageRange;
  loading: boolean;
  refreshingQuota: boolean;
  onChangeRange: (r: UsageRange) => void;
  onReload: () => void;
  onRefreshQuota: () => void;
  onRefreshAllAccounts?: (force: boolean) => void;
  onSwitchRuntime?: (runtimeId: string) => Promise<void> | void;
  onOpenAccountsTab?: () => void;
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
        <div className="page-header" style={{ marginBottom: 0 }}>
          <div>
            <h1 className="page-title">계정별 남은 할당량 &amp; 사용량</h1>
            <p className="page-subtitle">
              모든 계정의 5시간·주간 토큰 잔여량과 리셋 카운트다운을 한 화면에서 비교하고 바로 전환할 수 있습니다.
            </p>
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={handleSendSnapshot}
              title="현재 남은 할당량과 사용량을 Discord/Slack/Webhook으로 발송"
            >
              <Send size={12} />
              웹훅 발송
            </button>
          </div>
        </div>

        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="subtab active"
            onClick={() => setViewMode('all-accounts')}
          >
            전체 계정 잔여량 ({allAccountsQuota?.totalAccounts ?? 0})
          </button>
          <button
            type="button"
            className="subtab"
            onClick={() => setViewMode('telemetry')}
          >
            현재 계정 · 14일 토큰 통계
          </button>
        </div>

        <div key="sub-all" className="view-enter">
          <AllAccountsQuotaPanel
            summary={allAccountsQuota ?? null}
            loading={Boolean(loadingAllAccountsQuota)}
            refreshing={Boolean(refreshingAllAccounts)}
            switchingRuntimeId={switchingRuntimeId}
            onRefresh={(force) => onRefreshAllAccounts?.(force)}
            onSwitchRuntime={onSwitchRuntime}
            onOpenAccountsTab={onOpenAccountsTab}
          />
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="list-stack" style={{ gap: 12 }}>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="subtab"
            onClick={() => setViewMode('all-accounts')}
          >
            전체 계정 잔여량 ({allAccountsQuota?.totalAccounts ?? 0})
          </button>
          <button
            type="button"
            className="subtab active"
            onClick={() => setViewMode('telemetry')}
          >
            현재 계정 · 14일 토큰 통계
          </button>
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
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="page-title">계정별 남은 할당량 &amp; 사용량</h1>
          <p className="page-subtitle">
            Antigravity CLI 공식 쿼터(`agy usage`) 기준 모델별 남은 사용량 및 리셋 시각과 세션 누적 토큰·시스템 리소스를 통합 추적합니다.
          </p>
        </div>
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
            <RefreshCw size={13} />
            새로고침
          </button>
        </div>
      </div>

      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="subtab"
          onClick={() => setViewMode('all-accounts')}
        >
          전체 계정 잔여량 ({allAccountsQuota?.totalAccounts ?? 0})
        </button>
        <button
          type="button"
          className="subtab active"
          onClick={() => setViewMode('telemetry')}
        >
          현재 계정 · 14일 토큰 통계
        </button>
      </div>

      {/* Live Antigravity Remaining Quota Section */}
      <div key="sub-tel" className="card view-enter">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row">
            <Gauge size={16} />
            <strong>Antigravity 실시간 남은 사용량 (계정 할당량)</strong>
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
                  ? 'agy CLI 실시간'
                  : quota.source === 'statusline'
                    ? 'statusLine 스냅샷'
                    : quota.stale
                      ? '캐시 (갱신 권장)'
                      : '캐시 (1분 이내)'}
              </span>
            ) : (
              <span className="pill pill-warning">조회 미연결</span>
            )}
            {quota?.planTier && (
              <span className="pill pill-info">{quota.planTier}</span>
            )}
            {accounts?.activeSession && (
              <span className="pill mono" title="계정 간 데이터 혼용 방지를 위해 현재 검증된 활성 계정 기준으로만 기록됩니다.">
                계정: {accounts.activeSession.email ?? '미확인'}
              </span>
            )}
          </div>
          <div className="row">
            {quota?.fetchedAt && (
              <span className="muted" style={{ fontSize: 11 }}>
                조회: {formatRelativeTime(quota.fetchedAt)}
              </span>
            )}
            <button
              className="btn btn-sm btn-primary"
              onClick={onRefreshQuota}
              disabled={refreshingQuota}
            >
              <RefreshCw size={12} />
              {refreshingQuota ? '조회 중...' : '실시간 쿼터 갱신'}
            </button>
          </div>
        </div>

        {!quota || !quota.available || quota.groups.length === 0 ? (
          <div className="notice warning">
            <div>
              <strong>남은 할당량을 불러오지 못했습니다.</strong>
            </div>
            <div style={{ marginTop: 4 }}>
              {quota?.error ||
                'Antigravity CLI (`agy`) 설치 및 로그인 상태를 확인한 뒤 "실시간 쿼터 갱신"을 눌러주세요.'}
            </div>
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
                  {group.description && (
                    <span className="muted" style={{ fontSize: 11 }}>
                      {group.description}
                    </span>
                  )}
                </div>

                <div className="quota-grid">
                  {group.buckets.map((bucket) => {
                    const sev = quotaSeverity(bucket.remainingPercent);
                    const barCls =
                      sev === 'danger'
                        ? 'progress-fill danger'
                        : sev === 'warn'
                          ? 'progress-fill warn'
                          : 'progress-fill success';
                    const pillCls =
                      sev === 'danger'
                        ? 'pill pill-danger'
                        : sev === 'warn'
                          ? 'pill pill-warning'
                          : 'pill pill-success';

                    return (
                      <div key={bucket.id} className="quota-bucket-card">
                        <div className="item-title-row">
                          <span style={{ fontWeight: 600, fontSize: 12 }}>
                            {formatQuotaWindowLabel(bucket)}
                          </span>
                          <span className={`mono ${pillCls}`}>
                            {bucket.window || bucket.id}
                          </span>
                        </div>

                        <div className="quota-pct-row">
                          <span className={`quota-pct-value ${sev}`}>
                            {bucket.remainingPercent}%
                          </span>
                          <span className="muted" style={{ fontSize: 11 }}>
                            남음 (총 100%)
                          </span>
                        </div>

                        <div className="progress-track" style={{ height: 8 }}>
                          <div
                            className={barCls}
                            style={{ width: `${bucket.remainingPercent}%` }}
                          />
                        </div>

                        <div
                          className="row"
                          style={{
                            justifyContent: 'space-between',
                            fontSize: 11,
                          }}
                        >
                          <span
                            className="row"
                            style={{ gap: 4, color: 'var(--fg-secondary)' }}
                          >
                            <Clock size={11} />
                            {formatQuotaCountdown(bucket.resetTime)}
                          </span>
                          <span className="mono muted">
                            {formatQuotaResetLocal(bucket.resetTime)}
                          </span>
                        </div>

                        {bucket.description && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            {bucket.description}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}

            {quota.description && (
              <div className="muted" style={{ fontSize: 11, lineHeight: 1.45 }}>
                {quota.description}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Time range filter for local session telemetry */}
      <div className="row">
        {RANGE_LABELS.map((item) => (
          <button
            key={item.id}
            className={`subtab ${range === item.id ? 'active' : ''}`}
            onClick={() => onChangeRange(item.id)}
          >
            {item.label}
          </button>
        ))}
        <span className="muted" style={{ marginLeft: 'auto', fontSize: 11 }}>
          스캔된 세션 {data.sessionsScanned}개 · 업데이트 {formatRelativeTime(data.generatedAt)}
        </span>
      </div>

      {/* KPI Cards */}
      <div className="grid-cards">
        <div className="card">
          <div className="kpi-label">
            <span>총 처리 토큰 (누적)</span>
            <Zap size={14} />
          </div>
          <div className="kpi-value">
            {formatCompactTokens(data.totals.totalTokens)}
          </div>
          <div className="kpi-meta">
            신규 입력 {formatCompactTokens(data.totals.inputTokens)} · 출력{' '}
            {formatCompactTokens(data.totals.outputTokens)}
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>프롬프트 캐시 적중률</span>
            <Activity size={14} />
          </div>
          <div className="kpi-value">{data.totals.cacheHitRatio}%</div>
          <div className="kpi-meta">
            캐시 읽기 {formatCompactTokens(data.totals.cacheReadTokens)} 토큰
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>AI 응답 턴 · 도구 호출</span>
            <Wrench size={14} />
          </div>
          <div className="kpi-value">
            {data.totals.turns.toLocaleString()}
          </div>
          <div className="kpi-meta">
            도구 호출 {data.totals.toolCalls.toLocaleString()}회
          </div>
        </div>

        <div className="card">
          <div className="kpi-label">
            <span>데이터 용량 · 시스템 RAM</span>
            <HardDrive size={14} />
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
