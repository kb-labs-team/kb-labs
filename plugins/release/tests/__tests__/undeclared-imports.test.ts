import { describe, expect, it } from 'vitest';
import { extractBareSpecifiers } from '../../src/core/undeclared-imports.js';

describe('extractBareSpecifiers (TypeScript AST)', () => {
  it('ignores import-like text inside string literals and template literals', () => {
    const source = [
      'const doc = "import x from \'fake-double\'";',
      "const single = 'export * from \"fake-single\"';",
      'const tpl = `import(\'fake-template\') require("fake-tpl-req") from \'fake-tpl-from\'`;',
      'const nested = `prefix ${`inner from \'fake-nested\'`} suffix`;',
      'export { doc, single, tpl, nested };',
    ].join('\n');

    expect(extractBareSpecifiers(source)).toEqual([]);
  });

  it('handles regex literals containing quotes without desynchronizing subsequent imports', () => {
    const source = [
      'const re = /[\'"]/;',
      "import { real } from 'real-pkg';",
      "const other = /['\"`]/g;",
      "export * from 'real-export';",
      'export { re, real, other };',
    ].join('\n');

    expect(extractBareSpecifiers(source).sort()).toEqual(['real-export', 'real-pkg']);
  });

  it('detects dynamic import(), require(), and export ... from', () => {
    const source = [
      "export * from 'reexported-pkg';",
      "export const lazy = () => import('dynamic-pkg/sub');",
      "export const nonLiteral = (p) => import(p);",
      "export const tplWithExpr = (p) => import(`tpl-${p}`);",
      "const mod = require('cjs-pkg');",
      "const tplReq = require(`static-tpl-pkg`);",
      'export { mod, tplReq };',
    ].join('\n');

    expect(extractBareSpecifiers(source).sort()).toEqual([
      'cjs-pkg',
      'dynamic-pkg/sub',
      'reexported-pkg',
      'static-tpl-pkg',
    ]);
  });

  it('ignores line and block comments and non-bare specifiers', () => {
    const source = [
      "// import a from 'line-commented';",
      "/* import b from 'block-commented'; require('block-req'); */",
      "import './local.js';",
      "import '/abs.js';",
      "import '#internal';",
      "import 'node:fs';",
      "import 'https://example.com/mod.js';",
      "import ok from '@scope/pkg/entry';",
      'export default ok;',
    ].join('\n');

    expect(extractBareSpecifiers(source)).toEqual(['@scope/pkg/entry']);
  });
});
