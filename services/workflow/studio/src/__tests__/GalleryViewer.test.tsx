// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import {
  GalleryViewer,
  normalizeGalleryData,
  resolveGalleryArtifactUrl,
} from '../components/artifacts/GalleryViewer';
import { ArtifactViewer } from '../components/artifacts/ArtifactViewer';

const VALID_SHA256 = 'a'.repeat(64);

describe('GalleryViewer artifact validation and rendering', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps only safe PNG and WebP metadata entries and rejects SVG and unsafe URLs', () => {
    const normalized = normalizeGalleryData(
      {
        projectId: 'prj_0001',
        runId: 'run_0001',
        items: [
          {
            artifactId: 'shot-light-en',
            mime: 'image/png',
            sizeBytes: 4096,
            sha256: VALID_SHA256,
            theme: 'light',
            locale: 'en',
            viewport: '1440x900',
            state: 'default',
            alt: 'Light desktop view',
          },
          {
            artifactId: 'shot-svg',
            mime: 'image/svg+xml',
            alt: 'Unsafe SVG',
          },
          {
            artifactId: 'shot-data-url',
            mime: 'image/png',
            url: 'data:image/png;base64,iVBORw0KGgo=',
          },
          {
            artifactId: 'shot-webp',
            mime: 'image/webp',
            theme: 'dark',
            locale: 'ru',
            viewport: '390x844',
          },
        ],
      },
    );

    expect(normalized.items.map((item) => item.artifactId)).toEqual(['shot-light-en', 'shot-webp']);
    expect(resolveGalleryArtifactUrl(normalized.items[0]!, normalized.projectId, normalized.runId)).toBe(
      '/api/v1/projects/prj_0001/workflow/runs/run_0001/artifacts/shot-light-en',
    );
  });

  it('renders an empty state when no safe screenshot artifacts are present', () => {
    render(<GalleryViewer data={[{ artifactId: 'bad', mime: 'image/svg+xml' }]} />);
    expect(screen.getByText('No gallery screenshots')).toBeTruthy();
  });

  it('fetches PNG bytes with credentials, renders blob URL, and revokes on unmount', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:gallery-shot-1');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(new Blob(['png-bytes'], { type: 'image/png' }), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );

    const { unmount } = render(
      <ArtifactViewer
        type="gallery"
        label="UI screenshots"
        projectId="prj_0001"
        runId="run_0001"
        data={[
          {
            artifactId: 'shot-1',
            mime: 'image/png',
            sizeBytes: 9,
            sha256: VALID_SHA256,
            theme: 'light',
            locale: 'en',
            viewport: '1440x900',
            alt: 'Captured screen',
          },
        ]}
      />,
    );

    await waitFor(() => {
      const img = screen.getByAltText('Captured screen');
      expect(img.getAttribute('src')).toBe('blob:gallery-shot-1');
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/v1/projects/prj_0001/workflow/runs/run_0001/artifacts/shot-1',
      expect.objectContaining({
        method: 'GET',
        credentials: 'include',
        redirect: 'error',
      }),
    );
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:gallery-shot-1');
  });
});
