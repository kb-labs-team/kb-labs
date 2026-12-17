/** Extract artifact identities from the complete GitHub run artifact listing. */
export function collectRcArtifactIdentities(list, candidateId, runId) {
  if (!Array.isArray(list?.artifacts) || list.total_count !== list.artifacts.length) throw new Error('Incomplete artifact listing');
  const result = {};
  for (const [prefix, idKey, digestKey] of [
    ['release-candidate', 'artifactId', 'archiveDigest'],
    ['marketplace-candidate', 'marketplaceArtifactId', 'marketplaceArchiveDigest'],
    ['oci-candidate', 'ociArtifactId', 'ociArchiveDigest'],
    ['rc-smoke', 'smokeArtifactId', 'smokeArchiveDigest'],
  ]) {
    const matches = list.artifacts.filter(item => item.name === `${prefix}-${candidateId}`);
    const item = matches[0];
    if (matches.length !== 1 || item.expired !== false || String(item.workflow_run?.id) !== runId ||
        !/^\d+$/.test(String(item.id)) || !/^sha256:[a-f0-9]{64}$/.test(item.digest ?? '')) throw new Error(`Invalid ${prefix} artifact`);
    result[idKey] = String(item.id);
    result[digestKey] = item.digest.slice(7);
  }
  if (new Set([result.artifactId, result.marketplaceArtifactId, result.ociArtifactId, result.smokeArtifactId]).size !== 4) throw new Error('Duplicate artifact IDs');
  return result;
}
