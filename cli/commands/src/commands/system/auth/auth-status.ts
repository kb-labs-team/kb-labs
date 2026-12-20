/**
 * kb auth status — Show current Gateway authentication status.
 *
 * Reports machine credentials (~/.kb/credentials.json), human sessions
 * (~/.kb/session.json), and saved API token metadata (~/.kb/tokens.json)
 * without ever exposing raw token values.
 */

import { defineSystemCommand, type CommandResult } from '@kb-labs/shared-command-kit';
import { AuthSessionOwner, credentialMatchesGatewayOrigin, type ApiTokenMetadata } from '@kb-labs/sdk/gateway';

type StatusFlags = {
  'gateway-url': { type: 'string'; description: string };
  json: { type: 'boolean'; description: string };
};

type SessionStatus = {
  authenticated: boolean;
  path: string;
  gatewayUrl?: string;
  tokenExpired?: boolean;
  expiresAt?: string;
  email?: string;
};

type ApiTokenStatus = {
  gatewayUrl: string;
  name?: string;
  handle?: string;
  createdAt: string;
  expiresAt?: string;
  tokenExpired: boolean;
};

type StatusResult = CommandResult & {
  authenticated: boolean;
  gatewayUrl?: string;
  tokenExpired?: boolean;
  expiresAt?: string;
  minutesLeft?: number;
  sessions: SessionStatus[];
  tokens?: ApiTokenStatus[];
};

function toTokenStatus(entry: ApiTokenMetadata): ApiTokenStatus {
  return {
    gatewayUrl: entry.gatewayUrl,
    ...(entry.name ? { name: entry.name } : {}),
    ...(entry.handle ? { handle: entry.handle } : {}),
    createdAt: new Date(entry.createdAt).toISOString(),
    ...(entry.expiresAt !== undefined ? { expiresAt: new Date(entry.expiresAt).toISOString() } : {}),
    tokenExpired: entry.expiresAt !== undefined ? Date.now() >= entry.expiresAt : false,
  };
}

export const authStatus = defineSystemCommand<StatusFlags, StatusResult>({
  name: 'status',
  scope: 'platform',
  authProtection: 'public',
  jsonTest: { safeArgs: [] },
  description: 'Show Gateway authentication status',
  longDescription: 'Displays current machine credentials, human session status, and saved API token metadata (never printing raw token values). Use --gateway-url to inspect a single origin.',
  category: 'auth',
  examples: [
    'kb auth status',
    'kb auth status --gateway-url https://hub.example.com',
    'kb auth status --json',
  ],
  flags: {
    'gateway-url': { type: 'string', description: 'Show authentication status for this Gateway or Registry origin only' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    const filterUrl = flags['gateway-url'];
    const snapshot = await new AuthSessionOwner().inspect();
    const { sessionPath } = snapshot;

    const allMachines = snapshot.machines ?? (snapshot.machine ? [snapshot.machine] : []);
    const allTokens = snapshot.tokens ?? [];

    const filteredSessions = filterUrl
      ? snapshot.sessions.filter((session) => credentialMatchesGatewayOrigin(session.gatewayUrl, filterUrl))
      : snapshot.sessions;
    const filteredMachines = filterUrl
      ? allMachines.filter((machine) => credentialMatchesGatewayOrigin(machine.gatewayUrl, filterUrl))
      : allMachines;
    const filteredTokens = filterUrl
      ? allTokens.filter((token) => credentialMatchesGatewayOrigin(token.gatewayUrl, filterUrl))
      : allTokens;

    const credentials = filterUrl
      ? (filteredMachines[0] ?? null)
      : (snapshot.machine ?? null);

    const sessionStatuses: SessionStatus[] = filteredSessions.map((session) => ({
      authenticated: true,
      path: sessionPath,
      gatewayUrl: session.gatewayUrl,
      tokenExpired: Date.now() >= session.expiresAt - 60_000,
      expiresAt: new Date(session.expiresAt).toISOString(),
      email: session.email,
    }));

    const tokenStatuses: ApiTokenStatus[] = filteredTokens.map(toTokenStatus);
    const tokensField = filterUrl || tokenStatuses.length > 0 ? { tokens: tokenStatuses } : {};

    if (!credentials) {
      if (!flags.json) {
        if (filteredSessions.length > 0 || tokenStatuses.length > 0) {
          for (const session of sessionStatuses) {
            ctx.ui?.write?.(`Session (human): ${session.email ?? session.gatewayUrl} (${session.gatewayUrl})${session.tokenExpired ? ' — token expired (will auto-refresh)' : ''}\n`);
          }
          for (const token of tokenStatuses) {
            ctx.ui?.write?.(`API token: ${token.name ?? token.handle ?? token.gatewayUrl} (${token.gatewayUrl})${token.tokenExpired ? ' — expired' : ''}\n`);
          }
        } else {
          ctx.ui?.write?.(filterUrl
            ? `Not authenticated for ${filterUrl}. Run "kb auth login --gateway-url ${filterUrl}" or "kb hub auth login --registry ${filterUrl}".\n`
            : 'Not authenticated. Run "kb auth login" to configure Gateway connection.\n');
        }
      }
      return {
        authenticated: false,
        sessions: sessionStatuses.length ? sessionStatuses : [{ authenticated: false, path: sessionPath }],
        ...tokensField,
      };
    }

    const expired = filterUrl ? Date.now() >= credentials.expiresAt - 60_000 : snapshot.machineExpired;
    const expiresAt = new Date(credentials.expiresAt).toISOString();
    const timeLeft = credentials.expiresAt - Date.now();
    const minutesLeft = Math.max(0, Math.floor(timeLeft / 60000));

    if (!flags.json) {
      ctx.ui?.write?.(`Machine credentials: ${credentials.gatewayUrl}\n`);
      if (expired) {
        ctx.ui?.write?.('  Token: expired (will auto-refresh on next request)\n');
      } else {
        ctx.ui?.write?.(`  Token: valid (expires in ${minutesLeft} min)\n`);
      }
      for (const session of sessionStatuses) {
        ctx.ui?.write?.(`Session (human): ${session.email ?? session.gatewayUrl} (${session.gatewayUrl})\n`);
        ctx.ui?.write?.(`  Token: ${session.tokenExpired ? 'expired (will auto-refresh)' : 'valid'}\n`);
      }
      for (const token of tokenStatuses) {
        ctx.ui?.write?.(`API token: ${token.name ?? token.handle ?? token.gatewayUrl} (${token.gatewayUrl})${token.tokenExpired ? ' — expired' : ''}\n`);
      }
    }

    return {
      authenticated: true,
      gatewayUrl: credentials.gatewayUrl,
      tokenExpired: expired,
      expiresAt,
      minutesLeft,
      sessions: sessionStatuses,
      ...tokensField,
    };
  },
});
