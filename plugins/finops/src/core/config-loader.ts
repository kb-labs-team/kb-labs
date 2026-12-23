import { useConfig } from '@kb-labs/sdk';
import { EMPTY_FINOPS_CONFIG, FinopsConfigSchema, FinopsError, type FinopsConfig } from '../contracts/index.js';

export function parseFinopsConfig(raw: unknown): FinopsConfig {
  if (raw === undefined || raw === null) {
    return EMPTY_FINOPS_CONFIG;
  }
  const parsed = FinopsConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new FinopsError(
      'FINOPS_CONFIG_INVALID',
      `Invalid plugins.finops configuration: ${detail}`,
      'Fix the finops section in .kb/kb.config.local.jsonc (or kb.config.jsonc) and retry.',
      { issues: parsed.error.issues },
    );
  }
  return parsed.data;
}

export async function loadFinopsConfig(): Promise<FinopsConfig> {
  const direct = await useConfig<unknown>('finops');
  let raw = direct;
  if (raw === undefined || raw === null) {
    const pluginsSection = await useConfig<Record<string, unknown>>('plugins');
    if (pluginsSection && typeof pluginsSection === 'object' && 'finops' in pluginsSection) {
      raw = pluginsSection['finops'];
    }
  }
  return parseFinopsConfig(raw);
}
