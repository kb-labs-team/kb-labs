/**
 * Shell execution tool
 */

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { execa } from 'execa';
import type { Tool, ToolContext } from '../../types.js';
import { toolError } from '../shared/tool-error.js';
import { cleanShellText, shellFailure } from '../../../contracts/shell-diagnostics.js';
import { buildCommands } from '../../../contracts/build-commands.js';
import { SHELL_CONFIG } from '../../config.js';
import { sanitizeToolEnv, validatePath } from '../../utils.js';
import { ManagedProcessStore, trackManagedProcessExecution } from '../../../core/managed-processes.js';
import type { ToolResult } from '../../../contracts/index.js';

const MAX_OUTPUT_CHARS = 8_000;

function trimOutput(output: string, label: 'stdout' | 'stderr'): string {
  if (output.length <= MAX_OUTPUT_CHARS) {return output;}
  const head = output.slice(0, MAX_OUTPUT_CHARS * 0.3);
  const tail = output.slice(-Math.floor(MAX_OUTPUT_CHARS * 0.7));
  return `${head}\n\n⚠️ ${label.toUpperCase()} TRIMMED (${output.length.toLocaleString()} chars, showing head+tail)\n\n...${tail}`;
}

// A global shim may belong to a different installation. Only use the host's
// managed bin directory, never a project-relative executable or an empty PATH entry.
function platformBin(): string | undefined {
  const root = process.env.KB_PLATFORM_ROOT;
  if (!root || !isAbsolute(root)) { return; }
  const bin = join(root, '.kb', 'v2', 'bin');
  if (bin.includes(delimiter)) { return; }
  const cli = join(bin, 'kb');
  try {
    accessSync(cli, constants.X_OK);
    if (statSync(cli).isFile()) { return bin; }
  } catch { /* A development checkout may have no managed shim. */ }
}

/**
 * Execute shell command
 */
export function createShellExecTool(context: ToolContext): Tool {
  const bin = platformBin();
  const manager = bin && process.env.PATH?.split(delimiter).some(dir => {
    if (!isAbsolute(dir)) { return false; }
    const file = join(dir, 'pnpm');
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch { return false; }
  }) ? 'pnpm' : 'npm';
  const environment = bin && !context.securedMode ? ` Managed executables on PATH: kb, ${manager}.` : '';
  return {
    definition: {
      type: 'function',
      function: {
        name: 'shell_exec',
        description: 'Execute a shell command and return output. Use for running builds, tests, git commands, etc. Commands run in the working directory.' + environment,
        parameters: {
          type: 'object',
          properties: {
            command: {
              type: 'string',
              description: 'Shell command to execute',
            },
            cwd: {
              type: 'string',
              description: 'Optional working directory relative to agent workingDir. Use to run command in a specific package/subdirectory.',
            },
          },
          required: ['command'],
        },
      },
    },
    executor: async (input: Record<string, unknown>) => {
      const command = input.command as string;
      const requestedCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
      const cwdValidation = validatePath(context.workingDir, requestedCwd || '.');
      if (!cwdValidation.valid) {
        return toolError({
          code: 'INVALID_CWD',
          message: `Invalid cwd "${requestedCwd}" - outside working directory.`,
          retryable: false,
          hint: 'Use cwd relative to the agent working directory.',
          details: { requestedCwd, resolvedCwd: cwdValidation.resolved, workingDir: context.workingDir },
        });
      }
      const resolvedCwd = cwdValidation.resolved;

      const executeStep = async (command: string): Promise<{ exitCode: number; value: ToolResult }> => {
        try {
          const env = sanitizeToolEnv();
          if (bin && env.PATH?.split(delimiter)[0] !== bin) {
            env.PATH = env.PATH ? bin + delimiter + env.PATH : bin;
          }
          const { stdout: output } = await execa(command, {
            cwd: resolvedCwd,
            env,
            extendEnv: false,
            shell: true,
            stdin: 'ignore',
            stripFinalNewline: false,
            maxBuffer: SHELL_CONFIG.maxBuffer,
          });

          const trimmed = trimOutput(output || '', 'stdout');
          return {
            exitCode: 0,
            value: {
              success: true,
              output: `[cwd: ${resolvedCwd}]\n${trimmed || '(command completed with no output)'}`,
              metadata: {
                cwd: resolvedCwd,
                outputLength: output?.length ?? 0,
                trimmed: (output?.length ?? 0) > MAX_OUTPUT_CHARS,
              },
            },
          };
        } catch (error: unknown) {
          const e = error as { stderr?: Buffer | string; stdout?: Buffer | string; exitCode?: number; code?: string; signal?: string };
          const stderr = cleanShellText(e.stderr?.toString() || '');
          const stdout = cleanShellText(e.stdout?.toString() || '');
          const exitCode = e.exitCode ?? -1;
          const commandText = typeof command === 'string' ? cleanShellText(command) : '';

          if (e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM') {
            return {
              exitCode,
              value: toolError({
                code: 'SHELL_TIMEOUT',
                message: `Command timed out in ${resolvedCwd}`,
                retryable: true,
                hint: 'Use a narrower command or run package-scoped command via cwd.',
                details: { cwd: resolvedCwd, command: commandText, exitCode },
              }),
            };
          }

          if (/command not found/i.test(stderr) || exitCode === 127) {
            return {
              exitCode,
              value: toolError({
                code: 'COMMAND_NOT_FOUND',
                message: `Command not found: ${commandText}`,
                retryable: false,
                hint: 'Check binary name or ensure dependency is installed in this workspace.',
                details: { cwd: resolvedCwd, command: commandText, exitCode },
              }),
            };
          }

          if (/permission denied/i.test(stderr) || exitCode === 126) {
            return {
              exitCode,
              value: toolError({
                code: 'PERMISSION_DENIED',
                message: `Permission denied while executing command in ${resolvedCwd}`,
                retryable: false,
                hint: 'Check file permissions and executable bits.',
                details: { cwd: resolvedCwd, command: commandText, exitCode },
              }),
            };
          }

          const details = {
            cwd: resolvedCwd,
            exitCode,
            stdout: trimOutput(stdout, 'stdout') || undefined,
            stderr: trimOutput(stderr, 'stderr') || undefined,
          };
          const message = shellFailure('shell_exec', undefined, details)?.message
            ?? (e.signal ? `Command stopped by ${e.signal}` : `Could not run command (${e.code ?? 'unknown cause'})`);
          // Keep machine codes for analytics while giving the model the actual diagnostic.
          return {
            exitCode,
            value: { ...toolError({ code: 'NON_ZERO_EXIT', message, retryable: true, details }), error: message },
          };
        }
      };

      const runCommand = async () => {
        // Only split known, stateless install && verify chains. Execute the
        // approved text verbatim, including any redirection on the last step.
        const chain = buildCommands(command);
        if (!chain || chain.length < 2) { return executeStep(command); }
        const output: string[] = [];
        for (const [index, raw] of command.split('&&').entries()) {
          const step = await executeStep(raw.trim());
          if (!step.value.success) {
            step.value.metadata = { ...step.value.metadata, completedBuildSteps: index };
            return step;
          }
          output.push(step.value.output ?? '');
        }
        const text = output.join('\n');
        return {
          exitCode: 0,
          value: {
            success: true, output: trimOutput(text, 'stdout'),
            metadata: { cwd: resolvedCwd, outputLength: text.length, trimmed: text.length > MAX_OUTPUT_CHARS },
          },
        };
      };

      if (context.sessionId && context.workingDir) {
        const processStore = new ManagedProcessStore(context.workingDir, {
          tenantId: context.tenantId,
          projectId: context.projectId,
          documentDatabase: context.documentDatabase,
        });
        return trackManagedProcessExecution(
          processStore,
          {
            sessionId: context.sessionId,
            command,
          },
          runCommand,
        );
      }

      return (await runCommand()).value;
    },
  };
}
