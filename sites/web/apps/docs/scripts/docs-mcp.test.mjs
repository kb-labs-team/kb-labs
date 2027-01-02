import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const docsRoot = path.resolve(currentDir, '..');
const docsLibDir = path.join(docsRoot, 'lib');

// Resolve extensionless relative imports inside lib/*.ts under Node 24 type-stripping.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier === './kb-create-errors' || specifier === './search-safety') &&
      context.parentURL?.includes('/lib/docs-mcp.ts')
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  MAX_BODY_BYTES,
  MAX_DOC_CHARS,
  MAX_LIMIT,
  MAX_QUERY_LEN,
  handleMcpRequest,
} = await import('../lib/docs-mcp.ts');

const contentRoot = path.join(docsRoot, 'content');

function callRpc(payload, options = { contentRoot }) {
  return handleMcpRequest(JSON.stringify(payload), options);
}

function parseToolPayload(response) {
  assert.ok(response && 'result' in response);
  const text = response.result.content[0].text;
  return JSON.parse(text);
}

test('initialize returns MCP protocol metadata and read-only tools capability', () => {
  const res = callRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0.1.0' } },
  });

  assert.deepEqual(res, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-03-26',
      serverInfo: { name: 'kb-labs-docs', version: '1.0.0' },
      capabilities: { tools: {} },
    },
  });
});

test('notifications/initialized returns null for 202 Accepted handling', () => {
  const res = callRpc({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  assert.equal(res, null);
});

test('ping returns an empty result object', () => {
  const res = callRpc({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' });
  assert.deepEqual(res, { jsonrpc: '2.0', id: 'ping-1', result: {} });
});

test('tools/list exposes exactly the 3 read-only docs tools with strict annotations', () => {
  const res = callRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.ok(res && 'result' in res);
  const tools = res.result.tools;
  assert.deepEqual(
    tools.map((t) => t.name),
    ['search_docs', 'get_doc', 'lookup_error'],
  );

  for (const tool of tools) {
    assert.deepEqual(tool.annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
});

test('lookup_error returns full guidance for KB_INSTALL_PORT_IN_USE', () => {
  const res = callRpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'lookup_error', arguments: { code: 'KB_INSTALL_PORT_IN_USE' } },
  });

  assert.equal(res.result.isError, false);
  const payload = parseToolPayload(res);
  assert.equal(payload.found, true);
  assert.equal(payload.code, 'KB_INSTALL_PORT_IN_USE');
  assert.ok(payload.cause.length > 0);
  assert.ok(Array.isArray(payload.fixSteps) && payload.fixSteps.length > 0);
  assert.equal(payload.logPath, '<dataDir>/logs/kb-create.jsonl');
  assert.match(payload.logGuidance, /<dataDir>\/logs\/kb-create\.jsonl/);
  assert.equal(payload.canonicalPath, '/errors/KB_INSTALL_PORT_IN_USE');
  assert.equal(payload.url, 'https://docs.kblabs.ru/errors/KB_INSTALL_PORT_IN_USE');
});

test('lookup_error handles unknown error codes cleanly with isError=true', () => {
  const res = callRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'lookup_error', arguments: { code: 'KB_DOES_NOT_EXIST' } },
  });

  assert.equal(res.result.isError, true);
  const payload = parseToolPayload(res);
  assert.equal(payload.found, false);
  assert.equal(payload.code, 'KB_DOES_NOT_EXIST');
  assert.equal(payload.logPath, '<dataDir>/logs/kb-create.jsonl');
});

test('search_docs returns bounded doc and error results for valid queries', () => {
  const res = callRpc({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'search_docs', arguments: { query: 'KB_INSTALL_PORT_IN_USE', locale: 'en', limit: 99 } },
  });

  assert.equal(res.result.isError, false);
  const payload = parseToolPayload(res);
  assert.ok(payload.results.length >= 1);
  assert.ok(payload.results.length <= MAX_LIMIT);
  assert.equal(payload.results[0].kind, 'error');
  assert.equal(payload.results[0].title, 'KB_INSTALL_PORT_IN_USE');
  assert.equal(payload.results[0].url, 'https://docs.kblabs.ru/en/errors/KB_INSTALL_PORT_IN_USE');

  const docRes = callRpc({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'search_docs', arguments: { query: 'quick start', limit: 3 } },
  });
  const docPayload = parseToolPayload(docRes);
  assert.ok(docPayload.results.length >= 1 && docPayload.results.length <= 3);
  assert.ok(docPayload.results.some((item) => item.kind === 'doc'));
});

test('search_docs rejects empty, overlong, or invalid queries with -32602', () => {
  for (const args of [
    { query: '' },
    { query: '   ' },
    { query: 'a'.repeat(MAX_QUERY_LEN + 1) },
    { query: 123 },
    { query: 'install', locale: 'fr' },
    { query: 'install', limit: 0 },
  ]) {
    const res = callRpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'search_docs', arguments: args },
    });
    assert.equal(res.error.code, -32602);
  }
});

test('get_doc returns valid markdown with canonical URL and truncates long docs', () => {
  const res = callRpc({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'get_doc', arguments: { slug: 'use/quick-start', locale: 'en' } },
  });

  assert.equal(res.result.isError, false);
  const payload = parseToolPayload(res);
  assert.equal(payload.found, true);
  assert.equal(payload.slug, 'use/quick-start');
  assert.equal(payload.url, 'https://docs.kblabs.ru/en/use/quick-start');
  assert.equal(payload.truncated, false);
  assert.ok(Array.isArray(payload.sections) && payload.sections.length >= 2);
  assert.ok(!payload.content.includes('<NodePolicy />'), 'get_doc should expand <NodePolicy /> directives');
  assert.ok(payload.content.length > 0 && payload.content.length <= MAX_DOC_CHARS);

  // Verify section-scoped get_doc extraction
  const secRes = callRpc({
    jsonrpc: '2.0',
    id: 81,
    method: 'tools/call',
    params: { name: 'get_doc', arguments: { slug: 'use/quick-start', locale: 'en', section: 'What you need' } },
  });
  const secPayload = parseToolPayload(secRes);
  assert.equal(secPayload.found, true);
  assert.equal(secPayload.section.id, 'what-you-need');
  assert.ok(secPayload.url.endsWith('#what-you-need'));
  assert.match(secPayload.content, /^## What you need/);
  assert.ok(!secPayload.content.includes('## Next steps'));

  // Verify truncation and symlink escape protection using a temp content root.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-docs-mcp-test-'));
  try {
    const enDir = path.join(tmpDir, 'content', 'en');
    fs.mkdirSync(enDir, { recursive: true });
    fs.writeFileSync(
      path.join(enDir, 'long.mdx'),
      `---\ntitle: Long Doc\n---\n${'x'.repeat(MAX_DOC_CHARS + 500)}`,
    );
    const outsideFile = path.join(tmpDir, 'secret.mdx');
    fs.writeFileSync(outsideFile, '---\ntitle: Secret\n---\nTOP_SECRET');
    fs.symlinkSync(outsideFile, path.join(enDir, 'escape.mdx'));

    const longRes = callRpc(
      { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_doc', arguments: { slug: 'long' } } },
      { contentRoot: path.join(tmpDir, 'content') },
    );
    const longPayload = parseToolPayload(longRes);
    assert.equal(longPayload.truncated, true);
    assert.equal(longPayload.content.length, MAX_DOC_CHARS);

    const symRes = callRpc(
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'get_doc', arguments: { slug: 'escape' } } },
      { contentRoot: path.join(tmpDir, 'content') },
    );
    assert.equal(symRes.result.isError, true);
    assert.equal(parseToolPayload(symRes).found, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('get_doc rejects path traversal, absolute paths, backslashes, null bytes, and non-markdown files', () => {
  for (const slug of [
    '../package.json',
    '../../etc/passwd',
    '/etc/passwd',
    'guides\\..\\secret',
    'quick-start\u0000.mdx',
    'package.json',
    'guides/_meta.json',
    '../lib/docs-mcp.ts',
  ]) {
    const res = callRpc({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'get_doc', arguments: { slug } },
    });
    assert.equal(res.error.code, -32602, `expected -32602 for slug: ${JSON.stringify(slug)}`);
  }
});

test('returns -32601 for unknown method and -32700 for parse errors', () => {
  const unknown = callRpc({ jsonrpc: '2.0', id: 12, method: 'tools/delete' });
  assert.equal(unknown.error.code, -32601);

  const parsed = handleMcpRequest('{not valid json', { contentRoot });
  assert.equal(parsed.error.code, -32700);
  assert.equal(parsed.id, null);
});

test('returns -32600 for invalid JSON-RPC envelopes and oversized bodies', () => {
  const invalid = callRpc({ jsonrpc: '1.0', id: 13, method: 'ping' });
  assert.equal(invalid.error.code, -32600);

  const oversized = handleMcpRequest('x'.repeat(MAX_BODY_BYTES + 1), { contentRoot });
  assert.equal(oversized.error.code, -32600);
  assert.match(oversized.error.message, /16384/);
});

test('docs-mcp route enforces MAX_BODY_BYTES and middleware excludes /mcp', () => {
  const routeSrc = fs.readFileSync(path.join(docsRoot, 'app/mcp/route.ts'), 'utf8');
  assert.match(routeSrc, /export const runtime = 'nodejs';/);
  assert.match(routeSrc, /export const dynamic = 'force-dynamic';/);
  assert.match(routeSrc, /status:\s*413/);
  assert.match(routeSrc, /status:\s*202/);
  assert.match(routeSrc, /Cache-Control.*no-store/);

  const middlewareSrc = fs.readFileSync(path.join(docsRoot, 'middleware.ts'), 'utf8');
  assert.match(middlewareSrc, /mcp\(\?:\/\|\$\)/);
  assert.ok(docsLibDir.endsWith('/lib'));
});
