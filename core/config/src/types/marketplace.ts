export type RegistryMarketplaceSourceTier = 'official' | 'corporate' | 'community';

/** Runtime source order persisted in platform configuration. */
export interface RegistryMarketplaceSourceConfig {
  kind: 'registry';
  name?: string;
  tier?: RegistryMarketplaceSourceTier;
  url: string;
  signingPublicKey: string;
  authToken?: string;
}

export interface NpmMarketplaceSourceConfig {
  kind: 'npm';
  url: string;
}

export type MarketplaceSourceConfig = RegistryMarketplaceSourceConfig | NpmMarketplaceSourceConfig;

export type MarketplaceSourcesConfig =
  | readonly [RegistryMarketplaceSourceConfig, NpmMarketplaceSourceConfig?]
  | readonly [NpmMarketplaceSourceConfig]
  | readonly MarketplaceSourceConfig[];

/** Runtime schema for the source shape written by kb-create and Sources & Trust UI. */
const RegistryMarketplaceSourceSchema = {
  type: 'object',
  properties: {
    kind: { const: 'registry' },
    name: { type: 'string', minLength: 1, maxLength: 64 },
    tier: { enum: ['official', 'corporate', 'community'] },
    url: { type: 'string', format: 'uri' },
    signingPublicKey: { type: 'string', minLength: 1 },
    authToken: { type: 'string', minLength: 1 },
  },
  required: ['kind', 'url', 'signingPublicKey'],
  additionalProperties: false,
} as const;

const NpmMarketplaceSourceSchema = {
  type: 'object',
  properties: {
    kind: { const: 'npm' },
    url: { type: 'string', format: 'uri' },
  },
  required: ['kind', 'url'],
  additionalProperties: false,
} as const;

export const MarketplaceConfigSchema = {
  type: 'object',
  properties: {
    sources: {
      type: 'array',
      minItems: 1,
      maxItems: 16,
      items: {
        oneOf: [RegistryMarketplaceSourceSchema, NpmMarketplaceSourceSchema],
      },
    },
  },
  required: ['sources'],
  additionalProperties: true,
} as const;
