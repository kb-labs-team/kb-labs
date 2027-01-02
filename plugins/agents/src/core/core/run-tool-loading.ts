import type { LLMTool } from '@kb-labs/sdk';
import { ToolCatalog, TOOL_SEARCH_DEFINITION } from '../tools/tool-catalog.js';
import { createWireToolRegistry, type WireToolRegistry } from '../tools/wire-tool-name.js';
import type { ResolvedTool } from '../../contracts/tool-pack.js';
import type { ToolManager } from '../tools/tool-manager.js';

/** Owns the searchable tool set and activation state for one run. */
export class RunToolLoading {
  private readonly catalog: ToolCatalog;
  private readonly baseNames: ReadonlySet<string>;
  private readonly wireRegistry: WireToolRegistry;

  private readonly restricted = new Map<string, string>();

  constructor(
    manager: ToolManager, eagerNames: readonly string[] = [], execute = false,
    restriction?: (tool: ResolvedTool) => string | undefined,
  ) {
    const tools = manager.getTools().filter(tool => {
      const reason = manager.discoveryDenial(tool) ?? restriction?.(tool);
      if (!reason) { return true; }
      this.restricted.set(tool.qualifiedName, reason);
      return false;
    });
    this.catalog = new ToolCatalog(tools, {
      eagerNames: execute ? [...eagerNames, 'fs_replace', 'fs_write'] : eagerNames,
    });
    this.baseNames = new Set(this.catalog.getVisibleTools().map(tool => tool.qualifiedName));
    this.wireRegistry = createWireToolRegistry([
      ...tools,
      { qualifiedName: TOOL_SEARCH_DEFINITION.function.name },
    ]);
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
          const reason = this.unavailableReason(input.query.trim());
          if (reason) {
            return { success: true, output: JSON.stringify({ tools: [], totalMatches: 0, hint: reason }),
              metadata: { discoveryOnly: true } };
          }
          const visible = new Set(this.catalog.getVisibleTools().map(tool => tool.qualifiedName));
          const result = this.catalog.search(input.query);
          if (!result.totalMatches && /^[a-z0-9_-]+__[a-z0-9_-]+$/i.test(input.query.trim())) {
            return { success: true, metadata: { missingMcpTool: true }, output: JSON.stringify({
              ...result, hint: 'MCP tool unavailable. Check the project connection and allowed tools. Report incomplete unless another tool verifies the result.',
            }) };
          }
          const match = result.tools[0];
          if (result.totalMatches === 1 && match && !match.via && visible.has(match.name) &&
              match.name.toLowerCase() === input.query.trim().toLowerCase()) {
            return { success: true, output: JSON.stringify({ ...result,
              hint: 'Schema already active. Call the tool directly next turn if permitted. Searching again cannot change permissions.',
            }) };
          }
          return { success: true, output: JSON.stringify(result.totalMatches === 0
            ? { ...result, hint: 'Try a broader query or search by capability name.' }
            : result) };
        },
      }],
    });
  }

  unavailableReason(name: string): string | undefined {
    return this.restricted.get(name);
  }

  toWire(internalName: string): string {
    return this.wireRegistry.toWire(internalName);
  }

  fromWire(wireName: string): string {
    return this.wireRegistry.fromWire(wireName);
  }

  getTools(): LLMTool[] {
    const tools = this.catalog.getVisibleTools().map(tool => ({
      name: this.wireRegistry.toWire(tool.qualifiedName),
      description: tool.definition.function.description,
      inputSchema: tool.definition.function.parameters,
    }));
    const search = TOOL_SEARCH_DEFINITION.function;
    const baseWireNames = new Set([...this.baseNames].map(name => this.wireRegistry.toWire(name)));
    const base = tools.filter(tool => baseWireNames.has(tool.name));
    const dynamic = tools.filter(tool => !baseWireNames.has(tool.name));
    return [...base, { name: this.wireRegistry.toWire(search.name), description: search.description, inputSchema: search.parameters }, ...dynamic];
  }

  groups(): string[] {
    return this.catalog.getGroups();
  }

  dynamicNames(tools: readonly LLMTool[]): ReadonlySet<string> {
    return new Set(tools.filter(tool => tool.name !== TOOL_SEARCH_DEFINITION.function.name && !this.baseNames.has(tool.name))
      .map(tool => tool.name));
  }
}
