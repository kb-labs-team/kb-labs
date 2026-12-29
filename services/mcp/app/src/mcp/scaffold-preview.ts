import { previewPluginScaffold, type PluginScaffoldPreviewInput } from '@kb-labs/scaffold/preview';
import { invalidMcpToolArguments, mcpToolSuccessValue, unexpectedMcpResult, validateToolArguments } from './request-handler.js';
import type { ILogger } from '@kb-labs/core-platform';

export const SCAFFOLD_PREVIEW_TOOL = {
  name: 'kb-labs__scaffold_preview',
  description: 'Preview a plugin scaffold using the real generator without writing files. Returns the command, file paths, CLI commands and Studio wiring.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object' as const,
    properties: {
      name: { type: 'string', minLength: 1 },
      blocks: { type: 'array', items: { type: 'string' } },
      scope: { type: 'string' },
      mode: { type: 'string' },
    },
    required: ['name'],
    additionalProperties: false,
  },
};

export async function executeScaffoldPreview(args: Record<string, unknown>, logger: ILogger) {
  const invalid = validateToolArguments(SCAFFOLD_PREVIEW_TOOL.inputSchema, args);
  if (invalid) { return invalidMcpToolArguments(invalid); }
  if (args.mode !== undefined && args.mode !== 'in-workspace' && args.mode !== 'standalone') {
    return invalidMcpToolArguments({ path: 'mode', expected: 'in-workspace or standalone' });
  }
  const input: PluginScaffoldPreviewInput = {
    name: args.name as string,
    blocks: args.blocks as string[] | undefined,
    scope: args.scope as string | undefined,
    mode: args.mode,
  };
  try { return mcpToolSuccessValue(await previewPluginScaffold(input)); }
  catch (error) { return unexpectedMcpResult(error, logger); }
}
