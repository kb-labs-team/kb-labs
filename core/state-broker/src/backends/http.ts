/**
 * HTTP state broker client
 */

import type { StateBroker, BrokerStats, HealthStatus } from '../index';
import { getHostServiceAddress, type HostServiceEnvironment } from '@kb-labs/core-platform';

const DEFAULT_HTTP_TIMEOUT_MS = 5_000;

export class HTTPStateBroker implements StateBroker {
  private readonly baseURL: string;
  private readonly timeoutMs: number;

  constructor(environment?: HostServiceEnvironment, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS) {
    this.baseURL = getHostServiceAddress('state-broker', environment);
    this.timeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_HTTP_TIMEOUT_MS;
  }

  private fetchWithTimeout(input: string, init: RequestInit = {}): Promise<Response> {
    return fetch(input, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
    });
  }

  private getHeaders(extra?: Record<string, string>): Record<string, string> | undefined {
    const secret = process.env.KB_STATE_DAEMON_SECRET;
    if (!secret) {
      return extra;
    }
    return { ...extra, 'x-state-secret': secret };
  }

  async get<T>(key: string): Promise<T | null> {
    try {
      const headers = this.getHeaders();
      const res = await this.fetchWithTimeout(`${this.baseURL}/state/${encodeURIComponent(key)}`, headers ? { headers } : undefined);

      if (res.status === 404) {
        return null;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      }

      return (await res.json()) as T;
    } catch (error) {
      // Daemon unavailable - return null (graceful degradation)
      if (error instanceof TypeError && error.message.includes('fetch')) {
        return null;
      }
      throw error;
    }
  }

  async set<T>(key: string, value: T, ttl?: number | null): Promise<void> {
    try {
      const res = await this.fetchWithTimeout(`${this.baseURL}/state/${encodeURIComponent(key)}`, {
        method: 'PUT',
        headers: this.getHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ value, ttl }),
      });

      if (!res.ok && res.status !== 204) {
        throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      }
    } catch (error) {
      // Silent fail if daemon unavailable
      if (error instanceof TypeError && error.message.includes('fetch')) {
        return;
      }
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      const headers = this.getHeaders();
      const res = await this.fetchWithTimeout(`${this.baseURL}/state/${encodeURIComponent(key)}`, {
        method: 'DELETE',
        ...(headers ? { headers } : {}),
      });

      if (!res.ok && res.status !== 204) {
        throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      }
    } catch (error) {
      // Silent fail if daemon unavailable
      if (error instanceof TypeError && error.message.includes('fetch')) {
        return;
      }
      throw error;
    }
  }

  async clear(pattern?: string): Promise<void> {
    try {
      const url = pattern
        ? `${this.baseURL}/state/clear?pattern=${encodeURIComponent(pattern)}`
        : `${this.baseURL}/state/clear`;
      const headers = this.getHeaders();

      const res = await this.fetchWithTimeout(url, {
        method: 'POST',
        ...(headers ? { headers } : {}),
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      }
    } catch (error) {
      if (error instanceof TypeError && error.message.includes('fetch')) {
        return;
      }
      throw error;
    }
  }

  async setIfNotExists<T>(key: string, value: T, ttl?: number | null): Promise<boolean> {
    const res = await this.fetchWithTimeout(`${this.baseURL}/state/${encodeURIComponent(key)}/if-absent`, {
      method: 'PUT',
      headers: this.getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ value, ttl }),
    });
    if (!res.ok && res.status !== 409) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    return res.status !== 409;
  }

  async zadd(key: string, score: number, member: string): Promise<void> {
    await this.zsetRequest(key, 'PUT', { score, member });
  }

  async zrangebyscore(key: string, min: number, max: number): Promise<string[]> {
    const headers = this.getHeaders();
    const res = await this.fetchWithTimeout(
      `${this.baseURL}/state/${encodeURIComponent(key)}/range?min=${min}&max=${max}`,
      headers ? { headers } : undefined,
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as string[];
  }

  async zrem(key: string, member: string): Promise<void> {
    await this.zsetRequest(key, 'DELETE', { member });
  }

  async zremrangebyscore(key: string, min: number, max: number): Promise<number> {
    const headers = this.getHeaders();
    const res = await this.fetchWithTimeout(
      `${this.baseURL}/state/${encodeURIComponent(key)}/range?min=${encodeURIComponent(String(min))}&max=${encodeURIComponent(String(max))}`,
      { method: 'DELETE', ...(headers ? { headers } : {}) },
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
    const body = (await res.json()) as { removed?: number };
    return typeof body.removed === 'number' ? body.removed : 0;
  }

  private async zsetRequest(key: string, method: 'PUT' | 'DELETE', body: unknown): Promise<void> {
    const res = await this.fetchWithTimeout(`${this.baseURL}/state/${encodeURIComponent(key)}/zset`, {
      method,
      headers: this.getHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }
  }

  async getStats(): Promise<BrokerStats> {
    const headers = this.getHeaders();
    const res = await this.fetchWithTimeout(`${this.baseURL}/stats`, headers ? { headers } : undefined);

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }

    return (await res.json()) as BrokerStats;
  }

  async getHealth(): Promise<HealthStatus> {
    const headers = this.getHeaders();
    const res = await this.fetchWithTimeout(`${this.baseURL}/health`, headers ? { headers } : undefined);

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    }

    return (await res.json()) as HealthStatus;
  }

  async stop(): Promise<void> {
    // HTTP client doesn't need cleanup
  }
}
