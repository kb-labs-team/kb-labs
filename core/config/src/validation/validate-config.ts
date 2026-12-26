import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { MarketplaceConfigSchema } from '../types/marketplace.js';

export type ValidationResult = { ok: boolean; errors: import('ajv').ErrorObject[] | null };

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);

const schemaMap: Record<string, Record<string, unknown>> = {};
schemaMap.marketplace = MarketplaceConfigSchema;

/**
 * Temporary schema registry hook – upcoming implementation will register schemas here.
 */
export function registerProductSchema(product: string, schema: Record<string, unknown>): void {
  schemaMap[product] = schema;
}

export function validateProductConfig(product: string, config: unknown): ValidationResult {
  const schema = schemaMap[product];
  if (!schema) {return { ok: true, errors: null };}

  const validate = ajv.compile(schema);
  const ok = validate(config);
  if (!ok) {
    return { ok: false, errors: validate.errors || null };
  }
  if (product === 'marketplace' && config && typeof config === 'object' && !Array.isArray(config)) {
    const sources = (config as { sources?: unknown }).sources;
    if (Array.isArray(sources)) {
      let seenNpm = false;
      for (const entry of sources) {
        const kind = entry && typeof entry === 'object' ? (entry as { kind?: unknown }).kind : undefined;
        if (seenNpm) {
          return {
            ok: false,
            errors: [{
              instancePath: '/sources',
              schemaPath: '#/properties/sources',
              keyword: 'order',
              params: {},
              message: 'npm source must appear at most once and only as the final source',
            }],
          };
        }
        if (kind === 'npm') {
          seenNpm = true;
        }
      }
    }
  }
  return { ok: true, errors: null };
}
