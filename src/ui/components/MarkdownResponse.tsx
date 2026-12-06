import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ArrowUpDown,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  Info,
  LayoutPanelLeft,
  Lightbulb,
  Terminal,
  Workflow,
  X,
} from 'lucide-react';
import {
  type CalloutKind,
  type ChartDataPoint,
  type FileArtifactItem,
  type InlineNode,
  type ListItemAst,
  type MarkdownBlock,
  type MetricCardItem,
  type ProgressBarItem,
  type SourceLinkItem,
  type TableAlign,
  type TimelineStepItem,
  detectTerminalExitStatus,
  extractMermaidFlowNodes,
  formatCodeLanguageLabel,
  formatMathForDisplay,
  inlineNodesToPlainText,
  parseMarkdownBlocks,
  tokenizeCodeLines,
} from '../lib/chat-markdown.js';
import { triggerHaptic } from '../feedback.js';

type ToastFn = (kind: 'info' | 'success' | 'error', msg: string) => void;

async function copyTextSafely(
  text: string,
  successMsg: string,
  onToast?: ToastFn,
): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    triggerHaptic('success');
    onToast?.('success', successMsg);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) {
        triggerHaptic('success');
        onToast?.('success', successMsg);
        return true;
      }
    } catch {
      // Ignore fallback error
    }
    triggerHaptic('error');
    onToast?.('error', '클립보드에 복사할 수 없습니다.');
    return false;
  }
}

function buildSandboxedHtmlDoc(code: string): string {
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">
<style>
  body { margin: 0; padding: 12px 14px; font: 13.5px/1.6 system-ui, sans-serif; color: #1f2328; background: #ffffff; }
  h1,h2,h3 { margin: 0 0 8px; }
  p { margin: 0 0 8px; }
</style>
</head>
<body>${code}</body>
</html>`;
}

function CodeBlockCard({
  language,
  code,
  unclosed,
  onToast,
}: {
  language: string;
  code: string;
  unclosed?: boolean;
  onToast?: ToastFn;
}) {
  const [copied, setCopied] = useState(false);
  const [showPreview, setShowPreview] = useState(false);

  const langSlug = language.trim().toLowerCase();
  const isShell = [
    'bash',
    'sh',
    'zsh',
    'shell',
    'powershell',
    'ps1',
    'cmd',
    'terminal',
    'output',
    'console',
  ].includes(langSlug);
  const terminalExit = useMemo(
    () => (unclosed ? null : detectTerminalExitStatus(code, language)),
    [code, language, unclosed],
  );
  const canPreviewHtml =
    !unclosed &&
    (langSlug === 'html' || langSlug === 'svg') &&
    code.length > 0 &&
    code.length <= 24_000;

  const tokenizedLines = useMemo(
    () => tokenizeCodeLines(code, language),
    [code, language],
  );

  const diffStats = useMemo(() => {
    if (langSlug !== 'diff') return null;
    let added = 0;
    let removed = 0;
    for (const ln of tokenizedLines) {
      if (ln.diffKind === 'add') added += 1;
      else if (ln.diffKind === 'del') removed += 1;
    }
    return { added, removed };
  }, [langSlug, tokenizedLines]);

  async function handleCopy() {
    const ok = await copyTextSafely(code, '코드를 복사했습니다.', onToast);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  }

  return (
    <div className="chat-codebox">
      <div className="chat-codehead">
        <div className="chat-codehead-left">
          {isShell && <Terminal size={13} aria-hidden="true" />}
          <span className="chat-code-lang">{formatCodeLanguageLabel(language)}</span>
          {diffStats && (
            <span className="chat-diff-counts mono">
              <span className="chat-diff-plus">+{diffStats.added}</span>
              <span className="chat-diff-minus">-{diffStats.removed}</span>
            </span>
          )}
          {terminalExit && (
            <span className={`chat-badge ${terminalExit.ok ? 'ok' : 'err'}`}>
              Exit {terminalExit.code}
            </span>
          )}
          {unclosed && <span className="chat-badge ok">작성 중</span>}
        </div>
        <div className="chat-codehead-right">
          {canPreviewHtml && (
            <button
              type="button"
              className={`chat-code-btn ${showPreview ? 'on' : ''}`}
              onClick={() => setShowPreview((p) => !p)}
              title={showPreview ? '코드 보기' : '격리된 HTML 미리보기'}
            >
              {showPreview ? <EyeOff size={12} /> : <Eye size={12} />}
              <span>{showPreview ? '코드' : '미리보기'}</span>
            </button>
          )}
          <button
            type="button"
            className={`chat-code-btn ${copied ? 'on' : ''}`}
            onClick={() => void handleCopy()}
            title="코드 복사"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? '복사됨' : '복사'}</span>
          </button>
        </div>
      </div>

      {showPreview ? (
        <iframe
          className="chat-html-preview"
          title="HTML 미리보기"
          sandbox=""
          srcDoc={buildSandboxedHtmlDoc(code)}
        />
      ) : (
        <pre className={`chat-code-pre ${langSlug === 'diff' ? 'is-diff' : ''}`}>
          <code>
            {tokenizedLines.map((line) => (
              <span
                key={line.lineNumber}
                className={`chat-code-line ${line.diffKind ? `diff-${line.diffKind}` : ''}`}
              >
                {line.tokens.length === 0 ? (
                  '\u200B'
                ) : (
                  line.tokens.map((tok, idx) =>
                    tok.kind === 'plain' ? (
                      <React.Fragment key={idx}>{tok.text}</React.Fragment>
                    ) : (
                      <span key={idx} className={`chat-tok-${tok.kind}`}>
                        {tok.text}
                      </span>
                    ),
                  )
                )}
              </span>
            ))}
          </code>
        </pre>
      )}
    </div>
  );
}

function MermaidFlowCard({
  code,
  unclosed,
  onToast,
}: {
  code: string;
  unclosed?: boolean;
  onToast?: ToastFn;
}) {
  const [showSource, setShowSource] = useState(false);
  const flowNodes = useMemo(() => extractMermaidFlowNodes(code), [code]);

  if (flowNodes.length < 2) {
    return (
      <CodeBlockCard
        language="mermaid"
        code={code}
        unclosed={unclosed}
        onToast={onToast}
      />
    );
  }

  return (
    <div className="chat-card chat-flow-card">
      <div className="chat-card-head">
        <span className="chat-card-title">
          <Workflow size={14} />
          <span>흐름도</span>
          <span className="chat-badge">Mermaid</span>
        </span>
        <button
          type="button"
          className="chat-code-btn"
          onClick={() => setShowSource((v) => !v)}
        >
          <span>{showSource ? '소스 숨기기' : '원본 보기'}</span>
        </button>
      </div>
      <div className="chat-flow">
        {flowNodes.map((node, idx) => (
          <React.Fragment key={`${idx}-${node}`}>
            <span className="chat-flow-node">{node}</span>
            {idx < flowNodes.length - 1 && (
              <span className="chat-flow-arrow" aria-hidden="true">
                →
              </span>
            )}
          </React.Fragment>
        ))}
      </div>
      {showSource && (
        <div style={{ marginTop: 10 }}>
          <CodeBlockCard
            language="mermaid"
            code={code}
            unclosed={unclosed}
            onToast={onToast}
          />
        </div>
      )}
    </div>
  );
}

function isNumericCellText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return /^[+-]?[$₩€£]?[\d,]+(?:\.\d+)?[%sKmMbBgGtT]*$/.test(trimmed);
}

function parseSortableValue(text: string): number | string {
  const cleaned = text.trim().replace(/[$₩€£,%]/g, '');
  if (cleaned && /^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) {
    return Number(cleaned);
  }
  return text.trim().toLowerCase();
}

function detectTableCellStatusTone(
  plain: string,
): 'ok' | 'warn' | 'err' | null {
  const s = plain.trim();
  if (/^(?:완료|통과|성공|PASS|OK|done)$/i.test(s)) return 'ok';
  if (/^(?:진행 중|대기|주의|WARN|pending|running)$/i.test(s)) return 'warn';
  if (/^(?:실패|오류|FAIL|ERR|failed)$/i.test(s)) return 'err';
  return null;
}

function parseStandalonePercentCell(plain: string): number | null {
  const m = plain.trim().match(/^(\d+(?:\.\d+)?)%$/);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return null;
  return Math.max(0, Math.min(100, val));
}

function DataTableCard({
  headers,
  alignments,
  rows,
  onToast,
}: {
  headers: InlineNode[][];
  alignments: TableAlign[];
  rows: InlineNode[][][];
  onToast?: ToastFn;
}) {
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDesc, setSortDesc] = useState(false);

  const sortedRows = useMemo(() => {
    if (sortCol === null) return rows;
    return [...rows].sort((a, b) => {
      const va = parseSortableValue(inlineNodesToPlainText(a[sortCol] ?? []));
      const vb = parseSortableValue(inlineNodesToPlainText(b[sortCol] ?? []));
      let cmp = 0;
      if (typeof va === 'number' && typeof vb === 'number') {
        cmp = va - vb;
      } else {
        cmp = String(va).localeCompare(String(vb), 'ko');
      }
      return sortDesc ? -cmp : cmp;
    });
  }, [rows, sortCol, sortDesc]);

  function handleSort(colIdx: number) {
    triggerHaptic('light');
    if (sortCol === colIdx) {
      if (sortDesc) {
        setSortCol(null);
        setSortDesc(false);
      } else {
        setSortDesc(true);
      }
    } else {
      setSortCol(colIdx);
      setSortDesc(false);
    }
  }

  return (
    <div className="chat-card chat-table-card">
      <div className="chat-scrolltable">
        <table className="chat-table">
          <thead>
            <tr>
              {headers.map((header, idx) => {
                const align = alignments[idx] ?? 'left';
                const active = sortCol === idx;
                return (
                  <th
                    key={idx}
                    className={`align-${align}`}
                    scope="col"
                  >
                    <button
                      type="button"
                      className={`chat-th-sort ${active ? 'active' : ''}`}
                      onClick={() => handleSort(idx)}
                      title="열 정렬"
                    >
                      <span>
                        <InlineRenderer nodes={header} onToast={onToast} />
                      </span>
                      <ArrowUpDown size={11} className="chat-th-sort-icon" />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {sortedRows.map((row, rIdx) => (
              <tr key={rIdx}>
                {row.map((cell, cIdx) => {
                  const plain = inlineNodesToPlainText(cell);
                  const statusTone = detectTableCellStatusTone(plain);
                  const pctVal =
                    statusTone === null ? parseStandalonePercentCell(plain) : null;
                  const numeric =
                    alignments[cIdx] === 'right' || isNumericCellText(plain);
                  return (
                    <td
                      key={cIdx}
                      className={`align-${alignments[cIdx] ?? 'left'} ${numeric ? 'number' : ''}`}
                    >
                      {statusTone ? (
                        <span className={`chat-badge ${statusTone}`}>
                          <span className="chat-badge-dot" aria-hidden="true" />
                          {plain.trim()}
                        </span>
                      ) : pctVal !== null ? (
                        <span className="chat-table-pct-wrap">
                          <span>{plain.trim()}</span>
                          <span className="chat-mini-meter" aria-hidden="true">
                            <i style={{ width: `${pctVal}%` }} />
                          </span>
                        </span>
                      ) : (
                        <InlineRenderer nodes={cell} onToast={onToast} />
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function CalloutCard({
  kind,
  title,
  blocks,
  onToast,
}: {
  kind: CalloutKind;
  title: string;
  blocks: MarkdownBlock[];
  onToast?: ToastFn;
}) {
  const Icon =
    kind === 'tip'
      ? Lightbulb
      : kind === 'warning' || kind === 'caution'
        ? AlertTriangle
        : kind === 'important'
          ? AlertCircle
          : Info;

  return (
    <div className={`chat-notification kind-${kind}`}>
      <span className="chat-notification-icon" aria-hidden="true">
        <Icon size={16} />
      </span>
      <div className="chat-notification-body">
        <strong className="chat-notification-title">{title}</strong>
        {blocks.length > 0 && (
          <div className="chat-notification-text">
            <BlockList blocks={blocks} onToast={onToast} />
          </div>
        )}
      </div>
    </div>
  );
}

function SourceListCard({ items }: { items: SourceLinkItem[] }) {
  return (
    <div className="chat-card chat-sources-card">
      {items.map((item, idx) => {
        const cleanHost = item.domain.replace(/^(?:docs|developer|developers|api|m)\./i, '');
        const badgeChar = (
          item.title.trim()[0] ||
          cleanHost[0] ||
          item.domain[0] ||
          'L'
        ).toUpperCase();
        return (
          <a
            key={`${idx}-${item.href}`}
            className="chat-source-row"
            href={item.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            <span className="chat-source-favicon" aria-hidden="true">
              {badgeChar}
            </span>
            <span className="chat-source-main">
              <span className="chat-source-title">{item.title}</span>
              <span className="chat-source-sub">
                {item.domain}
                {item.subtitle ? ` · ${item.subtitle}` : ''}
              </span>
            </span>
            <ExternalLink size={14} className="chat-source-ext" aria-hidden="true" />
          </a>
        );
      })}
    </div>
  );
}

function ChecklistBlock({
  items,
  onToast,
}: {
  items: ListItemAst[];
  onToast?: ToastFn;
}) {
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});

  function toggle(idx: number, currentChecked: boolean) {
    triggerHaptic('light');
    setOverrides((prev) => ({ ...prev, [idx]: !currentChecked }));
  }

  return (
    <div className="chat-checklist">
      {items.map((item, idx) => {
        const checked = overrides[idx] ?? Boolean(item.checked);
        return (
          <div key={idx} className="chat-check-item">
            <label className={`chat-checkrow ${checked ? 'is-checked' : ''}`}>
              <input
                type="checkbox"
                checked={checked}
                onChange={() => toggle(idx, checked)}
              />
              <span className="chat-check-text">
                <InlineRenderer nodes={item.children} onToast={onToast} />
              </span>
            </label>
            {item.subBlocks && item.subBlocks.length > 0 && (
              <div className="chat-list-sub">
                <BlockList blocks={item.subBlocks} onToast={onToast} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function DetailsAccordion({
  summary,
  blocks,
  defaultOpen,
  onToast,
}: {
  summary: string;
  blocks: MarkdownBlock[];
  defaultOpen?: boolean;
  onToast?: ToastFn;
}) {
  const [open, setOpen] = useState(Boolean(defaultOpen));

  return (
    <div className="chat-details">
      <button
        type="button"
        className="chat-details-summary"
        aria-expanded={open}
        onClick={() => {
          triggerHaptic('light');
          setOpen((v) => !v);
        }}
      >
        <span>{summary}</span>
        <span className="chat-details-plus" aria-hidden="true">
          {open ? '−' : '+'}
        </span>
      </button>
      {open && (
        <div className="chat-details-body">
          <BlockList blocks={blocks} onToast={onToast} />
        </div>
      )}
    </div>
  );
}

function FileLinkChip({
  label,
  path,
  lineRange,
  onToast,
}: {
  label: string;
  path: string;
  lineRange?: string;
  onToast?: ToastFn;
}) {
  const [copied, setCopied] = useState(false);
  const fullDisplay = lineRange ? `${path}#${lineRange}` : path;

  return (
    <button
      type="button"
      className={`chat-file-chip ${copied ? 'copied' : ''}`}
      title={`경로 복사: ${fullDisplay}`}
      onClick={() => {
        void copyTextSafely(fullDisplay, `파일 경로 복사: ${label}`, onToast).then(
          (ok) => {
            if (ok) {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1400);
            }
          },
        );
      }}
    >
      {copied ? (
        <CheckCircle2 size={12} style={{ color: 'var(--chat-green)' }} />
      ) : (
        <FileCode2 size={12} />
      )}
      <span className="chat-file-chip-label">{label}</span>
      {lineRange && <span className="chat-file-chip-line mono">{lineRange}</span>}
    </button>
  );
}

function InlineRenderer({
  nodes,
  onToast,
}: {
  nodes: InlineNode[];
  onToast?: ToastFn;
}) {
  return (
    <>
      {nodes.map((node, idx) => {
        switch (node.type) {
          case 'text':
            return <React.Fragment key={idx}>{node.text}</React.Fragment>;
          case 'strong':
            return (
              <strong key={idx}>
                <InlineRenderer nodes={node.children} onToast={onToast} />
              </strong>
            );
          case 'em':
            return (
              <em key={idx}>
                <InlineRenderer nodes={node.children} onToast={onToast} />
              </em>
            );
          case 'del':
            return (
              <del key={idx}>
                <InlineRenderer nodes={node.children} onToast={onToast} />
              </del>
            );
          case 'underline':
            return (
              <u key={idx}>
                <InlineRenderer nodes={node.children} onToast={onToast} />
              </u>
            );
          case 'code':
            return (
              <code key={idx} className="chat-inline-code">
                {node.code}
              </code>
            );
          case 'kbd':
            return (
              <kbd key={idx} className="chat-kbd">
                {node.label}
              </kbd>
            );
          case 'math':
            return (
              <span key={idx} className="chat-math-inline">
                {formatMathForDisplay(node.tex)}
              </span>
            );
          case 'file':
            return (
              <FileLinkChip
                key={idx}
                label={node.label}
                path={node.path}
                lineRange={node.lineRange}
                onToast={onToast}
              />
            );
          case 'link': {
            const isHash = node.href.startsWith('#');
            return (
              <a
                key={idx}
                className="chat-link"
                href={node.href}
                target={isHash ? undefined : '_blank'}
                rel={isHash ? undefined : 'noopener noreferrer'}
              >
                <InlineRenderer nodes={node.label} onToast={onToast} />
                {!isHash && (
                  <ExternalLink
                    size={11}
                    className="chat-link-ext"
                    aria-hidden="true"
                  />
                )}
              </a>
            );
          }
        }
      })}
    </>
  );
}

function MetricsGridCard({ items }: { items: MetricCardItem[] }) {
  const gridClass = items.length === 2 ? 'chat-grid2' : 'chat-grid3';
  return (
    <div className={gridClass}>
      {items.map((item, idx) => (
        <div key={idx} className="chat-card chat-kpi-card">
          <div className="chat-metric">{item.label}</div>
          <div className="chat-big">{item.value}</div>
          {item.delta && (
            <span className={`chat-delta tone-${item.tone ?? 'muted'}`}>
              {item.delta}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

function ProgressCard({
  title,
  items,
}: {
  title?: string;
  items: ProgressBarItem[];
}) {
  return (
    <div className="chat-card chat-progress-card">
      {title && <div className="chat-progress-title">{title}</div>}
      <div className="chat-progress-list">
        {items.map((item, idx) => (
          <div key={idx} className="chat-progress-item">
            <div className="chat-between small">
              <span>{item.label}</span>
              <span className="mono">{item.valueText ?? `${item.percent}%`}</span>
            </div>
            <div className="chat-meter">
              <i style={{ width: `${item.percent}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function TimelineCard({ items }: { items: TimelineStepItem[] }) {
  return (
    <div className="chat-card">
      <div className="chat-timeline">
        {items.map((step, idx) => (
          <div key={idx} className="chat-step">
            <div className={`chat-step-num status-${step.status}`}>
              {step.status === 'done' ? (
                <Check size={13} />
              ) : step.status === 'err' ? (
                <X size={13} />
              ) : step.status === 'active' ? (
                <span className="chat-step-dot" />
              ) : (
                idx + 1
              )}
            </div>
            <div className="chat-step-text">
              <strong>{step.title}</strong>
              {step.subtitle && (
                <div className="chat-muted-small">{step.subtitle}</div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function InteractiveChartCard({
  title,
  total,
  defaultMode,
  points,
}: {
  title?: string;
  total?: string;
  defaultMode: 'line' | 'bar';
  points: ChartDataPoint[];
}) {
  const [mode, setMode] = useState<'line' | 'bar'>(defaultMode);

  const computedTotal = useMemo(() => {
    if (total) return total;
    const sum = points.reduce((acc, p) => acc + p.value, 0);
    return Number.isInteger(sum) ? sum.toLocaleString() : sum.toFixed(1);
  }, [points, total]);

  const maxVal = useMemo(() => {
    const m = Math.max(...points.map((p) => Math.abs(p.value)), 1);
    return Math.ceil(m * 1.15);
  }, [points]);

  const xLeft = 44;
  const xRight = 504;
  const yTop = 22;
  const yBottom = 175;
  const plotW = xRight - xLeft;
  const plotH = yBottom - yTop;
  const xx = (idx: number) =>
    points.length <= 1
      ? xLeft + plotW / 2
      : xLeft + (idx * plotW) / (points.length - 1);
  const yy = (val: number) => yBottom - (Math.max(0, val) / maxVal) * plotH;
  const barWidth = Math.max(12, Math.min(34, Math.floor(plotW / (points.length * 1.8))));

  return (
    <div className="chat-card">
      <div className="chat-between" style={{ marginBottom: 10 }}>
        <div>
          <div className="chat-metric">{title || '추이 차트'}</div>
          <div className="chat-big">{computedTotal}</div>
        </div>
        <div className="chat-seg" role="tablist" aria-label="차트 형태">
          <button
            type="button"
            className={mode === 'line' ? 'on' : undefined}
            onClick={() => {
              triggerHaptic('light');
              setMode('line');
            }}
          >
            선
          </button>
          <button
            type="button"
            className={mode === 'bar' ? 'on' : undefined}
            onClick={() => {
              triggerHaptic('light');
              setMode('bar');
            }}
          >
            막대
          </button>
        </div>
      </div>

      <svg
        className="chat-chart"
        viewBox="0 0 530 205"
        role="img"
        aria-label={title || '데이터 차트'}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
          const v = Math.round(maxVal * frac);
          const y = yy(v);
          return (
            <React.Fragment key={frac}>
              <line
                className="gridline"
                x1={xLeft}
                y1={y}
                x2={xRight}
                y2={y}
              />
              <text x={xLeft - 9} y={y + 4} textAnchor="end">
                {v}
              </text>
            </React.Fragment>
          );
        })}

        {points.map((pt, idx) => (
          <text key={idx} x={xx(idx)} y={196} textAnchor="middle">
            {pt.label}
          </text>
        ))}

        {mode === 'line' ? (
          <>
            <polyline
              className="series"
              points={points.map((pt, idx) => `${xx(idx)},${yy(pt.value)}`).join(' ')}
            />
            {points.map((pt, idx) => (
              <circle
                key={idx}
                className="point"
                cx={xx(idx)}
                cy={yy(pt.value)}
                r={4}
              >
                <title>{`${pt.label}: ${pt.value}`}</title>
              </circle>
            ))}
          </>
        ) : (
          points.map((pt, idx) => {
            const topY = yy(pt.value);
            return (
              <rect
                key={idx}
                className="bar"
                x={xx(idx) - barWidth / 2}
                y={topY}
                width={barWidth}
                height={Math.max(2, yBottom - topY)}
                rx={3}
              >
                <title>{`${pt.label}: ${pt.value}`}</title>
              </rect>
            );
          })
        )}
      </svg>
    </div>
  );
}

const DONUT_COLORS = [
  'var(--chat-blue)',
  'var(--chat-green)',
  'var(--chat-yellow)',
  'var(--chat-red)',
  'var(--chat-line)',
];

function DonutChartCard({
  title,
  center,
  items,
}: {
  title?: string;
  center?: string;
  items: ChartDataPoint[];
}) {
  const total = Math.max(
    items.reduce((acc, it) => acc + Math.max(0, it.value), 0),
    1,
  );
  let cursor = 0;
  const slices = items.map((it, idx) => {
    const pct = (Math.max(0, it.value) / total) * 100;
    const start = cursor;
    cursor += pct;
    return {
      ...it,
      pct,
      color: DONUT_COLORS[idx % DONUT_COLORS.length],
      segment: `${DONUT_COLORS[idx % DONUT_COLORS.length]} ${start.toFixed(2)}% ${cursor.toFixed(2)}%`,
    };
  });

  const gradient = `conic-gradient(${slices.map((s) => s.segment).join(', ')})`;

  return (
    <div className="chat-card">
      {title && <div className="chat-progress-title">{title}</div>}
      <div className="chat-donut-wrap">
        <div
          className="chat-donut"
          style={{ background: gradient }}
          data-center={center || '100%'}
        />
        <div className="chat-legend">
          {slices.map((s, idx) => (
            <span key={idx} className="chat-legend-item">
              <i className="chat-swatch" style={{ background: s.color }} />
              <span>{s.label}</span>
              <strong className="mono">{Math.round(s.pct)}%</strong>
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

function FileArtifactCard({
  items,
  onToast,
}: {
  items: FileArtifactItem[];
  onToast?: ToastFn;
}) {
  return (
    <div className="chat-file-stack">
      {items.map((item, idx) => (
        <div key={idx} className="chat-card chat-file-card">
          <div className="chat-file-icon" aria-hidden="true">
            <FileText size={18} />
          </div>
          <div className="chat-file-text">
            <div className="chat-filename">{item.name}</div>
            {item.meta && <div className="chat-muted-small">{item.meta}</div>}
          </div>
          <div className="chat-codehead-right">
            {item.path && (
              <button
                type="button"
                className="chat-code-btn"
                title={`경로 복사: ${item.path}`}
                onClick={() =>
                  void copyTextSafely(item.path!, '파일 경로를 복사했습니다.', onToast)
                }
              >
                <Copy size={13} />
              </button>
            )}
            {item.href && (
              <a
                className="chat-code-btn"
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                title="외부 링크 열기"
              >
                <ExternalLink size={13} />
              </a>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function DocumentDraftCard({
  title,
  body,
  onToast,
}: {
  title: string;
  body: string;
  onToast?: ToastFn;
}) {
  const [copied, setCopied] = useState(false);
  const [editedBody, setEditedBody] = useState(body);

  return (
    <div className="chat-document">
      <div className="chat-codehead">
        <div className="chat-codehead-left">
          <FileText size={13} aria-hidden="true" />
          <span className="chat-code-lang">{title}</span>
        </div>
        <button
          type="button"
          className={`chat-code-btn ${copied ? 'on' : ''}`}
          onClick={() => {
            void copyTextSafely(editedBody, '문서 초안을 복사했습니다.', onToast).then(
              (ok) => {
                if (ok) {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1600);
                }
              },
            );
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? '복사됨' : '복사'}</span>
        </button>
      </div>
      <div
        className="chat-docbody"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-label={title}
        onInput={(e) => setEditedBody(e.currentTarget.innerText)}
      >
        {body}
      </div>
    </div>
  );
}

function WidgetEmbedCard({
  title,
  path,
  onToast,
}: {
  title: string;
  path: string;
  onToast?: ToastFn;
}) {
  return (
    <div className="chat-card chat-file-card">
      <div className="chat-file-icon" aria-hidden="true">
        <LayoutPanelLeft size={18} />
      </div>
      <div className="chat-file-text">
        <div className="chat-filename">{title}</div>
        <div className="chat-muted-small">
          인라인 HTML 위젯 아티팩트 · 경로 복사 후 PC 브라우저에서 열 수 있습니다
        </div>
      </div>
      <button
        type="button"
        className="chat-code-btn"
        title={`경로 복사: ${path}`}
        onClick={() =>
          void copyTextSafely(path, '위젯 파일 경로를 복사했습니다.', onToast)
        }
      >
        <Copy size={13} />
        <span>경로</span>
      </button>
    </div>
  );
}

function FollowUpButtons({
  items,
  onFollowUp,
}: {
  items: string[];
  onFollowUp?: (prompt: string) => void;
}) {
  return (
    <div className="chat-followups">
      {items.map((prompt, idx) => (
        <button
          key={idx}
          type="button"
          className="chat-followup-btn"
          onClick={() => {
            triggerHaptic('light');
            onFollowUp?.(prompt);
          }}
        >
          <span>{prompt}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

function BlockList({
  blocks,
  onToast,
  onFollowUp,
}: {
  blocks: MarkdownBlock[];
  onToast?: ToastFn;
  onFollowUp?: (prompt: string) => void;
}) {
  return (
    <>
      {blocks.map((block, idx) => {
        switch (block.type) {
          case 'heading': {
            if (block.level === 1) {
              return (
                <h1 key={idx} className="chat-h1">
                  <InlineRenderer nodes={block.children} onToast={onToast} />
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2 key={idx} className="chat-h2">
                  <InlineRenderer nodes={block.children} onToast={onToast} />
                </h2>
              );
            }
            if (block.level === 3) {
              return (
                <h3 key={idx} className="chat-h3">
                  <InlineRenderer nodes={block.children} onToast={onToast} />
                </h3>
              );
            }
            return (
              <h4 key={idx} className="chat-h4">
                <InlineRenderer nodes={block.children} onToast={onToast} />
              </h4>
            );
          }

          case 'paragraph':
            return (
              <p key={idx} className="chat-p">
                <InlineRenderer nodes={block.children} onToast={onToast} />
              </p>
            );

          case 'hr':
            return <hr key={idx} className="chat-rule" />;

          case 'math':
            return (
              <div key={idx} className="chat-math">
                {formatMathForDisplay(block.tex)}
              </div>
            );

          case 'code':
            if (block.language.trim().toLowerCase() === 'mermaid') {
              return (
                <MermaidFlowCard
                  key={idx}
                  code={block.code}
                  unclosed={block.unclosed}
                  onToast={onToast}
                />
              );
            }
            return (
              <CodeBlockCard
                key={idx}
                language={block.language}
                code={block.code}
                unclosed={block.unclosed}
                onToast={onToast}
              />
            );

          case 'table':
            return (
              <DataTableCard
                key={idx}
                headers={block.headers}
                alignments={block.alignments}
                rows={block.rows}
                onToast={onToast}
              />
            );

          case 'blockquote':
            return (
              <blockquote key={idx} className="chat-quote">
                <BlockList blocks={block.blocks} onToast={onToast} />
              </blockquote>
            );

          case 'callout':
            return (
              <CalloutCard
                key={idx}
                kind={block.kind}
                title={block.title}
                blocks={block.blocks}
                onToast={onToast}
              />
            );

          case 'details':
            return (
              <DetailsAccordion
                key={idx}
                summary={block.summary}
                blocks={block.blocks}
                defaultOpen={block.defaultOpen}
                onToast={onToast}
              />
            );

          case 'sources':
            return <SourceListCard key={idx} items={block.items} />;

          case 'metrics':
            return <MetricsGridCard key={idx} items={block.items} />;

          case 'progress':
            return (
              <ProgressCard
                key={idx}
                title={block.title}
                items={block.items}
              />
            );

          case 'timeline':
            return <TimelineCard key={idx} items={block.items} />;

          case 'chart':
            return (
              <InteractiveChartCard
                key={idx}
                title={block.title}
                total={block.total}
                defaultMode={block.mode}
                points={block.points}
              />
            );

          case 'donut':
            return (
              <DonutChartCard
                key={idx}
                title={block.title}
                center={block.center}
                items={block.items}
              />
            );

          case 'file':
            return (
              <FileArtifactCard
                key={idx}
                items={block.items}
                onToast={onToast}
              />
            );

          case 'doc':
            return (
              <DocumentDraftCard
                key={idx}
                title={block.title}
                body={block.body}
                onToast={onToast}
              />
            );

          case 'widget':
            return (
              <WidgetEmbedCard
                key={idx}
                title={block.title}
                path={block.path}
                onToast={onToast}
              />
            );

          case 'followups':
            return (
              <FollowUpButtons
                key={idx}
                items={block.items}
                onFollowUp={onFollowUp}
              />
            );

          case 'list': {
            const hasCheckboxes = block.items.some(
              (it) => it.checked !== undefined,
            );
            if (hasCheckboxes) {
              return (
                <ChecklistBlock
                  key={idx}
                  items={block.items}
                  onToast={onToast}
                />
              );
            }
            const Tag = block.ordered ? 'ol' : 'ul';
            return (
              <Tag
                key={idx}
                className={block.ordered ? 'chat-ol' : 'chat-ul'}
                start={block.ordered && block.start !== 1 ? block.start : undefined}
              >
                {block.items.map((item, itemIdx) => (
                  <li key={itemIdx}>
                    <InlineRenderer nodes={item.children} onToast={onToast} />
                    {item.subBlocks && item.subBlocks.length > 0 && (
                      <div className="chat-list-sub">
                        <BlockList blocks={item.subBlocks} onToast={onToast} />
                      </div>
                    )}
                  </li>
                ))}
              </Tag>
            );
          }
        }
      })}
    </>
  );
}

export function MarkdownResponse({
  text,
  onToast,
  onFollowUp,
}: {
  text: string;
  onToast?: ToastFn;
  onFollowUp?: (prompt: string) => void;
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  return (
    <div className="chat-answer-body">
      <BlockList
        blocks={blocks}
        onToast={onToast}
        onFollowUp={onFollowUp}
      />
    </div>
  );
}
