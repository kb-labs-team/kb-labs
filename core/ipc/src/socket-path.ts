/**
 * Cross-platform socket path generation.
 *
 * - Unix/macOS: <tmpdir>/kb-ipc-<uid>/kb-{id}.sock (0700 per-UID directory)
 * - Windows: \\?\pipe\kb-{id} (Named pipe — same net API, no code changes)
 *
 * Each path MUST be unique per process/execution to avoid collisions
 * between concurrent services (REST, workflow, CLI).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function getPrivateSocketDir(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'local';
  const dir = path.join(os.tmpdir(), `kb-ipc-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

/**
 * Generate a platform-appropriate socket/pipe path.
 *
 * @param id - Unique identifier (e.g., execution ID, process PID). Must be unique per socket.
 * @returns Socket path for Unix or named pipe path for Windows
 */
export function createSocketPath(id: string): string {
  if (process.platform === 'win32') {
    return `\\\\?\\pipe\\kb-${id}`;
  }
  return path.join(getPrivateSocketDir(), `kb-${id}.sock`);
}

/**
 * Default socket path scoped to current process.
 * Includes PID to avoid collisions between concurrent services.
 */
export const DEFAULT_SOCKET_PATH = createSocketPath(`ipc-${process.pid}`);
