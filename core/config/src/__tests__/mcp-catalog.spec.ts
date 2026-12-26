import { describe, expect, it } from 'vitest';
import { CURATED_MCP_CATALOG, parseExternalMcpCatalogFeed } from '../mcp-catalog.js';
import { matchesAllowedMcpDomains } from '../mcp-target-policy.js';

describe('mcp-catalog & domain allowlist (ADR-0069 / S-436)', () => {
  it('ships curated HTTPS remote MCP descriptors including Figma, Linear, and GitHub', () => {
    const ids = CURATED_MCP_CATALOG.map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining(['figma', 'linear', 'github', 'notion', 'sentry', 'cloudflare', 'context7']));
    for (const entry of CURATED_MCP_CATALOG) {
      expect(entry.url.startsWith('https://')).toBe(true);
      expect(entry.verified).toBe(true);
    }
  });

  it('parses both KB Labs JSON feeds and official MCP Registry v0 entries and skips unsafe URLs', () => {
    const officialPayload = {
      servers: [
        {
          server: {
            name: 'io.github.example/docs-mcp',
            title: 'Docs MCP',
            description: 'Docs search',
            remotes: [
              { type: 'streamable-http', url: 'https://docs.example.com/mcp/' },
            ],
          },
        },
        {
          server: {
            name: 'io.github.example/insecure-mcp',
            remotes: [{ type: 'http', url: 'http://insecure.example.com/mcp' }],
          },
        },
        {
          id: 'custom-sse',
          name: 'Custom SSE',
          transport: 'sse',
          url: 'https://sse.example.com/events',
          auth: { type: 'oauth', credentialMode: 'per-user' },
        },
      ],
    };

    const parsed = parseExternalMcpCatalogFeed(officialPayload, {
      sourceId: 'official-registry',
      sourceLabel: 'Official MCP Registry',
    });
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      name: 'Docs MCP',
      publisher: 'io.github.example',
      transport: 'http',
      url: 'https://docs.example.com/mcp',
      verified: false,
      sourceId: 'official-registry',
    });
    expect(parsed[1]).toMatchObject({
      id: 'custom-sse',
      transport: 'sse',
      url: 'https://sse.example.com/events',
      auth: { type: 'oauth', credentialMode: 'per-user' },
    });
  });

  it('matches exact and wildcard domains cleanly', () => {
    expect(matchesAllowedMcpDomains('mcp.figma.com', ['mcp.figma.com'])).toBe(true);
    expect(matchesAllowedMcpDomains('MCP.FIGMA.COM.', ['mcp.figma.com'])).toBe(true);
    expect(matchesAllowedMcpDomains('sub.figma.com', ['*.figma.com'])).toBe(true);
    expect(matchesAllowedMcpDomains('figma.com', ['*.figma.com'])).toBe(false);
    expect(matchesAllowedMcpDomains('evilfigma.com', ['*.figma.com'])).toBe(false);
  });
});
