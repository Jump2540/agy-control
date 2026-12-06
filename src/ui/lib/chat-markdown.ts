/**
 * Structured, XSS-safe Markdown AST parser and lightweight code tokenizer
 * for Antigravity chat responses, aligned with the Chat UI Library gallery design.
 */

export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'strong'; children: InlineNode[] }
  | { type: 'em'; children: InlineNode[] }
  | { type: 'del'; children: InlineNode[] }
  | { type: 'underline'; children: InlineNode[] }
  | { type: 'code'; code: string }
  | { type: 'kbd'; label: string }
  | { type: 'math'; tex: string }
  | { type: 'link'; label: InlineNode[]; href: string }
  | { type: 'file'; label: string; path: string; lineRange?: string }
  | { type: 'image'; alt: string; src: string; isLocalFile: boolean };

export interface ImageAssetItem {
  alt: string;
  src: string;
  isLocalFile: boolean;
}

export type TableAlign = 'left' | 'center' | 'right';

export type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

export interface ListItemAst {
  checked?: boolean;
  children: InlineNode[];
  subBlocks?: MarkdownBlock[];
}

export interface SourceLinkItem {
  title: string;
  href: string;
  domain: string;
  subtitle?: string;
}

export interface MetricCardItem {
  label: string;
  value: string;
  delta?: string;
  tone?: 'ok' | 'warn' | 'err' | 'muted';
}

export interface ProgressBarItem {
  label: string;
  percent: number;
  valueText?: string;
}

export interface TimelineStepItem {
  title: string;
  subtitle?: string;
  status: 'done' | 'active' | 'pending' | 'err';
}

export interface ChartDataPoint {
  label: string;
  value: number;
}

export interface FileArtifactItem {
  name: string;
  meta?: string;
  href?: string;
  path?: string;
}

export interface SpecListItem {
  title: InlineNode[];
  description: InlineNode[];
  subItems?: SpecListItem[];
}

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; children: InlineNode[] }
  | { type: 'paragraph'; children: InlineNode[] }
  | { type: 'code'; language: string; code: string; unclosed?: boolean }
  | {
      type: 'table';
      headers: InlineNode[][];
      alignments: TableAlign[];
      rows: InlineNode[][][];
    }
  | { type: 'list'; ordered: boolean; start: number; items: ListItemAst[] }
  | { type: 'blockquote'; blocks: MarkdownBlock[] }
  | {
      type: 'callout';
      kind: CalloutKind;
      title: string;
      blocks: MarkdownBlock[];
    }
  | {
      type: 'details';
      summary: string;
      blocks: MarkdownBlock[];
      defaultOpen?: boolean;
    }
  | { type: 'sources'; items: SourceLinkItem[] }
  | { type: 'metrics'; items: MetricCardItem[] }
  | { type: 'progress'; title?: string; items: ProgressBarItem[] }
  | { type: 'timeline'; items: TimelineStepItem[] }
  | {
      type: 'chart';
      title?: string;
      total?: string;
      mode: 'line' | 'bar';
      points: ChartDataPoint[];
    }
  | {
      type: 'donut';
      title?: string;
      center?: string;
      items: ChartDataPoint[];
    }
  | { type: 'file'; items: FileArtifactItem[] }
  | { type: 'spec_list'; items: SpecListItem[] }
  | { type: 'doc'; title: string; body: string }
  | { type: 'followups'; items: string[] }
  | { type: 'widget'; title: string; path: string }
  | { type: 'image'; items: ImageAssetItem[] }
  | { type: 'math'; tex: string }
  | { type: 'hr' };

export type CodeTokenKind =
  | 'plain'
  | 'kw'
  | 'str'
  | 'comment'
  | 'num'
  | 'prompt'
  | 'err';

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

export interface TokenizedCodeLine {
  lineNumber: number;
  diffKind?: 'add' | 'del' | 'hunk';
  tokens: CodeToken[];
}

const CALLOUT_LABELS: Record<CalloutKind, string> = {
  note: '참고',
  tip: '팁',
  important: '중요',
  warning: '주의',
  caution: '경고',
};

const CODE_KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'default',
  'def',
  'delete',
  'do',
  'elif',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'False',
  'finally',
  'for',
  'from',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'is',
  'lambda',
  'let',
  'match',
  'new',
  'None',
  'not',
  'null',
  'of',
  'or',
  'package',
  'pass',
  'private',
  'protected',
  'public',
  'raise',
  'readonly',
  'return',
  'select',
  'SELECT',
  'FROM',
  'WHERE',
  'JOIN',
  'static',
  'struct',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'True',
  'try',
  'type',
  'typeof',
  'undefined',
  'using',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

/**
 * Validates and classifies a Markdown link target.
 * Rejects dangerous protocols like `javascript:` or `data:`.
 */
export function classifyHref(
  rawHref: string,
):
  | { kind: 'external'; href: string; domain: string }
  | { kind: 'hash'; href: string }
  | { kind: 'file'; path: string; lineRange?: string }
  | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('#')) {
    return { kind: 'hash', href: trimmed };
  }

  if (/^file:\/\//i.test(trimmed)) {
    const withoutScheme = trimmed.replace(/^file:\/\/\/*/i, '');
    const hashIdx = withoutScheme.indexOf('#');
    const rawPath =
      hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
    const lineRange =
      hashIdx >= 0 ? withoutScheme.slice(hashIdx + 1) : undefined;
    let decodedPath = rawPath;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      // Keep undecoded path if percent sequence is literal
    }
    return {
      kind: 'file',
      path: decodedPath,
      lineRange: lineRange || undefined,
    };
  }

  if (/^(https?:|mailto:)/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      return {
        kind: 'external',
        href: url.href,
        domain: url.hostname.replace(/^www\./, '') || trimmed,
      };
    } catch {
      return null;
    }
  }

  return null;
}

const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif|apng)$/i;
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|webp|gif|bmp|ico|avif|apng);base64,[a-z0-9+/=\s]+$/i;

export function isImageFilePath(rawPath: string): boolean {
  const clean = (rawPath || '').trim().split('#')[0].split('?')[0];
  return IMAGE_FILE_EXT_RE.test(clean);
}

export function classifyImageSource(
  rawHref: string,
): { src: string; isLocalFile: boolean } | null {
  let trimmed = (rawHref || '').trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return null;

  if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
    return { src: trimmed.replace(/\s+/g, ''), isLocalFile: false };
  }

  const classified = classifyHref(trimmed);
  if (classified?.kind === 'file') {
    return { src: classified.path, isLocalFile: true };
  }
  if (classified?.kind === 'external' && /^https?:/i.test(classified.href)) {
    return { src: classified.href, isLocalFile: false };
  }

  // Bare local absolute path (Windows `C:\...` or POSIX `/...`) or relative image asset path
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    const clean = trimmed.split('#')[0].split('?')[0];
    if (
      /^(?:[A-Za-z]:[\\/]|\/[^/])/.test(clean) ||
      isImageFilePath(clean)
    ) {
      return { src: clean, isLocalFile: true };
    }
  }

  return null;
}

/**
 * Splits a Markdown table row into trimmed cell strings while respecting
 * inline code spans and escaped pipes (`\|`).
 */
export function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);

  const cells: string[] = [];
  let buf = '';
  let inCode = false;

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      buf += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function parseTableAlignments(line: string): TableAlign[] | null {
  if (!line.includes('-')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;

  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    const trimmed = cell.trim();
    if (!/^:?-{2,}:?$/.test(trimmed)) {
      return null;
    }
    if (trimmed.startsWith(':') && trimmed.endsWith(':')) {
      alignments.push('center');
    } else if (trimmed.endsWith(':')) {
      alignments.push('right');
    } else {
      alignments.push('left');
    }
  }
  return alignments;
}

function isHorizontalRule(line: string): boolean {
  const t = line.trim();
  return /^(?:---+|===+|\*\*\*+|___+)$/.test(t) && !t.startsWith('=');
}

function matchHeading(
  line: string,
): { level: 1 | 2 | 3 | 4; text: string } | null {
  const m = line.match(/^\s{0,3}(#{1,4})\s+(.*?)\s*#*$/);
  if (!m) return null;
  const level = Math.min(4, m[1].length) as 1 | 2 | 3 | 4;
  return { level, text: m[2].trim() };
}

function matchListLine(line: string): {
  indent: number;
  ordered: boolean;
  orderStart: number;
  checked?: boolean;
  text: string;
} | null {
  const unordered = line.match(/^(\s*)[-*+]\s+(.*)$/);
  if (unordered) {
    const indent = unordered[1].replace(/\t/g, '  ').length;
    const rawText = unordered[2];
    const check = rawText.match(/^\[( |x|X)\]\s+(.*)$/);
    if (check) {
      return {
        indent,
        ordered: false,
        orderStart: 1,
        checked: check[1].toLowerCase() === 'x',
        text: check[2],
      };
    }
    return { indent, ordered: false, orderStart: 1, text: rawText };
  }

  const ordered = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
  if (ordered) {
    return {
      indent: ordered[1].replace(/\t/g, '  ').length,
      ordered: true,
      orderStart: Number(ordered[2]) || 1,
      text: ordered[3],
    };
  }

  return null;
}

/**
 * Parses inline formatting constructs cleanly with zero HTML injection.
 */
export function parseInline(text: string, depth = 0): InlineNode[] {
  if (!text) return [];
  if (depth > 8) return [{ type: 'text', text }];

  const nodes: InlineNode[] = [];
  let i = 0;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const last = nodes[nodes.length - 1];
    if (last && last.type === 'text') {
      last.text += chunk;
    } else {
      nodes.push({ type: 'text', text: chunk });
    }
  };

  while (i < text.length) {
    // Escaped punctuation
    if (text[i] === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if ('\\`*_{}[]()#+-.!|~$'.includes(next)) {
        pushText(next);
        i += 2;
        continue;
      }
      // Inline LaTeX math \( ... \)
      if (next === '(') {
        const end = text.indexOf('\\)', i + 2);
        if (end > i + 2) {
          nodes.push({ type: 'math', tex: text.slice(i + 2, end).trim() });
          i = end + 2;
          continue;
        }
      }
    }

    // Inline code `...`
    if (text[i] === '`') {
      let tickCount = 0;
      while (text[i + tickCount] === '`') tickCount += 1;
      const fence = '`'.repeat(tickCount);
      const end = text.indexOf(fence, i + tickCount);
      if (end > i + tickCount) {
        const rawCode = text.slice(i + tickCount, end).trim();
        nodes.push({ type: 'code', code: rawCode });
        i = end + tickCount;
        continue;
      }
    }

    // Inline safe HTML <img src="..." alt="..."> tag
    if (text.slice(i, i + 4).toLowerCase() === '<img' && /[\s/>]/.test(text[i + 4] || '')) {
      const tagEnd = text.indexOf('>', i + 4);
      if (tagEnd > i + 4 && tagEnd - i < 2048) {
        const rawTag = text.slice(i, tagEnd + 1);
        const srcMatch = rawTag.match(/\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const altMatch = rawTag.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
        const rawSrc = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '').trim();
        const imgTarget = classifyImageSource(rawSrc);
        if (imgTarget) {
          const fallbackAlt =
            imgTarget.src.split(/[\\/]/).pop()?.split('?')[0] || 'image';
          nodes.push({
            type: 'image',
            alt: (altMatch?.[1] ?? altMatch?.[2] ?? '').trim() || fallbackAlt,
            src: imgTarget.src,
            isLocalFile: imgTarget.isLocalFile,
          });
          i = tagEnd + 1;
          continue;
        }
      }
    }

    // Markdown links [label](href) or ![alt](href)
    if (
      text[i] === '[' ||
      (text[i] === '!' && i + 1 < text.length && text[i + 1] === '[')
    ) {
      const isImage = text[i] === '!';
      const bracketStart = isImage ? i + 1 : i;
      const closeBracket = findMatchingBracket(text, bracketStart);
      if (
        closeBracket > bracketStart &&
        text[closeBracket + 1] === '('
      ) {
        const closeParen = findMatchingParen(text, closeBracket + 1);
        if (closeParen > closeBracket + 1) {
          const labelStr = text.slice(bracketStart + 1, closeBracket);
          const hrefStr = text
            .slice(closeBracket + 2, closeParen)
            .replace(/\s+"[^"]*"$/, '')
            .trim();
          if (isImage) {
            const imgTarget = classifyImageSource(hrefStr);
            if (imgTarget) {
              const fallbackAlt =
                imgTarget.src.split(/[\\/]/).pop()?.split('?')[0] || 'image';
              nodes.push({
                type: 'image',
                alt: labelStr.trim() || fallbackAlt,
                src: imgTarget.src,
                isLocalFile: imgTarget.isLocalFile,
              });
              i = closeParen + 1;
              continue;
            }
          }
          const target = classifyHref(hrefStr);
          if (target?.kind === 'file') {
            nodes.push({
              type: 'file',
              label: labelStr || target.path.split(/[\\/]/).pop() || target.path,
              path: target.path,
              lineRange: target.lineRange,
            });
            i = closeParen + 1;
            continue;
          }
          if (target?.kind === 'external' || target?.kind === 'hash') {
            nodes.push({
              type: 'link',
              label: parseInline(labelStr || target.href, depth + 1),
              href: target.href,
            });
            i = closeParen + 1;
            continue;
          }
          // Non-safe link falls back cleanly to plain label text
          nodes.push(...parseInline(labelStr, depth + 1));
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bare https:// or http:// URLs
    if (
      (text.startsWith('https://', i) || text.startsWith('http://', i)) &&
      (i === 0 || /[\s(>[{'"`]/.test(text[i - 1]))
    ) {
      const urlMatch = text.slice(i).match(/^https?:\/\/[^\s<>()]+/);
      if (urlMatch) {
        let rawUrl = urlMatch[0];
        let trailing = '';
        while (/[.,;:!?'"\]]$/.test(rawUrl)) {
          trailing = rawUrl.slice(-1) + trailing;
          rawUrl = rawUrl.slice(0, -1);
        }
        const classified = classifyHref(rawUrl);
        if (classified?.kind === 'external') {
          nodes.push({
            type: 'link',
            label: [{ type: 'text', text: classified.href }],
            href: classified.href,
          });
          i += rawUrl.length;
          continue;
        }
      }
    }

    // Inline math $...$ (heuristic skips prices like $100 or $19.99)
    if (text[i] === '$' && text[i + 1] !== '$' && text[i + 1] !== ' ') {
      const end = text.indexOf('$', i + 1);
      if (end > i + 1 && !text.slice(i + 1, end).includes('\n')) {
        const inner = text.slice(i + 1, end);
        const looksLikeCurrency = /^\d[\d,._]*$/.test(inner.trim());
        const endsWithSpace = /\s$/.test(inner);
        if (!looksLikeCurrency && !endsWithSpace) {
          nodes.push({ type: 'math', tex: inner.trim() });
          i = end + 1;
          continue;
        }
      }
    }

    // Simple safe HTML inline tags: <kbd>...</kbd> and <u>...</u>
    if (text.startsWith('<kbd>', i)) {
      const end = text.indexOf('</kbd>', i + 5);
      if (end > i + 5) {
        nodes.push({ type: 'kbd', label: text.slice(i + 5, end).trim() });
        i = end + 6;
        continue;
      }
    }
    if (text.startsWith('<u>', i)) {
      const end = text.indexOf('</u>', i + 3);
      if (end > i + 3) {
        nodes.push({
          type: 'underline',
          children: parseInline(text.slice(i + 3, end), depth + 1),
        });
        i = end + 4;
        continue;
      }
    }

    // Bold+Italic ***...*** or ___...___
    if (text.startsWith('***', i) || text.startsWith('___', i)) {
      const marker = text.slice(i, i + 3);
      const end = text.indexOf(marker, i + 3);
      if (end > i + 3) {
        nodes.push({
          type: 'strong',
          children: [
            {
              type: 'em',
              children: parseInline(text.slice(i + 3, end), depth + 1),
            },
          ],
        });
        i = end + 3;
        continue;
      }
    }

    // Bold **...** or __...__
    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const marker = text.slice(i, i + 2);
      const end = findClosingDoubleMarker(text, marker, i + 2);
      if (end > i + 2) {
        nodes.push({
          type: 'strong',
          children: parseInline(text.slice(i + 2, end), depth + 1),
        });
        i = end + 2;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (text.startsWith('~~', i)) {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        nodes.push({
          type: 'del',
          children: parseInline(text.slice(i + 2, end), depth + 1),
        });
        i = end + 2;
        continue;
      }
    }

    // Italic *...* or _..._ (avoid snake_case underscores inside words)
    if (
      (text[i] === '*' || text[i] === '_') &&
      text[i + 1] &&
      !/\s/.test(text[i + 1])
    ) {
      const marker = text[i];
      const prevChar = i > 0 ? text[i - 1] : ' ';
      const allowOpen =
        marker === '*' || /[\s([{'"]/.test(prevChar);
      if (allowOpen) {
        const end = findClosingSingleMarker(text, marker, i + 1);
        if (end > i + 1) {
          nodes.push({
            type: 'em',
            children: parseInline(text.slice(i + 1, end), depth + 1),
          });
          i = end + 1;
          continue;
        }
      }
    }

    // Consume until next special token start
    let nextSpecial = i + 1;
    while (
      nextSpecial < text.length &&
      !'\\`[!*$~_<h'.includes(text[nextSpecial])
    ) {
      nextSpecial += 1;
    }
    pushText(text.slice(i, nextSpecial));
    i = nextSpecial;
  }

  return nodes;
}

function findMatchingBracket(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    if (text[i] === '\\') {
      i += 1;
      continue;
    }
    if (text[i] === '[') depth += 1;
    else if (text[i] === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    if (text[i] === '\\') {
      i += 1;
      continue;
    }
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingDoubleMarker(
  text: string,
  marker: string,
  startIdx: number,
): number {
  let pos = startIdx;
  while (pos < text.length) {
    const found = text.indexOf(marker, pos);
    if (found === -1) return -1;
    if (text[found - 1] !== '\\' && !/\s/.test(text[found - 1])) {
      return found;
    }
    pos = found + 1;
  }
  return -1;
}

function findClosingSingleMarker(
  text: string,
  marker: string,
  startIdx: number,
): number {
  for (let i = startIdx; i < text.length; i += 1) {
    if (text[i] === '\\') {
      i += 1;
      continue;
    }
    if (text[i] === '`') {
      const endCode = text.indexOf('`', i + 1);
      if (endCode > i) {
        i = endCode;
        continue;
      }
    }
    if (text[i] === marker && text[i + 1] !== marker) {
      if (/\s/.test(text[i - 1])) continue;
      if (
        marker === '_' &&
        i + 1 < text.length &&
        /[a-zA-Z0-9]/.test(text[i + 1])
      ) {
        continue;
      }
      return i;
    }
  }
  return -1;
}

function looksLikeLocalFilesystemPath(val: string): boolean {
  const t = val.trim();
  if (!t || t.includes(' ')) return /^[A-Za-z]:[/\\]/.test(t);
  return (
    /^[A-Za-z]:[/\\]/.test(t) ||
    /^~[/\\]/.test(t) ||
    (/^\/[A-Za-z0-9._-]+/.test(t) && !t.startsWith('//'))
  );
}

function tryPromoteSourceList(items: ListItemAst[]): SourceLinkItem[] | null {
  if (items.length < 2) return null;
  const sources: SourceLinkItem[] = [];

  for (const item of items) {
    if (item.checked !== undefined || (item.subBlocks && item.subBlocks.length > 0)) {
      return null;
    }
    const meaningful = item.children.filter(
      (n) => !(n.type === 'text' && !n.text.trim()),
    );
    if (meaningful.length === 0) return null;

    // Pattern A: Starts directly with [Title](https://...)
    const first = meaningful[0];
    if (first.type === 'link') {
      const classified = classifyHref(first.href);
      if (!classified || classified.kind !== 'external') return null;

      let subtitle: string | undefined;
      if (meaningful.length > 1) {
        const restText = meaningful
          .slice(1)
          .map((n) => inlineNodesToPlainText([n]))
          .join('')
          .replace(/^[\s\-–—:·|]+/, '')
          .trim();
        if (restText.length > 90) return null;
        if (restText) subtitle = restText;
      }

      const title = inlineNodesToPlainText(first.label).trim() || classified.domain;
      sources.push({
        title,
        href: classified.href,
        domain: classified.domain,
        subtitle,
      });
      continue;
    }

    // Pattern B: "**Label**: https://..."
    const linkIdx = meaningful.findIndex((n) => n.type === 'link');
    if (linkIdx > 0 && meaningful.every((n, idx) => idx === linkIdx || idx < linkIdx)) {
      const linkNode = meaningful[linkIdx];
      if (linkNode.type !== 'link') return null;
      const classified = classifyHref(linkNode.href);
      if (!classified || classified.kind !== 'external') return null;
      const prefixLabel = inlineNodesToPlainText(meaningful.slice(0, linkIdx))
        .replace(/[\s:\-–—·]+$/, '')
        .trim();
      if (!prefixLabel || prefixLabel.length > 60) return null;
      sources.push({
        title: prefixLabel,
        href: classified.href,
        domain: classified.domain,
      });
      continue;
    }

    return null;
  }

  return sources;
}

function tryPromoteResourceFileList(items: ListItemAst[]): FileArtifactItem[] | null {
  if (items.length < 2) return null;
  const resources: FileArtifactItem[] = [];
  let sawLocalOrFile = false;

  for (const item of items) {
    if (item.checked !== undefined || (item.subBlocks && item.subBlocks.length > 0)) {
      return null;
    }
    const meaningful = item.children.filter(
      (n) => !(n.type === 'text' && !n.text.trim()),
    );
    if (meaningful.length < 2) return null;

    const last = meaningful[meaningful.length - 1];
    const prefix = inlineNodesToPlainText(meaningful.slice(0, -1))
      .replace(/[\s:\-–—·]+$/, '')
      .trim();
    if (!prefix || prefix.length > 70) return null;

    if (last.type === 'link') {
      const classified = classifyHref(last.href);
      if (!classified || classified.kind !== 'external') return null;
      resources.push({
        name: prefix,
        meta: classified.href,
        href: classified.href,
      });
      continue;
    }

    if (last.type === 'file') {
      sawLocalOrFile = true;
      resources.push({
        name: prefix,
        meta: last.lineRange ? `${last.path}#${last.lineRange}` : last.path,
        path: last.path,
      });
      continue;
    }

    if (last.type === 'code' && looksLikeLocalFilesystemPath(last.code)) {
      sawLocalOrFile = true;
      resources.push({
        name: prefix,
        meta: last.code.trim(),
        path: last.code.trim(),
      });
      continue;
    }

    return null;
  }

  return sawLocalOrFile ? resources : null;
}

function splitSpecListItem(item: ListItemAst): SpecListItem | null {
  if (item.checked !== undefined) return null;
  const meaningful = item.children;
  if (meaningful.length === 0) return null;

  const first = meaningful[0];
  if (first.type !== 'strong') return null;

  const titleNodes: InlineNode[] = [first];
  const restNodes = meaningful.slice(1);
  let descNodes: InlineNode[] = [];

  if (restNodes.length > 0) {
    // Check if title includes short parenthetical metadata before ':' e.g., **Label** (`foo`): desc
    const colonIdx = restNodes.findIndex(
      (n) => n.type === 'text' && /^[^:\n]{0,60}:\s*/.test(n.text),
    );
    if (colonIdx !== -1 && colonIdx <= 6) {
      const targetText = restNodes[colonIdx];
      if (targetText.type === 'text') {
        const m = targetText.text.match(/^([^:\n]{0,60}):\s*([\s\S]*)$/);
        if (m) {
          for (let k = 0; k < colonIdx; k += 1) {
            titleNodes.push(restNodes[k]);
          }
          if (m[1].trim()) {
            titleNodes.push({ type: 'text', text: m[1].trimEnd() });
          }
          const remainder = m[2].trimStart();
          if (remainder) {
            descNodes.push({ type: 'text', text: remainder });
          }
          descNodes.push(...restNodes.slice(colonIdx + 1));
        }
      }
    } else if (
      restNodes[0].type === 'text' &&
      /^\s*(?:[:—–-]\s+|\s+)/.test(restNodes[0].text)
    ) {
      const cleaned = restNodes[0].text.replace(/^\s*[:—–-]?\s+/, '');
      if (cleaned) descNodes.push({ type: 'text', text: cleaned });
      descNodes.push(...restNodes.slice(1));
    } else {
      descNodes = restNodes;
    }
  }

  let subItems: SpecListItem[] | undefined;
  if (item.subBlocks && item.subBlocks.length > 0) {
    const collected: SpecListItem[] = [];
    for (const sb of item.subBlocks) {
      if (sb.type === 'spec_list') {
        collected.push(...sb.items);
      } else if (sb.type === 'list' && !sb.ordered) {
        for (const subLi of sb.items) {
          const parsedSub = splitSpecListItem(subLi);
          collected.push(
            parsedSub ?? {
              title: [],
              description: subLi.children,
            },
          );
        }
      }
    }
    if (collected.length > 0) subItems = collected;
  }

  return {
    title: titleNodes,
    description: descNodes,
    ...(subItems ? { subItems } : {}),
  };
}

function tryPromoteSpecList(items: ListItemAst[]): SpecListItem[] | null {
  if (items.length < 2) return null;
  if (items.some((it) => it.checked !== undefined)) return null;

  const parsed: SpecListItem[] = [];
  let boldLeadCount = 0;

  for (const item of items) {
    const split = splitSpecListItem(item);
    if (split) {
      boldLeadCount += 1;
      parsed.push(split);
    } else {
      parsed.push({ title: [], description: item.children });
    }
  }

  if (boldLeadCount < 2 || boldLeadCount / items.length < 0.6) {
    return null;
  }

  return parsed;
}

export function inlineNodesToPlainText(nodes: InlineNode[]): string {
  return nodes
    .map((n) => {
      switch (n.type) {
        case 'text':
          return n.text;
        case 'code':
          return n.code;
        case 'kbd':
          return n.label;
        case 'math':
          return n.tex;
        case 'file':
          return n.label;
        case 'image':
          return n.alt;
        case 'link':
          return inlineNodesToPlainText(n.label);
        case 'strong':
        case 'em':
        case 'del':
        case 'underline':
          return inlineNodesToPlainText(n.children);
      }
    })
    .join('');
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function inferMetricTone(
  delta?: string,
  explicit?: unknown,
): 'ok' | 'warn' | 'err' | 'muted' {
  if (
    explicit === 'ok' ||
    explicit === 'warn' ||
    explicit === 'err' ||
    explicit === 'muted'
  ) {
    return explicit;
  }
  const d = (delta || '').trim();
  if (!d) return 'muted';
  if (/^(?:\+|✓|PASS|OK|성공|완료)/i.test(d) || d.includes('통과')) return 'ok';
  if (/^(?:!|주의|WARN)/i.test(d)) return 'warn';
  if (/^(?:✗|FAIL|ERR|실패|오류)/i.test(d) || /^-\d/.test(d)) return 'err';
  return 'muted';
}

function tryParseStructuredBlock(
  langSlug: string,
  code: string,
): MarkdownBlock | null {
  const lang = langSlug.trim().toLowerCase();
  const nonEmptyLines = code
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lang === 'metrics' || lang === 'kpi' || lang === 'stats' || lang === 'cards') {
    const json = tryParseJson(code);
    const rawItems = Array.isArray(json)
      ? json
      : json && typeof json === 'object' && Array.isArray((json as { items?: unknown }).items)
        ? (json as { items: unknown[] }).items
        : null;
    if (rawItems && rawItems.length > 0) {
      const items: MetricCardItem[] = [];
      for (const r of rawItems) {
        if (!r || typeof r !== 'object') continue;
        const obj = r as Record<string, unknown>;
        const label = String(obj.label ?? obj.title ?? '').trim();
        const value = String(obj.value ?? '').trim();
        if (!label || !value) continue;
        const delta = obj.delta !== undefined ? String(obj.delta).trim() : undefined;
        items.push({
          label,
          value,
          delta: delta || undefined,
          tone: inferMetricTone(delta, obj.tone),
        });
      }
      if (items.length > 0) return { type: 'metrics', items };
    }

    const items: MetricCardItem[] = [];
    for (const ln of nonEmptyLines) {
      const parts = ln.split('|').map((s) => s.trim());
      if (parts.length >= 2) {
        const [label, value, delta, tone] = parts;
        if (label && value) {
          items.push({
            label,
            value,
            delta: delta || undefined,
            tone: inferMetricTone(delta, tone),
          });
        }
      }
    }
    if (items.length > 0) return { type: 'metrics', items };
  }

  if (lang === 'progress' || lang === 'bars') {
    const json = tryParseJson(code);
    let title: string | undefined;
    const rawItems = Array.isArray(json)
      ? json
      : json && typeof json === 'object' && Array.isArray((json as { items?: unknown }).items)
        ? ((title =
            typeof (json as { title?: unknown }).title === 'string'
              ? ((json as { title: string }).title)
              : undefined),
          (json as { items: unknown[] }).items)
        : null;
    if (rawItems && rawItems.length > 0) {
      const items: ProgressBarItem[] = [];
      for (const r of rawItems) {
        if (!r || typeof r !== 'object') continue;
        const obj = r as Record<string, unknown>;
        const label = String(obj.label ?? '').trim();
        const pct = Number(obj.percent ?? obj.value);
        if (!label || !Number.isFinite(pct)) continue;
        items.push({
          label,
          percent: Math.max(0, Math.min(100, Math.round(pct))),
          valueText:
            typeof obj.valueText === 'string' ? obj.valueText : undefined,
        });
      }
      if (items.length > 0) return { type: 'progress', title, items };
    }

    const items: ProgressBarItem[] = [];
    for (const ln of nonEmptyLines) {
      const sepMatch = ln.match(/^(.+?)\s*(?:\||:)\s*(.+)$/);
      if (!sepMatch) continue;
      const label = sepMatch[1].trim();
      const rhs = sepMatch[2].trim();
      const fracMatch = rhs.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/);
      const pctMatch = rhs.match(/(\d+(?:\.\d+)?)\s*%/);
      if (fracMatch) {
        const num = Number(fracMatch[1]);
        const den = Number(fracMatch[2]);
        const pct = den > 0 ? Math.max(0, Math.min(100, Math.round((num / den) * 100))) : 0;
        items.push({ label, percent: pct, valueText: rhs });
      } else if (pctMatch) {
        items.push({
          label,
          percent: Math.max(0, Math.min(100, Math.round(Number(pctMatch[1])))),
          valueText: rhs,
        });
      }
    }
    if (items.length > 0) return { type: 'progress', items };
  }

  if (lang === 'timeline' || lang === 'steps') {
    const json = tryParseJson(code);
    const rawItems = Array.isArray(json)
      ? json
      : json && typeof json === 'object' && Array.isArray((json as { items?: unknown }).items)
        ? (json as { items: unknown[] }).items
        : null;
    if (rawItems && rawItems.length > 0) {
      const items: TimelineStepItem[] = [];
      for (const r of rawItems) {
        if (!r || typeof r !== 'object') continue;
        const obj = r as Record<string, unknown>;
        const stepTitle = String(obj.title ?? '').trim();
        if (!stepTitle) continue;
        const st = String(obj.status ?? 'pending').toLowerCase();
        const status: TimelineStepItem['status'] =
          st === 'done' || st === 'ok'
            ? 'done'
            : st === 'active' || st === 'running' || st === 'in_progress'
              ? 'active'
              : st === 'err' || st === 'failed'
                ? 'err'
                : 'pending';
        items.push({
          title: stepTitle,
          subtitle:
            typeof obj.subtitle === 'string' && obj.subtitle.trim()
              ? obj.subtitle.trim()
              : undefined,
          status,
        });
      }
      if (items.length > 0) return { type: 'timeline', items };
    }

    const items: TimelineStepItem[] = [];
    for (const ln of nonEmptyLines) {
      const pipeParts = ln.split('|').map((s) => s.trim());
      if (pipeParts.length >= 2) {
        const s0 = pipeParts[0].toLowerCase();
        const isStatusFirst = ['done', 'ok', 'active', 'running', 'pending', 'err', 'failed'].includes(s0);
        if (isStatusFirst) {
          const status: TimelineStepItem['status'] =
            s0 === 'done' || s0 === 'ok'
              ? 'done'
              : s0 === 'active' || s0 === 'running'
                ? 'active'
                : s0 === 'err' || s0 === 'failed'
                  ? 'err'
                  : 'pending';
          items.push({
            status,
            title: pipeParts[1],
            subtitle: pipeParts[2] || undefined,
          });
          continue;
        }
      }
      const checkMatch = ln.match(/^\[([ xX/!])\]\s+(.+)$/);
      const bodyStr = checkMatch ? checkMatch[2] : ln.replace(/^\d+[.)]\s+/, '');
      const status: TimelineStepItem['status'] = checkMatch
        ? checkMatch[1].toLowerCase() === 'x'
          ? 'done'
          : checkMatch[1] === '/'
            ? 'active'
            : checkMatch[1] === '!'
              ? 'err'
              : 'pending'
        : 'pending';
      const splitTitle = bodyStr.split(/\s+(?:—|–|\|)\s+/);
      items.push({
        status,
        title: splitTitle[0].trim(),
        subtitle: splitTitle.slice(1).join(' · ').trim() || undefined,
      });
    }
    if (items.length > 0) return { type: 'timeline', items };
  }

  if (lang === 'chart' || lang === 'graph' || lang === 'donut' || lang === 'pie') {
    const isDonut = lang === 'donut' || lang === 'pie';
    const json = tryParseJson(code);
    let title: string | undefined;
    let total: string | undefined;
    let center: string | undefined;
    let mode: 'line' | 'bar' = 'line';
    let rawPoints: unknown[] | null = null;

    if (Array.isArray(json)) {
      rawPoints = json;
    } else if (json && typeof json === 'object') {
      const obj = json as Record<string, unknown>;
      title = typeof obj.title === 'string' ? obj.title : undefined;
      total = obj.total !== undefined ? String(obj.total) : undefined;
      center = typeof obj.center === 'string' ? obj.center : undefined;
      if (obj.mode === 'bar') mode = 'bar';
      rawPoints = Array.isArray(obj.points)
        ? obj.points
        : Array.isArray(obj.items)
          ? obj.items
          : null;
    }

    const points: ChartDataPoint[] = [];
    if (rawPoints) {
      for (const p of rawPoints) {
        if (!p || typeof p !== 'object') continue;
        const obj = p as Record<string, unknown>;
        const label = String(obj.label ?? obj.name ?? '').trim();
        const value = Number(obj.value ?? obj.count);
        if (label && Number.isFinite(value)) {
          points.push({ label, value });
        }
      }
    } else {
      for (const ln of nonEmptyLines) {
        const m = ln.match(/^(.+?)\s*(?:\||:)\s*(-?\d+(?:\.\d+)?)/);
        if (m) {
          points.push({ label: m[1].trim(), value: Number(m[2]) });
        }
      }
    }

    if (points.length >= 2) {
      if (isDonut) {
        return { type: 'donut', title, center, items: points };
      }
      return { type: 'chart', title, total, mode, points };
    }
  }

  if (lang === 'file' || lang === 'files' || lang === 'artifact') {
    const json = tryParseJson(code);
    const rawItems = Array.isArray(json)
      ? json
      : json && typeof json === 'object'
        ? Array.isArray((json as { items?: unknown }).items)
          ? (json as { items: unknown[] }).items
          : [json]
        : null;
    if (rawItems) {
      const items: FileArtifactItem[] = [];
      for (const r of rawItems) {
        if (!r || typeof r !== 'object') continue;
        const obj = r as Record<string, unknown>;
        const name = String(obj.name ?? obj.filename ?? '').trim();
        if (!name) continue;
        const rawHref =
          typeof obj.href === 'string'
            ? obj.href
            : typeof obj.url === 'string'
              ? obj.url
              : undefined;
        const safeHref =
          rawHref && classifyHref(rawHref)?.kind === 'external'
            ? classifyHref(rawHref)!.kind === 'external'
              ? rawHref
              : undefined
            : undefined;
        items.push({
          name,
          meta: typeof obj.meta === 'string' ? obj.meta : undefined,
          href: safeHref,
          path: typeof obj.path === 'string' ? obj.path : undefined,
        });
      }
      if (items.length > 0) return { type: 'file', items };
    }

    const items: FileArtifactItem[] = [];
    for (const ln of nonEmptyLines) {
      const parts = ln.split('|').map((s) => s.trim());
      if (parts[0]) {
        const target = parts[2];
        const classified = target ? classifyHref(target) : null;
        items.push({
          name: parts[0],
          meta: parts[1] || undefined,
          href: classified?.kind === 'external' ? classified.href : undefined,
          path:
            classified?.kind === 'file'
              ? classified.path
              : target && !classified
                ? target
                : undefined,
        });
      }
    }
    if (items.length > 0) return { type: 'file', items };
  }

  if (lang === 'doc' || lang === 'draft') {
    const json = tryParseJson(code);
    if (json && typeof json === 'object' && !Array.isArray(json)) {
      const obj = json as Record<string, unknown>;
      if (typeof obj.body === 'string') {
        return {
          type: 'doc',
          title: typeof obj.title === 'string' ? obj.title : '문서 초안',
          body: obj.body,
        };
      }
    }
    const rawLines = code.split(/\r?\n/);
    const first = rawLines[0]?.trim() || '';
    let title = '문서 초안';
    let body = code.trim();
    if (/^(?:#|제목:)\s*/.test(first)) {
      title = first.replace(/^(?:#+|제목:)\s*/, '').trim() || title;
      body = rawLines.slice(1).join('\n').trim();
    }
    if (body) return { type: 'doc', title, body };
  }

  if (lang === 'followups' || lang === 'suggestions') {
    const items = nonEmptyLines
      .map((l) => l.replace(/^[-*+]\s+/, '').trim())
      .filter(Boolean);
    if (items.length > 0) return { type: 'followups', items };
  }

  return null;
}

/**
 * Parses full Markdown response text into typed blocks ready for React rendering.
 */
export function parseMarkdownBlocks(rawText: string): MarkdownBlock[] {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Inline Antigravity widget tag <agent-embed src="file:///..."> (single or multi-line)
    if (/^\s*<agent-embed\b/i.test(line)) {
      let combinedEmbed = line;
      let lookIdx = i;
      while (
        lookIdx + 1 < lines.length &&
        lookIdx - i < 6 &&
        !combinedEmbed.includes('</agent-embed>') &&
        !/\/>\s*$/.test(combinedEmbed)
      ) {
        lookIdx += 1;
        combinedEmbed += ` ${lines[lookIdx].trim()}`;
      }
      const embedMatch = combinedEmbed.match(/\bsrc=["']([^"']+)["']/i);
      if (embedMatch) {
        const target = classifyHref(embedMatch[1]);
        if (target?.kind === 'file') {
          const baseName = target.path.split(/[\\/]/).pop() || 'widget.html';
          blocks.push({
            type: 'widget',
            title: baseName,
            path: target.path,
          });
          i = lookIdx + 1;
          continue;
        }
      }
    }

    // Fenced code blocks (``` or ~~~ with dynamic fence length)
    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const language = fenceMatch[2].trim().split(/\s+/)[0] || '';
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const closeMatch = lines[i].match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
        if (
          closeMatch &&
          closeMatch[1][0] === fenceChar &&
          closeMatch[1].length >= fenceLen
        ) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      const rawCode = codeLines.join('\n');
      if (closed) {
        const structured = tryParseStructuredBlock(language, rawCode);
        if (structured) {
          blocks.push(structured);
          continue;
        }
      }
      blocks.push({
        type: 'code',
        language,
        code: rawCode,
        ...(closed ? {} : { unclosed: true }),
      });
      continue;
    }

    // HTML <details><summary>...</summary>...</details> collapsible block
    const detailsOpenMatch = line.match(/^\s*<details(\s+open)?\s*>\s*$/i);
    if (detailsOpenMatch) {
      const defaultOpen = Boolean(detailsOpenMatch[1]);
      let summary = '세부 정보';
      const innerLines: string[] = [];
      let j = i + 1;
      let foundClose = false;
      while (j < lines.length) {
        if (/^\s*<\/details>\s*$/i.test(lines[j])) {
          foundClose = true;
          j += 1;
          break;
        }
        const sumMatch = lines[j].match(/^\s*<summary>(.*?)<\/summary>\s*$/i);
        if (sumMatch && innerLines.length === 0) {
          summary = sumMatch[1].trim() || summary;
        } else {
          innerLines.push(lines[j]);
        }
        j += 1;
      }
      if (foundClose) {
        blocks.push({
          type: 'details',
          summary,
          defaultOpen,
          blocks: parseMarkdownBlocks(innerLines.join('\n')),
        });
        i = j;
        continue;
      }
    }

    // Display Math block $$ ... $$ or \[ ... \]
    const trimmedLine = line.trim();
    if (trimmedLine.startsWith('$$') || trimmedLine.startsWith('\\[')) {
      const isDollar = trimmedLine.startsWith('$$');
      const endToken = isDollar ? '$$' : '\\]';
      const firstBody = trimmedLine.slice(2);
      if (firstBody.includes(endToken) && firstBody.indexOf(endToken) >= 0) {
        const idx = firstBody.indexOf(endToken);
        const tex = firstBody.slice(0, idx).trim();
        if (tex) {
          blocks.push({ type: 'math', tex });
          i += 1;
          continue;
        }
      } else {
        const mathLines: string[] = [];
        if (firstBody.trim()) mathLines.push(firstBody);
        let j = i + 1;
        let closedMath = false;
        while (j < lines.length) {
          const endIdx = lines[j].indexOf(endToken);
          if (endIdx >= 0) {
            const before = lines[j].slice(0, endIdx).trim();
            if (before) mathLines.push(before);
            closedMath = true;
            j += 1;
            break;
          }
          mathLines.push(lines[j]);
          j += 1;
        }
        if (closedMath) {
          blocks.push({ type: 'math', tex: mathLines.join('\n').trim() });
          i = j;
          continue;
        }
      }
    }

    // Heading (# .. ####)
    const heading = matchHeading(line);
    if (heading) {
      blocks.push({
        type: 'heading',
        level: heading.level,
        children: parseInline(heading.text),
      });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Blockquote / GitHub Alert Callout (> ...)
    if (/^\s{0,3}>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      const firstLine = quoteLines[0]?.trim() ?? '';
      const alertMatch = firstLine.match(
        /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i,
      );
      if (alertMatch) {
        const kind = alertMatch[1].toLowerCase() as CalloutKind;
        const customTitle = alertMatch[2]?.trim();
        const bodyLines = quoteLines.slice(1);
        blocks.push({
          type: 'callout',
          kind,
          title: customTitle || CALLOUT_LABELS[kind],
          blocks: parseMarkdownBlocks(bodyLines.join('\n')),
        });
      } else {
        blocks.push({
          type: 'blockquote',
          blocks: parseMarkdownBlocks(quoteLines.join('\n')),
        });
      }
      continue;
    }

    // GFM Table (Header row + separator row)
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      parseTableAlignments(lines[i + 1])
    ) {
      const alignments = parseTableAlignments(lines[i + 1])!;
      const rawHeaders = splitTableRow(line);
      const colCount = Math.max(alignments.length, rawHeaders.length);
      const headers = Array.from({ length: colCount }, (_, idx) =>
        parseInline(rawHeaders[idx] ?? ''),
      );
      const normAlignments = Array.from(
        { length: colCount },
        (_, idx) => alignments[idx] ?? 'left',
      );
      i += 2;
      const rows: InlineNode[][][] = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        lines[i].includes('|') &&
        !matchHeading(lines[i])
      ) {
        const rawRow = splitTableRow(lines[i]);
        rows.push(
          Array.from({ length: colCount }, (_, idx) =>
            parseInline(rawRow[idx] ?? ''),
          ),
        );
        i += 1;
      }
      blocks.push({
        type: 'table',
        headers,
        alignments: normAlignments,
        rows,
      });
      continue;
    }

    // Ordered / Unordered / Task Checklist
    const firstList = matchListLine(line);
    if (firstList) {
      const rootOrdered = firstList.ordered;
      const rootStart = firstList.orderStart;
      const baseIndent = firstList.indent;
      const itemGroups: ListItemAst[][] = [[]];
      let startNewGroupOnNextItem = false;

      while (i < lines.length) {
        const curMatch = matchListLine(lines[i]);
        if (
          curMatch &&
          curMatch.indent <= baseIndent + 1 &&
          curMatch.ordered === rootOrdered
        ) {
          if (
            startNewGroupOnNextItem &&
            itemGroups[itemGroups.length - 1].length > 0
          ) {
            itemGroups.push([]);
          }
          startNewGroupOnNextItem = false;

          const item: ListItemAst = {
            ...(curMatch.checked !== undefined
              ? { checked: curMatch.checked }
              : {}),
            children: parseInline(curMatch.text),
          };
          i += 1;

          // Gather nested/indented continuation lines belonging to this list item
          const subLines: string[] = [];
          while (i < lines.length) {
            const subLine = lines[i];
            if (!subLine.trim()) {
              // Look ahead to see if another item or indented sub-block continues
              if (
                i + 1 < lines.length &&
                (matchListLine(lines[i + 1]) || /^\s{2,}/.test(lines[i + 1]))
              ) {
                if (subLines.length === 0 && matchListLine(lines[i + 1])) {
                  startNewGroupOnNextItem = true;
                }
                i += 1;
                if (subLines.length > 0) subLines.push('');
                continue;
              }
              break;
            }
            const nextTop = matchListLine(subLine);
            if (nextTop && nextTop.indent <= baseIndent + 1) {
              break;
            }
            const isIndented = /^\s{2,}/.test(subLine) || (nextTop && nextTop.indent > baseIndent + 1);
            if (!isIndented) {
              // Soft-wrap continuation line if not starting a new block
              if (
                !/^\s{0,3}(?:#{1,4}\s|>|```|~~~|\$\$)/.test(subLine) &&
                !isHorizontalRule(subLine) &&
                subLines.length === 0
              ) {
                item.children = parseInline(
                  `${inlineNodesToPlainText(item.children)} ${subLine.trim()}`,
                );
                i += 1;
                continue;
              }
              break;
            }
            subLines.push(subLine.replace(/^\s{2,4}/, ''));
            i += 1;
          }

          if (subLines.length > 0) {
            item.subBlocks = parseMarkdownBlocks(subLines.join('\n'));
          }
          itemGroups[itemGroups.length - 1].push(item);
          continue;
        }
        break;
      }

      const items = itemGroups.flat();
      if (!rootOrdered) {
        const promoteGroup = (grp: ListItemAst[]): MarkdownBlock => {
          const sources = tryPromoteSourceList(grp);
          if (sources) return { type: 'sources', items: sources };
          const resourceFiles = tryPromoteResourceFileList(grp);
          if (resourceFiles) return { type: 'file', items: resourceFiles };
          const specItems = tryPromoteSpecList(grp);
          if (specItems) return { type: 'spec_list', items: specItems };
          return { type: 'list', ordered: false, start: rootStart, items: grp };
        };

        if (itemGroups.length > 1) {
          const promotedGroups = itemGroups
            .filter((g) => g.length > 0)
            .map(promoteGroup);
          const allSameBasicKind = promotedGroups.every(
            (b) => b.type === promotedGroups[0].type,
          );
          if (!allSameBasicKind) {
            blocks.push(...promotedGroups);
            continue;
          }
        }

        blocks.push(promoteGroup(items));
        continue;
      }

      blocks.push({
        type: 'list',
        ordered: rootOrdered,
        start: rootStart,
        items,
      });
      continue;
    }

    // Paragraph (accumulates until next block boundary)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      if (
        !next.trim() ||
        /^\s{0,3}(?:```|~~~|>|<details(\s+open)?>|<agent-embed\b)/i.test(next) ||
        next.trim().startsWith('$$') ||
        next.trim().startsWith('\\[') ||
        matchHeading(next) ||
        isHorizontalRule(next) ||
        matchListLine(next) ||
        (next.includes('|') &&
          i + 1 < lines.length &&
          Boolean(parseTableAlignments(lines[i + 1])))
      ) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }

    const inlineNodes = parseInline(paraLines.join('\n'));
    const imageNodes = inlineNodes.filter(
      (n): n is Extract<InlineNode, { type: 'image' }> => n.type === 'image',
    );
    const onlyImagesInParagraph =
      imageNodes.length > 0 &&
      inlineNodes.every(
        (n) => n.type === 'image' || (n.type === 'text' && !n.text.trim()),
      );

    if (onlyImagesInParagraph) {
      blocks.push({
        type: 'image',
        items: imageNodes.map((img) => ({
          alt: img.alt,
          src: img.src,
          isLocalFile: img.isLocalFile,
        })),
      });
    } else {
      blocks.push({
        type: 'paragraph',
        children: inlineNodes,
      });
    }
  }

  return blocks;
}

const SUPERSCRIPT_MAP: Record<string, string> = {
  '0': '⁰',
  '1': '¹',
  '2': '²',
  '3': '³',
  '4': '⁴',
  '5': '⁵',
  '6': '⁶',
  '7': '⁷',
  '8': '⁸',
  '9': '⁹',
  '+': '⁺',
  '-': '⁻',
  n: 'ⁿ',
  i: 'ⁱ',
};

const SUBSCRIPT_MAP: Record<string, string> = {
  '0': '₀',
  '1': '₁',
  '2': '₂',
  '3': '₃',
  '4': '₄',
  '5': '₅',
  '6': '₆',
  '7': '₇',
  '8': '₈',
  '9': '₉',
  '+': '₊',
  '-': '₋',
};

/**
 * Formats lightweight LaTeX expressions into clean readable Unicode math typography
 * without needing a heavy runtime typesetting library.
 */
export function formatMathForDisplay(tex: string): string {
  let out = tex
    .replace(/\\qquad/g, '    ')
    .replace(/\\quad/g, '  ')
    .replace(/\\[,;:!]/g, ' ')
    .replace(/\\cdot/g, '·')
    .replace(/\\times/g, '×')
    .replace(/\\div/g, '÷')
    .replace(/\\pm/g, '±')
    .replace(/\\approx/g, '≈')
    .replace(/\\neq|\\ne/g, '≠')
    .replace(/\\leq|\\le/g, '≤')
    .replace(/\\geq|\\ge/g, '≥')
    .replace(/\\rightarrow|\\to/g, '→')
    .replace(/\\leftarrow/g, '←')
    .replace(/\\Rightarrow/g, '⇒')
    .replace(/\\infty/g, '∞')
    .replace(/\\sum/g, '∑')
    .replace(/\\prod/g, '∏')
    .replace(/\\sqrt/g, '√')
    .replace(/\\alpha/g, 'α')
    .replace(/\\beta/g, 'β')
    .replace(/\\gamma/g, 'γ')
    .replace(/\\delta/g, 'δ')
    .replace(/\\theta/g, 'θ')
    .replace(/\\lambda/g, 'λ')
    .replace(/\\mu/g, 'μ')
    .replace(/\\pi/g, 'π')
    .replace(/\\sigma/g, 'σ')
    .replace(/\\omega/g, 'ω')
    .replace(/\\Delta/g, 'Δ')
    .replace(/\\Sigma/g, 'Σ')
    .replace(/\\Omega/g, 'Ω')
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1)/($2)');

  out = out.replace(/\^(?:\{([^{}]+)\}|([0-9ni+-]))/g, (_m, grp, single) => {
    const raw = (grp ?? single ?? '') as string;
    const mapped = [...raw].map((ch) => SUPERSCRIPT_MAP[ch] ?? '');
    return mapped.every(Boolean) ? mapped.join('') : `^${raw}`;
  });

  out = out.replace(/_(?:\{([^{}]+)\}|([0-9+-]))/g, (_m, grp, single) => {
    const raw = (grp ?? single ?? '') as string;
    const mapped = [...raw].map((ch) => SUBSCRIPT_MAP[ch] ?? '');
    return mapped.every(Boolean) ? mapped.join('') : `_${raw}`;
  });

  return out.replace(/\s{3,}/g, '   ').trim();
}

/**
 * Formats a code language slug into a clean gallery header label.
 */
export function formatCodeLanguageLabel(lang: string): string {
  const clean = lang.trim().toLowerCase();
  const map: Record<string, string> = {
    ts: 'TypeScript',
    tsx: 'TypeScript JSX',
    js: 'JavaScript',
    jsx: 'JavaScript JSX',
    py: 'Python',
    python: 'Python',
    bash: 'Terminal / bash',
    sh: 'Terminal / sh',
    zsh: 'Terminal / zsh',
    powershell: 'PowerShell',
    ps1: 'PowerShell',
    cmd: 'Command',
    json: 'JSON',
    yaml: 'YAML',
    yml: 'YAML',
    css: 'CSS',
    html: 'HTML',
    sql: 'SQL',
    md: 'Markdown',
    markdown: 'Markdown',
    diff: 'Diff',
    mermaid: 'Mermaid Diagram',
    txt: 'Plain Text',
    text: 'Plain Text',
  };
  if (!clean) return 'Code';
  return map[clean] || clean.toUpperCase();
}

/**
 * Extracts node labels from simple Mermaid flowcharts (`A --> B`, `A[Label] --> B(Next)`)
 * so the UI can display an instant visual gallery `.flow` pipeline.
 */
export function extractMermaidFlowNodes(source: string): string[] {
  const nodes: string[] = [];
  const seen = new Set<string>();
  const labels = new Map<string, string>();

  const cleanLabel = (raw: string) =>
    raw
      .replace(/^[["'({]+/, '')
      .replace(/[\]"')}]+$/, '')
      .replace(/^"(.*)"$/, '$1')
      .trim();

  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed.startsWith('%%') ||
      /^(?:flowchart|graph|sequenceDiagram|stateDiagram|classDiagram|erDiagram|subgraph|end|style|classDef)\b/i.test(
        trimmed,
      )
    ) {
      continue;
    }

    // Collect node definitions A[Label] / A("Label")
    const defRegex = /\b([A-Za-z0-9_]+)\s*(?:\["([^"]+)"\]|\[([^\]]+)\]|\("([^"]+)"\)|\(([^)]+)\))/g;
    let dm: RegExpExecArray | null;
    while ((dm = defRegex.exec(trimmed)) !== null) {
      const id = dm[1];
      const lbl = cleanLabel(dm[2] || dm[3] || dm[4] || dm[5] || id);
      if (lbl) labels.set(id, lbl);
    }

    // Collect edge chains A --> B --> C
    const parts = trimmed.split(/\s*(?:-->|==>|-.->|->)\s*(?:\|[^|]*\|\s*)?/);
    if (parts.length >= 2) {
      for (const p of parts) {
        const idMatch = p.trim().match(/^([A-Za-z0-9_]+)/);
        if (!idMatch) continue;
        const id = idMatch[1];
        const label = labels.get(id) || cleanLabel(p.trim()) || id;
        if (label && !seen.has(id)) {
          seen.add(id);
          nodes.push(label);
        }
      }
    }
  }

  return nodes.slice(0, 12);
}

/**
 * Detects an exit code marker in shell/terminal blocks so headers can display an Exit 0/1 badge.
 */
export function detectTerminalExitStatus(
  code: string,
  language: string,
): { code: number; ok: boolean } | null {
  const lang = language.trim().toLowerCase();
  if (
    !['bash', 'sh', 'zsh', 'shell', 'powershell', 'ps1', 'cmd', 'terminal', 'output', 'console'].includes(
      lang,
    )
  ) {
    return null;
  }
  const m = code.match(/(?:exit(?:ed with)?\s+code\s+|Exit\s+)(\d+)/i);
  if (m) {
    const exitCode = Number(m[1]);
    return { code: exitCode, ok: exitCode === 0 };
  }
  if (/^\s*(?:✓|✔)\s+.+passed/im.test(code) || /\b(?:BUILD SUCCESSFUL|pass \d+, fail 0)\b/i.test(code)) {
    return { code: 0, ok: true };
  }
  return null;
}

/**
 * Lightweight, zero-dependency syntax tokenizer matching the Chat UI gallery colors.
 */
export function tokenizeCodeLines(
  code: string,
  language: string,
): TokenizedCodeLine[] {
  const lang = language.trim().toLowerCase();
  const isDiff = lang === 'diff';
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
  ].includes(lang);
  const lines = code.split('\n');
  let inBlockComment = false;

  return lines.map((line, index) => {
    const lineNumber = index + 1;

    if (isDiff) {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
        return {
          lineNumber,
          diffKind: 'hunk',
          tokens: [{ kind: 'kw', text: line }],
        };
      }
      if (line.startsWith('+')) {
        return {
          lineNumber,
          diffKind: 'add',
          tokens: [{ kind: 'str', text: line }],
        };
      }
      if (line.startsWith('-')) {
        return {
          lineNumber,
          diffKind: 'del',
          tokens: [{ kind: 'plain', text: line }],
        };
      }
    }

    if (isShell) {
      if (/^\s*(?:✓|✔|PASS\b|ok\s+\d+)/i.test(line)) {
        const leadingMatch = line.match(/^(\s*(?:✓|✔|PASS|ok\s+\d+))(.*)$/i);
        if (leadingMatch) {
          return {
            lineNumber,
            tokens: [
              { kind: 'str', text: leadingMatch[1] },
              { kind: 'plain', text: leadingMatch[2] },
            ],
          };
        }
      }
      if (/^\s*(?:✗|✖|FAIL\b|Error:|Command exited with code [1-9])/i.test(line)) {
        return {
          lineNumber,
          tokens: [{ kind: 'err', text: line }],
        };
      }
    }

    const tokens: CodeToken[] = [];
    const pushToken = (kind: CodeTokenKind, text: string) => {
      if (!text) return;
      const last = tokens[tokens.length - 1];
      if (last && last.kind === kind) {
        last.text += text;
      } else {
        tokens.push({ kind, text });
      }
    };

    let pos = 0;

    if (isShell) {
      const promptMatch = line.match(/^(\s*(?:\$|PS>|>))\s+/);
      if (promptMatch) {
        pushToken('prompt', promptMatch[0]);
        pos = promptMatch[0].length;
      }
    }

    while (pos < line.length) {
      if (inBlockComment) {
        const endIdx = line.indexOf('*/', pos);
        if (endIdx === -1) {
          pushToken('comment', line.slice(pos));
          pos = line.length;
        } else {
          pushToken('comment', line.slice(pos, endIdx + 2));
          pos = endIdx + 2;
          inBlockComment = false;
        }
        continue;
      }

      // Line comments (// or #)
      if (line.startsWith('//', pos)) {
        pushToken('comment', line.slice(pos));
        break;
      }
      if (
        line[pos] === '#' &&
        (lang === 'py' ||
          lang === 'python' ||
          isShell ||
          lang === 'yaml' ||
          lang === 'yml' ||
          pos === 0 ||
          /\s/.test(line[pos - 1]))
      ) {
        pushToken('comment', line.slice(pos));
        break;
      }

      // Block comments /* ... */
      if (line.startsWith('/*', pos)) {
        const endIdx = line.indexOf('*/', pos + 2);
        if (endIdx === -1) {
          pushToken('comment', line.slice(pos));
          inBlockComment = true;
          break;
        }
        pushToken('comment', line.slice(pos, endIdx + 2));
        pos = endIdx + 2;
        continue;
      }

      // Strings ("...", '...', `...`)
      const ch = line[pos];
      if (ch === '"' || ch === "'" || ch === '`') {
        let end = pos + 1;
        while (end < line.length) {
          if (line[end] === '\\') {
            end += 2;
            continue;
          }
          if (line[end] === ch) {
            end += 1;
            break;
          }
          end += 1;
        }
        pushToken('str', line.slice(pos, end));
        pos = end;
        continue;
      }

      // Numbers
      if (
        /[0-9]/.test(ch) &&
        (pos === 0 || !/[a-zA-Z0-9_$]/.test(line[pos - 1]))
      ) {
        const numMatch = line
          .slice(pos)
          .match(/^(?:0x[0-9a-fA-F_]+|[0-9][0-9_]*(?:\.[0-9_]+)?)/);
        if (numMatch) {
          pushToken('num', numMatch[0]);
          pos += numMatch[0].length;
          continue;
        }
      }

      // Identifiers & Keywords
      if (/[a-zA-Z_$]/.test(ch)) {
        const wordMatch = line.slice(pos).match(/^[a-zA-Z_$][a-zA-Z0-9_$]*/);
        if (wordMatch) {
          const word = wordMatch[0];
          pushToken(CODE_KEYWORDS.has(word) ? 'kw' : 'plain', word);
          pos += word.length;
          continue;
        }
      }

      pushToken('plain', ch);
      pos += 1;
    }

    return { lineNumber, tokens };
  });
}

export interface ToolRunItemSummary {
  name: string;
  target: string;
  category: 'search' | 'edit' | 'cmd' | 'other';
}

export interface ToolRunGroupSummary {
  label: string;
  iconKind: 'diff' | 'terminal' | 'search' | 'wrench';
  toolCount: number;
  fileCount: number;
  items: ToolRunItemSummary[];
}

export interface FollowUpSuggestion {
  label: string;
  prompt: string;
}

export interface ResponseOutlineEntry {
  level: 1 | 2 | 3 | 4;
  text: string;
}

function classifyToolCategory(name: string): ToolRunItemSummary['category'] {
  const n = name.trim().toLowerCase();
  if (
    /write|edit|patch|replace|create_file|delete_file|modify/.test(n)
  ) {
    return 'edit';
  }
  if (/command|terminal|exec|shell|bash|powershell|test|build/.test(n)) {
    return 'cmd';
  }
  if (/read|view|list|search|grep|find|glob|fetch|browse|quota|overview/.test(n)) {
    return 'search';
  }
  return 'other';
}

/**
 * Extracts a compact target identifier (filename, command snippet, search query) from tool args.
 */
export function extractToolTargetHint(args: unknown): string {
  if (!args || typeof args !== 'object') {
    if (typeof args === 'string') {
      const s = args.trim();
      return s.length > 48 ? `${s.slice(0, 48)}…` : s;
    }
    return '';
  }
  const obj = args as Record<string, unknown>;
  const pathVal = obj.Path ?? obj.path ?? obj.filePath ?? obj.AbsolutePath ?? obj.target ?? obj.TargetFile;
  if (typeof pathVal === 'string' && pathVal.trim()) {
    const clean = pathVal.trim().replace(/\\/g, '/');
    const base = clean.split('/').pop() || clean;
    return base.length > 44 ? `${base.slice(0, 44)}…` : base;
  }
  const cmdVal = obj.CommandLine ?? obj.command ?? obj.query ?? obj.Query ?? obj.focus ?? obj.url;
  if (typeof cmdVal === 'string' && cmdVal.trim()) {
    const clean = cmdVal.trim().replace(/^["']|["']$/g, '').replace(/\s+/g, ' ');
    return clean.length > 46 ? `${clean.slice(0, 46)}…` : clean;
  }
  const convVal = obj.conversationId;
  if (typeof convVal === 'string' && convVal.trim()) {
    return convVal.slice(0, 8);
  }
  return '';
}

/**
 * Groups consecutive tool calls into a quiet v6-style summary row (`변경 및 검증`, `프로젝트 탐색`, etc.).
 */
export function summarizeToolRunGroup(
  toolCalls: Array<{ name: string; args?: unknown }>,
): ToolRunGroupSummary {
  const items: ToolRunItemSummary[] = toolCalls.map((tc) => ({
    name: tc.name,
    target: extractToolTargetHint(tc.args),
    category: classifyToolCategory(tc.name),
  }));

  const changedFiles = new Set<string>();
  let hasEdit = false;
  let hasCmd = false;
  let hasSearch = false;

  for (const it of items) {
    if (it.category === 'edit') {
      hasEdit = true;
      if (it.target) changedFiles.add(it.target);
    } else if (it.category === 'cmd') {
      hasCmd = true;
    } else if (it.category === 'search') {
      hasSearch = true;
    }
  }

  let label = '도구 실행 기록';
  let iconKind: ToolRunGroupSummary['iconKind'] = 'wrench';
  if (hasEdit) {
    label = hasCmd ? '변경 및 검증' : '코드 변경';
    iconKind = 'diff';
  } else if (hasCmd && !hasSearch) {
    label = '명령 및 검증';
    iconKind = 'terminal';
  } else if (hasSearch) {
    label = hasCmd ? '탐색 및 실행' : '프로젝트 탐색';
    iconKind = 'search';
  }

  return {
    label,
    iconKind,
    toolCount: items.length,
    fileCount: changedFiles.size,
    items,
  };
}

/**
 * Extracts markdown headings for quick navigation outline (excluding inside code blocks).
 */
export function extractResponseOutline(text: string): ResponseOutlineEntry[] {
  const blocks = parseMarkdownBlocks(text);
  const headings: ResponseOutlineEntry[] = [];
  for (const b of blocks) {
    if (b.type === 'heading') {
      const label = inlineNodesToPlainText(b.children).trim();
      if (label) {
        headings.push({ level: b.level, text: label });
      }
    }
  }
  return headings;
}

/**
 * Derives up to 3 genuinely contextual follow-up questions/actions from an assistant turn,
 * enabling interactive one-tap follow-up chips even when raw Markdown doesn't include a `followups` block.
 */
function truncateChipLabel(text: string, max = 26): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trim()}…`;
}

function isGenericHeadingTitle(title: string): boolean {
  const low = title.trim().toLowerCase();
  return /^(?:요약|결론|참고|비고|검증|결과|배포|변경\s*사항|주요\s*구현\s*내역|검증\s*및\s*apk\s*배포\s*결과|후속\s*체크리스트|연관\s*질문|후속\s*질문|다음\s*단계)$/i.test(
    low,
  );
}

function extractInlineEntitiesAndConcepts(
  blocks: MarkdownBlock[],
): { mentionedFiles: string[]; concepts: string[] } {
  const mentionedFiles: string[] = [];
  const concepts: string[] = [];
  const seenFiles = new Set<string>();
  const seenConcepts = new Set<string>();

  const pushFile = (val: string) => {
    const clean = val.trim().replace(/^.*[/\\]/, '');
    if (!clean || clean.length > 36 || seenFiles.has(clean)) return;
    if (/\.(?:tsx?|jsx?|mjs|cjs|css|html|json|md|apk|java|py|yml)$/i.test(clean)) {
      seenFiles.add(clean);
      mentionedFiles.push(clean);
    }
  };

  const pushConcept = (val: string) => {
    const clean = val.replace(/\s+/g, ' ').trim();
    if (
      !clean ||
      clean.length < 3 ||
      clean.length > 32 ||
      seenConcepts.has(clean) ||
      /^(?:PASS|FAIL|OK|true|false|null|done|완료|통과|진행\s*중|Exit\s+\d+)$/i.test(clean) ||
      /^[\d.,%+\-/\s]+(?:B|kB|MB|ms|s|px)?$/i.test(clean)
    ) {
      return;
    }
    seenConcepts.add(clean);
    concepts.push(clean);
  };

  const walkInline = (nodes: InlineNode[]) => {
    for (const n of nodes) {
      if (n.type === 'code') {
        if (/\.(?:tsx?|jsx?|mjs|cjs|css|html|json|md|apk|java|py|yml)$/i.test(n.code)) {
          pushFile(n.code);
        } else {
          pushConcept(n.code);
        }
      } else if (n.type === 'strong') {
        const t = inlineNodesToPlainText(n.children).trim();
        if (/\.(?:tsx?|jsx?|mjs|cjs|css|html|json|apk)$/i.test(t)) {
          pushFile(t);
        } else {
          pushConcept(t);
        }
      } else if (n.type === 'link') {
        pushFile(inlineNodesToPlainText(n.label));
      }
    }
  };

  const walkBlocks = (list: MarkdownBlock[]) => {
    for (const b of list) {
      if (b.type === 'paragraph') {
        walkInline(b.children);
      } else if (b.type === 'blockquote') {
        walkBlocks(b.blocks);
      } else if (b.type === 'list') {
        for (const li of b.items) walkInline(li.children);
      } else if (b.type === 'spec_list') {
        for (const sp of b.items) {
          walkInline(sp.title);
          for (const sub of sp.subItems ?? []) walkInline(sub.title);
        }
      }
    }
  };
  walkBlocks(blocks);

  return { mentionedFiles, concepts };
}

/**
 * Derives up to 3 genuinely contextual follow-up questions/actions from the current conversation turn,
 * preceding user request, edited files, headings, concepts, and domain intent without repeating generic chips.
 */
export function deriveFollowUpQuestions(input: {
  text: string;
  userPrompt?: string;
  recentTurns?: Array<{ role: 'user' | 'assistant' | 'system'; text: string }>;
  projectName?: string | null;
  toolCalls?: Array<{ name: string; args?: unknown }>;
}): FollowUpSuggestion[] {
  const text = (input.text || '').trim();
  if (!text) return [];

  const blocks = parseMarkdownBlocks(text);
  // If explicit ```followups block exists in the turn, let it render natively without duplicating
  if (blocks.some((b) => b.type === 'followups')) {
    return [];
  }

  const userPrompt = (input.userPrompt || '').trim();
  const lowUser = userPrompt.toLowerCase();

  const candidates: FollowUpSuggestion[] = [];
  const seenLabels = new Set<string>();
  const seenTopics = new Set<string>();
  const addSuggestion = (label: string, prompt: string, topicKey?: string) => {
    const cleanLabel = truncateChipLabel(label, 28);
    const cleanPrompt = prompt.trim();
    if (!cleanLabel || !cleanPrompt || seenLabels.has(cleanLabel)) return;
    if (topicKey && seenTopics.has(topicKey)) return;
    seenLabels.add(cleanLabel);
    if (topicKey) seenTopics.add(topicKey);
    candidates.push({ label: cleanLabel, prompt: cleanPrompt });
  };

  // 1. Check trailing section titled "연관 질문 / 후속 질문 / 다음 단계"
  for (let idx = 0; idx < blocks.length - 1; idx += 1) {
    const cur = blocks[idx];
    const next = blocks[idx + 1];
    if (cur.type === 'heading') {
      const hText = inlineNodesToPlainText(cur.children);
      if (/(?:연관\s*질문|관련\s*질문|후속\s*질문|다음\s*단계)/.test(hText) && next.type === 'list') {
        for (const li of next.items.slice(0, 3)) {
          const itemText = inlineNodesToPlainText(li.children).trim();
          if (itemText && itemText.length <= 72) {
            addSuggestion(truncateChipLabel(itemText, 26), itemText, `explicit-${idx}-${itemText.slice(0, 12)}`);
          }
        }
      }
    }
  }

  // 2. Pending checklist items (- [ ] ...) — cite actual task rather than static label
  for (const b of blocks) {
    if (b.type === 'list') {
      const unchecked = b.items.find((it) => it.checked === false);
      if (unchecked) {
        const task = inlineNodesToPlainText(unchecked.children).replace(/`/g, '').trim();
        if (task) {
          addSuggestion(
            `${truncateChipLabel(task, 18)} 진행`,
            `체크리스트의 남은 항목("${task}")을 이어서 바로 진행해줘.`,
            'pending-checklist',
          );
        }
        break;
      }
    }
  }

  // Extract concrete context entities from tools + response
  const editedFiles: string[] = [];
  const executedCmds: string[] = [];
  for (const tc of input.toolCalls ?? []) {
    const cat = classifyToolCategory(tc.name);
    const hint = extractToolTargetHint(tc.args);
    if (cat === 'edit' && hint && !editedFiles.includes(hint)) {
      editedFiles.push(hint);
    } else if (cat === 'cmd' && hint && !executedCmds.includes(hint)) {
      executedCmds.push(hint);
    }
  }

  const { mentionedFiles, concepts } = extractInlineEntitiesAndConcepts(blocks);
  const allFiles = Array.from(new Set([...editedFiles, ...mentionedFiles]));
  const primaryFile = allFiles[0] || '';

  const concreteHeadings = extractResponseOutline(text)
    .map((h) => h.text.replace(/^\d+[.)]\s*/, '').replace(/\s*\([^)]*\)\s*$/, '').trim())
    .filter((h) => h.length >= 3 && !isGenericHeadingTitle(h));

  // 3. Error / build failure diagnostics (cite actual failing command or error token)
  const errorMatch = text.match(/\b(TS\d{4}|ERR_[A-Z_]+|ENOENT|ECONNREFUSED|SyntaxError|TypeError)\b/);
  const hasErrorSignal =
    Boolean(errorMatch) ||
    /(?:Command exited with code [1-9]|\bFAIL\b|실패|오류\s*발생)/i.test(text) ||
    blocks.some(
      (b) =>
        (b.type === 'callout' && (b.kind === 'caution' || b.kind === 'warning')) ||
        (b.type === 'code' && detectTerminalExitStatus(b.code, b.language)?.ok === false),
    );
  if (hasErrorSignal) {
    const errToken = errorMatch?.[1] || executedCmds[0] || '오류';
    addSuggestion(
      `${truncateChipLabel(errToken, 14)} 원인·수정`,
      `발생한 '${errToken}' 문제의 정확한 원인을 짚고 바로 수정해줘.`,
      'error-fix',
    );
  }

  // 4. Intent & Domain-aware specific suggestions
  const isUserAskingWhy = /(?:왜|원인|이유|안\s*돼|안돼|느려|늦게|오류|버그)/.test(lowUser);
  const isUserAskingHow = /(?:어떻게|방법|계획|설계|구조|추천|비교)/.test(lowUser);
  const hasPerfTopic = /(?:속도|지연|늦게|성능|캐시|cache|gzip|폴링|polling|sse|병목|최적화)/i.test(`${text}\n${userPrompt}`);
  const hasApkReleaseTopic = /(?:AGY-Control-v[\d.]+\.apk|releases\/tag\/v[\d.]+|Gradle|Android\s+APK)/i.test(text);
  const hasUiMobileTopic = /(?:모바일|390px|바텀\s*시트|위젯|widget|modal|모달|css|테마|레이아웃|UI)/i.test(`${text}\n${userPrompt}`);
  const hasAuthQuotaTopic = /(?:OAuth|토큰|token|할당량|quota|계정\s*전환|동기화|워커|worker)/i.test(`${text}\n${userPrompt}`);
  const alreadyCommittedOrReleased = /(?:GitHub\s*릴리스|releases\/tag|pushed|커밋.*푸시)/i.test(text);

  // 4A. Why/diagnosis question -> offer immediate action on the diagnosed root cause
  if (isUserAskingWhy && !hasErrorSignal) {
    const targetSubject = primaryFile || concreteHeadings[0] || concepts[0] || '지연 구간';
    addSuggestion(
      `${truncateChipLabel(targetSubject, 15)} 바로 개선`,
      `설명한 '${targetSubject}' 문제의 근본 원인을 기준으로 코드 개선을 바로 적용해줘.`,
      'why-to-fix',
    );
  }

  // 4B. Design/planning Q&A -> offer concrete 1st step or trade-off comparison
  if (isUserAskingHow && editedFiles.length === 0) {
    const focus = concreteHeadings[0] || concepts[0] || '제안한 구조';
    addSuggestion(
      `${truncateChipLabel(focus, 15)} 바로 구현`,
      `제안한 '${focus}' 방안으로 첫 단계 구현을 바로 시작해줘.`,
      'plan-to-build',
    );
  }

  // 4C. Performance / Caching / Latency chats
  if (hasPerfTopic) {
    addSuggestion(
      '캐시 무효화 조건 점검',
      `적용한 ${primaryFile || '트랜스크립트/UI'} 캐시가 데이터 변경이나 대화 전환 시 stale 없이 즉시 갱신되는지 확인해줘.`,
      'perf-cache',
    );
    if (!lowUser.includes('측정') && !lowUser.includes('벤치마크')) {
      addSuggestion(
        '구간별 응답 시간 측정',
        '요청 전송부터 파싱·화면 렌더링까지 단계별 소요 시간(ms)을 실제로 측정해 확인해줘.',
        'perf-bench',
      );
    }
  }

  // 4D. Android APK / Mobile / Live Widget UI chats
  if (hasApkReleaseTopic && !lowUser.includes('업데이트 확인')) {
    addSuggestion(
      '인앱 업데이트 감지 확인',
      `방금 배포한 새 APK 릴리스가 앱 내 '연동 · 앱 업데이트' 화면에서 정상 조회되고 다운로드되는지 확인해줘.`,
      'apk-updater',
    );
  }
  if (hasUiMobileTopic) {
    if (!/라이트\s*테마.*대비|360px/.test(lowUser)) {
      addSuggestion(
        '360px·라이트 테마 확인',
        `${primaryFile || '이번 UI'}가 360px 소형 화면과 라이트 테마에서도 대비·줄바꿈이 깔끔한지 확인해줘.`,
        'ui-mobile-light',
      );
    }
    if (/(?:위젯|widget|modal|모달)/i.test(text)) {
      addSuggestion(
        '위젯 실시간 데이터 연동',
        '현재 인라인/실시간 위젯이 게이트웨이 SSE 이벤트를 받아 자동 갱신되도록 더 고도화할 수 있을지 살펴봐줘.',
        'widget-live-sync',
      );
    }
  }

  // 4E. Account / Auth / OAuth / Quota chats
  if (hasAuthQuotaTopic) {
    addSuggestion(
      '만료·끊김 시 자동 복구',
      `${concepts[0] || '토큰·계정 동기화'} 중 만료나 네트워크 단절이 발생할 때 자동 재연결·복구가 제대로 동작하는지 점검해줘.`,
      'auth-recovery',
    );
  }

  // 4F. Code editing follow-ups referencing ACTUAL modified/discussed file
  if (editedFiles.length > 0 && !alreadyCommittedOrReleased) {
    addSuggestion(
      `${truncateChipLabel(primaryFile, 16)} 예외 점검`,
      `${primaryFile} 변경 부분에서 빈 데이터·오프라인·중복 호출 같은 엣지 케이스가 없는지 확인해줘.`,
      'file-edge',
    );
    if (!executedCmds.some((c) => /test/i.test(c))) {
      addSuggestion(
        '타입·단위 테스트 검증',
        `수정한 ${editedFiles.slice(0, 2).join(', ')}에 대해 typecheck와 단위 테스트를 실행해 검증해줘.`,
        'run-tests',
      );
    }
    addSuggestion(
      '변경사항 커밋·배포',
      `수정된 ${editedFiles.slice(0, 2).join(', ')} 파일을 커밋·푸시하고 릴리스까지 진행해줘.`,
      'git-ship',
    );
  }

  // 5. General Q&A / Multi-section drill-down (driven by real headings & bold/code concepts)
  for (const h of concreteHeadings.slice(0, 2)) {
    if (candidates.length >= 3) break;
    addSuggestion(
      `${truncateChipLabel(h, 17)} 자세히`,
      `방금 다룬 '${h}' 부분의 구체적 동작 원리나 실제 예시를 더 자세히 알려줘.`,
      `heading-${h.slice(0, 12)}`,
    );
  }

  if (candidates.length < 3 && concepts.length >= 2) {
    const c1 = concepts[0];
    const c2 = concepts[1];
    addSuggestion(
      `${truncateChipLabel(c1, 10)} vs ${truncateChipLabel(c2, 10)}`,
      `'${c1}'와 '${c2}'의 차이점과 실제 상황에서 언제 무엇을 쓰면 좋은지 비교해줘.`,
      'compare-concepts',
    );
  } else if (candidates.length < 3 && concepts.length === 1 && !lowUser.includes('예시')) {
    const c1 = concepts[0];
    addSuggestion(
      `${truncateChipLabel(c1, 17)} 활용 예시`,
      `방금 언급한 '${c1}'을 실제 코드나 워크플로우에서 어떻게 활용하면 좋을지 예시를 들어줘.`,
      'concept-example',
    );
  }

  // 6. Contextual non-repetitive fill if fewer than 3 candidates remain
  const topicAnchor = concreteHeadings[0] || primaryFile || concepts[0] || '';
  if (candidates.length < 3 && blocks.some((b) => b.type === 'code')) {
    addSuggestion(
      topicAnchor ? `${truncateChipLabel(topicAnchor, 16)} 코드 설명` : '코드 동작 흐름 해설',
      topicAnchor
        ? `'${topicAnchor}' 관련 코드의 핵심 흐름과 주의할 부분을 짚어줘.`
        : '방금 보여준 코드의 핵심 동작 흐름과 주의할 점을 짚어줘.',
      'code-walkthrough',
    );
  }

  if (candidates.length < 3 && blocks.some((b) => b.type === 'table' || b.type === 'chart' || b.type === 'donut')) {
    addSuggestion(
      '수치 기준 개선점 도출',
      '위 표와 지표 수치를 바탕으로 가장 먼저 개선하거나 눈여겨볼 포인트를 짚어줘.',
      'table-insight',
    );
  }

  if (candidates.length < 3 && !/(?:3줄|간단히|짧게|요약)/.test(lowUser) && text.length > 500) {
    addSuggestion(
      topicAnchor ? `${truncateChipLabel(topicAnchor, 17)} 핵심 요약` : '핵심 결론만 정리',
      topicAnchor
        ? `'${topicAnchor}' 내용을 핵심 결론 위주로 짧게 정리해줘.`
        : '방금 답변의 핵심 결론과 체크 포인트만 짧게 정리해줘.',
      'summary-fill',
    );
  }

  return candidates.slice(0, 3);
}

export interface MarkdownPartitionResult {
  hasDetails: boolean;
  summaryBlocks: MarkdownBlock[];
  detailBlocks: MarkdownBlock[];
  trailingFollowUps: Extract<MarkdownBlock, { type: 'followups' }>[];
  summaryHeadingCount: number;
  detailStats: {
    blockCount: number;
    sectionCount: number;
    codeCount: number;
    tableCount: number;
    fileCount: number;
    imageCount?: number;
    charCount: number;
  };
}

/**
 * Splits a verbose/structured assistant response into a clean at-a-glance summary section
 * and an expandable detail section ("자세히 보기") for fast mobile scanning and rendering.
 */
export function partitionMarkdownForSummary(
  blocks: MarkdownBlock[],
  rawText: string,
): MarkdownPartitionResult {
  const trailingFollowUps: Extract<MarkdownBlock, { type: 'followups' }>[] = [];
  const mainBlocks: MarkdownBlock[] = [];
  for (const b of blocks) {
    if (b.type === 'followups') {
      trailingFollowUps.push(b);
    } else {
      mainBlocks.push(b);
    }
  }

  const trimmedLen = (rawText || '').trim().length;
  const headingTotal = mainBlocks.filter((b) => b.type === 'heading').length;
  const hasHeavyBlock = mainBlocks.some(
    (b) =>
      b.type === 'table' ||
      b.type === 'doc' ||
      b.type === 'spec_list' ||
      (b.type === 'code' && b.code.split(/\r?\n/).length > 5),
  );

  const shouldConsiderSplit =
    mainBlocks.length >= 4 &&
    (trimmedLen > 480 || headingTotal >= 2 || hasHeavyBlock);

  if (!shouldConsiderSplit) {
    return {
      hasDetails: false,
      summaryBlocks: mainBlocks,
      detailBlocks: [],
      trailingFollowUps,
      summaryHeadingCount: mainBlocks.filter(
        (b) =>
          b.type === 'heading' &&
          inlineNodesToPlainText(b.children).trim().length > 0,
      ).length,
      detailStats: {
        blockCount: 0,
        sectionCount: 0,
        codeCount: 0,
        tableCount: 0,
        fileCount: 0,
        charCount: 0,
      },
    };
  }

  const summaryBlocks: MarkdownBlock[] = [];
  let collectedLeadText = false;
  let collectedHeading = false;
  let splitIndex = mainBlocks.length;

  for (let i = 0; i < mainBlocks.length; i++) {
    const b = mainBlocks[i];
    if (b.type === 'hr') {
      if (summaryBlocks.length > 0) {
        splitIndex = i + 1;
        break;
      }
      continue;
    }

    const isVisualLead =
      b.type === 'widget' ||
      b.type === 'metrics' ||
      b.type === 'progress' ||
      b.type === 'callout' ||
      b.type === 'image';

    if (isVisualLead && summaryBlocks.length < 4) {
      summaryBlocks.push(b);
      continue;
    }

    if (b.type === 'heading') {
      if (collectedHeading && summaryBlocks.length >= 2) {
        splitIndex = i;
        break;
      }
      collectedHeading = true;
      summaryBlocks.push(b);
      continue;
    }

    if ((b.type === 'paragraph' || b.type === 'blockquote') && !collectedLeadText) {
      collectedLeadText = true;
      summaryBlocks.push(b);
      // Stop right after we have at least one heading/visual card + lead summary sentence
      if (summaryBlocks.length >= 2) {
        splitIndex = i + 1;
        break;
      }
      continue;
    }

    if (
      (b.type === 'list' || b.type === 'timeline') &&
      !collectedLeadText &&
      summaryBlocks.length <= 2 &&
      b.items.length <= 4
    ) {
      collectedLeadText = true;
      summaryBlocks.push(b);
      splitIndex = i + 1;
      break;
    }

    // Stop cleanly before heavy detail sections (tables, long code, spec_lists, files, charts)
    if (summaryBlocks.length >= 1) {
      splitIndex = i;
      break;
    }

    // Fallback: ensure summary has at least 1 anchor block
    summaryBlocks.push(b);
    splitIndex = i + 1;
    break;
  }

  const detailBlocks = mainBlocks.slice(splitIndex);
  const detailHasHeavy = detailBlocks.some(
    (b) =>
      b.type === 'table' ||
      b.type === 'code' ||
      b.type === 'doc' ||
      b.type === 'spec_list' ||
      b.type === 'file' ||
      b.type === 'chart' ||
      b.type === 'donut',
  );

  if (
    summaryBlocks.length === 0 ||
    (detailBlocks.length < 2 && !detailHasHeavy)
  ) {
    return {
      hasDetails: false,
      summaryBlocks: mainBlocks,
      detailBlocks: [],
      trailingFollowUps,
      summaryHeadingCount: mainBlocks.filter(
        (b) =>
          b.type === 'heading' &&
          inlineNodesToPlainText(b.children).trim().length > 0,
      ).length,
      detailStats: {
        blockCount: 0,
        sectionCount: 0,
        codeCount: 0,
        tableCount: 0,
        fileCount: 0,
        charCount: 0,
      },
    };
  }

  const sectionCount = detailBlocks.filter((b) => b.type === 'heading').length;
  const codeCount = detailBlocks.filter((b) => b.type === 'code').length;
  const tableCount = detailBlocks.filter((b) => b.type === 'table').length;
  const imageCount = detailBlocks.reduce(
    (sum, b) => sum + (b.type === 'image' ? b.items.length : 0),
    0,
  );
  const fileCount = detailBlocks.reduce(
    (sum, b) =>
      sum + (b.type === 'file' ? b.items.length : b.type === 'sources' ? b.items.length : 0),
    0,
  );
  const summaryHeadingCount = summaryBlocks.filter(
    (b) =>
      b.type === 'heading' &&
      inlineNodesToPlainText(b.children).trim().length > 0,
  ).length;

  return {
    hasDetails: true,
    summaryBlocks,
    detailBlocks,
    trailingFollowUps,
    summaryHeadingCount,
    detailStats: {
      blockCount: detailBlocks.length,
      sectionCount,
      codeCount,
      tableCount,
      fileCount,
      imageCount,
      charCount: Math.max(0, trimmedLen - Math.min(trimmedLen, 160 * summaryBlocks.length)),
    },
  };
}


