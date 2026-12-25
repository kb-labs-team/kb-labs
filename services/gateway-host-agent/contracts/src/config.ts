import { z } from 'zod';

/** Token pair returned by Gateway /auth/token and /auth/refresh */
export const TokenPairSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresIn: z.number().positive(),
  tokenType: z.literal('Bearer'),
});

/** Execution configuration for Workspace Agent */
export const ExecutionConfigSchema = z.object({
  /** Execution mode: in-process (local trust only), subprocess (fault-isolated child process), or container (OS-isolated runtime; required for untrusted cloud execution) */
  mode: z.enum(['in-process', 'subprocess', 'container']).default('in-process'),
  /** Overall execution timeout in ms */
  timeoutMs: z.number().positive().default(120_000),
  /** Plugin allowlist. Empty/undefined = all plugins allowed. */
  allowedPlugins: z.array(z.string()).optional(),
  /** Optional container image reference (digest-pinned @sha256:<64-hex> required on cloud nodes). */
  containerImage: z.string().min(1).optional(),
  /** Approved Marketplace plugin pins required for verified cloud plugin resolution. */
  approvedPluginPins: z.array(z.object({
    package: z.string().min(1),
    version: z.string().min(1),
    integrity: z.string().min(1),
    treeIntegrity: z.string().min(1).optional(),
    signature: z.string().min(1).optional(),
    signatureSubject: z.string().min(1).optional(),
  })).optional(),
  /** Optional Ed25519 SPKI PEM public key trusting runner and plugin provenance signatures. */
  trustedPublicKeyPem: z.string().min(1).optional(),
  /** Optional base64 Ed25519 signature attesting runner image, bootstrap digest, and platform digest. */
  runtimeProvenanceSignature: z.string().min(1).optional(),
  /** Optional expected SHA-256 full-tree digest (sha256-<base64>) when platformRoot is mounted on cloud nodes. */
  platformIntegrity: z.string().min(1).optional(),
  /** Optional path to marketplace.lock (kb.marketplace/3) verified on cloud plugin execution. */
  marketplaceLockPath: z.string().min(1).optional(),
  /** Optional extension store root override for verified plugin resolution. */
  extensionStoreRoot: z.string().min(1).optional(),
  /** Optional host platform root mounted read-only at /kb-platform inside containers. */
  platformRoot: z.string().min(1).optional(),
  /** Optional expected SHA-256 integrity digest (sha256-<base64>) for runtime bootstrap.js. */
  runtimeBootstrapIntegrity: z.string().min(1).optional(),
  /** Optional explicit mapping from projectId to host workspace root (must reside inside workspacePaths). */
  projectRootsById: z.record(z.string().min(1), z.string().min(1)).optional(),
});

/** Workspace entry — describes a project directory managed by this agent */
export const WorkspaceEntrySchema = z.object({
  /** Logical workspace ID */
  workspaceId: z.string(),
  /** Absolute path to project root */
  path: z.string(),
  /** Hash(origin URL + root commit) for repo identity */
  repoFingerprint: z.string().optional(),
});

/**
 * ~/.kb/agent.json — persisted on the developer's machine after `kb workspace register`
 */
export const AgentConfigSchema = z.object({
  clientId: z.string().min(1).optional(),
  clientSecret: z.string().min(1).optional(),
  machineToken: z.string().min(1).optional(),
  hostId: z.string(),
  gatewayUrl: z.string().url().refine(
    (url) => url.startsWith('https://') || url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1'),
    { message: 'gatewayUrl must use HTTPS (HTTP only allowed for localhost in dev)' },
  ),
  /** X25519 private key, base64url — never leaves the machine */
  privateKey: z.string().optional(),
  /** X25519 public key, base64url — sent to Gateway on hello */
  publicKey: z.string().optional(),
  namespaceId: z.string().default('default'),
  /** Host type: local (developer laptop) or cloud (provisioned container) */
  hostType: z.enum(['local', 'cloud']).default('local'),
  /** Optional single project binding advertised on connect. */
  projectId: z.string().optional(),
  /** Optional multi-project bindings advertised on connect. */
  projectIds: z.array(z.string()).optional(),
  /**
   * Explicit list of workspace paths the agent is allowed to access.
   * Principle of least privilege: no access outside these paths.
   */
  workspacePaths: z.array(z.string()).min(1),
  /** Structured workspace entries (optional, enriches workspacePaths) */
  workspaces: z.array(WorkspaceEntrySchema).optional(),
  /** Execution configuration for plugin execution capability */
  execution: ExecutionConfigSchema.prefault({}),
}).refine(
  (cfg) => Boolean(cfg.machineToken) || Boolean(cfg.clientId && cfg.clientSecret),
  { message: 'Agent config requires either machineToken or clientId + clientSecret' },
);

export type ExecutionConfig = z.infer<typeof ExecutionConfigSchema>;
export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
