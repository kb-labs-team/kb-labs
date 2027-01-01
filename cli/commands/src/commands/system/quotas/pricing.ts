/**
 * `kb quotas pricing <list|explain|set|reset>`
 *
 * Manages installation-wide model and embedding pricing rules (ADR-0076 Rev 11, S-505).
 */

import {
  defineSystemCommand,
  defineSystemCommandGroup,
  type CommandGroup,
  type CommandResult,
} from '@kb-labs/shared-command-kit';
import { createQuotasClient, failInvalidInput, rethrowQuotasError } from './http.js';

type PricingResourceArg = 'llm' | 'embeddings';
type PricingDeleteMode = 'remove_override' | 'restore_builtin' | 'delete';

interface PricingEntryDto {
  resource: PricingResourceArg;
  providerKey: string;
  modelPattern: string;
  isPattern: boolean;
  source: string;
  isFree: boolean;
  hasOverride: boolean;
  hasConfigSeed: boolean;
  hasBuiltin: boolean;
  ratesPer1MUsd?: {
    input: string;
    output?: string;
    cachedInput?: string;
    cacheWrite5m?: string;
    cacheWrite1h?: string;
    reasoningOutput?: string;
  };
  sampleCostUsd: string;
}

type PricingListResponse = CommandResult & {
  catalogRevision: string;
  builtinCatalogVersion: string;
  canWritePricing: boolean;
  entries: PricingEntryDto[];
  detectedUnpriced: Array<{
    observationId: string;
    resource: PricingResourceArg;
    providerKey: string;
    model: string;
    outcome: string;
    count: number;
  }>;
};

function assertResource(raw: string | undefined): PricingResourceArg {
  if (raw === 'llm' || raw === 'embeddings') {
    return raw;
  }
  failInvalidInput(
    raw ? `Invalid resource "${raw}".` : 'Resource (--resource) is required.',
    'Use --resource llm or --resource embeddings.',
  );
}

function formatRateSummary(entry: PricingEntryDto): string {
  if (entry.isFree) {
    return 'free ($0)';
  }
  const r = entry.ratesPer1MUsd;
  if (!r) {
    return 'unpriced';
  }
  if (entry.resource === 'embeddings') {
    return `$${r.input} / 1M in`;
  }
  const extra: string[] = [];
  if (r.cachedInput) {
    extra.push(`cache-read $${r.cachedInput}`);
  }
  if (r.cacheWrite5m) {
    extra.push(`cache-w5m $${r.cacheWrite5m}`);
  }
  if (r.cacheWrite1h) {
    extra.push(`cache-w1h $${r.cacheWrite1h}`);
  }
  if (r.reasoningOutput) {
    extra.push(`reasoning $${r.reasoningOutput}`);
  }
  return `$${r.input} in / $${r.output ?? '0'} out / 1M${extra.length > 0 ? ` (${extra.join(', ')})` : ''}`;
}

const pricingList = defineSystemCommand<
  {
    resource: { type: 'string'; description: string };
    provider: { type: 'string'; description: string };
    json: { type: 'boolean'; description: string };
  },
  PricingListResponse
>({
  name: 'list',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Lists effective pricing catalog from Gateway.' },
  description: 'List model and embedding pricing tariffs',
  category: 'quotas',
  examples: [
    'kb quotas pricing list',
    'kb quotas pricing list --resource llm --json',
  ],
  flags: {
    resource: { type: 'string', description: 'Filter by resource: llm or embeddings' },
    provider: { type: 'string', description: 'Filter by provider key' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    const client = await createQuotasClient(ctx);
    let data: PricingListResponse;
    try {
      data = await client.request<PricingListResponse>('/api/v1/admin/quotas/pricing', {
        method: 'GET',
        operation: 'List pricing catalog',
      });
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Check that Gateway is running and you are authenticated.');
    }

    let entries = data.entries ?? [];
    if (flags.resource) {
      const r = assertResource(flags.resource);
      entries = entries.filter((e) => e.resource === r);
    }
    if (flags.provider) {
      const p = flags.provider.trim().toLowerCase();
      entries = entries.filter((e) => e.providerKey === p || e.providerKey === '*');
    }

    const result: PricingListResponse = { ...data, entries };
    if (!flags.json) {
      ctx.ui?.write?.(
        `Model pricing catalog (rev ${data.catalogRevision}, builtin ${data.builtinCatalogVersion})\n`,
      );
      if (data.detectedUnpriced?.length > 0) {
        ctx.ui?.write?.(`Needs pricing (${data.detectedUnpriced.length}):\n`);
        for (const obs of data.detectedUnpriced) {
          ctx.ui?.write?.(
            `  [!] ${obs.resource} · ${obs.providerKey} · ${obs.model} (${obs.outcome}, ${obs.count}x)\n`,
          );
        }
      }
      for (const e of entries) {
        ctx.ui?.write?.(
          `  ${e.resource.padEnd(10)} ${e.providerKey.padEnd(12)} ${e.modelPattern.padEnd(26)} ${e.source.padEnd(9)} ${formatRateSummary(e)}\n`,
        );
      }
    }
    return result;
  },
});

const pricingExplain = defineSystemCommand<
  {
    resource: { type: 'string'; description: string };
    provider: { type: 'string'; description: string };
    model: { type: 'string'; description: string };
    json: { type: 'boolean'; description: string };
  },
  CommandResult & Record<string, unknown>
>({
  name: 'explain',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Explains effective pricing resolution via Gateway.' },
  description: 'Explain effective pricing resolution for a model and provider',
  category: 'quotas',
  examples: [
    'kb quotas pricing explain --resource llm --provider openai --model gpt-4o-mini',
    'kb quotas pricing explain --resource embeddings --model text-embedding-3-small --json',
  ],
  flags: {
    resource: { type: 'string', description: 'Resource: llm or embeddings' },
    provider: { type: 'string', description: 'Provider key (default: *)' },
    model: { type: 'string', description: 'Concrete model identifier' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    const resource = assertResource(flags.resource);
    const model = flags.model?.trim();
    if (!model) {
      failInvalidInput('--model is required.', 'Example: --model gpt-4o-mini');
    }
    const qs = new URLSearchParams({ resource, model });
    if (flags.provider?.trim()) {
      qs.set('provider', flags.provider.trim());
    }
    const client = await createQuotasClient(ctx);
    let data: Record<string, unknown>;
    try {
      data = await client.request<Record<string, unknown>>(
        `/api/v1/quotas/pricing/effective?${qs.toString()}`,
        { method: 'GET', operation: 'Explain effective pricing' },
      );
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Check that Gateway is running and you are authenticated.');
    }
    if (!flags.json) {
      const d = (data.decision ?? {}) as {
        source?: string;
        isFree?: boolean;
        isPriced?: boolean;
        matchedPattern?: string;
        providerKey?: string;
        catalogRevision?: string;
        ratesPer1MUsd?: { input: string; output?: string };
      };
      ctx.ui?.write?.(
        `${resource} · ${d.providerKey ?? '*'} · ${model}\n` +
          `  Source: ${d.source ?? 'unknown'} (rev ${d.catalogRevision ?? '?'})\n` +
          `  Matched: ${d.matchedPattern ?? 'none'}\n` +
          `  Rate: ${d.isFree ? 'free ($0)' : d.isPriced && d.ratesPer1MUsd ? `$${d.ratesPer1MUsd.input}${d.ratesPer1MUsd.output ? ` in / $${d.ratesPer1MUsd.output} out` : ' in'} / 1M` : 'unpriced'}\n`,
      );
    }
    return data as CommandResult & Record<string, unknown>;
  },
});

const pricingSet = defineSystemCommand<
  {
    resource: { type: 'string'; description: string };
    provider: { type: 'string'; description: string };
    model: { type: 'string'; description: string };
    pattern: { type: 'string'; description: string };
    free: { type: 'boolean'; description: string };
    input: { type: 'string'; description: string };
    output: { type: 'string'; description: string };
    'cached-input': { type: 'string'; description: string };
    'cache-write-5m': { type: 'string'; description: string };
    'cache-write-1h': { type: 'string'; description: string };
    'reasoning-output': { type: 'string'; description: string };
    note: { type: 'string'; description: string };
    'expected-revision': { type: 'string'; description: string };
    'dry-run': { type: 'boolean'; description: string };
    yes: { type: 'boolean'; description: string };
    json: { type: 'boolean'; description: string };
  },
  CommandResult & Record<string, unknown>
>({
  name: 'set',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Mutates pricing catalog via Gateway.' },
  description: 'Set or override a model or embedding tariff (USD per 1M tokens)',
  category: 'quotas',
  examples: [
    'kb quotas pricing set --resource llm --provider openai --model gpt-4o-mini --input 0.15 --output 0.60',
    'kb quotas pricing set --resource llm --provider ollama --pattern "ollama/*" --free --yes',
    'kb quotas pricing set --resource embeddings --model custom-embed-v1 --input 0.05',
  ],
  flags: {
    resource: { type: 'string', description: 'Resource: llm or embeddings' },
    provider: { type: 'string', description: 'Provider key (default: *)' },
    model: { type: 'string', description: 'Exact model identifier (mutually exclusive with --pattern)' },
    pattern: { type: 'string', description: 'Literal prefix pattern ending in * (mutually exclusive with --model)' },
    free: { type: 'boolean', description: 'Mark explicitly free ($0 monetary charge; token/RPM limits still apply)' },
    input: { type: 'string', description: 'Input token rate (USD per 1M)' },
    output: { type: 'string', description: 'Output token rate (USD per 1M, required for paid LLM)' },
    'cached-input': { type: 'string', description: 'Cached input read rate (USD per 1M)' },
    'cache-write-5m': { type: 'string', description: '5m cache write rate (USD per 1M)' },
    'cache-write-1h': { type: 'string', description: '1h cache write rate (USD per 1M)' },
    'reasoning-output': { type: 'string', description: 'Reasoning output rate (USD per 1M)' },
    note: { type: 'string', description: 'Optional operator note' },
    'expected-revision': { type: 'string', description: 'Optimistic concurrency catalog revision' },
    'dry-run': { type: 'boolean', description: 'Preview impact without saving' },
    yes: { type: 'boolean', description: 'Confirm broad free prefix rules non-interactively' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    const resource = assertResource(flags.resource);
    const model = flags.model?.trim();
    const pattern = flags.pattern?.trim();
    if (Boolean(model) === Boolean(pattern)) {
      failInvalidInput(
        'Provide exactly one of --model or --pattern.',
        'Use --model gpt-4o-mini for exact rules or --pattern "ollama/*" for prefix rules.',
      );
    }
    const isFree = Boolean(flags.free);
    const hasNumericFlags = Boolean(
      flags.input ||
        flags.output ||
        flags['cached-input'] ||
        flags['cache-write-5m'] ||
        flags['cache-write-1h'] ||
        flags['reasoning-output'],
    );
    if (isFree && hasNumericFlags) {
      failInvalidInput(
        '--free cannot be combined with numeric rate flags.',
        'Remove --free or remove the rate flags.',
      );
    }
    if (!isFree && !flags.input) {
      failInvalidInput(
        '--input is required for paid tariffs (or pass --free).',
        'Example: --input 0.15 --output 0.60',
      );
    }
    if (!isFree && resource === 'llm' && !flags.output) {
      failInvalidInput(
        '--output is required for paid LLM tariffs.',
        'Example: --input 0.15 --output 0.60',
      );
    }
    if (isFree && pattern && !flags['dry-run'] && !flags.yes) {
      failInvalidInput(
        'Broad free prefix rules require --yes confirmation (or run with --dry-run first).',
        'Re-run with --dry-run to inspect impact, then pass --yes to apply.',
      );
    }

    const payload: Record<string, unknown> = {
      resource,
      ...(flags.provider?.trim() ? { providerKey: flags.provider.trim() } : {}),
      ...(model ? { model } : { pattern }),
      isFree,
      ...(flags.note ? { note: flags.note } : {}),
      ...(flags['expected-revision'] ? { expectedRevision: flags['expected-revision'] } : {}),
      ...(!isFree
        ? {
            ratesPer1MUsd: {
              input: flags.input,
              ...(resource === 'llm' ? { output: flags.output } : {}),
              ...(flags['cached-input'] ? { cachedInput: flags['cached-input'] } : {}),
              ...(flags['cache-write-5m'] ? { cacheWrite5m: flags['cache-write-5m'] } : {}),
              ...(flags['cache-write-1h'] ? { cacheWrite1h: flags['cache-write-1h'] } : {}),
              ...(flags['reasoning-output'] ? { reasoningOutput: flags['reasoning-output'] } : {}),
            },
          }
        : {}),
    };

    const client = await createQuotasClient(ctx);
    let data: Record<string, unknown>;
    try {
      if (flags['dry-run']) {
        data = await client.request<Record<string, unknown>>(
          '/api/v1/admin/quotas/pricing/preview',
          { method: 'POST', body: { operation: 'upsert', ...payload }, operation: 'Preview pricing change' },
        );
      } else {
        data = await client.request<Record<string, unknown>>(
          '/api/v1/admin/quotas/pricing',
          {
            method: 'PUT',
            body: payload,
            operation: 'Set pricing tariff',
            ...(flags['expected-revision']
              ? { headers: { 'If-Match': `"pricing-${flags['expected-revision']}"` } }
              : {}),
          },
        );
      }
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Check that Gateway is running and you are authenticated.');
    }

    if (!flags.json) {
      if (flags['dry-run']) {
        ctx.ui?.write?.(
          `Dry-run preview (rev ${String(data.catalogRevision ?? '?')}): ${String(data.affectedCount ?? 0)} model(s) affected\n`,
        );
      } else {
        ctx.ui?.write?.(
          `Saved tariff for ${model ?? pattern} (rev ${String(data.catalogRevision ?? '?')})\n`,
        );
      }
    }
    return data as CommandResult & Record<string, unknown>;
  },
});

const pricingReset = defineSystemCommand<
  {
    resource: { type: 'string'; description: string };
    provider: { type: 'string'; description: string };
    model: { type: 'string'; description: string };
    pattern: { type: 'string'; description: string };
    mode: { type: 'string'; description: string };
    all: { type: 'boolean'; description: string };
    'expected-revision': { type: 'string'; description: string };
    'dry-run': { type: 'boolean'; description: string };
    yes: { type: 'boolean'; description: string };
    json: { type: 'boolean'; description: string };
  },
  CommandResult & Record<string, unknown>
>({
  name: 'reset',
  scope: 'platform',
  jsonTest: { noSafeValidPath: 'Resets pricing overrides via Gateway.' },
  description: 'Reset or delete pricing override(s)',
  category: 'quotas',
  examples: [
    'kb quotas pricing reset --resource llm --provider openai --model gpt-4o-mini',
    'kb quotas pricing reset --resource llm --model gpt-4o --mode restore_builtin',
    'kb quotas pricing reset --all --dry-run',
    'kb quotas pricing reset --all --yes',
  ],
  flags: {
    resource: { type: 'string', description: 'Resource: llm or embeddings' },
    provider: { type: 'string', description: 'Provider key (default: *)' },
    model: { type: 'string', description: 'Exact model identifier' },
    pattern: { type: 'string', description: 'Prefix pattern' },
    mode: { type: 'string', description: 'remove_override | restore_builtin | delete' },
    all: { type: 'boolean', description: 'Reset all operator pricing overrides atomically' },
    'expected-revision': { type: 'string', description: 'Optimistic concurrency catalog revision' },
    'dry-run': { type: 'boolean', description: 'Preview reset impact without applying' },
    yes: { type: 'boolean', description: 'Confirm --all non-interactively' },
    json: { type: 'boolean', description: 'Output in JSON format' },
  },
  async handler(ctx, _argv, flags) {
    const client = await createQuotasClient(ctx);
    let data: Record<string, unknown>;

    if (flags.all) {
      if (!flags['dry-run'] && !flags.yes) {
        failInvalidInput(
          'Bulk --all reset requires --yes confirmation (or run with --dry-run first).',
          'Re-run with --dry-run to preview impact, then pass --yes.',
        );
      }
      try {
        if (flags['dry-run']) {
          data = await client.request<Record<string, unknown>>(
            '/api/v1/admin/quotas/pricing/preview',
            { method: 'POST', body: { operation: 'reset_all' }, operation: 'Preview pricing reset-all' },
          );
        } else {
          data = await client.request<Record<string, unknown>>(
            '/api/v1/admin/quotas/pricing/reset-all',
            {
              method: 'POST',
              body: flags['expected-revision'] ? { expectedRevision: flags['expected-revision'] } : {},
              operation: 'Reset all pricing overrides',
            },
          );
        }
      } catch (error) {
        rethrowQuotasError(error, client.gateway.gatewayUrl, 'Check that Gateway is running and you are authenticated.');
      }
      if (!flags.json) {
        ctx.ui?.write?.(
          flags['dry-run']
            ? `Dry-run reset-all: ${String(data.affectedCount ?? 0)} model(s) affected\n`
            : `Reset ${String(data.removedCount ?? 0)} override(s) (rev ${String(data.catalogRevision ?? '?')})\n`,
        );
      }
      return data as CommandResult & Record<string, unknown>;
    }

    const resource = assertResource(flags.resource);
    const model = flags.model?.trim();
    const pattern = flags.pattern?.trim();
    if (Boolean(model) === Boolean(pattern)) {
      failInvalidInput('Provide exactly one of --model or --pattern (or pass --all).', 'Example: --model gpt-4o-mini');
    }
    const mode = (flags.mode ?? 'remove_override') as PricingDeleteMode;
    if (mode !== 'remove_override' && mode !== 'restore_builtin' && mode !== 'delete') {
      failInvalidInput(
        `Invalid --mode "${String(flags.mode)}".`,
        'Use remove_override, restore_builtin, or delete.',
      );
    }

    try {
      if (flags['dry-run']) {
        data = await client.request<Record<string, unknown>>(
          '/api/v1/admin/quotas/pricing/preview',
          {
            method: 'POST',
            body: {
              operation: 'delete',
              resource,
              ...(flags.provider?.trim() ? { providerKey: flags.provider.trim() } : {}),
              ...(model ? { model } : { pattern }),
              mode,
            },
            operation: 'Preview pricing reset',
          },
        );
      } else {
        data = await client.request<Record<string, unknown>>(
          '/api/v1/admin/quotas/pricing',
          {
            method: 'DELETE',
            body: {
              resource,
              ...(flags.provider?.trim() ? { providerKey: flags.provider.trim() } : {}),
              ...(model ? { model } : { pattern }),
              mode,
              ...(flags['expected-revision'] ? { expectedRevision: flags['expected-revision'] } : {}),
            },
            operation: 'Reset pricing tariff',
          },
        );
      }
    } catch (error) {
      rethrowQuotasError(error, client.gateway.gatewayUrl, 'Check that Gateway is running and you are authenticated.');
    }

    if (!flags.json) {
      ctx.ui?.write?.(
        flags['dry-run']
          ? `Dry-run reset: ${String(data.affectedCount ?? 0)} model(s) affected\n`
          : `Reset tariff for ${model ?? pattern} (rev ${String(data.catalogRevision ?? '?')})\n`,
      );
    }
    return data as CommandResult & Record<string, unknown>;
  },
});

export const quotasPricingGroup: CommandGroup = defineSystemCommandGroup(
  'pricing',
  'Manage model and embedding pricing tariffs',
  [pricingList, pricingExplain, pricingSet, pricingReset],
);
