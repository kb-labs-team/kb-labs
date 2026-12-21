import { makeAssemblyHook } from "@kb-labs/plugin-runtime";
import { runService, type ServiceContext } from "@kb-labs/shared-daemon";
import { createDurableStateDaemon, StateDaemonServer } from "./server.js";
import { resolveStateDaemonDataRoot } from "./persistence-root.js";

/**
 * State daemon service body. Importable and side-effect-free: it only starts
 * work when called with a resolved {@link ServiceContext}.
 */
export async function setup(
  {
    port,
    host,
    logger,
    publishListenAddress,
  }: ServiceContext,
  platformDataRoot?: string,
  options?: { secret?: string },
): Promise<() => Promise<void>> {
  const config = {
    port,
    host,
    logger,
    publishListenAddress,
    ...(options?.secret !== undefined ? { secret: options.secret } : {}),
  };
  const dataRoot = resolveStateDaemonDataRoot(platformDataRoot);
  const server = dataRoot
    ? createDurableStateDaemon(config, dataRoot)
    : new StateDaemonServer(config);
  await server.start();
  return () => server.stop();
}

export async function bootstrap(_cwd: string = process.cwd()): Promise<void> {
  await runService({
    appId: "state-daemon",
    projectScope: "platform",
    startDir: _cwd,
    portEnvVar: "KB_STATE_DAEMON_PORT",
    defaultHost: "localhost",
    hostEnvVar: "KB_STATE_DAEMON_HOST",
    platform: {
      assemblyHook: makeAssemblyHook(),
    },
    setup,
  });
}
