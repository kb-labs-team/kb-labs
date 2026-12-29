import type { McpToolIdentity, ResolvedTool, ToolDefinition } from '../../contracts/index.js';

export const TOOL_SEARCH_DEFINITION: ToolDefinition = {
  type: 'function',
  function: {
    name: 'tool_search',
    description: 'Find available tools by name or group. Matching tools become available on the next request. If a result has a via field, use that search tool to inspect its schema before calling through the corresponding MCP call tool.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Tool name or group, such as filesystem, memory, or delegation.' } },
      required: ['query'],
    },
  },
};

const BASE_NAMES = ['skill_read', 'fs_read', 'fs_list', 'grep_search', 'shell_exec', 'ask_user', 'report'];
export interface ToolCatalogSearchResult {
  tools: Array<{ name: string; description: string; via?: string; metadata?: Required<McpToolIdentity> }>;
  totalMatches: number;
}

/** One instance belongs to one run. Supply only tools permitted by the run policy. */
export class ToolCatalog {
  private readonly tools: ResolvedTool[];
  private readonly active = new Set<string>();

  constructor(tools: readonly ResolvedTool[], options: { eagerNames?: readonly string[] } = {}) {
    this.tools = tools.filter(tool => tool.qualifiedName !== 'tool_search')
      .slice().sort((a, b) => {
        const ai = BASE_NAMES.indexOf(a.shortName);
        const bi = BASE_NAMES.indexOf(b.shortName);
        if (ai >= 0 || bi >= 0) { return (ai < 0 ? BASE_NAMES.length : ai) - (bi < 0 ? BASE_NAMES.length : bi); }
        return a.qualifiedName < b.qualifiedName ? -1 : a.qualifiedName > b.qualifiedName ? 1 : 0;
      });
    const eager = new Set([...BASE_NAMES, ...(options.eagerNames ?? [])]);
    for (const tool of this.tools) {
      // Small MCP packs and the search/call wrappers of large packs stay directly available.
      if (eager.has(tool.shortName) || eager.has(tool.qualifiedName) || tool.source === 'mcp') {
        this.active.add(tool.qualifiedName);
      }
    }
  }

  getVisibleTools(): ResolvedTool[] {
    const byName = new Map(this.tools.map(tool => [tool.qualifiedName, tool]));
    return [...this.active].flatMap(name => {
      const tool = byName.get(name);
      return tool ? [tool] : [];
    });
  }

  getGroups(): string[] {
    return [...new Set(this.tools.flatMap(tool => tool.capability ? [tool.capability] : []))].sort();
  }

  isActive(name: string): boolean {
    return this.active.has(name);
  }

  search(query: string): ToolCatalogSearchResult {
    const normalized = typeof query === 'string' ? query.trim().toLowerCase() : '';
    if (!normalized || normalized === 'tool_search') { return { tools: [], totalMatches: 0 }; }
    const deferred = this.tools.flatMap(tool => (tool.deferredTools ?? []).map(item => ({
      ...item, via: tool.qualifiedName,
      ...(tool.mcpServerId ? { metadata: { mcpServerId: tool.mcpServerId, mcpOperation: 'direct' as const } } : {}),
    })));
    const exactDeferred = deferred.filter(item => item.name.toLowerCase() === normalized);
    if (exactDeferred.length) {
      return { tools: exactDeferred.slice(0, 12).map(item => ({ ...item, description: item.description.slice(0, 180) })),
        totalMatches: exactDeferred.length };
    }
    const exactName = this.tools.filter(tool =>
      tool.qualifiedName.toLowerCase() === normalized || tool.shortName.toLowerCase() === normalized);
    const group = this.tools.filter(tool => tool.capability?.toLowerCase() === normalized);
    const terms = normalized.split(/\s+/);
    const matches = exactName.length ? exactName : group.length ? group : this.tools.filter(tool => {
      const text = [tool.qualifiedName, tool.shortName, tool.namespace, tool.capability ?? '',
        tool.definition.function.description].join(' ').toLowerCase();
      return terms.every(term => text.includes(term));
    });
    if (!matches.length && terms.length > 1) {
      // A model may mix exact tool names with prose or several alternatives.
      const names = new Set(normalized.split(/[\s,]+/));
      matches.push(...this.tools.filter(tool =>
        names.has(tool.qualifiedName.toLowerCase()) || names.has(tool.shortName.toLowerCase())));
    }
    if (!matches.length && deferred.length && normalized.includes('__')) { return { tools: [], totalMatches: 0 }; }
    if (!matches.length && deferred.length) {
      const words = (value: string) => value.toLowerCase().split(/[^\p{L}\p{N}]+/u)
        .filter(term => term.length > 2).map(term => term.length > 3 ? term.replace(/s$/, '') : term);
      const terms = [...new Set(words(normalized))];
      const indexed = deferred.map(item => ({ item, name: words(item.name), description: words(item.description) }));
      const weights = new Map(terms.map(term => {
        const frequency = indexed.filter(entry => [...entry.name, ...entry.description].some(word => word.startsWith(term))).length;
        return [term, 1 + Math.log((indexed.length + 1) / (frequency + 1))];
      }));
      const ranked = indexed.map(({ item, name, description }) => {
        const relevance = terms.reduce((score, term) => score + (weights.get(term) ?? 0) *
          (name.some(word => word.startsWith(term)) ? 2 : description.some(word => word.startsWith(term)) ? 1 : 0), 0);
        const listing = /_list$/i.test(item.name) && !terms.includes('list');
        return { item: { ...item, description: item.description.slice(0, 180) },
          score: relevance ? relevance + (listing ? 8 : 0) : 0 };
      }).filter(match => match.score > 0).sort((a, b) => b.score - a.score);
      // Show different collections before filling the remaining slots with
      // operations from the same collection.
      const groups = new Set<string>();
      const first = ranked.filter(({ item }) => {
        const group = item.name.replace(/_[^_]+$/, '');
        if (groups.has(group)) { return false; }
        groups.add(group);
        return true;
      });
      const selected = [...first, ...ranked.filter(match => !first.includes(match))].slice(0, 12);
      return { tools: selected.map(match => match.item), totalMatches: ranked.length };
    }
    const selected = matches.slice(0, 12);
    for (const tool of selected) { this.active.add(tool.qualifiedName); }
    return {
      tools: selected.map(tool => ({
        name: tool.qualifiedName, description: tool.definition.function.description.slice(0, 180),
        ...(tool.mcpServerId && tool.mcpOperation
          ? { metadata: { mcpServerId: tool.mcpServerId, mcpOperation: tool.mcpOperation } } : {}),
      })),
      totalMatches: matches.length,
    };
  }
}
