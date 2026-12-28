/**
 * @module @kb-labs/adapters-qdrant/manifest
 * Adapter manifest for Qdrant vector store.
 */

import type { AdapterManifest } from "@kb-labs/sdk/adapters";

/**
 * Adapter manifest for Qdrant vector store.
 */
export const manifest: AdapterManifest = {
  schema: 'kb.adapter/1',
  manifestVersion: "1.0.0",
  id: "qdrant-vectorstore",
  name: "Qdrant Vector Store",
  version: "2.123.0",
  description: "High-performance vector database for semantic search and RAG",
  author: "KB Labs Team",
  license: "KBPL-1.1",
  type: "core",
  implements: "IVectorStore",
  networkRequired: true,
  capabilities: {
    search: true,
    batch: true,
    custom: {
      hybridSearch: true,
      filtering: true,
    },
  },
  configSchema: {
    url: {
      type: "string",
      description: "Qdrant server URL (e.g., http://localhost:6333)",
    },
    apiKey: {
      type: "string",
      secret: true,
      env: "QDRANT_API_KEY",
      description: "API key for authentication (optional)",
    },
    collectionName: {
      type: "string",
      default: "kb-vectors",
      description: "Collection name",
    },
    dimension: {
      type: "number",
      default: 1536,
      description: "Vector dimension (default: 1536 for OpenAI embeddings)",
    },
    timeout: {
      type: "number",
      default: 30000,
      description: "Request timeout in milliseconds",
    },
    wait: {
      type: "boolean",
      default: true,
      description: "Wait for upsert/delete operations to be indexed before returning",
    },
    queryPageSize: {
      type: "number",
      default: 256,
      description: "Scroll page size used by query()",
    },
    queryMaxResults: {
      type: "number",
      default: 10000,
      description: "Maximum number of points returned by query()",
    },
  },
};
