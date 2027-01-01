#!/usr/bin/env node
/**
 * Static AST guard verifying runtime/service callers (`services/`, `plugins/`, `cli/`)
 * do not bypass `BillingContext` / `QuotaGovernanceEngine` when invoking governed
 * platform adapters (`llm`, `embeddings`, `vectorStore`, `storage`).
 *
 * Covers:
 * - Direct property access: `platform.llm.complete(...)`, `ctx.platform.storage.write(...)`
 * - `getAdapter()` calls: `platform.getAdapter('llm')` (including bound variables)
 * - Resolved bindings: `const llm = platform.llm; llm.complete(...)`
 * - Destructured aliases: `const { llm, embeddings: emb } = platform; emb.embed(...)`,
 *   `const { complete } = platform.llm; complete(...)`
 *
 * Outputs JSON `{ issues: [...] }`. Pass `--strict` to exit non-zero on findings.
 */

import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { writeCheckResult } from './lib/check-result.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, '../..');

export const SCAN_DIRS = Object.freeze(['services', 'plugins', 'cli']);
export const GOVERNED_ADAPTERS = new Set(['llm', 'embeddings', 'vectorStore', 'storage']);
export const GOVERNED_METHODS = Object.freeze({
  llm: new Set(['complete', 'stream', 'chatWithTools']),
  embeddings: new Set(['embed']),
  vectorStore: new Set(['upsert', 'delete', 'search', 'count']),
  storage: new Set(['read', 'write', 'delete', 'list', 'exists']),
});

const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.turbo',
  '.git',
  '__tests__',
  '__mocks__',
  'fixtures',
]);

const PLATFORM_RECEIVER_NAMES = new Set(['platform', 'services', 'platformServices', 'runtimePlatform']);

const GOVERNED_WRAPPER_FILES = new Set([
  'services/gateway/app/src/llm/routes.ts',
  'services/gateway/app/src/platform/routes.ts',
  'services/gateway/app/src/llm/budget-guard.ts',
  'services/rest-api/app/src/routes/adapter-call.ts',
  'services/rest-api/app/src/routes/governed-llm.ts',
  'services/workflow/engine/src/workflow-repository.ts',
  'cli/commands/src/commands/system/logs/logs-summarize.ts',
]);

const EXPLICIT_EXEMPT_RE = /^\s*\/\/\s*@quota-exempt:\s+\S+/m;

const GOVERNED_SDK_HOOKS = new Set([
  'useLLM',
  'useEmbeddings',
  'useVectorStore',
  'useStorage',
  'usePlatform',
]);

const GLOBAL_PLATFORM_IMPORT_RE =
  /from\s+['"]@kb-labs\/(?:core-runtime|cli-runtime)['"]/;

function isSourceFile(fileName) {
  if (!/\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/.test(fileName)) {
    return false;
  }
  if (
    fileName.endsWith('.d.ts') ||
    fileName.endsWith('.test.ts') ||
    fileName.endsWith('.test.js') ||
    fileName.endsWith('.test.mjs') ||
    fileName.endsWith('.spec.ts') ||
    fileName.endsWith('.spec.js')
  ) {
    return false;
  }
  return true;
}

async function collectFiles(dir, out = []) {
  if (!existsSync(dir)) {
    return out;
  }
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      await collectFiles(path.join(dir, entry.name), out);
    } else if (entry.isFile() && isSourceFile(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

function getPropertyNameText(node) {
  if (ts.isIdentifier(node)) {
    return node.text;
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function isPlatformExpression(expr) {
  if (!expr) {
    return false;
  }
  if (ts.isIdentifier(expr) && PLATFORM_RECEIVER_NAMES.has(expr.text)) {
    return true;
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'platform') {
    return true;
  }
  if (ts.isAsExpression(expr) || ts.isTypeAssertionExpression(expr) || ts.isParenthesizedExpression(expr)) {
    return isPlatformExpression(expr.expression);
  }
  return false;
}

/**
 * Unwrap wrappers (`as`, parentheses, non-null assertion) to inspect the inner node.
 */
function unwrapExpression(expr) {
  let current = expr;
  while (
    current &&
    (ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

/**
 * Return governed adapter name if `expr` evaluates to `platform.<adapter>` or
 * `platform.getAdapter('<adapter>')`.
 */
function resolveGovernedAdapterExpr(expr) {
  const inner = unwrapExpression(expr);
  if (!inner) {
    return null;
  }
  if (ts.isPropertyAccessExpression(inner)) {
    const adapterName = inner.name.text;
    if (GOVERNED_ADAPTERS.has(adapterName) && isPlatformExpression(inner.expression)) {
      return { adapter: adapterName, pattern: 'direct-property' };
    }
  }
  if (ts.isElementAccessExpression(inner) && inner.argumentExpression) {
    const adapterName = getPropertyNameText(inner.argumentExpression);
    if (adapterName && GOVERNED_ADAPTERS.has(adapterName) && isPlatformExpression(inner.expression)) {
      return { adapter: adapterName, pattern: 'direct-property' };
    }
  }
  if (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    inner.expression.name.text === 'getAdapter' &&
    isPlatformExpression(inner.expression.expression) &&
    inner.arguments.length >= 1
  ) {
    const argName = getPropertyNameText(inner.arguments[0]);
    if (argName && GOVERNED_ADAPTERS.has(argName)) {
      return { adapter: argName, pattern: 'getAdapter' };
    }
  }
  return null;
}

export function analyzeSourceText(filePath, content) {
  const normalizedInputPath = filePath.replace(/\\/g, '/');
  if (GOVERNED_WRAPPER_FILES.has(normalizedInputPath) || EXPLICIT_EXEMPT_RE.test(content)) {
    return [];
  }

  const scriptKind = filePath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : filePath.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

  const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind);
  const importsGlobalPlatform = GLOBAL_PLATFORM_IMPORT_RE.test(content);
  const normalizedPath = filePath.replace(/\\/g, '/');
  const isPluginFile = normalizedPath.startsWith('plugins/');
  const issues = [];
  const seen = new Set();

  /** Map local variable identifier -> `{ adapter, pattern }` */
  const adapterBindings = new Map();
  /** Map local method identifier -> `{ adapter, method, pattern }` */
  const methodBindings = new Map();
  /** Track governed SDK hook bindings (useLLM, useEmbeddings, useVectorStore, useStorage, usePlatform) */
  const governedHookVars = new Set();

  function isInjectedPluginParameter(identNode) {
    if (!isPluginFile || importsGlobalPlatform || !ts.isIdentifier(identNode)) {
      return false;
    }
    const name = identNode.text;
    let cur = identNode.parent;
    while (cur) {
      if (
        ts.isFunctionDeclaration(cur) ||
        ts.isFunctionExpression(cur) ||
        ts.isArrowFunction(cur) ||
        ts.isMethodDeclaration(cur)
      ) {
        for (const param of cur.parameters) {
          if (ts.isIdentifier(param.name) && param.name.text === name) {
            return true;
          }
          if (ts.isObjectBindingPattern(param.name)) {
            for (const el of param.name.elements) {
              if (ts.isIdentifier(el.name) && el.name.text === name) {
                return true;
              }
            }
          }
        }
      }
      cur = cur.parent;
    }
    return false;
  }

  function isGovernedHookCall(expr) {
    const inner = unwrapExpression(expr);
    if (!inner || !ts.isCallExpression(inner)) {
      return false;
    }
    const callee = unwrapExpression(inner.expression);
    return ts.isIdentifier(callee) && GOVERNED_SDK_HOOKS.has(callee.text);
  }

  function isExemptPlatformExpr(expr) {
    const inner = unwrapExpression(expr);
    if (!inner) {
      return false;
    }
    if (ts.isIdentifier(inner) && governedHookVars.has(inner.text)) {
      return true;
    }
    if (isGovernedHookCall(inner)) {
      return true;
    }
    if (ts.isPropertyAccessExpression(inner) && inner.name.text === 'platform') {
      const obj = unwrapExpression(inner.expression);
      if (ts.isIdentifier(obj) && obj.text === 'ctx') {
        return isPluginFile && !importsGlobalPlatform;
      }
    }
    return isInjectedPluginParameter(inner);
  }

  function recordIssue(node, adapter, pattern, detail) {
    const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const line = pos.line + 1;
    const column = pos.character + 1;
    const key = `${line}:${column}:${adapter}:${pattern}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    issues.push({
      file: filePath,
      line,
      column,
      adapter,
      pattern,
      message: detail,
    });
  }

  // First pass: collect resolved bindings and destructured aliases
  function collectBindings(node) {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpression(node.initializer);

      // const llm = useLLM() OR const p = usePlatform()
      if (ts.isIdentifier(node.name) && isGovernedHookCall(init)) {
        governedHookVars.add(node.name.text);
      }

      // const llm = platform.llm  OR  const emb = platform.getAdapter('embeddings')
      if (ts.isIdentifier(node.name)) {
        const direct = resolveGovernedAdapterExpr(init);
        if (direct) {
          const receiverExpr = unwrapExpression(init);
          const receiverTarget =
            receiverExpr && (ts.isPropertyAccessExpression(receiverExpr) || ts.isElementAccessExpression(receiverExpr))
              ? receiverExpr.expression
              : receiverExpr && ts.isCallExpression(receiverExpr) && ts.isPropertyAccessExpression(receiverExpr.expression)
                ? receiverExpr.expression.expression
                : null;
          if (!receiverTarget || !isExemptPlatformExpr(receiverTarget)) {
            adapterBindings.set(node.name.text, {
              adapter: direct.adapter,
              pattern: direct.pattern === 'getAdapter' ? 'getAdapter-binding' : 'resolved-binding',
            });
          }
        }
      }

      // const { llm, embeddings: emb } = platform
      if (ts.isObjectBindingPattern(node.name) && isPlatformExpression(init) && !isExemptPlatformExpr(init)) {
        for (const el of node.name.elements) {
          const propName = el.propertyName
            ? getPropertyNameText(el.propertyName)
            : ts.isIdentifier(el.name)
              ? el.name.text
              : null;
          if (propName && GOVERNED_ADAPTERS.has(propName) && ts.isIdentifier(el.name)) {
            adapterBindings.set(el.name.text, {
              adapter: propName,
              pattern: 'destructured-adapter',
            });
          }
        }
      }

      // const { complete: runComplete } = platform.llm
      if (ts.isObjectBindingPattern(node.name)) {
        const adapterSource = resolveGovernedAdapterExpr(init);
        const initInner = unwrapExpression(init);
        const initReceiver =
          initInner && (ts.isPropertyAccessExpression(initInner) || ts.isElementAccessExpression(initInner))
            ? initInner.expression
            : null;
        const boundSource =
          adapterSource && (!initReceiver || !isExemptPlatformExpr(initReceiver))
            ? adapterSource
            : ts.isIdentifier(init)
              ? adapterBindings.get(init.text) ?? null
              : null;
        if (boundSource) {
          for (const el of node.name.elements) {
            const propName = el.propertyName
              ? getPropertyNameText(el.propertyName)
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null;
            if (propName && GOVERNED_METHODS[boundSource.adapter].has(propName) && ts.isIdentifier(el.name)) {
              methodBindings.set(el.name.text, {
                adapter: boundSource.adapter,
                method: propName,
                pattern: 'destructured-method',
              });
            }
          }
        }
      }
    }
    ts.forEachChild(node, collectBindings);
  }

  // Second pass: inspect calls to governed adapters
  function inspectCalls(node) {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression);

      // Pattern 1: platform.getAdapter('llm') direct call (even if chained)
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'getAdapter' &&
        isPlatformExpression(callee.expression) &&
        !isExemptPlatformExpr(callee.expression) &&
        node.arguments.length >= 1
      ) {
        const argName = getPropertyNameText(node.arguments[0]);
        if (argName && GOVERNED_ADAPTERS.has(argName)) {
          recordIssue(
            node,
            argName,
            'getAdapter',
            `Direct getAdapter("${argName}") call without BillingContext / QuotaGovernanceEngine reference.`,
          );
        }
      }

      // Pattern 2: direct property call e.g. platform.llm.complete(...) or bound llm.complete(...)
      if (ts.isPropertyAccessExpression(callee)) {
        const methodName = callee.name.text;
        const receiver = unwrapExpression(callee.expression);
        const directAdapter = resolveGovernedAdapterExpr(receiver);
        const directReceiverBase =
          receiver && (ts.isPropertyAccessExpression(receiver) || ts.isElementAccessExpression(receiver))
            ? receiver.expression
            : null;
        if (
          directAdapter &&
          GOVERNED_METHODS[directAdapter.adapter].has(methodName) &&
          (!directReceiverBase || !isExemptPlatformExpr(directReceiverBase))
        ) {
          recordIssue(
            node,
            directAdapter.adapter,
            directAdapter.pattern,
            `Governed adapter call ${directAdapter.adapter}.${methodName}() without BillingContext / QuotaGovernanceEngine reference.`,
          );
        } else if (ts.isIdentifier(receiver)) {
          const bound = adapterBindings.get(receiver.text);
          if (bound && GOVERNED_METHODS[bound.adapter].has(methodName)) {
            recordIssue(
              node,
              bound.adapter,
              bound.pattern,
              `Governed adapter call via ${bound.pattern} ${receiver.text}.${methodName}() (${bound.adapter}) without BillingContext / QuotaGovernanceEngine reference.`,
            );
          }
        }
      }

      // Pattern 3: destructured method call e.g. const { complete } = platform.llm; complete(...)
      if (ts.isIdentifier(callee)) {
        const boundMethod = methodBindings.get(callee.text);
        if (boundMethod) {
          recordIssue(
            node,
            boundMethod.adapter,
            boundMethod.pattern,
            `Governed adapter call via destructured alias ${callee.text}() (${boundMethod.adapter}.${boundMethod.method}) without BillingContext / QuotaGovernanceEngine reference.`,
          );
        }
      }
    }
    ts.forEachChild(node, inspectCalls);
  }

  collectBindings(sourceFile);
  inspectCalls(sourceFile);
  return issues;
}

export async function runCheck(rootDir = DEFAULT_ROOT) {
  const issues = [];
  for (const relDir of SCAN_DIRS) {
    const absDir = path.join(rootDir, relDir);
    const files = await collectFiles(absDir);
    for (const file of files) {
      const content = await readFile(file, 'utf8');
      const relPath = path.relative(rootDir, file).split(path.sep).join('/');
      const fileIssues = analyzeSourceText(relPath, content);
      issues.push(...fileIssues);
    }
  }
  return { issues };
}

async function main() {
  const args = process.argv.slice(2);
  let rootDir = DEFAULT_ROOT;
  let strict = true;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--root' && args[i + 1]) {
      rootDir = path.resolve(args[i + 1]);
      i += 1;
    } else if (args[i] === '--strict') {
      strict = true;
    } else if (args[i] === '--no-strict' || args[i] === '--warn') {
      strict = false;
    }
  }

  const result = await runCheck(rootDir);
  if (process.env.KB_DEVKIT_CHECK_RESULT_FILE) {
    writeCheckResult(result.issues);
    return;
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (strict && result.issues.length > 0) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
