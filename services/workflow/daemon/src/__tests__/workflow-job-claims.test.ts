import { describe, expect, it } from 'vitest';
import { WorkflowJobClaims } from '../workflow-job-claims.js';

describe('workflow job claims', () => {
  it('retains a fast resume entry until the previous execution releases its claim', async () => {
    const claims = new WorkflowJobClaims();
    let releaseFirst!: () => void;
    const parked = new Promise<void>(resolve => { releaseFirst = resolve; });
    const events: string[] = [];
    const first = claims.withClaim('run:job', async () => {
      events.push('parked');
      await parked;
      events.push('released');
    });
    const resumed = claims.withClaim('run:job', async () => {
      events.push('resumed');
    });
    expect(events).toEqual(['parked']);
    releaseFirst();
    await Promise.all([first, resumed]);
    expect(events).toEqual(['parked', 'released', 'resumed']);
  });

  it('releases the claim after failure and allows other jobs to proceed', async () => {
    const claims = new WorkflowJobClaims();
    const failed = claims.withClaim('run:job', async () => { throw new Error('failed'); });
    const next = claims.withClaim('run:job', async () => 'next');
    const other = claims.withClaim('run:other', async () => 'other');
    await expect(failed).rejects.toThrow('failed');
    await expect(next).resolves.toBe('next');
    await expect(other).resolves.toBe('other');
  });
});
