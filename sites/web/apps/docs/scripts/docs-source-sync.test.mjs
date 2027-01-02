import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { computeSourceHash, syncDocSources } from '../lib/expand-doc-sources.mjs';
import { createHeadingSlugger, slugifyHeading } from '../lib/slugify.mjs';
import {
  collectCliReference,
  collectErrorsCatalog,
  collectGeneratedSources,
  collectSdkExports,
  getDocsDir,
  renderCommandExamples,
} from './docs-source-sync.mjs';

const generatedSources = collectGeneratedSources();
const errorsCatalog = collectErrorsCatalog();
const cliReference = collectCliReference();
const sdkExports = collectSdkExports();

test('all 4 committed snapshots match fresh source extraction', () => {
  const docsDir = getDocsDir();
  assert.deepEqual(JSON.parse(readFileSync(path.join(docsDir, 'generated/doc-source-snippets.json'), 'utf8')), generatedSources);
  assert.deepEqual(JSON.parse(readFileSync(path.join(docsDir, 'generated/errors-catalog.json'), 'utf8')), errorsCatalog);
  assert.deepEqual(JSON.parse(readFileSync(path.join(docsDir, 'generated/cli-reference.json'), 'utf8')), cliReference);
  assert.deepEqual(JSON.parse(readFileSync(path.join(docsDir, 'generated/sdk-exports.json'), 'utf8')), sdkExports);
});

test('sdk-exports snapshot captures PR #1098 useMcp and IMcpClient', () => {
  const sdkPkg = sdkExports.packages.find((pkg) => pkg.name === '@kb-labs/sdk');
  assert.ok(sdkPkg);
  const rootEp = sdkPkg.entrypoints.find((ep) => ep.subpath === '.');
  assert.ok(rootEp);
  assert.ok(rootEp.exports.some((sym) => sym.name === 'useMcp' && sym.kind === 'value'));
  assert.ok(rootEp.exports.some((sym) => sym.name === 'IMcpClient' && sym.kind === 'type'));

  const studioEp = sdkPkg.entrypoints.find((ep) => ep.subpath === './studio');
  assert.ok(studioEp);
  assert.ok(studioEp.exports.length > 0, '@kb-labs/sdk/studio should resolve wildcard exports from @kb-labs/studio-sdk');
  assert.ok(generatedSources.codeSnippets?.['plugin-settings/generate-command.ts']?.includes('defineManifest'));
});

test('expands allowlisted NodePolicy and CommandExamples directives', () => {
  const renderedNode = syncDocSources('Node <NodePolicy />.x', 'test.mdx', generatedSources);
  assert.equal(renderedNode, `Node ${generatedSources.nodePolicy.requiredMajor}.x`);

  const renderedCmd = renderCommandExamples('workflow runs status', generatedSources.commands);
  assert.match(renderedCmd, /kb workflow runs status <runId>/);

  const renderedInput = renderCommandExamples('workflow run', generatedSources.commands, '--input');
  assert.ok(renderedInput.includes(`--input='{"key":"value"}'`));
});

test('expands ErrorCatalog, CliReference, SdkExports, and compiled CodeSnippet directives', () => {
  const snapshots = { errorsCatalog, cliReference, sdkExports };
  assert.match(syncDocSources('<ErrorCatalog area="config" />', 'test.mdx', generatedSources, snapshots), /## config/);
  assert.match(syncDocSources('<CliReference group="marketplace" />', 'test.mdx', generatedSources, snapshots), /kb marketplace install/);
  assert.match(syncDocSources('<SdkExports package="@kb-labs/sdk" />', 'test.mdx', generatedSources, snapshots), /`useMcp`/);
  assert.match(syncDocSources('<SdkExports package="@kb-labs/sdk-testing" />', 'test.mdx', generatedSources, snapshots), /## @kb-labs\/sdk-testing/);

  const snippetOut = syncDocSources(
    '<CodeSnippet src="plugin-settings/generate-command.ts" title="src/cli/commands/generate.ts" />',
    'test.mdx',
    generatedSources,
    snapshots,
  );
  assert.match(snippetOut, /^```ts title="src\/cli\/commands\/generate\.ts"/);
  assert.match(snippetOut, /defineManifest/);
  assert.match(snippetOut, /useConfig<ReleaseNotesSettings>/);

  assert.throws(
    () => syncDocSources('<CodeSnippet src="../package.json" />', 'test.mdx', generatedSources, snapshots),
    /Invalid CodeSnippet src/,
  );
});

test('escapes MDX-unsafe placeholders outside backticks in ErrorCatalog', () => {
  const fakeCatalog = {
    source: 'core/errors',
    version: 1,
    totalCodes: 1,
    environmentVariables: [],
    areas: [
      {
        area: 'auth',
        codes: [
          {
            code: 'KB_TEST_PLACEHOLDER',
            httpStatus: 403,
            retryable: false,
            message: 'Permission denied: {permission}',
            hint: 'Run `kb auth login --gateway-url {gatewayUrl}` for <email>.',
          },
        ],
      },
    ],
  };
  const out = syncDocSources('<ErrorCatalog area="auth" />', 'test.mdx', generatedSources, { errorsCatalog: fakeCatalog });
  assert.ok(!out.includes('Generated from'), 'should not leak internal source paths');
  assert.ok(out.includes('\\{permission\\}'), 'should escape braces outside backticks');
  assert.ok(out.includes('&lt;email&gt;'), 'should escape angle brackets outside backticks');
  assert.ok(out.includes('`kb auth login --gateway-url {gatewayUrl}`'), 'should keep inline code readable');
});

test('rejects unknown commands and missing match filters', () => {
  assert.throws(
    () => syncDocSources('<CommandExamples command="workflow run arbitrary" />', 'test.mdx', generatedSources),
    /not in the docs source allowlist/,
  );
  assert.throws(
    () => syncDocSources('<CommandExamples command="workflow run" match="--missing" />', 'test.mdx', generatedSources),
    /No examples.*match/,
  );
});

test('slugifyHeading and createHeadingSlugger handle Cyrillic, inline code, and duplicates', () => {
  assert.equal(slugifyHeading('Быстрый старт за 2 минуты'), 'быстрый-старт-за-2-минуты');
  assert.equal(slugifyHeading('Using `useMcp()` safely'), 'using-usemcp-safely');
  const nextSlug = createHeadingSlugger();
  assert.equal(nextSlug('Examples'), 'examples');
  assert.equal(nextSlug('Examples'), 'examples-1');
  assert.equal(nextSlug('Examples'), 'examples-2');
});

test('computeSourceHash ignores updatedAt and changes on content edits', () => {
  const a = computeSourceHash({ title: 'Quick Start', description: 'Desc' }, 'Body line');
  const b = computeSourceHash({ title: 'Quick Start', description: 'Desc' }, 'Body line  \r\n');
  const c = computeSourceHash({ title: 'Quick Start', description: 'Changed' }, 'Body line');
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test('docs-staleness returns /en paths, matches caseRefs, and does not suppress unrelated zones', () => {
  const scenarioOut = execFileSync(process.execPath, ['scripts/docs-staleness.mjs'], {
    cwd: getDocsDir(),
    input: 'docs/qa/scenarios/S-348-local-install-and-component-selection.md',
    encoding: 'utf8',
  });
  const scenarioResult = JSON.parse(scenarioOut);
  assert.ok(scenarioResult.affected.some((p) => p.slug === 'use/quick-start' && p.matchKind === 'case-ref' && p.docPath === '/en/use/quick-start'));

  const pkgOut = execFileSync(process.execPath, ['scripts/docs-staleness.mjs'], {
    cwd: getDocsDir(),
    input: 'package.json',
    encoding: 'utf8',
  });
  const pkgResult = JSON.parse(pkgOut);
  assert.ok(pkgResult.affected.some((p) => p.slug === 'use/quick-start' && p.matchKind === 'exact'));
  assert.ok(pkgResult.affected.some((p) => p.slug === 'use/installation' && p.matchKind === 'exact'));
});
