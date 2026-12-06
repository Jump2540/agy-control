import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyHref,
  classifyImageSource,
  deriveFollowUpQuestions,
  detectTerminalExitStatus,
  extractMermaidFlowNodes,
  extractResponseOutline,
  extractToolTargetHint,
  formatMathForDisplay,
  isImageFilePath,
  parseInline,
  parseMarkdownBlocks,
  partitionMarkdownForSummary,
  summarizeToolRunGroup,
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

test('summarizeToolRunGroup summarizes tool categories, file counts, and compact targets', () => {
  assert.equal(
    extractToolTargetHint({ Path: 'd:\\세빈\\src\\ui\\styles.css' }),
    'styles.css',
  );
  assert.equal(
    extractToolTargetHint({ CommandLine: 'npm test && npm run build' }),
    'npm test && npm run build',
  );

  const summary = summarizeToolRunGroup([
    { name: 'read_file', args: { Path: 'd:\\세빈\\src\\ui\\App.tsx' } },
    { name: 'edit_file', args: { Path: 'd:\\세빈\\src\\ui\\styles.css' } },
    { name: 'write_file', args: { Path: 'd:\\세빈\\src\\ui\\lib\\chat-markdown.ts' } },
    { name: 'run_command', args: { CommandLine: 'npm run typecheck' } },
  ]);

  assert.equal(summary.label, '변경 및 검증');
  assert.equal(summary.iconKind, 'diff');
  assert.equal(summary.toolCount, 4);
  assert.equal(summary.fileCount, 2);
  assert.equal(summary.items[0].category, 'search');
  assert.equal(summary.items[1].category, 'edit');
  assert.equal(summary.items[3].category, 'cmd');
  assert.equal(summary.items[3].target, 'npm run typecheck');
});

test('extractResponseOutline collects headings outside fenced code blocks', () => {
  const md = [
    '# v1.4.8 응답 UI',
    '',
    '```markdown',
    '# 코드블록 내부 제목은 무시',
    '```',
    '',
    '## 변경 요약',
    '',
    '### 세부 항목 (`MarkdownResponse`)',
  ].join('\n');

  const outline = extractResponseOutline(md);
  assert.deepEqual(outline, [
    { level: 1, text: 'v1.4.8 응답 UI' },
    { level: 2, text: '변경 요약' },
    { level: 3, text: '세부 항목 (MarkdownResponse)' },
  ]);
});

test('deriveFollowUpQuestions generates up to 3 contextual followups unless explicit block exists', () => {
  const withExplicit = [
    '# 보고서',
    '',
    '```followups',
    '- 첫 번째 질문',
    '- 두 번째 질문',
    '```',
  ].join('\n');
  assert.deepEqual(deriveFollowUpQuestions({ text: withExplicit }), []);

  const contextualMd = [
    '# APK 빌드 및 UI 개선 완료',
    '',
    '- [x] `ConversationChatView.tsx` 수정',
    '- [ ] 모바일 `390px` 실기기 최종 점검',
    '',
    '```bash',
    'npm test',
    '```',
    '',
    'https://github.com/Jump2540/agy-control/releases/tag/v1.4.8',
  ].join('\n');

  const suggestions = deriveFollowUpQuestions({
    text: contextualMd,
    userPrompt: '테스트 돌려보고 남은 체크리스트 정리해줘',
    toolCalls: [
      { name: 'edit_file', args: { Path: 'd:\\세빈\\src\\ui\\styles.css' } },
      { name: 'run_command', args: { CommandLine: 'npm test' } },
    ],
  });

  assert.ok(suggestions.length >= 2 && suggestions.length <= 3);
  assert.ok(suggestions.some((s) => s.label.includes('실기기') || s.label.includes('진행')));
  assert.ok(
    suggestions.every((s) => s.label.length > 0 && s.prompt.length > 0),
  );

  // Domain diversity test: performance diagnosis vs pure conceptual Q&A must yield distinct specific follow-ups
  const perfFollowUps = deriveFollowUpQuestions({
    userPrompt: '모바일에서 결과가 왜 늦게 뜨나요?',
    text: [
      '### 주요 원인: `conversations.ts` 전수 스캔과 캐시 부재',
      '',
      '매 폴링마다 `transcript_full.jsonl`을 통째로 읽고 있었으며 gzip 압축이 누락되어 지연이 발생했습니다.',
    ].join('\n'),
  });
  const conceptFollowUps = deriveFollowUpQuestions({
    userPrompt: '실시간 알림 구조 어떻게 설계할까요?',
    text: [
      '### SSE 스트림 기반 푸시',
      '',
      '**Server-Sent Events** 는 단방향 실시간 갱신에 단순하며, **WebSocket** 은 양방향 통신에 유리합니다.',
      '',
      '### 모바일 재연결 전략',
      '',
      '`Last-Event-ID` 기반 재연결을 권장합니다.',
    ].join('\n'),
  });

  assert.equal(perfFollowUps.length, 3);
  assert.equal(conceptFollowUps.length, 3);
  assert.notDeepEqual(
    perfFollowUps.map((f) => f.label),
    conceptFollowUps.map((f) => f.label),
  );
  assert.ok(perfFollowUps.some((f) => f.label.includes('캐시') || f.label.includes('conversations')));
  assert.ok(conceptFollowUps.some((f) => f.label.includes('구현') || f.label.includes('자세히') || f.label.includes('vs')));
});

test('partitionMarkdownForSummary splits rich responses into curated summary + expandable details while preserving followups and headings', () => {
  const shortMd = '## 간단 응답\n\n설정이 정상 적용되었습니다.';
  const shortBlocks = parseMarkdownBlocks(shortMd);
  const shortPart = partitionMarkdownForSummary(shortBlocks, shortMd);
  assert.equal(shortPart.hasDetails, false);
  assert.equal(shortPart.summaryBlocks.length, 2);

  const richMd = [
    '<agent-embed src="file:///C:/Users/maste/widget.html"></agent-embed>',
    '',
    '```metrics',
    '테스트 | 37 / 37 | PASS | good',
    '오버플로우 | 0 px | OK | good',
    '```',
    '',
    '### 핵심 결과 요약',
    '',
    '모바일 로딩 속도와 바텀 시트 터치감을 대폭 개선했습니다.',
    '',
    '### 상세 변경 표',
    '',
    '| 항목 | 상태 | 결과 |',
    '| :--- | :---: | ---: |',
    '| 캐시 적중 | 완료 | 0 ms |',
    '| 압축 전송 | 통과 | gzip |',
    '',
    '- **배포 경로**: `C:/Users/maste/.gemini/config/plugins/agy-control`',
    '- **릴리스**: https://github.com/Jump2540/agy-control/releases/tag/v1.5.0',
    '',
    '```followups',
    '- APK 바로 빌드해줘',
    '```',
  ].join('\n');

  const richBlocks = parseMarkdownBlocks(richMd);
  const part = partitionMarkdownForSummary(richBlocks, richMd);
  assert.equal(part.hasDetails, true);
  assert.equal(part.summaryHeadingCount, 1);
  assert.equal(part.trailingFollowUps.length, 1);
  assert.ok(part.summaryBlocks.some((b) => b.type === 'widget'));
  assert.ok(part.summaryBlocks.some((b) => b.type === 'metrics'));
  assert.ok(part.summaryBlocks.some((b) => b.type === 'paragraph'));
  assert.equal(part.detailStats.sectionCount, 1);
  assert.equal(part.detailStats.tableCount, 1);
  assert.equal(part.detailStats.fileCount, 2);
});

test('parseMarkdownBlocks & parseInline support local, remote, and HTML images safely', () => {
  assert.equal(isImageFilePath('C:/Users/maste/shot.PNG?v=1'), true);
  assert.equal(isImageFilePath('src/ui/App.tsx'), false);
  assert.equal(classifyImageSource('javascript:alert(1)'), null);
  assert.equal(classifyImageSource('data:text/html;base64,PHNjcmlwdD4='), null);

  const md = [
    '![모바일 화면](file:///C:/Users/maste/.gemini/antigravity/brain/abc/shot.png)',
    '',
    '<img src="https://example.com/diagram.webp" alt="아키텍처 다이어그램" />',
    '',
    '<img src="javascript:alert(1)" alt="bad" />',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].type, 'image');
  assert.equal(blocks[0].items[0].isLocalFile, true);
  assert.equal(blocks[0].items[0].alt, '모바일 화면');
  assert.ok(blocks[0].items[0].src.endsWith('shot.png'));

  assert.equal(blocks[1].type, 'image');
  assert.equal(blocks[1].items[0].isLocalFile, false);
  assert.equal(blocks[1].items[0].src, 'https://example.com/diagram.webp');
  assert.equal(blocks[1].items[0].alt, '아키텍처 다이어그램');

  // Unsafe img src must NOT become an image node
  assert.equal(blocks[2].type, 'paragraph');
  assert.ok(!blocks[2].children.some((n) => n.type === 'image'));

  const inlineNodes = parseInline('여기에 ![아이콘](scratch/icon.jpg) 참고');
  const imgNode = inlineNodes.find((n) => n.type === 'image');
  assert.ok(imgNode && imgNode.type === 'image');
  assert.equal(imgNode.isLocalFile, true);
  assert.equal(imgNode.src, 'scratch/icon.jpg');
});
