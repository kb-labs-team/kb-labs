# @kb-labs/plugin-execution

Universal execution layer for KB Labs plugins — runs handlers in-process, subprocess, or worker pool.

## Overview

Provides the factory-owned `ExecutionBackend` contract, workspace isolation per execution, WebSocket channel support, and structured error handling. The platform runtime selects and owns the backend; service planes receive it through `platform.executionBackend`.

## Backend access

Service planes use the initialized `platform.executionBackend`; backend construction belongs to core runtime.

## Backends

| Backend | Description | Use case |
|---------|-------------|----------|
| `InProcessBackend` | Runs handler in same Node.js process | Development, trusted plugins (no isolation) |
| `WorkerPoolBackend` | Runs in pooled forked Node.js child processes | Fault isolation for trusted plugins (cooperative governance, not an OS sandbox) |
| `SubprocessBackend` | Spawns child process per execution | Process-level fault isolation (not an OS sandbox; use `container` / `kb-sandbox-runner` for untrusted plugins) |

## Workspace Management

Each execution gets an isolated artifact directory via `WorkspaceManager`:

```typescript
import { WorkspaceManager } from '@kb-labs/plugin-execution';

const workspace = new WorkspaceManager({ root: '/tmp/kb-workspaces' });
const lease = await workspace.acquire(executionId);

// lease.dir — temporary directory for this execution
// Automatically cleaned up on lease release
await lease.release();
```

## WebSocket Channels

For plugins that need real-time bidirectional communication:

```typescript
import { mountWebSocketChannels } from '@kb-labs/plugin-execution';

mountWebSocketChannels(server, manifest, { backend, connectionRegistry });
```

## Errors

| Error | Code | Description |
|-------|------|-------------|
| `HandlerNotFoundError` | `HANDLER_NOT_FOUND` | Plugin handler ID not registered |
| `TimeoutError` | `TIMEOUT` | Execution exceeded time limit |
| `PermissionDeniedError` | `PERMISSION_DENIED` | Handler lacks required permission |
| `QueueFullError` | `QUEUE_FULL` | Worker pool queue at capacity |
| `WorkerCrashedError` | `WORKER_CRASHED` | Worker thread/process died unexpectedly |

## License

KB Public License v1.1 © KB Labs
