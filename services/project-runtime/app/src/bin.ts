#!/usr/bin/env node
import { parseRuntimeArgs, readRuntimeTokenFromFd, RuntimeArgsError } from "./args.js";
import { createProjectRuntimeConfig } from "./runtime.js";
import { runHost } from "@kb-labs/shared-daemon";
import { watchParent } from "./watchdog.js";
import {
  isProjectRegistryError,
  projectErrorEnvelope,
} from "@kb-labs/core-project-registry";

async function main(): Promise<void> {
  const args = await parseRuntimeArgs(process.argv.slice(2), process.env, readRuntimeTokenFromFd(3));

  // The platform resolves its roots from the environment first; make the
  // environment agree with the project this runtime was started for.
  process.env.KB_PROJECT_ROOT = args.projectRoot;

  await runHost(
    await createProjectRuntimeConfig({
      projectRoot: args.projectRoot,
      projectId: args.projectId,
      listen: args.listen,
      token: args.token,
      components: args.components,
      moduleUrl: import.meta.url,
      onReady: (address) => {
        process.send?.({ type: "kb-project-runtime-ready", address });
      },
      previousExitCause: process.env.KB_RUNTIME_PREVIOUS_EXIT_CAUSE,
    }),
  );

  if (args.parentPid !== undefined) {
    watchParent({
      parentPid: args.parentPid,
      onParentGone: () => {
        // The host is gone: take the runtime down through the normal path
        // (modules in reverse order, platform shutdown, one exit code).
        process.kill(process.pid, "SIGTERM");
      },
    });
  }
}

main().catch((error: unknown) => {
  if (isProjectRegistryError(error)) {
    const envelope = projectErrorEnvelope(error);
    process.stderr.write(
      `${envelope.code}: ${envelope.message}\nHint: ${envelope.hint}\n`,
    );
    process.exitCode = 1;
    return;
  }
  if (error instanceof RuntimeArgsError) {
    process.stderr.write(`kb-project-runtime: ${error.message}\n`);
    process.exitCode = 2;
    return;
  }
  // runHost already logged a startup failure; the host reads stderr for the cause.
  process.stderr.write(
    `kb-project-runtime: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
