export type QAProposalTrigger =
  | 'expectation_change'
  | 'scope_relaxation'
  | 'new_case'
  | 'unmapped_surface';

export type QAProposalStatus = 'pending' | 'accepted' | 'deferred' | 'superseded';

export interface QAProposalOption {
  value: string;
  label: string;
  description: string;
  recommended?: boolean;
}

export interface QAApprovalReceipt {
  schema: 'kb.qa-approval/v1';
  proposalId: string;
  repositoryId: string;
  projectId: string;
  caseId?: string;
  surfaceId?: string;
  changeDigest: string;
  policyDigest: string;
  selectedOption: string;
  decidedByPrincipalId: string;
  decidedByUserId?: string;
  decidedAt: string;
  receiptDigest: string;
}

export interface QAProposal {
  id: string;
  tenantId: string;
  projectId: string;
  repositoryId: string;
  caseId?: string;
  stepId?: string;
  surfaceId?: string;
  module: string;
  title: string;
  reason: string;
  trigger: QAProposalTrigger;
  proposedDiff?: string;
  options: QAProposalOption[];
  selectedOption?: string;
  decisionNote?: string;
  baseSha?: string;
  headSha?: string;
  changeDigest: string;
  policyDigest: string;
  authorPrincipalId: string;
  authorPrincipalType: string;
  authorSource?: string;
  authorUserId?: string;
  decidedByPrincipalId?: string;
  decidedByUserId?: string;
  decidedAt?: string;
  activityId?: string;
  interactionId?: string;
  approvalReceipt?: QAApprovalReceipt;
  status: QAProposalStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
}
