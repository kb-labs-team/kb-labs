import { defineCommand, handleError, useEnv, validationError, type CLIInput, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';
import { saveToken, tokensFilePath } from '@kb-labs/sdk/gateway';
import { readAllStdin, readSecretInput } from '../auth-prompts.js';
import { canonicalizeAuthorHandle, validateHubAuthResponse, validateLocalAuthorHandle, type ValidatedHubAuthPayload } from '../diagnostics.js';
import { registryPublicAuthPost, resolveRegistryTarget } from '../registry-http.js';

interface HubAuthLoginFlags {
  registry?: string;
  token?: string;
  'token-stdin'?: boolean;
  'password-stdin'?: boolean;
  handle?: string;
  name?: string;
  json?: boolean;
}

interface HubAuthLoginResult {
  registryUrl: string;
  handle?: string;
  name?: string;
  scopes?: string[];
  path: string;
}

export default defineCommand<unknown, CLIInput<HubAuthLoginFlags>, HubAuthLoginResult | undefined>({
  id: 'marketplace:auth:login',
  description: 'Sign in to a KB Labs Registry origin (~/.kb/tokens.json)',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<HubAuthLoginFlags>): Promise<CommandResult<HubAuthLoginResult | undefined>> {
      const { flags = {} } = input;

      if (flags.token && flags['token-stdin']) {
        return validationError('Choose either --token or --token-stdin, not both.');
      }
      if ((flags.token || flags['token-stdin']) && flags['password-stdin']) {
        return validationError('Choose either token login (--token / --token-stdin) or password login (--password-stdin), not both.');
      }

      let target: Awaited<ReturnType<typeof resolveRegistryTarget>>;
      try {
        target = await resolveRegistryTarget({ registryUrl: flags.registry, cwd: ctx.cwd });
      } catch (err) {
        return handleError(err, ctx.requestId);
      }

      const envToken = useEnv('KB_REGISTRY_TOKEN')?.trim();
      const useTokenMode = Boolean(flags.token || flags['token-stdin'] || (envToken && !flags['password-stdin']));
      const name = flags.name?.trim() || undefined;

      if (useTokenMode) {
        const token = flags['token-stdin']
          ? (await readAllStdin()).trim()
          : (flags.token?.trim() || envToken || '');

        if (!token) {
          return validationError(
            'An API token is required.',
            `Provide --token <token>, pipe via --token-stdin, or set KB_REGISTRY_TOKEN before running kb hub auth login --registry ${target.origin}.`,
          );
        }

        const handle = flags.handle?.trim() || useEnv('KB_REGISTRY_AUTHOR_HANDLE')?.trim() || undefined;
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
      }

      // Handle + password login via POST /auth/hub/login
      const rawHandle = flags.handle?.trim() || useEnv('KB_REGISTRY_AUTHOR_HANDLE')?.trim() || '';
      if (!rawHandle) {
        return validationError(
          'An API token is required.',
          `Provide --token <token>, pipe via --token-stdin, set KB_REGISTRY_TOKEN, or pass --handle <your-handle> to sign in with password. To create a Hub publisher account, run \`kb hub auth register --registry ${target.origin} --handle <your-handle>\`.`,
        );
      }
      const handleErr = validateLocalAuthorHandle(rawHandle);
      if (handleErr) {
        return validationError(handleErr);
      }
      const handle = canonicalizeAuthorHandle(rawHandle);

      const passwordRes = await readSecretInput({
        label: 'Password',
        fromStdin: flags['password-stdin'],
        envValue: useEnv('KB_REGISTRY_NEW_PASSWORD'),
        stdinHint: `Pipe your password with \`--password-stdin\`, or pass an existing token via \`--token-stdin\`.`,
      });
      if (!passwordRes.ok) {
        return validationError(passwordRes.message, passwordRes.hint);
      }

      let validated: ValidatedHubAuthPayload;
      try {
        const body: Record<string, unknown> = { handle };
        body['password'] = passwordRes.value;
        if (name) { body['tokenName'] = name; }
        const raw = await registryPublicAuthPost<unknown>(
          target.origin,
          '/auth/hub/login',
          body,
          { handle },
        );
        validated = validateHubAuthResponse(target.origin, handle, raw, {
          requireRecoveryCodes: false,
        });
        await saveToken({
          gatewayUrl: target.origin,
          token: validated.token,
          handle: validated.handle,
          scopes: validated.scopes,
          ...(name ? { name } : {}),
          createdAt: Date.now(),
          ...(validated.expiresAt !== undefined ? { expiresAt: validated.expiresAt } : {}),
        });
      } catch (err) {
        return handleError(err, ctx.requestId);
      }

      const result: HubAuthLoginResult = {
        registryUrl: target.origin,
        handle: validated.handle,
        ...(name ? { name } : {}),
        scopes: validated.scopes,
        path: tokensFilePath(),
      };

      if (!flags.json) {
        ctx.ui?.success?.(`Signed in to Hub as @${validated.handle} on ${target.origin}`, {
          summary: {
            Registry: target.origin,
            Handle: validated.handle,
            Scope: validated.scopes.join(', '),
            Store: result.path,
            Status: 'Authenticated',
          },
        });
      }

      return result;
    },
  },
});
