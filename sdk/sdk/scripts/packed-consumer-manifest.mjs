export function packedConsumerManifest(fixture, sdkVersion) {
  if (fixture.dependencies?.['@kb-labs/sdk'] !== 'workspace:*' || !sdkVersion) {
    throw new Error('Packed consumer must reference the current workspace SDK.');
  }
  return {
    ...fixture,
    dependencies: { ...fixture.dependencies, '@kb-labs/sdk': sdkVersion },
  };
}
