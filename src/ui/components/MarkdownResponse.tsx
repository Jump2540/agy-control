import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpDown,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  FileCode2,
  Info,
  Lightbulb,
  Terminal,
  Workflow,
} from 'lucide-react';
import {
  type CalloutKind,
  type InlineNode,
  type ListItemAst,
  type MarkdownBlock,
  type SourceLinkItem,
  type TableAlign,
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
  const isShell = ['bash', 'sh', 'zsh', 'shell', 'powershell', 'ps1', 'cmd'].includes(
    langSlug,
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
                  const numeric =
                    alignments[cIdx] === 'right' || isNumericCellText(plain);
                  return (
                    <td
                      key={cIdx}
                      className={`align-${alignments[cIdx] ?? 'left'} ${numeric ? 'number' : ''}`}
                    >
                      <InlineRenderer nodes={cell} onToast={onToast} />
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

function BlockList({
  blocks,
  onToast,
}: {
  blocks: MarkdownBlock[];
  onToast?: ToastFn;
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
}: {
  text: string;
  onToast?: ToastFn;
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
  return (
    <div className="chat-answer-body">
      <BlockList blocks={blocks} onToast={onToast} />
    </div>
  );
}
