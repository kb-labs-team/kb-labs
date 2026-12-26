/**
 * @module @kb-labs/core-config/mcp-catalog
 *
 * Descriptor-only Marketplace MCP server catalog (`kind: 'mcp-server'`,
 * ADR-0069 / S-436). Remote server descriptors are never installed as npm
 * packages on disk.
 */

import { z } from 'zod';
import {
  mcpServerAuthConfigSchema,
  type McpServerAuthConfig,
} from './mcp-servers-store.js';

export const OFFICIAL_MCP_REGISTRY_FEED_URL = 'https://registry.modelcontextprotocol.io/v0/servers';

export interface McpCatalogEntry {
  id: string;
  name: string;
  publisher: string;
  description: string;
  category: string;
  transport: 'http' | 'sse';
  url: string;
  auth: McpServerAuthConfig;
  tags: string[];
  docsUrl?: string;
  verified: boolean;
  sourceId: string;
  sourceLabel: string;
}

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:')
      && !parsed.username
      && !parsed.password
      && !parsed.hash
    );
  } catch {
    return false;
  }
}

export const mcpCatalogEntrySchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/, 'Invalid catalog server ID'),
    name: z.string().min(1).max(100),
    publisher: z.string().min(1).max(100).default('Community'),
    description: z.string().max(500).default(''),
    category: z.string().min(1).max(60).default('integrations'),
    transport: z.enum(['http', 'sse']).default('http'),
    url: z.string().refine(isSafeHttpsUrl, 'Invalid catalog MCP URL'),
    auth: mcpServerAuthConfigSchema.default({ type: 'none' }),
    tags: z.array(z.string().min(1).max(40)).max(12).default([]),
    docsUrl: z.string().refine(isSafeHttpsUrl, 'Invalid docs URL').optional(),
    verified: z.boolean().default(false),
    sourceId: z.string().min(1).max(64).default('external'),
    sourceLabel: z.string().min(1).max(100).default('External feed'),
  })
  .strict();

export const CURATED_MCP_CATALOG: readonly McpCatalogEntry[] = [
  {
    id: 'figma',
    name: 'Figma',
    publisher: 'Figma',
    description: 'Inspect design files, variables, layout metadata, and components directly from Figma.',
    category: 'design',
    transport: 'http',
    url: 'https://mcp.figma.com/mcp',
    auth: { type: 'oauth', credentialMode: 'per-user' },
    tags: ['design', 'ui', 'oauth'],
    docsUrl: 'https://developers.figma.com/docs/figma-mcp-server/',
    verified: true,
    sourceId: 'curated',
    sourceLabel: 'Curated',
  },
  {
    id: 'linear',
    name: 'Linear',
    publisher: 'Linear',
    description: 'Search, create, and update issues, projects, and cycles in Linear.',
    category: 'project-management',
    transport: 'http',
    url: 'https://mcp.linear.app/mcp',
    auth: { type: 'oauth', credentialMode: 'per-user' },
    tags: ['issues', 'planning', 'oauth'],
    docsUrl: 'https://linear.app/docs/mcp',
    verified: true,
    sourceId: 'curated',
    sourceLabel: 'Curated',
  },
  {
    id: 'github',
    name: 'GitHub',
    publisher: 'GitHub',
    description: 'Access repositories, pull requests, issues, workflows, and code search via GitHub MCP.',
    category: 'developer-tools',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp/',
    auth: { type: 'oauth', credentialMode: 'per-user' },
    tags: ['git', 'code', 'prs', 'oauth'],
    docsUrl: 'https://github.com/github/github-mcp-server',
    verified: true,
    sourceId: 'curated',
    sourceLabel: 'Curated',
  },
  {
    id: 'notion',
    name: 'Notion',
    publisher: 'Notion',
    description: 'Search and read workspace pages, databases, and team documentation in Notion.',
    category: 'productivity',
    transport: 'http',
    url: 'https://mcp.notion.com/mcp',
    auth: { type: 'oauth', credentialMode: 'per-user' },
    tags: ['docs', 'wiki', 'oauth'],
    docsUrl: 'https://developers.notion.com/docs/mcp',
    verified: true,
    sourceId: 'curated',
    sourceLabel: 'Curated',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    publisher: 'Sentry',
    description: 'Inspect production errors, stack traces, releases, and performance issues in Sentry.',
    category: 'observability',
    transport: 'http',
    url: 'https://mcp.sentry.dev/mcp',
    auth: { type: 'oauth', credentialMode: 'per-user' },
    tags: ['errors', 'monitoring', 'oauth'],
    docsUrl: 'https://docs.sentry.io/product/sentry-mcp/',
    verified: true,
    sourceId: 'curated',
    sourceLabel: 'Curated',
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    publisher: 'Cloudflare',
    description: 'Query Cloudflare documentation, Workers, KV, R2, and observability telemetry.',
    category: 'cloud',
    transport: 'http',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    auth: { type: 'none' },
    tags: ['cloud', 'workers', 'docs'],
    docsUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/',
    verified: true,
    sourceId: 'curated',
    sourceLabel: 'Curated',
  },
  {
    id: 'context7',
    name: 'Context7',
    publisher: 'Upstash',
    description: 'Fetch up-to-date, version-specific documentation and code examples for libraries.',
    category: 'developer-tools',
    transport: 'http',
    url: 'https://mcp.context7.com/mcp',
    auth: { type: 'none' },
    tags: ['docs', 'sdk', 'search'],
    docsUrl: 'https://github.com/upstash/context7',
    verified: true,
    sourceId: 'curated',
    sourceLabel: 'Curated',
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function slugifyId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
}

function cleanRemoteUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol !== 'https:'
      || parsed.username
      || parsed.password
      || parsed.search
      || parsed.hash
    ) {
      return null;
    }
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Parses an external catalog JSON payload (either a KB Labs catalog feed or
 * the official MCP Registry v0 `/v0/servers` format) into validated remote
 * `McpCatalogEntry` descriptors. Unsafe, non-HTTPS, or malformed entries are
 * silently skipped.
 */
export function parseExternalMcpCatalogFeed(
  rawJson: unknown,
  feedMeta: { sourceId: string; sourceLabel: string; maxEntries?: number },
): McpCatalogEntry[] {
  const maxEntries = feedMeta.maxEntries ?? 100;
  if (!isRecord(rawJson) && !Array.isArray(rawJson)) {
    return [];
  }
  const rawList: unknown[] = Array.isArray(rawJson)
    ? rawJson
    : Array.isArray(rawJson.servers)
      ? rawJson.servers
      : [];

  const entries: McpCatalogEntry[] = [];
  const seenIds = new Set<string>();

  for (const item of rawList) {
    if (entries.length >= maxEntries) {
      break;
    }
    if (!isRecord(item)) {
      continue;
    }

    // Handle official MCP Registry v0 envelope `{ server: { name, description, remotes: [...] } }`.
    const serverObj = isRecord(item.server) ? item.server : item;

    // 1) KB Labs feed item with direct `url`
    if (typeof serverObj.url === 'string') {
      const cleanedUrl = cleanRemoteUrl(serverObj.url);
      if (!cleanedUrl) {
        continue;
      }
      const candidateId = slugifyId(
        typeof serverObj.id === 'string'
          ? serverObj.id
          : typeof serverObj.name === 'string'
            ? serverObj.name
            : '',
      );
      if (!candidateId || seenIds.has(candidateId)) {
        continue;
      }
      const candidate = mcpCatalogEntrySchema.safeParse({
        id: candidateId,
        name: typeof serverObj.name === 'string' && serverObj.name.trim() ? serverObj.name.trim().slice(0, 100) : candidateId,
        publisher:
          typeof serverObj.publisher === 'string' && serverObj.publisher.trim()
            ? serverObj.publisher.trim().slice(0, 100)
            : feedMeta.sourceLabel,
        description:
          typeof serverObj.description === 'string' ? serverObj.description.trim().slice(0, 500) : '',
        category:
          typeof serverObj.category === 'string' && serverObj.category.trim()
            ? serverObj.category.trim().slice(0, 60)
            : 'integrations',
        transport: serverObj.transport === 'sse' ? 'sse' : 'http',
        url: cleanedUrl,
        auth: isRecord(serverObj.auth) ? serverObj.auth : { type: 'none' },
        tags: Array.isArray(serverObj.tags)
          ? serverObj.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).slice(0, 12)
          : [],
        ...(typeof serverObj.docsUrl === 'string' && cleanRemoteUrl(serverObj.docsUrl)
          ? { docsUrl: serverObj.docsUrl.trim() }
          : {}),
        verified: false,
        sourceId: feedMeta.sourceId,
        sourceLabel: feedMeta.sourceLabel,
      });
      if (candidate.success) {
        seenIds.add(candidate.data.id);
        entries.push(candidate.data);
      }
      continue;
    }

    // 2) Official MCP Registry v0 entry with `remotes: [{ type: 'streamable-http' | 'sse', url }]`
    const remotes = Array.isArray(serverObj.remotes) ? serverObj.remotes : [];
    const usableRemote = remotes.find((r): r is Record<string, unknown> => {
      if (!isRecord(r) || typeof r.url !== 'string') {
        return false;
      }
      const type = typeof r.type === 'string' ? r.type.toLowerCase() : '';
      if (type !== 'streamable-http' && type !== 'http' && type !== 'sse') {
        return false;
      }
      return cleanRemoteUrl(r.url) !== null;
    });
    if (!usableRemote) {
      continue;
    }
    const rawName = typeof serverObj.name === 'string' ? serverObj.name.trim() : '';
    const candidateId = slugifyId(rawName);
    if (!candidateId || seenIds.has(candidateId)) {
      continue;
    }
    const cleanedUrl = cleanRemoteUrl(String(usableRemote.url))!;
    const remoteType = String(usableRemote.type ?? '').toLowerCase();
    const parts = rawName.split('/');
    const displayName =
      typeof serverObj.title === 'string' && serverObj.title.trim()
        ? serverObj.title.trim().slice(0, 100)
        : (parts[parts.length - 1] || rawName).slice(0, 100);
    const publisher = parts.length > 1 ? parts[0]!.slice(0, 100) : feedMeta.sourceLabel;
    const candidate = mcpCatalogEntrySchema.safeParse({
      id: candidateId,
      name: displayName,
      publisher,
      description:
        typeof serverObj.description === 'string' ? serverObj.description.trim().slice(0, 500) : '',
      category: 'registry',
      transport: remoteType === 'sse' ? 'sse' : 'http',
      url: cleanedUrl,
      auth: { type: 'none' },
      tags: ['registry'],
      ...(typeof serverObj.websiteUrl === 'string' && cleanRemoteUrl(serverObj.websiteUrl)
        ? { docsUrl: serverObj.websiteUrl.trim() }
        : {}),
      verified: false,
      sourceId: feedMeta.sourceId,
      sourceLabel: feedMeta.sourceLabel,
    });
    if (candidate.success) {
      seenIds.add(candidate.data.id);
      entries.push(candidate.data);
    }
  }

  return entries;
}
