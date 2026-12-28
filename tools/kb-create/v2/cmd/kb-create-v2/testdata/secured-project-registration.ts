import { fileURLToPath } from 'node:url';
import { createContextLogger } from '@kb-labs/core-platform';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { runGateway } from '@kb-labs/gateway-app/test-fixtures/secured-project-registration-gateway.ts';
import { createChildProcessLauncher, createProjectsRoutes, ProjectRuntimeManager } from '@kb-labs/host-app';

const manager = new ProjectRuntimeManager({
  launcher: createChildProcessLauncher({
    entry: fileURLToPath(import.meta.resolve('@kb-labs/project-runtime-app/bin')),
  }),
  logger: createContextLogger(new NoOpLogger(), {
    applicationId: 'host-test', serviceId: 'host-test', instanceId: 'test', layer: 'service',
  }),
  maxActiveProjects: 4,
  idleTimeoutMs: 0,
  startTimeoutMs: 10_000,
});
void runGateway(registry => createProjectsRoutes({ registry, manager })).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'secured Gateway fixture failed'}\n`);
  process.exitCode = 1;
});
