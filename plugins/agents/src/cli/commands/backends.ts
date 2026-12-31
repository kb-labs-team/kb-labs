/**
 * CLI commands for inspecting and verifying execution backends (`S-475.5`, `S-475.6`, `S-485.6`).
 */

import { defineCommand, useConfig, type CommandResult, type PluginCommandContextV3 } from '@kb-labs/sdk';
import type { AgentsPluginConfig } from '../../contracts/index.js';
import { isAgentBackendId } from '../../backends/types.js';
import { listAvailableBackends } from '../../backends/registry.js';
import { verifyCliBackend } from '../../backends/verify.js';
import { assertHumanOperator, isSecuredMode } from '../../rest/handlers/operator-gate.js';

export const backendsListCommand = defineCommand({
  id: 'agent:backends:list',
  description: 'List available agent execution backends',
  handler: {
    async execute(ctx: PluginCommandContextV3, input: { json?: boolean }): Promise<CommandResult<unknown>> {
      const flags = ((input as { flags?: { json?: boolean } }).flags ?? input);
      const config = await useConfig<AgentsPluginConfig>();
      const securedMode = isSecuredMode(ctx);
      const backends = listAvailableBackends({
        securedMode,
        config: config?.backends,
      });
      const payload = { securedMode, backends };
      if (!flags.json) {
        for (const backend of backends) {
          const state = !backend.implemented
            ? 'planned'
            : backend.available && backend.enabled
              ? 'detected'
              : 'unavailable';
          ctx.ui.write(`${backend.id}\t${backend.label}\t${state}\n`);
        }
      }
      return payload;
    },
  },
});

export const backendsVerifyCommand = defineCommand({
  id: 'agent:backends:verify',
  description: 'Explicitly verify a local CLI execution backend',
  handler: {
    async execute(
      ctx: PluginCommandContextV3,
      input: { id?: string; backend?: string; json?: boolean },
    ): Promise<CommandResult<unknown>> {
      const flags = ((input as { flags?: { id?: string; backend?: string; json?: boolean } }).flags ?? input);
      const securedMode = isSecuredMode(ctx);
      if (securedMode) {
        return {
          ok: false,
          error: {
            code: 'KB_AUTH_FORBIDDEN',
            message: 'Local CLI backend verification is disabled in secured mode.',
            hint: 'Use the native KB Labs runner in secured mode.',
          },
        };
      }
      try {
        assertHumanOperator(ctx);
      } catch (err) {
        return {
          ok: false,
          error: {
            code: 'KB_AUTH_FORBIDDEN',
            message: err instanceof Error ? err.message : 'Human operator session required.',
            hint: 'Run verification from a local human session rather than a delegated token.',
          },
        };
      }
      const backendId = flags.id ?? flags.backend;
      if (!isAgentBackendId(backendId)) {
        return {
          ok: false,
          error: {
            code: 'KB_RUNTIME_INPUT_INVALID',
            message: `Invalid backend "${String(backendId ?? '')}".`,
            hint: 'Use `kb agent backends verify --id codex` or `--id native`.',
          },
        };
      }
      const config = await useConfig<AgentsPluginConfig>();
      const result = await verifyCliBackend({
        backendId,
        config: config?.backends,
      });
      if (!flags.json) {
        ctx.ui.write(`${result.backendId}: ${result.status}${result.message ? ` — ${result.message}` : ''}\n`);
        if (result.loginCommand && result.status === 'needs_login') {
          ctx.ui.write(`Run: ${result.loginCommand}\n`);
        }
      }
      return result;
    },
  },
});

export default backendsListCommand;
