# @kb-labs/sandbox

> **Cooperative handler execution runner for KB Labs.** Provides process separation, environment filtering, timeout enforcement, log capture, and crash diagnostics for trusted/first-party code.

> **Security boundary notice (ADR-0061):** Neither `inprocess` nor `subprocess` (`fork`) mode is a hardened security boundary against malicious or untrusted code. Both share the host OS kernel, UID, filesystem permissions, and network stack. In-process monkey-patches and permission wrappers are **cooperative defense-in-depth** only. To run untrusted code safely, use the **hardened container sandbox** (separate OS/container namespace, `--network none`, explicit minimal mounts, dropped capabilities, and host-side governed IPC).

## Execution Modes

| Mode | Isolation Class | Intended Use | Security Boundary |
|------|-----------------|--------------|-------------------|
| `inprocess` | None (cooperative) | Local development, trusted plugins | No — shares host memory, event loop, FS, and network |
| `subprocess` (`fork`) | Cooperative process isolation | Crash containment, timeouts, log capture, memory monitoring | No — shares host OS kernel, UID, FS, and network |
| Container runtime (`@kb-labs/plugin-execution-factory`) | Hardened OS/container isolation | Untrusted or third-party code | Yes — kernel/namespace boundary, no network, host-governed IPC |

## What `@kb-labs/sandbox` Actually Provides

- **Process separation (`subprocess` mode)**: Runs handlers in a forked Node.js child process so crashes, unhandled rejections, and synchronous stalls do not take down the parent process.
- **Environment filtering**: Filters environment variables passed to the forked child via `env.allow`.
- **Timeout & cancellation**: Terminates hung executions with `SIGTERM` → `SIGKILL` after the configured grace period.
- **Log & metrics collection**: Bounded ring buffer for stdout/stderr, basic CPU/memory reporting, and trace propagation.
- **Crash diagnostics**: Redacts known secret formats (tokens, JWTs, API keys, bounded PEM blocks) and writes reports with `0700`/`0600` permissions (never falling back to world-readable `/tmp`).

## What `@kb-labs/sandbox` Does NOT Provide

- Kernel-level filesystem isolation (OS mounts, `chroot`, seccomp, Landlock)
- Kernel-level network isolation or egress firewalling
- Syscall filtering or privilege dropping
- Hard memory/CPU enforcement on macOS without container cgroups
- Protection against arbitrary native addons or hostile JS escaping cooperative wrappers

## Usage

```typescript
import { createSandboxRunner } from '@kb-labs/sandbox';

const sandbox = createSandboxRunner({
  execution: {
    timeoutMs: 30_000,
    graceMs: 5_000,
    memoryMb: 512,
  },
  permissions: {
    env: { allow: ['NODE_ENV', 'PATH'] },
    filesystem: { allow: [], deny: [], readOnly: false },
    network: { allow: [], deny: [] },
    capabilities: [],
  },
  monitoring: {
    collectLogs: true,
    collectMetrics: true,
    collectTraces: false,
    logBufferSizeMb: 1,
  },
  mode: 'subprocess',
});

const result = await sandbox.run(
  { file: './handler.js', export: 'handle' },
  { message: 'Hello' },
  {
    requestId: 'req-123',
    workdir: process.cwd(),
    debug: false,
  },
);

if (result.ok) {
  console.log('Success:', result.data);
  console.log('Metrics:', result.metrics);
} else {
  console.error('Error:', result.error);
}

await sandbox.dispose();
```

### Environment Variables

- `KB_PLUGIN_DEV_MODE=true`: Run handlers in-process for fast local development.
- `KB_ENABLE_HEAP_SNAPSHOT=true`: Explicitly allow heap snapshots in `NODE_ENV=production` (disabled by default).

## API Reference

- `createSandboxRunner(config: SandboxConfig): SandboxRunner`
- `SandboxRunner.run<TInput, TOutput>(handler, input, ctx): Promise<ExecutionResult<TOutput>>`
- `SandboxRunner.dispose(): Promise<void>`

## Architecture Reference

See [ADR-0061](../../docs/adr/) for the cooperative vs. hardened container sandbox execution model.

## License

KB Public License v1.1 © KB Labs
