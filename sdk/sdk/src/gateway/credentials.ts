/**
 * @module cli-core/gateway/credentials
 *
 * Manages origin-keyed Gateway machine credentials stored in ~/.kb/credentials.json.
 * Transparently reads legacy single-object files for backward compatibility.
 * File permissions: 0o600 (owner read/write only), written atomically.
 */

import { promises as fs } from 'node:fs';
import { credentialsFilePath } from '@kb-labs/core-platform';
import type { GatewayCredentials, ICredentialsManager } from './types.js';
import { isSavedCredentialBase, readSavedAuthFile, writeSavedAuthFile } from './saved-auth-file.js';
import { credentialMatchesGatewayOrigin } from './auth-origin.js';

type CredentialsStore = { version: 1; credentials: GatewayCredentials[] };

export class CredentialsManager implements ICredentialsManager {
  private readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath ?? credentialsFilePath();
  }

  getFilePath(): string {
    return this.filePath;
  }

  async load(gatewayUrl?: string): Promise<GatewayCredentials | null> {
    const store = await this.readStore();
    const matches = store.credentials.filter(
      (credential) => !gatewayUrl || credentialMatchesGatewayOrigin(credential.gatewayUrl, gatewayUrl),
    );
    return matches.length === 1 ? matches[0] ?? null : null;
  }

  async list(): Promise<GatewayCredentials[]> {
    return (await this.readStore()).credentials;
  }

  async save(credentials: GatewayCredentials): Promise<void> {
    const store = await this.readStore();
    const next = store.credentials.filter(
      (saved) => !credentialMatchesGatewayOrigin(saved.gatewayUrl, credentials.gatewayUrl),
    );
    next.push(credentials);
    await writeSavedAuthFile(this.filePath, { version: 1, credentials: next } satisfies CredentialsStore);
  }

  async clear(gatewayUrl?: string): Promise<void> {
    if (gatewayUrl) {
      const store = await this.readStore();
      const next = store.credentials.filter(
        (saved) => !credentialMatchesGatewayOrigin(saved.gatewayUrl, gatewayUrl),
      );
      if (next.length === store.credentials.length) { return; }
      if (next.length === 0) { return this.removeFile(); }
      await writeSavedAuthFile(this.filePath, { version: 1, credentials: next } satisfies CredentialsStore);
      return;
    }
    await this.removeFile();
  }

  private async removeFile(): Promise<void> {
    try {
      await fs.unlink(this.filePath);
    } catch {
      // file doesn't exist — ok
    }
  }

  private async readStore(): Promise<CredentialsStore> {
    const value = await readSavedAuthFile(this.filePath, '.kb/credentials.json', isCredentialsStore);
    if (!value) { return { version: 1, credentials: [] }; }
    // A single credential is the legacy on-disk format used before origin-scoped credentials.
    return isGatewayCredentials(value)
      ? { version: 1, credentials: [value] }
      : value;
  }
}

function isGatewayCredentials(value: unknown): value is GatewayCredentials {
  if (!isSavedCredentialBase(value)) { return false; }
  const record = value as GatewayCredentials;
  return (record.handle === undefined || typeof record.handle === 'string')
    && (record.namespaceId === undefined || typeof record.namespaceId === 'string');
}

function isCredentialsStore(value: unknown): value is CredentialsStore | GatewayCredentials {
  if (isGatewayCredentials(value)) { return true; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return false; }
  const record = value as Record<string, unknown>;
  return record.version === 1 && Array.isArray(record.credentials) && record.credentials.every(isGatewayCredentials);
}
