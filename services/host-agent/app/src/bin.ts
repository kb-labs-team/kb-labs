#!/usr/bin/env node
/**
 * bin.ts — CLI/executable entry point for `kb-host-agent`.
 *
 * This is the module the `bin` field points at. It is the only place in the
 * package that actually starts the daemon as a running process — importing
 * the package's library entry (`index.ts`) must never do this.
 */

import { startDaemon, type StartDaemonOptions } from './daemon.js';
import { hasConnectFlag, runEnrollCommand } from './enroll-cli.js';

function parseStartArgs(argv: readonly string[]): StartDaemonOptions {
  let configPath: string | undefined;
  let socketPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--config' || arg.startsWith('--config=')) {
      configPath = arg.startsWith('--config=') ? arg.slice('--config='.length) : argv[++i];
      continue;
    }
    if (arg === '--socket' || arg.startsWith('--socket=')) {
      socketPath = arg.startsWith('--socket=') ? arg.slice('--socket='.length) : argv[++i];
      continue;
    }
  }

  return {
    ...(configPath?.trim() ? { configPath: configPath.trim() } : {}),
    ...(socketPath?.trim() ? { socketPath: socketPath.trim() } : {}),
  };
}

const subcommand = process.argv[2];

if (subcommand === 'enroll') {
  const enrollArgs = process.argv.slice(3);
  const keepAlive = hasConnectFlag(enrollArgs);
  runEnrollCommand(enrollArgs)
    .then((code) => {
      if (code !== 0 || !keepAlive) {
        process.exit(code);
      }
    })
    .catch((err) => {
      console.error('[host-agent] Fatal error:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
} else {
  const startArgs = subcommand === 'start' ? process.argv.slice(3) : process.argv.slice(2);
  startDaemon(parseStartArgs(startArgs)).catch((err) => {
    console.error('[host-agent] Fatal error:', err);
    process.exit(1);
  });
}
