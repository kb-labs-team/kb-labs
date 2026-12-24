/**
 * Detect runtime imports in a packed package's shipped `dist` code that the
 * package's manifest does not declare.
 *
 * Why this exists: the aggregated clean install of `pack-install` puts every
 * platform package into ONE consumer, and npm hoists a dependency declared by
 * package Y next to package X. If X imports `foo` but forgot to declare it,
 * X's import pass still succeeds there, while a real consumer installing only
 * X gets ERR_MODULE_NOT_FOUND. Only a static check can see that.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';
import ts from 'typescript';

export interface ManifestDeps {
  name?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  bundledDependencies?: unknown;
  bundleDependencies?: unknown;
}

function isBareSpecifier(spec: string): boolean {
  return !spec.startsWith('.') && !spec.startsWith('/') && !spec.startsWith('#') && !/^[a-z][a-z0-9+.-]*:/i.test(spec);
}

function staticStringArg(node: ts.Expression | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return undefined;
}

/**
 * Bare import specifiers of one JS source using the TypeScript AST so comments,
 * string literals, template literals, and regex literals never produce false
 * positives. Relative, absolute, `#imports` and URL-like ones are dropped.
 */
export function extractBareSpecifiers(source: string, fileName = 'file.js'): string[] {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found = new Set<string>();

  const record = (spec: string | undefined) => {
    if (spec && isBareSpecifier(spec)) {
      found.add(spec);
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        record(staticStringArg(node.arguments[0]));
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        record(staticStringArg(node.arguments[0]));
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return [...found];
}

/** `@a/b/c` -> `@a/b`, `a/b/c` -> `a`. */
export function packageNameOfSpecifier(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

const BUILTINS = new Set(builtinModules.map(m => m.replace(/^node:/, '')));

function listDistScripts(dir: string): string[] {
  const dist = join(dir, 'dist');
  if (!existsSync(dist)) { return []; }
  return (readdirSync(dist, { recursive: true }) as string[])
    .filter(f => /\.(?:m|c)?js$/.test(f))
    .map(f => join('dist', f));
}

/** Packages the manifest lets the runtime import. devDependencies do not count: consumers never install them. */
function declaredRuntimeDeps(manifest: ManifestDeps): Set<string> {
  const declared = new Set<string>([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ]);
  for (const bundled of [manifest.bundledDependencies, manifest.bundleDependencies]) {
    if (Array.isArray(bundled)) {
      for (const b of bundled) { if (typeof b === 'string') { declared.add(b); } }
    }
  }
  return declared;
}

/**
 * One message per (file, package) for imports in `dir/dist/**` of packages the
 * manifest does not declare. `allowlist` entries are an import name (`foo`,
 * `foo/sub`) or a `<package>:<import>` pair.
 */
export function findUndeclaredImports(dir: string, manifest: ManifestDeps, allowlist: string[] = []): string[] {
  const declared = declaredRuntimeDeps(manifest);
  const self = manifest.name ?? '';
  const allowed = new Set(allowlist);
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const file of listDistScripts(dir)) {
    let source: string;
    try { source = readFileSync(join(dir, file), 'utf8'); } catch { continue; }
    for (const spec of extractBareSpecifiers(source, file)) {
      const name = packageNameOfSpecifier(spec);
      if (name === self || BUILTINS.has(name) || BUILTINS.has(spec) || declared.has(name)) { continue; }
      if (allowed.has(name) || allowed.has(spec) || allowed.has(`${self}:${name}`)) { continue; }
      const key = `${file}\0${name}`;
      if (seen.has(key)) { continue; }
      seen.add(key);
      const dev = manifest.devDependencies && name in manifest.devDependencies
        ? ' (it is only in devDependencies, which consumers do not install)'
        : '';
      issues.push(
        `ERROR: undeclared dependency: ${self || 'package'} imports '${spec}' in ${file} but does not declare '${name}'${dev}\n` +
        '  hint: declare it in dependencies (or peerDependencies)',
      );
    }
  }
  return issues;
}
