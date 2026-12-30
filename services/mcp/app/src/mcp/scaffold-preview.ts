import {
  previewPluginScaffold, pluginScaffoldOptions, ScaffoldPreviewInputError, type PluginScaffoldPreviewInput,
} from '@kb-labs/scaffold/preview';
import { invalidMcpToolArguments, mcpToolSuccessValue, unexpectedMcpResult, validateToolArguments } from './request-handler.js';
import type { ILogger } from '@kb-labs/core-platform';

export const SCAFFOLD_PREVIEW_TOOL = {
  name: 'kb-labs__scaffold_preview',
  description: 'Preview a plugin scaffold using the real generator without writing files. Returns the command, file paths, CLI commands and Studio wiring.',
  annotations: { readOnlyHint: true },
};

function describeScaffoldPreview(options: Awaited<ReturnType<typeof pluginScaffoldOptions>>) {
  return {
    ...SCAFFOLD_PREVIEW_TOOL,
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', minLength: 1 },
        blocks: { type: 'array', items: { type: 'string', enum: options.blocks }, description: 'Generator block IDs.' },
        scope: { type: 'string', description: 'npm scope such as @acme, or empty for an unscoped package.' },
        mode: { type: 'string', enum: options.modes },
      },
      required: ['name'],
      additionalProperties: false,
    },
  };
}

let definition: ReturnType<typeof describeScaffoldPreview> | undefined;
export async function getScaffoldPreviewTool() {
  return definition ??= describeScaffoldPreview(await pluginScaffoldOptions());
}

/** A missing template installation must not prevent discovery of other tools. */
export async function availableScaffoldPreviewTools(
  logger: ILogger, load = getScaffoldPreviewTool,
) {
  try { return [await load()]; }
  catch {
    logger.warn('Scaffold preview unavailable: generator templates could not be loaded');
    return [];
  }
}

export async function executeScaffoldPreview(args: Record<string, unknown>, logger: ILogger) {
  try {
    const invalid = validateToolArguments((await getScaffoldPreviewTool()).inputSchema, args);
    if (invalid) { return invalidMcpToolArguments(invalid); }
    const input: PluginScaffoldPreviewInput = {
      name: args.name as string,
      blocks: args.blocks as string[] | undefined,
      scope: args.scope as string | undefined,
      mode: args.mode as PluginScaffoldPreviewInput['mode'],
    };
    return mcpToolSuccessValue(await previewPluginScaffold(input));
  } catch (error) {
    if (error instanceof ScaffoldPreviewInputError) {
      const result = invalidMcpToolArguments({ path: error.path, expected: error.expected });
      return { ...result, content: [{ type: 'text' as const, text: `${error.path}: ${error.expected}` }] };
    }
    return unexpectedMcpResult(error, logger);
  }
}
