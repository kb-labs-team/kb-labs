import { describe, expect, it } from 'vitest';
import { canBindResolvedProjectIdToGateway, shouldUseInstalledProjectRuntime } from '../project-runtime-routing.js';

describe('installed project runtime routing', () => {
  it('selects the host-owned route only for a verified installed secured project', () => {
    expect(shouldUseInstalledProjectRuntime({
      accessMode: 'secured', projectScope: 'required', installationId: 'install-a',
    })).toBe(true);
  });

  it.each([
    { accessMode: 'local', projectScope: 'required' as const, installationId: 'install-a' },
    { accessMode: 'secured', projectScope: 'platform' as const, installationId: 'install-a' },
    { accessMode: 'secured', projectScope: 'required' as const },
    { accessMode: 'secured', projectScope: 'required' as const, installationId: 'install-a', explicitGatewayUrl: 'https://other.test' },
  ])('preserves existing routing for $accessMode scope=$projectScope explicit=$explicitGatewayUrl', (input) => {
    expect(shouldUseInstalledProjectRuntime(input)).toBe(false);
  });
});

describe('project context gateway trust', () => {
  it('allows the default loopback target and a verified installed Gateway', () => {
    expect(canBindResolvedProjectIdToGateway({
      gatewayUrl: 'http://127.0.0.1:4020', verifiedInstalledProjectRoute: false,
    })).toBe(true);
    expect(canBindResolvedProjectIdToGateway({
      gatewayUrl: 'https://gateway.example.test', verifiedInstalledProjectRoute: true,
    })).toBe(true);
  });

  it.each([
    'https://127.0.0.1.example.test:4020',
    'https://localhost.attacker.test:4020',
    'file://localhost/tmp/gateway',
    'not a URL',
  ])('does not trust spoofed or invalid host %s', (gatewayUrl) => {
    expect(canBindResolvedProjectIdToGateway({
      gatewayUrl, verifiedInstalledProjectRoute: false,
    })).toBe(false);
  });

  it('does not bind a locally resolved ID when a Gateway URL is explicit, even on loopback', () => {
    expect(canBindResolvedProjectIdToGateway({
      gatewayUrl: 'http://127.0.0.1:4020',
      explicitGatewayUrl: 'http://127.0.0.1:4020',
      verifiedInstalledProjectRoute: false,
    })).toBe(false);
  });
});
