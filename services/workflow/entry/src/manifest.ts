/**
 * ADR-0069 workflow trigger and delivery CLI command manifest.
 *
 * NOTE: Canonical runtime command registration lives in
 * `services/workflow/contracts/src/service-commands.ts` (`workflowServiceCommands`)
 * and `services/workflow/entry/src/index.ts` (`workflowCommands`), which are
 * outside this module's exclusive edit scope. Keep these declarations aligned
 * when wiring the commands into `workflowServiceCommands`.
 */
import type { ServiceCommandDeclaration } from '@kb-labs/plugin-contracts';
import deliveriesList from './commands/deliveries-list.js';
import deliveriesReplay from './commands/deliveries-replay.js';
import triggersImport from './commands/triggers-import.js';
import triggersList from './commands/triggers-list.js';
import { triggersDisableCommand, triggersEnableCommand } from './commands/triggers-set-enabled.js';
import triggersTest from './commands/triggers-test.js';

const OUTPUT_JSON_DESCRIPTION = 'Output result as JSON';
const GATEWAY_REQUIRED = 'Requires an authenticated project gateway and a running workflow daemon.';

export const triggerAndDeliveryCommands = {
  triggersList,
  triggersEnable: triggersEnableCommand,
  triggersDisable: triggersDisableCommand,
  triggersTest,
  triggersImport,
  deliveriesList,
  deliveriesReplay,
};

export const triggerAndDeliveryCommandDeclarations = {
  triggersList: {
    kind: 'service',
    name: 'workflow triggers list',
    description: 'List project workflow event triggers',
    flags: {
      json: { type: 'boolean', description: OUTPUT_JSON_DESCRIPTION },
      enabled: { type: 'boolean', description: 'Filter triggers by enabled state' },
    },
    scope: 'project',
    jsonTest: { noSafeValidPath: GATEWAY_REQUIRED },
    category: 'workflow',
    route: { method: 'GET', path: '/triggers', mount: 'project-api' },
  },
  triggersEnable: {
    kind: 'service',
    name: 'workflow triggers enable',
    description: 'Enable a project workflow trigger',
    flags: {
      json: { type: 'boolean', description: OUTPUT_JSON_DESCRIPTION },
    },
    scope: 'project',
    jsonTest: { noSafeValidPath: GATEWAY_REQUIRED },
    category: 'workflow',
    route: { method: 'POST', path: '/triggers/{id}/enable', mount: 'project-api' },
  },
  triggersDisable: {
    kind: 'service',
    name: 'workflow triggers disable',
    description: 'Disable a project workflow trigger',
    flags: {
      json: { type: 'boolean', description: OUTPUT_JSON_DESCRIPTION },
    },
    scope: 'project',
    jsonTest: { noSafeValidPath: GATEWAY_REQUIRED },
    category: 'workflow',
    route: { method: 'POST', path: '/triggers/{id}/disable', mount: 'project-api' },
  },
  triggersTest: {
    kind: 'service',
    name: 'workflow triggers test',
    description: 'Run a dry-run test event against a project workflow trigger',
    flags: {
      payload: { type: 'string', description: 'Event payload as inline JSON or path to a JSON file' },
      json: { type: 'boolean', description: OUTPUT_JSON_DESCRIPTION },
    },
    scope: 'project',
    jsonTest: { noSafeValidPath: GATEWAY_REQUIRED },
    category: 'workflow',
    route: { method: 'POST', path: '/triggers/{id}/test', mount: 'project-api', body: true },
  },
  triggersImport: {
    kind: 'service',
    name: 'workflow triggers import',
    description: 'Preview or apply operator-confirmed YAML trigger imports with CAS revision checks',
    flags: {
      file: { type: 'string', description: 'Path to a trigger YAML file' },
      ref: { type: 'string', description: 'Trusted Git ref/branch for trigger import' },
      apply: { type: 'boolean', description: 'Apply changes with CAS expected revision (preview by default)' },
      'expected-revision': { type: 'string', description: 'Explicit CAS revision to send with --apply' },
      json: { type: 'boolean', description: OUTPUT_JSON_DESCRIPTION },
    },
    scope: 'project',
    jsonTest: { noSafeValidPath: GATEWAY_REQUIRED },
    category: 'workflow',
    route: { method: 'POST', path: '/triggers/import', mount: 'project-api', body: true },
  },
  deliveriesList: {
    kind: 'service',
    name: 'workflow deliveries list',
    description: 'List project trigger deliveries',
    flags: {
      trigger: { type: 'string', description: 'Filter deliveries by trigger ID' },
      status: { type: 'string', description: 'Filter deliveries by status' },
      limit: { type: 'number', description: 'Maximum number of deliveries to return' },
      json: { type: 'boolean', description: OUTPUT_JSON_DESCRIPTION },
    },
    scope: 'project',
    jsonTest: { noSafeValidPath: GATEWAY_REQUIRED },
    category: 'workflow',
    route: { method: 'GET', path: '/deliveries', mount: 'project-api' },
  },
  deliveriesReplay: {
    kind: 'service',
    name: 'workflow deliveries replay',
    description: 'Replay a dead-letter, expired, or rejected delivery (operator only)',
    flags: {
      json: { type: 'boolean', description: OUTPUT_JSON_DESCRIPTION },
    },
    scope: 'project',
    jsonTest: { noSafeValidPath: GATEWAY_REQUIRED },
    category: 'workflow',
    route: { method: 'POST', path: '/deliveries/{deliveryId}/replay', mount: 'project-api' },
  },
} satisfies Record<string, ServiceCommandDeclaration>;
