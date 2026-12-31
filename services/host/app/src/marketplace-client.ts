import { forwardedIdentityHeaders, type AuthContext } from "@kb-labs/gateway-contracts";

/**
 * @module @kb-labs/host-app/marketplace-client
 *
 * Thin HTTP client to the marketplace module the host co-locates in the same
 * process (ADR-0043: `INTERNAL_MODULES` in `host.ts`). It calls the exact
 * same REST surface as `kb marketplace plugins list|enable|disable`
 * (`services/marketplace/api/src/routes/packages.ts`,
 * `cli/commands/src/commands/system/marketplace/commands/plugins/*`) — the single source of
 * truth for `.kb/marketplace.lock` state — so `/api/v1/plugins` and the CLI
 * never disagree about what "enabled" means. Reached on the host's internal
 * loopback address (never through the gateway): no auth token needed, this
 * call never leaves the process boundary.
 */

export interface MarketplaceAdapterConfigHint {
  key: string;
  env?: string;
  required?: boolean;
  secret?: boolean;
  description?: string;
}

export interface MarketplaceAdapterMeta {
  implements?: string[];
  type?: string;
  capabilities?: Record<string, unknown>;
  activeSlots?: string[];
  configHints?: MarketplaceAdapterConfigHint[];
}

export interface MarketplacePackageEntry {
  link?: string;
  id: string;
  version: string;
  source: string;
  marketplaceSource?: string;
  integrity?: string;
  pinRevision?: string;
  link?: string;
  resolvedPath?: string;
  trust?: string;
  signatureStatus?: string;
  artifactSha256?: string;
  trustApprovalRequired?: boolean;
  trustReason?: string;
  primaryKind: string;
  provides: string[];
  enabled: boolean;
  scope: "platform" | "project";
  displayName?: string;
  description?: string;
  author?: string;
  license?: string;
  adapterMeta?: MarketplaceAdapterMeta;
}

export interface ListPackagesParams {
  kind?: string;
  scope: "platform" | "project" | "all";
  projectRoot?: string;
}

export interface PermissionApprovalPayload {
  approved: boolean;
  permissionsFingerprint: string;
  targetDigest?: string;
  canonicalId?: string;
  scope?: string;
  projectId?: string;
}

export interface SetEnabledParams {
  packageId: string;
  scope: "platform" | "project";
  projectId?: string;
  projectRoot?: string;
}

export interface InstallPackagesParams {
  specs: string[];
  scope: "platform" | "project";
  projectId?: string;
  projectRoot?: string;
  currentPermissions?: unknown;
  nextPermissions?: unknown;
  permissionApproval?: PermissionApprovalPayload;
}

export interface UninstallPackagesParams {
  packageIds: string[];
  scope: "platform" | "project";
  projectId?: string;
  projectRoot?: string;
}

export interface UpdatePackagesParams {
  packageIds?: string[];
  scope: "platform" | "project";
  projectId?: string;
  projectRoot?: string;
}

export interface InstallRegistryPackageParams {
  spec: string;
  scope: "project";
  projectId?: string;
  projectRoot: string;
  allowDowngrade?: boolean;
  replaceLink?: boolean;
  expectedCurrentVersion?: string;
  expectedPinRevision?: string;
  currentPermissions?: unknown;
  nextPermissions?: unknown;
  permissionApproval?: PermissionApprovalPayload;
}

export interface LinkPackageParams {
  path: string;
  scope: "platform" | "project";
  projectId?: string;
  projectRoot?: string;
  external?: boolean;
}

export interface PlanPackageParams {
  canonicalId: string;
  kind?: string;
  scope: "platform" | "project";
  projectId?: string;
  projectRoot?: string;
  source?: string;
  targetVersion?: string;
  targetDigest?: string;
  currentPermissions?: unknown;
  nextPermissions?: unknown;
}

/** Thrown when the marketplace responds with a non-2xx status. */
export class MarketplaceClientError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Marketplace request failed (${status}): ${body}`);
    this.name = "MarketplaceClientError";
  }
}

export class MarketplaceClient {
  constructor(
    private readonly baseUrl: string,
    private readonly internalSecret?: string,
  ) {}

  private endpoint(path: string): URL {
    return new URL(`/api/v1/marketplace${path}`, this.baseUrl);
  }

  async listPackages(
    params: ListPackagesParams,
    auth?: AuthContext,
  ): Promise<{ entries: MarketplacePackageEntry[]; total: number }> {
    const url = this.endpoint("/packages");
    if (params.kind) {
      url.searchParams.set("kind", params.kind);
    }
    url.searchParams.set("scope", params.scope);
    if (params.projectRoot) {
      url.searchParams.set("projectRoot", params.projectRoot);
    }
    return this.request<{ entries: MarketplacePackageEntry[]; total: number }>(
      url,
      {
        method: "GET",
        headers: forwardedIdentityHeaders(auth, this.internalSecret),
      },
    );
  }

  async setEnabled(params: SetEnabledParams, enabled: boolean, auth?: AuthContext): Promise<void> {
    const url = this.endpoint(`/packages/${enabled ? "enable" : "disable"}`);
    await this.request<unknown>(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...forwardedIdentityHeaders(auth, this.internalSecret),
      },
      body: JSON.stringify({
        packageId: params.packageId,
        scope: params.scope,
        ...(params.projectId ? { projectId: params.projectId } : {}),
        ...(params.projectRoot ? { projectRoot: params.projectRoot } : {}),
      }),
    });
  }

  async installPackages(params: InstallPackagesParams, auth?: AuthContext): Promise<unknown> {
    const url = this.endpoint("/packages/install");
    return this.request<unknown>(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...forwardedIdentityHeaders(auth, this.internalSecret),
      },
      body: JSON.stringify(params),
    });
  }

  async installRegistryPackage(
    params: InstallRegistryPackageParams,
    auth?: AuthContext,
  ): Promise<unknown> {
    const url = this.endpoint("/packages/registry/install");
    return this.request<unknown>(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...forwardedIdentityHeaders(auth, this.internalSecret),
      },
      body: JSON.stringify(params),
    });
  }

  async uninstallPackages(params: UninstallPackagesParams, auth?: AuthContext): Promise<void> {
    const url = this.endpoint("/packages/uninstall");
    await this.request<unknown>(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...forwardedIdentityHeaders(auth, this.internalSecret),
      },
      body: JSON.stringify(params),
    });
  }

  async updatePackages(params: UpdatePackagesParams, auth?: AuthContext): Promise<unknown> {
    const url = this.endpoint("/packages/update");
    return this.request<unknown>(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...forwardedIdentityHeaders(auth, this.internalSecret),
      },
      body: JSON.stringify(params),
    });
  }

  async linkPackage(
    params: LinkPackageParams,
    auth?: AuthContext,
  ): Promise<{ id: string; linked?: boolean; primaryKind?: string }> {
    const url = this.endpoint("/packages/link");
    return this.request<{ id: string; linked?: boolean; primaryKind?: string }>(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...forwardedIdentityHeaders(auth, this.internalSecret),
      },
      body: JSON.stringify(params),
    });
  }

  async planPackage(
    params: PlanPackageParams,
    auth?: AuthContext,
  ): Promise<unknown> {
    const url = this.endpoint("/packages/plan");
    return this.request<unknown>(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...forwardedIdentityHeaders(auth, this.internalSecret),
      },
      body: JSON.stringify(params),
    });
  }

  private async request<T>(url: URL, init: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new MarketplaceClientError(response.status, body);
    }
    if (response.status === 204) {
      return undefined as T;
    }
    return (await response.json()) as T;
  }
}
