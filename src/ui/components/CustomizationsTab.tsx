import React, { useMemo, useState } from 'react';
import {
  Blocks,
  BookOpen,
  ExternalLink,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  Trash2,
  Wand2,
  Webhook,
} from 'lucide-react';
import type {
  CustomizationsInventory,
  HookItem,
  McpServerItem,
  PluginItem,
  ProjectItem,
  RuleItem,
  SkillItem,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  callTool,
  formatBytes,
  openFileInAuxPane,
  sendChatMessage,
} from '../api.js';
import { CopyField, InfoDisclosure, Modal, SegmentedControl } from './UiPrimitives.js';

type SubTab = 'skills' | 'rules' | 'plugins' | 'hooks' | 'mcp';

export function CustomizationsTab({
  app,
  data,
  projects,
  loading,
  canMessage,
  lsConnected,
  onReload,
  onToast,
}: {
  app: AppOrBridge;
  data: CustomizationsInventory | null;
  projects: ProjectItem[];
  loading: boolean;
  canMessage: boolean;
  lsConnected: boolean;
  onReload: () => void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [subTab, setSubTab] = useState<SubTab>('skills');
  const [search, setSearch] = useState('');
  const [scopeFilter, setScopeFilter] = useState<string>('all');

  // Modals
  const [skillModal, setSkillModal] = useState<{
    open: boolean;
    editing?: SkillItem;
  }>({ open: false });
  const [skillScope, setSkillScope] = useState<'global' | 'workspace'>('global');
  const [skillWs, setSkillWs] = useState('');
  const [skillId, setSkillId] = useState('');
  const [skillDesc, setSkillDesc] = useState('');
  const [skillManualOnly, setSkillManualOnly] = useState(false);
  const [skillBody, setSkillBody] = useState('');

  const [ruleModal, setRuleModal] = useState<{
    open: boolean;
    editing?: RuleItem;
  }>({ open: false });
  const [ruleScope, setRuleScope] = useState<'global' | 'workspace'>('global');
  const [ruleWs, setRuleWs] = useState('');
  const [ruleName, setRuleName] = useState('custom-rule.md');
  const [ruleContent, setRuleContent] = useState('');

  const [pluginModal, setPluginModal] = useState(false);
  const [plugName, setPlugName] = useState('');
  const [plugDisplay, setPlugDisplay] = useState('');
  const [plugDesc, setPlugDesc] = useState('');
  const [plugSkill, setPlugSkill] = useState(true);
  const [plugRule, setPlugRule] = useState(true);
  const [plugHooks, setPlugHooks] = useState(false);

  const [hookModal, setHookModal] = useState(false);
  const [hookScope, setHookScope] = useState<'global' | 'workspace'>('global');
  const [hookWs, setHookWs] = useState('');
  const [hookName, setHookName] = useState('');
  const [hookEvent, setHookEvent] = useState<
    | 'SessionStart'
    | 'PreToolUse'
    | 'PostToolUse'
    | 'PreInvocation'
    | 'PostInvocation'
    | 'Stop'
  >('PostToolUse');
  const [hookMatcher, setHookMatcher] = useState('run_command');
  const [hookCommand, setHookCommand] = useState('');
  const [hookTimeout, setHookTimeout] = useState(15);

  const [mcpModal, setMcpModal] = useState(false);
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<'stdio' | 'http'>('stdio');
  const [mcpCommand, setMcpCommand] = useState('node');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');

  const [previewItem, setPreviewItem] = useState<{
    title: string;
    content: string;
  } | null>(null);

  const workspaceFolders = useMemo(() => {
    const folders: Array<{ label: string; path: string }> = [];
    for (const p of projects) {
      for (const f of p.folders) {
        if (f.exists && f.localPath) {
          folders.push({ label: `${p.name} (${f.localPath})`, path: f.localPath });
        }
      }
    }
    return folders;
  }, [projects]);

  const q = search.trim().toLowerCase();

  async function openLocalFile(filePath: string) {
    const res = await openFileInAuxPane(app, filePath);
    if (!res.opened && res.reason) {
      onToast('info', res.reason);
    }
  }

  function openNewSkill(existing?: SkillItem) {
    if (existing) {
      setSkillScope(existing.scope === 'workspace' ? 'workspace' : 'global');
      setSkillId(existing.id);
      setSkillDesc(existing.description);
      setSkillManualOnly(existing.disableModelInvocation);
      setSkillBody(existing.content);
      setSkillModal({ open: true, editing: existing });
    } else {
      setSkillScope('global');
      setSkillWs(workspaceFolders[0]?.path || '');
      setSkillId('');
      setSkillDesc('');
      setSkillManualOnly(false);
      setSkillBody('# 새 스킬 지침\n\n1. 단계별 절차를 작성하세요.\n');
      setSkillModal({ open: true });
    }
  }

  async function handleSaveSkill(e: React.FormEvent) {
    e.preventDefault();
    try {
      await callTool(app, 'app_save_skill', {
        scope: skillScope,
        workspaceDir: skillScope === 'workspace' ? skillWs : undefined,
        id: skillId,
        name: skillId,
        description: skillDesc,
        disableModelInvocation: skillManualOnly,
        body: skillBody,
      });
      setSkillModal({ open: false });
      onToast('success', `스킬 '${skillId}'을(를) 저장했습니다.`);
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDeleteSkill(s: SkillItem) {
    try {
      await callTool(app, 'app_delete_skill', { filePath: s.filePath });
      onToast('success', `스킬 '${s.name}'을(를) 삭제했습니다.`);
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  function openNewRule(existing?: RuleItem) {
    if (existing) {
      setRuleScope(existing.scope === 'workspace' ? 'workspace' : 'global');
      setRuleName(existing.name);
      setRuleContent(existing.content);
      setRuleModal({ open: true, editing: existing });
    } else {
      setRuleScope('global');
      setRuleWs(workspaceFolders[0]?.path || '');
      setRuleName('coding-standards.md');
      setRuleContent('# Rule Title\n\n- 규칙을 입력하세요.\n');
      setRuleModal({ open: true });
    }
  }

  async function handleSaveRule(e: React.FormEvent) {
    e.preventDefault();
    try {
      await callTool(app, 'app_save_rule', {
        filePath: ruleModal.editing?.filePath,
        scope: ruleScope,
        workspaceDir: ruleScope === 'workspace' ? ruleWs : undefined,
        fileName: ruleName,
        content: ruleContent,
      });
      setRuleModal({ open: false });
      onToast('success', '규칙을 저장했습니다.');
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function handleScaffoldPlugin(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await callTool<{ pluginDir: string; dir: string }>(
        app,
        'app_scaffold_plugin',
        {
          name: plugName,
          displayName: plugDisplay,
          description: plugDesc,
          withSkill: plugSkill,
          withRule: plugRule,
          withHooks: plugHooks,
        },
      );
      setPluginModal(false);
      setPlugName('');
      setPlugDisplay('');
      setPlugDesc('');
      onToast('success', `플러그인 생성 완료: ${res.pluginDir}`);
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveHook(e: React.FormEvent) {
    e.preventDefault();
    try {
      await callTool(app, 'app_save_hook', {
        scope: hookScope,
        workspaceDir: hookScope === 'workspace' ? hookWs : undefined,
        hookName,
        event: hookEvent,
        matcher:
          hookEvent === 'PreToolUse' || hookEvent === 'PostToolUse'
            ? hookMatcher
            : undefined,
        command: hookCommand,
        timeout: Number(hookTimeout) || 15,
        enabled: true,
      });
      setHookModal(false);
      setHookName('');
      setHookCommand('');
      onToast('success', '라이프사이클 훅을 추가했습니다.');
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveMcp(e: React.FormEvent) {
    e.preventDefault();
    try {
      await callTool(app, 'app_save_mcp_server', {
        name: mcpName,
        transport: mcpTransport,
        command: mcpTransport === 'stdio' ? mcpCommand : undefined,
        args:
          mcpTransport === 'stdio'
            ? mcpArgs
                .split(/\s+/)
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined,
        url: mcpTransport === 'http' ? mcpUrl : undefined,
      });
      setMcpModal(false);
      setMcpName('');
      setMcpArgs('');
      setMcpUrl('');
      onToast('success', '글로벌 MCP 설정을 저장했습니다.');
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  const filteredSkills = (data?.skills ?? []).filter(
    (s) =>
      (scopeFilter === 'all' || s.scope === scopeFilter) &&
      (!q ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.sourceName.toLowerCase().includes(q)),
  );

  const filteredRules = (data?.rules ?? []).filter(
    (r) =>
      (scopeFilter === 'all' || r.scope === scopeFilter) &&
      (!q ||
        r.name.toLowerCase().includes(q) ||
        r.content.toLowerCase().includes(q)),
  );

  const filteredPlugins = (data?.plugins ?? []).filter(
    (p) =>
      !q ||
      p.name.toLowerCase().includes(q) ||
      p.displayName.toLowerCase().includes(q) ||
      p.description.toLowerCase().includes(q),
  );

  const filteredHooks = (data?.hooks ?? []).filter(
    (h) =>
      (scopeFilter === 'all' || h.scope === scopeFilter) &&
      (!q || h.name.toLowerCase().includes(q)),
  );

  const filteredMcp = (data?.mcpServers ?? []).filter(
    (m) =>
      (scopeFilter === 'all' || m.scope === scopeFilter) &&
      (!q ||
        m.name.toLowerCase().includes(q) ||
        (m.command || '').toLowerCase().includes(q) ||
        (m.url || '').toLowerCase().includes(q)),
  );

  return (
    <div className="list-stack" style={{ gap: 12 }}>
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div className="teco-header-copy">
          <div className="teco-kicker">EXTENSIONS · CAPABILITIES</div>
          <h1 className="page-title">스킬 · 규칙 · MCP</h1>
          <p className="page-subtitle">
            Skills · Rules(24 KB) · Plugins · Hooks · MCP 서버 관리
          </p>
        </div>
        <div className="row">
          <button className="btn btn-sm" onClick={onReload} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            새로고침
          </button>
          {subTab === 'skills' && (
            <button className="btn btn-primary btn-sm" onClick={() => openNewSkill()}>
              <Plus size={13} />새 스킬
            </button>
          )}
          {subTab === 'rules' && (
            <button className="btn btn-primary btn-sm" onClick={() => openNewRule()}>
              <Plus size={13} />새 규칙
            </button>
          )}
          {subTab === 'plugins' && (
            <button
              className="btn btn-primary btn-sm"
              onClick={() => setPluginModal(true)}
            >
              <Plus size={13} />
              플러그인 생성
            </button>
          )}
          {subTab === 'hooks' && (
            <button
              className="btn btn-primary btn-sm"
              onClick={() => {
                setHookWs(workspaceFolders[0]?.path || '');
                setHookModal(true);
              }}
            >
              <Plus size={13} />새 훅
            </button>
          )}
          {subTab === 'mcp' && (
            <button
              className="btn btn-primary btn-sm"
              onClick={() => setMcpModal(true)}
            >
              <Plus size={13} />
              MCP 추가
            </button>
          )}
        </div>
      </div>

      <div>
        <SegmentedControl
          value={subTab}
          onChange={(next) => {
            setSubTab(next);
            setScopeFilter('all');
          }}
          options={[
            { id: 'skills', label: 'Skills', count: data?.skills.length ?? 0, icon: <Wand2 size={13} /> },
            { id: 'rules', label: 'Rules', count: data?.rules.length ?? 0, icon: <BookOpen size={13} /> },
            { id: 'plugins', label: 'Plugins', count: data?.plugins.length ?? 0, icon: <Blocks size={13} /> },
            { id: 'hooks', label: 'Hooks', count: data?.hooks.length ?? 0, icon: <Webhook size={13} /> },
            { id: 'mcp', label: 'MCP', count: data?.mcpServers.length ?? 0, icon: <Server size={13} /> },
          ]}
        />
      </div>

      <div className="row">
        <input
          className="input"
          style={{ flex: '1 1 220px' }}
          placeholder="이름, 설명, 경로 검색..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {subTab !== 'plugins' && (
          <select
            className="select"
            style={{ width: 'auto', minWidth: 130 }}
            value={scopeFilter}
            onChange={(e) => setScopeFilter(e.target.value)}
          >
            <option value="all">모든 범위</option>
            <option value="global">Global</option>
            <option value="workspace">Workspace</option>
            <option value="plugin">Plugin</option>
            {subTab === 'skills' && <option value="builtin">Built-in</option>}
          </select>
        )}
      </div>

      {/* SKILLS */}
      {subTab === 'skills' && (
        <div className="list-stack" style={{ gap: 9 }}>
          {filteredSkills.length === 0 ? (
            <div className="empty-state">조건에 맞는 스킬이 없습니다.</div>
          ) : (
            filteredSkills.map((s) => (
              <div key={`${s.scope}:${s.filePath}`} className="item-card">
                <div className="item-title-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="item-title">/{s.name}</span>
                      <span
                        className={`pill ${
                          s.scope === 'builtin'
                            ? ''
                            : s.scope === 'global'
                              ? 'pill-info'
                              : 'pill-success'
                        }`}
                      >
                        {s.scope}
                      </span>
                      <span className="pill">{s.sourceName}</span>
                      {s.disableModelInvocation && (
                        <span className="pill pill-warning">수동 전용</span>
                      )}
                      {s.hasScripts && <span className="model-mini-chip">scripts/</span>}
                      {s.hasReferences && <span className="model-mini-chip">refs/</span>}
                    </div>
                    <div className="muted line-clamp-2" style={{ fontSize: 12, marginTop: 4 }}>
                      {s.description || '(설명 없음)'}
                    </div>
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    <button
                      className="btn btn-sm"
                      onClick={() =>
                        setPreviewItem({
                          title: `SKILL.md — ${s.name}`,
                          content: s.content,
                        })
                      }
                    >
                      미리보기
                    </button>
                    <button
                      className="btn btn-sm"
                      title="사이드 파일 뷰어로 열기"
                      onClick={() => openLocalFile(s.filePath)}
                    >
                      <ExternalLink size={12} />
                    </button>
                    {(s.scope === 'global' || s.scope === 'workspace') && (
                      <>
                        <button
                          className="btn btn-sm"
                          onClick={() => openNewSkill(s)}
                        >
                          편집
                        </button>
                        <button
                          className="btn btn-danger btn-sm"
                          onClick={() => handleDeleteSkill(s)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <CopyField label="경로" value={s.filePath} />
              </div>
            ))
          )}
        </div>
      )}

      {/* RULES */}
      {subTab === 'rules' && (
        <div className="list-stack" style={{ gap: 9 }}>
          <InfoDisclosure label="규칙 파일 용량 상한 안내" badge="24 KB / 파일">
            Antigravity는 규칙 파일당 <strong>24,000 바이트(24 KB)</strong> 상한을 적용합니다.
            용량이 80%를 넘기면 분할 구성을 권장합니다.
          </InfoDisclosure>
          {filteredRules.length === 0 ? (
            <div className="empty-state">조건에 맞는 규칙 파일이 없습니다.</div>
          ) : (
            filteredRules.map((r) => {
              const ratio = Math.min(100, Math.round((r.sizeBytes / r.maxBytes) * 100));
              const fillClass =
                ratio >= 95 ? 'danger' : ratio >= 80 ? 'warn' : 'success';
              return (
                <div key={r.filePath} className="item-card">
                  <div className="item-title-row">
                    <div>
                      <div className="row" style={{ gap: 6 }}>
                        <span className="item-title">{r.name}</span>
                        <span className="pill pill-info">{r.scope}</span>
                        <span className="pill">{r.sourceName}</span>
                        <span className="mono muted">
                          {formatBytes(r.sizeBytes)} / 24 KB ({ratio}%)
                        </span>
                      </div>
                      {r.description && (
                        <div className="muted line-clamp-2" style={{ fontSize: 12, marginTop: 3 }}>
                          {r.description}
                        </div>
                      )}
                    </div>
                    <div className="row" style={{ gap: 4 }}>
                      <button
                        className="btn btn-sm"
                        onClick={() =>
                          setPreviewItem({ title: r.name, content: r.content })
                        }
                      >
                        보기
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() => openLocalFile(r.filePath)}
                      >
                        <ExternalLink size={12} />
                      </button>
                      {r.scope !== 'plugin' && (
                        <button
                          className="btn btn-sm"
                          onClick={() => openNewRule(r)}
                        >
                          편집
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="progress-track">
                    <div
                      className={`progress-fill ${fillClass}`}
                      style={{ width: `${ratio}%` }}
                    />
                  </div>
                  <CopyField label="경로" value={r.filePath} />
                </div>
              );
            })
          )}
        </div>
      )}

      {/* PLUGINS */}
      {subTab === 'plugins' && (
        <div className="list-stack" style={{ gap: 9 }}>
          <InfoDisclosure label="플러그인 안전 전환 정책" badge="config.json 보호">
            <span className="mono">config.json</span>을 직접 덮어쓰지 않고, 플러그인 활성/비활성
            또는 제거는 Antigravity의 Customizations 페이지에서 라이브로 전환합니다.
          </InfoDisclosure>
          {filteredPlugins.length === 0 ? (
            <div className="empty-state">설치된 플러그인이 없습니다.</div>
          ) : (
            filteredPlugins.map((p: PluginItem) => (
              <div key={`${p.dir}:${p.path}`} className="item-card">
                <div className="item-title-row">
                  <div>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="item-title">{p.displayName || p.name}</span>
                      {p.version && <span className="pill">v{p.version}</span>}
                      <span
                        className={`pill ${
                          p.disabled ? 'pill-warning' : 'pill-success'
                        }`}
                      >
                        {p.disabled ? '비활성' : '활성'}
                      </span>
                      {p.isBuiltin && <span className="pill">Built-in</span>}
                    </div>
                    {p.description && (
                      <div className="muted line-clamp-2" style={{ fontSize: 12, marginTop: 4 }}>
                        {p.description}
                      </div>
                    )}
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    <button
                      className="btn btn-sm"
                      onClick={() =>
                        setPreviewItem({
                          title: `plugin.json — ${p.dir}`,
                          content: p.manifestJson,
                        })
                      }
                    >
                      Manifest
                    </button>
                    {canMessage && (
                      <button
                        className="btn btn-sm"
                        onClick={() =>
                          sendChatMessage(
                            app,
                            `${p.name} 플러그인(${p.dir})을 Customizations 페이지에서 열 수 있는 관리 링크를 띄워줘.`,
                          )
                        }
                      >
                        관리 링크
                      </button>
                    )}
                  </div>
                </div>
                <div className="row" style={{ fontSize: 11, gap: 5 }}>
                  <span className="model-mini-chip">Skills {p.skills.length}</span>
                  <span className="model-mini-chip">Agents {p.agents.length}</span>
                  <span className="model-mini-chip">Rules {p.rules.length}</span>
                  <span className="model-mini-chip">MCP {p.mcpServers.length}</span>
                  {p.hasHooks && <span className="pill pill-info">Hooks 포함</span>}
                </div>
                <CopyField label="경로" value={p.path} />
              </div>
            ))
          )}
        </div>
      )}

      {/* HOOKS */}
      {subTab === 'hooks' && (
        <div className="list-stack" style={{ gap: 9 }}>
          {filteredHooks.length === 0 ? (
            <div className="empty-state">등록된 라이프사이클 훅이 없습니다.</div>
          ) : (
            filteredHooks.map((h: HookItem) => (
              <div key={`${h.filePath}:${h.name}`} className="item-card">
                <div className="item-title-row">
                  <div>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="item-title">{h.name}</span>
                      <span className="pill pill-info">{h.scope}</span>
                      <span
                        className={`pill ${
                          h.enabled ? 'pill-success' : 'pill-warning'
                        }`}
                      >
                        {h.enabled ? '활성' : '비활성'}
                      </span>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    <button
                      className="btn btn-sm"
                      onClick={() => openLocalFile(h.filePath)}
                    >
                      <ExternalLink size={12} />
                    </button>
                    {h.scope !== 'plugin' && (
                      <>
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            await callTool(app, 'app_toggle_hook', {
                              filePath: h.filePath,
                              hookName: h.name,
                              enabled: !h.enabled,
                            });
                            onToast(
                              'success',
                              `훅 '${h.name}' 상태 변경됨`,
                            );
                            onReload();
                          }}
                        >
                          {h.enabled ? '끄기' : '켜기'}
                        </button>
                        <button
                          className="btn btn-danger btn-sm"
                          onClick={async () => {
                            await callTool(app, 'app_delete_hook', {
                              filePath: h.filePath,
                              hookName: h.name,
                            });
                            onToast('success', `훅 '${h.name}' 삭제됨`);
                            onReload();
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <div className="list-stack" style={{ gap: 4 }}>
                  {h.events.map((ev, idx) => (
                    <div
                      key={`${ev.event}-${idx}`}
                      className="mono"
                      style={{
                        padding: '7px 9px',
                        borderRadius: 8,
                        background: 'var(--bg-primary)',
                        border: '1px solid var(--border-secondary)',
                      }}
                    >
                      <strong>{ev.event}</strong>
                      {ev.matcher ? ` [${ev.matcher}]` : ''}
                      {ev.commands.map((c, cIdx) => (
                        <div key={cIdx} className="muted line-clamp-1">
                          → {c.command} {c.timeout ? `(${c.timeout}s)` : ''}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
                <CopyField label="경로" value={h.filePath} />
              </div>
            ))
          )}
        </div>
      )}

      {/* MCP SERVERS */}
      {subTab === 'mcp' && (
        <div className="list-stack" style={{ gap: 9 }}>
          <InfoDisclosure label="MCP 보안 마스킹 정책" badge="env/header 보호">
            <ShieldCheck size={12} style={{ verticalAlign: 'middle', marginRight: 5 }} />
            <span className="mono">env</span> / <span className="mono">headers</span> 비밀 값은
            노출하지 않고 키 이름만 표시합니다.
          </InfoDisclosure>
          {filteredMcp.length === 0 ? (
            <div className="empty-state">설정된 MCP 서버가 없습니다.</div>
          ) : (
            filteredMcp.map((m: McpServerItem) => (
              <div key={`${m.scope}:${m.runtimeName}`} className="item-card">
                <div className="item-title-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="item-title">{m.name}</span>
                      <span className="pill pill-info">{m.transport}</span>
                      <span className="pill">
                        {m.scope === 'plugin' ? m.pluginName || 'Plugin' : 'Global'}
                      </span>
                      {m.disabled && (
                        <span className="pill pill-warning">비활성</span>
                      )}
                    </div>
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    {lsConnected && (
                      <button
                        className="btn btn-sm"
                        title="RefreshMcpServers 호출"
                        onClick={async () => {
                          try {
                            await callTool(app, 'app_refresh_mcp_server', {
                              serverName: m.runtimeName,
                            });
                            onToast(
                              'success',
                              `'${m.runtimeName}' 서버를 재시작했습니다.`,
                            );
                          } catch (err) {
                            onToast(
                              'error',
                              err instanceof Error ? err.message : String(err),
                            );
                          }
                        }}
                      >
                        <RefreshCw size={12} />
                        재시작
                      </button>
                    )}
                    {m.scope === 'global' && (
                      <>
                        <button
                          className="btn btn-sm"
                          onClick={async () => {
                            await callTool(app, 'app_toggle_mcp_server', {
                              name: m.name,
                              disabled: !m.disabled,
                            });
                            onToast(
                              'success',
                              `MCP 서버 '${m.name}' 상태 변경됨`,
                            );
                            onReload();
                          }}
                        >
                          {m.disabled ? '켜기' : '끄기'}
                        </button>
                        <button
                          className="btn btn-danger btn-sm"
                          onClick={async () => {
                            await callTool(app, 'app_delete_mcp_server', {
                              name: m.name,
                            });
                            onToast('success', `MCP 서버 '${m.name}' 삭제됨`);
                            onReload();
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <CopyField
                  label={m.transport === 'http' ? 'URL' : 'CMD'}
                  value={
                    m.transport === 'http'
                      ? m.url || '-'
                      : `${m.command ?? ''} ${(m.args ?? []).join(' ')}`.trim() || '-'
                  }
                />
                {(m.envKeys.length > 0 || m.headerKeys.length > 0) && (
                  <div className="row" style={{ fontSize: 11, gap: 5 }}>
                    {m.envKeys.map((k) => (
                      <span key={k} className="model-mini-chip">
                        env:{k}
                      </span>
                    ))}
                    {m.headerKeys.map((k) => (
                      <span key={k} className="model-mini-chip">
                        header:{k}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* Skill Modal */}
      <Modal
        open={skillModal.open}
        title={skillModal.editing ? `스킬 편집: ${skillModal.editing.name}` : '새 스킬 작성'}
        onClose={() => setSkillModal({ open: false })}
      >
        <form onSubmit={handleSaveSkill} className="form-grid">
          <div className="grid-two">
            <div>
              <label className="field-label">범위</label>
              <select
                className="select"
                value={skillScope}
                disabled={Boolean(skillModal.editing)}
                onChange={(e) =>
                  setSkillScope(e.target.value as 'global' | 'workspace')
                }
              >
                <option value="global">Global (~/.gemini/config/skills)</option>
                <option value="workspace">Workspace (.agents/skills)</option>
              </select>
            </div>
            <div>
              <label className="field-label">스킬 ID (kebab-case)</label>
              <input
                className="input mono"
                placeholder="my-workflow-skill"
                disabled={Boolean(skillModal.editing)}
                value={skillId}
                onChange={(e) => setSkillId(e.target.value)}
                required
              />
            </div>
          </div>
          {skillScope === 'workspace' && !skillModal.editing && (
            <div>
              <label className="field-label">대상 워크스페이스 폴더</label>
              <select
                className="select"
                value={skillWs}
                onChange={(e) => setSkillWs(e.target.value)}
                required
              >
                {workspaceFolders.map((w) => (
                  <option key={w.path} value={w.path}>
                    {w.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div>
            <label className="field-label">트리거 설명 (description)</label>
            <input
              className="input"
              placeholder="언제 이 스킬을 사용해야 하는지 구체적으로 작성"
              value={skillDesc}
              onChange={(e) => setSkillDesc(e.target.value)}
              required
            />
          </div>
          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={skillManualOnly}
              onChange={(e) => setSkillManualOnly(e.target.checked)}
            />
            자동 모델 호출 비활성화 (`/${skillId || 'skill'}` 슬래시 명령으로만 실행)
          </label>
          <div>
            <label className="field-label">SKILL.md 본문</label>
            <textarea
              className="textarea"
              style={{ minHeight: 170 }}
              value={skillBody}
              onChange={(e) => setSkillBody(e.target.value)}
              required
            />
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setSkillModal({ open: false })}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              저장
            </button>
          </div>
        </form>
      </Modal>

      {/* Rule Modal */}
      <Modal
        open={ruleModal.open}
        title={ruleModal.editing ? `규칙 편집: ${ruleModal.editing.name}` : '새 규칙 작성'}
        onClose={() => setRuleModal({ open: false })}
      >
        <form onSubmit={handleSaveRule} className="form-grid">
          {!ruleModal.editing && (
            <>
              <div className="grid-two">
                <div>
                  <label className="field-label">범위</label>
                  <select
                    className="select"
                    value={ruleScope}
                    onChange={(e) =>
                      setRuleScope(e.target.value as 'global' | 'workspace')
                    }
                  >
                    <option value="global">Global (~/.gemini/config/rules)</option>
                    <option value="workspace">Workspace (.agents/rules)</option>
                  </select>
                </div>
                <div>
                  <label className="field-label">파일명 (.md)</label>
                  <input
                    className="input mono"
                    value={ruleName}
                    onChange={(e) => setRuleName(e.target.value)}
                    required
                  />
                </div>
              </div>
              {ruleScope === 'workspace' && (
                <div>
                  <label className="field-label">대상 워크스페이스</label>
                  <select
                    className="select"
                    value={ruleWs}
                    onChange={(e) => setRuleWs(e.target.value)}
                    required
                  >
                    {workspaceFolders.map((w) => (
                      <option key={w.path} value={w.path}>
                        {w.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}
          <div>
            <label className="field-label">
              규칙 내용 ({new Blob([ruleContent]).size.toLocaleString()} / 24,000 bytes)
            </label>
            <textarea
              className="textarea"
              style={{ minHeight: 200 }}
              value={ruleContent}
              onChange={(e) => setRuleContent(e.target.value)}
              required
            />
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setRuleModal({ open: false })}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              저장
            </button>
          </div>
        </form>
      </Modal>

      {/* Plugin Scaffold Modal */}
      <Modal
        open={pluginModal}
        title="새 Antigravity 플러그인 스캐폴드"
        onClose={() => setPluginModal(false)}
      >
        <form onSubmit={handleScaffoldPlugin} className="form-grid">
          <div className="grid-two">
            <div>
              <label className="field-label">플러그인 ID (kebab-case)</label>
              <input
                className="input mono"
                placeholder="team-ops-kit"
                value={plugName}
                onChange={(e) => setPlugName(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="field-label">표시 이름</label>
              <input
                className="input"
                placeholder="Team Ops Kit"
                value={plugDisplay}
                onChange={(e) => setPlugDisplay(e.target.value)}
                required
              />
            </div>
          </div>
          <div>
            <label className="field-label">설명</label>
            <input
              className="input"
              placeholder="팀 워크플로우를 위한 스킬·규칙 묶음"
              value={plugDesc}
              onChange={(e) => setPlugDesc(e.target.value)}
              required
            />
          </div>
          <div className="row">
            <label className="row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={plugSkill}
                onChange={(e) => setPlugSkill(e.target.checked)}
              />
              기본 Skill 포함
            </label>
            <label className="row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={plugRule}
                onChange={(e) => setPlugRule(e.target.checked)}
              />
              기본 Rule(AGENTS.md) 포함
            </label>
            <label className="row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={plugHooks}
                onChange={(e) => setPlugHooks(e.target.checked)}
              />
              빈 hooks.json 포함
            </label>
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setPluginModal(false)}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              생성
            </button>
          </div>
        </form>
      </Modal>

      {/* Hook Modal */}
      <Modal
        open={hookModal}
        title="라이프사이클 훅 추가"
        onClose={() => setHookModal(false)}
      >
        <form onSubmit={handleSaveHook} className="form-grid">
          <div className="grid-two">
            <div>
              <label className="field-label">범위</label>
              <select
                className="select"
                value={hookScope}
                onChange={(e) =>
                  setHookScope(e.target.value as 'global' | 'workspace')
                }
              >
                <option value="global">Global (~/.gemini/config/hooks.json)</option>
                <option value="workspace">Workspace (.agents/hooks.json)</option>
              </select>
            </div>
            <div>
              <label className="field-label">훅 이름</label>
              <input
                className="input mono"
                placeholder="lint-on-edit"
                value={hookName}
                onChange={(e) => setHookName(e.target.value)}
                required
              />
            </div>
          </div>
          {hookScope === 'workspace' && (
            <div>
              <label className="field-label">대상 워크스페이스</label>
              <select
                className="select"
                value={hookWs}
                onChange={(e) => setHookWs(e.target.value)}
                required
              >
                {workspaceFolders.map((w) => (
                  <option key={w.path} value={w.path}>
                    {w.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="grid-two">
            <div>
              <label className="field-label">이벤트</label>
              <select
                className="select"
                value={hookEvent}
                onChange={(e) => setHookEvent(e.target.value as typeof hookEvent)}
              >
                <option value="SessionStart">SessionStart</option>
                <option value="PreToolUse">PreToolUse</option>
                <option value="PostToolUse">PostToolUse</option>
                <option value="PreInvocation">PreInvocation</option>
                <option value="PostInvocation">PostInvocation</option>
                <option value="Stop">Stop</option>
              </select>
            </div>
            <div>
              <label className="field-label">타임아웃 (초)</label>
              <input
                type="number"
                className="input"
                min={1}
                max={300}
                value={hookTimeout}
                onChange={(e) => setHookTimeout(Number(e.target.value))}
              />
            </div>
          </div>
          {(hookEvent === 'PreToolUse' || hookEvent === 'PostToolUse') && (
            <div>
              <label className="field-label">도구 Matcher (정규식)</label>
              <input
                className="input mono"
                placeholder="run_command|edit_file"
                value={hookMatcher}
                onChange={(e) => setHookMatcher(e.target.value)}
              />
            </div>
          )}
          <div>
            <label className="field-label">실행 커맨드</label>
            <input
              className="input mono"
              placeholder="node ./scripts/hook.mjs"
              value={hookCommand}
              onChange={(e) => setHookCommand(e.target.value)}
              required
            />
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setHookModal(false)}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              저장
            </button>
          </div>
        </form>
      </Modal>

      {/* MCP Server Modal */}
      <Modal
        open={mcpModal}
        title="글로벌 MCP 서버 등록"
        onClose={() => setMcpModal(false)}
      >
        <form onSubmit={handleSaveMcp} className="form-grid">
          <div className="grid-two">
            <div>
              <label className="field-label">서버 이름</label>
              <input
                className="input mono"
                placeholder="my-mcp"
                value={mcpName}
                onChange={(e) => setMcpName(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="field-label">전송 방식</label>
              <select
                className="select"
                value={mcpTransport}
                onChange={(e) =>
                  setMcpTransport(e.target.value as 'stdio' | 'http')
                }
              >
                <option value="stdio">Stdio (로컬 실행)</option>
                <option value="http">Streamable HTTP (원격)</option>
              </select>
            </div>
          </div>
          {mcpTransport === 'stdio' ? (
            <>
              <div>
                <label className="field-label">Command</label>
                <input
                  className="input mono"
                  value={mcpCommand}
                  onChange={(e) => setMcpCommand(e.target.value)}
                  required
                />
              </div>
              <div>
                <label className="field-label">Args (공백으로 구분)</label>
                <input
                  className="input mono"
                  placeholder="C:/path/to/server.mjs --flag"
                  value={mcpArgs}
                  onChange={(e) => setMcpArgs(e.target.value)}
                />
              </div>
            </>
          ) : (
            <div>
              <label className="field-label">Endpoint URL</label>
              <input
                className="input mono"
                placeholder="https://example.com/mcp"
                value={mcpUrl}
                onChange={(e) => setMcpUrl(e.target.value)}
                required
              />
            </div>
          )}
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setMcpModal(false)}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              저장
            </button>
          </div>
        </form>
      </Modal>

      {/* Preview Modal */}
      <Modal
        open={Boolean(previewItem)}
        title={previewItem?.title || ''}
        onClose={() => setPreviewItem(null)}
      >
        <pre className="code-block" style={{ maxHeight: 440 }}>
          {previewItem?.content}
        </pre>
      </Modal>
    </div>
  );
}
