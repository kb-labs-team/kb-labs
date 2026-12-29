export type QAClaimTrust = 'trusted' | 'untrusted';

export type QASurfaceKind =
  | 'cli'
  | 'rest'
  | 'plugin'
  | 'adapter'
  | 'kb-create'
  | 'e2e';

export type QACaseCategory =
  | 'in-release'
  | 'release-debt'
  | 'backlog'
  | 'internal'
  | 'unclassified'
  | 'archived';

export type QAVerificationStatus =
  | 'verified'
  | 'failed'
  | 'skipped'
  | 'no-run'
  | 'unit-only'
  | 'uncovered'
  | 'archived';

export interface QADiscoveredSurface {
  id: string;
  kind: QASurfaceKind;
  label: string;
  summary: string;
  module: string;
  sourcePath: string;
  coveredByCaseIds: string[];
}

export interface QAModuleSummary {
  id: string;
  label: string;
  totalCases: number;
  inReleaseCases: number;
  verifiedReleaseCases: number;
  blockerCases: number;
  outsideReleaseCases: number;
  archivedCases: number;
  localRequiredSteps: number;
  localVerifiedSteps: number;
  securedRequiredSteps: number;
  securedVerifiedSteps: number;
  unmappedSurfaces: number;
}
