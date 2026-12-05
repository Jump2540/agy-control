import React, { useState } from 'react';
import {
  Bot,
  Clock,
  ExternalLink,
  FileText,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Send,
  Trash2,
} from 'lucide-react';
import type {
  AutomationItem,
  OrchestrationData,
  ProjectItem,
  PromptTemplate,
} from '../../shared/types.js';
import {
  type AppOrBridge,
  callTool,
  openFileInAuxPane,
  sendChatMessage,
} from '../api.js';
import { Modal } from './UiPrimitives.js';

type SubTab = 'automations' | 'templates' | 'agents';

const CRON_PRESETS = [
  { label: '매시간', cron: '0 * * * *' },
  { label: '매일 09:00', cron: '0 9 * * *' },
  { label: '평일 09:00', cron: '0 9 * * 1-5' },
  { label: '매주 월 09:00', cron: '0 9 * * 1' },
];

export function OrchestrationTab({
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
  data: OrchestrationData | null;
  projects: ProjectItem[];
  loading: boolean;
  canMessage: boolean;
  lsConnected: boolean;
  onReload: () => void;
  onToast: (kind: 'info' | 'success' | 'error', msg: string) => void;
}) {
  const [subTab, setSubTab] = useState<SubTab>('automations');

  // Automation Modal
  const [autoModal, setAutoModal] = useState(false);
  const [autoId, setAutoId] = useState('');
  const [autoDisplay, setAutoDisplay] = useState('');
  const [autoDesc, setAutoDesc] = useState('');
  const [autoCron, setAutoCron] = useState('0 9 * * 1-5');
  const [autoPrompt, setAutoPrompt] = useState('');
  const [autoReuse, setAutoReuse] = useState(false);
  const [autoGrants, setAutoGrants] = useState('');

  // Log viewer modal
  const [logModal, setLogModal] = useState<{
    title: string;
    content: string;
  } | null>(null);

  // Template modal & Batch Dispatch
  const [tplModal, setTplModal] = useState(false);
  const [tplEditId, setTplEditId] = useState<string | undefined>(undefined);
  const [tplName, setTplName] = useState('');
  const [tplCat, setTplCat] = useState('Operations');
  const [tplModel, setTplModel] = useState<'flash_lite' | 'flash' | 'pro'>('flash');
  const [tplTags, setTplTags] = useState('');
  const [tplPrompt, setTplPrompt] = useState('');

  const [selectedTplIds, setSelectedTplIds] = useState<string[]>([]);
  const [batchProjectId, setBatchProjectId] = useState('');
  const [dispatching, setDispatching] = useState(false);

  // Custom Agent modal
  const [agentModal, setAgentModal] = useState(false);
  const [agentId, setAgentId] = useState('');
  const [agentContent, setAgentContent] = useState(
    '---\nname: reviewer\ndescription: Code review specialist\n---\n\n# Reviewer Agent\n\n변경사항을 꼼꼼히 리뷰하세요.\n',
  );

  async function handleSaveAutomation(e: React.FormEvent) {
    e.preventDefault();
    try {
      const res = await callTool<{ displayName: string; id: string }>(
        app,
        'app_save_automation',
        {
          id: autoId,
          displayName: autoDisplay,
          description: autoDesc,
          cron: autoCron,
          prompt: autoPrompt,
          reuseConversation: autoReuse,
          accessGrants: autoGrants
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean),
        },
      );
      setAutoModal(false);
      setAutoId('');
      setAutoDisplay('');
      setAutoDesc('');
      setAutoPrompt('');
      setAutoGrants('');
      onToast(
        'success',
        `자동화 '${res.displayName}' 저장 완료! Automations 대시보드에서 활성화하세요.`,
      );
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function inspectLog(sidecarId: string, fileName: string) {
    try {
      const res = await callTool<{ content: string }>(
        app,
        'app_read_sidecar_log',
        { sidecarId, fileName },
      );
      setLogModal({
        title: `${sidecarId} — ${fileName}`,
        content: res.content || '(로그가 비어 있습니다)',
      });
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function handleSaveTemplate(e: React.FormEvent) {
    e.preventDefault();
    try {
      await callTool(app, 'app_save_template', {
        id: tplEditId,
        name: tplName,
        category: tplCat,
        model: tplModel,
        tags: tplTags
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
        prompt: tplPrompt,
      });
      setTplModal(false);
      onToast('success', '프롬프트 템플릿을 저장했습니다.');
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function runSingleTemplate(tpl: PromptTemplate, mode: 'current' | 'new-bg' | 'ls') {
    try {
      if (mode === 'ls') {
        await callTool(app, 'app_create_conversation', {
          title: tpl.name,
          model: tpl.model,
          tags: tpl.tags,
          projectId: batchProjectId || undefined,
          prompt: tpl.prompt,
        });
        onToast('success', `'${tpl.name}' 작업을 새 대화로 실행했습니다.`);
      } else {
        await sendChatMessage(app, tpl.prompt, {
          newBackgroundConversation: mode === 'new-bg',
        });
        onToast(
          'success',
          mode === 'new-bg'
            ? `'${tpl.name}'을(를) 새 백그라운드 대화로 시작했습니다.`
            : `'${tpl.name}'을(를) 현재 대화에 전송했습니다.`,
        );
      }
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  async function runBatchDispatch() {
    if (!data) return;
    const chosen = data.templates.filter((t) => selectedTplIds.includes(t.id));
    if (chosen.length === 0) return;
    try {
      setDispatching(true);
      if (lsConnected) {
        const res = await callTool<{
          results: Array<{ ok: boolean; title?: string; error?: string }>;
        }>(app, 'app_dispatch_batch', {
          tasks: chosen.map((t) => ({
            title: t.name,
            model: t.model,
            tags: [...t.tags, 'batch'],
            projectId: batchProjectId || undefined,
            prompt: t.prompt,
          })),
        });
        const okCount = res.results.filter((r) => r.ok).length;
        onToast(
          okCount === chosen.length ? 'success' : 'info',
          `배치 실행 결과: ${okCount}/${chosen.length}개 작업 시작됨`,
        );
      } else if (canMessage) {
        for (const t of chosen) {
          await sendChatMessage(app, t.prompt, {
            newBackgroundConversation: true,
          });
        }
        onToast('success', `${chosen.length}개 백그라운드 대화를 시작했습니다.`);
      } else {
        throw new Error('LS API 또는 백그라운드 메시지 권한이 필요합니다.');
      }
      setSelectedTplIds([]);
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setDispatching(false);
    }
  }

  async function handleSaveAgent(e: React.FormEvent) {
    e.preventDefault();
    try {
      await callTool(app, 'app_save_custom_agent', {
        scope: 'global',
        id: agentId,
        content: agentContent,
      });
      setAgentModal(false);
      setAgentId('');
      onToast('success', '커스텀 에이전트를 저장했습니다.');
      onReload();
    } catch (err) {
      onToast('error', err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="list-stack" style={{ gap: 12 }}>
      <div className="page-header" style={{ marginBottom: 0 }}>
        <div>
          <h1 className="page-title">에이전트 오케스트레이션 &amp; 자동화</h1>
          <p className="page-subtitle">
            스케줄 자동화(Sidecars), 프롬프트 템플릿 병렬 배치 실행, 커스텀 서브에이전트를 관리합니다.
          </p>
        </div>
        <div className="row">
          <button className="btn btn-sm" onClick={onReload} disabled={loading}>
            <RefreshCw size={13} />
            새로고침
          </button>
          {subTab === 'automations' && (
            <button
              className="btn btn-primary btn-sm"
              onClick={() => setAutoModal(true)}
            >
              <Plus size={13} />새 자동화
            </button>
          )}
          {subTab === 'templates' && (
            <button
              className="btn btn-primary btn-sm"
              onClick={() => {
                setTplEditId(undefined);
                setTplName('');
                setTplCat('Operations');
                setTplModel('flash');
                setTplTags('');
                setTplPrompt('');
                setTplModal(true);
              }}
            >
              <Plus size={13} />새 템플릿
            </button>
          )}
          {subTab === 'agents' && (
            <button
              className="btn btn-primary btn-sm"
              onClick={() => setAgentModal(true)}
            >
              <Plus size={13} />새 에이전트
            </button>
          )}
        </div>
      </div>

      <div className="subtabs">
        <button
          className={`subtab ${subTab === 'automations' ? 'active' : ''}`}
          onClick={() => setSubTab('automations')}
        >
          <span className="row" style={{ gap: 5 }}>
            <Clock size={13} />
            스케줄 자동화 ({data?.automations.length ?? 0})
          </span>
        </button>
        <button
          className={`subtab ${subTab === 'templates' ? 'active' : ''}`}
          onClick={() => setSubTab('templates')}
        >
          <span className="row" style={{ gap: 5 }}>
            <Layers size={13} />
            템플릿 &amp; 배치 실행 ({data?.templates.length ?? 0})
          </span>
        </button>
        <button
          className={`subtab ${subTab === 'agents' ? 'active' : ''}`}
          onClick={() => setSubTab('agents')}
        >
          <span className="row" style={{ gap: 5 }}>
            <Bot size={13} />
            커스텀 에이전트 ({data?.agents.length ?? 0})
          </span>
        </button>
      </div>

      {/* AUTOMATIONS */}
      {subTab === 'automations' && (
        <div className="list-stack">
          <div className="notice info">
            새 자동화를 만든 뒤에는 <span className="mono">config.json</span> 보호
            정책에 따라 Antigravity의 <strong>Automations 대시보드</strong>에서
            직접 활성화해야 스케줄러가 시작됩니다.
            {canMessage && (
              <button
                className="btn btn-sm"
                style={{ marginLeft: 8 }}
                onClick={() =>
                  sendChatMessage(
                    app,
                    'Automations 대시보드를 바로 열 수 있도록 sidecar://dashboard 링크 버튼을 출력해줘.',
                  )
                }
              >
                대시보드 링크 요청
              </button>
            )}
          </div>

          {!data || data.automations.length === 0 ? (
            <div className="empty-state">등록된 자동화 / 사이드카가 없습니다.</div>
          ) : (
            data.automations.map((a: AutomationItem) => (
              <div key={a.id} className="item-card">
                <div className="item-title-row">
                  <div>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="item-title">{a.displayName}</span>
                      <span className="mono pill">{a.id}</span>
                      <span
                        className={`pill ${
                          a.enabled ? 'pill-success' : 'pill-warning'
                        }`}
                      >
                        {a.enabled ? '활성' : '대기(비활성)'}
                      </span>
                      <span className="pill pill-info">{a.kind}</span>
                      {a.reuseConversation && (
                        <span className="pill">대화 재사용</span>
                      )}
                    </div>
                    {a.description && (
                      <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>
                        {a.description}
                      </div>
                    )}
                  </div>
                  <div className="row">
                    <button
                      className="btn btn-sm"
                      onClick={async () => {
                        const res = await openFileInAuxPane(app, a.filePath);
                        if (!res.opened && res.reason) {
                          onToast('info', res.reason);
                        }
                      }}
                    >
                      <ExternalLink size={12} />
                    </button>
                    {a.scope === 'global' && (
                      <button
                        className="btn btn-danger btn-sm"
                        onClick={async () => {
                          await callTool(app, 'app_delete_automation', {
                            id: a.id,
                          });
                          onToast('success', `자동화 '${a.id}' 삭제됨`);
                          onReload();
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>

                {a.cron && (
                  <div className="mono" style={{ fontSize: 11.5 }}>
                    Cron: <span className="pill mono">{a.cron}</span>
                  </div>
                )}
                {a.prompt && (
                  <div
                    className="code-block"
                    style={{ maxHeight: 84, fontSize: 11 }}
                  >
                    {a.prompt}
                  </div>
                )}
                {a.accessGrants.length > 0 && (
                  <div className="row" style={{ fontSize: 11 }}>
                    <span className="muted">허용 권한:</span>
                    {a.accessGrants.map((g) => (
                      <span key={g} className="pill mono">
                        {g}
                      </span>
                    ))}
                  </div>
                )}
                {a.latestLogs.length > 0 && (
                  <div className="row" style={{ fontSize: 11 }}>
                    <span className="muted">최근 로그:</span>
                    {a.latestLogs.slice(0, 4).map((lf) => (
                      <button
                        key={lf.name}
                        className="btn btn-sm"
                        onClick={() => inspectLog(a.id, lf.name)}
                      >
                        <FileText size={11} />
                        {lf.name}
                      </button>
                    ))}
                    <span className="muted">
                      (이벤트 {a.recentEventsCount}건)
                    </span>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {/* TEMPLATES & BATCH */}
      {subTab === 'templates' && (
        <div className="list-stack">
          <div className="card" style={{ padding: 10 }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <div className="row">
                <span style={{ fontWeight: 600 }}>병렬 배치 실행 (Fan-out)</span>
                <select
                  className="select"
                  style={{ width: 'auto', minWidth: 150 }}
                  value={batchProjectId}
                  onChange={(e) => setBatchProjectId(e.target.value)}
                >
                  <option value="">기본 프로젝트</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <button
                className="btn btn-primary btn-sm"
                disabled={
                  selectedTplIds.length === 0 ||
                  dispatching ||
                  (!lsConnected && !canMessage)
                }
                onClick={runBatchDispatch}
              >
                <Play size={12} />
                선택한 {selectedTplIds.length}개 병렬 실행
              </button>
            </div>
          </div>

          {(data?.templates ?? []).map((t: PromptTemplate) => {
            const checked = selectedTplIds.includes(t.id);
            return (
              <div key={t.id} className="item-card">
                <div className="item-title-row">
                  <div className="row" style={{ gap: 8 }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setSelectedTplIds((prev) =>
                          e.target.checked
                            ? [...prev, t.id]
                            : prev.filter((id) => id !== t.id),
                        )
                      }
                    />
                    <div>
                      <div className="row" style={{ gap: 6 }}>
                        <span className="item-title">{t.name}</span>
                        <span className="pill pill-info">{t.category}</span>
                        <span className="mono pill">{t.model}</span>
                        {t.tags.map((tg) => (
                          <span key={tg} className="pill">
                            #{tg}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="row">
                    {canMessage && (
                      <>
                        <button
                          className="btn btn-sm"
                          onClick={() => runSingleTemplate(t, 'current')}
                        >
                          <Send size={12} />
                          현재 대화
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => runSingleTemplate(t, 'new-bg')}
                        >
                          <Play size={12} />새 백그라운드
                        </button>
                      </>
                    )}
                    {lsConnected && (
                      <button
                        className="btn btn-primary btn-sm"
                        onClick={() => runSingleTemplate(t, 'ls')}
                      >
                        <Play size={12} />
                        LS 작업 생성
                      </button>
                    )}
                    <button
                      className="btn btn-sm"
                      onClick={() => {
                        setTplEditId(t.id);
                        setTplName(t.name);
                        setTplCat(t.category);
                        setTplModel(t.model);
                        setTplTags(t.tags.join(', '));
                        setTplPrompt(t.prompt);
                        setTplModal(true);
                      }}
                    >
                      편집
                    </button>
                    <button
                      className="btn btn-danger btn-sm"
                      onClick={async () => {
                        await callTool(app, 'app_delete_template', { id: t.id });
                        onToast('success', '템플릿 삭제됨');
                        onReload();
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                <pre className="code-block" style={{ maxHeight: 90 }}>
                  {t.prompt}
                </pre>
              </div>
            );
          })}
        </div>
      )}

      {/* CUSTOM SUBAGENTS */}
      {subTab === 'agents' && (
        <div className="list-stack">
          {!data || data.agents.length === 0 ? (
            <div className="empty-state">
              등록된 커스텀 서브에이전트(<span className="mono">agents/*.md</span>)가 없습니다.
            </div>
          ) : (
            data.agents.map((ag) => (
              <div key={ag.filePath} className="item-card">
                <div className="item-title-row">
                  <div className="row" style={{ gap: 6 }}>
                    <span className="item-title">{ag.name}</span>
                    <span className="pill pill-info">{ag.scope}</span>
                    <span className="pill">{ag.sourceName}</span>
                  </div>
                  <button
                    className="btn btn-sm"
                    onClick={() => openFileInAuxPane(app, ag.filePath)}
                  >
                    <ExternalLink size={12} />
                  </button>
                </div>
                <pre className="code-block" style={{ maxHeight: 140 }}>
                  {ag.content}
                </pre>
                <div className="mono muted">{ag.filePath}</div>
              </div>
            ))
          )}
        </div>
      )}

      {/* Automation Modal */}
      <Modal
        open={autoModal}
        title="새 스케줄 자동화 만들기"
        onClose={() => setAutoModal(false)}
      >
        <form onSubmit={handleSaveAutomation} className="form-grid">
          <div className="grid-two">
            <div>
              <label className="field-label">자동화 ID (kebab-case)</label>
              <input
                className="input mono"
                placeholder="daily-repo-audit"
                value={autoId}
                onChange={(e) => setAutoId(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="field-label">표시 이름</label>
              <input
                className="input"
                placeholder="Daily Repo Audit"
                value={autoDisplay}
                onChange={(e) => setAutoDisplay(e.target.value)}
                required
              />
            </div>
          </div>
          <div>
            <label className="field-label">설명</label>
            <input
              className="input"
              placeholder="매일 오전 9시 저장소 상태 점검"
              value={autoDesc}
              onChange={(e) => setAutoDesc(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label">
              Cron 스케줄 (타임존: {data?.localTimezone || 'Asia/Seoul'})
            </label>
            <div className="row" style={{ marginBottom: 6 }}>
              {CRON_PRESETS.map((p) => (
                <button
                  type="button"
                  key={p.cron}
                  className="btn btn-sm"
                  onClick={() => setAutoCron(p.cron)}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <input
              className="input mono"
              value={autoCron}
              onChange={(e) => setAutoCron(e.target.value)}
              required
            />
          </div>
          <label className="row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={autoReuse}
              onChange={(e) => setAutoReuse(e.target.checked)}
            />
            같은 대화 이어서 실행 (--reuse-conversation)
          </label>
          <div>
            <label className="field-label">실행 프롬프트</label>
            <textarea
              className="textarea"
              placeholder="스케줄마다 에이전트가 수행할 작업을 명확하게 적으세요..."
              value={autoPrompt}
              onChange={(e) => setAutoPrompt(e.target.value)}
              required
            />
          </div>
          <div>
            <label className="field-label">
              사전 허용 권한 (줄바꿈 구분, 예: command(git status))
            </label>
            <textarea
              className="textarea"
              style={{ minHeight: 68 }}
              placeholder="command(git status)"
              value={autoGrants}
              onChange={(e) => setAutoGrants(e.target.value)}
            />
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setAutoModal(false)}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              sidecar.json 생성
            </button>
          </div>
        </form>
      </Modal>

      {/* Template Modal */}
      <Modal
        open={tplModal}
        title={tplEditId ? '템플릿 편집' : '새 프롬프트 템플릿'}
        onClose={() => setTplModal(false)}
      >
        <form onSubmit={handleSaveTemplate} className="form-grid">
          <div className="grid-two">
            <div>
              <label className="field-label">이름</label>
              <input
                className="input"
                value={tplName}
                onChange={(e) => setTplName(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="field-label">카테고리</label>
              <input
                className="input"
                value={tplCat}
                onChange={(e) => setTplCat(e.target.value)}
                required
              />
            </div>
          </div>
          <div className="grid-two">
            <div>
              <label className="field-label">기본 모델</label>
              <select
                className="select"
                value={tplModel}
                onChange={(e) =>
                  setTplModel(e.target.value as 'flash_lite' | 'flash' | 'pro')
                }
              >
                <option value="flash_lite">flash_lite</option>
                <option value="flash">flash</option>
                <option value="pro">pro</option>
              </select>
            </div>
            <div>
              <label className="field-label">태그 (쉼표 구분)</label>
              <input
                className="input"
                value={tplTags}
                onChange={(e) => setTplTags(e.target.value)}
              />
            </div>
          </div>
          <div>
            <label className="field-label">프롬프트</label>
            <textarea
              className="textarea"
              style={{ minHeight: 150 }}
              value={tplPrompt}
              onChange={(e) => setTplPrompt(e.target.value)}
              required
            />
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setTplModal(false)}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              저장
            </button>
          </div>
        </form>
      </Modal>

      {/* Agent Modal */}
      <Modal
        open={agentModal}
        title="새 커스텀 서브에이전트 생성"
        onClose={() => setAgentModal(false)}
      >
        <form onSubmit={handleSaveAgent} className="form-grid">
          <div>
            <label className="field-label">에이전트 ID (kebab-case)</label>
            <input
              className="input mono"
              placeholder="security-auditor"
              value={agentId}
              onChange={(e) => setAgentId(e.target.value)}
              required
            />
          </div>
          <div>
            <label className="field-label">에이전트 정의 (.md)</label>
            <textarea
              className="textarea"
              style={{ minHeight: 190 }}
              value={agentContent}
              onChange={(e) => setAgentContent(e.target.value)}
              required
            />
          </div>
          <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn"
              onClick={() => setAgentModal(false)}
            >
              취소
            </button>
            <button type="submit" className="btn btn-primary">
              저장
            </button>
          </div>
        </form>
      </Modal>

      {/* Log Viewer Modal */}
      <Modal
        open={Boolean(logModal)}
        title={logModal?.title || ''}
        onClose={() => setLogModal(null)}
      >
        <pre className="code-block" style={{ maxHeight: 420 }}>
          {logModal?.content}
        </pre>
      </Modal>
    </div>
  );
}
