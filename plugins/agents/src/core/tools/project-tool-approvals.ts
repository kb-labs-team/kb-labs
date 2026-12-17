import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { PluginError, type BaseDocument, type PluginContextV3 } from '@kb-labs/sdk';
import type { ProjectToolApproval } from '../../contracts/events.js';
import { eligibleForAutomaticExecution, type ToolAuthorityRequest } from './tool-authority.js';

const collection = 'tool_approvals';
export type Approval = Omit<ProjectToolApproval, 'id'>;
interface ApprovalRecord extends BaseDocument, ProjectToolApproval { scope: string }

function publicApproval({ id, command, cwd }: ApprovalRecord): ProjectToolApproval {
  return { id, command, cwd };
}

/** Use only host identity and the plugin's governed collection. No repository
 * file, chat context, or tool argument can select the project or tenant. */
export function projectToolApprovals(ctx: Pick<PluginContextV3, 'tenantId' | 'projectId' | 'hostContext' | 'cwd' | 'platform'>) {
  function scope() {
    const tenant = ctx.tenantId ?? (ctx.hostContext?.host === 'rest' ? ctx.hostContext.tenantId : undefined);
    return createHash('sha256').update(JSON.stringify([
      tenant ?? null, ctx.projectId ?? null, realpathSync(ctx.cwd),
    ])).digest('hex');
  }
  async function database() {
    const docs = ctx.platform.documentDatabase;
    if (!docs) { throw new Error('Project command permissions are unavailable. Configure a document database.'); }
    await docs.ensureCollection(collection, { indexes: [{ path: 'scope' }] });
    return docs;
  }
  function candidate(request: ToolAuthorityRequest): Approval {
    const { command, cwd = '.' } = request.input;
    const invalidDirectory = () => new PluginError('Choose an existing directory inside the project.',
      'KB_RUNTIME_INPUT_INVALID', undefined, 'Enter a project-relative path, or use . for the project root.');
    if (!request.workingDir || typeof cwd !== 'string' || cwd.split(sep).includes('..')) { throw invalidDirectory(); }
    let dir: string;
    try {
      dir = realpathSync(resolve(request.workingDir, cwd.trim()));
    } catch { throw invalidDirectory(); }
    const path = relative(realpathSync(ctx.cwd), dir);
    if (isAbsolute(path) || path.startsWith('..') || !statSync(dir).isDirectory()) { throw invalidDirectory(); }
    if (typeof command !== 'string' || !eligibleForAutomaticExecution(request) ||
        command.split('&&').some(part => part.trim().startsWith('echo '))) {
      throw new PluginError('Only exact routine commands such as git status or pwd can be saved.',
        'KB_RUNTIME_INPUT_INVALID', undefined, 'Remove wildcards, script invocations and arbitrary arguments.');
    }
    return { command, cwd: path || '.' };
  }
  return {
    async list() {
      const docs = await database();
      return (await docs.find<ApprovalRecord>(collection, { scope: scope() })).map(publicApproval);
    },
    async remove(id: string) {
      const docs = await database();
      return (await docs.deleteMany<ApprovalRecord>(collection, { scope: scope(), id })) > 0;
    },
    candidate,
    async allows(request: ToolAuthorityRequest) {
      const operation = candidate(request);
      const docs = await database();
      const filter = { scope: scope(), ...operation };
      const [record] = await docs.find<ApprovalRecord>(collection, filter, { limit: 1 });
      if (!record || record.scope !== filter.scope) { return false; }
      const current = candidate(request);
      return record.command === current.command && record.cwd === current.cwd && record.scope === scope();
    },
    async add(operation: Approval) {
      if (isAbsolute(operation.cwd.trim())) {
        throw new PluginError('The directory must be relative to the project root.', 'KB_RUNTIME_INPUT_INVALID');
      }
      const verified = candidate({
        name: 'shell_exec', capability: 'shell', readOnly: false, workingDir: ctx.cwd, input: { ...operation },
      });
      const docs = await database();
      const filter = { scope: scope(), ...verified };
      const result = await docs.updateOne<ApprovalRecord>(collection, filter, { $set: filter }, { upsert: true });
      if (!result) { throw new Error('Could not save this project command. Try again.'); }
      return publicApproval(result);
    },
  };
}
