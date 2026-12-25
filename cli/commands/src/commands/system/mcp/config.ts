import { defineSystemCommand, throwSystemCommandError,
  type CommandResult,
} from "@kb-labs/shared-command-kit";
import { getContextCwd } from "@kb-labs/shared-cli-ui";
import {
  projectErrorEnvelope,
} from "@kb-labs/core-project-registry";
import { resolveProjectRoot } from "@kb-labs/core-workspace";
import { failWithEnvelope } from "../project/project-support";
import { resolveActiveGateway } from '@kb-labs/cli-runtime/gateway';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';
import {
  EXTERNAL_MCP_CLIENTS,
  isExternalMcpClient,
  renderExternalMcpSetup,
  renderMcpClientConfig,
  type ExternalMcpClient,
  type ExternalMcpSetup,
} from './render-config';

export {
  EXTERNAL_MCP_CLIENTS,
  renderExternalMcpSetup,
  renderMcpClientConfig,
  type ExternalMcpClient,
  type ExternalMcpSetup,
};

type ConfigFlags = {
  json: { type: "boolean"; description?: string };
  'no-auth': { type: "boolean"; description?: string };
};

function effectiveConfig(): Record<string, unknown> {
  return (
    (
      globalThis as typeof globalThis & {
        __KB_EFFECTIVE_CONFIG__?: Record<string, unknown>;
      }
    ).__KB_EFFECTIVE_CONFIG__ ?? {}
  );
}

export const mcpConfig = defineSystemCommand<ConfigFlags, CommandResult>({
  name: "config",
  scope: 'project',
  jsonTest: { safeArgs: ["claude"] },
  description: "Print MCP client configuration for the current project",
  longDescription:
    "Prints a ready-to-copy HTTP MCP configuration and setup command for Claude Code, Codex CLI, Gemini CLI, Antigravity (AGY), or Cursor. Emits KB_MCP_TOKEN Authorization references by default in both local and secured modes; pass --no-auth only when localMcpAuth is configured as optional.",
  category: "mcp",
  examples: [
    "kb mcp config claude",
    "kb mcp config codex",
    "kb mcp config gemini",
    "kb mcp config agy",
    "kb mcp config cursor",
  ],
  flags: {
    json: { type: "boolean", description: "Output machine-readable JSON" },
    'no-auth': { type: "boolean", description: "Omit Authorization header (only valid with localMcpAuth: 'optional')" },
  },
  analytics: {
    command: "mcp.config",
    startEvent: "MCP_CONFIG_STARTED",
    finishEvent: "MCP_CONFIG_FINISHED",
  },
  async handler(ctx, argv, flags) {
    const json = Boolean(flags.json);
    const client = argv[0];
    if (!isExternalMcpClient(client)) {
      const message = "Choose a client: claude, codex, gemini, agy, or cursor.";
      throwSystemCommandError(message, "Run `kb mcp config --help` to review valid inputs and recovery steps, then retry.");
    }
    try {
      const cwd = getContextCwd(ctx);
      const { projectId } = await resolveProjectRoot({ cwd, env: process.env });
      const effective = effectiveConfig();
      const config = (
        effective.data && typeof effective.data === "object"
          ? effective.data
          : effective
      ) as Record<string, unknown>;
      const gateway = config.gateway as Record<string, unknown> | undefined;
      const host = config.host as Record<string, unknown> | undefined;
      const access = gateway?.access as Record<string, unknown> | undefined;
      const gatewayAuth = gateway?.auth as Record<string, unknown> | undefined;
      const isSecured =
        host?.auth === "on" ||
        access?.mode === "secured" ||
        gatewayAuth?.enabled === true;
      const localMcpAuth = access?.localMcpAuth;
      if (flags["no-auth"] && (isSecured || localMcpAuth !== "optional")) {
        throwSystemCommandError(
          "--no-auth is only permitted in local mode when gateway.access.localMcpAuth is set to 'optional'.",
          "Remove --no-auth and provide KB_MCP_TOKEN, or explicitly set gateway.access.localMcpAuth to 'optional' in local mode.",
        );
      }
      const requireAuth = isSecured || (!flags["no-auth"] && localMcpAuth !== "optional");
      const gatewayTarget = await resolveActiveGateway({ cwd, env: process.env, configuredGatewayPort: gateway?.port !== undefined ? String(gateway.port) : undefined });
      const origin = gatewayTarget.gatewayUrl;
      const url = `${origin}${projectServicePath(projectId, "mcp")}`;
      const setup = renderExternalMcpSetup(client, url, requireAuth);
      const body = {
        client: setup.client,
        label: setup.label,
        projectId,
        url,
        auth: setup.auth,
        configPathHint: setup.configPathHint,
        config: setup.config,
        ...(setup.command ? { command: setup.command } : {}),
      };
      if (!json) {
        ctx.ui?.write(`${setup.configPathHint}:\n${setup.config}\n`);
        if (setup.command) {
          ctx.ui?.write(`\nCLI shortcut:\n${setup.command}\n`);
        }
        if (requireAuth) {
          ctx.ui?.write(
            "\nSet KB_MCP_TOKEN to a gateway-issued API token (`kb auth tokens --project " + projectId + " --role viewer --purpose mcp`) before starting the client.\n",
          );
        }
      }
      return body;
    } catch (error) {
      return failWithEnvelope(projectErrorEnvelope(error));
    }
  },
});
