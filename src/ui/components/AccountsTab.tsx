import React, { useMemo, useState } from 'react';
import {
  ArrowRightLeft,
  Check,
  Edit3,
  ExternalLink,
  Globe,
  History,
  KeyRound,
  Loader2,
  LogOut,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  formatQuotaCountdown,
  formatQuotaResetLocal,
} from '../../shared/quota-utils.js';
import type {
  AccountProfile,
  AccountsSystemSnapshot,
  QuotaFailoverSnapshot,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  addAccountProfile,
  callTool,
  deleteBrowserProfile,
  formatRelativeTime,
  linkAccountBrowserProfile,
  registerBrowserProfile,
  scanBrowserProfiles,
  updateAccountAlias,
} from '../api.js';
import { ChromeSwitchBanner, useChromeSwitch } from './ChromeSwitchBanner.js';
import { QuotaFailoverCard } from './QuotaFailoverCard.js';
import {
  AccountAvatar,
  IndexBadge,
  InfoDisclosure,
  Modal,
  QuotaRing,
  TecoPageHeader,
  quotaToneForPercent,
} from './UiPrimitives.js';

function findPrimaryBucketPct(acc: AccountProfile, windowKey: '5h' | 'weekly') {
  const buckets = acc.quotaSnapshot?.groups.flatMap((g) => g.buckets) ?? [];
  const match = buckets.find(
    (b) =>
      b.window.toLowerCase() === windowKey ||
      b.id.toLowerCase().includes(windowKey),
  );
  return match ?? null;
}

export function AccountsTab({
  app,
  snapshot,
  quotaFailover,
  loading,
  onRefreshSnapshot,
  onQuotaFailoverChange,
  onAfterAccountMutation,
  onToast,
}: {
  app: AppOrBridge;
  snapshot: AccountsSystemSnapshot | null;
  quotaFailover?: QuotaFailoverSnapshot | null;
  loading: boolean;
  onRefreshSnapshot: (verifyLive?: boolean) => Promise<void> | void;
  onQuotaFailoverChange?: (next: QuotaFailoverSnapshot) => void;
  onAfterAccountMutation: () => Promise<void> | void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const fsm = snapshot?.fsm ?? null;
  const activeSession = snapshot?.activeSession ?? null;
  const accounts = useMemo(
    () =>
      (snapshot?.accounts ?? []).filter(
        (a) =>
          a.authMethod !== 'gemini-api-key' &&
          a.authMethod !== 'agent-platform',
      ),
    [snapshot?.accounts],
  );
  const chromeProfiles = useMemo(
    () =>
      (snapshot?.browserProfiles ?? []).filter(
        (bp) => bp.engine === 'chrome' || bp.engine === 'other',
      ),
    [snapshot?.browserProfiles],
  );
  const switchHistory = snapshot?.switchHistory ?? [];

  const {
    busyAction,
    runAction,
    startChromeSwitch,
    verifySessionAndUsage,
    launchChromeProfile,
  } = useChromeSwitch({
    app,
    fsm,
    onRefreshSnapshot,
    onAfterAccountMutation,
    onToast,
  });

  const [addOpen, setAddOpen] = useState(false);
  const [chromeAddOpen, setChromeAddOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Add account modal fields (Chrome semi-auto only)
  const [newAlias, setNewAlias] = useState('');
  const [newExpectedEmail, setNewExpectedEmail] = useState('');
  const [newLinkedChromeId, setNewLinkedChromeId] = useState('');

  // Manual Chrome profile modal fields
  const [bpDisplayName, setBpDisplayName] = useState('');
  const [bpProfileDir, setBpProfileDir] = useState('Profile 1');
  const [bpDetectedEmail, setBpDetectedEmail] = useState('');
  const [bpUserDataDir, setBpUserDataDir] = useState('');

  async function handleAddAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!newAlias.trim()) {
      onToast('error', '계정 별칭을 입력하세요.');
      return;
    }
    await runAction('add-account', async () => {
      await addAccountProfile(app, {
        alias: newAlias.trim(),
        authMethod: 'oauth-personal',
        expectedEmail: newExpectedEmail.trim() || undefined,
        isolateStorage: true,
        preferredSwitchMode: 'browser-semi-auto',
        linkedBrowserProfileId: newLinkedChromeId || null,
      });
      setAddOpen(false);
      setNewAlias('');
      setNewExpectedEmail('');
      setNewLinkedChromeId('');
      await onAfterAccountMutation();
      onToast('success', 'Chrome 계정을 추가했습니다.');
    });
  }

  async function handleSaveAlias(accountId: string) {
    if (!aliasDraft.trim()) return;
    await runAction(`alias-${accountId}`, async () => {
      await updateAccountAlias(app, {
        accountId,
        alias: aliasDraft.trim(),
      });
      setEditingId(null);
      await onRefreshSnapshot(false);
      onToast('success', '계정 이름을 수정했습니다.');
    });
  }

  async function handleDeleteAccount(accountId: string) {
    await runAction(`delete-${accountId}`, async () => {
      await callTool(app, 'app_delete_account', { accountId });
      setConfirmDeleteId(null);
      await onAfterAccountMutation();
      onToast('success', '계정 프로필을 삭제했습니다.');
    });
  }

  async function handleLinkChrome(accountId: string, browserProfileId: string | null) {
    await runAction(`link-chrome-${accountId}`, async () => {
      await linkAccountBrowserProfile(app, {
        accountId,
        browserProfileId,
        preferredSwitchMode: 'browser-semi-auto',
      });
      await onRefreshSnapshot(false);
      onToast('success', 'Chrome 프로필 연결을 저장했습니다.');
    });
  }

  async function handleScanChrome() {
    await runAction('scan-chrome', async () => {
      const res = await scanBrowserProfiles(app);
      const count = res.profiles.filter((p) => p.engine === 'chrome').length;
      await onRefreshSnapshot(false);
      onToast('success', `Chrome 프로필 ${count}개를 불러왔습니다.`);
    });
  }

  async function handleRegisterChromeProfile(e: React.FormEvent) {
    e.preventDefault();
    if (!bpDisplayName.trim() || !bpProfileDir.trim()) {
      onToast('error', '표시 이름과 Chrome 프로필 디렉터리를 입력하세요.');
      return;
    }
    await runAction('reg-chrome', async () => {
      await registerBrowserProfile(app, {
        engine: 'chrome',
        displayName: bpDisplayName.trim(),
        profileDirectory: bpProfileDir.trim(),
        userDataDir: bpUserDataDir.trim() || undefined,
        detectedEmail: bpDetectedEmail.trim() || undefined,
      });
      setChromeAddOpen(false);
      setBpDisplayName('');
      setBpDetectedEmail('');
      await onRefreshSnapshot(false);
      onToast('success', 'Chrome 프로필을 등록했습니다.');
    });
  }

  async function handleDeleteChromeProfile(profileId: string) {
    await runAction(`del-chrome-${profileId}`, async () => {
      await deleteBrowserProfile(app, profileId);
      await onRefreshSnapshot(false);
      onToast('info', 'Chrome 프로필을 제거했습니다.');
    });
  }

  if (!snapshot && loading) {
    return (
      <div className="empty-state">
        Chrome 계정 및 세션 상태를 불러오는 중...
      </div>
    );
  }

  const verifiedCount = accounts.filter(
    (a) => a.authStatus === 'active_verified' || a.authStatus === 'inactive_cached',
  ).length;
  const expiredCount = accounts.filter(
    (a) => a.authStatus === 'expired' || a.authStatus === 'unauthenticated',
  ).length;
  const linkedChromeCount = accounts.filter((a) =>
    Boolean(a.linkedBrowserProfileId),
  ).length;

  return (
    <div className="list-stack" style={{ gap: 14 }}>
      {/* TECO Editorial Header */}
      <TecoPageHeader
        kicker="SESSIONS · KEYSTORE VAULT"
        title="Chrome 계정 전환"
        subtitle="Chrome 반자동 전환 · 프로필 연결 · 잔여량을 한 화면에서 관리"
        actions={
          <div className="row account-header-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(busyAction)}
              onClick={() => void verifySessionAndUsage()}
            >
              <RefreshCw
                size={13}
                className={busyAction === 'verify' ? 'spin' : undefined}
              />
              {busyAction === 'verify' ? '갱신 중...' : '세션·할당량 갱신'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(busyAction)}
              onClick={() => void handleScanChrome()}
            >
              {busyAction === 'scan-chrome' ? (
                <Loader2 size={13} className="spin" />
              ) : (
                <Globe size={13} />
              )}
              {busyAction === 'scan-chrome' ? '스캔 중...' : 'Chrome 스캔'}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={Boolean(busyAction)}
              onClick={() => setAddOpen(true)}
            >
              <Plus size={13} />
              계정 추가
            </button>
          </div>
        }
      />

      {/* TECO 4-Cell Joined Hairline Accounts KPI Strip */}
      <div className="all-quota-kpi-grid" aria-label="계정 현황 요약">
        <div className="all-quota-kpi-box">
          <div className="kpi-label"><span>전체 세션</span></div>
          <strong className="mono" style={{ fontSize: 19, fontWeight: 760 }}>
            {accounts.length}
          </strong>
        </div>
        <div className="all-quota-kpi-box">
          <div className="kpi-label"><span>활성 인증</span></div>
          <strong className="mono" style={{ fontSize: 19, fontWeight: 760 }}>
            {activeSession?.hasValidAuth ? Math.max(1, verifiedCount) : verifiedCount}
          </strong>
        </div>
        <div className="all-quota-kpi-box">
          <div className="kpi-label"><span>점검·만료</span></div>
          <strong className="mono" style={{ fontSize: 19, fontWeight: 760 }}>
            {expiredCount + (activeSession?.expiredDetected ? 1 : 0)}
          </strong>
        </div>
        <div className="all-quota-kpi-box">
          <div className="kpi-label"><span>Chrome 연결</span></div>
          <strong className="mono" style={{ fontSize: 19, fontWeight: 760 }}>
            {linkedChromeCount}
          </strong>
        </div>
      </div>

      {/* Active Google Session Cockpit */}
      <div className="card account-active-card">
        <div
          className="item-title-row"
          style={{ alignItems: 'center', gap: 12 }}
        >
          <div
            className="row"
            style={{ gap: 11, minWidth: 0, flex: '1 1 220px', flexWrap: 'nowrap' }}
          >
            <AccountAvatar
              name={activeSession?.email || activeSession?.displayName || 'AG'}
              size={40}
              status={
                activeSession?.hasValidAuth
                  ? 'online'
                  : activeSession?.expiredDetected
                    ? 'danger'
                    : 'warn'
              }
            />
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                <strong className="line-clamp-1" style={{ fontSize: 14.5 }}>
                  {activeSession?.email ?? '로그인된 계정 없음'}
                </strong>
                {activeSession?.hasValidAuth ? (
                  <span className="pill pill-success">사용 중</span>
                ) : activeSession?.expiredDetected ? (
                  <span className="pill pill-danger">만료됨</span>
                ) : (
                  <span className="pill pill-warning">미인증</span>
                )}
                {activeSession?.userTierName && (
                  <span className="pill pill-info">{activeSession.userTierName}</span>
                )}
              </div>
              <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>
                {activeSession?.displayName ?? 'Antigravity'}
                {activeSession?.checkedAt &&
                  ` · ${formatRelativeTime(activeSession.checkedAt)} 확인`}
              </div>
            </div>
          </div>

          <div className="row" style={{ gap: 6 }}>
            <button
              type="button"
              className={`btn btn-sm ${
                !activeSession?.hasValidAuth && !activeSession?.email
                  ? 'btn-primary'
                  : ''
              }`}
              disabled={Boolean(busyAction)}
              onClick={() => void startChromeSwitch('add_oauth')}
            >
              {busyAction === 'switch-add_oauth-chrome' ? (
                <Loader2 size={12} className="spin" />
              ) : (
                <KeyRound size={12} />
              )}
              {busyAction === 'switch-add_oauth-chrome' ? '여는 중...' : '새 계정 로그인'}
            </button>
            {(activeSession?.hasValidAuth || Boolean(activeSession?.email)) && (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={Boolean(busyAction)}
                onClick={() => void startChromeSwitch('logout')}
              >
                {busyAction === 'switch-logout-chrome' ? (
                  <Loader2 size={12} className="spin" />
                ) : (
                  <LogOut size={12} />
                )}
                {busyAction === 'switch-logout-chrome' ? '진행 중...' : '로그아웃'}
              </button>
            )}
          </div>
        </div>

        {activeSession?.error && (
          <div className="notice warning" style={{ marginTop: 10 }}>
            {activeSession.error}
          </div>
        )}
      </div>

      {/* Inline Chrome Semi-Auto Switch Panel */}
      <ChromeSwitchBanner
        app={app}
        fsm={fsm}
        busyAction={busyAction}
        runAction={runAction}
        onVerifySession={verifySessionAndUsage}
        onLaunchChrome={launchChromeProfile}
        onRefreshSnapshot={onRefreshSnapshot}
        onAfterAccountMutation={onAfterAccountMutation}
        onToast={onToast}
      />

      {quotaFailover && onQuotaFailoverChange && (
        <QuotaFailoverCard
          app={app}
          snapshot={quotaFailover}
          onSnapshotChange={onQuotaFailoverChange}
          onAfterFailover={onAfterAccountMutation}
          onToast={onToast}
        />
      )}

      {/* Unified Account Switch + Quota Cards */}
      <div>
        <div
          className="row"
          style={{ justifyContent: 'space-between', marginBottom: 10 }}
        >
          <strong style={{ fontSize: 14 }}>등록된 계정 ({accounts.length})</strong>
          <span className="muted" style={{ fontSize: 11.5 }}>
            원하는 계정의 <strong>Chrome 전환</strong>을 누르면 바로 전환됩니다
          </span>
        </div>

        {accounts.length === 0 ? (
          <div className="empty-state">
            등록된 계정이 없습니다. 상단 <strong>계정 추가</strong> 또는{' '}
            <strong>세션·할당량 갱신</strong>을 눌러주세요.
          </div>
        ) : (
          <div className="all-quota-grid">
            {accounts.map((acc, idx) => {
              const isActive = acc.id === snapshot?.activeAccountId;
              const b5h = findPrimaryBucketPct(acc, '5h');
              const bWeek = findPrimaryBucketPct(acc, 'weekly');

              return (
                <div
                  key={acc.id}
                  className={`card all-quota-card ${isActive ? 'is-active' : ''}`}
                >
                  <div>
                    {/* Account Card Header */}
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
                        <IndexBadge index={idx + 1} active={isActive} />
                        <AccountAvatar
                          name={acc.email || acc.alias}
                          size={36}
                          status={isActive ? 'online' : 'idle'}
                        />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          {editingId === acc.id ? (
                            <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                              <input
                                className="input"
                                style={{ padding: '4px 8px', fontSize: 12.5 }}
                                value={aliasDraft}
                                onChange={(e) => setAliasDraft(e.target.value)}
                              />
                              <button
                                type="button"
                                className="icon-btn icon-btn-xs"
                                title="저장"
                                onClick={() => void handleSaveAlias(acc.id)}
                              >
                                <Check size={13} style={{ color: 'var(--fg-success)' }} />
                              </button>
                            </div>
                          ) : (
                            <div className="row" style={{ gap: 5, flexWrap: 'wrap' }}>
                              <strong className="line-clamp-1" style={{ fontSize: 14 }}>
                                {acc.alias}
                              </strong>
                              <button
                                type="button"
                                className="icon-btn icon-btn-xs"
                                title="이름 수정"
                                onClick={() => {
                                  setEditingId(acc.id);
                                  setAliasDraft(acc.alias);
                                }}
                              >
                                <Edit3 size={11} />
                              </button>
                              {isActive && (
                                <span className="pill pill-success">사용 중</span>
                              )}
                            </div>
                          )}
                          <div
                            className="muted mono line-clamp-1"
                            style={{ fontSize: 11, marginTop: 1 }}
                          >
                            {acc.email ?? '이메일 미확인'}
                            {acc.userTierName || acc.planName
                              ? ` · ${acc.userTierName ?? acc.planName}`
                              : ''}
                          </div>
                        </div>
                      </div>

                      {confirmDeleteId === acc.id ? (
                        <div className="row" style={{ gap: 4 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={Boolean(busyAction)}
                            onClick={() => void handleDeleteAccount(acc.id)}
                          >
                            삭제
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            취소
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="icon-btn icon-btn-xs"
                          title="계정 삭제"
                          onClick={() => setConfirmDeleteId(acc.id)}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>

                    {/* Inline Dual Quota Rings */}
                    {b5h || bWeek ? (
                      <div className="all-quota-rings">
                        <div className="all-quota-ring-tile">
                          <QuotaRing
                            percent={b5h ? b5h.remainingPercent : null}
                            size={46}
                            strokeWidth={4.5}
                            tone={quotaToneForPercent(b5h?.remainingPercent)}
                          />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 11.5, fontWeight: 600 }}>
                              5시간 한도
                            </div>
                            <div className="muted line-clamp-1" style={{ fontSize: 10.5 }}>
                              {b5h ? formatQuotaCountdown(b5h.resetTime) : '미조회'}
                            </div>
                            {b5h && (
                              <div className="muted mono line-clamp-1" style={{ fontSize: 9.5 }}>
                                {formatQuotaResetLocal(b5h.resetTime)}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="all-quota-ring-tile">
                          <QuotaRing
                            percent={bWeek ? bWeek.remainingPercent : null}
                            size={46}
                            strokeWidth={4.5}
                            tone={quotaToneForPercent(bWeek?.remainingPercent)}
                          />
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 11.5, fontWeight: 600 }}>
                              주간 한도
                            </div>
                            <div className="muted line-clamp-1" style={{ fontSize: 10.5 }}>
                              {bWeek ? formatQuotaCountdown(bWeek.resetTime) : '미조회'}
                            </div>
                            {bWeek && (
                              <div className="muted mono line-clamp-1" style={{ fontSize: 9.5 }}>
                                {formatQuotaResetLocal(bWeek.resetTime)}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="notice" style={{ marginTop: 10, fontSize: 11.5 }}>
                        1회 전환 후 5시간 · 주간 잔여량이 표시됩니다.
                      </div>
                    )}

                    {/* Chrome Profile Binding Selector */}
                    <div
                      className="row"
                      style={{
                        marginTop: 10,
                        gap: 6,
                        flexWrap: 'nowrap',
                        alignItems: 'center',
                      }}
                    >
                      <select
                        className="select select-sm"
                        aria-label="연결된 Chrome 프로필"
                        value={acc.linkedBrowserProfileId ?? ''}
                        disabled={Boolean(busyAction)}
                        onChange={(e) =>
                          void handleLinkChrome(
                            acc.id,
                            e.target.value ? e.target.value : null,
                          )
                        }
                      >
                        <option value="">Chrome 프로필 직접 선택</option>
                        {chromeProfiles.map((bp) => (
                          <option key={bp.id} value={bp.id}>
                            Chrome · {bp.displayName} (
                            {bp.detectedEmail ?? bp.profileDirectory})
                          </option>
                        ))}
                      </select>
                      {acc.linkedBrowserProfileId && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={Boolean(busyAction)}
                          title="이 계정의 Chrome 창 열기"
                          onClick={() =>
                            void launchChromeProfile(
                              acc.id,
                              acc.linkedBrowserProfileId ?? undefined,
                            )
                          }
                        >
                          <ExternalLink size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Single Primary Switch CTA Footer */}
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
                      {acc.lastAuthSuccessAt ?? acc.lastUsedAt
                        ? `최근 사용 ${formatRelativeTime(
                            (acc.lastAuthSuccessAt ?? acc.lastUsedAt)!,
                          )}`
                        : '사용 기록 없음'}
                    </span>
                    <button
                      type="button"
                      className={`btn btn-sm ${isActive ? '' : 'btn-primary'}`}
                      disabled={Boolean(busyAction)}
                      onClick={() =>
                        void startChromeSwitch(isActive ? 'reauth' : 'switch', {
                          accountId: acc.id,
                          email: acc.email,
                          browserProfileId: acc.linkedBrowserProfileId,
                        })
                      }
                    >
                      {busyAction ===
                      `switch-${isActive ? 'reauth' : 'switch'}-${acc.id}` ? (
                        <Loader2 size={12} className="spin" />
                      ) : (
                        <ArrowRightLeft size={12} />
                      )}
                      {busyAction ===
                      `switch-${isActive ? 'reauth' : 'switch'}-${acc.id}`
                        ? isActive
                          ? '재인증 중...'
                          : '전환 중...'
                        : isActive
                          ? 'Chrome 재인증'
                          : 'Chrome 전환'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Compact Chrome Profiles Strip */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row" style={{ gap: 7 }}>
            <Globe size={15} style={{ color: 'var(--fg-info)' }} />
            <strong>감지된 Chrome 프로필 ({chromeProfiles.length})</strong>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            disabled={Boolean(busyAction)}
            onClick={() => setChromeAddOpen(true)}
          >
            <Plus size={12} />
            수동 등록
          </button>
        </div>

        {chromeProfiles.length === 0 ? (
          <div className="empty-state">
            감지된 Chrome 프로필이 없습니다. 상단 <strong>Chrome 스캔</strong>을 눌러주세요.
          </div>
        ) : (
          <div className="browser-profile-grid">
            {chromeProfiles.map((bp) => {
              const linkedAcc = accounts.find(
                (a) => a.id === bp.linkedAccountId,
              );
              return (
                <div key={bp.id} className="browser-profile-item">
                  <div
                    className="item-title-row"
                    style={{ marginBottom: 4, alignItems: 'center' }}
                  >
                    <div className="row" style={{ gap: 6, minWidth: 0 }}>
                      <strong className="line-clamp-1" style={{ fontSize: 13 }}>
                        {bp.displayName}
                      </strong>
                      <span className="pill mono">{bp.profileDirectory}</span>
                    </div>
                    <div className="row" style={{ gap: 4 }}>
                      {bp.detectedEmail && (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={Boolean(busyAction)}
                          onClick={() =>
                            void startChromeSwitch('switch', {
                              accountId: linkedAcc?.id,
                              email: bp.detectedEmail,
                              browserProfileId: bp.id,
                            })
                          }
                        >
                          전환
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn icon-btn-xs"
                        title="Chrome 열기"
                        disabled={Boolean(busyAction) || !bp.profileExists}
                        onClick={() => void launchChromeProfile(undefined, bp.id)}
                      >
                        <ExternalLink size={12} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn icon-btn-xs"
                        title="프로필 제거"
                        disabled={Boolean(busyAction)}
                        onClick={() => void handleDeleteChromeProfile(bp.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                  <div className="muted mono line-clamp-1" style={{ fontSize: 11 }}>
                    {bp.detectedEmail ?? '이메일 미감지'}
                    {linkedAcc ? ` · ${linkedAcc.alias}` : ''}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Switch History (Collapsed Disclosure) */}
      {switchHistory.length > 0 && (
        <div className="card">
          <InfoDisclosure
            label="최근 Chrome 계정 전환 이력"
            badge={`${switchHistory.length}건`}
          >
            <div className="list-stack" style={{ gap: 6 }}>
              {switchHistory.slice(0, 6).map((entry) => (
                <div
                  key={entry.id}
                  className="row"
                  style={{
                    justifyContent: 'space-between',
                    padding: '6px 8px',
                    borderRadius: 8,
                    background: 'var(--bg-surface)',
                  }}
                >
                  <div className="row" style={{ gap: 6 }}>
                    <History size={12} className="muted" />
                    <span
                      className={`pill ${entry.ok ? 'pill-success' : 'pill-danger'}`}
                    >
                      {entry.ok ? '성공' : entry.errorCode}
                    </span>
                    <span className="mono" style={{ fontSize: 11.5 }}>
                      {entry.actualEmail ??
                        entry.targetEmail ??
                        entry.targetAccountId ??
                        '-'}
                    </span>
                  </div>
                  <span className="muted mono" style={{ fontSize: 11 }}>
                    {formatRelativeTime(entry.completedAt)}
                  </span>
                </div>
              ))}
            </div>
          </InfoDisclosure>
        </div>
      )}

      {/* Add Google / Chrome Account Modal */}
      {addOpen && (
        <Modal
          open={addOpen}
          title="Chrome 계정 추가"
          onClose={() => setAddOpen(false)}
        >
          <form className="list-stack" style={{ gap: 12 }} onSubmit={handleAddAccount}>
            <div className="field">
              <label className="field-label">계정 이름 / 별칭 *</label>
              <input
                className="input"
                placeholder="예: 개인 계정, 회사 계정"
                value={newAlias}
                onChange={(e) => setNewAlias(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label className="field-label">Google 이메일 (선택)</label>
              <input
                className="input"
                type="email"
                placeholder="user@gmail.com"
                value={newExpectedEmail}
                onChange={(e) => setNewExpectedEmail(e.target.value)}
              />
            </div>

            <div className="field">
              <label className="field-label">연결할 Chrome 프로필 (선택)</label>
              <select
                className="select"
                value={newLinkedChromeId}
                onChange={(e) => setNewLinkedChromeId(e.target.value)}
              >
                <option value="">직접 Chrome에서 선택</option>
                {chromeProfiles.map((bp) => (
                  <option key={bp.id} value={bp.id}>
                    {bp.displayName} ({bp.detectedEmail ?? bp.profileDirectory})
                  </option>
                ))}
              </select>
            </div>

            <div className="row" style={{ justifyContent: 'flex-end', marginTop: 4 }}>
              <button
                type="button"
                className="btn"
                onClick={() => setAddOpen(false)}
              >
                취소
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={Boolean(busyAction)}
              >
                계정 추가
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Manual Chrome Profile Modal */}
      {chromeAddOpen && (
        <Modal
          open={chromeAddOpen}
          title="Chrome 프로필 수동 등록"
          onClose={() => setChromeAddOpen(false)}
        >
          <form
            className="list-stack"
            style={{ gap: 12 }}
            onSubmit={handleRegisterChromeProfile}
          >
            <div className="field">
              <label className="field-label">프로필 표시 이름 *</label>
              <input
                className="input"
                placeholder="예: Chrome Work / 보조 계정"
                value={bpDisplayName}
                onChange={(e) => setBpDisplayName(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label className="field-label">
                Chrome 프로필 폴더명 (--profile-directory) *
              </label>
              <input
                className="input mono"
                placeholder="Default 또는 Profile 2"
                value={bpProfileDir}
                onChange={(e) => setBpProfileDir(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label className="field-label">Google 이메일 (선택)</label>
              <input
                className="input"
                type="email"
                placeholder="account@gmail.com"
                value={bpDetectedEmail}
                onChange={(e) => setBpDetectedEmail(e.target.value)}
              />
            </div>
            <div className="field">
              <label className="field-label">User Data 경로 (선택 · 비우면 기본 경로)</label>
              <input
                className="input mono"
                placeholder="C:\Users\...\Google\Chrome\User Data"
                value={bpUserDataDir}
                onChange={(e) => setBpUserDataDir(e.target.value)}
              />
            </div>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="btn"
                onClick={() => setChromeAddOpen(false)}
              >
                취소
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={Boolean(busyAction)}
              >
                프로필 등록
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
