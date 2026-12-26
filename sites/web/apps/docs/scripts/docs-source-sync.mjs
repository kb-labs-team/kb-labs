import { readdirSync, readFileSync, statSync } from 'node:fs';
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

export function collectGeneratedSources() {
  const generated = Object.fromEntries(Object.entries(commandSources).map(([command, source]) => {
    const sourceText = readFileSync(path.join(repoRoot, source.source), 'utf8');
    return [command, { source: source.source, examples: findCommand(sourceText, source.source, command) }];
  }));
  const nodePolicySource = sourceFragmentSources.nodePolicy;
  const rootManifest = JSON.parse(readFileSync(path.join(repoRoot, nodePolicySource), 'utf8'));
  const { requiredMajor } = parseNodeEnginePolicy(rootManifest.engines?.node);
  return {
    commands: generated,
    nodePolicy: { source: nodePolicySource, requiredMajor },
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

function parseSystemCommandsFromFile(absFile) {
  const relFile = path.relative(repoRoot, absFile).split(path.sep).join('/');
  const sourceText = readFileSync(absFile, 'utf8');
  const source = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const commands = [];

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
        const relDir = path.dirname(path.relative(path.join(repoRoot, 'cli/commands/src/commands/system'), absFile))
          .split(path.sep)
          .join('/');
        const fallbackGroup = relDir === '.' ? (category || 'core') : relDir.split('/')[0];
        const group = category || fallbackGroup || 'core';
        if (name) {
          const fullName = relDir !== '.' && !name.includes(' ')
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
  const sysDir = path.join(repoRoot, cliReferenceSources[0]);
  const workflowFile = cliReferenceSources[1];
  const allCommands = [];

  for (const absFile of walkTsFiles(sysDir)) {
    allCommands.push(...parseSystemCommandsFromFile(absFile));
  }
  allCommands.push(...parseWorkflowServiceCommands(workflowFile));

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

function parseExportsFromFile(relFile) {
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
        const resolved = path.resolve(path.dirname(path.join(repoRoot, relFile)), specText.replace(/\.js$/, '.ts'));
        try {
          if (statSync(resolved).isFile()) {
            const nestedRel = path.relative(repoRoot, resolved).split(path.sep).join('/');
            for (const nested of parseExportsFromFile(nestedRel)) {
              if (!exportsMap.has(nested.name) || exportsMap.get(nested.name) === 'type') {
                exportsMap.set(nested.name, nested.kind);
              }
            }
          }
        } catch {
          // ignore unresolved wildcard re-exports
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
