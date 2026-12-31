type FieldType = 'string' | 'number' | 'object' | 'array' | 'boolean';
type Field = { type: FieldType; description?: string; enum?: readonly string[] };
type Shape = { required: readonly string[]; optional?: readonly string[] };

const fields: Record<string, Field> = {
  source: { type: 'string' }, title: { type: 'string' }, parentId: { type: 'string' },
  activityId: { type: 'string' }, attemptId: { type: 'string' }, id: { type: 'string' }, requestKey: { type: 'string', description: 'Stable key for safe retries of this operation.' },
  expectedVersion: { type: 'number' }, patch: { type: 'object' }, actions: { type: 'array' },
  references: { type: 'array' }, freshnessInterval: { type: 'number', description: 'Freshness interval in milliseconds.' },
  type: { type: 'string' }, summary: { type: 'string' },
  kind: { type: 'string', enum: ['choice', 'form', 'text', 'acknowledgement'] },
  prompt: { type: 'string' }, inputSchema: { type: 'object' }, choices: { type: 'array' },
  expiresAt: { type: 'string' }, humanOnly: { type: 'boolean' }, operatorOnly: { type: 'boolean' },
  surface: { type: 'object', description: 'Optional bounded Studio surface descriptor owned by the interaction publisher.' },
  answer: { type: 'object' },
  view: { type: 'string', enum: ['live', 'inbox', 'history'] }, filters: { type: 'object' },
  pageSize: { type: 'number' }, pageToken: { type: 'string' }, cursor: { type: 'string' },
  action: { type: 'string', enum: ['pause', 'resume', 'cancel', 'retry'] },
  outcome: { type: 'string', enum: ['delivered', 'uncertain', 'rejected', 'acknowledged'] },
  reference: { type: 'object' },
};

const shapes: Record<string, Shape> = {
  'activity.create': { required: ['source', 'title', 'requestKey'], optional: ['parentId', 'actions', 'references', 'freshnessInterval'] },
  'activity.update': { required: ['id', 'expectedVersion', 'patch', 'requestKey'] },
  'activity.read': { required: ['id'] },
  'activity.snapshot': { required: ['view'], optional: ['filters', 'pageSize', 'pageToken'] },
  'activity.children': { required: ['parentId'], optional: ['pageSize', 'pageToken'] },
  'activity.changes': { required: ['cursor'], optional: ['pageSize'] },
  'activity.event.publish': { required: ['source', 'type', 'summary', 'requestKey'], optional: ['references', 'activityId'] },
  'activity.interaction.open': { required: ['activityId', 'kind', 'prompt', 'inputSchema', 'requestKey'], optional: ['choices', 'expiresAt', 'humanOnly', 'operatorOnly', 'surface'] },
  'activity.interaction.answer': { required: ['id', 'expectedVersion', 'answer', 'requestKey'] },
  'activity.interaction.pull': { required: [], optional: ['id', 'pageSize', 'pageToken'] },
  'activity.interaction.acknowledge': { required: ['id', 'outcome', 'requestKey'] },
  'activity.control': { required: ['id', 'action', 'expectedVersion', 'requestKey'] },
  'activity.control.pull': { required: [], optional: ['id', 'pageSize', 'pageToken'] },
  'activity.control.acknowledge': { required: ['id', 'outcome', 'requestKey'], optional: ['attemptId'] },
  'activity.subscribe': { required: ['id', 'requestKey'] },
  'activity.unsubscribe': { required: ['id', 'requestKey'] },
  'activity.subscriptions': { required: [], optional: ['pageSize', 'pageToken'] },
  'activity.notifications': { required: [], optional: ['pageSize', 'pageToken'] },
  'activity.notification.read': { required: ['id', 'requestKey'] },
  'activity.reference.resolve': { required: ['reference'] },
  'activity.cleanup': { required: [], optional: ['requestKey'] },
};

/** Public input descriptions for Activity clients. Server validation remains authoritative. */
export function activityInputSchema(operation: string) {
  const shape = shapes[operation] ?? { required: [] };
  const names = [...shape.required, ...(shape.optional ?? [])];
  const properties = Object.fromEntries(names.map(name => [name,
    // Answers can be text, choice values, forms or booleans.
    name === 'answer' ? { description: 'Answer matching the interaction schema.' }
      : name === 'outcome' && operation === 'activity.update' ? { type: 'string' }
        : fields[name] ?? {},
  ]));
  return { type: 'object' as const, properties, required: [...shape.required], additionalProperties: false };
}
