import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { writeCheckResult } from '../../../../../scripts/checks/lib/check-result.mjs';

import { extractSourceDirectives, syncDocSources } from '../lib/expand-doc-sources.mjs';
import { runDocsCaseSync } from './docs-case-sync.mjs';
import {
  collectCliReference,
  collectErrorsCatalog,
  collectGeneratedSources,
  collectSdkExports,
  getDocsDir,
} from './docs-source-sync.mjs';

const docsDir = getDocsDir();
const repoRoot = path.resolve(docsDir, '../../../..');
const contentRoot = path.join(docsDir, 'content');
const workflowRunSource = path.join(repoRoot, 'services/workflow/entry/src/commands/workflow-run.ts');
const generatedDir = path.join(docsDir, 'generated');
const failures = [];
const sourceReferences = [];

function walk(dir) {
  const files = [];
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(fullPath));
    else if (entry.isFile() && entry.name.endsWith('.mdx')) files.push(fullPath);
  }
  return files;
}

function deprecatedCommandRules() {
  const runText = readFileSync(workflowRunSource, 'utf8');
  const warning = runText.match(/['"](--[\w-]+) is deprecated; use (--[\w-]+) instead['"]/);
  const flagRules = warning ? [{ flag: warning[1], replacement: warning[2] }] : [];
  return { commands: [], flags: flagRules };
}

function main() {
  if (!existsSync(contentRoot)) throw new Error(`Docs content directory not found: ${contentRoot}`);

  const generatedSourcesData = collectGeneratedSources();
  const errorsCatalogData = collectErrorsCatalog();
  const cliReferenceData = collectCliReference();
  const sdkExportsData = collectSdkExports();

  const artifacts = [
    { name: 'doc-source-snippets.json', data: generatedSourcesData },
    { name: 'errors-catalog.json', data: errorsCatalogData },
    { name: 'cli-reference.json', data: cliReferenceData },
    { name: 'sdk-exports.json', data: sdkExportsData },
  ];

  if (process.argv.includes('--write')) {
    mkdirSync(generatedDir, { recursive: true });
    for (const artifact of artifacts) {
      const target = path.join(generatedDir, artifact.name);
      writeFileSync(target, `${JSON.stringify(artifact.data, null, 2)}\n`);
      process.stdout.write(`Updated ${path.relative(repoRoot, target)}\n`);
    }
    return;
  }

  for (const artifact of artifacts) {
    const target = path.join(generatedDir, artifact.name);
    const expected = `${JSON.stringify(artifact.data, null, 2)}\n`;
    if (!existsSync(target)) {
      failures.push(`Generated docs file ${artifact.name} is missing; run "pnpm --filter @kb-labs/docs-site docs:source-sync"`);
    } else if (readFileSync(target, 'utf8') !== expected) {
      failures.push(`Generated docs file ${artifact.name} is stale; run "pnpm --filter @kb-labs/docs-site docs:source-sync" and commit the updated JSON`);
    }
  }

  const snapshots = {
    errorsCatalog: errorsCatalogData,
    cliReference: cliReferenceData,
    sdkExports: sdkExportsData,
  };
  const mdxFiles = walk(contentRoot);
  const rules = deprecatedCommandRules();

  for (const filePath of mdxFiles) {
    const relativeDoc = path.relative(repoRoot, filePath).split(path.sep).join('/');
    const content = readFileSync(filePath, 'utf8');
    try {
      syncDocSources(content, relativeDoc, generatedSourcesData, snapshots);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }

    for (const directive of extractSourceDirectives(content)) {
      sourceReferences.push({ doc: relativeDoc, reference: directive });
    }

    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      for (const rule of rules.commands) {
        if (lines[i].includes(rule.command)) {
          failures.push(`${relativeDoc}:${i + 1} uses deprecated command "${rule.command}"; use "${rule.replacement}"`);
        }
      }
      for (const rule of rules.flags) {
        if (lines[i].includes(rule.flag)) {
          failures.push(`${relativeDoc}:${i + 1} uses deprecated flag "${rule.flag}"; use "${rule.replacement}"`);
        }
      }
    }
  }

  const caseSync = runDocsCaseSync({ repoRoot, docsDir, write: false });
  for (const issue of caseSync.issues) {
    failures.push(`${issue.file}: ${issue.message}`);
  }

  const summary = [
    '### Documentation source sync',
    '',
    `Checked ${mdxFiles.length} MDX file(s) and ${artifacts.length} generated snapshot(s).`,
    `Errors catalog: ${errorsCatalogData.totalCodes} codes · CLI reference: ${cliReferenceData.totalCommands} commands · SDK packages: ${sdkExportsData.packages.length}.`,
    sourceReferences.length
      ? `Resolved ${sourceReferences.length} generated source directive(s).`
      : 'No generated source references found.',
    failures.length ? `Found ${failures.length} issue(s).` : 'All generated snapshots and source directives are up to date.',
    '',
  ].join('\n');

  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  writeCheckResult(failures.map((message) => ({ check: 'docs-source-check', severity: 'error', message, file: 'sites/web/apps/docs' })));
  process.stdout.write(summary);
  if (failures.length) {
    process.stderr.write(`${failures.map((failure) => `- ${failure}`).join('\n')}\n`);
    process.exitCode = 1;
  }
}

main();
