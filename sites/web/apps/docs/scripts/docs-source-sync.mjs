import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  cliReferenceSources,
  commandSources,
  errorCatalogSource,
  sdkExportSources,
  sourceFragmentSources,
} from '../lib/doc-source-map.mjs';
import { renderGeneratedDocSource } from '../lib/expand-doc-sources.mjs';
import { parseNodeEnginePolicy } from '@kb-labs/plugin-contracts/node-engine-policy';

const docsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(docsDir, '../../../..');

function collectSnippetFiles(dir, baseDir = dir, acc = {}) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSnippetFiles(full, baseDir, acc);
    } else if (entry.isFile() && /\.(?:ts|tsx|js|mjs|yaml|yml|json)$/.test(entry.name)) {
      const rel = path.relative(baseDir, full).split(path.sep).join('/');
      acc[rel] = readFileSync(full, 'utf8').replace(/\r\n/g, '\n').trimEnd();
    }
  }
  return acc;
}

export function collectGeneratedSources() {
  const generated = Object.fromEntries(Object.entries(commandSources).map(([command, source]) => {
    const sourceText = readFileSync(path.join(repoRoot, source.source), 'utf8');
    return [command, { source: source.source, examples: findCommand(sourceText, source.source, command) }];
  }));
  const nodePolicySource = sourceFragmentSources.nodePolicy;
  const rootManifest = JSON.parse(readFileSync(path.join(repoRoot, nodePolicySource), 'utf8'));
  const { requiredMajor } = parseNodeEnginePolicy(rootManifest.engines?.node);
  const codeSnippets = collectSnippetFiles(path.join(docsDir, 'snippets'));
  return {
    commands: generated,
    nodePolicy: { source: nodePolicySource, requiredMajor },
    codeSnippets,
  };
}

export function collectErrorsCatalog() {
  const raw = JSON.parse(readFileSync(path.join(repoRoot, errorCatalogSource), 'utf8'));
  const byArea = new Map();
  for (const item of raw.codes ?? []) {
    const area = item.area || 'other';
    if (!byArea.has(area)) byArea.set(area, []);
    byArea.get(area).push({
      code: item.code,
      ...(item.stage ? { stage: item.stage } : {}),
      ...(item.severity ? { severity: item.severity } : {}),
      retryable: Boolean(item.retryable),
      ...(item.processExitClass ? { processExitClass: item.processExitClass } : {}),
      ...(typeof item.httpStatus === 'number' ? { httpStatus: item.httpStatus } : {}),
      message: item.message ?? '',
      ...(item.hint ? { hint: item.hint } : {}),
    });
  }

  const areas = [...byArea.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([area, codes]) => ({
      area,
      codes: codes.sort((a, b) => a.code.localeCompare(b.code)),
    }));

  return {
    source: errorCatalogSource,
    version: raw.version ?? 1,
    totalCodes: (raw.codes ?? []).length,
    environmentVariables: [...(raw.environmentVariables ?? [])].sort(),
    areas,
  };
}

function unwrapExpr(node) {
  let cur = node;
  while (cur && (ts.isSatisfiesExpression(cur) || ts.isAsExpression(cur) || ts.isParenthesizedExpression(cur))) {
    cur = cur.expression;
  }
  return cur;
}

function objectProperty(object, name, sourcePath) {
  const unwrapped = unwrapExpr(object);
  if (!unwrapped || !ts.isObjectLiteralExpression(unwrapped)) {
    throw new Error(`Expected an object in ${sourcePath}`);
  }
  const property = unwrapped.properties.find((item) =>
    ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) && item.name.text === name);
  if (!property || !ts.isPropertyAssignment(property)) {
    throw new Error(`Property "${name}" was not found in ${sourcePath}`);
  }
  return property.initializer;
}

function optionalProperty(object, name) {
  const unwrapped = unwrapExpr(object);
  if (!unwrapped || !ts.isObjectLiteralExpression(unwrapped)) return undefined;
  const property = unwrapped.properties.find((item) =>
    ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) && item.name.text === name);
  return property && ts.isPropertyAssignment(property) ? property.initializer : undefined;
}

function staticString(node) {
  const unwrapped = unwrapExpr(node);
  if (!unwrapped) return undefined;
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticString(unwrapped.left);
    const right = staticString(unwrapped.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  return undefined;
}

function extractFlags(flagsNode) {
  const unwrapped = unwrapExpr(flagsNode);
  if (!unwrapped || !ts.isObjectLiteralExpression(unwrapped)) return [];
  const flags = [];
  for (const prop of unwrapped.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : undefined;
    if (!name) continue;
    const init = unwrapExpr(prop.initializer);
    let type = 'unknown';
    let description;
    if (init && ts.isObjectLiteralExpression(init)) {
      const typeNode = optionalProperty(init, 'type');
      const descNode = optionalProperty(init, 'description');
      type = staticString(typeNode) ?? 'unknown';
      description = staticString(descNode);
    }
    flags.push({
      name,
      type,
      ...(description ? { description } : {}),
    });
  }
  return flags.sort((a, b) => a.name.localeCompare(b.name));
}

function extractExamples(examplesNode) {
  const unwrapped = unwrapExpr(examplesNode);
  if (!unwrapped || !ts.isArrayLiteralExpression(unwrapped)) return [];
  return unwrapped.elements.map((el) => staticString(el)).filter((v) => typeof v === 'string');
}

function walkTsFiles(absDir) {
  const files = [];
  for (const entry of readdirSync(absDir)) {
    if (entry === '__tests__' || entry === 'node_modules') continue;
    const full = path.join(absDir, entry);
    const st = statSync(full);
    if (st.isDirectory()) files.push(...walkTsFiles(full));
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.spec.ts') && !entry.endsWith('.d.ts')) {
      files.push(full);
    }
  }
  return files.sort();
}

function parseFlagsFromInterface(source, interfaceName) {
  for (const stmt of source.statements) {
    if (ts.isInterfaceDeclaration(stmt) && stmt.name.text === interfaceName) {
      return stmt.members
        .filter(ts.isPropertySignature)
        .map((member) => {
          const name = ts.isIdentifier(member.name) || ts.isStringLiteral(member.name) ? member.name.text : undefined;
          const typeText = member.type ? member.type.getText(source).replace(/\s+/g, ' ').trim() : 'unknown';
          return name ? { name, type: typeText } : undefined;
        })
        .filter(Boolean)
        .sort((a, b) => a.name.localeCompare(b.name));
    }
  }
  return [];
}

function resolveDirectoryGroupNames(systemRoot) {
  const dirGroupMap = new Map();
  if (!statSync(systemRoot).isDirectory()) return dirGroupMap;
  for (const absFile of walkTsFiles(systemRoot)) {
    if (path.basename(absFile) !== 'index.ts') continue;
    const relDir = path.dirname(path.relative(systemRoot, absFile)).split(path.sep).join('/');
    if (relDir === '.' || relDir.includes('/')) continue;
    const sourceText = readFileSync(absFile, 'utf8');
    const source = ts.createSourceFile(absFile, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    function findRootGroup(node) {
      if (
        ts.isCallExpression(node)
        && ts.isIdentifier(node.expression)
        && node.expression.text === 'defineSystemCommandGroup'
        && node.arguments.length >= 1
      ) {
        const isExportedRoot =
          (ts.isVariableDeclaration(node.parent)
            && ts.isVariableDeclarationList(node.parent.parent)
            && ts.isVariableStatement(node.parent.parent.parent)
            && node.parent.parent.parent.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
          || (ts.isSpreadAssignment(node.parent)
            && ts.isObjectLiteralExpression(node.parent.parent)
            && ts.isVariableDeclaration(node.parent.parent.parent)
            && ts.isVariableDeclarationList(node.parent.parent.parent.parent)
            && ts.isVariableStatement(node.parent.parent.parent.parent.parent)
            && node.parent.parent.parent.parent.parent.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (isExportedRoot) {
          const groupName = staticString(node.arguments[0]);
          if (groupName) dirGroupMap.set(relDir, groupName);
        }
      }
      ts.forEachChild(node, findRootGroup);
    }
    findRootGroup(source);
  }
  return dirGroupMap;
}

function parseSystemCommandsFromFile(absFile, dirGroupMap = new Map()) {
  const relFile = path.relative(repoRoot, absFile).split(path.sep).join('/');
  const sourceText = readFileSync(absFile, 'utf8');
  const source = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const commands = [];
  const relDir = path.dirname(path.relative(path.join(repoRoot, 'cli/commands/src/commands/system'), absFile))
    .split(path.sep)
    .join('/');
  const topDir = relDir === '.' ? null : relDir.split('/')[0];
  const resolvedDirGroup = topDir ? (dirGroupMap.get(topDir) ?? topDir) : null;

  const varToSubgroup = new Map();
  function collectSubgroups(node) {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'defineSystemCommandGroup'
      && node.arguments.length >= 3
    ) {
      const subgroupName = staticString(node.arguments[0]);
      const membersArg = unwrapExpr(node.arguments[2]);
      if (subgroupName && subgroupName !== resolvedDirGroup && membersArg && ts.isArrayLiteralExpression(membersArg)) {
        for (const el of membersArg.elements) {
          const unwrapped = unwrapExpr(el);
          if (unwrapped && ts.isIdentifier(unwrapped)) {
            varToSubgroup.set(unwrapped.text, subgroupName);
          }
        }
      }
    }
    ts.forEachChild(node, collectSubgroups);
  }
  collectSubgroups(source);

  function visit(node) {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'defineSystemCommand'
      && node.arguments.length >= 1
    ) {
      const arg = unwrapExpr(node.arguments[0]);
      if (arg && ts.isObjectLiteralExpression(arg)) {
        const name = staticString(optionalProperty(arg, 'name'));
        const description = staticString(optionalProperty(arg, 'description')) ?? '';
        const category = staticString(optionalProperty(arg, 'category'));
        const flagsNode = optionalProperty(arg, 'flags');
        const examplesNode = optionalProperty(arg, 'examples');
        const fallbackGroup = relDir === '.' ? (category || 'core') : resolvedDirGroup;
        const group = category || fallbackGroup || 'core';
        const declVarName = ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
          ? node.parent.name.text
          : null;
        const subgroup = declVarName ? varToSubgroup.get(declVarName) : undefined;
        if (name) {
          const fullName = subgroup && subgroup !== group
            ? `${group} ${subgroup} ${name}`
            : relDir !== '.' && !name.includes(' ')
              ? `${group} ${name}`
              : name;
          commands.push({
            group,
            name: fullName,
            description,
            flags: extractFlags(flagsNode),
            examples: extractExamples(examplesNode),
            source: relFile,
          });
        }
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'defineCommand'
      && node.arguments.length >= 1
    ) {
      const arg = unwrapExpr(node.arguments[0]);
      if (arg && ts.isObjectLiteralExpression(arg)) {
        const id = staticString(optionalProperty(arg, 'id'));
        const description = staticString(optionalProperty(arg, 'description')) ?? '';
        if (id) {
          const parts = id.split(':');
          const group = parts[0] || 'core';
          const name = parts.join(' ');
          const flagsInterface = source.statements.find(
            (s) => ts.isInterfaceDeclaration(s) && s.name.text.endsWith('Flags'),
          );
          const flags = flagsInterface ? parseFlagsFromInterface(source, flagsInterface.name.text) : [];
          commands.push({
            group,
            name,
            description,
            flags,
            examples: extractExamples(optionalProperty(arg, 'examples')),
            source: relFile,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return commands;
}

function parseWorkflowServiceCommands(relFile) {
  const sourceText = readFileSync(path.join(repoRoot, relFile), 'utf8');
  const source = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declarations = source.statements.flatMap((statement) =>
    ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []);
  const registry = declarations.find((declaration) =>
    ts.isIdentifier(declaration.name) && declaration.name.text === 'workflowServiceCommands');
  if (!registry?.initializer) throw new Error(`Workflow command registry was not found in ${relFile}`);
  const commandsObj = unwrapExpr(objectProperty(registry.initializer, 'commands', relFile));
  if (!commandsObj || !ts.isObjectLiteralExpression(commandsObj)) {
    throw new Error(`Expected command declarations in ${relFile}`);
  }

  const flagImports = new Map();
  const flagsFile = path.join(path.dirname(path.join(repoRoot, relFile)), 'command-flags.ts');
  let flagsByVar = new Map();
  try {
    const flagsText = readFileSync(flagsFile, 'utf8');
    const flagsSource = ts.createSourceFile(flagsFile, flagsText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const stmt of flagsSource.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          flagsByVar.set(decl.name.text, extractFlags(decl.initializer));
        }
      }
    }
  } catch {
    flagsByVar = new Map();
  }
  for (const stmt of source.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause?.namedBindings && ts.isNamedImports(stmt.importClause.namedBindings)) {
      for (const spec of stmt.importClause.namedBindings.elements) {
        flagImports.set(spec.name.text, (spec.propertyName ?? spec.name).text);
      }
    }
  }

  const result = [];
  for (const prop of commandsObj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const init = unwrapExpr(prop.initializer);
    if (!init || !ts.isObjectLiteralExpression(init)) continue;
    const name = staticString(optionalProperty(init, 'name'));
    const description = staticString(optionalProperty(init, 'description')) ?? '';
    const examples = extractExamples(optionalProperty(init, 'examples'));
    const flagsNode = unwrapExpr(optionalProperty(init, 'flags'));
    let flags = [];
    if (flagsNode && ts.isIdentifier(flagsNode)) {
      const target = flagImports.get(flagsNode.text) ?? flagsNode.text;
      flags = flagsByVar.get(target) ?? [];
    } else if (flagsNode) {
      flags = extractFlags(flagsNode);
    }
    if (name) {
      result.push({
        group: 'workflow',
        name,
        description,
        flags,
        examples,
        source: relFile,
      });
    }
  }
  return result;
}

export function collectCliReference() {
  const allCommands = [];
  const systemRoot = path.join(repoRoot, 'cli/commands/src/commands/system');
  const dirGroupMap = resolveDirectoryGroupNames(systemRoot);

  for (const srcEntry of cliReferenceSources) {
    const absTarget = path.join(repoRoot, srcEntry);
    if (statSync(absTarget).isDirectory()) {
      for (const absFile of walkTsFiles(absTarget)) {
        allCommands.push(...parseSystemCommandsFromFile(absFile, dirGroupMap));
      }
    } else if (srcEntry.endsWith('service-commands.ts')) {
      allCommands.push(...parseWorkflowServiceCommands(srcEntry));
    } else {
      allCommands.push(...parseSystemCommandsFromFile(absTarget, dirGroupMap));
    }
  }

  const seen = new Set();
  const byGroup = new Map();
  for (const cmd of allCommands.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name) || a.source.localeCompare(b.source))) {
    const key = `${cmd.group}::${cmd.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!byGroup.has(cmd.group)) byGroup.set(cmd.group, []);
    byGroup.get(cmd.group).push({
      name: cmd.name,
      description: cmd.description,
      flags: cmd.flags,
      examples: cmd.examples,
      source: cmd.source,
    });
  }

  const groups = [...byGroup.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([group, commands]) => ({
      group,
      commands: commands.sort((a, b) => a.name.localeCompare(b.name)),
    }));

  const totalCommands = groups.reduce((sum, g) => sum + g.commands.length, 0);
  return {
    sources: [...cliReferenceSources],
    totalCommands,
    groups,
  };
}

let cachedWorkspaceEntrypoints = null;

function getWorkspaceEntrypointsMap() {
  if (cachedWorkspaceEntrypoints) return cachedWorkspaceEntrypoints;
  const map = new Map();
  const roots = ['core', 'sdk', 'shared', 'studio', 'cli', 'services', 'plugins', 'adapters'];
  function scan(dir, depth) {
    if (depth > 3 || !existsSync(dir)) return;
    const pkgJson = path.join(dir, 'package.json');
    if (existsSync(pkgJson)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'));
        const srcIndex = path.join(dir, 'src/index.ts');
        if (pkg.name && existsSync(srcIndex)) {
          map.set(pkg.name, path.relative(repoRoot, srcIndex).split(path.sep).join('/'));
        }
      } catch {
        // skip unreadable package.json
      }
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      scan(path.join(dir, entry.name), depth + 1);
    }
  }
  for (const rootName of roots) scan(path.join(repoRoot, rootName), 0);
  cachedWorkspaceEntrypoints = map;
  return map;
}

function resolveWildcardExportTarget(relFile, specText) {
  if (specText.startsWith('.')) {
    const base = path.resolve(path.dirname(path.join(repoRoot, relFile)), specText.replace(/\.js$/, '.ts'));
    if (existsSync(base) && statSync(base).isFile()) {
      return path.relative(repoRoot, base).split(path.sep).join('/');
    }
    const indexCandidate = path.join(base, 'index.ts');
    if (existsSync(indexCandidate) && statSync(indexCandidate).isFile()) {
      return path.relative(repoRoot, indexCandidate).split(path.sep).join('/');
    }
    return null;
  }
  if (specText.startsWith('@kb-labs/')) {
    const wsMap = getWorkspaceEntrypointsMap();
    const parts = specText.split('/');
    const pkgName = `${parts[0]}/${parts[1]}`;
    const subPath = parts.slice(2).join('/');
    const rootEntry = wsMap.get(pkgName);
    if (!rootEntry) return null;
    if (!subPath) return rootEntry;
    const pkgSrcDir = path.dirname(path.join(repoRoot, rootEntry));
    for (const candidate of [path.join(pkgSrcDir, `${subPath}.ts`), path.join(pkgSrcDir, subPath, 'index.ts')]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return path.relative(repoRoot, candidate).split(path.sep).join('/');
      }
    }
  }
  return null;
}

function parseExportsFromFile(relFile, visited = new Set()) {
  if (visited.has(relFile)) return [];
  visited.add(relFile);
  const sourceText = readFileSync(path.join(repoRoot, relFile), 'utf8');
  const source = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const exportsMap = new Map();

  for (const stmt of source.statements) {
    if (ts.isExportDeclaration(stmt)) {
      const clauseTypeOnly = Boolean(stmt.isTypeOnly);
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          const name = spec.name.text;
          const kind = clauseTypeOnly || spec.isTypeOnly ? 'type' : 'value';
          if (!exportsMap.has(name) || exportsMap.get(name) === 'type') {
            exportsMap.set(name, kind);
          }
        }
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const specText = stmt.moduleSpecifier.text;
        const nestedRel = resolveWildcardExportTarget(relFile, specText);
        if (nestedRel) {
          for (const nested of parseExportsFromFile(nestedRel, visited)) {
            if (!exportsMap.has(nested.name) || exportsMap.get(nested.name) === 'type') {
              exportsMap.set(nested.name, nested.kind);
            }
          }
        }
      }
      continue;
    }

    const isExported = Boolean(ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    if (!isExported) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      exportsMap.set(stmt.name.text, 'value');
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      exportsMap.set(stmt.name.text, 'value');
    } else if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
      exportsMap.set(stmt.name.text, 'type');
    } else if (ts.isEnumDeclaration(stmt)) {
      exportsMap.set(stmt.name.text, 'value');
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exportsMap.set(decl.name.text, 'value');
      }
    }
  }

  return [...exportsMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, kind]) => ({ name, kind }));
}

export function collectSdkExports() {
  const packages = sdkExportSources.map((pkg) => ({
    name: pkg.name,
    packageJson: pkg.packageJson,
    entrypoints: pkg.entrypoints.map((entry) => ({
      subpath: entry.subpath,
      source: entry.source,
      exports: parseExportsFromFile(entry.source),
    })),
  }));
  return { packages };
}

function findCommand(sourceText, sourcePath, command) {
  const source = ts.createSourceFile(sourcePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declarations = source.statements.flatMap((statement) =>
    ts.isVariableStatement(statement) ? [...statement.declarationList.declarations] : []);
  const registry = declarations.find((declaration) =>
    ts.isIdentifier(declaration.name) && declaration.name.text === 'workflowServiceCommands');
  if (!registry?.initializer) throw new Error(`Workflow command registry was not found in ${sourcePath}`);
  const commands = objectProperty(registry.initializer, 'commands', sourcePath);
  const commandObject = unwrapExpr(commands);
  if (!commandObject || !ts.isObjectLiteralExpression(commandObject)) throw new Error(`Expected command declarations in ${sourcePath}`);
  const declaration = commandObject.properties
    .filter(ts.isPropertyAssignment)
    .map((property) => property.initializer)
    .find((initializer) => {
      const name = objectProperty(initializer, 'name', sourcePath);
      return ts.isStringLiteral(name) && name.text === command;
    });
  if (!declaration) throw new Error(`Command "${command}" was not found in ${sourcePath}`);
  const examples = objectProperty(declaration, 'examples', sourcePath);
  if (!ts.isArrayLiteralExpression(examples) || !examples.elements.every(ts.isStringLiteral)) {
    throw new Error(`Command "${command}" examples must be string literals in ${sourcePath}`);
  }
  return examples.elements.map((example) => example.text);
}

export function renderCommandExamples(command, generatedSources, match) {
  const sourcePath = commandSources[command]?.source;
  if (!sourcePath) throw new Error(`Command "${command}" is not in the docs source allowlist`);
  const generated = generatedSources?.[command];
  if (generated && generated.source !== sourcePath) {
    throw new Error(`Generated source for "${command}" points to unexpected path ${generated.source}`);
  }
  const sourceData = generated ?? {
    source: sourcePath,
    examples: findCommand(readFileSync(path.join(repoRoot, sourcePath), 'utf8'), sourcePath, command),
  };
  if (sourceData.examples.length === 0) throw new Error(`Command "${command}" has no examples`);
  return renderGeneratedDocSource(command, { [command]: sourceData }, match);
}

export function getDocsDir() {
  return docsDir;
}
