import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyHref,
  detectTerminalExitStatus,
  extractMermaidFlowNodes,
  formatMathForDisplay,
  parseInline,
  parseMarkdownBlocks,
  tokenizeCodeLines,
} from '../src/ui/lib/chat-markdown.js';

test('parseMarkdownBlocks handles headings, paragraphs, dividers, math, and safe inline formatting', () => {
  const md = [
    '# 업데이트 요약',
    '',
    '이번 빌드는 **안정성**과 *속도*를 개선했고 ~~구버전~~을 대체하며 <u>핵심</u> 항목이 \$100 비용 없이 적용됩니다.',
    '',
    '단축키 <kbd>Ctrl+K</kbd> 또는 `npm run build`를 실행하세요.',
    '',
    '$$',
    'E = mc^2',
    '$$',
    '',
    '---',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].type, 'heading');
  assert.equal(blocks[0].level, 1);

  assert.equal(blocks[1].type, 'paragraph');
  const types = blocks[1].children.map((n) => n.type);
  assert.ok(types.includes('strong'));
  assert.ok(types.includes('em'));
  assert.ok(types.includes('del'));
  assert.ok(types.includes('underline'));
  // Ensure single currency string "$100" does not become a math node
  assert.ok(!types.includes('math'));

  assert.equal(blocks[2].type, 'paragraph');
  assert.ok(blocks[2].children.some((n) => n.type === 'kbd' && n.label === 'Ctrl+K'));
  assert.ok(blocks[2].children.some((n) => n.type === 'code' && n.code === 'npm run build'));

  assert.equal(blocks[3].type, 'math');
  assert.equal(blocks[3].tex, 'E = mc^2');

  assert.equal(blocks[4].type, 'hr');
});

test('parseMarkdownBlocks handles fenced code, unclosed streaming fences, and syntax tokenization', () => {
  const md = [
    '```ts',
    '// comment',
    'const msg = "hello";',
    'return 42;',
    '```',
    '',
    '```bash',
    '$ npm test',
    '# trailing streaming block',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'code');
  assert.equal(blocks[0].language, 'ts');
  assert.equal(blocks[0].unclosed, undefined);

  assert.equal(blocks[1].type, 'code');
  assert.equal(blocks[1].language, 'bash');
  assert.equal(blocks[1].unclosed, true);

  const tsLines = tokenizeCodeLines(blocks[0].code, 'ts');
  assert.equal(tsLines[0].tokens[0].kind, 'comment');
  assert.ok(tsLines[1].tokens.some((t) => t.kind === 'kw' && t.text === 'const'));
  assert.ok(tsLines[1].tokens.some((t) => t.kind === 'str' && t.text === '"hello"'));
  assert.ok(tsLines[2].tokens.some((t) => t.kind === 'num' && t.text === '42'));

  const diffLines = tokenizeCodeLines('@@ -1,2 +1,2 @@\n-old\n+new', 'diff');
  assert.equal(diffLines[0].diffKind, 'hunk');
  assert.equal(diffLines[1].diffKind, 'del');
  assert.equal(diffLines[2].diffKind, 'add');
});

test('parseMarkdownBlocks parses GFM tables, callouts, checklists, details, and source lists', () => {
  const md = [
    '| 작업 | 상태 | 완료 |',
    '| :--- | :---: | ---: |',
    '| UI 개선 | **완료** | 100% |',
    '| 테스트 | 진행 중 | 75% |',
    '',
    '> [!WARNING] 주의 필요',
    '> 배포 전 검증을 확인하세요.',
    '',
    '- [x] 파서 구현',
    '- [ ] 브라우저 확인',
    '',
    '<details>',
    '<summary>세부 로그</summary>',
    '내부 **세부** 내용입니다.',
    '</details>',
    '',
    '- [MDN Docs](https://developer.mozilla.org/) - 웹 표준',
    '- [GitHub Docs](https://docs.github.com/)',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].type, 'table');
  assert.deepEqual(blocks[0].alignments, ['left', 'center', 'right']);
  assert.equal(blocks[0].rows.length, 2);

  assert.equal(blocks[1].type, 'callout');
  assert.equal(blocks[1].kind, 'warning');
  assert.equal(blocks[1].title, '주의 필요');

  assert.equal(blocks[2].type, 'list');
  assert.equal(blocks[2].items[0].checked, true);
  assert.equal(blocks[2].items[1].checked, false);

  assert.equal(blocks[3].type, 'details');
  assert.equal(blocks[3].summary, '세부 로그');
  assert.equal(blocks[3].blocks[0].type, 'paragraph');

  assert.equal(blocks[4].type, 'sources');
  assert.equal(blocks[4].items.length, 2);
  assert.equal(blocks[4].items[0].domain, 'developer.mozilla.org');
  assert.equal(blocks[4].items[0].subtitle, '웹 표준');
});

test('classifyHref blocks XSS schemes and classifies file:/// and https:// cleanly', () => {
  assert.equal(classifyHref('javascript:alert(1)'), null);
  assert.equal(classifyHref('data:text/html,<script>1</script>'), null);

  const ext = classifyHref('https://example.com/docs');
  assert.deepEqual(ext, {
    kind: 'external',
    href: 'https://example.com/docs',
    domain: 'example.com',
  });

  const file = classifyHref('file:///d:/%EC%84%B8%EB%B9%88/src/App.tsx#L10-L20');
  assert.equal(file?.kind, 'file');
  if (file?.kind === 'file') {
    assert.equal(file.path, 'd:/세빈/src/App.tsx');
    assert.equal(file.lineRange, 'L10-L20');
  }

  const inline = parseInline('[클릭](javascript:alert(1)) 및 [파일](file:///d:/foo.ts#L5)');
  assert.ok(!inline.some((n) => n.type === 'link'));
  assert.ok(inline.some((n) => n.type === 'file' && n.path === 'd:/foo.ts'));
});

test('extractMermaidFlowNodes extracts sequential labels cleanly', () => {
  const mermaid = `flowchart LR
    A["사용자 요청"] --> B[분석 단계] --> C(결과 표시)`;
  assert.deepEqual(extractMermaidFlowNodes(mermaid), [
    '사용자 요청',
    '분석 단계',
    '결과 표시',
  ]);
});

test('formatMathForDisplay formats common TeX commands and superscripts', () => {
  const formatted = formatMathForDisplay('E = mc^2 \\quad \\cdot \\quad a^2 + b^2 = c^2 \\to \\infty');
  assert.ok(formatted.includes('mc²'));
  assert.ok(formatted.includes('a² + b² = c²'));
  assert.ok(formatted.includes('→ ∞'));
  assert.ok(!formatted.includes('\\quad'));
});

test('parseMarkdownBlocks parses rich result-report blocks (metrics, progress, timeline, chart, donut, file, doc, followups, embed) and terminal exit badges', () => {
  const md = [
    '```metrics',
    '테스트 통과 | 32 / 32 | +100%',
    'APK 크기 | 2.84 MB | v1.4.6',
    '```',
    '',
    '```progress',
    'UI 디자인 | 100%',
    '작업 진행 | 18 / 24',
    '```',
    '',
    '```timeline',
    '[x] 요청 접수 — 요구사항 정리 완료',
    '[/] 검증 진행 중 — Chrome CDP 점검',
    '```',
    '',
    '```chart',
    '1일: 22',
    '2일: 39',
    '3일: 88',
    '```',
    '',
    '```donut',
    '직접 유입 | 48',
    '검색 | 30',
    '기타 | 22',
    '```',
    '',
    '```file',
    'AGY-Control-v1.4.6.apk | APK · 2.84 MB | https://github.com/Jump2540/agy-control/releases/tag/v1.4.6',
    '```',
    '',
    '```doc',
    '# 릴리스 공지',
    '결과 보고용 UI가 추가되었습니다.',
    '```',
    '',
    '```followups',
    '- 모바일에서 차트를 확인해 볼까?',
    '- 새 APK 변경 내역 요약해줘',
    '```',
    '',
    '<agent-embed src="file:///C:/tmp/report-widget.html"></agent-embed>',
    '',
    '```terminal',
    '$ npm test',
    '✓ 32 tests passed',
    'Exit 0',
    '```',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].type, 'metrics');
  assert.equal(blocks[0].items.length, 2);
  assert.equal(blocks[0].items[0].tone, 'ok');

  assert.equal(blocks[1].type, 'progress');
  assert.equal(blocks[1].items[1].percent, 75);

  assert.equal(blocks[2].type, 'timeline');
  assert.equal(blocks[2].items[0].status, 'done');
  assert.equal(blocks[2].items[1].status, 'active');

  assert.equal(blocks[3].type, 'chart');
  assert.equal(blocks[3].points.length, 3);

  assert.equal(blocks[4].type, 'donut');
  assert.equal(blocks[4].items.length, 3);

  assert.equal(blocks[5].type, 'file');
  assert.equal(blocks[5].items[0].name, 'AGY-Control-v1.4.6.apk');

  assert.equal(blocks[6].type, 'doc');
  assert.equal(blocks[6].title, '릴리스 공지');

  assert.equal(blocks[7].type, 'followups');
  assert.equal(blocks[7].items[0], '모바일에서 차트를 확인해 볼까?');

  assert.equal(blocks[8].type, 'widget');
  assert.equal(blocks[8].title, 'report-widget.html');

  assert.equal(blocks[9].type, 'code');
  const exitStatus = detectTerminalExitStatus(blocks[9].code, 'terminal');
  assert.deepEqual(exitStatus, { code: 0, ok: true });
  const termLines = tokenizeCodeLines(blocks[9].code, 'terminal');
  assert.equal(termLines[1].tokens[0].kind, 'str');
});

test('parseMarkdownBlocks handles multiline agent-embed, spec_list card promotion, and mixed path/URL resource cards', () => {
  const md = [
    '<agent-embed',
    'src="file:///C:/Users/maste/.gemini/antigravity/brain/cid/widget.html"></agent-embed>',
    '',
    '- **구조화된 위젯**: 응답 카드 구성',
    '  - **KPI 카드 (`metrics`)**: 2~3열 대형 수치',
    '  - **진행률 (`progress`)**: 막대 비교 표시',
    '- **자동 업그레이드**: 표 상태 배지 지원',
    '',
    '- **로컬 배포**: `C:/Users/maste/.gemini/config/plugins/agy-control`',
    '- **GitHub 릴리스**: https://github.com/Jump2540/agy-control/releases/tag/v1.4.6',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].type, 'widget');
  assert.equal(blocks[0].title, 'widget.html');
  assert.equal(blocks[0].path, 'C:/Users/maste/.gemini/antigravity/brain/cid/widget.html');

  assert.equal(blocks[1].type, 'spec_list');
  assert.equal(blocks[1].items.length, 2);
  assert.equal(blocks[1].items[0].subItems?.length, 2);

  assert.equal(blocks[2].type, 'file');
  assert.equal(blocks[2].items.length, 2);
  assert.equal(blocks[2].items[0].path, 'C:/Users/maste/.gemini/config/plugins/agy-control');
  assert.equal(
    blocks[2].items[1].href,
    'https://github.com/Jump2540/agy-control/releases/tag/v1.4.6',
  );
});
