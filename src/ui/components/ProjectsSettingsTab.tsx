import React, { useState } from 'react';
import {
  CheckCircle2,
  Eye,
  FolderGit2,
  GitBranch,
  Lock,
  Radio,
  RefreshCw,
  Shield,
  Terminal,
  XCircle,
} from 'lucide-react';
import type { ProjectsAndSettingsData } from '../../shared/types.js';
import { CopyField, InfoDisclosure } from './UiPrimitives.js';

function humanizePolicyValue(raw: string | null | undefined): {
  text: string;
  tone: 'ok' | 'warn' | 'muted';
} {
  if (!raw) return { text: '기본값', tone: 'muted' };
  const upper = raw.toUpperCase();
  if (upper.includes('EAGER') || upper.includes('ALWAYS')) {
    return { text: upper.includes('EAGER') ? '자동 실행 (Eager)' : '항상 확인', tone: upper.includes('EAGER') ? 'warn' : 'ok' };
  }
  if (upper.includes('ALLOW')) {
    return { text: '허용됨', tone: 'warn' };
  }
  if (upper.includes('DENY') || upper.includes('NEVER') || upper.includes('BLOCK')) {
    return { text: '차단됨', tone: 'ok' };
  }
  if (upper.includes('REQUEST') || upper.includes('ASK')) {
    return { text: '승인 요청', tone: 'ok' };
  }
  return { text: raw, tone: 'muted' };
}

export function ProjectsSettingsTab({
  data,
  loading,
  onReload,
}: {
  data: ProjectsAndSettingsData | null;
  loading: boolean;
  onReload: () => void;
}) {
  const [showAllGrants, setShowAllGrants] = useState(false);
  const projects = data?.projects ?? [];
  const gs = data?.globalSettings;

  const grants = gs?.globalPermissionGrants ?? [];
  const visibleGrants = showAllGrants ? grants : grants.slice(0, 6);

  return (
    <div className="list-stack" style={{ gap: 14 }}>
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="page-title">프로젝트 &amp; 보안 설정</h1>
          <p className="page-subtitle">
            등록된 워크스페이스 폴더 및 글로벌 실행 정책
          </p>
        </div>
        <button className="btn btn-sm" onClick={onReload} disabled={loading}>
          <RefreshCw size={13} className={loading ? 'spin' : undefined} />
          새로고침
        </button>
      </div>

      {/* Global Settings (Visual Policy Bento Tiles) */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 12 }}>
          <div className="row" style={{ gap: 7 }}>
            <Shield size={15} style={{ color: 'var(--fg-success)' }} />
            <strong>실행 · 보안 정책</strong>
          </div>
          <span className="pill pill-info">
            <Lock size={10} />
            config.json 보호됨
          </span>
        </div>

        {gs ? (
          <div className="policy-grid">
            <PolicyTile
              icon={<Terminal size={12} />}
              label="명령 자동 실행"
              raw={gs.autoExecutionPolicy ?? '기본값'}
              display={humanizePolicyValue(gs.autoExecutionPolicy)}
            />
            <PolicyTile
              icon={<Shield size={12} />}
              label="터미널 샌드박스"
              raw={String(gs.enableTerminalSandbox)}
              display={
                gs.enableTerminalSandbox === null
                  ? { text: '기본값', tone: 'muted' }
                  : gs.enableTerminalSandbox
                    ? { text: '활성화', tone: 'ok' }
                    : { text: '비활성화', tone: 'muted' }
              }
            />
            <PolicyTile
              icon={<FolderGit2 size={12} />}
              label="외부 파일 접근"
              raw={gs.nonWorkspaceFileAccessPolicy ?? '기본값'}
              display={humanizePolicyValue(gs.nonWorkspaceFileAccessPolicy)}
            />
            <PolicyTile
              icon={<Eye size={12} />}
              label="아티팩트 리뷰"
              raw={gs.artifactReviewMode ?? '기본값'}
              display={humanizePolicyValue(gs.artifactReviewMode)}
            />
            <PolicyTile
              icon={<Radio size={12} />}
              label="원격 제어"
              raw={gs.remoteControlHostname || 'host'}
              display={
                gs.remoteControlEnabled
                  ? { text: gs.remoteControlHostname || '활성', tone: 'ok' }
                  : { text: '비활성', tone: 'muted' }
              }
            />
            <PolicyTile
              icon={<CheckCircle2 size={12} />}
              label="전역 허용 권한"
              raw={`${grants.length} entries`}
              display={{
                text: `${grants.length}개 규칙`,
                tone: grants.length > 0 ? 'ok' : 'muted',
              }}
            />
          </div>
        ) : (
          <div className="muted">설정을 불러오는 중...</div>
        )}

        {grants.length > 0 && (
          <div style={{ marginTop: 12 }}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
              <span className="field-label" style={{ marginBottom: 0 }}>
                허용된 글로벌 권한 ({grants.length})
              </span>
              {grants.length > 6 && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setShowAllGrants((v) => !v)}
                >
                  {showAllGrants ? '접기' : `+${grants.length - 6}개 더 보기`}
                </button>
              )}
            </div>
            <div className="row" style={{ gap: 5 }}>
              {visibleGrants.map((grant, i) => (
                <span key={i} className="model-mini-chip">
                  {grant}
                </span>
              ))}
            </div>
          </div>
        )}

        {gs?.cliSettings && (
          <div style={{ marginTop: 10 }}>
            <InfoDisclosure label="CLI 설정 JSON 보기" badge="settings.json">
              <pre className="code-block" style={{ maxHeight: 160 }}>
                {JSON.stringify(gs.cliSettings, null, 2)}
              </pre>
            </InfoDisclosure>
          </div>
        )}
      </div>

      {/* Projects List */}
      <div className="list-stack" style={{ gap: 10 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>등록된 프로젝트 ({projects.length})</strong>
        </div>

        {projects.length === 0 ? (
          <div className="empty-state">등록된 프로젝트가 없습니다.</div>
        ) : (
          projects.map((p) => (
            <div key={p.id} className="item-card">
              <div className="item-title-row">
                <div className="row" style={{ gap: 8, minWidth: 0 }}>
                  <span className="kpi-icon-box">
                    <FolderGit2 size={14} />
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="item-title">{p.name}</span>
                      {p.isWorkspaceOnly && (
                        <span className="pill">Workspace Only</span>
                      )}
                    </div>
                  </div>
                </div>
                <span className="pill mono" title={p.id}>
                  {p.id.slice(0, 8)}
                </span>
              </div>

              {p.folders.length === 0 ? (
                <div className="muted" style={{ fontSize: 12 }}>
                  연결된 로컬 폴더 없음
                </div>
              ) : (
                <div className="list-stack" style={{ gap: 6 }}>
                  {p.folders.map((f) => (
                    <CopyField
                      key={f.uri}
                      value={f.localPath || f.uri}
                      icon={
                        f.exists ? (
                          <CheckCircle2
                            size={13}
                            style={{ color: 'var(--fg-success)' }}
                          />
                        ) : (
                          <XCircle
                            size={13}
                            style={{ color: 'var(--fg-danger)' }}
                          />
                        )
                      }
                      actionSlot={
                        f.isGit ? (
                          <span className="pill pill-info" style={{ fontSize: 10, padding: '1px 6px' }}>
                            <GitBranch size={10} />
                            Git
                          </span>
                        ) : undefined
                      }
                    />
                  ))}
                </div>
              )}

              {Object.keys(p.settings).length > 0 && (
                <InfoDisclosure label="프로젝트 설정 JSON">
                  <pre className="code-block" style={{ maxHeight: 130 }}>
                    {JSON.stringify(p.settings, null, 2)}
                  </pre>
                </InfoDisclosure>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function PolicyTile({
  icon,
  label,
  raw,
  display,
}: {
  icon: React.ReactNode;
  label: string;
  raw: string;
  display: { text: string; tone: 'ok' | 'warn' | 'muted' };
}) {
  const color =
    display.tone === 'ok'
      ? 'var(--fg-success)'
      : display.tone === 'warn'
        ? 'var(--fg-warning)'
        : 'var(--fg-primary)';

  return (
    <div className="policy-tile" title={raw}>
      <div className="policy-tile-head">
        {icon}
        <span className="line-clamp-1">{label}</span>
      </div>
      <div
        className="line-clamp-1"
        style={{
          fontWeight: 600,
          fontSize: 12.5,
          color,
        }}
      >
        {display.text}
      </div>
    </div>
  );
}
