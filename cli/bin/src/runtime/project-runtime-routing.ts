/** Select the installed host-owned command route only after topology verification and project scope resolution. */
export function shouldUseInstalledProjectRuntime(input: {
  accessMode: unknown;
  projectScope: 'platform' | 'required';
  installationId?: string;
  explicitGatewayUrl?: string;
}): boolean {
  return input.accessMode === 'secured'
    && input.projectScope === 'required'
    && Boolean(input.installationId)
    && input.explicitGatewayUrl === undefined;
}

/**
 * A locally resolved project ID may accompany a plugin's service request only
 * to the verified installed host or to the default loopback Gateway. Explicit
 * overrides and non-loopback URLs are not proof that the remote is trusted.
 */
export function canBindResolvedProjectIdToGateway(input: {
  gatewayUrl: string;
  explicitGatewayUrl?: string;
  verifiedInstalledProjectRoute: boolean;
}): boolean {
  if (input.explicitGatewayUrl !== undefined) {return false;}
  if (input.verifiedInstalledProjectRoute) {return true;}

  try {
    const url = new URL(input.gatewayUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {return false;}
    const host = url.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}
