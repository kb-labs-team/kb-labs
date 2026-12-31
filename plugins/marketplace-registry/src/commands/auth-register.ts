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
import { readSecretInput } from '../auth-prompts.js';
import {
  canonicalizeAuthorHandle,
  formatRecoveryCodesBlock,
  validateHubAuthResponse,
  validateLocalAuthorHandle,
  type ValidatedHubAuthPayload,
} from '../diagnostics.js';
import { registryPublicAuthPost, resolveRegistryTarget } from '../registry-http.js';

interface HubAuthRegisterFlags {
  registry?: string;
  handle?: string;
  'password-stdin'?: boolean;
  'recovery-codes-out'?: string;
  name?: string;
  json?: boolean;
}

export interface HubAuthRegisterResult {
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

export default defineCommand<unknown, CLIInput<HubAuthRegisterFlags>, HubAuthRegisterResult | undefined>({
  id: 'marketplace:auth:register',
  description: 'Register a public Hub publisher account (separate from your Platform account)',

  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: CLIInput<HubAuthRegisterFlags>,
    ): Promise<CommandResult<HubAuthRegisterResult | undefined>> {
      const { flags = {} } = input;

      let target: Awaited<ReturnType<typeof resolveRegistryTarget>>;
      try {
        target = await resolveRegistryTarget({ registryUrl: flags.registry, cwd: ctx.cwd });
      } catch (err) {
        return handleError(err, ctx.requestId);
      }

      const rawHandle = flags.handle ?? '';
      const handleErrorMsg = validateLocalAuthorHandle(rawHandle);
      if (handleErrorMsg) {
        return validationError(
          handleErrorMsg,
          `Run \`kb hub auth register --registry ${target.origin} --handle <your-handle>\`.`,
        );
      }
      const handle = canonicalizeAuthorHandle(rawHandle);

      const recoveryOutRaw = flags['recovery-codes-out']?.trim();
      if (flags.json && !recoveryOutRaw) {
        return validationError(
          'JSON mode requires --recovery-codes-out <path> so recovery codes are never emitted into JSON output.',
          `Pass \`--recovery-codes-out <path>\` (written with 0600 permissions) when running with \`--json\`.`,
        );
      }

      const passwordRes = await readSecretInput({
        label: 'Password',
        fromStdin: flags['password-stdin'],
        envValue: useEnv('KB_REGISTRY_NEW_PASSWORD'),
        stdinHint: `Pipe your password with \`--password-stdin\` or set KB_REGISTRY_NEW_PASSWORD before running \`kb hub auth register --registry ${target.origin} --handle ${handle}\`.`,
      });
      if (!passwordRes.ok) {
        return validationError(passwordRes.message, passwordRes.hint);
      }

      let validated: ValidatedHubAuthPayload;
      try {
        const body: Record<string, unknown> = { handle };
        body['password'] = passwordRes.value;
        if (flags.name?.trim()) { body['tokenName'] = flags.name.trim(); }
        const raw = await registryPublicAuthPost<unknown>(
          target.origin,
          '/auth/signup',
          body,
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
              `Account @${validated.handle} was created on ${target.origin}, but writing recovery codes to ${recoveryOutRaw} failed (${detail}).\n`
              + formatRecoveryCodesBlock(recoveryCodes),
            );
          }
          return handleError(
            new GatewayApiError(
              createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
                message: `Hub account @${validated.handle} was created on ${target.origin}, but writing recovery codes to ${recoveryOutRaw} failed.`,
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
        // P0.5 distributed persistence failure: server commit succeeded, local tokens.json write failed.
        // Never emit raw PAT; keep JSON mode secret-free when --recovery-codes-out was written.
        const detail = err instanceof Error ? err.message : String(err);
        if (!flags.json) {
          const recoverySection = recoveryCodesPath
            ? `\nRecovery codes were saved to ${recoveryCodesPath} (0600).\n`
            : formatRecoveryCodesBlock(recoveryCodes);
          ctx.ui?.write?.(
            `Account @${validated.handle} was created on ${target.origin}, but saving the token to ${storePath} failed (${detail}).\n`
            + recoverySection
            + `To sign in once local storage is writable, run:\n`
            + `  kb hub auth login --registry ${target.origin} --handle ${validated.handle}\n`
            + `Or recover access with one of the codes above:\n`
            + `  kb hub auth recover --registry ${target.origin} --handle ${validated.handle}\n`,
          );
        }
        return handleError(
          new GatewayApiError(
            createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
              message: `Hub account @${validated.handle} was created on ${target.origin}, but saving the scoped token to ${storePath} failed.`,
              hint: recoveryCodesPath
                ? `Recovery codes were saved to ${recoveryCodesPath}. Fix write permissions on ${storePath}, then run \`kb hub auth login --registry ${target.origin} --handle ${validated.handle}\`.`
                : `Save the 8 recovery codes printed above, fix write permissions on ${storePath}, then run \`kb hub auth login --registry ${target.origin} --handle ${validated.handle}\`.`,
            }),
          ),
          ctx.requestId,
        );
      }

      const result: HubAuthRegisterResult = {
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
        ctx.ui?.success?.(`Registered Hub publisher @${validated.handle} on ${target.origin}`, {
          summary: {
            Registry: target.origin,
            Handle: validated.handle,
            Scope: validated.scopes.join(', '),
            Store: storePath,
            ...(recoveryCodesPath ? { 'Recovery codes': `${recoveryCodesPath} (0600)` } : {}),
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
