import { describe, expect, it, vi } from 'vitest';
import { HttpProjectsSource } from '../http-projects-source';

describe('HttpProjectsSource directory picker', () => {
  it('uses the host picker route and returns the selected path', async () => {
    const fetch = vi.fn().mockResolvedValue({ path: '/workspace/demo' });
    const source = new HttpProjectsSource({ fetch } as never);

    await expect(source.pickDirectory()).resolves.toBe('/workspace/demo');
    expect(fetch).toHaveBeenCalledWith('/projects/pick-directory', {
      method: 'POST',
      data: {},
      headers: { 'X-KB-Directory-Picker': '1' },
    });
  });

  it('returns null when the user cancels the picker', async () => {
    const fetch = vi.fn().mockResolvedValue({ path: null });
    const source = new HttpProjectsSource({ fetch } as never);

    await expect(source.pickDirectory()).resolves.toBeNull();
  });
});
