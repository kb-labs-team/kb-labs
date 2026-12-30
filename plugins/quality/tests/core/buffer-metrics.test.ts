import { describe, expect, it } from 'vitest';
import { scanBufferMetrics } from '../../src/core/index.js';

const encoder = new TextEncoder();

describe('core/buffer-metrics — polyglot comment/string lexer, NUL binary guard, and indentation quantiles', () => {
  // case: S-475.2
  it('detects empty buffers and binary NUL bytes within the 8 KiB probe window', () => {
    const empty = scanBufferMetrics(new Uint8Array(0), 'TypeScript');
    expect(empty).toMatchObject({
      isBinary: false,
      codeLines: 0,
      commentLines: 0,
      blankLines: 0,
      maxIndent: 0,
      p95Indent: 0,
      deepLinesCount: 0,
      decodedText: '',
    });

    const binaryBuf = new Uint8Array([0x65, 0x78, 0x00, 0x70, 0x0a]);
    const binary = scanBufferMetrics(binaryBuf, 'TypeScript');
    expect(binary).toEqual({
      isBinary: true,
      codeLines: 0,
      commentLines: 0,
      blankLines: 0,
      maxIndent: 0,
      p95Indent: 0,
      deepLinesCount: 0,
    });
  });

  // case: S-475.2
  it('counts code, comment, and blank lines accurately across TypeScript, Go, Python, Rust, and SQL', () => {
    const tsSource = [
      '/* Header block',
      '   still comment */',
      '// line comment',
      '',
      'export const url = "https://example.com // not a comment /* either */";',
      'export const tpl = `value /* inside backtick */`; /* trailing comment */',
      '  \r',
    ].join('\r\n');
    const tsMetrics = scanBufferMetrics(encoder.encode(tsSource), 'TypeScript');
    expect(tsMetrics).toMatchObject({
      isBinary: false,
      codeLines: 2,
      commentLines: 3,
      blankLines: 2,
    });

    const goSource = [
      'package worker',
      '',
      '// Go doc comment',
      'func Run() string {',
      '\treturn "http://localhost/*ok*/"',
      '}',
      '',
    ].join('\n');
    expect(scanBufferMetrics(encoder.encode(goSource), 'Go')).toMatchObject({
      codeLines: 4,
      commentLines: 1,
      blankLines: 1,
      maxIndent: 1,
    });

    const pySource = [
      '# Python module header',
      '   ',
      'def compute(items):',
      '    # nested comment',
      '    return "#kept-in-string"',
      '',
    ].join('\n');
    expect(scanBufferMetrics(encoder.encode(pySource), 'Python')).toMatchObject({
      codeLines: 2,
      commentLines: 2,
      blankLines: 1,
      maxIndent: 1,
    });

    const rustSource = [
      '//! Crate docs',
      '/* block */',
      'pub fn add(a: i32, b: i32) -> i32 {',
      '    a + b // sum',
      '}',
    ].join('\n');
    expect(scanBufferMetrics(encoder.encode(rustSource), 'Rust')).toMatchObject({
      codeLines: 3,
      commentLines: 2,
      blankLines: 0,
      maxIndent: 1,
    });

    const sqlSource = '-- migration\nSELECT "--literal" FROM users;\n';
    expect(scanBufferMetrics(encoder.encode(sqlSource), 'SQL')).toMatchObject({
      codeLines: 1,
      commentLines: 1,
      blankLines: 0,
    });
  });

  // case: S-475.2
  it('computes maxIndent, p95Indent, and deepLinesCount (indent >= 5) deterministically', () => {
    const lines: string[] = [];
    for (let i = 0; i < 18; i += 1) {
      lines.push(`  const lvl1_${i} = ${i};`);
    }
    lines.push('          const lvl5 = true;');
    lines.push('            const lvl6 = true;');

    const res = scanBufferMetrics(encoder.encode(lines.join('\n')), 'TypeScript');
    expect(res.codeLines).toBe(20);
    expect(res.maxIndent).toBe(6);
    expect(res.p95Indent).toBe(5);
    expect(res.deepLinesCount).toBe(2);
  });
});
