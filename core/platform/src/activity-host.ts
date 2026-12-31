import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ActivityError, ActivityService, ACTIVITY_OPERATIONS, activityPermissionForOperation, type ActivityContext, type ActivityOperation } from './activity.js';
import type { IPluginActivity } from './plugin-activity.js';
import type { IConfig } from './adapters/config.js';
import { createConfiguredActivityService } from './activity-runtime.js';
import type { IDocumentDatabase } from './adapters/database.js';

const secret = randomBytes(32);
export interface ActivityScopeIdentity {
  tenantId: string;
  projectId: string;
  pluginId: string;
  parentId?: string;
  permissions: Array<'activity.read' | 'activity.publish' | 'activity.update'>;
  readSources?: string[];
}
export interface IActivityHost {
  call(scope: string, operation: ActivityOperation, input: unknown): Promise<unknown>;
}
function signature(payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}
/** Issued by the execution host after it has resolved the plugin and project. */
export function issueActivityScope(identity: ActivityScopeIdentity): string {
  const payload = Buffer.from(JSON.stringify(identity)).toString('base64url');
  return payload + '.' + signature(payload);
}
function verifyScope(scope: string): ActivityScopeIdentity {
  const [payload, sig, extra] = typeof scope === 'string' ? scope.split('.') : [];
  if (!payload || !sig || extra !== undefined) { throw new ActivityError('UNAUTHENTICATED', 'Invalid Activity scope.', 'Use the execution host scope.'); }
  const expected = Buffer.from(signature(payload));
  const supplied = Buffer.from(sig);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    throw new ActivityError('UNAUTHENTICATED', 'Invalid Activity scope.', 'Use the execution host scope.');
  }
  const identity = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as ActivityScopeIdentity;
  if (!identity.tenantId || !identity.projectId || !identity.pluginId) {
    throw new ActivityError('UNAUTHENTICATED', 'Incomplete Activity scope.', 'Select a project.');
  }
  return identity;
}
/** Execute each operation in a host-side transaction. No database transaction crosses IPC. */
export class ActivityHost implements IActivityHost {
  private service?: Promise<ActivityService>;
  private readonly access = new WeakMap<ActivityContext, { identity: ActivityScopeIdentity; operation: ActivityOperation }>();
  constructor(private readonly docs: IDocumentDatabase, private readonly config?: IConfig) {}

  async call(scope: string, operation: ActivityOperation, input: unknown): Promise<unknown> {
    const identity = verifyScope(scope);
    if (!['activity.create', 'activity.update', 'activity.event.publish', 'activity.interaction.open', 'activity.read', 'activity.snapshot', 'activity.children', 'activity.changes', 'activity.interaction.pull', 'activity.interaction.acknowledge'].includes(operation) || !ACTIVITY_OPERATIONS.includes(operation) || !input || typeof input !== 'object' || Array.isArray(input)) {
      throw new ActivityError('INVALID_INPUT', 'Invalid Activity operation.', 'Check the operation input.');
    }
    const data = input as Record<string, unknown>;
    const context: ActivityContext = {
      tenantId: identity.tenantId, projectId: identity.projectId, actorId: identity.pluginId, actorType: 'machine',
      // Internal record checks also read the publisher's own records during writes.
      permissions: [...new Set<string>([...identity.permissions, 'activity.read'])],
      authorizationVersion: JSON.stringify([
        [...identity.permissions].sort(), [...(identity.readSources ?? [])].sort(), identity.parentId,
      ]),
    };
    const required = activityPermissionForOperation(operation);
    if (!identity.permissions.some(permission => permission === required)) {
      throw new ActivityError('FORBIDDEN', 'Activity operation is not permitted.', 'Request the required plugin permission.');
    }
    if (operation === 'activity.interaction.open' && data.surface !== undefined) {
      const surface = data.surface;
      const ownerId = surface && typeof surface === 'object' && !Array.isArray(surface)
        ? (surface as Record<string, unknown>).ownerId
        : undefined;
      if (typeof ownerId !== 'string' || ownerId.trim() !== identity.pluginId) {
        throw new ActivityError('FORBIDDEN', 'Surface owner must match the authenticated plugin.', 'Publish interactions with a surface owned by your own plugin.');
      }
    }
    this.access.set(context, { identity, operation });
    const scoped = operation === 'activity.create'
      ? { ...data, source: identity.pluginId, parentId: data.parentId ?? identity.parentId }
      : operation === 'activity.event.publish'
        ? { ...data, source: identity.pluginId, activityId: data.activityId ?? identity.parentId }
        : data;
    this.service ??= createConfiguredActivityService(this.docs, this.config, {
      authorize: (ctx, action, resource) => {
        if (!resource) { return true; }
        const access = this.access.get(ctx);
        if (!access) { return false; }
        const { identity: scope, operation: op } = access;
        const source = 'source' in resource ? resource.source : resource.owner;
        if (resource.owner === scope.pluginId) { return true; }
        if (action === 'activity.read') {
          return !!scope.readSources?.some(item => item === '*' || item === source) ||
            (resource.recordType === 'activity' && resource.id === scope.parentId &&
              (op === 'activity.create' || op === 'activity.event.publish'));
        }
        return action === 'activity.publish' && resource.recordType === 'activity' &&
          resource.id === scope.parentId && (op === 'activity.create' || op === 'activity.event.publish');
      },
    }).catch(error => {
      this.service = undefined;
      throw error;
    });
    return (await this.service).execute(context, operation, scoped);
  }
}

/** Bind the typed plugin surface to the host-issued execution scope. */
export function bindPluginActivity(host: IActivityHost, scope: string): IPluginActivity {
  const call = <T>(operation: ActivityOperation, input: unknown): Promise<T> =>
    host.call(scope, operation, input) as Promise<T>;
  return {
    create: input => call('activity.create', input),
    update: input => call('activity.update', input),
    publishEvent: input => call('activity.event.publish', input),
    openInteraction: input => call('activity.interaction.open', input),
    read: id => call('activity.read', { id }),
    snapshot: input => call('activity.snapshot', input),
    children: (parentId, page = {}) => call('activity.children', { parentId, ...page }),
    changes: (cursor, pageSize) => call('activity.changes', { cursor, pageSize }),
    pullAnswers: (input = {}) => call('activity.interaction.pull', input),
    acknowledgeInteraction: (id, outcome, requestKey) => call('activity.interaction.acknowledge', { id, outcome, requestKey }),
  };
}
