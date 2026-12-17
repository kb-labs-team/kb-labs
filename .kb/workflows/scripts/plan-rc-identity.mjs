/** Plan an immutable RC identity. This function never creates or pushes Git refs. */
export function planRcIdentity({ version, number, commit }) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) ||
      !Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{40}$/.test(commit ?? '')) {
    throw new Error('A final version, positive RC number and full source commit are required');
  }
  return { version, commit, candidateId: `platform-${version}-rc.${number}`, tag: `platform-v${version}-rc.${number}` };
}
