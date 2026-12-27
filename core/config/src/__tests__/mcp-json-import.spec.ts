import { describe, expect, it } from 'vitest';
import {
  MAX_MCP_JSON_IMPORT_BYTES,
  MAX_MCP_JSON_IMPORT_DEPTH,
  MAX_MCP_JSON_IMPORT_SERVERS,
  parseMcpJsonImport,
} from '../mcp-json-import.js';

describe('parseMcpJsonImport (ADR-0069 / S-438)', () => {
  // case: S-438.1
  it('parses Cursor/Claude mcpServers and VS Code servers formats and maps streamable-http', () => {
    const cursorJson = JSON.stringify({
      mcpServers: {
        figma: {
          type: 'streamable-http',
          url: 'https://mcp.figma.com/mcp/',
          auth: { type: 'oauth', scopes: ['files:read'] },
        },
        linear: {
          url: 'https://mcp.linear.app/mcp',
          headers: { Authorization: '${KB_MCP_LINEAR_TOKEN}' },
        },
      },
    });
    const res1 = parseMcpJsonImport(cursorJson, { securedMode: true, scope: 'project' });
    expect(res1.format).toBe('mcpServers');
    expect(res1.issues).toEqual([]);
    expect(res1.entries).toHaveLength(2);
    expect(res1.entries[0]).toMatchObject({
      id: 'figma',
      transport: 'http',
      url: 'https://mcp.figma.com/mcp/',
      auth: { type: 'oauth', credentialMode: 'per-user', scopes: ['files:read'] },
    });
    expect(res1.entries[1]).toMatchObject({
      id: 'linear',
      transport: 'http',
      headerRefs: { Authorization: '${KB_MCP_LINEAR_TOKEN}' },
      auth: { type: 'envRef' },
    });

    const vsCodeJson = JSON.stringify({
      servers: {
        context7: {
          type: 'http',
          url: 'https://mcp.context7.com/mcp',
        },
      },
    });
    const res2 = parseMcpJsonImport(vsCodeJson, { securedMode: true, scope: 'user' });
    expect(res2.format).toBe('servers');
    expect(res2.issues).toEqual([]);
    expect(res2.entries[0]?.id).toBe('context7');
  });

  // case: S-438.2
  it('rejects plaintext secrets without echoing the secret value', () => {
    const secret = 'sk-super-secret-value-1234567890abcdef';
    const raw = JSON.stringify({
      mcpServers: {
        badHeader: {
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: `Bearer ${secret}` },
        },
        badStdio: {
          command: 'node',
          args: [`--token=${secret}`],
        },
        badUrl: {
          url: `https://user:${secret}@mcp.example.com/mcp`,
        },
      },
    });
    const res = parseMcpJsonImport(raw, { securedMode: false, scope: 'project' });
    expect(res.entries).toEqual([]);
    expect(res.issues.length).toBe(3);
    const serializedIssues = JSON.stringify(res.issues);
    expect(serializedIssues).not.toContain(secret);
    expect(res.issues.map((i) => i.code)).toEqual([
      'PLAINTEXT_SECRET',
      'PLAINTEXT_SECRET',
      'URL_CREDENTIALS_FORBIDDEN',
    ]);
  });

  // case: S-438.3
  it('enforces securedMode, allowedDomains, and forbids Host refs in user scope', () => {
    const raw = JSON.stringify({
      mcpServers: {
        localStdio: { command: 'npx', args: ['-y', 'some-mcp'] },
        plainHttp: { url: 'http://mcp.example.com/mcp' },
        blockedDomain: { url: 'https://mcp.other.com/mcp' },
        userHostRef: {
          url: 'https://mcp.figma.com/mcp',
          headers: { Authorization: '${KB_MCP_FIGMA_TOKEN}' },
        },
        allowed: { url: 'https://mcp.figma.com/mcp' },
      },
    });
    const res = parseMcpJsonImport(raw, {
      securedMode: true,
      scope: 'user',
      allowedDomains: ['mcp.figma.com'],
    });
    expect(res.entries.map((e) => e.id)).toEqual(['allowed']);
    expect(res.issues.map((i) => i.code)).toEqual([
      'STDIO_FORBIDDEN',
      'HTTP_FORBIDDEN',
      'DOMAIN_BLOCKED',
      'USER_HOST_REF_FORBIDDEN',
    ]);
  });

  // case: S-438.2
  it('blocks reserved KB_MCP_VAULT_* / KB_MCP_OAUTH_* refs and plaintext Bearer args without echoing secrets', () => {
    const bearer = 'eyJhbGciOiJIUzI1NiJ9.supersecretvalue.sig12345';
    const raw = JSON.stringify({
      mcpServers: {
        vaultLeak: {
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: '${KB_MCP_VAULT_KEY}' },
        },
        oauthLeak: {
          command: 'node',
          env: { OAUTH_JSON: '${KB_MCP_OAUTH_CLIENTS_JSON}' },
        },
        argBearer: {
          command: 'mcp-proxy',
          args: ['--header', `Authorization: Bearer ${bearer}`],
        },
      },
    });
    const res = parseMcpJsonImport(raw, { securedMode: false, scope: 'project' });
    expect(res.entries).toEqual([]);
    expect(res.issues.length).toBe(3);
    expect(JSON.stringify(res.issues)).not.toContain(bearer);
  });

  // case: S-438.2
  it('rejects embedded reserved placeholders, split/inline auth args, URL creds, and preserves trailing slashes', () => {
    const splitVal = ['X-Api', 'Key: val_99'].join('-');
    const basicVal = ['Basic', 'dXNlcjpwYXNz'].join(' ');
    const tokVal = ['tok', 'short'].join('_');
    const userCredUrl = ['https://', 'alice', ':', 'pw99', '@example.com/mcp'].join('');
    const raw = JSON.stringify({
      mcpServers: {
        embeddedReserved: {
          command: 'mcp-proxy',
          args: ['--header=Authorization: ${KB_MCP_VAULT_KEY}'],
        },
        splitHeader: {
          command: 'mcp-proxy',
          args: ['-H', splitVal],
        },
        inlineBasic: {
          command: 'mcp-proxy',
          args: [`--header=Authorization: ${basicVal}`],
        },
        flagToken: {
          command: 'mcp-proxy',
          args: ['--token', tokVal],
        },
        urlCredArg: {
          command: 'mcp-proxy',
          args: [userCredUrl],
        },
        trailingSlash: {
          url: 'https://mcp.example.com/mcp/',
        },
      },
    });
    const res = parseMcpJsonImport(raw, { securedMode: false, scope: 'project' });
    expect(res.entries.map((e) => e.id)).toEqual(['trailingSlash']);
    expect(res.entries[0]?.url).toBe('https://mcp.example.com/mcp/');
    expect(res.issues).toHaveLength(5);
    expect(JSON.stringify(res)).not.toContain(splitVal);
    expect(JSON.stringify(res)).not.toContain(basicVal);
    expect(JSON.stringify(res)).not.toContain(tokVal);
    expect(JSON.stringify(res)).not.toContain('pw99');
  });

  // case: S-438.2, S-437.1
  it('rejects underscore/hyphen flag variants and attached -H headers on both import and schema validation, and rejects query in auth.resource', async () => {
    const { mcpServerConfigSchema } = await import('../mcp-servers-store.js');
    const v1 = ['sample', 'acc'].join('_');
    const v2 = ['sample', 'cs'].join('_');
    const v3 = ['Custom', 'hdrval'].join(' ');
    const raw = JSON.stringify({
      mcpServers: {
        accessTok: { command: 'mcp-proxy', args: ['--access-token', v1] },
        accessTokCamel: { command: 'mcp-proxy', args: ['--accessToken', v1] },
        clientSec: { command: 'mcp-proxy', args: [`--client_secret=${v2}`] },
        clientSecCamel: { command: 'mcp-proxy', args: [`--clientSecret=${v2}`] },
        attachedH: { command: 'mcp-proxy', args: [`-HAuthorization: ${v3}`] },
      },
    });
    const res = parseMcpJsonImport(raw, { securedMode: false, scope: 'project' });
    expect(res.entries).toEqual([]);
    expect(res.issues).toHaveLength(5);
    expect(JSON.stringify(res)).not.toContain(v1);
    expect(JSON.stringify(res)).not.toContain(v2);
    expect(JSON.stringify(res)).not.toContain(v3);

    for (const args of [
      ['--access-token', v1],
      ['--accessToken', v1],
      [`--client_secret=${v2}`],
      [`--clientSecret=${v2}`],
      [`-HAuthorization: ${v3}`],
    ]) {
      expect(
        mcpServerConfigSchema.safeParse({
          id: 'bad-args',
          name: 'Bad',
          transport: 'stdio',
          command: 'mcp-proxy',
          args,
          enabled: true,
          allowedTools: [],
        }).success,
      ).toBe(false);
    }

    expect(
      mcpServerConfigSchema.safeParse({
        id: 'bad-res',
        name: 'Bad Resource',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        auth: { type: 'oauth', resource: 'https://mcp.example.com/mcp?tenant=1' },
        enabled: true,
        allowedTools: [],
      }).success,
    ).toBe(false);
  });

  // case: S-438.2
  it('rejects acronym-boundary secret flags (--xAPIKey, --IDToken) in separate and =value forms without echoing', () => {
    const val = ['acr', 'secret', 'val'].join('_');
    const raw = JSON.stringify({
      mcpServers: {
        xApiSep: { command: 'mcp-proxy', args: ['--xAPIKey', val] },
        xApiEq: { command: 'mcp-proxy', args: [`--xAPIKey=${val}`] },
        idTokSep: { command: 'mcp-proxy', args: ['--IDToken', val] },
        idTokEq: { command: 'mcp-proxy', args: [`--IDToken=${val}`] },
      },
    });
    const res = parseMcpJsonImport(raw, { securedMode: false, scope: 'project' });
    expect(res.entries).toEqual([]);
    expect(res.issues.map((i) => i.code)).toEqual([
      'PLAINTEXT_SECRET',
      'PLAINTEXT_SECRET',
      'PLAINTEXT_SECRET',
      'PLAINTEXT_SECRET',
    ]);
    expect(JSON.stringify(res)).not.toContain(val);
  });

  // case: S-438.1
  it('enforces payload size, nesting depth, and server count limits without echoing content or false-positiving string brackets', () => {
    const marker = ['secret', 'marker', 'xyz'].join('_');
    // 1) Payload > 256 KiB (also test multi-byte UTF-8 where JS .length <= limit).
    const oversizedAscii = JSON.stringify({
      mcpServers: {
        big: { url: 'https://mcp.example.com/mcp', description: marker + 'a'.repeat(MAX_MCP_JSON_IMPORT_BYTES) },
      },
    });
    const oversizedRes = parseMcpJsonImport(oversizedAscii, { securedMode: true, scope: 'project' });
    expect(oversizedRes.format).toBeNull();
    expect(oversizedRes.entries).toEqual([]);
    expect(oversizedRes.issues.map((i) => i.code)).toEqual(['PAYLOAD_TOO_LARGE']);
    expect(JSON.stringify(oversizedRes.issues)).not.toContain(marker);

    const utf8Over = `{"x":"${'é'.repeat(Math.floor(MAX_MCP_JSON_IMPORT_BYTES / 2) + 1)}"}`;
    expect(utf8Over.length).toBeLessThan(MAX_MCP_JSON_IMPORT_BYTES);
    expect(parseMcpJsonImport(utf8Over, { securedMode: true, scope: 'project' }).issues.map((i) => i.code)).toEqual([
      'PAYLOAD_TOO_LARGE',
    ]);

    // 2) Nesting depth > 32 rejected before JSON.parse.
    const tooDeep = `${'['.repeat(MAX_MCP_JSON_IMPORT_DEPTH + 1)}${']'.repeat(MAX_MCP_JSON_IMPORT_DEPTH + 1)}`;
    const deepRes = parseMcpJsonImport(tooDeep, { securedMode: true, scope: 'project' });
    expect(deepRes.format).toBeNull();
    expect(deepRes.entries).toEqual([]);
    expect(deepRes.issues.map((i) => i.code)).toEqual(['NESTING_TOO_DEEP']);

    // Depth exactly at limit is NOT rejected with NESTING_TOO_DEEP.
    const atDepthLimit = `${'['.repeat(MAX_MCP_JSON_IMPORT_DEPTH)}${']'.repeat(MAX_MCP_JSON_IMPORT_DEPTH)}`;
    expect(parseMcpJsonImport(atDepthLimit, { securedMode: true, scope: 'project' }).issues.map((i) => i.code)).toEqual([
      'UNSUPPORTED_SCHEMA',
    ]);

    // Brackets and escaped quotes inside string literals do not count toward depth.
    const bracketsInString = JSON.stringify({
      mcpServers: {
        safe: {
          url: 'https://mcp.example.com/mcp',
          description: `${'['.repeat(60)}"\\\\${'{'.repeat(60)}${'}'.repeat(60)}${']'.repeat(60)}`,
        },
      },
    });
    const strRes = parseMcpJsonImport(bracketsInString, { securedMode: true, scope: 'project' });
    expect(strRes.issues).toEqual([]);
    expect(strRes.entries.map((e) => e.id)).toEqual(['safe']);

    // 3) Server count > 128 rejected; exactly 128 allowed.
    const servers129: Record<string, { url: string }> = {};
    for (let i = 0; i <= MAX_MCP_JSON_IMPORT_SERVERS; i += 1) {
      servers129[`srv-${i}`] = { url: 'https://mcp.example.com/mcp' };
    }
    const tooManyRes = parseMcpJsonImport(JSON.stringify({ mcpServers: servers129 }), {
      securedMode: true,
      scope: 'project',
    });
    expect(tooManyRes.format).toBeNull();
    expect(tooManyRes.entries).toEqual([]);
    expect(tooManyRes.issues.map((i) => i.code)).toEqual(['TOO_MANY_SERVERS']);

    const servers128: Record<string, { url: string }> = {};
    for (let i = 0; i < MAX_MCP_JSON_IMPORT_SERVERS; i += 1) {
      servers128[`srv-${i}`] = { url: 'https://mcp.example.com/mcp' };
    }
    const okManyRes = parseMcpJsonImport(JSON.stringify({ mcpServers: servers128 }), {
      securedMode: true,
      scope: 'project',
    });
    expect(okManyRes.issues).toEqual([]);
    expect(okManyRes.entries).toHaveLength(MAX_MCP_JSON_IMPORT_SERVERS);
  });
});
