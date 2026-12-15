import type { ResolvedTool, ToolDefinition } from '../../contracts/index.js';

export const TOOL_SEARCH_DEFINITION: ToolDefinition = {
  type: 'function',
  function: {
    name: 'tool_search',
    description: 'Find available tools by name or group. Matching tools become available on the next request in this run.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Tool name or group, such as filesystem, memory, or delegation.' } },
      required: ['query'],
    },
  },
};

const BASE_NAMES = ['fs_read', 'fs_list', 'grep_search', 'shell_exec', 'ask_user', 'report'];
export interface ToolCatalogSearchResult {
  tools: Array<{ name: string; description: string }>;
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
    const exactName = this.tools.filter(tool =>
      tool.qualifiedName.toLowerCase() === normalized || tool.shortName.toLowerCase() === normalized);
    const group = this.tools.filter(tool => tool.capability?.toLowerCase() === normalized);
    const terms = normalized.split(/\s+/);
    const matches = exactName.length ? exactName : group.length ? group : this.tools.filter(tool => {
      const text = [tool.qualifiedName, tool.shortName, tool.namespace, tool.capability ?? '',
        tool.definition.function.description].join(' ').toLowerCase();
      return terms.every(term => text.includes(term));
    });
    const selected = matches.slice(0, 12);
    for (const tool of selected) { this.active.add(tool.qualifiedName); }
    return {
      tools: selected.map(tool => ({ name: tool.qualifiedName, description: tool.definition.function.description.slice(0, 180) })),
      totalMatches: matches.length,
    };
  }
}
