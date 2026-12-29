import type { ToolPack } from '../../contracts/tool-pack.js';
import type { VerificationGuidance } from '../middleware/builtin/factsheet-middleware.js';

/** The host selects a fixed check. Model input never selects an implementation or scope. */
export interface VerificationRequest {
  readonly selection: string;
  open(root: string, selection: string, signal: AbortSignal): Promise<VerificationProfile>;
}

export interface VerificationProfile {
  readonly name: string;
  /** Only fixed, isolated, no-input checks can run under the selected offline scope. */
  readonly isolated?: boolean;
  readonly guidance?: VerificationGuidance;
  readonly pack: ToolPack;
  readonly changedOnly?: boolean;
  readonly instructions: string;
  close(): Promise<void>;
}
