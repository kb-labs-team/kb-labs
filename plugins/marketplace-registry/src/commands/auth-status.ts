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
  scope: string;
  createdAt: string;
  expiresAt?: string;
  expired: boolean;
}

interface HubAuthStatusResult {
  registryUrl?: string;
  authenticated: boolean;
  status: 'Authenticated' | 'Expired' | 'Not signed in';
  scope: string;
  hasSession?: boolean;
  hasMachineCredential?: boolean;
  tokens: HubAuthTokenStatus[];
  storePath: string;
  note?: string;
}

const UNKNOWN_SCOPE_LABEL = 'unknown (imported token)';

function toStatus(entry: ApiTokenMetadata): HubAuthTokenStatus {
  const scope = entry.scopes && entry.scopes.length > 0
    ? entry.scopes.join(', ')
    : UNKNOWN_SCOPE_LABEL;
  return {
    registryUrl: entry.gatewayUrl,
    ...(entry.name ? { name: entry.name } : {}),
    ...(entry.handle ? { handle: entry.handle } : {}),
    scope,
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

        const hasActiveToken = tokenStatuses.some((token) => !token.expired);
        const hasExpiredOnly = !hasActiveToken && tokenStatuses.length > 0;
        const authenticated = hasActiveToken
          || Boolean(hasSession)
          || Boolean(hasMachineCredential);

        const status: HubAuthStatusResult['status'] = authenticated
          ? 'Authenticated'
          : hasExpiredOnly
            ? 'Expired'
            : 'Not signed in';

        const note = authenticated
          ? undefined
          : 'Your Hub publisher account is separate from your Platform account (check `kb auth status`).';

        const scopeSummary = tokenStatuses.length > 0
          ? tokenStatuses.find((t) => !t.expired)?.scope ?? tokenStatuses[0]!.scope
          : UNKNOWN_SCOPE_LABEL;

        const result: HubAuthStatusResult = {
          ...(targetOrigin ? { registryUrl: targetOrigin } : {}),
          authenticated,
          status,
          scope: scopeSummary,
          ...(hasSession !== undefined ? { hasSession } : {}),
          ...(hasMachineCredential !== undefined ? { hasMachineCredential } : {}),
          tokens: tokenStatuses,
          storePath,
          ...(note ? { note } : {}),
        };

        if (!flags.json) {
          if (tokenStatuses.length === 0 && !hasSession && !hasMachineCredential) {
            const originArg = targetOrigin ?? '<url>';
            ctx.ui?.write?.(
              `Status: Not signed in\n`
              + `Token store: ${storePath}\n`
              + `Scope: none\n`
              + `Note: ${note}\n`
              + `Register: kb hub auth register --registry ${originArg} --handle <your-handle>\n`
              + `Sign in:  kb hub auth login --registry ${originArg} --handle <your-handle>\n`,
            );
          } else {
            for (const token of tokenStatuses) {
              ctx.ui?.write?.(
                `Registry: ${token.registryUrl}\n`
                + `Handle: ${token.handle ?? '(not set)'}\n`
                + `Scope: ${token.scope}\n`
                + `Token store: ${storePath}\n`
                + `Status: ${token.expired ? 'Expired' : 'Authenticated'}${token.name ? ` [${token.name}]` : ''}\n`,
              );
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
