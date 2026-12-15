# @kb-labs/core-platform

> Pure abstractions for KB Labs platform. Zero dependencies.

## Purpose

This package contains interfaces and dependency-free helpers.
All plugins and adapters depend on these interfaces.

## Structure

```
src/
├── adapters/           # Replaceable adapter interfaces
│   ├── analytics.ts    # IAnalytics
│   ├── vector-store.ts # IVectorStore
│   ├── llm.ts          # ILLM
│   ├── embeddings.ts   # IEmbeddings
│   ├── cache.ts        # ICache
│   ├── storage.ts      # IStorage
│   ├── logger.ts       # ILogger
│   └── event-bus.ts    # IEventBus
├── core/               # Core feature interfaces (not replaceable)
│   ├── workflow.ts     # IWorkflowEngine
│   ├── jobs.ts         # IJobScheduler
│   ├── cron.ts         # ICronManager
│   └── resources.ts    # IResourceManager
└── noop/               # NoOp + In-memory implementations
    ├── adapters/       # NoOpAnalytics, MemoryCache, etc.
    └── core/           # NoOpWorkflowEngine, etc.
```

## Usage

### In Plugins
```typescript
import type { IAnalytics, IVectorStore } from '@kb-labs/core-platform';

// Get through PluginContext
export async function handler(ctx: PluginContext) {
  await ctx.analytics.track('event');
  await ctx.vectorStore.search([...]);
}
```

### In Adapters
```typescript
import type { IAnalytics } from '@kb-labs/core-platform';

export function createAdapter(): IAnalytics {
  return {
    async track(event, props) { /* ... */ },
    async identify(userId, traits) { /* ... */ },
    async flush() { /* ... */ },
  };
}
```

### Using NoOp Implementations
```typescript
import {
  NoOpAnalytics,
  MemoryCache,
  MockLLM,
} from '@kb-labs/core-platform/noop';

// For testing
const analytics = new NoOpAnalytics();
const cache = new MemoryCache();
const llm = new MockLLM();
```

## Adapter Interfaces

| Interface | Description | NoOp Implementation |
|-----------|-------------|---------------------|
| `IAnalytics` | Event tracking and user identification | `NoOpAnalytics` |
| `IVectorStore` | Vector similarity search | `MemoryVectorStore` |
| `ILLM` | Large language model completion | `MockLLM` |
| `IEmbeddings` | Text embeddings generation | `MockEmbeddings` |
| `ICache` | Key-value caching with TTL | `MemoryCache` |
| `IStorage` | File/blob storage | `MemoryStorage` |
| `ILogger` | Structured logging | `ConsoleLogger` |
| `IEventBus` | Pub/sub event system | `MemoryEventBus` |

## Core Feature Interfaces

| Interface | Description | NoOp Implementation |
|-----------|-------------|---------------------|
| `IWorkflowEngine` | Workflow execution and management | `NoOpWorkflowEngine` (throws) |
| `IJobScheduler` | Background job scheduling | `NoOpJobScheduler` (sync) |
| `ICronManager` | Cron job registration | `NoOpCronManager` |
| `IResourceManager` | Resource quotas and limits | `NoOpResourceManager` (unlimited) |

## Rules

1. **Zero external dependencies** - only TypeScript types
2. **Export types, not implementations** - implementations in noop/
3. **Follow Pyramid Rule** - package name = core-platform

## Related Packages

- `@kb-labs/core-runtime` - DI container and core implementations
- `@kb-labs/plugin-runtime` - PluginContext using these interfaces

## ADR

See [ADR-0040: Platform Core Adapter Architecture](../../docs/adr/0040-platform-core-adapter-architecture.md)

## LLM adapter reasoning effort

Adapters may advertise the reasoning levels supported by each model through
`getProtocolCapabilities`. The caller passes the selected model to the probe
and sends `reasoningEffort` on generation requests. Map that value to the
provider's native option in each supported generation method. Omitting effort
keeps the provider default. An adapter that does not advertise any levels
remains usable for requests without an explicit effort.

The following minimal adapter illustrates a model-dependent capability probe.
The injected transport supplies the provider-specific request mapping.

```ts
import type {
  ILLM, LLMOptions, LLMReasoningEffort, LLMResponse,
} from '@kb-labs/sdk/adapters';

type Generate = (prompt: string, options?: LLMOptions) => Promise<LLMResponse>;

export function createReasoningAdapter(generate: Generate): ILLM {
  const levels: Record<string, LLMReasoningEffort[]> = {
    'fast-model': ['low'],
    'deep-model': ['low', 'medium', 'high'],
  };
  return {
    getProtocolCapabilities: ({ model } = {}) => ({
      cache: { supported: false },
      stream: { supported: false },
      reasoningEfforts: model ? levels[model] ?? [] : [],
    }),
    complete: generate,
    async *stream(prompt, options) {
      yield (await generate(prompt, options)).content;
    },
  };
}
```

The transport should validate and translate the requested level for its model.
Adapters implementing native tool calls also forward the effort in
`chatWithTools`. A streaming fallback that uses completion should report
`stream.supported: false`, as shown above.
