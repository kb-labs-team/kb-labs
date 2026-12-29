import { describe, expect, it } from 'vitest';
import { createTestServicesFixture, withTestServices } from './vitest.js';

describe('vitest fixture helpers', () => {
  it('tracks acquired instances and disposes idempotently', async () => {
    const fixture = await createTestServicesFixture();
    try {
      const inst = await fixture.acquire({ kind: 'telegram', name: 'vitest-fixture-test' });
      expect(inst.id).toBeTruthy();
      expect(inst.env.TELEGRAM_BOT_TOKEN).toBeTruthy();
    } finally {
      await fixture.dispose();
      await fixture.dispose();
    }
  }, 60_000);

  it('disposes the pool even when the callback throws', async () => {
    let capturedControlUrl = '';
    await expect(
      withTestServices(async (fixture) => {
        capturedControlUrl = fixture.pool.controlUrl;
        const inst = await fixture.acquire({ kind: 'telegram', name: 'vitest-with-error' });
        expect(inst.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(capturedControlUrl).toMatch(/^http:\/\/127\.0\.0\.1:/);
    await expect(fetch(`${capturedControlUrl}/health`)).rejects.toThrow();
  }, 60_000);
});
