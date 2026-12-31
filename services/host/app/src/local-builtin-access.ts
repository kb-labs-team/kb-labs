import type { McpServerConfig } from "@kb-labs/core-config";
import type { AuthenticatedPrincipal } from "@kb-labs/core-contracts";
import type { UserAuthServerDeps } from "@kb-labs/gateway-app";
import { computeMcpServerFingerprint } from "./mcp-oauth-service.js";
import type { McpTokenVault, McpOAuthGrantIdentity } from "./mcp-token-vault.js";

// Separate credential namespace. A colon cannot occur in a configured server ID.
function identity(projectId: string): McpOAuthGrantIdentity {
  return {
    scope: "project", projectId, serverId: "builtin:kb-labs",
    tenantId: "local", userId: "local-admin", grantKind: "per-user",
  };
}

export class LocalBuiltinAccess {
  constructor(
    private readonly vault: McpTokenVault,
    private readonly gatewayOrigin: () => string,
    private readonly projectServers: (projectId: string) => Promise<readonly McpServerConfig[]>,
    private readonly revoke: (tokenId: string) => Promise<void>,
  ) {}

  private matches(projectId: string, server: McpServerConfig): boolean {
    const origin = new URL(this.gatewayOrigin());
    return ["127.0.0.1", "[::1]", "localhost"].includes(origin.hostname)
      && server.id === "kb-labs" && server.transport === "http" && server.enabled
      && server.url === origin.origin + "/api/v1/projects/" + encodeURIComponent(projectId) + "/mcp"
      && (!server.auth || server.auth.type === "none") && !server.headerRefs && !server.envRefs && !server.command && !server.args;
  }

  readonly bind: NonNullable<UserAuthServerDeps["bindBuiltinMcp"]> = async input => {
    const key = identity(input.projectId);
    await this.vault.withRefreshLock(key, async () => {
      const server = (await this.projectServers(input.projectId)).find(s => this.matches(input.projectId, s));
      if (!server?.url) { throw new Error("Enable the local built-in MCP endpoint first."); }
      const issuer = new URL(server.url).origin;
      const previous = await this.vault.getGrant(key);
      if (previous?.secret.builtinTokenId) { await this.revoke(previous.secret.builtinTokenId); }
      await this.vault.putGrant({
        identity: key, issuer, resource: server.url,
        configFingerprint: computeMcpServerFingerprint(server),
        secret: {
          clientId: server.id, tokenEndpoint: issuer + "/auth/tokens",
          builtinTokenId: input.tokenId, accessToken: input.token, expiresAt: input.expiresAt,
        },
      });
    });
  };

  async token(principal: AuthenticatedPrincipal, projectId: string, target: McpServerConfig): Promise<string | null> {
    if (principal.kind !== "local" || principal.tenantId !== "local" || principal.userId !== "local-admin"
      || !this.matches(projectId, target)) { return null; }
    const saved = (await this.projectServers(projectId)).find(s => this.matches(projectId, s));
    if (!saved || saved.url !== target.url) { return null; }
    const grant = await this.vault.getGrant(identity(projectId));
    if (!grant?.secret.builtinTokenId || grant.resource !== target.url
      || grant.configFingerprint !== computeMcpServerFingerprint(saved)
      || !grant.secret.expiresAt || grant.secret.expiresAt <= Date.now()) { return null; }
    // The target Gateway checks revocation, project binding and current authorization on every RPC.
    return grant.secret.accessToken;
  }

  async disconnect(projectId: string): Promise<void> {
    const key = identity(projectId);
    await this.vault.withRefreshLock(key, async () => {
      const { grant } = await this.vault.deleteGrant(key);
      if (grant?.secret.builtinTokenId) { await this.revoke(grant.secret.builtinTokenId); }
    });
  }
}
