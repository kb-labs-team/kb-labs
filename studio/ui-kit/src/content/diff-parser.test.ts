import { describe, expect, it } from 'vitest';
import {
  buildSplitRows,
  computeInlineDiff,
  computeUnifiedInlineHighlights,
  detectLanguageFromPath,
  isImagePath,
  isMarkdownPath,
  parseUnifiedDiff,
} from './diff-parser';

const SAMPLE_MULTI_HUNK = `diff --git a/src/greeter.ts b/src/greeter.ts
index 1111111..2222222 100644
--- a/src/greeter.ts
+++ b/src/greeter.ts
@@ -1,4 +1,5 @@ export function greet
 export function greet(name: string) {
-  return "hi " + name;
+  const label = name.trim();
+  return \`hello \${label}\`;
 }
@@ -20,3 +21,2 @@ export function bye
 export function bye() {
-  console.log("bye");
 }
`;

describe('diff-parser', () => {
  // case: S-506.3
  it('parses multi-hunk unified diffs with accurate old/new line numbers and stats', () => {
    const parsed = parseUnifiedDiff(SAMPLE_MULTI_HUNK);
    expect(parsed.oldPath).toBe('src/greeter.ts');
    expect(parsed.newPath).toBe('src/greeter.ts');
    expect(parsed.isBinary).toBe(false);
    expect(parsed.hasStructuredHunks).toBe(true);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(2);
    expect(parsed.hunks).toHaveLength(2);

    const h0 = parsed.hunks[0]!;
    expect(h0.oldStart).toBe(1);
    expect(h0.newStart).toBe(1);
    expect(h0.section).toBe('export function greet');
    expect(h0.lines.map(l => [l.type, l.oldLineNumber, l.newLineNumber])).toEqual([
      ['context', 1, 1],
      ['remove', 2, null],
      ['add', null, 2],
      ['add', null, 3],
      ['context', 3, 4],
    ]);

    const h1 = parsed.hunks[1]!;
    expect(h1.oldStart).toBe(20);
    expect(h1.newStart).toBe(21);
    expect(h1.lines.map(l => [l.type, l.oldLineNumber, l.newLineNumber])).toEqual([
      ['context', 20, 21],
      ['remove', 21, null],
      ['context', 22, 22],
    ]);
  });

  // case: S-506.3
  it('detects binary diffs and empty input', () => {
    expect(parseUnifiedDiff('')).toEqual({
      isBinary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
      hasStructuredHunks: false,
    });

    const binary = parseUnifiedDiff(
      'diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n',
    );
    expect(binary.isBinary).toBe(true);
    expect(binary.newPath).toBe('logo.png');
  });

  // case: S-506.3
  it('builds aligned split rows and intra-line emphasis ranges', () => {
    const parsed = parseUnifiedDiff(SAMPLE_MULTI_HUNK);
    const rows = buildSplitRows(parsed.hunks[0]!, 0);
    expect(rows).toHaveLength(4);
    expect(rows[0]!.left.type).toBe('context');
    expect(rows[0]!.right.type).toBe('context');
    expect(rows[1]!.left.type).toBe('remove');
    expect(rows[1]!.right.type).toBe('add');
    expect(rows[2]!.left.type).toBe('empty');
    expect(rows[2]!.right.type).toBe('add');

    const inline = computeInlineDiff('const a = "old";', 'const a = "new";');
    expect(inline.oldRange).toEqual({ start: 11, end: 14 });
    expect(inline.newRange).toEqual({ start: 11, end: 14 });

    const unifiedInline = computeUnifiedInlineHighlights(parsed.hunks[0]!);
    expect(unifiedInline.size).toBe(2);
  });

  // case: S-506.2
  it('detects syntax languages and markdown/image paths', () => {
    expect(detectLanguageFromPath('src/index.ts')).toBe('typescript');
    expect(detectLanguageFromPath('studio/App.tsx')).toBe('tsx');
    expect(detectLanguageFromPath('deploy/Dockerfile')).toBe('dockerfile');
    expect(detectLanguageFromPath('.env.local')).toBe('ini');
    expect(detectLanguageFromPath('notes/plan.md')).toBe('markdown');
    expect(detectLanguageFromPath('Makefile')).toBe('makefile');
    expect(detectLanguageFromPath('unknown.xyzabc')).toBeUndefined();
    expect(isMarkdownPath('docs/README.mdx')).toBe(true);
    expect(isMarkdownPath('src/app.ts')).toBe(false);
    expect(isImagePath('assets/preview.png')).toBe(true);
    expect(isImagePath('assets/preview.svg')).toBe(false);
  });
});
