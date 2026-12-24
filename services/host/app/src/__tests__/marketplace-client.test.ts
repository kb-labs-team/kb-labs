import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import { MarketplaceClient } from "../marketplace-client.js";

const userAuth: AuthContext = {
  type: "user",
  userId: "user-1",
  namespaceId: "tenant-1",
  tier: "pro",
  permissions: ["plugins:write"],
};

describe("MarketplaceClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // case: S-251.1
  it("uses the mounted Marketplace API prefix for project plugin operations", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new MarketplaceClient("http://127.0.0.1:5070");

    await client.listPackages({ kind: "plugin", scope: "project", projectRoot: "/project-a" });
    await client.setEnabled({ packageId: "@kb-labs/commit", scope: "project", projectRoot: "/project-a" }, true);
    await client.installPackages({ specs: ["@kb-labs/commit"], scope: "project", projectRoot: "/project-a" });
    await client.updatePackages({ packageIds: ["@kb-labs/commit"], scope: "project", projectRoot: "/project-a" });
    await client.uninstallPackages({ packageIds: ["@kb-labs/commit"], scope: "project", projectRoot: "/project-a" });

    const paths = fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths).toEqual([
      "/api/v1/marketplace/packages",
      "/api/v1/marketplace/packages/enable",
      "/api/v1/marketplace/packages/install",
      "/api/v1/marketplace/packages/update",
      "/api/v1/marketplace/packages/uninstall",
    ]);
  });

  it("uses a service-only forwarded identity for Registry project installs", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementation(async () => new Response(JSON.stringify({ installed: [], warnings: [], scope: "project" }), { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new MarketplaceClient("http://127.0.0.1:5070", "gateway-internal-secret");

    await client.installRegistryPackage({ spec: "@kb-labs/commit@1.2.3", scope: "project", projectRoot: "/registered/project" });

    const [input, init] = fetchMock.mock.calls[0]!;
    expect(new URL(String(input)).pathname).toBe("/api/v1/marketplace/packages/registry/install");
    expect(init).toMatchObject({
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-secret": "gateway-internal-secret",
      },
      body: JSON.stringify({ spec: "@kb-labs/commit@1.2.3", scope: "project", projectRoot: "/registered/project" }),
    });
    expect(init?.headers).not.toHaveProperty("x-kb-auth-type");
    expect(init?.headers).not.toHaveProperty("x-kb-auth-user-id");
  });

  // case: S-251.1, S-381.2
  it("forwards verified caller identity headers for project plugin operations when configured", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new MarketplaceClient("http://127.0.0.1:5070", "gateway-internal-secret");

    await client.listPackages({ kind: "plugin", scope: "project", projectRoot: "/project-a" }, userAuth);
    await client.setEnabled({ packageId: "@kb-labs/commit", scope: "project", projectRoot: "/project-a" }, true, userAuth);
    await client.installPackages({ specs: ["@kb-labs/commit"], scope: "project", projectRoot: "/project-a" }, userAuth);
    await client.uninstallPackages({ packageIds: ["@kb-labs/commit"], scope: "project", projectRoot: "/project-a" }, userAuth);

    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.headers).toMatchObject({
        "x-internal-secret": "gateway-internal-secret",
        "x-kb-auth-type": "user",
        "x-kb-auth-user-id": "user-1",
        "x-kb-auth-namespace-id": "tenant-1",
        "x-kb-auth-tier": "pro",
        "x-kb-auth-permissions": JSON.stringify(["plugins:write"]),
      });
    }
  });
});
