import {
  assemblePlatform,
  getPlatformQuotaEngine,
  getPlatformQuotaMetadata,
  setPlatformQuotaEngine,
  setPlatformQuotaMetadata,
} from './pipeline.js';

/**
 * Returns the assemblyHook required by launchPlatform() and runService().
 *
 * Wraps raw platform adapters with the full assembly pipeline:
 *   resourceBrokerFactory → analyticsFactory → routerFactory → postAssemblyFactory
 *
 * @param getLogger - Optional lazy getter for a diagnostic logger. Evaluated
 *   at hook execution time (during initPlatform), not at call time. Pass
 *   `() => platform.logger` to emit assembly diagnostics when KB_DEBUG=true.
 *   Services that don't need assembly diagnostics can omit this.
 *
 * Pass the result as `assemblyHook` in PlatformLaunchOptions or ServiceConfig.
 * Sandbox IPC workers that call initPlatform directly do not need this.
 */
export function makeAssemblyHook(
  getLogger?: () => Parameters<typeof assemblePlatform>[3],
): (
  raw: object,
  broker: unknown,
  cfg: Partial<Record<string, unknown>>,
) => Partial<Record<string, unknown>> {
  return (raw, broker, cfg) => {
    const assembled = assemblePlatform(
      raw as Parameters<typeof assemblePlatform>[0],
      cfg as never,
      broker as never,
      getLogger?.(),
    );
    const engine = getPlatformQuotaEngine(assembled);
    if (engine && raw && typeof raw === 'object') {
      const rawDocs = (raw as { documentDatabase?: object }).documentDatabase;
      setPlatformQuotaEngine(raw, engine, rawDocs);
    }
    const meta = getPlatformQuotaMetadata(assembled);
    if (meta && raw && typeof raw === 'object') {
      setPlatformQuotaMetadata(raw, meta);
    }
    return assembled as unknown as Partial<Record<string, unknown>>;
  };
}
