export function rewriteCanaryPlanVersions(plan, commitSha, mode) {
  const short = commitSha.slice(0, 9);
  for (const item of plan.packages) {
    if (item.nextVersion.includes('-canary.')) {
      // SHA prefixes are hexadecimal; an all-numeric prefix with a leading
      // zero is not a valid numeric SemVer pre-release identifier.
      const suffix = mode === 'preflight' ? `-preflight.sha${short}` : `-canary.${short}`;
      item.nextVersion = item.nextVersion.replace(/-canary\.[^.]+$/, suffix);
    }
  }
  return plan;
}
