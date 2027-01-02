/**
 * AuthService — orchestrates registration, token issuance, and refresh.
 * Depends on ICache (via store) and JWT config.
 */

import type { ICache } from '@kb-labs/core-platform';
import type {
  RegisterRequest,
  RegisterResponse,
  TokenResponse,
  AuthContext,
} from '@kb-labs/gateway-contracts';
import {
  buildClientRecord,
  generateClientSecret,
  saveClient,
  verifyClientSecret,
  saveRefreshToken,
  consumeRefreshToken,
  savePublicKey,
  isHandleTaken,
  getClientByHostId,
} from './store.js';
import {
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
  verifyRefreshTokenKind,
  type RefreshTokenKind,
  type JwtConfig,
} from './jwt.js';

export class AuthService {
  constructor(
    private readonly cache: ICache,
    private readonly jwtConfig: JwtConfig,
  ) {}

  async classifyRefreshToken(refreshToken: string): Promise<import('./jwt.js').TokenVerification<RefreshTokenKind>> {
    return verifyRefreshTokenKind(refreshToken, this.jwtConfig);
  }

  // ── Register ──────────────────────────────────────────────────────────────

  async register(
    req: RegisterRequest,
    opts?: { namespaceId?: string },
  ): Promise<RegisterResponse & { clientSecret: string }> {
    if (req.handle && await isHandleTaken(this.cache, req.handle)) {
      throw Object.assign(new Error(`Handle '${req.handle}' is already taken`), { code: 'HANDLE_TAKEN' });
    }

    const secret = generateClientSecret();
    const record = buildClientRecord({
      name: req.name,
      capabilities: req.capabilities ?? [],
      publicKey: req.publicKey,
      secret,
      ...(opts?.namespaceId !== undefined ? { namespaceId: opts.namespaceId } : {}),
      handle: req.handle,
      email: req.email,
      ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
      ...(req.projectIds !== undefined ? { projectIds: req.projectIds } : {}),
    });

    await saveClient(this.cache, record);

    if (req.publicKey) {
      await savePublicKey(this.cache, record.hostId, req.publicKey);
    }

    return {
      clientId: record.clientId,
      clientSecret: secret,
      hostId: record.hostId,
      namespaceId: record.namespaceId,
      handle: record.handle,
    };
  }

  // ── Issue token pair ──────────────────────────────────────────────────────

  async issueTokens(clientId: string, clientSecret: string): Promise<TokenResponse | null> {
    const record = await verifyClientSecret(this.cache, clientId, clientSecret);
    if (!record) {return null;}

    const [{ token: accessToken, expiresIn }, refreshToken] = await Promise.all([
      signAccessToken(
        {
          hostId: record.hostId,
          namespaceId: record.namespaceId,
          tier: record.tier,
          type: 'machine_access',
          permissions: record.permissions ?? ['host:connect'],
        },
        this.jwtConfig,
      ),
      signRefreshToken(record.hostId, this.jwtConfig),
    ]);

    await saveRefreshToken(this.cache, refreshToken, record.hostId, record.namespaceId);

    return { accessToken, refreshToken, expiresIn, tokenType: 'Bearer' };
  }

  // ── Refresh token pair ────────────────────────────────────────────────────

  async refreshTokens(refreshToken: string): Promise<import('./jwt.js').TokenVerification<TokenResponse>> {
    // Verify JWT signature first
    const jwtResult = await verifyRefreshToken(refreshToken, this.jwtConfig);
    if (!jwtResult.ok) {return jwtResult;}

    // Consume from store (rotation — old token invalidated)
    const stored = await consumeRefreshToken(this.cache, refreshToken);
    if (!stored) {return { ok: false, reason: 'revoked' };}

    // Reload client record to get current permissions + tier.
    // getClientByHostId does a two-key lookup: hostIndex → clientId → record.
    const hostId = stored.hostId;
    const record = await getClientByHostId(this.cache, hostId);

    // Issue new pair
    const [{ token: accessToken, expiresIn }, newRefreshToken] = await Promise.all([
      signAccessToken(
        {
          hostId,
          namespaceId: stored.namespaceId,
          tier: record?.tier ?? 'free',
          type: 'machine_access',
          permissions: record?.permissions ?? ['host:connect'],
        },
        this.jwtConfig,
      ),
      signRefreshToken(hostId, this.jwtConfig),
    ]);

    await saveRefreshToken(this.cache, newRefreshToken, hostId, stored.namespaceId);

    return { ok: true, payload: { accessToken, refreshToken: newRefreshToken, expiresIn, tokenType: 'Bearer' } };
  }

  async revokeRefreshToken(refreshToken: string): Promise<boolean> {
    if (!(await verifyRefreshToken(refreshToken, this.jwtConfig)).ok) {return false;}
    return (await consumeRefreshToken(this.cache, refreshToken)) !== null;
  }

  // ── Profile lookup ────────────────────────────────────────────────────────

  async me(hostId: string): Promise<{ hostId: string; handle?: string; namespaceId: string } | null> {
    const record = await getClientByHostId(this.cache, hostId);
    if (!record) { return null; }
    return { hostId: record.hostId, handle: record.handle, namespaceId: record.namespaceId };
  }

  // ── Verify access token → AuthContext ────────────────────────────────────

  async verify(token: string): Promise<import('./jwt.js').TokenVerification<AuthContext>> {
    const payload = await verifyAccessToken(token, this.jwtConfig);
    if (!payload.ok) {return payload;}

    return { ok: true, payload: {
      type: 'machine',
      userId: payload.payload.sub,
      tokenId: payload.payload.jti,
      namespaceId: payload.payload.namespaceId,
      tier: payload.payload.tier,
      permissions: payload.payload.permissions ?? ['host:connect'],
    } };
  }
}
