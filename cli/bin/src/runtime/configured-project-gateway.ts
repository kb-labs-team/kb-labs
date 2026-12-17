import { createProjectRegistry } from '@kb-labs/core-project-registry';
import { gatewayApiFetch } from '@kb-labs/sdk/gateway';
import type { CliGatewayTarget } from '@kb-labs/core-platform';

interface ConfirmationInput {
  /** Target returned by resolveActiveGateway without an explicit override. */
  target: CliGatewayTarget;
  explicitGatewayUrl: string;
  projectId: string;
  env: NodeJS.ProcessEnv;
}

function normalizedUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {return undefined;}
    return url.href.replace(/\/$/, '');
  } catch {return undefined;}
}

export function matchesConfiguredGatewayUrl(configured: string, explicit: string): boolean {
  const address = normalizedUrl(configured);
  return address !== undefined && address === normalizedUrl(explicit);
}

/** Confirm the installed Host owns the same active project before binding an override. */
export async function confirmConfiguredProjectGateway(input: ConfirmationInput): Promise<boolean> {
  const { target, explicitGatewayUrl, projectId, env } = input;
  const address = normalizedUrl(target.gatewayUrl);
  if (!target.installationId || !address || !matchesConfiguredGatewayUrl(address, explicitGatewayUrl)) {return false;}
  const local = await createProjectRegistry({ env }).get(projectId);
  if (local.project.id !== projectId || local.project.status !== 'active' || !local.pathExists) {return false;}
  const response = await gatewayApiFetch(`${address}/api/v1/projects/${encodeURIComponent(projectId)}`, {}, {
    gatewayUrl: target.gatewayUrl,
    platformRoot: target.platformRoot,
  });
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || !('ok' in body) || body.ok !== true || !('data' in body)) {return false;}
  const record = body.data;
  return !!record && typeof record === 'object'
    && 'id' in record && record.id === projectId
    && 'path' in record && record.path === local.project.path
    && 'status' in record && record.status === 'active'
    && 'pathExists' in record && record.pathExists === true;
}
