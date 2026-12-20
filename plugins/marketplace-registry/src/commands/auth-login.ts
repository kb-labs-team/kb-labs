import { defineCommand, handleError, useEnv, validationError, type CLIInput, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';
import { saveToken, tokensFilePath } from '@kb-labs/sdk/gateway';
import { resolveRegistryTarget } from '../registry-http.js';

interface HubAuthLoginFlags {
  registry?: string;
  token?: string;
  'token-stdin'?: boolean;
  handle?: string;
  name?: string;
  json?: boolean;
}

interface HubAuthLoginResult {
  registryUrl: string;
  handle?: string;
  name?: string;
  path: string;
}

async function readTokenFromStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf-8').trim();
}

export default defineCommand<unknown, CLIInput<HubAuthLoginFlags>, HubAuthLoginResult | undefined>({
  id: 'marketplace:auth:login',
  description: 'Save an API token for a KB Labs Registry origin',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<HubAuthLoginFlags>): Promise<CommandResult<HubAuthLoginResult | undefined>> {
      const { flags = {} } = input;

      if (flags.token && flags['token-stdin']) {
        return validationError('Choose either --token or --token-stdin, not both.');
      }

      let target: Awaited<ReturnType<typeof resolveRegistryTarget>>;
      try {
        target = await resolveRegistryTarget({ registryUrl: flags.registry, cwd: ctx.cwd });
      } catch (err) {
        return handleError(err, ctx.requestId);
      }

      const token = flags['token-stdin']
        ? await readTokenFromStdin()
        : (flags.token?.trim() || useEnv('KB_REGISTRY_TOKEN')?.trim() || '');

      if (!token) {
        return validationError(
          'An API token is required.',
          `Provide --token <token>, pipe via --token-stdin, or set KB_REGISTRY_TOKEN before running kb hub auth login --registry ${target.origin}.`,
        );
      }

      const handle = flags.handle?.trim() || useEnv('KB_REGISTRY_AUTHOR_HANDLE')?.trim() || undefined;
      const name = flags.name?.trim() || undefined;

      try {
        await saveToken({
          gatewayUrl: target.origin,
          token,
          ...(handle ? { handle } : {}),
          ...(name ? { name } : {}),
          createdAt: Date.now(),
        });
      } catch (err) {
        return handleError(err, ctx.requestId);
      }

      const result: HubAuthLoginResult = {
        registryUrl: target.origin,
        ...(handle ? { handle } : {}),
        ...(name ? { name } : {}),
        path: tokensFilePath(),
      };

      if (!flags.json) {
        ctx.ui?.success?.(`Saved API token for ${target.origin}`, {
          summary: {
            Registry: target.origin,
            ...(handle ? { Handle: handle } : {}),
            ...(name ? { Name: name } : {}),
            Store: result.path,
          },
        });
      }

      return result;
    },
  },
});
