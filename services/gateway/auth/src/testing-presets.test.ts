import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it } from "vitest";
import { PERMISSIONS } from "@kb-labs/core-contracts";
import { createInMemoryDocumentDatabase } from "@kb-labs/core-platform/inmemory";
import { CredentialsStore } from "./credentials-store.js";
import { ProjectMembershipsStore } from "./project-memberships-store.js";
import { RoleBindingsStore } from "./role-bindings-store.js";
import { BUILTIN_ROLE_IDS, RolesStore } from "./roles-store.js";
import {
  GATEWAY_TEST_PERSONA_PRESETS,
  GATEWAY_TEST_ROLE_PRESETS,
  seedGatewayTestPersonas,
} from "./testing-presets.js";
import { UsersStore } from "./users-store.js";

const TENANT = "tenant-presets";

describe("gateway-auth testing presets", () => {
  let users: UsersStore;
  let credentials: CredentialsStore;
  let roles: RolesStore;
  let roleBindings: RoleBindingsStore;
  let projectMemberships: ProjectMembershipsStore;

  beforeEach(async () => {
    const docs = createInMemoryDocumentDatabase();
    users = new UsersStore(docs);
    credentials = new CredentialsStore(docs);
    roles = new RolesStore(docs);
    roleBindings = new RoleBindingsStore(docs);
    projectMemberships = new ProjectMembershipsStore(docs);
    await roles.ensureBuiltInRoles(TENANT);
  });

  it("maintains unique slugs, user IDs, local emails, and valid role preset references", () => {
    const roleSlugs = Object.values(GATEWAY_TEST_ROLE_PRESETS).map((r) => r.slug);
    expect(new Set(roleSlugs).size).toBe(roleSlugs.length);

    const personas = Object.values(GATEWAY_TEST_PERSONA_PRESETS);
    expect(new Set(personas.map((p) => p.defaultUserId)).size).toBe(personas.length);
    expect(new Set(personas.map((p) => p.localEmail)).size).toBe(personas.length);

    for (const persona of personas) {
      if ("rolePresets" in persona && persona.rolePresets) {
        for (const roleKey of persona.rolePresets) {
          expect(GATEWAY_TEST_ROLE_PRESETS[roleKey]).toBeDefined();
        }
      }
    }

    expect(GATEWAY_TEST_ROLE_PRESETS.auditAndLogs.permissions).toEqual([
      PERMISSIONS.AUDIT_READ,
      PERMISSIONS.LOGS_READ,
    ]);
  });

  it("seeds custom roles, active users, verifiable bcrypt credentials, and org/project bindings", async () => {
    const customPassValue = ["custom", "pass", "phrase", "2026"].join("-");
    const seeded = await seedGatewayTestPersonas(
      { users, credentials, roles, roleBindings, projectMemberships },
      ["orgAdmin", "projectAdmin", "auditOnly", "auditAndLogs"],
      {
        tenantId: TENANT,
        emailDomain: "example.test",
        grantedBy: "bootstrap-test",
        projectId: "project-alpha",
        passwords: { auditOnly: customPassValue },
      },
    );

    expect(seeded.orgAdmin.email).toBe("org-admin@example.test");
    expect(seeded.auditOnly.password).toBe(customPassValue);

    const auditOnlyUser = await users.findByEmailTenant(seeded.auditOnly.email, TENANT);
    expect(auditOnlyUser?.status).toBe("active");

    const cred = await credentials.getCredential(seeded.auditOnly.userId, "email-password");
    expect(cred).not.toBeNull();
    expect(await bcrypt.compare(customPassValue, cred!.hash)).toBe(true);

    const auditRole = await roles.getRole(TENANT, GATEWAY_TEST_ROLE_PRESETS.auditOnly.slug);
    expect(auditRole?.permissions).toEqual([PERMISSIONS.AUDIT_READ]);

    const orgBindings = await roleBindings.listBindingsForUser(TENANT, seeded.auditAndLogs.userId, {
      scopeType: "organization",
    });
    expect(orgBindings.map((b) => b.roleId)).toEqual([GATEWAY_TEST_ROLE_PRESETS.auditAndLogs.slug]);
    expect(orgBindings[0]?.grantedBy).toBe("bootstrap-test");

    const membership = await projectMemberships.getMembership(
      TENANT,
      "project-alpha",
      seeded.projectAdmin.userId,
    );
    expect(membership?.mode).toBe("explicit");

    const projectBindings = await roleBindings.listBindingsForUser(TENANT, seeded.projectAdmin.userId, {
      scopeType: "project",
      projectId: "project-alpha",
    });
    expect(projectBindings.map((b) => b.roleId)).toEqual([BUILTIN_ROLE_IDS.PROJECT_ADMIN]);
  });

  it("is idempotent when called multiple times for the same tenant and personas", async () => {
    const stores = { users, credentials, roles, roleBindings, projectMemberships };
    await seedGatewayTestPersonas(stores, ["usersOnly", "developer"], { tenantId: TENANT });
    await seedGatewayTestPersonas(stores, ["usersOnly", "developer"], { tenantId: TENANT });

    const devBindings = await roleBindings.listBindingsForUser(
      TENANT,
      GATEWAY_TEST_PERSONA_PRESETS.developer.defaultUserId,
    );
    expect(devBindings).toHaveLength(1);
    expect(devBindings[0]?.roleId).toBe(BUILTIN_ROLE_IDS.ORG_MEMBER);

    const usersOnlyRole = await roles.getRole(TENANT, GATEWAY_TEST_ROLE_PRESETS.usersOnly.slug);
    expect(usersOnlyRole?.permissions).toEqual([PERMISSIONS.USERS_READ]);
  });
});
