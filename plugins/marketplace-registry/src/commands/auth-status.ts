import { defineCommand, handleError, type CLIInput, type PluginCommandContextV3, type CommandResult } from '@kb-labs/sdk';
import {
  CredentialsManager,
  credentialMatchesGatewayOrigin,
  listTokens,
  SessionManager,
  tokensFilePath,
  type ApiTokenMetadata,
} from '@kb-labs/sdk/gateway';
import { resolveRegistryTarget } from '../registry-http.js';

interface HubAuthStatusFlags {
  registry?: string;
  json?: boolean;
}

interface HubAuthTokenStatus {
  registryUrl: string;
  name?: string;
  handle?: string;
  createdAt: string;
  expiresAt?: string;
  expired: boolean;
}

interface HubAuthStatusResult {
  registryUrl?: string;
  authenticated: boolean;
  hasSession?: boolean;
  hasMachineCredential?: boolean;
  tokens: HubAuthTokenStatus[];
  storePath: string;
}

function toStatus(entry: ApiTokenMetadata): HubAuthTokenStatus {
  return {
    registryUrl: entry.gatewayUrl,
    ...(entry.name ? { name: entry.name } : {}),
    ...(entry.handle ? { handle: entry.handle } : {}),
    createdAt: new Date(entry.createdAt).toISOString(),
    ...(entry.expiresAt !== undefined ? { expiresAt: new Date(entry.expiresAt).toISOString() } : {}),
    expired: entry.expiresAt !== undefined ? Date.now() >= entry.expiresAt : false,
  };
}

export default defineCommand<unknown, CLIInput<HubAuthStatusFlags>, HubAuthStatusResult | undefined>({
  id: 'marketplace:auth:status',
  description: 'Show saved KB Labs Registry authentication metadata',

  handler: {
    async execute(ctx: PluginCommandContextV3, input: CLIInput<HubAuthStatusFlags>): Promise<CommandResult<HubAuthStatusResult | undefined>> {
      const { flags = {} } = input;
      const storePath = tokensFilePath();

      try {
        const allTokens = await listTokens();
        let targetOrigin: string | undefined;
        if (flags.registry) {
          targetOrigin = (await resolveRegistryTarget({ registryUrl: flags.registry, cwd: ctx.cwd })).origin;
        }

        const filtered = targetOrigin
          ? allTokens.filter((entry) => credentialMatchesGatewayOrigin(entry.gatewayUrl, targetOrigin))
          : allTokens;
        const tokenStatuses = filtered.map(toStatus);

        let hasSession: boolean | undefined;
        let hasMachineCredential: boolean | undefined;
        if (targetOrigin) {
          const [session, machine] = await Promise.all([
            new SessionManager().load(targetOrigin),
            new CredentialsManager().load(targetOrigin),
          ]);
          hasSession = Boolean(session);
          hasMachineCredential = Boolean(machine);
        }

        const authenticated = tokenStatuses.some((token) => !token.expired)
          || Boolean(hasSession)
          || Boolean(hasMachineCredential);

        const result: HubAuthStatusResult = {
          ...(targetOrigin ? { registryUrl: targetOrigin } : {}),
          authenticated,
          ...(hasSession !== undefined ? { hasSession } : {}),
          ...(hasMachineCredential !== undefined ? { hasMachineCredential } : {}),
          tokens: tokenStatuses,
          storePath,
        };

        if (!flags.json) {
          if (tokenStatuses.length === 0 && !hasSession && !hasMachineCredential) {
            ctx.ui?.write?.(targetOrigin
              ? `No registry credentials found for ${targetOrigin}. Run \`kb hub auth login --registry ${targetOrigin} --token-stdin\`.\n`
              : 'No saved registry API tokens. Run `kb hub auth login --registry <url> --token-stdin`.\n');
          } else {
            for (const token of tokenStatuses) {
              ctx.ui?.write?.(`API token: ${token.registryUrl}${token.handle ? ` (handle: ${token.handle})` : ''}${token.name ? ` [${token.name}]` : ''}${token.expired ? ' — expired' : ''}\n`);
            }
            if (hasSession && targetOrigin) {
              ctx.ui?.write?.(`Session: ${targetOrigin}\n`);
            }
            if (hasMachineCredential && targetOrigin) {
              ctx.ui?.write?.(`Machine credential: ${targetOrigin}\n`);
            }
          }
        }

        return result;
      } catch (err) {
        return handleError(err, ctx.requestId);
      }
    },
  },
});
