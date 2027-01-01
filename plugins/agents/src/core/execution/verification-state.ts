import type { ToolVerificationResult, ToolVerificationRole } from '../../contracts/tool-pack.js';

type VerificationStatus = 'pending' | 'passed' | 'failed';

interface VerificationObservation {
  toolName: string;
  verification?: ToolVerificationRole;
  result?: ToolVerificationResult;
  /** A dispatched action may have changed what the verifier checks. */
  mutates: boolean;
  singleCall: boolean;
}

/** Tracks the selected check for the current state of the run's work. */
export class VerificationState {
  private currentStatus?: VerificationStatus;

  constructor(private readonly requiredTool?: string, requireInitially = false) {
    if (requiredTool && requireInitially) { this.currentStatus = 'pending'; }
  }

  get status(): VerificationStatus | undefined {
    return this.currentStatus;
  }

  get needsVerification(): boolean {
    return this.currentStatus === 'pending' || this.currentStatus === 'failed';
  }

  observe({ toolName, verification, result, mutates, singleCall }: VerificationObservation): void {
    if (!this.requiredTool) { return; }
    if (mutates) {
      this.currentStatus = 'pending';
      return;
    }
    if (this.currentStatus && toolName === this.requiredTool && verification) {
      this.currentStatus = singleCall && result?.success && verification.hasEvidence(result) ? 'passed' : 'failed';
    }
  }
}
