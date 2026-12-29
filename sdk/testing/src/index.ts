/**
 * @kb-labs/sdk-testing
 *
 * Test utilities for KB Labs plugin development.
 * Re-exports from @kb-labs/shared-testing (pure mocks) and
 * @kb-labs/shared-testing-platform (platform setup + context factory).
 *
 * @example
 * ```typescript
 * import { createTestContext, mockLLM, mockCache } from '@kb-labs/sdk/testing';
 *
 * const llm = mockLLM().onAnyComplete().respondWith('hello');
 * const { ctx, cleanup } = createTestContext({ platform: { llm } });
 *
 * // Both ctx.platform.llm and useLLM() return the same mock
 * await handler.execute(ctx, args);
 * expect(llm.complete).toHaveBeenCalled();
 *
 * cleanup(); // Reset singleton in afterEach
 * ```
 */

// Pure mocks (no core-runtime dependency)
export {
  mockLLM,
  type MockLLM,
  type MockLLMInstance,
  type LLMCall,
  type LLMToolCallRecord,
  mockCache,
  type MockCacheInstance,
  mockStorage,
  type MockStorageInstance,
  mockLogger,
  type MockLoggerInstance,
  type LogEntry,
} from '@kb-labs/shared-testing';

// Platform setup + context factory (requires core-runtime)
export {
  setupTestPlatform,
  type TestPlatformOptions,
  type TestPlatformResult,
  createTestContext,
  createMockPluginContextV3,
  createMockPlatformApi,
  createMockPluginAPI,
  createMockEnvironmentAPI,
  createMockWorkspaceAPI,
  createMockSnapshotAPI,
  createInfraApiMocks,
  createMockRuntime,
  createMockUI,
  createMockTrace,
  type CreateTestContextOptions,
  type TestContextResult,
  testCommand,
  type TestableHandler,
  type TestCommandOptions,
  type TestCommandResult,
} from '@kb-labs/shared-testing-platform';

// In-memory storage implementations (IDocumentDatabase / IKVStore)
export {
  InMemoryDocumentDatabase,
  createInMemoryDocumentDatabase,
  type InMemoryDocumentDatabaseOptions,
  InMemoryKVStore,
  createInMemoryKVStore,
} from '@kb-labs/shared-testing-platform';

// Tool mock builder
export {
  mockTool,
  type MockToolInstance,
} from '@kb-labs/shared-tool-kit/testing';

// CLI handler test helpers (requires vitest)
export {
  mockCLIInput,
  type MockCLIInputOptions,
  mockObject,
  createCapturedUI,
  type UICapture,
  type CapturedUI,
  createMockContext,
  type MockContextOptions,
} from '@kb-labs/shared-testing-e2e/cli';

// Adapter contract suites (for verifying IDocumentDatabase / IKVStore implementations)
export {
  runDocumentDatabaseContract,
  type DocumentDatabaseContractFactory,
  runKVStoreContract,
  type KVContractFactory,
} from '@kb-labs/core-platform/adapters/contract';

// Platform in-memory event bus, serialization, and activity test helpers
export { InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
export { serialize, deserialize } from '@kb-labs/core-platform/serializable';
export {
  ActivityError,
  ActivityHost,
  createConfiguredActivityService,
  ActivityService,
  bindPluginActivity,
  issueActivityScope,
  type ActivityContext,
  type ActivityEvent,
  type ActivityInteraction,
  type ActivityRecord,
  type ActivityScopeIdentity,
} from '@kb-labs/core-platform';

// Shared external-service protocol double pool client & live contract helpers
export {
  TestServicesClient,
  TestServicesError,
  resolveTestServicesBinary,
  startTestServicesPool,
  createTestServicesFixture,
  withTestServices,
  isLiveContractMode,
  isLiveContractRequired,
  resolveLiveContractTarget,
  TEST_SERVICES_SCHEMA,
  type TestServicesPool,
  type TestServicesFixture,
  type LiveContractTarget,
  type AcquireInstanceRequest,
  type ClearEventsResponse,
  type DeleteInstanceResponse,
  type EmitGithubWebhookRequest,
  type EmitGithubWebhookResponse,
  type FaultRule,
  type FaultRulesResponse,
  type HealthResponse,
  type InstanceInfo,
  type ListEventsQuery,
  type ListEventsResponse,
  type ListInstancesResponse,
  type ReadinessInfo,
  type RecordedEvent,
  type StartTestServicesPoolOptions,
  type TestServiceKind,
  type TestServicesClientOptions,
  type VerifyRequest,
  type VerifyResponse,
} from '@kb-labs/testing-doubles';
