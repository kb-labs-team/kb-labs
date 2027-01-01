import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { PluginError, type BaseDocument, type PluginContextV3 } from '@kb-labs/sdk';
import type { ProjectToolApproval } from '../../contracts/events.js';
import { isDelegatedPrincipal, resolveCallerUserId } from '../../rest/handlers/operator-gate.js';
import { parseSafeReadOnlyCommand } from './safe-commands.js';
import type { ToolAuthorityRequest } from './tool-authority.js';

const collection = 'tool_approvals';
export type Approval = Omit<ProjectToolApproval, 'id' | 'grantedAt'>;
interface ApprovalRecord extends BaseDocument, ProjectToolApproval {
  scope: string;
  version: 2;
  userId: string;
}

function publicApproval({ id, command, cwd, grantedAt }: ApprovalRecord): ProjectToolApproval {
  return { id, command, cwd, ...(grantedAt ? { grantedAt } : {}) };
}

/**
 * Use only host identity and the plugin's governed collection.
 * v2 scope strictly includes authenticated `userId` so Alice's saved commands
 * never authorize Bob in a shared secured project; legacy ownerless v1 records
 * are ignored fail-closed.
 */
export function projectToolApprovals(
  ctx: Pick<PluginContextV3, 'tenantId' | 'projectId' | 'hostContext' | 'cwd' | 'platform' | 'caller'>,
) {
  function resolveScope(): string | null {
    if (isDelegatedPrincipal(ctx)) { return null; }
    const userId = resolveCallerUserId(ctx);
    if (!userId) { return null; }
    const tenant = ctx.tenantId ?? (ctx.hostContext?.host === 'rest' ? ctx.hostContext.tenantId : undefined);
    return createHash('sha256').update(JSON.stringify([
      'v2', tenant ?? null, ctx.projectId ?? null, userId, realpathSync(ctx.cwd),
    ])).digest('hex');
  }

  async function database() {
    const docs = ctx.platform.documentDatabase;
    if (!docs) {
      throw new PluginError(
        'Project command permissions are unavailable. Configure a document database.',
        'KB_RUNTIME_INPUT_INVALID',
        { reason: 'database_unavailable' },
      );
    }
    await docs.ensureCollection(collection, { indexes: [{ path: 'scope' }] });
    return docs;
  }

  function candidate(request: ToolAuthorityRequest): Approval {
    const { command, cwd = '.' } = request.input;
    const invalidDirectory = () => new PluginError('Choose an existing directory inside the project.',
      'KB_RUNTIME_INPUT_INVALID', { reason: 'invalid_working_directory' }, 'Enter a project-relative path, or use . for the project root.');
    if (!request.workingDir || typeof cwd !== 'string' || cwd.split(sep).includes('..')) { throw invalidDirectory(); }
    let dir: string;
    try {
      dir = realpathSync(resolve(request.workingDir, cwd.trim()));
    } catch { throw invalidDirectory(); }
    const path = relative(realpathSync(ctx.cwd), dir);
    if (isAbsolute(path) || path.startsWith('..') || !statSync(dir).isDirectory()) { throw invalidDirectory(); }
    const parsed = parseSafeReadOnlyCommand(
      { command, cwd: path || '.', workingDir: ctx.cwd },
      { allowEcho: false },
    );
    if (!parsed) {
      throw new PluginError('Only exact bounded read-only commands such as git status or git diff --stat can be saved for a project.',
        'KB_RUNTIME_INPUT_INVALID', { reason: 'invalid_read_only_command' }, 'Remove wildcards, script invocations, and arbitrary arguments.');
    }
    return { command: parsed.normalizedCommand, cwd: parsed.canonicalCwd };
  }

  return {
    async list() {
      const activeScope = resolveScope();
      if (!activeScope) { return []; }
      const docs = await database();
      const records = await docs.find<ApprovalRecord>(collection, { scope: activeScope, version: 2 });
      return records
        .filter(r => r.version === 2 && Boolean(r.userId) && r.scope === activeScope)
        .map(publicApproval);
    },
    async remove(id: string) {
      const activeScope = resolveScope();
      if (!activeScope) { return false; }
      const docs = await database();
      return (await docs.deleteMany<ApprovalRecord>(collection, { scope: activeScope, version: 2, id })) > 0;
    },
    candidate,
    async allows(request: ToolAuthorityRequest) {
      const activeScope = resolveScope();
      if (!activeScope) { return false; }
      let operation: Approval;
      try {
        operation = candidate(request);
      } catch {
        return false;
      }
      const docs = await database();
      const filter = { scope: activeScope, version: 2 as const, ...operation };
      const [record] = await docs.find<ApprovalRecord>(collection, filter, { limit: 1 });
      if (!record || record.version !== 2 || !record.userId || record.scope !== activeScope) { return false; }
      const current = candidate(request);
      return record.command === current.command && record.cwd === current.cwd && record.scope === resolveScope();
    },
    async add(operation: Approval) {
      const activeScope = resolveScope();
      const userId = resolveCallerUserId(ctx);
      if (!activeScope || !userId) {
        throw new PluginError(
          'Human operator authentication is required to save project command permissions.',
          'KB_AUTH_FORBIDDEN',
          { permission: 'human user session' },
        );
      }
      if (isAbsolute(operation.cwd.trim())) {
        throw new PluginError('The directory must be relative to the project root.', 'KB_RUNTIME_INPUT_INVALID', { reason: 'invalid_working_directory' });
      }
      const verified = candidate({
        name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: ctx.cwd, input: { ...operation },
      });
      const docs = await database();
      const filter = { scope: activeScope, version: 2 as const, userId, ...verified };
      const result = await docs.updateOne<ApprovalRecord>(
        collection,
        filter,
        { $set: { ...filter, grantedAt: new Date().toISOString() } },
        { upsert: true },
      );
      if (!result) {
        throw new PluginError('Could not save this project command. Try again.', 'KB_RUNTIME_EXECUTION_FAILED', { reason: 'save_failed' });
      }
      return publicApproval(result);
    },
  };
}
