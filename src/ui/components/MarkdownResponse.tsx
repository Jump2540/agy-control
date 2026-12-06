import React, {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpDown,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Info,
  LayoutGrid,
  LayoutPanelLeft,
  Lightbulb,
  Maximize2,
  Table2,
  Terminal,
  Workflow,
  X,
} from 'lucide-react';
import {
  type CalloutKind,
  type ChartDataPoint,
  type FileArtifactItem,
  type FollowUpSuggestion,
  type ImageAssetItem,
  type InlineNode,
  type ListItemAst,
  type MarkdownBlock,
  type MetricCardItem,
  type ProgressBarItem,
  type SourceLinkItem,
  type SpecListItem,
  type TableAlign,
  type TimelineStepItem,
  classifyImageSource,
  detectTerminalExitStatus,
  extractMermaidFlowNodes,
  formatCodeLanguageLabel,
  formatMathForDisplay,
  inlineNodesToPlainText,
  isImageFilePath,
  parseMarkdownBlocks,
  partitionMarkdownForSummary,
  tokenizeCodeLines,
} from '../lib/chat-markdown.js';
import {
  type AppOrBridge,
  type FilePreviewPayload,
  callTool,
  openFileInAuxPane,
  resolveDataUrlForEmbed,
} from '../api.js';
import { triggerHaptic } from '../feedback.js';
import {
  ImageLightbox,
  type LightboxItem,
  MediaThumbnail,
} from './ImageLightbox.js';

interface MarkdownRenderCtxValue {
  app?: AppOrBridge;
  conversationId?: string;
  onOpenLightbox?: (items: LightboxItem[], index?: number) => void;
}

const MarkdownRenderCtx = createContext<MarkdownRenderCtxValue>({});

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

function renderTableCellContent(
  cell: InlineNode[],
  onToast?: ToastFn,
): React.ReactNode {
  const plain = inlineNodesToPlainText(cell);
  const statusTone = detectTableCellStatusTone(plain);
  if (statusTone) {
    return (
      <span className={`chat-badge ${statusTone}`}>
        <span className="chat-badge-dot" aria-hidden="true" />
        {plain.trim()}
      </span>
    );
  }
  const pctVal = parseStandalonePercentCell(plain);
  if (pctVal !== null) {
    return (
      <span className="chat-table-pct-wrap">
        <span>{plain.trim()}</span>
        <span className="chat-mini-meter" aria-hidden="true">
          <i style={{ width: `${pctVal}%` }} />
        </span>
      </span>
    );
  }
  return <InlineRenderer nodes={cell} onToast={onToast} />;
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
  const [mobileMode, setMobileMode] = useState<'cards' | 'table'>(
    headers.length >= 3 ? 'cards' : 'table',
  );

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

  const statusColIdx = useMemo(() => {
    if (rows.length === 0) return -1;
    for (let c = 1; c < headers.length; c += 1) {
      const hits = rows.filter((r) =>
        detectTableCellStatusTone(inlineNodesToPlainText(r[c] ?? [])),
      ).length;
      if (hits > 0 && hits >= Math.ceil(rows.length * 0.5)) return c;
    }
    return -1;
  }, [headers.length, rows]);

  return (
    <div className={`chat-card chat-table-card mobile-mode-${mobileMode}`}>
      {headers.length >= 3 && (
        <div className="chat-table-mobile-bar">
          <span className="chat-muted-small mono">{rows.length}행 · {headers.length}열</span>
          <button
            type="button"
            className="chat-code-btn"
            onClick={() => {
              triggerHaptic('light');
              setMobileMode((m) => (m === 'cards' ? 'table' : 'cards'));
            }}
          >
            {mobileMode === 'cards' ? <Table2 size={12} /> : <LayoutGrid size={12} />}
            <span>{mobileMode === 'cards' ? '표 보기' : '카드 보기'}</span>
          </button>
        </div>
      )}

      {/* Desktop / Full Horizontal Table View */}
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
                  const numeric =
                    alignments[cIdx] === 'right' || isNumericCellText(plain);
                  return (
                    <td
                      key={cIdx}
                      className={`align-${alignments[cIdx] ?? 'left'} ${numeric ? 'number' : ''}`}
                    >
                      {renderTableCellContent(cell, onToast)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Narrow Mobile Clean Row Cards (zero 2-char column wrapping) */}
      {headers.length >= 3 && (
        <div className="chat-mobile-rows">
          {sortedRows.map((row, rIdx) => (
            <div key={rIdx} className="chat-mobile-row">
              <div className="chat-mobile-row-head">
                <strong className="chat-mobile-row-title">
                  <InlineRenderer nodes={row[0] ?? []} onToast={onToast} />
                </strong>
                {statusColIdx > 0 && row[statusColIdx] && (
                  <span className="chat-mobile-row-status">
                    {renderTableCellContent(row[statusColIdx], onToast)}
                  </span>
                )}
              </div>
              <div className="chat-mobile-row-meta">
                {row.map((cell, cIdx) => {
                  if (cIdx === 0 || cIdx === statusColIdx) return null;
                  const plain = inlineNodesToPlainText(cell);
                  if (!plain.trim()) return null;
                  const colLabel = inlineNodesToPlainText(headers[cIdx] ?? []);
                  const stacked = plain.trim().length > 24;
                  return (
                    <div
                      key={cIdx}
                      className={`chat-mobile-kv ${stacked ? 'is-stacked' : ''}`}
                    >
                      <span className="chat-mobile-k">{colLabel}</span>
                      <span className="chat-mobile-v">
                        {renderTableCellContent(cell, onToast)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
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
  onFollowUp,
}: {
  items: ListItemAst[];
  onToast?: ToastFn;
  onFollowUp?: (prompt: string) => void;
}) {
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});

  function toggle(idx: number, currentChecked: boolean) {
    triggerHaptic('light');
    setOverrides((prev) => ({ ...prev, [idx]: !currentChecked }));
  }

  const checkedCount = items.reduce(
    (acc, item, idx) =>
      acc + ((overrides[idx] ?? Boolean(item.checked)) ? 1 : 0),
    0,
  );
  const remainingItems = items
    .map((item, idx) => ({
      text: inlineNodesToPlainText(item.children).trim(),
      done: overrides[idx] ?? Boolean(item.checked),
    }))
    .filter((entry) => !entry.done && entry.text.length > 0);

  return (
    <div className="chat-checklist">
      <div className="v6-check-meta">
        <span className="v6-check-count">
          완료 <strong>{checkedCount}</strong> / {items.length}
        </span>
        {onFollowUp && remainingItems.length > 0 && (
          <button
            type="button"
            className="v6-check-follow-btn"
            onClick={() => {
              triggerHaptic('light');
              const preview = remainingItems
                .slice(0, 3)
                .map((it) => it.text)
                .join(', ');
              onFollowUp(
                `남은 체크리스트 항목(${remainingItems.length}건: ${preview})을 이어서 진행해줘.`,
              );
            }}
          >
            <span>남은 항목 진행</span>
            <span aria-hidden="true">↗</span>
          </button>
        )}
      </div>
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
                <BlockList
                  blocks={item.subBlocks}
                  onToast={onToast}
                  onFollowUp={onFollowUp}
                />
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
  const { app, conversationId, onOpenLightbox } = useContext(MarkdownRenderCtx);
  const [copied, setCopied] = useState(false);
  const [opening, setOpening] = useState(false);
  const fullDisplay = lineRange ? `${path}#${lineRange}` : path;
  const isImg = isImageFilePath(path);

  const handleClick = async () => {
    if (isImg && onOpenLightbox) {
      triggerHaptic('light');
      onOpenLightbox(
        [{ src: path, alt: label, isLocalFile: true, conversationId }],
        0,
      );
      return;
    }
    if (app && !opening) {
      setOpening(true);
      try {
        const cleanPath = path.replace(/#L\d+(?:-L?\d+)?$/i, '');
        const res = await openFileInAuxPane(app, cleanPath, { conversationId });
        if (res.opened) {
          triggerHaptic('light');
          return;
        }
      } catch {
        // Fallback to clipboard copy below
      } finally {
        setOpening(false);
      }
    }
    void copyTextSafely(fullDisplay, `파일 경로 복사: ${label}`, onToast).then(
      (ok) => {
        if (ok) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        }
      },
    );
  };

  return (
    <button
      type="button"
      className={`chat-file-chip ${copied ? 'copied' : ''} ${isImg ? 'is-image' : ''}`}
      title={
        isImg
          ? `이미지 보기: ${fullDisplay}`
          : app
            ? `미리보기 열기: ${fullDisplay}`
            : `경로 복사: ${fullDisplay}`
      }
      onClick={() => void handleClick()}
    >
      {copied ? (
        <CheckCircle2 size={12} style={{ color: 'var(--chat-green)' }} />
      ) : isImg ? (
        <ImageIcon size={12} />
      ) : (
        <FileCode2 size={12} />
      )}
      <span className="chat-file-chip-label">{label}</span>
      {lineRange && <span className="chat-file-chip-line mono">{lineRange}</span>}
    </button>
  );
}

function ImageGalleryBlock({
  items,
  onToast,
}: {
  items: ImageAssetItem[];
  onToast?: ToastFn;
}) {
  const { app, conversationId, onOpenLightbox } = useContext(MarkdownRenderCtx);
  const lightboxItems: LightboxItem[] = useMemo(
    () =>
      items.map((it) => ({
        src: it.src,
        alt: it.alt,
        isLocalFile: it.isLocalFile,
        conversationId,
      })),
    [items, conversationId],
  );

  return (
    <div
      className={`v6-img-grid ${items.length === 1 ? 'is-single' : 'is-multi'}`}
    >
      {lightboxItems.map((it, idx) => (
        <MediaThumbnail
          key={`${idx}-${it.src}`}
          item={it}
          app={app}
          variant="card"
          onToast={onToast}
          onOpen={() => onOpenLightbox?.(lightboxItems, idx)}
        />
      ))}
    </div>
  );
}

function InlineRenderer({
  nodes,
  onToast,
}: {
  nodes: InlineNode[];
  onToast?: ToastFn;
}) {
  const { app, conversationId, onOpenLightbox } = useContext(MarkdownRenderCtx);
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
          case 'image': {
            const lbItem: LightboxItem = {
              src: node.src,
              alt: node.alt,
              isLocalFile: node.isLocalFile,
              conversationId,
            };
            return (
              <MediaThumbnail
                key={idx}
                item={lbItem}
                app={app}
                variant="inline"
                onToast={onToast}
                onOpen={() => onOpenLightbox?.([lbItem], 0)}
              />
            );
          }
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
  return (
    <div
      className="v6-compact-metrics"
      style={{
        gridTemplateColumns: `repeat(${Math.min(Math.max(items.length, 1), 3)}, minmax(0, 1fr))`,
      }}
    >
      {items.map((item, idx) => (
        <div key={idx} className="v6-cm-item">
          <div className="chat-metric">{item.label}</div>
          <div className="v6-cm-value-row">
            <div className="chat-big">{item.value}</div>
            {item.delta && (
              <span className={`chat-delta tone-${item.tone ?? 'muted'}`}>
                {item.delta}
              </span>
            )}
          </div>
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
  const { app, conversationId, onOpenLightbox } = useContext(MarkdownRenderCtx);

  const openItemPreview = async (item: FileArtifactItem) => {
    const targetSrc = item.path || item.href;
    if (!targetSrc) return;
    if (isImageFilePath(targetSrc) && onOpenLightbox) {
      triggerHaptic('light');
      onOpenLightbox(
        [
          {
            src: targetSrc,
            alt: item.name,
            isLocalFile: Boolean(item.path) || !/^https?:/i.test(targetSrc),
            conversationId,
          },
        ],
        0,
      );
      return;
    }
    if (app && item.path) {
      const res = await openFileInAuxPane(app, item.path, { conversationId });
      if (res.opened) return;
      onToast?.('error', res.reason || '파일을 열 수 없습니다.');
    }
  };

  return (
    <div className="chat-file-stack">
      {items.map((item, idx) => {
        const targetPath = item.path || item.href || item.name;
        const isImg = isImageFilePath(targetPath);
        const canPreview = Boolean(isImg || (app && item.path));
        return (
          <div key={idx} className="chat-card chat-file-card">
            <div className="chat-file-icon" aria-hidden="true">
              {isImg ? <ImageIcon size={18} /> : <FileText size={18} />}
            </div>
            <div className="chat-file-text">
              <div className="chat-filename">{item.name}</div>
              {item.meta && <div className="chat-muted-small">{item.meta}</div>}
            </div>
            <div className="chat-codehead-right">
              {canPreview && (
                <button
                  type="button"
                  className="chat-code-btn"
                  title={isImg ? `이미지 보기: ${item.name}` : `미리보기: ${item.name}`}
                  onClick={() => void openItemPreview(item)}
                >
                  <Eye size={13} />
                </button>
              )}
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
        );
      })}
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

function SpecListCard({
  items,
  onToast,
}: {
  items: SpecListItem[];
  onToast?: ToastFn;
}) {
  const hasNested = items.some((it) => it.subItems && it.subItems.length > 0);

  if (hasNested) {
    return (
      <div className="chat-spec-groups">
        {items.map((item, idx) => (
          <div key={idx} className="chat-card chat-spec-group">
            {item.title.length > 0 && (
              <div className="chat-spec-group-head">
                <InlineRenderer nodes={item.title} onToast={onToast} />
              </div>
            )}
            {item.description.length > 0 && (
              <div className="chat-spec-desc">
                <InlineRenderer nodes={item.description} onToast={onToast} />
              </div>
            )}
            {item.subItems && item.subItems.length > 0 && (
              <div className="chat-spec-subgrid">
                {item.subItems.map((sub, sIdx) => (
                  <div key={sIdx} className="chat-spec-subcard">
                    {sub.title.length > 0 && (
                      <div className="chat-spec-title">
                        <InlineRenderer nodes={sub.title} onToast={onToast} />
                      </div>
                    )}
                    {sub.description.length > 0 && (
                      <div className="chat-spec-desc">
                        <InlineRenderer nodes={sub.description} onToast={onToast} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="chat-card chat-spec-card">
      {items.map((item, idx) => (
        <div key={idx} className="chat-spec-row">
          {item.title.length > 0 && (
            <div className="chat-spec-title">
              <InlineRenderer nodes={item.title} onToast={onToast} />
            </div>
          )}
          {item.description.length > 0 && (
            <div className="chat-spec-desc">
              <InlineRenderer nodes={item.description} onToast={onToast} />
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

const WIDGET_HTML_CACHE = new Map<string, string>();
const WIDGET_CACHE_MAX = 24;

function formatWidgetDisplayTitle(rawTitle: string): string {
  const clean = (rawTitle || '').trim();
  const verMatch = clean.match(/^v?(\d+)[_.](\d+)[_.](\d+)(?:[_-]?report)?[_-]?widget\.html?$/i);
  if (verMatch) {
    return `v${verMatch[1]}.${verMatch[2]}.${verMatch[3]} 인터랙티브 리포트`;
  }
  if (/widget\.html?$/i.test(clean)) {
    const base = clean
      .replace(/\.html?$/i, '')
      .replace(/[_-]+/g, ' ')
      .trim();
    return base || '인라인 리포트 위젯';
  }
  return clean || '라이브 위젯';
}

function buildInjectedWidgetHtml(
  rawHtml: string,
  widgetId: string,
  isLight: boolean,
): string {
  const tokensCss = isLight
    ? `:root { --background:transparent; --content:#f5f5f5; --card:#ffffff; --sidebar:#f4f4f4; --card-border:#dadada; --border:#e2e2e2; --foreground:#0d0d0d; --muted-foreground:#5c5c5c; --placeholder:#8c8c8c; --code-foreground:#171717; --primary:#111111; --primary-foreground:#ffffff; --secondary:#ececec; --secondary-foreground:#111111; --accent:#e5e5e5; --link:#1f1f1f; --success:#141414; --warning:#525252; --error:#2b2b2b; --chart-1:#141414; --chart-2:#404040; --chart-3:#666666; --chart-4:#8a8a8a; --chart-5:#a8a8a8; --chart-6:#c4c4c4; }`
    : `:root { --background:transparent; --content:#161616; --card:#1b1b1b; --sidebar:#0b0b0b; --card-border:#2e2e2e; --border:#262626; --foreground:#f5f5f5; --muted-foreground:#a3a3a3; --placeholder:#737373; --code-foreground:#e5e5e5; --primary:#ffffff; --primary-foreground:#0a0a0a; --secondary:#232323; --secondary-foreground:#f5f5f5; --accent:#292929; --link:#e5e5e5; --success:#ffffff; --warning:#b8b8b8; --error:#d4d4d4; --chart-1:#f5f5f5; --chart-2:#d4d4d4; --chart-3:#a3a3a3; --chart-4:#7d7d7d; --chart-5:#595959; --chart-6:#3f3f3f; }`;

  const injectBlock = `<style>${tokensCss} html,body{height:auto !important;min-height:0 !important;background:transparent !important;overflow-x:hidden;font-family:-apple-system,BlinkMacSystemFont,'Pretendard','Segoe UI',sans-serif;font-size:14px;}</style>`;
  const resizeScript = `<script>(function(){var id=${JSON.stringify(widgetId)};function measure(){try{if(!document.body)return 0;var els=document.body.children;var maxB=0;for(var i=0;i<els.length;i++){var el=els[i];if(el.tagName==='SCRIPT'||el.tagName==='STYLE')continue;var b=el.getBoundingClientRect().bottom;if(b>maxB)maxB=b;}var h=maxB>0?maxB:document.body.scrollHeight;return Math.ceil(h);}catch(e){return 0;}}function post(){var h=measure();if(h>0)window.parent.postMessage({type:'agy-widget-height',widgetId:id,height:h},'*');}window.addEventListener('load',post);window.addEventListener('resize',post);if(typeof ResizeObserver!=='undefined'&&document.body){new ResizeObserver(post).observe(document.body);}setTimeout(post,70);setTimeout(post,320);})();</script>`;

  let out = rawHtml;
  if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, `${injectBlock}</head>`);
  } else {
    out = `${injectBlock}${out}`;
  }
  if (/<\/body>/i.test(out)) {
    out = out.replace(/<\/body>/i, `${resizeScript}</body>`);
  } else {
    out = `${out}${resizeScript}`;
  }
  return out;
}

function WidgetEmbedCard({
  title,
  path,
  app,
  onToast,
}: {
  title: string;
  path: string;
  app?: AppOrBridge;
  onToast?: ToastFn;
}) {
  const { conversationId } = useContext(MarkdownRenderCtx);
  const widgetId = useId();
  const displayTitle = useMemo(() => formatWidgetDisplayTitle(title), [title]);
  const [htmlSource, setHtmlSource] = useState<string | null>(
    () => WIDGET_HTML_CACHE.get(path) ?? null,
  );
  const [inlinedHtml, setInlinedHtml] = useState<string | null>(
    () => WIDGET_HTML_CACHE.get(path) ?? null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => !WIDGET_HTML_CACHE.has(path));
  const [frameHeight, setFrameHeight] = useState(110);
  const [heightMeasured, setHeightMeasured] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const isHtml = /\.(?:html|htm)$/i.test(path);

  useEffect(() => {
    if (!app || !isHtml) return;
    const cached = WIDGET_HTML_CACHE.get(path);
    if (cached) {
      setHtmlSource(cached);
      setInlinedHtml(cached);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void callTool<FilePreviewPayload>(app, 'app_read_file_preview', {
      filePath: path,
      ...(conversationId ? { conversationId } : {}),
    })
      .then((res) => {
        if (!cancelled && typeof res?.content === 'string') {
          if (WIDGET_HTML_CACHE.size >= WIDGET_CACHE_MAX) {
            const oldest = WIDGET_HTML_CACHE.keys().next().value;
            if (oldest) WIDGET_HTML_CACHE.delete(oldest);
          }
          WIDGET_HTML_CACHE.set(path, res.content);
          setHtmlSource(res.content);
          setInlinedHtml(res.content);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [app, isHtml, path, conversationId]);

  useEffect(() => {
    if (!htmlSource || !app) {
      setInlinedHtml(htmlSource);
      return;
    }
    const imgSrcRe = /(<img\b[^>]*\bsrc\s*=\s*)(["'])([^"']+)\2/gi;
    const matches: Array<{ rawSrc: string; targetSrc: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = imgSrcRe.exec(htmlSource)) !== null) {
      const rawSrc = m[3];
      const classified = classifyImageSource(rawSrc);
      if (classified?.isLocalFile) {
        matches.push({ rawSrc, targetSrc: classified.src });
      }
      if (matches.length >= 12) break;
    }
    if (matches.length === 0) {
      setInlinedHtml(htmlSource);
      return;
    }

    let cancelled = false;
    void (async () => {
      const replacements = new Map<string, string>();
      await Promise.all(
        Array.from(new Set(matches.map((x) => `${x.rawSrc}:::${x.targetSrc}`))).map(
          async (key) => {
            const [rawSrc, targetSrc] = key.split(':::');
            const dataUrl = await resolveDataUrlForEmbed(app, targetSrc, {
              isLocalFile: true,
              conversationId,
            });
            if (dataUrl) replacements.set(rawSrc, dataUrl);
          },
        ),
      );
      if (cancelled || replacements.size === 0) return;
      const updated = htmlSource.replace(
        imgSrcRe,
        (full, prefix: string, quote: string, srcVal: string) => {
          const rep = replacements.get(srcVal);
          return rep ? `${prefix}${quote}${rep}${quote}` : full;
        },
      );
      setInlinedHtml(updated);
    })();

    return () => {
      cancelled = true;
    };
  }, [htmlSource, app, conversationId]);

  useEffect(() => {
    function onMsg(ev: MessageEvent) {
      const data = ev.data as {
        type?: string;
        widgetId?: string;
        height?: number;
      } | null;
      if (
        data?.type === 'agy-widget-height' &&
        data.widgetId === widgetId &&
        typeof data.height === 'number' &&
        Number.isFinite(data.height)
      ) {
        setFrameHeight(Math.max(56, Math.min(460, Math.ceil(data.height + 4))));
        setHeightMeasured(true);
      }
    }
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [widgetId]);

  useEffect(() => {
    if (!fullscreen) return;
    const win =
      typeof window !== 'undefined'
        ? (window as unknown as {
            __agyCloseActiveOverlay?: (() => boolean) | null;
          })
        : null;
    const prev = win?.__agyCloseActiveOverlay;
    if (win) {
      win.__agyCloseActiveOverlay = () => {
        setFullscreen(false);
        return true;
      };
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') setFullscreen(false);
    }
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (win && win.__agyCloseActiveOverlay) {
        win.__agyCloseActiveOverlay = prev ?? null;
      }
    };
  }, [fullscreen]);

  const isLight =
    typeof document !== 'undefined' &&
    document.documentElement.dataset.theme === 'light';

  const themedSrcDoc = useMemo(
    () =>
      inlinedHtml
        ? buildInjectedWidgetHtml(inlinedHtml, widgetId, isLight)
        : null,
    [inlinedHtml, widgetId, isLight],
  );

  if (loading && !themedSrcDoc) {
    return (
      <div className="v6-widget-shell">
        <div className="v6-widget-bar">
          <div className="v6-widget-bar-left">
            <span className="v6-widget-dot is-loading" aria-hidden="true" />
            <span className="v6-widget-title">{displayTitle}</span>
            <span className="v6-widget-tag mono">LOADING</span>
          </div>
        </div>
        <div className="v6-widget-stage is-loading">
          <div className="chat-skeleton" style={{ width: '88%' }} />
          <div className="chat-skeleton" style={{ width: '62%' }} />
        </div>
      </div>
    );
  }

  if (themedSrcDoc && !collapsed) {
    return (
      <>
        <div className="v6-widget-shell">
          <div className="v6-widget-bar">
            <div className="v6-widget-bar-left">
              <span className="v6-widget-dot" aria-hidden="true" />
              <span className="v6-widget-title">{displayTitle}</span>
              <span className="v6-widget-tag mono">LIVE</span>
            </div>
            <div className="v6-widget-bar-actions">
              <button
                type="button"
                className="v6-widget-icon-btn"
                onClick={() => {
                  triggerHaptic('light');
                  setFullscreen(true);
                }}
                title="전체 화면으로 확대"
                aria-label="위젯 전체 화면으로 확대"
              >
                <Maximize2 size={13} />
              </button>
              <button
                type="button"
                className="v6-widget-icon-btn"
                onClick={() => {
                  triggerHaptic('light');
                  setCollapsed(true);
                }}
                title="위젯 접기"
                aria-label="위젯 접기"
              >
                <ChevronUp size={14} />
              </button>
              <button
                type="button"
                className="v6-widget-icon-btn"
                title={`경로 복사: ${path}`}
                aria-label="위젯 파일 경로 복사"
                onClick={() =>
                  void copyTextSafely(path, '위젯 파일 경로를 복사했습니다.', onToast)
                }
              >
                <Copy size={13} />
              </button>
            </div>
          </div>

          <div className={`v6-widget-stage ${heightMeasured ? 'is-ready' : ''}`}>
            <iframe
              className="chat-widget-iframe"
              title={displayTitle}
              sandbox="allow-scripts"
              srcDoc={themedSrcDoc}
              style={{ height: `${frameHeight}px` }}
            />
          </div>
        </div>

        {fullscreen &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              className="v6-widget-modal-backdrop"
              role="dialog"
              aria-modal="true"
              aria-label={displayTitle}
              onClick={(e) => {
                if (e.target === e.currentTarget) setFullscreen(false);
              }}
            >
              <div className="v6-widget-modal">
                <div className="v6-widget-modal-head">
                  <div className="v6-widget-bar-left">
                    <span className="v6-widget-dot" aria-hidden="true" />
                    <span className="v6-widget-title">{displayTitle}</span>
                    <span className="v6-widget-tag mono">EXPANDED</span>
                  </div>
                  <div className="v6-widget-bar-actions">
                    <button
                      type="button"
                      className="v6-widget-icon-btn"
                      title="경로 복사"
                      onClick={() =>
                        void copyTextSafely(path, '위젯 파일 경로를 복사했습니다.', onToast)
                      }
                    >
                      <Copy size={14} />
                    </button>
                    <button
                      type="button"
                      className="v6-widget-icon-btn"
                      title="닫기"
                      aria-label="전체 화면 닫기"
                      onClick={() => setFullscreen(false)}
                    >
                      <X size={15} />
                    </button>
                  </div>
                </div>
                <iframe
                  className="v6-widget-modal-iframe"
                  title={`${displayTitle} 전체 보기`}
                  sandbox="allow-scripts"
                  srcDoc={themedSrcDoc}
                />
              </div>
            </div>,
            document.body,
          )}
      </>
    );
  }

  return (
    <div className="v6-widget-collapsed">
      <div className="v6-widget-bar-left" style={{ minWidth: 0, flex: 1 }}>
        <LayoutPanelLeft size={15} className="muted" aria-hidden="true" />
        <span className="v6-widget-title">{displayTitle}</span>
        {loadError && (
          <span className="chat-muted-small">· 경로 복사 가능</span>
        )}
      </div>
      <div className="v6-widget-bar-actions">
        {themedSrcDoc && collapsed && (
          <button
            type="button"
            className="v6-widget-pill-btn"
            onClick={() => {
              triggerHaptic('light');
              setCollapsed(false);
            }}
          >
            <Eye size={13} />
            <span>펼치기</span>
          </button>
        )}
        <button
          type="button"
          className="v6-widget-icon-btn"
          title={`경로 복사: ${path}`}
          aria-label="위젯 경로 복사"
          onClick={() =>
            void copyTextSafely(path, '위젯 파일 경로를 복사했습니다.', onToast)
          }
        >
          <Copy size={13} />
        </button>
      </div>
    </div>
  );
}

export function FollowUpChipBar({
  items,
  onFollowUp,
  title,
  disabled,
}: {
  items: FollowUpSuggestion[];
  onFollowUp?: (prompt: string) => void;
  title?: string;
  disabled?: boolean;
}) {
  if (!items || items.length === 0) return null;
  return (
    <div className="v6-follow" role="group" aria-label={title || '연관 질문 제안'}>
      {items.map((item, idx) => (
        <button
          key={`${idx}-${item.label}`}
          type="button"
          className="v6-follow-btn"
          title={item.prompt}
          disabled={disabled}
          onClick={() => {
            triggerHaptic('light');
            onFollowUp?.(item.prompt);
          }}
        >
          <span>{item.label}</span>
          <span className="v6-follow-arrow" aria-hidden="true">↗</span>
        </button>
      ))}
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
  const mapped: FollowUpSuggestion[] = items.map((prompt) => ({
    label: prompt,
    prompt,
  }));
  return <FollowUpChipBar items={mapped} onFollowUp={onFollowUp} />;
}

function BlockList({
  blocks,
  app,
  onToast,
  onFollowUp,
  turnId,
  headingStartIndex = 0,
}: {
  blocks: MarkdownBlock[];
  app?: AppOrBridge;
  onToast?: ToastFn;
  onFollowUp?: (prompt: string) => void;
  turnId?: string;
  headingStartIndex?: number;
}) {
  let headingCounter = headingStartIndex;

  return (
    <>
      {blocks.map((block, idx) => {
        switch (block.type) {
          case 'heading': {
            const label = inlineNodesToPlainText(block.children).trim();
            const headingDomId =
              turnId && label
                ? `outline-${turnId}-${headingCounter++}`
                : undefined;
            if (block.level === 1) {
              return (
                <h1 key={idx} id={headingDomId} className="chat-h1">
                  <InlineRenderer nodes={block.children} onToast={onToast} />
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2 key={idx} id={headingDomId} className="chat-h2">
                  <InlineRenderer nodes={block.children} onToast={onToast} />
                </h2>
              );
            }
            if (block.level === 3) {
              return (
                <h3 key={idx} id={headingDomId} className="chat-h3">
                  <InlineRenderer nodes={block.children} onToast={onToast} />
                </h3>
              );
            }
            return (
              <h4 key={idx} id={headingDomId} className="chat-h4">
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
                <BlockList
                  blocks={block.blocks}
                  app={app}
                  onToast={onToast}
                  onFollowUp={onFollowUp}
                />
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

          case 'spec_list':
            return (
              <SpecListCard
                key={idx}
                items={block.items}
                onToast={onToast}
              />
            );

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
                app={app}
                onToast={onToast}
              />
            );

          case 'image':
            return (
              <ImageGalleryBlock
                key={idx}
                items={block.items}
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
                  onFollowUp={onFollowUp}
                />
              );
            }
            const isProceduralTimeline =
              block.ordered &&
              block.start === 1 &&
              block.items.length >= 2 &&
              block.items.length <= 6 &&
              block.items.every(
                (it) => inlineNodesToPlainText(it.children).trim().length <= 160,
              );
            if (isProceduralTimeline) {
              return (
                <ol key={idx} className="chat-timeline chat-timeline-ol">
                  {block.items.map((item, itemIdx) => (
                    <li key={itemIdx} className="chat-step">
                      <span className="chat-step-num">{itemIdx + 1}</span>
                      <div className="chat-step-text">
                        <InlineRenderer
                          nodes={item.children}
                          onToast={onToast}
                        />
                        {item.subBlocks && item.subBlocks.length > 0 && (
                          <div className="chat-list-sub">
                            <BlockList
                              blocks={item.subBlocks}
                              onToast={onToast}
                              onFollowUp={onFollowUp}
                            />
                          </div>
                        )}
                      </div>
                    </li>
                  ))}
                </ol>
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
                        <BlockList
                          blocks={item.subBlocks}
                          onToast={onToast}
                          onFollowUp={onFollowUp}
                        />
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
  app,
  conversationId,
  onToast,
  onFollowUp,
  onOpenLightbox,
  turnId,
  compactSummary = false,
  detailsExpanded,
  onToggleDetails,
}: {
  text: string;
  app?: AppOrBridge;
  conversationId?: string;
  onToast?: ToastFn;
  onFollowUp?: (prompt: string) => void;
  onOpenLightbox?: (items: LightboxItem[], index?: number) => void;
  turnId?: string;
  compactSummary?: boolean;
  detailsExpanded?: boolean;
  onToggleDetails?: () => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [localLightbox, setLocalLightbox] = useState<{
    items: LightboxItem[];
    index: number;
  } | null>(null);
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  const partitioned = useMemo(
    () =>
      compactSummary ? partitionMarkdownForSummary(blocks, text) : null,
    [compactSummary, blocks, text],
  );

  const openLightboxHandler =
    onOpenLightbox ??
    ((items: LightboxItem[], index = 0) => {
      setLocalLightbox({ items, index });
    });

  const ctxValue = useMemo<MarkdownRenderCtxValue>(
    () => ({
      app,
      conversationId,
      onOpenLightbox: openLightboxHandler,
    }),
    [app, conversationId, onOpenLightbox],
  );

  const isDetailsOpen =
    detailsExpanded !== undefined ? detailsExpanded : internalOpen;
  const toggleDetails = () => {
    triggerHaptic('light');
    if (onToggleDetails) {
      onToggleDetails();
    } else {
      setInternalOpen((v) => !v);
    }
  };

  if (!partitioned || !partitioned.hasDetails) {
    return (
      <MarkdownRenderCtx.Provider value={ctxValue}>
        <div className="chat-answer-body">
          <BlockList
            blocks={blocks}
            app={app}
            onToast={onToast}
            onFollowUp={onFollowUp}
            turnId={turnId}
          />
          {localLightbox && (
            <ImageLightbox
              items={localLightbox.items}
              initialIndex={localLightbox.index}
              app={app}
              onToast={onToast}
              onClose={() => setLocalLightbox(null)}
            />
          )}
        </div>
      </MarkdownRenderCtx.Provider>
    );
  }

  const { detailStats } = partitioned;
  const metaParts: string[] = [];
  if (detailStats.sectionCount > 0) metaParts.push(`섹션 ${detailStats.sectionCount}`);
  if (detailStats.tableCount > 0) metaParts.push(`표 ${detailStats.tableCount}`);
  if (detailStats.codeCount > 0) metaParts.push(`코드 ${detailStats.codeCount}`);
  if (detailStats.imageCount && detailStats.imageCount > 0) {
    metaParts.push(`이미지 ${detailStats.imageCount}`);
  }
  if (detailStats.fileCount > 0) metaParts.push(`링크·파일 ${detailStats.fileCount}`);
  if (metaParts.length === 0) metaParts.push(`항목 ${detailStats.blockCount}개`);

  return (
    <MarkdownRenderCtx.Provider value={ctxValue}>
      <div className="chat-answer-body">
        <BlockList
          blocks={partitioned.summaryBlocks}
          app={app}
          onToast={onToast}
          onFollowUp={onFollowUp}
          turnId={turnId}
          headingStartIndex={0}
        />

        {!isDetailsOpen ? (
          <button
            type="button"
            className="v6-detail-toggle"
            aria-expanded={false}
            onClick={toggleDetails}
          >
            <span className="v6-detail-toggle-main">
              <span className="v6-detail-toggle-title">자세히 보기</span>
              <span className="v6-detail-toggle-meta">{metaParts.join(' · ')}</span>
            </span>
            <ChevronDown size={15} aria-hidden="true" />
          </button>
        ) : (
          <div className="v6-details-drawer">
            <div className="v6-details-drawer-head">
              <span className="v6-detail-toggle-meta">
                상세 내용 ({metaParts.join(' · ')})
              </span>
              <button
                type="button"
                className="v6-detail-collapse-btn"
                onClick={toggleDetails}
                aria-expanded={true}
              >
                <span>요약만 보기</span>
                <ChevronUp size={13} aria-hidden="true" />
              </button>
            </div>
            <BlockList
              blocks={partitioned.detailBlocks}
              app={app}
              onToast={onToast}
              onFollowUp={onFollowUp}
              turnId={turnId}
              headingStartIndex={partitioned.summaryHeadingCount}
            />
            <button
              type="button"
              className="v6-detail-toggle is-collapse"
              aria-expanded={true}
              onClick={toggleDetails}
            >
              <span className="v6-detail-toggle-title">요약으로 접기</span>
              <ChevronUp size={15} aria-hidden="true" />
            </button>
          </div>
        )}

        {partitioned.trailingFollowUps.length > 0 && (
          <BlockList
            blocks={partitioned.trailingFollowUps}
            app={app}
            onToast={onToast}
            onFollowUp={onFollowUp}
          />
        )}

        {localLightbox && (
          <ImageLightbox
            items={localLightbox.items}
            initialIndex={localLightbox.index}
            app={app}
            onToast={onToast}
            onClose={() => setLocalLightbox(null)}
          />
        )}
      </div>
    </MarkdownRenderCtx.Provider>
  );
}
