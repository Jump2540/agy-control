import React from 'react';
import {
  CheckCircle2,
  FolderGit2,
  GitBranch,
  RefreshCw,
  Settings,
  Shield,
  XCircle,
} from 'lucide-react';
import type { ProjectsAndSettingsData } from '../../shared/types.js';

export function ProjectsSettingsTab({
  data,
  loading,
  onReload,
}: {
  data: ProjectsAndSettingsData | null;
  loading: boolean;
  onReload: () => void;
}) {
  const projects = data?.projects ?? [];
  const gs = data?.globalSettings;

  return (
    <div className="list-stack" style={{ gap: 14 }}>
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="page-title">프로젝트 &amp; 환경 설정</h1>
          <p className="page-subtitle">
            등록된 워크스페이스/프로젝트, 폴더 상태, 글로벌 보안·실행 정책을 확인합니다.
          </p>
        </div>
        <button className="btn btn-sm" onClick={onReload} disabled={loading}>
          <RefreshCw size={13} />
          새로고침
        </button>
      </div>

      {/* Global Settings (Read-only) */}
      <div className="card">
        <div className="item-title-row" style={{ marginBottom: 10 }}>
          <div className="row" style={{ gap: 6 }}>
            <Settings size={15} />
            <strong>글로벌 실행 및 보안 정책 (읽기 전용)</strong>
          </div>
          <span className="pill">
            <Shield size={11} />
            config.json 보호됨
          </span>
        </div>

        {gs ? (
          <div className="grid-cards">
            <PolicyBox
              label="Auto Execution Policy"
              value={gs.autoExecutionPolicy ?? '기본값'}
            />
            <PolicyBox
              label="Terminal Sandbox"
              value={
                gs.enableTerminalSandbox === null
                  ? '기본값'
                  : gs.enableTerminalSandbox
                    ? '활성화됨'
                    : '비활성화됨'
              }
            />
            <PolicyBox
              label="Non-Workspace File Access"
              value={gs.nonWorkspaceFileAccessPolicy ?? '기본값'}
            />
            <PolicyBox
              label="Artifact Review Mode"
              value={gs.artifactReviewMode ?? '기본값'}
            />
            <PolicyBox
              label="Remote Control"
              value={
                gs.remoteControlEnabled
                  ? `활성 (${gs.remoteControlHostname || 'host'})`
                  : '비활성'
              }
            />
            <PolicyBox
              label="Global Permission Grants"
              value={`${gs.globalPermissionGrants.length}개 항목`}
            />
          </div>
        ) : (
          <div className="muted">설정을 불러오는 중...</div>
        )}

        {gs && gs.globalPermissionGrants.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <div className="field-label">허용된 글로벌 권한</div>
            <div className="row">
              {gs.globalPermissionGrants.map((grant, i) => (
                <span key={i} className="pill pill-wrap mono">
                  {grant}
                </span>
              ))}
            </div>
          </div>
        )}

        {gs?.cliSettings && (
          <div style={{ marginTop: 12 }}>
            <div className="field-label">Antigravity CLI 설정 (~/.gemini/antigravity-cli/settings.json)</div>
            <pre className="code-block" style={{ maxHeight: 160 }}>
              {JSON.stringify(gs.cliSettings, null, 2)}
            </pre>
          </div>
        )}
      </div>

      {/* Projects List */}
      <div className="list-stack">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <strong>등록된 프로젝트 ({projects.length})</strong>
        </div>

        {projects.length === 0 ? (
          <div className="empty-state">등록된 프로젝트가 없습니다.</div>
        ) : (
          projects.map((p) => (
            <div key={p.id} className="item-card">
              <div className="item-title-row">
                <div className="row" style={{ gap: 6 }}>
                  <FolderGit2 size={15} />
                  <span className="item-title">{p.name}</span>
                  <span className="mono pill">{p.id}</span>
                  {p.isWorkspaceOnly && (
                    <span className="pill">Workspace Only</span>
                  )}
                </div>
              </div>

              {p.folders.length === 0 ? (
                <div className="muted" style={{ fontSize: 12 }}>
                  연결된 로컬 폴더 없음
                </div>
              ) : (
                <div className="list-stack" style={{ gap: 4 }}>
                  {p.folders.map((f) => (
                    <div
                      key={f.uri}
                      className="row"
                      style={{
                        padding: '5px 8px',
                        borderRadius: 6,
                        background: 'var(--bg-primary)',
                        border: '1px solid var(--border-secondary)',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span
                        className="mono"
                        style={{
                          minWidth: 0,
                          flex: '1 1 180px',
                          overflowWrap: 'anywhere',
                        }}
                      >
                        {f.localPath || f.uri}
                      </span>
                      <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                        {f.isGit && (
                          <span className="pill pill-info">
                            <GitBranch size={11} />
                            Git
                          </span>
                        )}
                        {f.exists ? (
                          <span className="pill pill-success">
                            <CheckCircle2 size={11} />
                            정상
                          </span>
                        ) : (
                          <span className="pill pill-danger">
                            <XCircle size={11} />
                            경로 없음
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {Object.keys(p.settings).length > 0 && (
                <pre className="code-block" style={{ maxHeight: 110 }}>
                  {JSON.stringify(p.settings, null, 2)}
                </pre>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function PolicyBox({ label, value }: { label: string; value: string }) {
  return (
    <div
      style={{
        padding: '8px 10px',
        borderRadius: 8,
        background: 'var(--bg-primary)',
        border: '1px solid var(--border-secondary)',
        minWidth: 0,
      }}
    >
      <div className="muted" style={{ fontSize: 11 }}>
        {label}
      </div>
      <div
        className="mono"
        style={{
          fontWeight: 600,
          marginTop: 2,
          fontSize: 11.5,
          overflowWrap: 'anywhere',
          wordBreak: 'break-word',
          lineHeight: 1.35,
        }}
      >
        {value}
      </div>
    </div>
  );
}
