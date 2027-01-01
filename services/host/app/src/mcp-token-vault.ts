/**
 * @module @kb-labs/host-app/mcp-token-vault
 *
 * Host-only AES-256-GCM encrypted OAuth 2.1 token vault (ADR-0069 / S-437).
 *
 * Security invariants:
 *   - Tokens and dynamic client secrets exist ONLY inside the Host process and
 *     are persisted encrypted at `<platformRoot>/.kb/mcp-oauth-vault.enc.json` (`0600`).
 *   - Every secret payload is encrypted with AES-256-GCM using a unique 96-bit
 *     random IV and AAD binding `{ tenantId, scope, projectId, userId, serverId, grantKind, issuer, resource, configFingerprint }`.
 *   - Read/delete verify the persisted entry matches the requested lookup identity
 *     and construct identity AAD from trusted lookup parameters (no slot-swap attacks).
 *   - Versioned key IDs support zero-downtime key rotation via `KB_MCP_VAULT_KEY_PREVIOUS`.
 *   - Fails closed (`KB_MCP_VAULT_KEY_MISSING`) when no key is available; NEVER
 *     silently regenerates a key if an encrypted vault file already exists.
 *   - Local key creation is serialized under the vault lock with exclusive `wx`
 *     creation and winner rereading (no concurrent overwrite race).
 *   - Only `ENOENT` is treated as an empty vault; malformed/unsupported schemas
 *     throw `KB_MCP_VAULT_CORRUPTED`.
 *   - Each grant incarnation carries a unique `generation` UUID plus `revision`;
 *     refresh commits check BOTH so refresh -> disconnect -> reconnect cannot ABA-overwrite.
 */

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { withMcpFileLock, type McpScope } from "@kb-labs/core-config";

export type McpOAuthGrantKind = "per-user" | "service-account";

export interface McpOAuthGrantIdentity {
  readonly tenantId: string;
  readonly scope: McpScope;
  readonly projectId?: string;
  /** Concrete user ID for per-user grants, or `undefined` for service-account grants. */
  readonly userId?: string;
  readonly serverId: string;
  readonly grantKind: McpOAuthGrantKind;
}

export interface McpOAuthGrantSecret {
  readonly builtinTokenId?: string;
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly tokenType?: string;
  readonly expiresAt?: number;
  readonly scope?: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint?: string;
}

export interface McpOAuthGrantStatus {
  readonly serverId: string;
  readonly scope: McpScope;
  readonly projectId?: string;
  readonly grantKind: McpOAuthGrantKind;
  readonly issuer: string;
  readonly resource: string;
  readonly configFingerprint: string;
  readonly connected: boolean;
  readonly connectedAt: string;
  readonly expiresAt?: number;
  readonly hasRefreshToken: boolean;
  readonly scopeText?: string;
  readonly degradedReason?: string;
}

interface EncryptedBlob {
  readonly keyId: string;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

interface StoredVaultEntry {
  readonly grantKey: string;
  readonly tenantId: string;
  readonly scope: McpScope;
  readonly projectId: string;
  readonly userId: string;
  readonly serverId: string;
  readonly grantKind: McpOAuthGrantKind;
  readonly issuer: string;
  readonly resource: string;
  readonly configFingerprint: string;
  readonly generation: string;
  readonly revision: number;
  readonly connectedAt: string;
  readonly updatedAt: string;
  readonly expiresAt?: number;
  readonly hasRefreshToken: boolean;
  readonly scopeText?: string;
  readonly secret: EncryptedBlob;
}

interface VaultFileDocument {
  readonly schema: "kb.mcp.oauth-vault/1";
  readonly grants: Record<string, StoredVaultEntry>;
}

export type McpVaultErrorCode =
  | "KB_MCP_VAULT_KEY_MISSING"
  | "KB_MCP_VAULT_DECRYPT_FAILED"
  | "KB_MCP_VAULT_INVALID_KEY"
  | "KB_MCP_VAULT_CORRUPTED";

export class McpVaultError extends Error {
  readonly code: McpVaultErrorCode;

  constructor(code: McpVaultErrorCode, message: string) {
    super(message);
    this.name = "McpVaultError";
    this.code = code;
  }
}

export interface DecryptedVaultGrant {
  readonly grantKey: string;
  readonly identity: McpOAuthGrantIdentity;
  readonly issuer: string;
  readonly resource: string;
  readonly configFingerprint: string;
  readonly generation: string;
  readonly revision: number;
  readonly connectedAt: string;
  readonly updatedAt: string;
  readonly secret: McpOAuthGrantSecret;
}

export interface McpTokenVaultOptions {
  readonly platformRoot: string;
  readonly securedMode: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

interface LoadedKeyring {
  readonly activeKeyId: string;
  readonly keys: Map<string, Buffer>;
}

const SHARED_USER_BUCKET = "__shared__";
const VAULT_FILENAME = "mcp-oauth-vault.enc.json";
const LOCAL_KEY_FILENAME = "mcp-vault.key";

export function mcpVaultPath(platformRoot: string): string {
  return path.join(platformRoot, ".kb", VAULT_FILENAME);
}

export function mcpLocalVaultKeyPath(platformRoot: string): string {
  return path.join(platformRoot, ".kb", LOCAL_KEY_FILENAME);
}

function decodeKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const buf = Buffer.from(trimmed, "base64");
  if (buf.length !== 32) {
    throw new McpVaultError(
      "KB_MCP_VAULT_INVALID_KEY",
      "MCP vault key must be a 32-byte base64 string or 64-character hex string.",
    );
  }
  return buf;
}

function parsePreviousKeys(raw: string | undefined, target: Map<string, Buffer>): void {
  if (!raw?.trim()) {
    return;
  }
  for (const chunk of raw.split(",")) {
    const item = chunk.trim();
    if (!item) {
      continue;
    }
    const colon = item.indexOf(":");
    if (colon > 0) {
      target.set(item.slice(0, colon).trim(), decodeKeyMaterial(item.slice(colon + 1)));
    } else {
      target.set("legacy", decodeKeyMaterial(item));
    }
  }
}

function canonicalIdentityParts(identity: McpOAuthGrantIdentity) {
  return {
    tenantId: identity.tenantId,
    scope: identity.scope,
    projectId: identity.projectId ?? "",
    userId: identity.grantKind === "service-account" ? SHARED_USER_BUCKET : (identity.userId ?? ""),
    serverId: identity.serverId,
    grantKind: identity.grantKind,
  };
}

export function buildMcpGrantKey(identity: McpOAuthGrantIdentity): string {
  const p = canonicalIdentityParts(identity);
  return JSON.stringify([p.tenantId, p.scope, p.projectId, p.userId, p.serverId, p.grantKind]);
}

function entryMatchesIdentity(entry: StoredVaultEntry, identity: McpOAuthGrantIdentity): boolean {
  const expected = canonicalIdentityParts(identity);
  const expectedKey = buildMcpGrantKey(identity);
  return (
    entry.grantKey === expectedKey
    && entry.tenantId === expected.tenantId
    && entry.scope === expected.scope
    && entry.projectId === expected.projectId
    && entry.userId === expected.userId
    && entry.serverId === expected.serverId
    && entry.grantKind === expected.grantKind
  );
}

function buildGrantAad(
  identity: McpOAuthGrantIdentity,
  binding: { issuer: string; resource: string; configFingerprint: string },
): Buffer {
  const p = canonicalIdentityParts(identity);
  return Buffer.from(
    JSON.stringify({
      configFingerprint: binding.configFingerprint,
      grantKind: p.grantKind,
      issuer: binding.issuer,
      projectId: p.projectId,
      resource: binding.resource,
      scope: p.scope,
      serverId: p.serverId,
      tenantId: p.tenantId,
      userId: p.userId,
    }),
    "utf8",
  );
}

function encryptSecret(
  secret: McpOAuthGrantSecret,
  aad: Buffer,
  activeKeyId: string,
  key: Buffer,
): EncryptedBlob {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(secret), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    keyId: activeKeyId,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function decryptSecret(
  blob: EncryptedBlob,
  aad: Buffer,
  keyring: LoadedKeyring,
): McpOAuthGrantSecret {
  const key = keyring.keys.get(blob.keyId);
  if (!key) {
    throw new McpVaultError(
      "KB_MCP_VAULT_KEY_MISSING",
      `Vault encryption key "${blob.keyId}" is unavailable to decrypt this grant.`,
    );
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(blob.iv, "base64"));
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(blob.ciphertext, "base64")),
      decipher.final(),
    ]);
    return JSON.parse(decrypted.toString("utf8")) as McpOAuthGrantSecret;
  } catch {
    throw new McpVaultError(
      "KB_MCP_VAULT_DECRYPT_FAILED",
      "Failed to decrypt MCP OAuth grant (key mismatch or tampered ciphertext/AAD).",
    );
  }
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;

function isValidEncryptedBlob(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const b = raw as Record<string, unknown>;
  return (
    typeof b.keyId === "string" && b.keyId.length > 0
    && typeof b.iv === "string" && BASE64_RE.test(b.iv) && Buffer.from(b.iv, "base64").length === 12
    && typeof b.tag === "string" && BASE64_RE.test(b.tag) && Buffer.from(b.tag, "base64").length === 16
    && typeof b.ciphertext === "string" && b.ciphertext.length > 0 && BASE64_RE.test(b.ciphertext)
  );
}

function isValidVaultEntry(key: string, raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const e = raw as Record<string, unknown>;
  return (
    e.grantKey === key
    && typeof e.tenantId === "string" && e.tenantId.length > 0
    && (e.scope === "platform" || e.scope === "project" || e.scope === "user")
    && typeof e.projectId === "string" && (e.scope === "platform" ? e.projectId === "" : e.projectId.length > 0)
    && typeof e.userId === "string" && e.userId.length > 0
    && typeof e.serverId === "string" && e.serverId.length > 0
    && (e.grantKind === "per-user" || e.grantKind === "service-account")
    && typeof e.issuer === "string" && e.issuer.length > 0
    && typeof e.resource === "string" && e.resource.length > 0
    && typeof e.configFingerprint === "string" && HEX_64_RE.test(e.configFingerprint)
    && typeof e.generation === "string" && e.generation.length > 0
    && typeof e.revision === "number" && Number.isInteger(e.revision) && e.revision >= 1
    && typeof e.connectedAt === "string" && e.connectedAt.length > 0
    && typeof e.updatedAt === "string" && e.updatedAt.length > 0
    && typeof e.hasRefreshToken === "boolean"
    && isValidEncryptedBlob(e.secret)
  );
}

export class McpTokenVault {
  private readonly vaultFile: string;
  private readonly localKeyFile: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly refreshLocks = new Map<string, Promise<unknown>>();

  constructor(private readonly options: McpTokenVaultOptions) {
    this.vaultFile = mcpVaultPath(options.platformRoot);
    this.localKeyFile = mcpLocalVaultKeyPath(options.platformRoot);
    this.env = options.env ?? process.env;
  }

  private async loadKeyring(allowCreateLocalKey: boolean): Promise<LoadedKeyring> {
    const keys = new Map<string, Buffer>();
    parsePreviousKeys(this.env.KB_MCP_VAULT_KEY_PREVIOUS, keys);

    const envKey = this.env.KB_MCP_VAULT_KEY?.trim();
    const activeKeyId = this.env.KB_MCP_VAULT_KEY_ID?.trim() || "v1";
    if (envKey) {
      keys.set(activeKeyId, decodeKeyMaterial(envKey));
      return { activeKeyId, keys };
    }

    if (this.options.securedMode) {
      throw new McpVaultError(
        "KB_MCP_VAULT_KEY_MISSING",
        "KB_MCP_VAULT_KEY is required in secured mode for MCP OAuth token storage.",
      );
    }

    if (existsSync(this.localKeyFile)) {
      const fileKey = (await fs.readFile(this.localKeyFile, "utf8")).trim();
      keys.set(activeKeyId, decodeKeyMaterial(fileKey));
      return { activeKeyId, keys };
    }

    // Fail closed if an encrypted vault already exists without its key file.
    if (existsSync(this.vaultFile)) {
      throw new McpVaultError(
        "KB_MCP_VAULT_KEY_MISSING",
        "Existing MCP OAuth vault found without .kb/mcp-vault.key or KB_MCP_VAULT_KEY. Refusing to regenerate key.",
      );
    }

    if (!allowCreateLocalKey) {
      throw new McpVaultError(
        "KB_MCP_VAULT_KEY_MISSING",
        "MCP OAuth vault key is not initialized.",
      );
    }

    // Exclusive create (`wx`) guarantees concurrent initializers never overwrite the winner's key.
    await fs.mkdir(path.dirname(this.localKeyFile), { recursive: true, mode: 0o700 });
    const generated = randomBytes(32);
    try {
      const handle = await fs.open(this.localKeyFile, "wx", 0o600);
      try {
        await handle.writeFile(generated.toString("base64"), "utf8");
      } finally {
        await handle.close();
      }
      keys.set(activeKeyId, generated);
      return { activeKeyId, keys };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        const winningKey = (await fs.readFile(this.localKeyFile, "utf8")).trim();
        keys.set(activeKeyId, decodeKeyMaterial(winningKey));
        return { activeKeyId, keys };
      }
      throw error;
    }
  }

  private async readVault(): Promise<VaultFileDocument> {
    let rawText: string;
    try {
      rawText = await fs.readFile(this.vaultFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { schema: "kb.mcp.oauth-vault/1", grants: {} };
      }
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
    } catch {
      throw new McpVaultError(
        "KB_MCP_VAULT_CORRUPTED",
        "MCP OAuth vault file contains invalid JSON. Refusing to overwrite existing vault.",
      );
    }
    if (
      !raw
      || typeof raw !== "object"
      || Array.isArray(raw)
      || (raw as { schema?: unknown }).schema !== "kb.mcp.oauth-vault/1"
      || !(raw as { grants?: unknown }).grants
      || typeof (raw as { grants?: unknown }).grants !== "object"
      || Array.isArray((raw as { grants?: unknown }).grants)
    ) {
      throw new McpVaultError(
        "KB_MCP_VAULT_CORRUPTED",
        "MCP OAuth vault file has an unsupported or corrupted schema. Refusing to overwrite existing vault.",
      );
    }
    const grants = (raw as { grants: Record<string, unknown> }).grants;
    for (const [key, entry] of Object.entries(grants)) {
      if (!isValidVaultEntry(key, entry)) {
        throw new McpVaultError(
          "KB_MCP_VAULT_CORRUPTED",
          `MCP OAuth vault contains an invalid grant entry for "${key}". Refusing to overwrite existing vault.`,
        );
      }
    }
    return raw as VaultFileDocument;
  }

  private async writeVault(doc: VaultFileDocument): Promise<void> {
    await fs.mkdir(path.dirname(this.vaultFile), { recursive: true, mode: 0o700 });
    const tmp = `${this.vaultFile}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(doc, null, 2), { mode: 0o600 });
    await fs.rename(tmp, this.vaultFile);
  }

  async putGrant(input: {
    readonly identity: McpOAuthGrantIdentity;
    readonly issuer: string;
    readonly resource: string;
    readonly configFingerprint: string;
    readonly secret: McpOAuthGrantSecret;
    readonly expectedGeneration?: string;
    readonly expectedRevision?: number;
  }): Promise<boolean> {
    return withMcpFileLock(this.vaultFile, async () => {
      const keyring = await this.loadKeyring(true);
      const activeKey = keyring.keys.get(keyring.activeKeyId)!;
      const grantKey = buildMcpGrantKey(input.identity);
      const p = canonicalIdentityParts(input.identity);
      const doc = await this.readVault();
      const existing = doc.grants[grantKey];

      if (input.expectedGeneration !== undefined || input.expectedRevision !== undefined) {
        if (
          !existing
          || (input.expectedGeneration !== undefined && existing.generation !== input.expectedGeneration)
          || (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision)
        ) {
          // Concurrent delete or reconnect invalidated this refresh commit (prevents ABA overwrite).
          return false;
        }
      }

      const now = new Date().toISOString();
      const isRefresh = input.expectedGeneration !== undefined;
      const generation = isRefresh && existing ? existing.generation : randomUUID();
      const aad = buildGrantAad(input.identity, {
        issuer: input.issuer,
        resource: input.resource,
        configFingerprint: input.configFingerprint,
      });
      const blob = encryptSecret(input.secret, aad, keyring.activeKeyId, activeKey);

      doc.grants[grantKey] = {
        grantKey,
        tenantId: p.tenantId,
        scope: p.scope,
        projectId: p.projectId,
        userId: p.userId,
        serverId: p.serverId,
        grantKind: p.grantKind,
        issuer: input.issuer,
        resource: input.resource,
        configFingerprint: input.configFingerprint,
        generation,
        revision: isRefresh && existing ? existing.revision + 1 : 1,
        connectedAt: isRefresh && existing ? existing.connectedAt : now,
        updatedAt: now,
        ...(input.secret.expiresAt !== undefined ? { expiresAt: input.secret.expiresAt } : {}),
        hasRefreshToken: Boolean(input.secret.refreshToken),
        ...(input.secret.scope ? { scopeText: input.secret.scope } : {}),
        secret: blob,
      };
      await this.writeVault(doc);
      return true;
    });
  }

  async getGrant(identity: McpOAuthGrantIdentity): Promise<DecryptedVaultGrant | null> {
    const grantKey = buildMcpGrantKey(identity);
    const doc = await this.readVault();
    const entry = doc.grants[grantKey];
    if (!entry) {
      return null;
    }
    if (!entryMatchesIdentity(entry, identity)) {
      throw new McpVaultError(
        "KB_MCP_VAULT_DECRYPT_FAILED",
        "Stored MCP OAuth grant identity does not match requested lookup identity.",
      );
    }
    const keyring = await this.loadKeyring(false);
    // Construct identity AAD from trusted lookup identity, never solely from stored metadata.
    const aad = buildGrantAad(identity, {
      issuer: entry.issuer,
      resource: entry.resource,
      configFingerprint: entry.configFingerprint ?? "",
    });
    const secret = decryptSecret(entry.secret, aad, keyring);
    return {
      grantKey,
      identity,
      issuer: entry.issuer,
      resource: entry.resource,
      configFingerprint: entry.configFingerprint ?? "",
      generation: entry.generation ?? "",
      revision: entry.revision,
      connectedAt: entry.connectedAt,
      updatedAt: entry.updatedAt,
      secret,
    };
  }

  async getGrantStatus(
    identity: McpOAuthGrantIdentity,
    expectedConfigFingerprint?: string,
  ): Promise<McpOAuthGrantStatus | null> {
    const grantKey = buildMcpGrantKey(identity);
    const doc = await this.readVault();
    const entry = doc.grants[grantKey];
    if (!entry || !entryMatchesIdentity(entry, identity)) {
      return null;
    }
    if (expectedConfigFingerprint && entry.configFingerprint !== expectedConfigFingerprint) {
      return {
        serverId: entry.serverId,
        scope: entry.scope,
        ...(entry.projectId ? { projectId: entry.projectId } : {}),
        grantKind: entry.grantKind,
        issuer: entry.issuer,
        resource: entry.resource,
        configFingerprint: entry.configFingerprint ?? "",
        connected: false,
        connectedAt: entry.connectedAt,
        hasRefreshToken: entry.hasRefreshToken,
        degradedReason: "config_changed",
      };
    }
    let degradedReason: string | undefined;
    try {
      const keyring = await this.loadKeyring(false);
      const decrypted = decryptSecret(
        entry.secret,
        buildGrantAad(identity, {
          issuer: entry.issuer,
          resource: entry.resource,
          configFingerprint: entry.configFingerprint ?? "",
        }),
        keyring,
      );
      if (
        decrypted.expiresAt !== undefined
        && decrypted.expiresAt <= Date.now()
        && !decrypted.refreshToken
      ) {
        degradedReason = "expired";
      }
    } catch {
      degradedReason = "unreadable";
    }
    return {
      serverId: entry.serverId,
      scope: entry.scope,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      grantKind: entry.grantKind,
      issuer: entry.issuer,
      resource: entry.resource,
      configFingerprint: entry.configFingerprint ?? "",
      connected: !degradedReason,
      connectedAt: entry.connectedAt,
      ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
      hasRefreshToken: entry.hasRefreshToken,
      ...(entry.scopeText ? { scopeText: entry.scopeText } : {}),
      ...(degradedReason ? { degradedReason } : {}),
    };
  }

  async deleteGrant(identity: McpOAuthGrantIdentity): Promise<{ removed: boolean; grant: DecryptedVaultGrant | null }> {
    const grantKey = buildMcpGrantKey(identity);
    return withMcpFileLock(this.vaultFile, async () => {
      const doc = await this.readVault();
      const entry = doc.grants[grantKey];
      if (!entry) {
        return { removed: false, grant: null };
      }
      let decrypted: DecryptedVaultGrant | null = null;
      if (entryMatchesIdentity(entry, identity)) {
        try {
          const keyring = await this.loadKeyring(false);
          const secret = decryptSecret(
            entry.secret,
            buildGrantAad(identity, {
              issuer: entry.issuer,
              resource: entry.resource,
              configFingerprint: entry.configFingerprint ?? "",
            }),
            keyring,
          );
          decrypted = {
            grantKey,
            identity,
            issuer: entry.issuer,
            resource: entry.resource,
            configFingerprint: entry.configFingerprint ?? "",
            generation: entry.generation ?? "",
            revision: entry.revision,
            connectedAt: entry.connectedAt,
            updatedAt: entry.updatedAt,
            secret,
          };
        } catch {
          // Still delete unreadable grants cleanly so Disconnect always succeeds locally.
        }
      }
      delete doc.grants[grantKey];
      await this.writeVault(doc);
      return { removed: true, grant: decrypted };
    });
  }

  async withRefreshLock<T>(identity: McpOAuthGrantIdentity, fn: () => Promise<T>): Promise<T> {
    const grantKey = buildMcpGrantKey(identity);
    const previous = this.refreshLocks.get(grantKey) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.refreshLocks.set(grantKey, tail);
    void tail.then(() => {
      if (this.refreshLocks.get(grantKey) === tail) {
        this.refreshLocks.delete(grantKey);
      }
    });
    return run;
  }
}
