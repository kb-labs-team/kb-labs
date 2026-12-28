/**
 * @module @kb-labs/adapters-mongodb/manifest
 * Adapter manifest for MongoDB document database.
 */

import type { AdapterManifest } from "@kb-labs/sdk/adapters";

/**
 * Adapter manifest for MongoDB document database.
 */
export const manifest: AdapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: "1.0.0",
  id: "mongodb-documentdb",
  name: "MongoDB Document Database",
  version: "2.123.0",
  description: "NoSQL document database using MongoDB",
  author: "KB Labs Team",
  license: "KBPL-1.1",
  type: "core",
  implements: "IDocumentDatabase",
  networkRequired: true,
  capabilities: {
    transactions: true,
    search: true,
    custom: {
      indexes: true,
    },
  },
  configSchema: {
    uri: {
      type: "string",
      secret: true,
      description:
        "MongoDB connection URI without a database path (e.g., mongodb://localhost:27017). Pair with `database`.",
    },
    database: {
      type: "string",
      description: "Database name. Used together with `uri`.",
    },
    url: {
      type: "string",
      secret: true,
      description:
        "Single connection string with the database in the path (e.g., mongodb://localhost:27017/kblabs). Alternative to uri + database.",
    },
    poolSize: {
      type: "number",
      default: 10,
      description: "Connection pool size (overridden by `options.maxPoolSize` if set).",
    },
  },
};
