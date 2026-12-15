import type { LLMTool } from '@kb-labs/sdk';
import { ToolCatalog, TOOL_SEARCH_DEFINITION } from '../tools/tool-catalog.js';
import type { ToolManager } from '../tools/tool-manager.js';

/** Owns the searchable tool set and activation state for one run. */
export class RunToolLoading {
  private readonly catalog: ToolCatalog;
  private readonly baseNames: ReadonlySet<string>;

  constructor(manager: ToolManager, eagerNames: readonly string[] = []) {
    this.catalog = new ToolCatalog(manager.getTools(), { eagerNames });
    this.baseNames = new Set(this.catalog.getVisibleTools().map(tool => tool.qualifiedName));
    manager.register({
      id: 'tool-loading', namespace: 'tool-loading', version: '1.0.0', priority: 100,
      conflictPolicy: 'error',
      tools: [{
        definition: TOOL_SEARCH_DEFINITION,
        readOnly: true,
        capability: 'search',
        execute: async input => {
          if (typeof input.query !== 'string' || !input.query.trim()) {
            return { success: false, error: 'A nonempty query is required.' };
          }
          return { success: true, output: JSON.stringify(this.catalog.search(input.query)) };
        },
      }],
    });
  }

  getTools(): LLMTool[] {
    const tools = this.catalog.getVisibleTools().map(tool => ({
      name: tool.qualifiedName,
      description: tool.definition.function.description,
      inputSchema: tool.definition.function.parameters,
    }));
    const search = TOOL_SEARCH_DEFINITION.function;
    const base = tools.filter(tool => this.baseNames.has(tool.name));
    const dynamic = tools.filter(tool => !this.baseNames.has(tool.name));
    return [...base, { name: search.name, description: search.description, inputSchema: search.parameters }, ...dynamic];
  }

  groups(): string[] {
    return this.catalog.getGroups();
  }

  dynamicNames(tools: readonly LLMTool[]): ReadonlySet<string> {
    return new Set(tools.filter(tool => tool.name !== TOOL_SEARCH_DEFINITION.function.name && !this.baseNames.has(tool.name))
      .map(tool => tool.name));
  }
}
