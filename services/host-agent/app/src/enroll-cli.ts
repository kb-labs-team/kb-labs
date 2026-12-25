/**
 * CLI handler for `kb-host-agent enroll`.
 *
 * Security invariants (`S-421.1`):
 * - Rejects any `--token` CLI flag so enrollment secrets never land in shell
 *   history or process listings; instructs operators to `export KB_ENROLL_TOKEN=...`.
 * - Delegates enrollment to `enrollNodeFromEnv(...)` which reads the token
 *   exclusively from `KB_ENROLL_TOKEN`.
 * - Prints only a secret-free JSON summary (never `machineToken` or enrollment token).
 */

import { agentConfigPath } from '@kb-labs/core-platform';
import { startDaemon, type StartDaemonOptions } from './daemon.js';
import { ENROLL_TOKEN_ENV, enrollNodeFromEnv } from './enroll.js';

export interface RunEnrollCommandDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly startDaemonImpl?: (options?: StartDaemonOptions) => Promise<void>;
}

interface ParsedEnrollArgs {
  gatewayUrl?: string;
  namespaceId?: string;
  name?: string;
  workspacePaths: string[];
  configPath?: string;
  socketPath?: string;
  connect?: boolean;
  hostType?: 'local' | 'cloud';
  executionMode?: 'in-process' | 'subprocess' | 'container';
  containerImage?: string;
}

export function hasConnectFlag(argv: readonly string[]): boolean {
  return argv.includes('--connect');
}

function readFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } {
  const arg = argv[index]!;
  if (arg.startsWith(`${flag}=`)) {
    return { value: arg.slice(flag.length + 1), nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseEnrollArgs(argv: readonly string[]): ParsedEnrollArgs {
  const parsed: ParsedEnrollArgs = { workspacePaths: [] };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--token' || arg.startsWith('--token=')) {
      throw new Error(
        `Passing --token on the command line is forbidden. Export it in the environment instead:\n  export ${ENROLL_TOKEN_ENV}=kbl_enroll_...`,
      );
    }
    if (arg === '--gateway-url' || arg.startsWith('--gateway-url=')) {
      const { value, nextIndex } = readFlagValue(argv, i, '--gateway-url');
      parsed.gatewayUrl = value;
      i = nextIndex;
      continue;
    }
    if (arg === '--namespace' || arg.startsWith('--namespace=')) {
      const { value, nextIndex } = readFlagValue(argv, i, '--namespace');
      parsed.namespaceId = value;
      i = nextIndex;
      continue;
    }
    if (arg === '--name' || arg.startsWith('--name=')) {
      const { value, nextIndex } = readFlagValue(argv, i, '--name');
      parsed.name = value;
      i = nextIndex;
      continue;
    }
    if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      const { value, nextIndex } = readFlagValue(argv, i, '--workspace');
      if (value.trim().length > 0) {
        parsed.workspacePaths.push(value.trim());
      }
      i = nextIndex;
      continue;
    }
    if (arg === '--config' || arg.startsWith('--config=')) {
      const { value, nextIndex } = readFlagValue(argv, i, '--config');
      parsed.configPath = value;
      i = nextIndex;
      continue;
    }
    if (arg === '--socket' || arg.startsWith('--socket=')) {
      const { value, nextIndex } = readFlagValue(argv, i, '--socket');
      parsed.socketPath = value;
      i = nextIndex;
      continue;
    }
    if (arg === '--connect') {
      parsed.connect = true;
      continue;
    }
    if (arg === '--host-type' || arg.startsWith('--host-type=')) {
      const { value, nextIndex } = readFlagValue(argv, i, '--host-type');
      if (value !== 'local' && value !== 'cloud') {
        throw new Error(`Invalid value for --host-type: "${value}" (expected "local" or "cloud")`);
      }
      parsed.hostType = value;
      i = nextIndex;
      continue;
    }
    if (arg === '--execution-mode' || arg.startsWith('--execution-mode=')) {
      const { value, nextIndex } = readFlagValue(argv, i, '--execution-mode');
      if (value !== 'in-process' && value !== 'subprocess' && value !== 'container') {
        throw new Error(
          `Invalid value for --execution-mode: "${value}" (expected "in-process", "subprocess", or "container")`,
        );
      }
      parsed.executionMode = value;
      i = nextIndex;
      continue;
    }
    if (arg === '--container-image' || arg.startsWith('--container-image=')) {
      const { value, nextIndex } = readFlagValue(argv, i, '--container-image');
      parsed.containerImage = value;
      i = nextIndex;
      continue;
    }
    throw new Error(`Unknown option for enroll: ${arg}`);
  }

  return parsed;
}

export async function runEnrollCommand(
  argv: readonly string[],
  deps: RunEnrollCommandDeps = {},
): Promise<number> {
  const writeOut = deps.stdout ?? ((line: string) => console.log(line));
  const writeErr = deps.stderr ?? ((line: string) => console.error(line));

  let parsed: ParsedEnrollArgs;
  try {
    parsed = parseEnrollArgs(argv);
  } catch (err) {
    writeErr(err instanceof Error ? err.message : String(err));
    return 1;
  }

  if (!parsed.gatewayUrl || parsed.gatewayUrl.trim().length === 0) {
    writeErr('Missing required flag --gateway-url <url>');
    return 1;
  }
  if (!parsed.namespaceId || parsed.namespaceId.trim().length === 0) {
    writeErr('Missing required flag --namespace <namespaceId>');
    return 1;
  }
  if ((parsed.hostType ?? 'cloud') === 'cloud' && parsed.executionMode !== undefined && parsed.executionMode !== 'container') {
    writeErr('Cloud execution nodes require --execution-mode container for OS-level isolation');
    return 1;
  }

  try {
    const result = await enrollNodeFromEnv({
      gatewayUrl: parsed.gatewayUrl,
      namespaceId: parsed.namespaceId,
      ...(parsed.name ? { name: parsed.name } : {}),
      ...(parsed.workspacePaths.length > 0 ? { workspacePaths: parsed.workspacePaths } : {}),
      ...(parsed.hostType !== undefined ? { hostType: parsed.hostType } : {}),
      ...(parsed.executionMode !== undefined ? { executionMode: parsed.executionMode } : {}),
      ...(parsed.containerImage !== undefined ? { containerImage: parsed.containerImage } : {}),
      credentialsPath: parsed.configPath?.trim() || agentConfigPath(),
      ...(deps.env !== undefined ? { env: deps.env } : {}),
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    });

    writeOut(
      JSON.stringify({
        ok: true,
        hostId: result.hostId,
        status: result.status,
        gatewayUrl: result.gatewayUrl,
        namespaceId: result.namespaceId,
        credentialsPath: result.credentialsPath,
        hardware: result.hardware,
      }),
    );
    if (parsed.connect) {
      const runDaemon = deps.startDaemonImpl ?? startDaemon;
      await runDaemon({
        configPath: result.credentialsPath,
        ...(parsed.socketPath?.trim() ? { socketPath: parsed.socketPath.trim() } : {}),
      });
    }
    return 0;
  } catch (err) {
    writeErr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
