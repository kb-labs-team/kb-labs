/**
 * Browser-side client for Marketplace trust grants, multi-registry sources,
 * and authoritative PermissionDiffGate preflight (`S-433`, `S-434.1`).
 */

import { getCsrfHeaders } from '@/auth/http-client';

export type TrustTier = 'official' | 'verified-org' | 'community' | 'trusted-local' | 'untrusted';

export interface MarketplaceTrustGrantRecord {
  id: string;
  kind: string;
  scope: 'platform' | 'project';
  projectId?: string;
  mode: 'pinned' | 'live-dev-path';
  version: string;
  artifactSha256?: string;
  resolvedPath?: string;
  source: string;
  keyId?: string;
  permissionsFingerprint: string;
  grantedAt: string;
  grantedBy: string;
}

export interface MarketplaceSourceRecord {
  kind: 'registry' | 'npm';
  name: string;
  tier: 'official' | 'corporate' | 'community';
  url: string;
  keyFingerprint?: string;
  hasAuthToken: boolean;
}

export interface PermissionPlanResult {
  canonicalId: string;
  kind: string;
  scope: 'platform' | 'project';
  source: string;
  targetVersion: string;
  targetDigest: string;
  currentPermissions: string[];
  nextPermissions: string[];
  addedPermissions: string[];
  removedPermissions: string[];
  permissionsFingerprint: string;
  requiresApproval: boolean;
}

const API_BASE = '/api/v1/marketplace';

async function readJsonEnvelope<T>(res: Response): Promise<T> {
  const body = await res.json().catch(() => ({})) as { ok?: boolean; data?: T; error?: { message?: string } };
  if (!res.ok) {
    throw new Error(body?.error?.message ?? `Marketplace request failed (${res.status})`);
  }
  return (body.data ?? body) as T;
}

export async function fetchTrustStore(): Promise<{ schema: string; grants: MarketplaceTrustGrantRecord[]; topology: 'local' | 'secured' }> {
  const res = await fetch(`${API_BASE}/trust`, { credentials: 'same-origin' });
  return readJsonEnvelope(res);
}

export async function grantPackageTrust(input: {
  id: string;
  kind: string;
  scope: 'platform' | 'project';
  projectId?: string;
  mode: 'pinned' | 'live-dev-path';
  version: string;
  artifactSha256?: string;
  resolvedPath?: string;
  source: string;
  keyId?: string;
  permissions?: unknown;
  isLinked?: boolean;
}): Promise<{ grant: MarketplaceTrustGrantRecord }> {
  const res = await fetch(`${API_BASE}/trust/grant`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
    body: JSON.stringify(input),
  });
  return readJsonEnvelope(res);
}

export async function revokePackageTrust(input: {
  id: string;
  kind?: string;
  scope?: 'platform' | 'project';
  projectId?: string;
}): Promise<{ revoked: boolean; requiresReload: boolean }> {
  const res = await fetch(`${API_BASE}/trust/revoke`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
    body: JSON.stringify(input),
  });
  return readJsonEnvelope(res);
}

export async function fetchMarketplaceSources(): Promise<{ sources: MarketplaceSourceRecord[] }> {
  const res = await fetch(`${API_BASE}/sources`, { credentials: 'same-origin' });
  return readJsonEnvelope(res);
}

export async function addMarketplaceSource(input: {
  name: string;
  url: string;
  signingPublicKey: string;
  tier: 'official' | 'corporate' | 'community';
  authToken?: string;
}): Promise<{ source: MarketplaceSourceRecord; sources: MarketplaceSourceRecord[] }> {
  const res = await fetch(`${API_BASE}/sources`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
    body: JSON.stringify(input),
  });
  return readJsonEnvelope(res);
}

export async function removeMarketplaceSource(name: string): Promise<{ removed: string; sources: MarketplaceSourceRecord[] }> {
  const res = await fetch(`${API_BASE}/sources/${encodeURIComponent(name)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: getCsrfHeaders(),
  });
  return readJsonEnvelope(res);
}

export async function planPackageChange(input: {
  canonicalId: string;
  kind?: string;
  scope: 'platform' | 'project';
  projectId?: string;
  source?: string;
  targetVersion?: string;
  targetDigest?: string;
  currentPermissions?: unknown;
  nextPermissions?: unknown;
}): Promise<PermissionPlanResult> {
  const res = await fetch(`${API_BASE}/packages/plan`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
    body: JSON.stringify(input),
  });
  return readJsonEnvelope(res);
}
