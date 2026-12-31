import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  createErrorEnvelope,
  defineCommand,
  handleError,
  useEnv,
  validationError,
  type CLIInput,
  type CommandResult,
  type PluginCommandContextV3,
} from '@kb-labs/sdk';
import { GatewayApiError, saveToken, tokensFilePath } from '@kb-labs/sdk/gateway';
import { readRecoveryInputs } from '../auth-prompts.js';
import {
  canonicalizeAuthorHandle,
  formatRecoveryCodesBlock,
  validateHubAuthResponse,
  validateLocalAuthorHandle,
  type ValidatedHubAuthPayload,
} from '../diagnostics.js';
import { registryPublicAuthPost, resolveRegistryHandle, resolveRegistryTarget } from '../registry-http.js';

interface HubAuthRecoverFlags {
  registry?: string;
  handle?: string;
  'code-stdin'?: boolean;
  'password-stdin'?: boolean;
  'recovery-codes-out'?: string;
  name?: string;
  json?: boolean;
}

export interface HubAuthRecoverResult {
  registryUrl: string;
  userId: string;
  handle: string;
  tokenId: string;
  scopes: string[];
  expiresAt?: string;
  storePath: string;
  recoveryCodesPath?: string;
}

async function writeRecoveryCodesFile(outPath: string, codes: readonly string[]): Promise<string> {
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(resolved)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    await fs.writeFile(tmpPath, `${codes.join('\n')}\n`, { flag: 'wx', mode: 0o600, encoding: 'utf-8' });
    await fs.chmod(tmpPath, 0o600);
    await fs.rename(tmpPath, resolved);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
  return resolved;
}

export default defineCommand<unknown, CLIInput<HubAuthRecoverFlags>, HubAuthRecoverResult | undefined>({
  id: 'marketplace:auth:recover',
  description: 'Recover a Hub publisher account using a single-use recovery code',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<HubAuthRecoverFlags>,
    ): Promise<CommandResult<HubAuthRecoverResult | undefined>> {
      const { flags = {} } = input;

      let target: Awaited<ReturnType<typeof resolveRegistryTarget>>;
      try {
        target = await resolveRegistryTarget({ registryUrl: flags.registry, cwd: ctx.cwd });
      } catch (err) {
        return handleError(err, ctx.requestId);
      }

      let rawHandle = flags.handle?.trim();
      if (!rawHandle) {
        try {
          rawHandle = await resolveRegistryHandle({ registryUrl: target.origin, cwd: ctx.cwd });
        } catch {
          return validationError(
            'Author handle is required for recovery.',
            `Run \`kb hub auth recover --registry ${target.origin} --handle <your-handle>\`.`,
          );
        }
      }

      const handleErr = validateLocalAuthorHandle(rawHandle);
      if (handleErr) {
        return validationError(handleErr);
      }
      const handle = canonicalizeAuthorHandle(rawHandle);

      const recoveryOutRaw = flags['recovery-codes-out']?.trim();
      if (flags.json && !recoveryOutRaw) {
        return validationError(
          'JSON mode requires --recovery-codes-out <path> so new recovery codes are never emitted into JSON output.',
          `Pass \`--recovery-codes-out <path>\` (written with 0600 permissions) when running with \`--json\`.`,
        );
      }

      const creds = await readRecoveryInputs({
        codeFromStdin: flags['code-stdin'],
        passwordFromStdin: flags['password-stdin'],
        envCode: useEnv('KB_REGISTRY_RECOVERY_CODE'),
        envPassword: useEnv('KB_REGISTRY_NEW_PASSWORD'),
      });
      if (!creds.ok) {
        return validationError(creds.message, creds.hint);
      }

      let validated: ValidatedHubAuthPayload;
      try {
        const raw = await registryPublicAuthPost<unknown>(
          target.origin,
          '/auth/recover/code',
          {
            handle,
            code: creds.code,
            newPassword: creds.newPassword,
            ...(flags.name?.trim() ? { tokenName: flags.name.trim() } : {}),
          },
          { handle },
        );
        validated = validateHubAuthResponse(target.origin, handle, raw, {
          requireRecoveryCodes: true,
        });
      } catch (err) {
        return handleError(err, ctx.requestId);
      }

      const recoveryCodes = validated.recoveryCodes!;
      let recoveryCodesPath: string | undefined;
      if (recoveryOutRaw) {
        try {
          recoveryCodesPath = await writeRecoveryCodesFile(
            path.isAbsolute(recoveryOutRaw) ? recoveryOutRaw : path.resolve(ctx.cwd, recoveryOutRaw),
            recoveryCodes,
          );
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          if (!flags.json) {
            ctx.ui?.write?.(
              `Account @${validated.handle} was recovered on ${target.origin}, but writing new recovery codes to ${recoveryOutRaw} failed (${detail}).\n`
              + formatRecoveryCodesBlock(recoveryCodes),
            );
          }
          return handleError(
            new GatewayApiError(
              createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
                message: `Hub account @${validated.handle} was recovered on ${target.origin}, but writing new recovery codes to ${recoveryOutRaw} failed.`,
                hint: `Fix write permissions for ${recoveryOutRaw} or sign in with \`kb hub auth login --registry ${target.origin} --handle ${validated.handle}\`.`,
              }),
            ),
            ctx.requestId,
          );
        }
      }

      const storePath = tokensFilePath();
      try {
        await saveToken({
          gatewayUrl: target.origin,
          token: validated.token,
          handle: validated.handle,
          scopes: validated.scopes,
          ...(flags.name?.trim() ? { name: flags.name.trim() } : {}),
          createdAt: Date.now(),
          ...(validated.expiresAt !== undefined ? { expiresAt: validated.expiresAt } : {}),
        });
      } catch (err) {
        // P0.5 distributed persistence failure: server atomically rotated credentials and
        // revoked all old tokens/codes, but writing local tokens.json failed.
        // Never emit raw PAT; keep JSON mode secret-free when --recovery-codes-out was written.
        const detail = err instanceof Error ? err.message : String(err);
        if (!flags.json) {
          const recoverySection = recoveryCodesPath
            ? `\nNew recovery codes were saved to ${recoveryCodesPath} (0600).\n`
            : formatRecoveryCodesBlock(recoveryCodes);
          ctx.ui?.write?.(
            `Account @${validated.handle} was recovered on ${target.origin} (all prior sessions, tokens, and old recovery codes were revoked), `
            + `but saving the new token to ${storePath} failed (${detail}).\n`
            + recoverySection
            + `To sign in once local storage is writable, run:\n`
            + `  kb hub auth login --registry ${target.origin} --handle ${validated.handle}\n`
            + `Or recover again with one of the NEW codes above:\n`
            + `  kb hub auth recover --registry ${target.origin} --handle ${validated.handle}\n`,
          );
        }
        return handleError(
          new GatewayApiError(
            createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
              message: `Hub account @${validated.handle} was recovered on ${target.origin}, but saving the new scoped token to ${storePath} failed.`,
              hint: recoveryCodesPath
                ? `New recovery codes were saved to ${recoveryCodesPath}. Fix write permissions on ${storePath}, then run \`kb hub auth login --registry ${target.origin} --handle ${validated.handle}\`.`
                : `Save the 8 NEW recovery codes printed above, fix write permissions on ${storePath}, then run \`kb hub auth login --registry ${target.origin} --handle ${validated.handle}\`.`,
            }),
          ),
          ctx.requestId,
        );
      }

      const result: HubAuthRecoverResult = {
        registryUrl: target.origin,
        userId: validated.userId,
        handle: validated.handle,
        tokenId: validated.tokenId,
        scopes: validated.scopes,
        ...(validated.expiresAt !== undefined ? { expiresAt: new Date(validated.expiresAt).toISOString() } : {}),
        storePath,
        ...(recoveryCodesPath ? { recoveryCodesPath } : {}),
      };

      if (!flags.json) {
        ctx.ui?.success?.(`Recovered Hub publisher @${validated.handle} on ${target.origin}`, {
          summary: {
            Registry: target.origin,
            Handle: validated.handle,
            Scope: validated.scopes.join(', '),
            Store: storePath,
            ...(recoveryCodesPath ? { 'Recovery codes': `${recoveryCodesPath} (0600)` } : {}),
            Revoked: 'All prior Hub sessions, PATs, and old recovery codes',
            Status: 'Authenticated',
          },
        });
        if (!recoveryCodesPath) {
          ctx.ui?.write?.(formatRecoveryCodesBlock(recoveryCodes));
        }
      }

      return result;
    },
  },
});
