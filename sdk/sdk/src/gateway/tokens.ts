/**
 * @module cli-core/gateway/tokens
 *
 * Manages origin-keyed personal/CI API tokens stored in ~/.kb/tokens.json.
 * File permissions: 0o600 (owner read/write only), written atomically.
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { resolveKbHome } from '@kb-labs/core-platform';
import type { ApiTokenEntry, ApiTokenMetadata, ITokensManager } from './types.js';
import { normalizeGatewayOrigin } from './auth-origin.js';
import { readSavedAuthFile, writeSavedAuthFile } from './saved-auth-file.js';

interface TokenStore {
  version: 1;
  tokens: Record<string, ApiTokenEntry>;
}

/** Default path for the origin-keyed API token store. */
export const tokensFilePath = (): string => path.join(resolveKbHome(), 'tokens.json');

export class TokensManager implements ITokensManager {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? tokensFilePath();
  }

  getFilePath(): string {
    return this.filePath;
  }

  async load(gatewayUrl?: string): Promise<ApiTokenEntry | null> {
    const store = await this.readStore();
    if (!gatewayUrl) {
      const entries = Object.values(store.tokens);
      return entries.length === 1 ? entries[0] ?? null : null;
    }
    const origin = normalizeGatewayOrigin(gatewayUrl);
    return Object.prototype.hasOwnProperty.call(store.tokens, origin)
      ? store.tokens[origin] ?? null
      : null;
  }

  async list(): Promise<ApiTokenMetadata[]> {
    const store = await this.readStore();
    return Object.values(store.tokens).map(toTokenMetadata);
  }

  async save(entry: ApiTokenEntry): Promise<void> {
    const origin = normalizeGatewayOrigin(entry.gatewayUrl);
    const store = await this.readStore();
    const normalized: ApiTokenEntry = {
      ...entry,
      gatewayUrl: origin,
    };
    const tokens: Record<string, ApiTokenEntry> = {
      ...store.tokens,
      [origin]: normalized,
    };
    await writeSavedAuthFile(this.filePath, { version: 1, tokens } satisfies TokenStore);
  }

  async delete(gatewayUrl: string): Promise<boolean> {
    const origin = normalizeGatewayOrigin(gatewayUrl);
    const store = await this.readStore();
    if (!Object.prototype.hasOwnProperty.call(store.tokens, origin)) {
      return false;
    }
    const nextTokens: Record<string, ApiTokenEntry> = {};
    for (const [key, value] of Object.entries(store.tokens)) {
      if (key !== origin) {
        nextTokens[key] = value;
      }
    }
    if (Object.keys(nextTokens).length === 0) {
      await this.removeFile();
      return true;
    }
    await writeSavedAuthFile(this.filePath, { version: 1, tokens: nextTokens } satisfies TokenStore);
    return true;
  }

  async clearAll(): Promise<boolean> {
    const store = await this.readStore();
    const hadEntries = Object.keys(store.tokens).length > 0;
    await this.removeFile();
    return hadEntries;
  }

  private async removeFile(): Promise<void> {
    try {
      await fs.unlink(this.filePath);
    } catch {
      // file doesn't exist — ok
    }
  }

  private async readStore(): Promise<TokenStore> {
    const value = await readSavedAuthFile(this.filePath, '.kb/tokens.json', isTokenStore);
    return value ?? { version: 1, tokens: {} };
  }
}

export async function saveToken(entry: ApiTokenEntry, filePath?: string): Promise<void> {
  return new TokensManager(filePath).save(entry);
}

export async function loadToken(gatewayUrl?: string, filePath?: string): Promise<ApiTokenEntry | null> {
  return new TokensManager(filePath).load(gatewayUrl);
}

export async function deleteToken(gatewayUrl: string, filePath?: string): Promise<boolean> {
  return new TokensManager(filePath).delete(gatewayUrl);
}

export async function listTokens(filePath?: string): Promise<ApiTokenMetadata[]> {
  return new TokensManager(filePath).list();
}

function toTokenMetadata(entry: ApiTokenEntry): ApiTokenMetadata {
  const { token: _secret, ...metadata } = entry;
  return metadata;
}

function isApiTokenEntry(value: unknown): value is ApiTokenEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return false; }
  const record = value as Record<string, unknown>;
  if (typeof record.gatewayUrl !== 'string' || record.gatewayUrl.length === 0
    || typeof record.token !== 'string' || record.token.length === 0
    || typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) {
    return false;
  }
  if (record.name !== undefined && typeof record.name !== 'string') { return false; }
  if (record.handle !== undefined && typeof record.handle !== 'string') { return false; }
  if (
    record.scopes !== undefined
    && (!Array.isArray(record.scopes) || !record.scopes.every((scope) => typeof scope === 'string' && scope.length > 0))
  ) {
    return false;
  }
  if (record.expiresAt !== undefined && (typeof record.expiresAt !== 'number' || !Number.isFinite(record.expiresAt))) { return false; }
  try {
    normalizeGatewayOrigin(record.gatewayUrl);
  } catch {
    return false;
  }
  return true;
}

function isTokenStore(value: unknown): value is TokenStore {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return false; }
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !record.tokens || typeof record.tokens !== 'object' || Array.isArray(record.tokens)) {
    return false;
  }
  return Object.entries(record.tokens as Record<string, unknown>).every(([key, entry]) => {
    if (!isApiTokenEntry(entry)) { return false; }
    try {
      return normalizeGatewayOrigin(entry.gatewayUrl) === key;
    } catch {
      return false;
    }
  });
}
