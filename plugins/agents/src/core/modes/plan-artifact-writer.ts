import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { TaskPlan } from '../../contracts/index.js';
import { PlanDocumentService } from '../planning/plan-document-service.js';
import { SessionManager } from '../planning/session-manager.js';

export interface PlanArtifactWriteResult {
  planPath: string;
  documentPath: string;
  markdown: string;
}

export class PlanArtifactWriter {
  constructor(
    private readonly workingDir: string,
    private readonly sessionManager = new SessionManager(workingDir),
    private readonly documentService = new PlanDocumentService(workingDir),
  ) {}

  async write(sessionId: string, plan: TaskPlan): Promise<PlanArtifactWriteResult> {
    const planPath = this.sessionManager.getSessionPlanPath(sessionId);
    await fs.mkdir(path.dirname(planPath), { recursive: true });
    const pending = planPath + '.' + randomUUID() + '.tmp';
    const draft = await this.documentService.createDraft(plan);
    try {
      await fs.writeFile(pending, JSON.stringify(plan, null, 2), { encoding: 'utf-8', flag: 'wx' });
      await fs.rename(pending, planPath);
    } finally {
      await fs.rm(pending, { force: true });
    }
    return {
      planPath,
      documentPath: draft.path,
      markdown: draft.markdown,
    };
  }
}
