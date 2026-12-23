#!/usr/bin/env node
/**
 * Mechanical route authorization-scope validator (`INV-07`, `INV-12`, `ADR-0063` §4.4, `S-401.10`).
 *
 * Ensures every declared service route carries an explicit, valid `AuthorizationScope`
 * (`'public' | 'organization' | 'project' | 'execution' | 'self' | 'internal-service'`)
 * and valid optional `minimumAssurance` / `requiredPermissions` metadata.
 */

import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { CHECK_RESULT_FILE_ENV, writeCheckResult } from './lib/check-result.mjs';

export const CHECK_NAME = 'route-auth-scope';

export const VALID_AUTHORIZATION_SCOPES = Object.freeze([
  'public',
  'organization',
  'project',
  'execution',
  'self',
  'internal-service',
]);

export const VALID_HUMAN_ASSURANCE_LEVELS = Object.freeze([
  'none',
  'human-session',
  'browser-operator',
  'owner-reauthenticated',
]);

const SCOPE_SET = new Set(VALID_AUTHORIZATION_SCOPES);
const ASSURANCE_SET = new Set(VALID_HUMAN_ASSURANCE_LEVELS);
const FASTIFY_HTTP_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'options',
  'all',
]);

const FASTIFY_RECEIVER_PATTERN = /^(?:app|server|fastify|router|instance|srv)$/i;

const WORKSPACE_ROUTE_SCAN_SERVICES = Object.freeze([
  'gateway',
  'host',
  'rest-api',
  'workflow',
  'marketplace',
  'marketplace-registry',
]);

function isFastifyReceiverExpression(expr) {
  if (ts.isIdentifier(expr)) {
    return FASTIFY_RECEIVER_PATTERN.test(expr.text);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return FASTIFY_RECEIVER_PATTERN.test(expr.name.text);
  }
  return false;
}

const EXCLUDED_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.git',
  '.turbo',
  '__tests__',
  'test',
  'tests',
  'fixtures',
]);

/**
 * Validate an iterable of route scope declarations (`RouteAuthScopeDeclaration` or Fastify-extracted descriptors).
 *
 * @param {Iterable<Record<string, unknown>>} routes
 * @param {{ checkName?: string; defaultFile?: string; requireNonEmpty?: boolean }} [options]
 */
export function validateRouteAuthScopes(routes, options = {}) {
  const check = options.checkName ?? process.env.KB_DEVKIT_CHECK_NAME ?? CHECK_NAME;
  const defaultFile = options.defaultFile ?? 'routes';
  const issues = [];

  if (!routes || typeof routes[Symbol.iterator] !== 'function') {
    issues.push({
      check,
      code: 'INVALID_ROUTE_COLLECTION',
      severity: 'error',
      file: defaultFile,
      message: 'Route scope validator requires an iterable collection of route declarations.',
    });
    return { valid: false, issues, checkedCount: 0 };
  }

  const routeList = Array.from(routes);
  if (options.requireNonEmpty === true && routeList.length === 0) {
    issues.push({
      check,
      code: 'EMPTY_ROUTE_COLLECTION',
      severity: 'error',
      file: defaultFile,
      message: 'Route scope registry is empty; expected at least one classified route (INV-03, INV-07).',
    });
    return { valid: false, issues, checkedCount: 0 };
  }

  const seenRoutes = new Map();

  routeList.forEach((entry, index) => {
    const file = typeof entry?.file === 'string' && entry.file.trim() !== '' ? entry.file : defaultFile;
    const line = typeof entry?.line === 'number' && Number.isInteger(entry.line) ? entry.line : undefined;
    const servicePrefix = typeof entry?.service === 'string' && entry.service.trim() !== '' ? `${entry.service}:` : '';

    if (!entry || typeof entry !== 'object') {
      issues.push({
        check,
        code: 'INVALID_ROUTE_DECLARATION',
        severity: 'error',
        file,
        ...(line !== undefined ? { line } : {}),
        message: `Route entry at index ${index} must be an object.`,
      });
      return;
    }

    const rawMethod = typeof entry.method === 'string' ? entry.method.trim().toUpperCase() : '';
    const rawUrl =
      typeof entry.url === 'string'
        ? entry.url.trim()
        : typeof entry.path === 'string'
          ? entry.path.trim()
          : '';

    if (!rawMethod) {
      issues.push({
        check,
        code: 'MISSING_ROUTE_METHOD',
        severity: 'error',
        file,
        ...(line !== undefined ? { line } : {}),
        message: `Route declaration "${rawUrl || `#${index}`}" is missing an HTTP/WS method.`,
      });
    }

    if (!rawUrl || !rawUrl.startsWith('/')) {
      issues.push({
        check,
        code: 'INVALID_ROUTE_URL',
        severity: 'error',
        file,
        ...(line !== undefined ? { line } : {}),
        message: `Route declaration "${rawMethod || 'UNKNOWN'} ${rawUrl || `#${index}`}" must declare an absolute path starting with "/".`,
      });
    }

    const configObj =
      entry.config && typeof entry.config === 'object' && !Array.isArray(entry.config)
        ? entry.config
        : undefined;
    const rawScope =
      entry.scope ??
      entry.authScope ??
      configObj?.authScope ??
      configObj?.kbAuthScope;

    if (rawScope === undefined || rawScope === null || (typeof rawScope === 'string' && rawScope.trim() === '')) {
      issues.push({
        check,
        code: 'MISSING_ROUTE_AUTH_SCOPE',
        severity: 'error',
        file,
        ...(line !== undefined ? { line } : {}),
        message: `Route "${rawMethod || 'UNKNOWN'} ${rawUrl || `#${index}`}" is missing an explicit AuthorizationScope (expected one of: ${VALID_AUTHORIZATION_SCOPES.join(', ')}).`,
      });
    } else if (typeof rawScope !== 'string' || !SCOPE_SET.has(rawScope)) {
      issues.push({
        check,
        code: 'INVALID_ROUTE_AUTH_SCOPE',
        severity: 'error',
        file,
        ...(line !== undefined ? { line } : {}),
        message: `Route "${rawMethod || 'UNKNOWN'} ${rawUrl || `#${index}`}" declares invalid AuthorizationScope "${String(rawScope)}" (expected one of: ${VALID_AUTHORIZATION_SCOPES.join(', ')}).`,
      });
    }

    if (entry.minimumAssurance !== undefined) {
      if (typeof entry.minimumAssurance !== 'string' || !ASSURANCE_SET.has(entry.minimumAssurance)) {
        issues.push({
          check,
          code: 'INVALID_ROUTE_ASSURANCE',
          severity: 'error',
          file,
          ...(line !== undefined ? { line } : {}),
          message: `Route "${rawMethod || 'UNKNOWN'} ${rawUrl || `#${index}`}" declares invalid minimumAssurance "${String(entry.minimumAssurance)}" (expected one of: ${VALID_HUMAN_ASSURANCE_LEVELS.join(', ')}).`,
        });
      }
    }

    if (entry.requiredPermissions !== undefined) {
      if (
        !Array.isArray(entry.requiredPermissions) ||
        entry.requiredPermissions.some(
          (perm) => typeof perm !== 'string' || perm.trim() === '' || perm.trim() === '*',
        )
      ) {
        issues.push({
          check,
          code: 'INVALID_ROUTE_PERMISSIONS',
          severity: 'error',
          file,
          ...(line !== undefined ? { line } : {}),
          message: `Route "${rawMethod || 'UNKNOWN'} ${rawUrl || `#${index}`}" must declare requiredPermissions as an array of explicit non-wildcard permission IDs.`,
        });
      }
    }

    if (rawMethod && rawUrl) {
      const routeKey = `${servicePrefix}${rawMethod} ${rawUrl}`;
      const previousScope = seenRoutes.get(routeKey);
      if (previousScope !== undefined && previousScope !== rawScope) {
        issues.push({
          check,
          code: 'CONFLICTING_ROUTE_AUTH_SCOPE',
          severity: 'error',
          file,
          ...(line !== undefined ? { line } : {}),
          message: `Route "${rawMethod} ${rawUrl}" has conflicting AuthorizationScope declarations ("${String(previousScope)}" vs "${String(rawScope)}").`,
        });
      } else {
        seenRoutes.set(routeKey, rawScope);
      }
    }
  });

  return {
    valid: issues.length === 0,
    issues,
    checkedCount: routeList.length,
  };
}

function getPropertyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode)) {
    return nameNode.text;
  }
  return undefined;
}

function readObjectProperty(objectLiteral, propName) {
  for (const prop of objectLiteral.properties) {
    if (ts.isPropertyAssignment(prop) && getPropertyName(prop.name) === propName) {
      return prop.initializer;
    }
  }
  return undefined;
}

function readStringLiteral(node) {
  if (!node) {
    return undefined;
  }
  if (ts.isStringLiteralLike(node)) {
    return node.text;
  }
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return readStringLiteral(node.expression);
  }
  return undefined;
}

function readStringArrayLiteral(node) {
  if (!node) {
    return undefined;
  }
  const unwrapped =
    ts.isAsExpression(node) || ts.isSatisfiesExpression(node) ? node.expression : node;
  if (!ts.isArrayLiteralExpression(unwrapped)) {
    return undefined;
  }
  const values = [];
  for (const el of unwrapped.elements) {
    const str = readStringLiteral(el);
    if (str === undefined) {
      return null;
    }
    values.push(str);
  }
  return values;
}

function extractScopeFromOptionsObject(optionsNode) {
  if (!optionsNode) {
    return {};
  }
  const unwrapped =
    ts.isAsExpression(optionsNode) || ts.isSatisfiesExpression(optionsNode)
      ? optionsNode.expression
      : optionsNode;
  if (!ts.isObjectLiteralExpression(unwrapped)) {
    return {};
  }

  const directScope =
    readStringLiteral(readObjectProperty(unwrapped, 'scope')) ??
    readStringLiteral(readObjectProperty(unwrapped, 'authScope')) ??
    readStringLiteral(readObjectProperty(unwrapped, 'kbAuthScope'));
  const directAssurance = readStringLiteral(readObjectProperty(unwrapped, 'minimumAssurance'));
  const directPermsNode = readObjectProperty(unwrapped, 'requiredPermissions');
  const directPerms = directPermsNode ? readStringArrayLiteral(directPermsNode) : undefined;

  const configProp = readObjectProperty(unwrapped, 'config');
  const configUnwrapped =
    configProp && (ts.isAsExpression(configProp) || ts.isSatisfiesExpression(configProp))
      ? configProp.expression
      : configProp;
  if (configUnwrapped && ts.isObjectLiteralExpression(configUnwrapped)) {
    const configScope =
      readStringLiteral(readObjectProperty(configUnwrapped, 'authScope')) ??
      readStringLiteral(readObjectProperty(configUnwrapped, 'kbAuthScope')) ??
      readStringLiteral(readObjectProperty(configUnwrapped, 'scope'));
    const configAssurance = readStringLiteral(readObjectProperty(configUnwrapped, 'minimumAssurance'));
    const configPermsNode = readObjectProperty(configUnwrapped, 'requiredPermissions');
    const configPerms = configPermsNode ? readStringArrayLiteral(configPermsNode) : undefined;
    return {
      scope: directScope ?? configScope,
      minimumAssurance: directAssurance ?? configAssurance,
      requiredPermissions: directPerms ?? configPerms,
    };
  }

  return {
    scope: directScope,
    minimumAssurance: directAssurance,
    requiredPermissions: directPerms,
  };
}

/**
 * Extract declared `ROUTE_AUTH_SCOPES` / `routeAuthScopes` arrays and Fastify `.get/.post/.../.route`
 * registrations from a TypeScript/JavaScript module.
 */
export function extractRoutesFromSource(sourceText, filePath = 'source.ts') {
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const registryByRouteKey = new Map();
  const declaredRegistryRoutes = [];
  const fastifyRoutes = [];

  function parseRouteDeclarationObject(objNode) {
    const unwrapped =
      ts.isAsExpression(objNode) || ts.isSatisfiesExpression(objNode)
        ? objNode.expression
        : objNode;
    if (!ts.isObjectLiteralExpression(unwrapped)) {
      return undefined;
    }
    const method = readStringLiteral(readObjectProperty(unwrapped, 'method'));
    const url =
      readStringLiteral(readObjectProperty(unwrapped, 'url')) ??
      readStringLiteral(readObjectProperty(unwrapped, 'path'));
    const meta = extractScopeFromOptionsObject(unwrapped);
    const pos = sourceFile.getLineAndCharacterOfPosition(unwrapped.getStart(sourceFile));
    return {
      method: method ? method.toUpperCase() : '',
      url: url ?? '',
      ...(meta.scope !== undefined ? { scope: meta.scope } : {}),
      ...(meta.minimumAssurance !== undefined ? { minimumAssurance: meta.minimumAssurance } : {}),
      ...(meta.requiredPermissions !== undefined
        ? { requiredPermissions: meta.requiredPermissions ?? ['*'] }
        : {}),
      file: filePath,
      line: pos.line + 1,
    };
  }

  function collectArrayElements(initNode) {
    if (!initNode) {
      return undefined;
    }
    if (ts.isAsExpression(initNode) || ts.isSatisfiesExpression(initNode)) {
      return collectArrayElements(initNode.expression);
    }
    if (
      ts.isCallExpression(initNode) &&
      ts.isPropertyAccessExpression(initNode.expression) &&
      initNode.expression.name.text === 'freeze' &&
      initNode.arguments.length === 1
    ) {
      return collectArrayElements(initNode.arguments[0]);
    }
    if (ts.isArrayLiteralExpression(initNode)) {
      return initNode.elements;
    }
    return undefined;
  }

  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /^(?:ROUTE_AUTH_SCOPES|routeAuthScopes|[A-Z0-9_]+_ROUTE_AUTH_SCOPES)$/.test(node.name.text)
    ) {
      const elements = collectArrayElements(node.initializer);
      if (elements) {
        for (const el of elements) {
          const parsed = parseRouteDeclarationObject(el);
          if (parsed) {
            declaredRegistryRoutes.push(parsed);
            if (parsed.method && parsed.url && parsed.scope !== undefined) {
              registryByRouteKey.set(`${parsed.method} ${parsed.url}`, parsed);
            }
          }
        }
      }
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      isFastifyReceiverExpression(node.expression.expression)
    ) {
      const propName = node.expression.name.text;
      if (FASTIFY_HTTP_METHODS.has(propName) && node.arguments.length >= 2) {
        const url = readStringLiteral(node.arguments[0]);
        if (url && url.startsWith('/')) {
          const method = propName.toUpperCase();
          const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
          const optionsMeta =
            node.arguments.length >= 3 ? extractScopeFromOptionsObject(node.arguments[1]) : {};
          const fallback = registryByRouteKey.get(`${method} ${url}`);
          fastifyRoutes.push({
            method,
            url,
            ...(optionsMeta.scope !== undefined
              ? { scope: optionsMeta.scope }
              : fallback?.scope !== undefined
                ? { scope: fallback.scope }
                : {}),
            ...(optionsMeta.minimumAssurance !== undefined
              ? { minimumAssurance: optionsMeta.minimumAssurance }
              : fallback?.minimumAssurance !== undefined
                ? { minimumAssurance: fallback.minimumAssurance }
                : {}),
            ...(optionsMeta.requiredPermissions !== undefined
              ? { requiredPermissions: optionsMeta.requiredPermissions ?? ['*'] }
              : fallback?.requiredPermissions !== undefined
                ? { requiredPermissions: fallback.requiredPermissions }
                : {}),
            file: filePath,
            line: pos.line + 1,
          });
        }
      } else if (propName === 'route' && node.arguments.length >= 1) {
        const arg0 = node.arguments[0];
        const parsed = parseRouteDeclarationObject(arg0);
        if (parsed && parsed.url.startsWith('/')) {
          const fallback = registryByRouteKey.get(`${parsed.method} ${parsed.url}`);
          fastifyRoutes.push({
            ...parsed,
            ...(parsed.scope === undefined && fallback?.scope !== undefined
              ? { scope: fallback.scope }
              : {}),
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  return {
    declaredRegistryRoutes,
    fastifyRoutes,
  };
}

/**
 * Validate a single TypeScript/JavaScript source file or JSON route fixture file.
 */
export function validateRouteScopeFile(filePath, options = {}) {
  const content = readFileSync(filePath, 'utf8');
  if (filePath.endsWith('.json')) {
    const parsed = JSON.parse(content);
    const routes = Array.isArray(parsed) ? parsed : parsed?.routes;
    return validateRouteAuthScopes(routes, {
      ...options,
      defaultFile: filePath,
      requireNonEmpty: options.requireNonEmpty ?? true,
    });
  }

  const { declaredRegistryRoutes, fastifyRoutes } = extractRoutesFromSource(content, filePath);
  const combined = [
    ...declaredRegistryRoutes,
    ...fastifyRoutes.filter(
      (route) =>
        !declaredRegistryRoutes.some(
          (decl) => decl.method === route.method && decl.url === route.url,
        ),
    ),
  ];

  return validateRouteAuthScopes(combined, {
    ...options,
    defaultFile: filePath,
  });
}

async function discoverRouteScopeRegistryFiles(rootDir) {
  const discovered = [];
  if (!existsSync(rootDir)) {
    return discovered;
  }

  async function walk(currentDir) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) {
          await walk(fullPath);
        }
      } else if (
        entry.isFile() &&
        (entry.name === 'route-auth-scopes.json' ||
          entry.name.endsWith('.route-scopes.json') ||
          entry.name === 'route-auth-scopes.ts')
      ) {
        discovered.push(fullPath);
      }
    }
  }

  await walk(rootDir);
  return discovered.sort();
}

async function discoverServiceRouteSourceFiles(workspaceRoot) {
  const discovered = [];

  async function walk(currentDir, insideSrc) {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) {
          await walk(fullPath, insideSrc || entry.name === 'src');
        }
      } else if (
        insideSrc &&
        entry.isFile() &&
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.d.ts') &&
        !entry.name.endsWith('.test.ts') &&
        !entry.name.endsWith('.spec.ts') &&
        entry.name !== 'route-auth-scopes.ts'
      ) {
        discovered.push(fullPath);
      }
    }
  }

  for (const serviceName of WORKSPACE_ROUTE_SCAN_SERVICES) {
    const serviceDir = path.join(workspaceRoot, 'services', serviceName);
    if (existsSync(serviceDir)) {
      await walk(serviceDir, false);
    }
  }

  return discovered.sort();
}

/**
 * Scan declared route-scope registries AND actual Fastify route registrations under
 * `services/{gateway,host,rest-api,workflow,marketplace,marketplace-registry}/**\/src/**\/*.ts`
 * (or explicitly supplied source/fixture files). Fails closed when zero registries or
 * zero routes are discovered (`M6`, `INV-07`, `INV-12`).
 */
export async function checkWorkspaceRouteAuthScopes(workspaceRoot, options = {}) {
  const checkName = options.checkName ?? process.env.KB_DEVKIT_CHECK_NAME ?? CHECK_NAME;
  const isExplicitFiles = Boolean(options.files);
  const registryFiles = isExplicitFiles
    ? options.files.map((file) => path.resolve(workspaceRoot, file))
    : await discoverRouteScopeRegistryFiles(path.join(workspaceRoot, 'services'));
  const routeSourceFiles = isExplicitFiles
    ? []
    : await discoverServiceRouteSourceFiles(workspaceRoot);

  const issues = [];
  const allDeclarations = [];
  const globalRegistryMap = new Map();

  if (!isExplicitFiles && registryFiles.length === 0) {
    issues.push({
      check: checkName,
      code: 'EMPTY_ROUTE_SCOPE_REGISTRIES',
      severity: 'error',
      file: 'services',
      message:
        'Zero route-auth-scope registry files discovered under services/. Expected route-auth-scopes.{json,ts} or *.route-scopes.json (fail-closed, M6).',
    });
  }

  for (const filePath of registryFiles) {
    const content = await readFile(filePath, 'utf8');
    if (filePath.endsWith('.json')) {
      const parsed = JSON.parse(content);
      const routes = Array.isArray(parsed) ? parsed : parsed?.routes;
      const res = validateRouteAuthScopes(routes, {
        checkName,
        defaultFile: filePath,
        requireNonEmpty: true,
      });
      issues.push(...res.issues);
      if (Array.isArray(routes)) {
        for (const entry of routes) {
          allDeclarations.push({ ...entry, file: entry?.file ?? filePath });
          if (entry && typeof entry === 'object' && typeof entry.method === 'string') {
            const url = typeof entry.url === 'string' ? entry.url : entry.path;
            const scope = entry.scope ?? entry.authScope ?? entry.config?.authScope;
            if (typeof url === 'string' && typeof scope === 'string') {
              globalRegistryMap.set(`${entry.method.trim().toUpperCase()} ${url.trim()}`, {
                ...entry,
                scope,
                file: filePath,
              });
            }
          }
        }
      }
    } else {
      const { declaredRegistryRoutes, fastifyRoutes } = extractRoutesFromSource(content, filePath);
      for (const decl of declaredRegistryRoutes) {
        allDeclarations.push(decl);
        if (decl.method && decl.url && decl.scope !== undefined) {
          globalRegistryMap.set(`${decl.method} ${decl.url}`, decl);
        }
      }
      const combined = [
        ...declaredRegistryRoutes,
        ...fastifyRoutes.filter(
          (route) =>
            !declaredRegistryRoutes.some(
              (decl) => decl.method === route.method && decl.url === route.url,
            ),
        ),
      ];
      const res = validateRouteAuthScopes(combined, {
        checkName,
        defaultFile: filePath,
        requireNonEmpty: true,
      });
      issues.push(...res.issues);
    }
  }

  const discoveredFastifyRoutes = [];
  for (const filePath of routeSourceFiles) {
    const content = await readFile(filePath, 'utf8');
    const { declaredRegistryRoutes, fastifyRoutes } = extractRoutesFromSource(content, filePath);
    for (const decl of declaredRegistryRoutes) {
      allDeclarations.push(decl);
      if (decl.method && decl.url && decl.scope !== undefined) {
        globalRegistryMap.set(`${decl.method} ${decl.url}`, decl);
      }
    }
    for (const route of fastifyRoutes) {
      const key = `${route.method} ${route.url}`;
      const regMatch = globalRegistryMap.get(key);
      const merged = {
        ...route,
        ...(route.scope === undefined && regMatch?.scope !== undefined
          ? { scope: regMatch.scope }
          : {}),
        ...(route.minimumAssurance === undefined && regMatch?.minimumAssurance !== undefined
          ? { minimumAssurance: regMatch.minimumAssurance }
          : {}),
        ...(route.requiredPermissions === undefined && regMatch?.requiredPermissions !== undefined
          ? { requiredPermissions: regMatch.requiredPermissions }
          : {}),
      };
      discoveredFastifyRoutes.push(merged);
    }
  }

  if (discoveredFastifyRoutes.length > 0) {
    const routeRes = validateRouteAuthScopes(discoveredFastifyRoutes, {
      checkName,
      defaultFile: 'services',
    });
    issues.push(...routeRes.issues);
  }

  const seenGlobalKeys = new Set();
  for (const entry of allDeclarations) {
    if (entry && typeof entry === 'object' && typeof entry.method === 'string') {
      const url = typeof entry.url === 'string' ? entry.url : entry.path;
      if (typeof url === 'string' && url.trim() !== '') {
        seenGlobalKeys.add(`${entry.method.trim().toUpperCase()} ${url.trim()}`);
      }
    }
  }
  for (const route of discoveredFastifyRoutes) {
    seenGlobalKeys.add(`${route.method} ${route.url}`);
  }
  const checkedRoutes = isExplicitFiles
    ? allDeclarations.length > 0
      ? allDeclarations.length
      : seenGlobalKeys.size
    : seenGlobalKeys.size;
  const checkedCount = checkedRoutes;

  if (!isExplicitFiles && checkedRoutes === 0) {
    issues.push({
      check: checkName,
      code: 'EMPTY_ROUTE_COLLECTION',
      severity: 'error',
      file: 'services',
      message:
        'Zero routes discovered across service registries and Fastify route sources (fail-closed, M6).',
    });
  }

  return {
    valid: issues.length === 0,
    issues,
    checkedCount,
    checkedRoutes,
    scannedFiles: [...registryFiles, ...routeSourceFiles],
    registryFiles,
    routeSourceFiles,
  };
}

function parseCliArgs(argv) {
  const files = [];
  let workspaceRoot = process.cwd();
  let failExitCode = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === '--fixture' || arg === '--file') && argv[i + 1]) {
      files.push(argv[i + 1]);
      i += 1;
    } else if (arg === '--workspace' && argv[i + 1]) {
      workspaceRoot = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--strict' || arg === '--exit-code') {
      failExitCode = true;
    }
  }

  return { files, workspaceRoot, failExitCode };
}

function readOptionalStdin() {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

async function runCli() {
  const cli = parseCliArgs(process.argv.slice(2));
  const rawStdin = cli.files.length === 0 ? (await readOptionalStdin()).trim() : '';
  let input = {};
  if (rawStdin) {
    try {
      input = JSON.parse(rawStdin);
    } catch {
      writeCheckResult([
        {
          check: CHECK_NAME,
          severity: 'error',
          file: '.',
          message: 'Invalid JSON input supplied on stdin to check-route-auth-scope.',
        },
      ]);
      process.exit(cli.failExitCode ? 1 : 0);
    }
  }

  const checkName = input.check ?? process.env.KB_DEVKIT_CHECK_NAME ?? CHECK_NAME;
  const workspaceRoot =
    typeof input.workspaceRoot === 'string' ? input.workspaceRoot : cli.workspaceRoot;
  const files =
    cli.files.length > 0
      ? cli.files
      : Array.isArray(input.files)
        ? input.files
        : undefined;

  const result = await checkWorkspaceRouteAuthScopes(workspaceRoot, {
    checkName,
    ...(files ? { files } : {}),
  });

  writeCheckResult(result.issues);
  if (cli.failExitCode && !process.env[CHECK_RESULT_FILE_ENV] && !result.valid) {
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  await runCli();
}
