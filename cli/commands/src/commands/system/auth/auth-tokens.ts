import { defineSystemCommand, throwSystemCataloguedError, throwSystemCommandError, type CommandResult } from '@kb-labs/shared-command-kit';
import { gatewayApiFetch, readGatewaySuccessData } from '@kb-labs/sdk/gateway';
import { resolveActiveGateway } from '@kb-labs/cli-runtime/gateway';
import type { ErrorEnvelope } from '@kb-labs/core-platform';
import { getContextCwd } from '@kb-labs/shared-cli-ui';

function errorEnvelope(error: unknown): ErrorEnvelope | null {
  if (typeof error !== 'object' || error === null || !('envelope' in error)) { return null; }
  const envelope = error.envelope;
  return typeof envelope === 'object' && envelope !== null && 'code' in envelope && 'message' in envelope
    ? envelope as ErrorEnvelope
    : null;
}

type TokenFlags = {
  'gateway-url': { type: 'string'; description: string };
  name: { type: 'string'; description: string };
  revoke: { type: 'string'; description: string };
  'expires-in-days': { type: 'string'; description: string };
  project: { type: 'string'; description: string };
  role: { type: 'string'; description: string };
  profile: { type: 'string'; description: string };
  permissions: { type: 'string'; description: string };
  purpose: { type: 'string'; description: string };
  json: { type: 'boolean'; description: string };
};

const VALID_PURPOSES = new Set(['ci', 'mcp', 'agent', 'cli']);

function parseCsvFlag(raw: string | undefined): string[] | undefined {
  if (raw === undefined) { return undefined; }
  const trimmed = raw.trim();
  if (!trimmed) { return []; }
  return [...new Set(trimmed.split(',').map((item) => item.trim()).filter(Boolean))];
}

function normalizeGatewayFlag(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Invalid --gateway-url protocol: ${url.protocol}. Expected http: or https:.`);
  }
  return url.origin;
}

export interface TokenRecord {
  tokenId: string;
  name: string;
  issuedAt: number;
  expiresAt?: number;
  revokedAt?: number;
  allowedProjectIds?: string[] | null;
  allowedPermissions?: string[] | null;
  profileId?: string;
  purpose?: 'ci' | 'mcp' | 'agent' | 'cli';
}

function formatTokenLine(token: TokenRecord): string {
  const expiry = token.expiresAt ? `expires ${new Date(token.expiresAt).toISOString()}` : 'no expiry';
  const tags: string[] = [];
  if (token.profileId) { tags.push(`profile=${token.profileId}`); }
  if (token.purpose) { tags.push(`purpose=${token.purpose}`); }
  if (token.allowedProjectIds?.length) { tags.push(`projects=${token.allowedProjectIds.join(',')}`); }
  if (token.allowedPermissions) { tags.push(`perms=${token.allowedPermissions.length}`); }
  if (token.revokedAt) { tags.push('revoked'); }
  return `${token.tokenId}  ${token.name}  ${expiry}${tags.length ? `  [${tags.join(' ')}]` : ''}`;
}

export const authTokens = defineSystemCommand<TokenFlags, CommandResult & { tokens?: TokenRecord[]; token?: string; tokenRecord?: TokenRecord; revoked?: string }>({
  name: 'tokens',
  scope: 'platform',
  jsonTest: { noSafeValidPath: "This command exposes stored authentication tokens." },
  description: 'List, create, or revoke your API tokens',
  longDescription: 'API tokens are personal credentials for agents and CI. Scope them with explicit --project, --role <roleId> (or --profile all|role:<id>), or --permissions flags and an optional --purpose tag (ci, mcp, agent, cli). Set an optional expiry from 1 to 365 days.',
  category: 'auth',
  examples: [
    'kb auth tokens',
    'kb auth tokens --gateway-url https://hub.example.com',
    'kb auth tokens --name "nightly CI" --project proj-a --role developer --purpose ci',
    'kb auth tokens --name "mcp viewer" --project proj-a --role viewer --purpose mcp --expires-in-days 30',
    'kb auth tokens --revoke <token-id>',
  ],
  flags: {
    'gateway-url': { type: 'string', description: 'Target a specific Gateway or Registry origin instead of the active platform Gateway' },
    name: { type: 'string', description: 'Create a token with this name; its secret is shown once' },
    revoke: { type: 'string', description: 'Revoke one of your tokens by token ID' },
    'expires-in-days': { type: 'string', description: 'Expire this token after 1 to 365 days (default: never)' },
    project: { type: 'string', description: 'Restrict token to comma-separated project ID(s) (never inferred from cwd)' },
    role: { type: 'string', description: 'Snapshot permissions from a non-wildcard role ID (shorthand for --profile role:<id>)' },
    profile: { type: 'string', description: 'Scope profile: all or role:<roleId>' },
    permissions: { type: 'string', description: 'Comma-separated explicit permission IDs (mutually exclusive with --role/--profile)' },
    purpose: { type: 'string', description: 'Informational purpose tag: ci, mcp, agent, or cli' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    const fail = (error: string) => {
      throwSystemCommandError(error, 'Run `kb auth tokens --help` to review valid inputs and recovery steps, then retry.');
    };
    let request: (path: string, method?: string, body?: Record<string, unknown>) => Promise<Response>;
    const showGatewayError = (error: unknown) => {
      const envelope = errorEnvelope(error);
      if (envelope) {
        throwSystemCataloguedError(envelope);
      }
      return fail(error instanceof Error ? error.message : String(error));
    };
    try {
      const gateway = flags['gateway-url']
        ? { gatewayUrl: normalizeGatewayFlag(flags['gateway-url']) }
        : await resolveActiveGateway({ cwd: getContextCwd(ctx), env: process.env });
      request = async (path, method = 'GET', body) => gatewayApiFetch(`${gateway.gatewayUrl}${path}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        ...(body ? { body: JSON.stringify(body) } : {}),
      }, gateway);
      if (flags.revoke) {
        const response = await request(`/auth/tokens/${encodeURIComponent(flags.revoke)}/revoke`, 'POST');
        if (!flags.json) { ctx.ui?.write?.(`Revoked API token ${flags.revoke}.\n`); }
        return {  revoked: flags.revoke };
      }
      if (flags.name) {
        const expiresFlag = flags['expires-in-days'];
        const days = expiresFlag === undefined ? undefined : Number(expiresFlag);
        if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 365)) {
          return fail('Expiry must be a whole number from 1 to 365 days. Retry `kb auth tokens --name <name> --expires-in-days 90`.');
        }
        const effectiveProfile =
          flags.profile !== undefined
            ? flags.profile.trim()
            : flags.role !== undefined
              ? `role:${flags.role.trim()}`
              : undefined;
        if (flags.profile !== undefined && flags.role !== undefined) {
          return fail('Provide either --profile or --role, not both.');
        }
        if (effectiveProfile !== undefined && flags.permissions !== undefined) {
          return fail('Provide either --role/--profile or --permissions, not both.');
        }
        if (flags.purpose !== undefined && !VALID_PURPOSES.has(flags.purpose)) {
          return fail('Purpose must be one of: ci, mcp, agent, cli.');
        }
        const allowedProjectIds = parseCsvFlag(flags.project);
        const allowedPermissions = parseCsvFlag(flags.permissions);
        const response = await request('/auth/tokens', 'POST', {
          name: flags.name,
          ...(days === undefined ? {} : { expiresInDays: days }),
          ...(allowedProjectIds !== undefined ? { allowedProjectIds } : {}),
          ...(effectiveProfile !== undefined ? { profile: effectiveProfile } : {}),
          ...(allowedPermissions !== undefined ? { allowedPermissions } : {}),
          ...(flags.purpose !== undefined ? { purpose: flags.purpose } : {}),
        });
        const result = await readGatewaySuccessData<{ token: string; tokenRecord: TokenRecord }>(response, {
          operation: 'API token creation', gatewayUrl: gateway.gatewayUrl,
        });
        if (!flags.json) { ctx.ui?.write?.(`Token ${result.tokenRecord.name}${result.tokenRecord.expiresAt ? ` (expires ${new Date(result.tokenRecord.expiresAt).toISOString()})` : ' (no expiry)'}:\n${result.token}\n`); }
        return {  token: result.token, tokenRecord: result.tokenRecord };
      }
      const response = await request('/auth/tokens');
      const result = await readGatewaySuccessData<{ tokens: TokenRecord[] }>(response, {
        operation: 'API token listing', gatewayUrl: gateway.gatewayUrl,
      });
      if (!flags.json && result.tokens.length === 0) {ctx.ui?.write?.('No API tokens. Create one with `kb auth tokens --name "nightly CI"`.\n');}
      else if (!flags.json) {ctx.ui?.write?.(result.tokens.map(formatTokenLine).join('\n') + '\n');}
      return {  tokens: result.tokens };
    } catch (error) {
      return showGatewayError(error);
    }
  },
});
