import { describe, expect, it } from 'vitest';
import type { ZonePolicyRule } from '../../src/contracts/index.js';
import {
  extractPolyglotImports,
  isNodeBuiltinSpecifier,
  matchZoneForPath,
  resolveSiblingUnit,
} from '../../src/core/polyglot-imports.js';

describe('core/polyglot-imports — TS/Go/Python/Rust import extraction, node builtins, zone matching, and sibling units', () => {
  // case: S-475.3
  it('extracts imports with accurate line numbers across TS, Go, Python, and Rust while masking comments', () => {
    const tsCode = [
      '// import { fake } from "commented-line";',
      '/* import "commented-block"; */',
      'import { a } from "@acme/core";',
      'export type { B } from "./types.js";',
      'const dyn = await import("node:fs/promises");',
      'const cjs = require("picocolors");',
    ].join('\n');
    expect(extractPolyglotImports(tsCode, 'TypeScript')).toEqual([
      { specifier: '@acme/core', line: 3 },
      { specifier: './types.js', line: 4 },
      { specifier: 'node:fs/promises', line: 5 },
      { specifier: 'picocolors', line: 6 },
    ]);

    const goCode = [
      'package main',
      '// import "ignored/comment"',
      'import "fmt"',
      'import (',
      '  alias "github.com/acme/repo/internal/auth"',
      '  /* "ignored/block" */',
      '  "os"',
      ')',
    ].join('\n');
    expect(extractPolyglotImports(goCode, 'Go')).toEqual([
      { specifier: 'fmt', line: 3 },
      { specifier: 'github.com/acme/repo/internal/auth', line: 5 },
      { specifier: 'os', line: 7 },
    ]);

    const pyCode = [
      '# from fake import nope',
      'from app.services.billing import charge',
      'import os, json as js',
    ].join('\n');
    expect(extractPolyglotImports(pyCode, 'Python')).toEqual([
      { specifier: 'app.services.billing', line: 2 },
      { specifier: 'os', line: 3 },
      { specifier: 'json', line: 3 },
    ]);

    const rustCode = [
      '// use crate::fake::Ignored;',
      'use crate::engine::Runner;',
      'pub use std::collections::HashMap;',
    ].join('\n');
    expect(extractPolyglotImports(rustCode, 'Rust')).toEqual([
      { specifier: 'crate::engine::Runner', line: 2 },
      { specifier: 'std::collections::HashMap', line: 3 },
    ]);

    expect(extractPolyglotImports('', 'TypeScript')).toEqual([]);
    expect(extractPolyglotImports('SELECT 1;', 'SQL')).toEqual([]);
  });

  // case: S-475.3
  it('identifies Node.js built-in specifiers with or without node: prefix', () => {
    expect(isNodeBuiltinSpecifier('node:fs')).toBe(true);
    expect(isNodeBuiltinSpecifier('  fs/promises  ')).toBe(true);
    expect(isNodeBuiltinSpecifier('worker_threads')).toBe(true);
    expect(isNodeBuiltinSpecifier('@kb-labs/sdk')).toBe(false);
    expect(isNodeBuiltinSpecifier('./fs.js')).toBe(false);
  });

  // case: S-475.3
  it('matches configured architectural zones or infers top-level directories and resolves sibling isolation units', () => {
    expect(matchZoneForPath('packages/core/index.ts', [])).toEqual({ id: 'packages', label: 'packages' });
    expect(matchZoneForPath('index.ts', [])).toEqual({ id: 'root', label: 'Root' });

    const zones: ZonePolicyRule[] = [
      { id: 'plugins', label: 'Plugins', globs: ['plugins/**'], isolateSiblings: true },
      { id: 'core', label: 'Core', globs: ['core/**'] },
    ];
    expect(matchZoneForPath('plugins/quality/src/index.ts', zones).id).toBe('plugins');
    expect(matchZoneForPath('scripts/build.mjs', zones)).toEqual({ id: 'unassigned', label: 'Unassigned' });

    expect(resolveSiblingUnit('plugins/quality/src/index.ts', zones[0], '@kb-labs/quality')).toBe(
      'pkg:@kb-labs/quality',
    );
    expect(resolveSiblingUnit('plugins/quality/src/index.ts', zones[0])).toBe('dir:plugins/quality');
    expect(resolveSiblingUnit('plugins/qa/src/index.ts', zones[0])).toBe('dir:plugins/qa');
    expect(resolveSiblingUnit('root-entry.ts', undefined)).toBe('file:root-entry.ts');
  });
});
