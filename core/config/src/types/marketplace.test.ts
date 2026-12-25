import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import { MarketplaceConfigSchema } from './marketplace.js';

function createValidator() {
  const ajv = new Ajv({ allErrors: true });
  addFormats(ajv);
  return ajv.compile(MarketplaceConfigSchema);
}

describe('MarketplaceConfigSchema', () => {
  // case: S-434.1
  it('accepts [npm], [registry], [registry, npm], and multi-registry arrays without overlapping oneOf errors', () => {
    const validate = createValidator();

    expect(validate({
      sources: [{ kind: 'npm', url: 'https://registry.npmjs.org' }],
    })).toBe(true);

    expect(validate({
      sources: [{
        kind: 'registry',
        url: 'https://hub.kblabs.ru',
        signingPublicKey: 'ed25519:key-official',
      }],
    })).toBe(true);

    expect(validate({
      sources: [
        { kind: 'registry', url: 'https://hub.kblabs.ru', signingPublicKey: 'ed25519:key-official' },
        { kind: 'npm', url: 'https://registry.npmjs.org' },
      ],
    })).toBe(true);

    expect(validate({
      sources: [
        { kind: 'registry', name: 'official', tier: 'official', url: 'https://hub.kblabs.ru', signingPublicKey: 'ed25519:key-official' },
        { kind: 'registry', name: 'acme', tier: 'corporate', url: 'https://registry.acme.example', signingPublicKey: 'ed25519:key-acme' },
        { kind: 'npm', url: 'https://registry.npmjs.org' },
      ],
    })).toBe(true);

    expect(validate({ sources: [] })).toBe(false);
  });
});
