/** Identity recorded by a verified release build and its gate run. */
export interface CandidateIdentity {
  candidateId: string;
  commit: string;
  runId: string;
  gateRunId: string;
  bundleDigest: string;
}

/** Compare promotion input to trusted build evidence supplied by the caller. */
export function verifyCandidateIdentity(recorded: CandidateIdentity, requested: CandidateIdentity): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(recorded.candidateId) &&
    /^[a-f0-9]{40}$/.test(recorded.commit) &&
    /^[0-9]+$/.test(recorded.runId) &&
    /^[0-9]+$/.test(recorded.gateRunId) &&
    /^[a-f0-9]{64}$/.test(recorded.bundleDigest) &&
    recorded.candidateId === requested.candidateId &&
    recorded.commit === requested.commit &&
    recorded.runId === requested.runId &&
    recorded.gateRunId === requested.gateRunId &&
    recorded.bundleDigest === requested.bundleDigest;
}

/** Reserved for the RC flow until a verified promotion receipt is available. */
export function isReservedRcCandidateId(id: string): boolean {
  return /^platform-\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(id);
}
