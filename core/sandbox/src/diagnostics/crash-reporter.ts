/**
 * @module @kb-labs/core-sandbox/diagnostics/crash-reporter
 * Enhanced crash reporting with full diagnostic context
 */

import * as v8 from 'node:v8';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ModuleTracker } from './module-tracker';

export interface CrashReport {
  timestamp: string;
  pid: number;
  uptime: number;

  error: {
    message: string;
    stack?: string;
    name: string;
    code?: string;
    origin?: string;
  };

  process: {
    pid: number;
    uptime: number;
    memoryUsage: NodeJS.MemoryUsage;
    cpuUsage: NodeJS.CpuUsage;
    versions: NodeJS.ProcessVersions;
    execArgv: string[];
    argv: string[];
  };

  v8: {
    heapStatistics: v8.HeapInfo;
    heapSpaceStatistics: v8.HeapSpaceInfo[];
  };

  env?: Record<string, string | undefined>;

  modules?: {
    loaded: string[];
    lastLoaded: string[];
    timeline?: Array<{ name: string; timestamp: number; duration: number }>;
    currentlyLoading?: string | null;
  };
}

const SECRET_ENV_KEY_PATTERN = /(SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL|DSN|COOKIE|AUTH)/i;

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bkbl_(?:pat|app|host|enroll)_[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED:kbl-token]' },
  { pattern: /\bkbrt_[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED:kbrt-token]' },
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replacement: '[REDACTED:jwt]' },
  { pattern: /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, replacement: 'Bearer [REDACTED]' },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED:api-key]' },
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, replacement: '[REDACTED:github-token]' },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED:aws-access-key]' },
  { pattern: /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]{1,16384}?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g, replacement: '[REDACTED:private-key]' },
];

export function getDefaultCrashDir(cwd: string = process.cwd()): string {
  return path.join(cwd, '.kb', 'logs', 'crashes');
}

export function isHeapSnapshotDisabledInProduction(): boolean {
  return process.env.NODE_ENV === 'production' && process.env.KB_ENABLE_HEAP_SNAPSHOT !== 'true';
}

export function redactCrashText(value: string): string {
  let result = value;
  for (const { pattern, replacement } of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function redactCrashEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const sanitized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (SECRET_ENV_KEY_PATTERN.test(key)) {
      sanitized[key] = value === undefined ? undefined : '[REDACTED]';
    } else {
      sanitized[key] = typeof value === 'string' ? redactCrashText(value) : value;
    }
  }
  return sanitized;
}

function sanitizeCrashReport(report: CrashReport): CrashReport {
  return {
    ...report,
    error: {
      ...report.error,
      message: redactCrashText(report.error.message),
      ...(report.error.stack !== undefined ? { stack: redactCrashText(report.error.stack) } : {}),
    },
    process: {
      ...report.process,
      execArgv: report.process.execArgv.map(redactCrashText),
      argv: report.process.argv.map(redactCrashText),
    },
    ...(report.env !== undefined ? { env: redactCrashEnv(report.env) } : {}),
  };
}

export interface CrashReporterOptions {
  crashDir?: string;
  generateHeapSnapshot?: boolean;
  moduleTracker?: ModuleTracker;
}

export class CrashReporter {
  private crashDir: string;
  private shouldGenerateHeapSnapshot: boolean;
  private moduleTracker?: ModuleTracker;

  constructor(options: CrashReporterOptions = {}) {
    this.crashDir = options.crashDir || getDefaultCrashDir();
    this.shouldGenerateHeapSnapshot = isHeapSnapshotDisabledInProduction()
      ? false
      : (options.generateHeapSnapshot ?? true);
    this.moduleTracker = options.moduleTracker;
  }

  /**
   * Generate crash report from error
   */
  async generateReport(error: Error, origin: string = 'uncaughtException'): Promise<CrashReport> {
    const report: CrashReport = {
      timestamp: new Date().toISOString(),
      pid: process.pid,
      uptime: process.uptime(),

      error: {
        message: error.message,
        stack: error.stack,
        name: error.name,
        code: (error as { code?: string }).code,
        origin,
      },

      process: {
        pid: process.pid,
        uptime: process.uptime(),
        memoryUsage: process.memoryUsage(),
        cpuUsage: process.cpuUsage(),
        versions: process.versions,
        execArgv: process.execArgv,
        argv: process.argv,
      },

      v8: {
        heapStatistics: v8.getHeapStatistics(),
        heapSpaceStatistics: v8.getHeapSpaceStatistics(),
      },
    };

    // Add module tracking data if available
    if (this.moduleTracker) {
      const lastLoaded = this.moduleTracker.getLast(20);
      const currentlyLoading = this.moduleTracker.getCurrentlyLoading();

      report.modules = {
        loaded: Object.keys(require.cache),
        lastLoaded: lastLoaded.map(m => `${m.name} (${m.duration.toFixed(1)}ms)`),
        timeline: lastLoaded,
        currentlyLoading: currentlyLoading?.name || null,
      };
    }

    return sanitizeCrashReport(report);
  }

  /**
   * Save crash report to file
   */
  async saveReport(report: CrashReport): Promise<string> {
    const sanitized = sanitizeCrashReport(report);
    const filename = `crash-${sanitized.pid}-${Date.now()}.json`;
    const filepath = path.join(this.crashDir, filename);

    try {
      await fs.mkdir(this.crashDir, { recursive: true, mode: 0o700 });
      await fs.chmod(this.crashDir, 0o700).catch(() => {});
      await fs.writeFile(filepath, JSON.stringify(sanitized, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      return filepath;
    } catch {
      // Never fall back to world-readable /tmp; emit redacted JSON to stderr instead.
      console.error('[CRASH-REPORTER] Failed to save report, dumping to stderr:');
      console.error(JSON.stringify(sanitized, null, 2));
      return '<failed>';
    }
  }

  /**
   * Generate heap snapshot
   */
  async generateHeapSnapshot(): Promise<string | null> {
    if (!this.shouldGenerateHeapSnapshot || isHeapSnapshotDisabledInProduction()) {
      return null;
    }

    try {
      await fs.mkdir(this.crashDir, { recursive: true, mode: 0o700 });
      await fs.chmod(this.crashDir, 0o700).catch(() => {});
      const filename = `crash-heap-${process.pid}.heapsnapshot`;
      const filepath = path.join(this.crashDir, filename);
      const writtenPath = v8.writeHeapSnapshot(filepath);
      await fs.chmod(writtenPath, 0o600).catch(() => {});
      return writtenPath;
    } catch (err) {
      console.error('[CRASH-REPORTER] Failed to generate heap snapshot:', err);
      return null;
    }
  }

  /**
   * Format crash report for console output
   */
  formatForConsole(report: CrashReport, reportPath: string, heapPath: string | null): string {
    const sanitized = sanitizeCrashReport(report);
    const memUsage = sanitized.process.memoryUsage;
    const heapStats = sanitized.v8.heapStatistics;
    const heapUsedMB = (memUsage.heapUsed / 1024 / 1024).toFixed(0);
    const heapLimitMB = (heapStats.heap_size_limit / 1024 / 1024).toFixed(0);
    const percentUsed = ((memUsage.heapUsed / heapStats.heap_size_limit) * 100).toFixed(1);

    const lastModules = sanitized.modules?.lastLoaded.slice(-5) || [];
    const currentlyLoading = sanitized.modules?.currentlyLoading;

    let output = `
╔═══════════════════════════════════════════════════════════╗
║              SUBPROCESS CRASHED                           ║
╠═══════════════════════════════════════════════════════════╣
║ Error: ${sanitized.error.message.substring(0, 50)}${sanitized.error.message.length > 50 ? '...' : ''}
║ Type: ${sanitized.error.name}
${sanitized.error.code ? `║ Code: ${sanitized.error.code}` : ''}
║
║ Process:
║   PID: ${sanitized.pid}
║   Uptime: ${sanitized.uptime.toFixed(1)}s
║
║ Memory:
║   Used: ${heapUsedMB}MB / ${heapLimitMB}MB (${percentUsed}%)
║   RSS: ${(memUsage.rss / 1024 / 1024).toFixed(0)}MB
║   External: ${(memUsage.external / 1024 / 1024).toFixed(0)}MB
║`;

    if (currentlyLoading) {
      output += `
║
║ Currently Loading:
║   ${currentlyLoading}`;
    }

    if (lastModules.length > 0) {
      output += `
║
║ Last Loaded Modules:`;
      lastModules.forEach(mod => {
        output += `\n║   - ${mod}`;
      });
    }

    output += `
║
║ Diagnostics Saved:
║   📄 Crash report: ${reportPath}`;

    if (heapPath) {
      output += `
║   💾 Heap snapshot: ${heapPath}`;
    }

    output += `
║
║ Stack Trace:
${formatStackTrace(sanitized.error.stack || '', 5)}
║
║ To analyze:
║   1. Open ${heapPath || 'heap snapshot'} in Chrome DevTools
║   2. Review ${reportPath}
╚═══════════════════════════════════════════════════════════╝
`;

    return output;
  }

  /**
   * Handle crash - generate and save all diagnostics
   */
  async handleCrash(error: Error, origin: string = 'uncaughtException'): Promise<{
    report: CrashReport;
    reportPath: string;
    heapPath: string | null;
  }> {
    // Generate report
    const report = await this.generateReport(error, origin);

    // Save report
    const reportPath = await this.saveReport(report);

    // Generate heap snapshot
    const heapPath = await this.generateHeapSnapshot();

    // Log formatted output
    const formattedOutput = this.formatForConsole(report, reportPath, heapPath);
    console.error(formattedOutput);

    // Also log raw JSON to stderr for parsing
    console.error('[CRASH-REPORT-JSON]', JSON.stringify(report));

    return {
      report,
      reportPath,
      heapPath,
    };
  }
}

/**
 * Format stack trace for console (limit lines)
 */
function formatStackTrace(stack: string, maxLines: number = 5): string {
  const lines = stack.split('\n');
  const limitedLines = lines.slice(0, maxLines + 1); // +1 for error message line

  return limitedLines
    .map(line => `║   ${line}`)
    .join('\n');
}
